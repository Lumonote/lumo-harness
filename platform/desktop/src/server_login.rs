//! Native OAuth handoff. The remote webview never gains an IPC capability.
//! The only durable credential is a rotating refresh token in the OS keyring.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::TcpListener,
    process::Command,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const SERVICE: &str = "org.lumo.desktop.server-login";
static ACTIVE: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static OPERATIONS: LazyLock<Mutex<HashMap<String, Arc<tauri::async_runtime::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
fn operation(origin: &str) -> Result<Arc<tauri::async_runtime::Mutex<()>>, String> {
    let mut all = OPERATIONS.lock().map_err(|_| "登录状态不可用")?;
    Ok(all.entry(origin.into()).or_default().clone())
}
fn reserve(origin: &str, replace: bool) -> Option<u64> {
    let mut active = ACTIVE.lock().ok()?;
    if !replace && active.contains_key(origin) {
        return None;
    }
    let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    active.insert(origin.into(), generation);
    Some(generation)
}
fn finish(origin: &str, generation: u64) {
    if let Ok(mut active) = ACTIVE.lock() {
        if active.get(origin) == Some(&generation) {
            active.remove(origin);
        }
    }
}
static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    origin: String,
    window_id: String,
    refresh_token: String,
    #[serde(default)]
    logout_pending: bool,
}
#[derive(Deserialize)]
struct Tokens {
    token: String,
    refresh_token: String,
    principal: Principal,
}
#[derive(Deserialize)]
struct Principal {
    realm: String,
    user_id: String,
}
fn opaque() -> String {
    let mut bytes = Vec::with_capacity(32);
    bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    URL_SAFE_NO_PAD.encode(bytes)
}
fn account(origin: &str) -> String {
    format!("{:x}", Sha256::digest(origin.as_bytes()))
}
fn key(origin: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &account(origin)).map_err(|_| "系统凭据存储不可用".into())
}
fn load(origin: &str) -> Result<Option<Stored>, String> {
    read_stored(&key(origin)?, origin)
}
fn read_stored(entry: &keyring::Entry, origin: &str) -> Result<Option<Stored>, String> {
    match entry.get_password() {
        Ok(raw) => {
            let value: Stored = serde_json::from_str(&raw).map_err(|_| "桌面登录记录无效")?;
            if value.origin != origin
                || value.window_id.is_empty()
                || value.refresh_token.len() != 43
            {
                return Err("桌面登录服务器不匹配".into());
            };
            Ok(Some(value))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("无法读取系统登录凭据".into()),
    }
}
fn current(origin: &str, generation: u64) -> bool {
    ACTIVE
        .lock()
        .is_ok_and(|m| m.get(origin) == Some(&generation))
}
async fn request(origin: &str, action: &str, body: Value) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|_| "无法创建登录连接")?;
    let mut response = client
        .post(format!("{origin}/auth/native/{action}"))
        .header("content-type", "application/json")
        .header("x-lumo-native-request", "1")
        .body(body.to_string())
        .send()
        .await
        .map_err(|_| "企业登录服务暂时不可用")?;
    if !response.status().is_success() {
        return Err(format!(
            "企业登录请求被拒绝 ({})",
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "无法读取登录响应")? {
        if bytes.len() + chunk.len() > 32768 {
            return Err("登录响应过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "登录响应无效".into())
}
fn launch_browser(raw: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(raw).spawn();
    #[cfg(target_os = "windows")]
    let result = Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(raw)
        .spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let result = Command::new("xdg-open").arg(raw).spawn();
    result.map(|_| ()).map_err(|_| "无法打开系统浏览器".into())
}
fn callback_request(raw: &str, port: u16, state: &str) -> Result<String, String> {
    let mut lines = raw.split("\r\n");
    let line = lines.next().ok_or("回调请求无效")?;
    let parts: Vec<_> = line.split(' ').collect();
    if parts.len() != 3 || parts[0] != "GET" || parts[2] != "HTTP/1.1" {
        return Err("回调请求无效".into());
    }
    let host = format!("127.0.0.1:{port}");
    let hosts: Vec<_> = lines
        .filter_map(|l| l.split_once(':'))
        .filter(|(k, _)| k.eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.trim())
        .collect();
    if hosts != vec![host.as_str()] {
        return Err("回调服务器不匹配".into());
    }
    let url =
        tauri::Url::parse(&format!("http://{host}{}", parts[1])).map_err(|_| "回调地址无效")?;
    if url.path() != "/lumo-native/callback" || url.fragment().is_some() {
        return Err("回调路径无效".into());
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    if pairs.len() != 2
        || pairs
            .iter()
            .filter(|(k, v)| k == "state" && v == state)
            .count()
            != 1
    {
        return Err("登录回调状态不匹配".into());
    }
    let code = pairs
        .iter()
        .find(|(k, _)| k == "code")
        .ok_or("缺少登录代码")?
        .1
        .to_string();
    if URL_SAFE_NO_PAD
        .decode(&code)
        .map_or(true, |v| v.len() != 32)
    {
        return Err("登录代码无效".into());
    };
    Ok(code)
}
fn receive(
    listener: TcpListener,
    state: String,
    origin: String,
    generation: u64,
) -> Result<String, String> {
    listener
        .set_nonblocking(true)
        .map_err(|_| "无法监听登录回调")?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法读取回调端口")?
        .port();
    let until = Instant::now() + Duration::from_secs(300);
    while Instant::now() < until && current(&origin, generation) {
        match listener.accept() {
            Ok((mut stream, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                };
                // macOS inherits the listener's nonblocking mode on accept.
                // Wait for the full callback request, bounded by the read timeout.
                stream
                    .set_nonblocking(false)
                    .map_err(|_| "无法读取登录回调")?;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut bytes = Vec::new();
                let mut buf = [0u8; 2048];
                while bytes.len() < 8192 {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            bytes.extend_from_slice(&buf[..n]);
                            if bytes.windows(4).any(|x| x == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let result = String::from_utf8(bytes)
                    .map_err(|_| "回调请求无效".to_string())
                    .and_then(|raw| callback_request(&raw, port, &state));
                let ok = result.is_ok();
                let body = if ok {
                    "登录成功，请返回 Lumo。"
                } else {
                    "登录回调无效。"
                };
                let status = if ok { "200 OK" } else { "400 Bad Request" };
                let reply=format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",body.len());
                let _ = stream.write_all(reply.as_bytes());
                if ok {
                    return result;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(_) => return Err("登录回调监听失败".into()),
        }
    }
    Err("登录已取消或超时".into())
}
async fn perform(
    app: &AppHandle,
    origin: &str,
    label: &str,
    generation: u64,
    interactive: bool,
) -> Result<(), String> {
    let saved = load(origin)?;
    let window_id = saved
        .as_ref()
        .map(|x| x.window_id.clone())
        .unwrap_or_else(opaque);
    let value = if let Some(saved) = saved {
        if saved.logout_pending {
            request(
                origin,
                "revoke",
                json!({"origin":origin,"window_id":window_id,"refresh_token":saved.refresh_token}),
            )
            .await?;
            key(origin)?
                .delete_credential()
                .map_err(|_| "无法清理已退出的登录凭据")?;
            return Err("账号已退出，请重新点击企业登录".into());
        }
        match request(
            origin,
            "refresh",
            json!({"origin":origin,"window_id":window_id,"refresh_token":saved.refresh_token}),
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                if !e.contains("(401)") {
                    return Err(e);
                }
                key(origin)?
                    .delete_credential()
                    .map_err(|_| "无法清理已失效的登录凭据")?;
                if !interactive {
                    return Err(e);
                };
                login(origin, &window_id, generation).await?
            }
        }
    } else {
        if !interactive {
            return Ok(());
        };
        login(origin, &window_id, generation).await?
    };
    let tokens: Tokens = serde_json::from_value(value).map_err(|_| "登录令牌响应无效")?;
    if tokens.token.len() != 43
        || tokens.refresh_token.len() != 43
        || tokens.principal.realm.is_empty()
        || tokens.principal.user_id.is_empty()
    {
        return Err("登录令牌响应无效".into());
    }
    // The per-origin operation lock lets logout wait for a refresh response.
    // Persist its newest credential even after cancellation, so offline revoke
    // never loses the only usable refresh token.
    let (installed, cancelled) = {
        let active = ACTIVE.lock().map_err(|_| "登录状态不可用")?;
        let cancelled = active.get(origin) != Some(&generation);
        let stored = serde_json::to_string(&Stored {
            origin: origin.into(),
            window_id: window_id.clone(),
            refresh_token: tokens.refresh_token.clone(),
            logout_pending: cancelled,
        })
        .map_err(|_| "无法保存登录信息")?;
        (key(origin)?.set_password(&stored).is_ok(), cancelled)
    };
    if !installed {
        let _ = request(
            origin,
            "revoke",
            json!({"origin":origin,"window_id":window_id,"refresh_token":tokens.refresh_token}),
        )
        .await;
        return Err("系统凭据存储拒绝保存登录，服务器会话已撤销".into());
    }
    if cancelled || !current(origin, generation) {
        return Err("登录已取消".into());
    }
    let window = app.get_webview_window(label).ok_or("服务器窗口已关闭")?;
    let url = tauri::Url::parse(origin).map_err(|_| "服务器地址无效")?;
    // Cookies are confined to this separate ephemeral webview. No token is put
    // in JavaScript, navigation URLs, the address book, or the local DSH window.
    let cookie = tauri::webview::Cookie::build(("lumo_auth_session", tokens.token))
        .domain(url.host_str().ok_or("服务器地址无效")?.to_string())
        .path("/")
        .http_only(true)
        .secure(url.scheme() == "https")
        .same_site(cookie::SameSite::Strict)
        .build();
    if !current(origin, generation) {
        return Err("登录已取消".into());
    }
    window
        .set_cookie(cookie)
        .map_err(|_| "无法设置服务器登录会话")?;
    // The BFF authenticates the cookie and selects its configured workbench.
    // Both exchange and refresh land here without reopening the login page.
    window
        .navigate(
            format!("{origin}/auth/native/landing")
                .parse()
                .map_err(|_| "服务器地址无效")?,
        )
        .map_err(|_| "无法打开服务器工作台")?;
    Ok(())
}
async fn login(origin: &str, window_id: &str, generation: u64) -> Result<Value, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| "无法创建本机登录回调")?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法读取回调端口")?
        .port();
    let verifier = opaque();
    let state = opaque();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let prepared=request(origin,"prepare",json!({"origin":origin,"window_id":window_id,"redirect_uri":format!("http://127.0.0.1:{port}/lumo-native/callback"),"state":state,"challenge":challenge})).await?;
    let authorization = prepared
        .get("authorization_url")
        .and_then(Value::as_str)
        .ok_or("缺少浏览器登录地址")?;
    let url: tauri::Url = authorization.parse().map_err(|_| "登录地址无效")?;
    if url.origin().ascii_serialization() != origin
        || url.path() != "/auth/native/start"
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("浏览器登录服务器不匹配".into());
    }
    if !current(origin, generation) {
        return Err("登录已取消".into());
    };
    launch_browser(authorization)?;
    let owned = origin.to_string();
    let code =
        tauri::async_runtime::spawn_blocking(move || receive(listener, state, owned, generation))
            .await
            .map_err(|_| "登录回调失败")??;
    request(
        origin,
        "exchange",
        json!({"origin":origin,"window_id":window_id,"code":code,"verifier":verifier}),
    )
    .await
}
pub fn start(app: &AppHandle, origin: &str, label: &str, interactive: bool) {
    let Ok(origin) = crate::server_book::origin(origin) else {
        return;
    };
    let Some(generation) = reserve(&origin, false) else {
        return;
    };
    let app = app.clone();
    let label = label.to_string();
    let Ok(operation) = operation(&origin) else {
        finish(&origin, generation);
        return;
    };
    tauri::async_runtime::spawn(async move {
        let _guard = operation.lock().await;
        if !current(&origin, generation) {
            return;
        }
        let result = perform(&app, &origin, &label, generation, interactive).await;
        if current(&origin, generation) {
            if let Err(error) = result {
                super::log_stage(&app, &error);
                if interactive {
                    if let Some(window) = app.get_webview_window(&label) {
                        let _ = window.set_title(&format!("企业登录未完成 · {error} · Lumo"));
                    }
                }
            };
            finish(&origin, generation);
        }
    });
}
pub fn logout(app: &AppHandle, origin: &str, label: &str) {
    // Reserve synchronously before clearing or navigating the webview.
    let Some(generation) = reserve(origin, true) else {
        return;
    };
    // Mark any existing credential before returning to the event loop. A crash
    // while an in-flight refresh is draining must not resume the old login.
    let pending = match mark_pending(origin) {
        Ok(saved) => saved,
        Err(error) => {
            super::log_stage(app, &error);
            None
        }
    };
    let Ok(operation) = operation(origin) else {
        return;
    };
    let app = app.clone();
    let origin = origin.to_string();
    let label = label.to_string();
    clear_session(&app, &origin, &label, false);
    tauri::async_runtime::spawn(async move {
        let _guard = operation.lock().await;
        if !current(&origin, generation) {
            return;
        }
        let result = async {
            if let Some(mut saved) = load(&origin)?.or(pending) {
                saved.logout_pending = true;
                let persist = key(&origin)?.set_password(&serde_json::to_string(&saved).map_err(|_| "无法记录退出状态")?);
                if persist.is_err() { super::log_stage(&app, "无法记录退出状态，正在请求服务器撤销"); }
                // Persist the tombstone before navigation can trigger restore.
                clear_session(&app, &origin, &label, true);
                request(&origin, "revoke", json!({"origin":origin,"window_id":saved.window_id,"refresh_token":saved.refresh_token})).await?;
                key(&origin)?.delete_credential().map_err(|_| "无法清理已退出的登录凭据")?;
            } else { clear_session(&app, &origin, &label, true); }
            Ok::<(), String>(())
        }.await;
        if let Err(error) = result {
            clear_session(&app, &origin, &label, true);
            super::log_stage(&app, &format!("退出尚未完成：{error}"));
            // Keep the origin reserved on any failure. Restart retries only
            // a persisted pending revoke; an explicit second logout can retry.
            return;
        }
        finish(&origin, generation);
    });
}
fn mark_pending(origin: &str) -> Result<Option<Stored>, String> {
    let _guard = ACTIVE.lock().map_err(|_| "登录状态不可用")?;
    let entry = key(origin)?;
    let mut saved = read_stored(&entry, origin)?;
    if let Some(saved) = saved.as_mut() {
        persist_pending(&entry, saved)?;
    }
    Ok(saved)
}
fn persist_pending(entry: &keyring::Entry, saved: &mut Stored) -> Result<(), String> {
    saved.logout_pending = true;
    let raw = serde_json::to_string(saved).map_err(|_| "无法记录退出状态")?;
    if entry.set_password(&raw).is_err() {
        entry
            .delete_credential()
            .map_err(|_| "系统凭据库拒绝写入或删除，退出尚未完成")?;
    }
    Ok(())
}
fn clear_session(app: &AppHandle, origin: &str, label: &str, navigate: bool) {
    if let Some(window) = app.get_webview_window(label) {
        if let Ok(url) = tauri::Url::parse(origin) {
            let cookie = tauri::webview::Cookie::build(("lumo_auth_session", ""))
                .domain(url.host_str().unwrap_or_default().to_string())
                .path("/")
                .build();
            let _ = window.delete_cookie(cookie);
        }
        if navigate {
            if let Ok(url) = format!("{origin}/auth/login").parse() {
                let _ = window.navigate(url);
            }
        }
    }
}

#[cfg(test)]
#[path = "server_login_tests.rs"]
mod tests;
