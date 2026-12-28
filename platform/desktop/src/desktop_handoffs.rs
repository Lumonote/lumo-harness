//! Use the registered agent's mTLS identity without importing its keys into
//! the desktop host. Only the operation payload travels over the child's stdin.
use super::{identifier, trusted_path, Connections};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

pub const PATH: &str = "/v1/environment/device/handoffs";
pub const MAX_INPUT: usize = 128 * 1024;
const MAX_OUTPUT: usize = 512 * 1024 + 1024; // Gateway body plus the agent envelope
const TIMEOUT: Duration = Duration::from_secs(15);

type Reply = (u16, Value);

fn error(status: u16, code: &str, message: &str) -> Reply {
    (status, json!({"error":code, "message":message}))
}

fn invalid() -> Reply {
    error(400, "handoff_invalid", "转接请求格式错误")
}

fn changed() -> Reply {
    error(
        409,
        "handoff_device_changed",
        "本机设备身份已变化，请刷新后重试",
    )
}

fn unavailable() -> Reply {
    error(
        503,
        "handoff_unavailable",
        "本机设备连接不可用，请检查接入配置或更新桌面运行包",
    )
}

fn bad_response() -> Reply {
    error(
        502,
        "handoff_agent_error",
        "受管设备程序未返回有效结果，请刷新转接列表",
    )
}

#[derive(PartialEq)]
struct Device {
    binary: PathBuf,
    gateway: String,
    realm: String,
    node: String,
    dir: PathBuf,
    server_ca: String,
}

impl Device {
    fn load(service: &Mutex<Connections>, accepting: bool) -> Result<Self, Reply> {
        let service = service.lock().map_err(|_| unavailable())?;
        let config = service
            .config()
            .map_err(|_| unavailable())?
            .ok_or_else(|| error(409, "handoff_unregistered", "请先将本机接入设备网关"))?;
        if accepting && config.paused {
            return Err(error(
                409,
                "handoff_paused",
                "本机已暂停接单，请恢复后再接受任务",
            ));
        }
        let gateway = crate::server_book::origin(&config.gateway).map_err(|_| unavailable())?;
        if gateway != config.gateway
            || !gateway.starts_with("https://")
            || !identifier(&config.node_id)
            || !identifier(&config.realm)
        {
            return Err(unavailable());
        }
        trusted_path(&config.server_ca, false).map_err(|_| unavailable())?;
        Ok(Self {
            binary: service
                .binary
                .clone()
                .filter(|p| p.is_file())
                .ok_or_else(unavailable)?,
            dir: service.identity_dir(&config),
            gateway,
            realm: config.realm,
            node: config.node_id,
            server_ca: config.server_ca,
        })
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.arg("-handoff")
            .arg("-gateway")
            .arg(&self.gateway)
            .arg("-realm")
            .arg(&self.realm)
            .arg("-node")
            .arg(&self.node)
            .arg("-state-dir")
            .arg(&self.dir)
            .arg("-control-file")
            .arg(self.dir.join("control.json"));
        if !self.server_ca.is_empty() {
            cmd.arg("-server-ca").arg(&self.server_ca);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        cmd
    }
}

pub fn request(
    service: &Mutex<Connections>,
    body: &Value,
    confirm: impl FnOnce(&str) -> Result<bool, String>,
) -> Reply {
    let Some(fields) = body.as_object() else {
        return invalid();
    };
    let action = body["action"].as_str().unwrap_or_default();
    if !matches!(
        action,
        "list" | "get" | "send" | "accept" | "reject" | "cancel" | "complete" | "fail"
    ) || fields.iter().any(|(key, value)| match key.as_str() {
        "action" | "id" | "request_id" | "target_id" | "kind" | "title" | "text" | "result"
        | "expected_node_id" => !value.is_string(),
        "messages" => !value.is_array(),
        _ => true,
    }) {
        return invalid();
    }
    let mut payload = fields.clone();
    let expected = payload.remove("expected_node_id");
    if action != "list" && expected.is_none() {
        return invalid();
    }
    let Ok(input) = serde_json::to_vec(&payload) else {
        return invalid();
    };
    if input.len() > MAX_INPUT {
        return error(413, "handoff_too_large", "转接内容超过 128 KiB");
    }
    let device = match Device::load(service, action == "accept") {
        Ok(device) => device,
        Err(reply) => return reply,
    };
    if expected.is_some_and(|id| id != device.node) {
        return changed();
    }
    if action == "send" {
        let Some(target) = body["target_id"]
            .as_str()
            .filter(|id| identifier(id) && *id != device.node)
        else {
            return invalid();
        };
        let kind = match body["kind"].as_str() {
            Some("task") => "任务",
            Some("conversation") => "对话",
            _ => return invalid(),
        };
        let count = body["messages"].as_array().map_or(0, Vec::len);
        // Consent dialogs use OS command arguments. Never include message text.
        let detail = format!(
            "允许将{kind}发送给设备 {target}？\n\n本机 {} · {}\n网关 {}\n\n将共享标题、任务说明及 {count} 条对话消息。请确认接收方可信，内容不含密钥等敏感信息。",
            device.node, device.realm, device.gateway
        );
        match confirm(&detail) {
            Ok(true) => {}
            Ok(false) => return error(403, "handoff_declined", "已取消发送"),
            Err(_) => {
                return error(
                    503,
                    "handoff_consent_unavailable",
                    "本机暂时无法确认，请稍后重试",
                )
            }
        }
        // The device may have changed while the native prompt was visible.
        // Neither the prompt nor the agent runs with the connections lock held.
        if !matches!(Device::load(service, false), Ok(current) if current == device) {
            return changed();
        }
    }
    run(device.command(), &input, TIMEOUT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    status: u16,
    body: Value,
}

fn parse(output: &[u8]) -> Reply {
    if output.len() > MAX_OUTPUT {
        return bad_response();
    }
    let Ok(Envelope { status, body }) = serde_json::from_slice(output) else {
        return bad_response();
    };
    if !matches!(status, 200..=299 | 400..=599) || !body.is_object() {
        return bad_response();
    }
    (status, body)
}

fn run(mut cmd: Command, input: &[u8], timeout: Duration) -> Reply {
    let Ok(mut child) = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return unavailable();
    };
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let start = Instant::now();
    thread::scope(|scope| {
        // Pipe writes may block even within the input limit. Keep the watchdog
        // independent of both pipes so it can always kill and reap the agent.
        let exchange = scope.spawn(move || {
            stdin.write_all(input)?;
            drop(stdin);
            let mut output = Vec::new();
            stdout
                .take(MAX_OUTPUT as u64 + 1)
                .read_to_end(&mut output)?;
            Ok::<_, std::io::Error>(output)
        });
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => break,
                Ok(Some(_)) => return bad_response(),
                Ok(None) if start.elapsed() < timeout => thread::sleep(Duration::from_millis(20)),
                result => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return if result.is_err() {
                        bad_response()
                    } else {
                        error(
                            504,
                            "handoff_timeout",
                            "转接请求超时，请刷新列表核对操作结果",
                        )
                    };
                }
            }
        }
        match exchange.join() {
            Ok(Ok(output)) => parse(&output),
            _ => bad_response(),
        }
    })
}

#[cfg(test)]
#[path = "desktop_handoffs_tests.rs"]
mod tests;
