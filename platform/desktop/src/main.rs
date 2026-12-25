use std::{
    env, fs,
    fs::OpenOptions,
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

mod acp_launch;
mod dev_agents;
mod dev_catalog;
mod dev_memory;
mod dev_tools;
mod memory_sync;
mod device_actions;
mod device_exec;
mod device_server;
mod desktop_connections;
mod server_book;
mod server_workspace;
mod server_login;
mod pet;
mod pet_acp;
mod runtime_lifecycle;
mod runtime_probe;

use runtime_probe::{Check, RuntimeProbe};

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "lumo-tray";
const MENU_SHOW: &str = "show";
const MENU_LOG: &str = "log";
const MENU_LOCAL: &str = "local-mode";
const MENU_PET_SHOW: &str = "pet-show";
const MENU_PET_HIDE: &str = "pet-hide";
const MENU_QUIT: &str = "quit";
const DEFAULT_WEB_PORT: u16 = 3080;
// 冷启动要加载 800+ 个包的模块图，慢机器上首启动可到 40 秒以上；30 秒的旧上限会把
// 一个还在正常加载的 runtime 误判成失败。窗口已经不再被阻塞，这个上限只决定何时放弃。
const BOOT_DEADLINE: Duration = Duration::from_secs(120);

/// 把 WKWebView 的原生函数源码归一化成 V8 的单行形式。
///
/// WebKit 的 `Function.prototype.toString.call(Object)` 是
/// `"function Object() {\n    [native code]\n}"`，V8 是 `"function Object() { [native code] }"`。
/// dsh 的 @deepseek-ai/dsh-util-values 用后者做等值比较
/// （packages/util/values/src/index.ts 的 hasIntrinsicConstructor），于是在 WebKit 里
/// 该断言恒假：JSON 校验把合法载荷判为非法，`expandAssistantStream` 抛错并打断
/// session-controller 的事件订阅，此后助手回复与工具卡片不再渲染（历史会话只剩注入行）。
/// Safari 同样复现，Chrome 正常。上游修好后可移除本 shim。
const INTRINSIC_TO_STRING_SHIM: &str = r#"(() => {
  const original = Function.prototype.toString;
  Function.prototype.toString = function () {
    const source = original.call(this);
    return source.includes('[native code]') ? source.replace(/\s+/g, ' ') : source;
  };
})();"#;

struct LocalRuntime(Mutex<Option<Child>>);

struct RuntimeShutdown(AtomicBool);

struct RuntimeLogPath(PathBuf);

struct ShellStarted(Instant);

impl Drop for LocalRuntime {
    fn drop(&mut self) {
        if let Ok(process) = self.0.get_mut() {
            if let Some(process) = process.as_mut() {
                terminate_process_tree(process);
            }
        }
    }
}

/// 把壳自身的阶段时间写进 runtime.log：用户机器上“打开很久才显示”时，
/// 这是唯一能区分“壳没起来”“runtime 没起来”“端口没就绪”的证据。
fn log_stage(app: &AppHandle, stage: &str) {
    let elapsed = app
        .try_state::<ShellStarted>()
        .map(|started| started.0.elapsed().as_millis())
        .unwrap_or(0);
    let line = format!("lumo-desktop: [+{elapsed} ms] {stage}\n");
    eprint!("{line}");
    if let Some(path) = app.try_state::<RuntimeLogPath>() {
        if let Some(parent) = path.0.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path.0) {
            let _ = file.write_all(line.as_bytes());
        }
    }
}

fn workspace_runtime() -> Option<String> {
    let mut directory = env::current_exe().ok()?.parent()?.to_path_buf();
    // Support both target/{debug,release}/bundle/macos/Lumo.app and a copied
    // dist/Lumo.app while keeping the release shell independent of a fixed
    // checkout path.
    for _ in 0..12 {
        let runtime = directory.join(if cfg!(target_os = "windows") {
            "local-runtime.cmd"
        } else {
            "local-runtime.sh"
        });
        if runtime.is_file() {
            return Some(runtime.to_string_lossy().into_owned());
        }
        directory = directory.parent()?.to_path_buf();
    }
    None
}

