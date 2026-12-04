//! Server mode uses a separate, unprivileged webview. Local runtime and native
//! handoffs keep their original window, origin and credentials throughout.
use sha2::{Digest, Sha256};
use tauri::{
    menu::{Menu, MenuItemBuilder, SubmenuBuilder},
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};

const PREFIX: &str = "server-workspace-";
const RETURN: &str = "workspace-local";
const LOGIN: &str = "workspace-login";
const LOGOUT: &str = "workspace-logout";

#[derive(Debug, PartialEq)]
enum Request {
    Local,
    Server(String),
}

fn request(url: &tauri::Url) -> Result<Request, String> {
    let invalid = "无效的工作模式切换请求";
    if url.scheme() != "lumo-workspace"
        || url.path() != "/"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid.into());
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    match url.host_str() {
        Some("local") if pairs.is_empty() => Ok(Request::Local),
        Some("server") if pairs.len() == 1 && pairs[0].0 == "origin" => {
            Ok(Request::Server(crate::server_book::origin(&pairs[0].1)?))
        }
        _ => Err(invalid.into()),
    }
}

fn same_server(origin: &str, url: &tauri::Url) -> bool {
    url.origin().ascii_serialization() == origin
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn is_server_window(label: &str) -> bool {
    label.starts_with(PREFIX)
}

pub fn show_active_workspace(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if is_server_window(&label) && window.is_visible().unwrap_or(false) {
            let _ = window.unminimize();
            let _ = window.set_focus();
            return;
        }
    }
    return_local(app);
}

pub fn return_local(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if is_server_window(&label) {
            let _ = window.hide();
        }
    }
    super::show_main_window(app);
}

/// Called only by the local main window's navigation callback. The destination
/// must also be present in the native address book, which never stores tokens.
pub fn handle_local_request(app: &AppHandle, url: &tauri::Url) -> Result<(), String> {
    let Request::Server(origin) = request(url)? else {
        return Err("当前已经是本地模式".into());
    };
    super::pet::connected_main(app)?;
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取桌面配置目录")?;
    let server = crate::server_book::read(&directory)?
        .into_iter()
        .find(|s| s.origin == origin)
        .ok_or("请先保存服务器地址")?;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(error) = open_server(&handle, &server) {
            super::log_stage(&handle, &error);
        }
    })
    .map_err(|_| "无法切换工作模式".into())
}

