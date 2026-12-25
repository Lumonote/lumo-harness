//! Keep boot, retries, and monitoring distinct. Only the explicit retry on a
//! failed boot can launch a new process; probes never navigate or replay work.
use super::{
    boot_eval, boot_runtime_in_background, log_stage, main_window, pet, runtime_exit_status,
    runtime_probe::{Check, Health, RuntimeProbe},
    RuntimeLogPath, RuntimeShutdown,
};
use serde::Serialize;
use std::{
    sync::{
        atomic::Ordering,
        mpsc::{sync_channel, RecvTimeoutError, SyncSender},
        Mutex,
    },
    time::{Duration, Instant, SystemTime},
};
use tauri::{AppHandle, Manager, WebviewWindow};

pub struct Lifecycle {
    timing: Mutex<BootTiming>,
    checks: Mutex<Option<SyncSender<Check>>>,
}

#[derive(Serialize)]
struct BootTiming {
    #[serde(skip)]
    last: Instant,
    stages: Vec<(&'static str, u128)>,
    failure: Option<String>,
    #[serde(skip)]
    navigated: bool,
}

impl BootTiming {
    fn new(start: Instant) -> Self {
        Self {
            last: start,
            stages: Vec::new(),
            failure: None,
            navigated: false,
        }
    }
}

impl Lifecycle {
    pub fn new(start: Instant) -> Self {
        Self {
            timing: Mutex::new(BootTiming::new(start)),
            checks: Mutex::new(None),
        }
    }
}

fn publish(app: &AppHandle) {
    let state = app.state::<Lifecycle>();
    let snapshot = state
        .timing
        .lock()
        .ok()
        .and_then(|timing| serde_json::to_string(&*timing).ok());
    if let Some(snapshot) = snapshot {
        boot_eval(app, &format!("window.__lumoBoot?.progress({snapshot})"));
    }
}

pub fn stage(app: &AppHandle, name: &'static str) {
    let state = app.state::<Lifecycle>();
    if let Ok(mut timing) = state.timing.lock() {
        let now = Instant::now();
        let ms = now.duration_since(timing.last).as_millis();
        timing.last = now;
        timing.stages.push((name, ms));
        log_stage(app, &format!("启动阶段「{name}」耗时 {ms} ms"));
    }
    publish(app);
}

pub fn failed(app: &AppHandle, message: &str) {
    stage(app, "启动中断");
    if let Ok(mut timing) = app.state::<Lifecycle>().timing.lock() {
        timing.failure = Some(message.to_string());
    }
    publish(app);
}

pub fn loaded(window: &WebviewWindow, url: &tauri::Url) {
    let app = window.app_handle();
    if pet::is_boot_page(app, url) {
        // Restore events that happened before the bundled page installed its hooks.
        let path = app.state::<RuntimeLogPath>().0.display().to_string();
        boot_eval(
            app,
            &format!("window.__lumoBoot?.logPath({})", super::js_string(&path)),
        );
        publish(app);
        return;
    }
    if !pet::allow_main_navigation(app, url) {
        return;
    }
    let state = app.state::<Lifecycle>();
    if let Ok(mut timing) = state.timing.lock() {
        if timing.navigated || timing.failure.is_some() {
            return;
        }
        timing.navigated = true;
    }
    stage(app, "工作台页面加载");
}

#[tauri::command]
pub async fn retry_runtime_boot(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    if window.label() != super::MAIN_WINDOW
        || !window.url().is_ok_and(|url| pet::is_boot_page(&app, &url))
    {
        return Err("只有本地启动页可以重试启动".into());
    }
    if app.state::<RuntimeShutdown>().0.load(Ordering::SeqCst) {
        return Err("应用正在退出".into());
    }
    {
        let state = app.state::<Lifecycle>();
        let mut timing = state.timing.lock().map_err(|_| "启动状态不可用")?;
        if timing.failure.is_none() {
            return Err("本地运行时已经启动或正在启动".into());
        }
        *timing = BootTiming::new(Instant::now());
    }
    let _ = window.set_title("Lumo");
    log_stage(&app, "从启动页重试本地运行时");
    publish(&app);
    boot_runtime_in_background(app);
    Ok(())
}

pub fn request_check(app: &AppHandle, reason: Check) {
    if let Some(state) = app.try_state::<Lifecycle>() {
        if let Ok(sender) = state.checks.lock() {
            if let Some(sender) = &*sender {
                let _ = sender.try_send(reason);
            }
        }
    }
}

pub fn monitor(app: &AppHandle, probe: RuntimeProbe) {
    let (sender, receiver) = sync_channel(1);
    if let Ok(mut guard) = app.state::<Lifecycle>().checks.lock() {
        *guard = Some(sender);
    }
    let mut health = Health::default();
    loop {
        let last = SystemTime::now();
        let reason = match receiver.recv_timeout(health.interval()) {
            Ok(reason) => reason,
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => Check::Probe,
        };
        let reason = if last
            .elapsed()
            .is_ok_and(|elapsed| elapsed > Duration::from_secs(25))
        {
            Check::Wake
        } else {
            reason
        };
        if app.state::<RuntimeShutdown>().0.load(Ordering::SeqCst) {
            return;
        }
        let status = match runtime_exit_status(app) {
            Ok(Some(_)) => Some("exited"),
            Ok(None) => health.observe(reason, probe.ready()),
            Err(_) => health.observe(reason, false),
        };
        let Some(status) = status else { continue };
        if app.state::<RuntimeShutdown>().0.load(Ordering::SeqCst) {
            return;
        }
        if status == "exited" {
            pet::runtime_failed(app);
        }
        let reason = reason.reason();
        log_stage(app, &format!("本地运行时状态 {status} ({reason})"));
        if let Some(window) = main_window(app) {
            let _ = window.eval(format!(
                "if (location.origin === 'http://127.0.0.1:{}') {{
                    window.__LUMO_RUNTIME_STATUS__ = '{status}';
                    window.dispatchEvent(new CustomEvent('lumo:runtime-status', {{ detail: {{ status: '{status}', reason: '{reason}' }} }}));
                }}",
                probe.port,
            ));
        }
        if status == "exited" {
            return;
        }
    }
}