fn bundled_runtime(app: &AppHandle) -> Option<String> {
    let resource_dir = app.path().resource_dir().ok()?;
    let executable_dir = env::current_exe().ok()?.parent()?.to_path_buf();
    let contents_dir = executable_dir.parent().map(|path| path.to_path_buf());
    let mut candidates = vec![
        resource_dir.join("runtime").join("lumo-runtime.sh"),
        resource_dir.join("runtime").join("lumo-runtime.cmd"),
        resource_dir.join("lumo-runtime.sh"),
        resource_dir.join("lumo-runtime.cmd"),
        resource_dir
            .join("_up_")
            .join("runtime")
            .join("lumo-runtime.sh"),
        resource_dir
            .join("_up_")
            .join("runtime")
            .join("lumo-runtime.cmd"),
        resource_dir
            .join("_up_")
            .join("desktop-runtime")
            .join("lumo-runtime.sh"),
        resource_dir
            .join("_up_")
            .join("desktop-runtime")
            .join("lumo-runtime.cmd"),
    ];
    if let Some(contents) = contents_dir {
        candidates.push(
            contents
                .join("Resources")
                .join("runtime")
                .join("lumo-runtime.sh"),
        );
        candidates.push(
            contents
                .join("Resources")
                .join("runtime")
                .join("lumo-runtime.cmd"),
        );
        candidates.push(contents.join("Resources").join("lumo-runtime.sh"));
        candidates.push(contents.join("Resources").join("lumo-runtime.cmd"));
    }
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

fn runtime_binary(app: &AppHandle) -> String {
    env::var("LUMO_LOCAL_RUNTIME")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| bundled_runtime(app))
        .or_else(workspace_runtime)
        .or_else(compiled_workspace_runtime)
        .unwrap_or_else(|| {
            if cfg!(target_os = "windows") {
                "lumo-dsh-node.cmd".to_string()
            } else {
                "lumo-dsh-node".to_string()
            }
        })
}

#[cfg(debug_assertions)]
fn compiled_workspace_runtime() -> Option<String> {
    let runtime = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(if cfg!(target_os = "windows") {
        "local-runtime.cmd"
    } else {
        "local-runtime.sh"
    });
    runtime
        .is_file()
        .then(|| runtime.to_string_lossy().into_owned())
}

#[cfg(not(debug_assertions))]
fn compiled_workspace_runtime() -> Option<String> {
    None
}

/// Poll the local Web port until it answers, the child exits, or the deadline
/// passes. `on_tick` gets the elapsed seconds so the boot page can show progress.
fn wait_for_web_server(
    app: &AppHandle,
    port: &str,
    deadline: Instant,
    mut on_tick: impl FnMut(u64),
) -> Result<(), String> {
    let port = port
        .parse::<u16>()
        .map_err(|error| format!("本地 Web 端口无效 `{port}`：{error}"))?;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let started = Instant::now();
    let mut last_tick = 0;

    loop {
        if let Some(status) = runtime_exit_status(app)? {
            return Err(format!("本地 DSH runtime 提前退出：{status}"));
        }

        let last_error = match probe_web_server(address) {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };
        let now = Instant::now();
        if now >= deadline {
            return Err(format!(
                "本地 DSH Web 服务在 {} 秒内未就绪（127.0.0.1:{port}）：{last_error}",
                BOOT_DEADLINE.as_secs()
            ));
        }
        let elapsed = now.duration_since(started).as_secs();
        if elapsed != last_tick {
            last_tick = elapsed;
            on_tick(elapsed);
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn runtime_exit_status(app: &AppHandle) -> Result<Option<std::process::ExitStatus>, String> {
    if app.state::<RuntimeShutdown>().0.load(Ordering::SeqCst) {
        return Err("应用正在退出".to_string());
    }
    let runtime = app.state::<LocalRuntime>();
    let mut guard = runtime
        .0
        .lock()
        .map_err(|_| "本地 DSH runtime 状态锁已损坏".to_string())?;
    match guard.as_mut() {
        None => Err("本地运行时进程未登记".to_string()),
        Some(child) => child
            .try_wait()
            .map_err(|error| format!("无法检查本地 DSH runtime：{error}")),
    }
}

fn probe_web_server(address: SocketAddr) -> Result<(), String> {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(250))
        .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_millis(250)))
        .map_err(|error| error.to_string())?;
    stream
        .write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|error| error.to_string())?;
    let mut response = [0; 1024];
    let size = stream
        .read(&mut response)
        .map_err(|error| error.to_string())?;
    let status = String::from_utf8_lossy(&response[..size]);
    let status_line = status.lines().next().unwrap_or("无 HTTP 状态");
    // A listening DSH Web server is ready even when the root route answers
    // with a redirect or an auth/status response. Requiring exactly 200 here
    // incorrectly sent a healthy packaged runtime to the startup diagnostic.
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok());
    if status_line.starts_with("HTTP/1.") && status_code.is_some_and(|code| (200..500).contains(&code)) {
        Ok(())
    } else {
        Err("尚未收到可用的 Web 服务响应".to_string())
    }
}