fn open_server(app: &AppHandle, server: &crate::server_book::Server) -> Result<(), String> {
    let origin = crate::server_book::origin(&server.origin)?;
    let label = format!("{PREFIX}{:x}", Sha256::digest(origin.as_bytes()));
    if app.get_webview_window(&label).is_none() {
        let login: tauri::Url = format!("{origin}/auth/login")
            .parse()
            .map_err(|_| "服务器地址无效")?;
        let back = MenuItemBuilder::with_id(RETURN, "返回本地模式")
            .accelerator("CmdOrCtrl+Shift+L")
            .build(app)
            .map_err(|e| e.to_string())?;
        let signin = MenuItemBuilder::with_id(LOGIN, "使用系统浏览器企业登录")
            .build(app)
            .map_err(|e| e.to_string())?;
        let signout = MenuItemBuilder::with_id(LOGOUT, "退出此服务器账号")
            .build(app)
            .map_err(|e| e.to_string())?;
        let modes = SubmenuBuilder::new(app, "工作模式")
            .item(&signin)
            .item(&signout)
            .item(&back)
            .build()
            .map_err(|e| e.to_string())?;
        let menu = Menu::default(app).map_err(|e| e.to_string())?;
        menu.append(&modes).map_err(|e| e.to_string())?;
        let nav_app = app.clone();
        let popup_app = app.clone();
        let menu_origin = origin.clone();
        let login_origin = origin.clone();
        let login_label = label.clone();
        WebviewWindowBuilder::new(app, &label, WebviewUrl::External(login))
            .title(format!("服务器模式 · {} · Lumo", server.name))
            .inner_size(1440.0, 920.0).min_inner_size(980.0, 680.0)
            .theme(Some(tauri::Theme::Dark)).background_color(tauri::window::Color(0x0b, 0x0e, 0x11, 0xff))
            // Ephemeral, separate cookie store: even loopback servers on other
            // ports must never inherit the local Host token or another login.
            .incognito(true)
            .initialization_script(super::INTRINSIC_TO_STRING_SHIM)
            .initialization_script("delete window.__LUMO_DESKTOP__; delete window.__lumoDesktopPet; window.__LUMO_SERVER_DESKTOP__ = true;")
            .initialization_script(super::pet::EXTERNAL_LINKS_SCRIPT)
            .menu(menu)
            .on_menu_event(move |window, event| { match event.id().as_ref() {
                RETURN => return_local(window.app_handle()),
                LOGIN => crate::server_login::start(window.app_handle(), &menu_origin, window.label(), true),
                LOGOUT => crate::server_login::logout(window.app_handle(), &menu_origin, window.label()),
                _ => ()
            } })
            .on_navigation(move |url| {
                if request(url) == Ok(Request::Local) {
                    let handle = nav_app.clone();
                    let _ = nav_app.run_on_main_thread(move || return_local(&handle));
                    return false;
                }
                if same_server(&origin, url) {
                    if url.path() == "/auth/oidc/start" { crate::server_login::start(&nav_app, &login_origin, &login_label, true); return false; }
                    if url.path() == "/auth/login" { crate::server_login::start(&nav_app, &login_origin, &login_label, false); }
                    return true;
                }
                // Only an explicit external-link click may leave this origin.
                if url.scheme() == "lumo-external" { let _ = super::pet::handle_external_link_request(url); }
                false
            })
            .on_new_window(move |url, features| super::pet::open_workbench_popup(&popup_app, url, features))
            .build().map_err(|e| format!("无法打开服务器工作台：{e}"))?;
    }
    crate::server_login::start(app, &server.origin, &label, false);
    let selected = app.get_webview_window(&label).ok_or("服务器窗口未创建")?;
    selected.show().map_err(|e| e.to_string())?;
    let _ = selected.unminimize();
    selected.set_focus().map_err(|e| e.to_string())?;
    for (other, window) in app.webview_windows() {
        if other == super::MAIN_WINDOW || (is_server_window(&other) && other != label) {
            let _ = window.hide();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(raw: &str) -> Result<Request, String> {
        request(&raw.parse().unwrap())
    }
    #[test]
    fn only_switches_to_valid_platform_origins_or_returns_local() {
        assert_eq!(parse("lumo-workspace://local/"), Ok(Request::Local));
        assert_eq!(
            parse("lumo-workspace://server/?origin=https%3A%2F%2FTEAM.example"),
            Ok(Request::Server("https://team.example".into()))
        );
        assert_eq!(
            parse("lumo-workspace://server/?origin=http%3A%2F%2F127.0.0.1%3A4173"),
            Ok(Request::Server("http://127.0.0.1:4173".into()))
        );
        for bad in [
            "lumo-workspace://local/?origin=https://a.example",
            "lumo-workspace://server/?origin=http://remote.example",
            "lumo-workspace://server/?origin=https://a.example&origin=https://b.example",
            "lumo-workspace://server/?origin=https://a.example/path",
            "lumo-workspace://server/?origin=https%3A%2F%2Fu%3Ap%40a.example",
            "lumo-workspace://server/?origin=https%3A%2F%2Fa.example%3Ftoken%3Dx",
            "lumo-workspace://server/?origin=https://a.example#extra",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
    #[test]
    fn remote_navigation_stays_on_the_selected_origin() {
        assert!(same_server(
            "https://team.example",
            &"https://team.example/auth/login".parse().unwrap()
        ));
        for other in [
            "https://evil.example",
            "http://team.example",
            "https://team.example:8443",
            "https://u:p@team.example",
            "http://127.0.0.1:3080",
            "file:///tmp/secret",
        ] {
            assert!(!same_server(
                "https://team.example",
                &other.parse().unwrap()
            ));
        }
        assert!(!same_server(
            "http://127.0.0.1:4173",
            &"http://127.0.0.1:3080".parse().unwrap()
        ));
    }
}