/// Pick a port that this runtime can own before spawning it.
///
/// A plain readiness probe cannot distinguish the newly spawned DSH server
/// from an unrelated process already listening on the same port. Keep the
/// stable default when it is free; when the default is occupied, use an OS
/// assigned loopback port so the child cannot mistake somebody else's HTTP
/// response for its own readiness. `LUMO_LOCAL_WEB_PORT` is treated as a
/// preferred port, not a hard reservation, so preview launches get the same
/// stale-process recovery as packaged launches.
fn select_web_port() -> Result<u16, String> {
    let requested = env::var("LUMO_LOCAL_WEB_PORT").unwrap_or_else(|_| "3080".to_string());
    let requested_port = requested
        .parse::<u16>()
        .map_err(|error| format!("本地 Web 端口无效 `{requested}`：{error}"))?;
    if requested_port == 0 {
        return Err("本地 Web 端口不能是 0".to_string());
    }

    let requested_address = SocketAddr::from(([127, 0, 0, 1], requested_port));
    match TcpListener::bind(requested_address) {
        Ok(listener) => {
            drop(listener);
            Ok(requested_port)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
                .map_err(|fallback| format!("无法选择空闲本地 Web 端口：{fallback}"))?;
            let port = listener
                .local_addr()
                .map_err(|fallback| format!("无法读取空闲本地 Web 端口：{fallback}"))?
                .port();
            drop(listener);
            Ok(port)
        }
        Err(error) => Err(format!(
            "本地 Web 端口 {requested_port} 无法监听（127.0.0.1）：{error}",
        )),
    }
}

fn register_runtime(app: &AppHandle, child: Child) -> Result<(), String> {
    let mut child = Some(child);
    let shutdown = app.state::<RuntimeShutdown>();
    match app.state::<LocalRuntime>().0.lock() {
        Ok(mut guard) => {
            if !shutdown.0.load(Ordering::SeqCst) {
                *guard = child.take();
                return Ok(());
            }
        }
        Err(_) => {
            if let Some(mut child) = child.take() {
                terminate_process_tree(&mut child);
            }
            return Err("本地 DSH runtime 状态锁已损坏".to_string());
        }
    }

    if let Some(mut child) = child {
        terminate_process_tree(&mut child);
    }
    Err("应用正在退出，本地 DSH runtime 未继续运行".to_string())
}

/// Spawn the bundled runtime and record the child in managed state. Returns the
/// local Web URL to navigate to once the port answers.
fn spawn_runtime(app: &AppHandle) -> Result<(String, RuntimeProbe), String> {
    if app.state::<RuntimeShutdown>().0.load(Ordering::SeqCst) {
        return Err("应用正在退出，本地 DSH runtime 未启动".to_string());
    }
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法解析应用数据目录：{error}"))?;
    fs::create_dir_all(&data_dir)
        .map_err(|error| format!("无法创建应用数据目录 {}：{error}", data_dir.display()))?;
    let sqlite_path = data_dir.join("lumo.sqlite");
    let runtime_log_path = app.state::<RuntimeLogPath>().0.clone();
    let port = select_web_port()?;
    let probe = RuntimeProbe { port, marker: uuid::Uuid::new_v4().simple().to_string() };
    let port_text = port.to_string();
    if port != DEFAULT_WEB_PORT {
        log_stage(app, &format!("3080 已被占用，改用本地 Web 端口 {port}"));
    }
    let state_dir = data_dir.join("runtime");
    // dsh web 的浏览器鉴权靠每个进程随机的 launch token；桌面产品不打印 URL，
    // 由 lumo-platform-ui 插件在装配完成后把带 token 的入口写到这个文件。
    // 上一进程留下的旧 token 对新进程无效，spawn 前先清掉。
    let handoff_file = state_dir.join("web-url");
    if let Err(error) = fs::remove_file(&handoff_file) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("无法清理上次的工作台入口：{error}"));
        }
    }
    // P1 设备动作：本机 127.0.0.1 + token 调用面；失败只记日志，不影响 runtime 启动。
    let device_actions_file = device_server::start(&data_dir, &state_dir, desktop_connections::agent_binary(app)).unwrap_or_else(|e| { log_stage(app, &e); PathBuf::new() });

    // The desktop worker is deliberately a child process rather than a second
    // copy of the control plane. It owns one SQLite file and never receives
    // RocketMQ, Nacos, MinIO, PostgreSQL or Redis URLs.
    let runtime = runtime_binary(app);
    log_stage(app, &format!("准备启动 runtime：{runtime}"));
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&runtime_log_path)
        .map_err(|error| {
            format!(
                "无法创建 runtime 日志 {}：{error}",
                runtime_log_path.display()
            )
        })?;
    let stderr = log_file
        .try_clone()
        .map_err(|error| format!("无法准备 runtime 日志：{error}"))?;
    let mut command = if cfg!(target_os = "windows") {
        let mut command = Command::new("cmd.exe");
        command.arg("/C").arg(&runtime);
        command
    } else {
        Command::new(&runtime)
    };
    command
        .env("LUMO_DEPLOYMENT_MODE", "local")
        .env("LUMO_DSH_PROFILE", "web")
        .env("LUMO_WEB_PORT", &port_text)
        .env("LUMO_SQLITE_PATH", &sqlite_path)
        .env("DSH_HOME", data_dir.join("dsh"))
        .env("LUMO_RUNTIME_STATE_DIR", &state_dir)
        .env("LUMO_DESKTOP_HANDOFF_FILE", &handoff_file)
        .env("LUMO_DESKTOP_PROBE_ID", &probe.marker)
        .env("LUMO_DEVICE_ACTIONS_FILE", &device_actions_file)
        .env_remove("LUMO_PG_DSN")
        .env_remove("LUMO_REDIS_URL")
        .env_remove("LUMO_NACOS_ADDR")
        .env_remove("LUMO_MINIO_ENDPOINT")
        .env_remove("LUMO_CONNECTOR_GATEWAY_URL")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(stderr));
    // lumo-runtime.sh exec 成 dsh-node，dsh-node 再 spawn 真正的 dsh Web 进程。给整棵树
    // 一个独立进程组，退出时才能一次性收干净，不会留下占着 3080 端口的孤儿。
    #[cfg(unix)]
    command.process_group(0);
    let child = command
        .spawn()
        .map_err(|error| format!("无法启动本地 DSH runtime `{runtime}`：{error}"))?;
    log_stage(app, &format!("runtime 已 spawn（pid {}）", child.id()));
    register_runtime(app, child)?;
    runtime_lifecycle::stage(app, "启动本地进程");
    let deadline = Instant::now() + BOOT_DEADLINE;

    let log_display = runtime_log_path.display().to_string();
    boot_eval(
        app,
        &format!("window.__lumoBoot?.logPath({})", js_string(&log_display)),
    );
    wait_for_web_server(app, &port_text, deadline, |elapsed| {
        boot_eval(
            app,
            &format!(
                "window.__lumoBoot?.status({})",
                js_string(&format!("等待 127.0.0.1:{port} 就绪…（已 {elapsed} 秒）"))
            ),
        );
    })?;
    log_stage(app, &format!("127.0.0.1:{port} 已就绪"));
    runtime_lifecycle::stage(app, "等待 Web 服务");
    let base_url = format!("http://127.0.0.1:{port}");
    boot_eval(app, "window.__lumoBoot?.status(\"等待工作台入口…\")");
    let url = wait_for_handoff(app, &handoff_file, &base_url, &probe, deadline)?;
    runtime_lifecycle::stage(app, "装配插件并验证入口");
    log_stage(app, "已取得带 token 的工作台入口");
    Ok((url, probe))
}

/// 等插件装配与故障恢复完成，取得经过鉴权的本地入口后再离开启动页。
fn wait_for_handoff(app: &AppHandle, file: &PathBuf, base_url: &str, probe: &RuntimeProbe, deadline: Instant) -> Result<String, String> {
    let started = Instant::now();
    let mut last_tick = 0;
    let expected_prefix = format!("{base_url}/");
    loop {
        if let Some(status) = runtime_exit_status(app)? {
            return Err(format!("本地 DSH runtime 提前退出：{status}"));
        }
        if let Ok(content) = fs::read_to_string(file) {
            let url = content.trim();
            if url.starts_with(&expected_prefix) && probe.ready() {
                if let Some(status) = runtime_exit_status(app)? {
                    return Err(format!("本地 DSH runtime 提前退出：{status}"));
                }
                return Ok(url.to_string());
            }
            if !url.is_empty() && !url.starts_with(&expected_prefix) {
                return Err(format!("握手文件 {} 指向了非本地地址", file.display()));
            }
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(format!(
                "{} 秒内未取得工作台入口（{}），请查看运行时日志中的插件装配错误",
                BOOT_DEADLINE.as_secs(),
                file.display()
            ));
        }
        let elapsed = now.duration_since(started).as_secs();
        if elapsed != last_tick {
            last_tick = elapsed;
            boot_eval(
                app,
                &format!(
                    "window.__lumoBoot?.status({})",
                    js_string(&format!("正在装配工作台并恢复插件…（已 {elapsed} 秒）"))
                ),
            );
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// Run the boot sequence on a worker thread so the window shows immediately
/// instead of the app sitting invisible in the Dock for the whole cold start.
fn boot_runtime_in_background(app: AppHandle) {
    thread::spawn(move || {
        let result = match spawn_runtime(&app) {
            Ok((url, probe)) => match url.parse::<tauri::Url>() {
                Ok(parsed) => {
                    log_stage(&app, "切换到工作台");
                    if let Some(window) = main_window(&app) {
                        pet::runtime_ready(&app, parsed.clone());
                        if let Err(error) = window.navigate(parsed.clone()) {
                            Err(format!("无法打开本地 Web 地址：{error}"))
                        } else {
                            runtime_lifecycle::monitor(&app, probe);
                            Ok(())
                        }
                    } else {
                        Err("主窗口已关闭，本地 DSH runtime 未继续运行".to_string())
                    }
                }
                Err(error) => Err(format!("本地 Web 地址无效：{error}")),
            },
            Err(message) => Err(message),
        };
        if let Err(message) = result {
            if app.state::<RuntimeShutdown>().0.load(Ordering::SeqCst) {
                return;
            }
            report_boot_failure(&app, &message);
        }
    });
}

fn report_boot_failure(app: &AppHandle, message: &str) {
    pet::runtime_failed(app);
    stop_child(app);
    log_stage(app, message);
    if let Some(window) = main_window(app) {
        let _ = window.set_title("Lumo — 本地运行时未启动");
    }
    runtime_lifecycle::failed(app, message);
}

fn boot_eval(app: &AppHandle, script: &str) {
    if let Some(window) = main_window(app) {
        let _ = window.eval(script);
    }
}

/// JSON-encode a string for safe interpolation into `eval`. The boot page only
/// ever puts it into `textContent`, so escaping the JS literal is all that is needed.
fn js_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for character in value.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            '<' => out.push_str("\\u003c"),
            character if (character as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", character as u32))
            }
            character => out.push(character),
        }
    }
    out.push('"');
    out
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN_WINDOW)
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn kill_runtime(app: &AppHandle) {
    if let Some(shutdown) = app.try_state::<RuntimeShutdown>() {
        shutdown.0.store(true, Ordering::SeqCst);
    }
    desktop_connections::shutdown();
    stop_child(app);
}

fn stop_child(app: &AppHandle) {
    if let Some(runtime) = app.try_state::<LocalRuntime>() {
        if let Ok(mut child) = runtime.0.lock() {
            if let Some(process) = child.as_mut() {
                terminate_process_tree(process);
            }
            *child = None;
        }
    }
}

/// dsh-node 只把 SIGTERM/SIGINT 转发给它拉起的 dsh 进程；`Child::kill` 发的是 SIGKILL，
/// 父进程立即消失而孙进程活下来。先给整个进程组 SIGTERM，留几秒优雅退出，再 SIGKILL 兜底。
#[cfg(unix)]
fn terminate_process_tree(process: &mut Child) {
    if matches!(process.try_wait(), Ok(Some(_))) {
        return;
    }
    let group = -(process.id() as i32);
    unsafe {
        libc::kill(group, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        match process.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }
    if matches!(process.try_wait(), Ok(Some(_))) {
        return;
    }
    unsafe {
        libc::kill(group, libc::SIGKILL);
    }
    let _ = process.wait();
}

#[cfg(windows)]
fn terminate_process_tree(process: &mut Child) {
    let pid = process.id().to_string();
    let _ = Command::new("taskkill")
        .args(["/PID", &pid, "/T", "/F"])
        .status();
    let _ = process.wait();
}

#[cfg(not(any(unix, windows)))]
fn terminate_process_tree(process: &mut Child) {
    let _ = process.kill();
    let _ = process.wait();
}

#[tauri::command]
fn open_runtime_log(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅本地窗口可以打开运行时日志".into());
    }
    open_runtime_log_path(&app)
}

fn open_runtime_log_path(app: &AppHandle) -> Result<(), String> {
    let path = app.state::<RuntimeLogPath>().0.clone();
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg("-R").arg(&path).spawn();
    #[cfg(target_os = "windows")]
    let result = Command::new("explorer")
        .arg(format!("/select,{}", path.display()))
        .spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let result = Command::new("xdg-open")
        .arg(path.parent().unwrap_or(&path))
        .spawn();
    result
        .map(|_| ())
        .map_err(|error| format!("无法打开 runtime 日志位置 {}：{error}", path.display()))
}

fn reveal_runtime_log(app: &AppHandle) {
    if let Err(error) = open_runtime_log_path(app) {
        eprintln!("lumo-desktop: {error}");
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItemBuilder::with_id(MENU_SHOW, "显示 Lumo").build(app)?;
    let local = MenuItemBuilder::with_id(MENU_LOCAL, "返回本地模式").build(app)?;
    let log = MenuItemBuilder::with_id(MENU_LOG, "查看运行时日志").build(app)?;
    let pet_show = MenuItemBuilder::with_id(MENU_PET_SHOW, "显示桌面伙伴").build(app)?;
    let pet_hide = MenuItemBuilder::with_id(MENU_PET_HIDE, "隐藏桌面伙伴").build(app)?;
    let quit = MenuItemBuilder::with_id(MENU_QUIT, "退出 Lumo").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&show)
        .item(&local)
        .item(&pet_show)
        .item(&pet_hide)
        .item(&log)
        .separator()
        .item(&quit)
        .build()?;
    // 菜单栏用单色模板图标：macOS 会按亮/暗菜单栏自动着色，和系统图标一致。
    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .icon_as_template(false)
        .tooltip("Lumo")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW => server_workspace::show_active_workspace(app),
            MENU_LOCAL => server_workspace::return_local(app),
            MENU_LOG => reveal_runtime_log(app),
            MENU_PET_SHOW => {
                if let Err(error) = pet::show(app) {
                    log_stage(app, &format!("无法显示桌宠：{error}"));
                }
            }
            MENU_PET_HIDE => {
                if let Err(error) = pet::hide(app) {
                    log_stage(app, &format!("无法隐藏桌宠：{error}"));
                }
            }
            MENU_QUIT => {
                kill_runtime(app);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn main() {
    let shell_started = Instant::now();
    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("lumo-pet", |_context, request| pet::asset(request))
        .setup(move |app| {
            let handle = app.handle().clone();
            let log_path = handle
                .path()
                .app_data_dir()
                .map(|dir| dir.join("runtime.log"))
                .unwrap_or_else(|_| PathBuf::from("runtime.log"));
            app.manage(ShellStarted(shell_started));
            app.manage(runtime_lifecycle::Lifecycle::new(shell_started));
            app.manage(RuntimeLogPath(log_path));
            app.manage(LocalRuntime(Mutex::new(None)));
            app.manage(RuntimeShutdown(AtomicBool::new(false)));
            log_stage(&handle, "壳进入 setup");

            // The window comes up on the bundled boot page first; the worker
            // thread swaps it for the real workbench once the port answers.
            // 标题栏跟随产品主题：Lumo 的四套主题（见 dsh-plugins/lumo-ui/src/theme-catalog.ts）
            // 目前全是深色，所以窗口外观固定为 Dark，底色取默认主题 obsidian-signal 的
            // 基色 #0b0e11——启动页、切换到工作台之间以及窗口尺寸变化露出的边缘都不会
            // 再闪出系统浅灰标题栏。
            let navigation_handle = handle.clone();
            let popup_handle = handle.clone();
            WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("boot.html".into()))
                .title("Lumo")
                .theme(Some(tauri::Theme::Dark))
                .background_color(tauri::window::Color(0x0b, 0x0e, 0x11, 0xff))
                .inner_size(1440.0, 920.0)
                .min_inner_size(980.0, 680.0)
                .resizable(true)
                .initialization_script(INTRINSIC_TO_STRING_SHIM)
                .initialization_script("window.__LUMO_DESKTOP__ = true;")
                .initialization_script("if (location.protocol === 'http:' && location.hostname === '127.0.0.1' && location.pathname !== '/boot.html') window.__LUMO_RUNTIME_STATUS__ = 'ready';")
                .initialization_script(pet::EXTERNAL_LINKS_SCRIPT)
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                        runtime_lifecycle::loaded(&window, payload.url());
                    }
                })
                .on_navigation(move |url| {
                    if url.scheme() == "lumo-workspace" {
                        if let Err(error) = server_workspace::handle_local_request(&navigation_handle, url) {
                            log_stage(&navigation_handle, &error);
                        }
                        return false;
                    }
                    if pet::allow_main_navigation(&navigation_handle, url) {
                        return true;
                    }
                    if let Err(error) = pet::handle_external_link_request(url) {
                        log_stage(&navigation_handle, &error);
                    }
                    false
                })
                .on_new_window(move |url, features| {
                    pet::open_workbench_popup(&popup_handle, url, features)
                })
                .build()?;
            log_stage(&handle, "主窗口已创建（启动页）");
            runtime_lifecycle::stage(&handle, "创建主窗口");
            if let Err(error) = pet::setup(&handle) {
                log_stage(&handle, &format!("桌面伙伴未能创建：{error}"));
            }
            if let Err(error) = build_tray(&handle) {
                eprintln!("lumo-desktop: failed to create tray icon: {error}");
            }
            log_stage(&handle, "菜单栏图标已创建");
            runtime_lifecycle::stage(&handle, "准备桌面服务");
            boot_runtime_in_background(handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == MAIN_WINDOW && matches!(event, tauri::WindowEvent::Focused(true)) {
                runtime_lifecycle::request_check(window.app_handle(), Check::Focus);
            }
            // 关闭主窗口就是退出应用；退出路径会杀掉它自己启动的 runtime 进程组。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == pet::WINDOW {
                    api.prevent_close();
                    let _ = pet::hide(window.app_handle());
                }
                if window.label() == MAIN_WINDOW {
                    let app = window.app_handle();
                    log_stage(app, "主窗口关闭，退出应用并清理 runtime");
                    kill_runtime(app);
                    app.exit(0);
                }
                if server_workspace::is_server_window(window.label()) {
                    server_workspace::return_local(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_runtime_log,
            runtime_lifecycle::retry_runtime_boot,
            pet::pet_snapshot,
            pet::pet_set_expanded,
            pet::pet_start_drag,
            pet::pet_hide,
            pet::pet_set_preferences,
            pet::pet_workspaces,
            pet::pet_dev_memory,
            pet::pet_dev_tools,
            pet::pet_cloud_workbench,
            pet::pet_dev_session,
            pet::pet_dev_transcript,
            pet::pet_dev_copy_context,
            pet::pet_dev_handoff,
            pet::pet_dev_goal,
            pet::pet_dev_library,
            pet::pet_dev_note,
            pet::pet_dev_open,
            pet::pet_dev_locate,
            pet::pet_open_workbench,
            memory_sync::pet_memory_sync,
            memory_sync::pet_memory_sync_run
        ])
        .build(tauri::generate_context!())
        .expect("error while building Lumo desktop");

    app.run(|app, event| match event {
        RunEvent::Resumed => runtime_lifecycle::request_check(app, Check::Wake),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => server_workspace::show_active_workspace(app),
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            let _ = pet::persist(app);
            kill_runtime(app);
        }
        _ => {}
    });
}
