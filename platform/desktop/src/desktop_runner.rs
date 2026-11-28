//! Discover only private, live runner registrations produced by this desktop's runtime.
use super::{now, ConnectionConfig};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Registry {
    version: u32,
    pid: u32,
    updated_at_ms: u64,
    runners: Vec<Runner>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Runner {
    connection_id: String,
    realm: String,
    user_id: String,
    origin: String,
    socket_path: PathBuf,
    ready: bool,
    active: u32,
}

#[derive(Serialize)]
pub(super) struct RunnerView {
    connection_id: String,
    realm: String,
    user_id: String,
    origin: String,
    ready: bool,
    active: u32,
}

impl Registry {
    pub(super) fn views(&self) -> Vec<RunnerView> {
        self.runners
            .iter()
            .map(|runner| RunnerView {
                connection_id: runner.connection_id.clone(),
                realm: runner.realm.clone(),
                user_id: runner.user_id.clone(),
                origin: runner.origin.clone(),
                ready: runner.ready && private_socket(&runner.socket_path).is_ok(),
                active: runner.active,
            })
            .collect()
    }
}

#[cfg(unix)]
fn private_metadata(path: &Path, socket: bool) -> Result<fs::Metadata, String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
    let metadata = fs::symlink_metadata(path).map_err(|_| "本机运行器尚未就绪")?;
    if metadata.file_type().is_symlink()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.permissions().mode() & 0o777 != 0o600
        || if socket {
            !metadata.file_type().is_socket()
        } else {
            !metadata.is_file()
        }
    {
        return Err("本机运行器文件的类型、所有者或权限无效".into());
    }
    Ok(metadata)
}

#[cfg(unix)]
fn private_socket(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    if !path.is_absolute() {
        return Err("本机运行器路径无效".into());
    }
    private_metadata(path, true)?;
    let directory = fs::symlink_metadata(path.parent().ok_or("本机运行器路径无效")?)
        .map_err(|_| "本机运行器目录不存在")?;
    if !directory.is_dir()
        || directory.file_type().is_symlink()
        || directory.uid() != unsafe { libc::geteuid() }
        || directory.permissions().mode() & 0o777 != 0o700
    {
        return Err("本机运行器目录须由当前用户独占".into());
    }
    Ok(())
}

#[cfg(not(unix))]
fn private_socket(_: &Path) -> Result<(), String> {
    Err("当前系统尚不支持 Unix 任务运行器".into())
}

#[cfg(unix)]
pub(super) fn read_registry(data_dir: &Path) -> Result<Registry, String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let path = data_dir.join("runtime/connected-runners.json");
    let before = private_metadata(&path, false)?;
    if before.len() > 128 * 1024 {
        return Err("本机运行器登记文件过大".into());
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)
        .map_err(|_| "无法读取本机运行器登记")?;
    let after = file.metadata().map_err(|_| "无法读取本机运行器登记")?;
    if before.ino() != after.ino() || before.dev() != after.dev() {
        return Err("本机运行器登记已变化，请重试".into());
    }
    let mut bytes = Vec::new();
    file.take(128 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取本机运行器登记")?;
    if bytes.len() > 128 * 1024 {
        return Err("本机运行器登记文件过大".into());
    }
    let registry: Registry =
        serde_json::from_slice(&bytes).map_err(|_| "本机运行器登记格式无效")?;
    let time = now();
    if registry.version != 1
        || registry.pid == 0
        || registry.pid > i32::MAX as u32
        || registry.updated_at_ms > time
        || time - registry.updated_at_ms > 15_000
        || unsafe { libc::kill(registry.pid as i32, 0) } != 0
        || registry.runners.len() > 64
        || registry.runners.iter().any(|runner| {
            runner.connection_id.len() != 64
                || !runner
                    .connection_id
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
                || runner.realm.is_empty()
                || runner.realm.len() > 128
                || runner.user_id.is_empty()
                || runner.user_id.len() > 128
                || crate::server_book::origin(&runner.origin).as_deref()
                    != Ok(runner.origin.as_str())
        })
    {
        return Err("本机运行器登记已过期或服务未就绪".into());
    }
    Ok(registry)
}

#[cfg(not(unix))]
pub(super) fn read_registry(_: &Path) -> Result<Registry, String> {
    Err("当前系统尚不支持 Unix 任务运行器".into())
}

pub(super) fn select_socket(
    config: &ConnectionConfig,
    registry: Result<&Registry, &str>,
) -> Result<PathBuf, String> {
    if !config.task_runner_socket.is_empty() {
        let path = PathBuf::from(&config.task_runner_socket);
        private_socket(&path)?;
        return Ok(path);
    }
    if config.connection_id.is_empty() {
        return Err("请选择已登录的服务器连接以启用本机任务执行".into());
    }
    let registry = registry.map_err(str::to_owned)?;
    let matches: Vec<_> = registry
        .runners
        .iter()
        .filter(|runner| {
            runner.connection_id == config.connection_id && runner.realm == config.realm
        })
        .collect();
    if matches.len() != 1 {
        return Err("服务器连接与本机运行器未唯一匹配，请重新登录该服务器".into());
    }
    let runner = matches[0];
    if !runner.ready {
        return Err("服务器账号或本机受管工具尚未就绪".into());
    }
    private_socket(&runner.socket_path)?;
    Ok(runner.socket_path.clone())
}

#[cfg(test)]
mod tests {
    use super::super::private_json;
    use super::*;
    use serde_json::json;

    #[cfg(unix)]
    fn fixture() -> (PathBuf, std::os::unix::net::UnixListener, serde_json::Value) {
        use std::os::unix::fs::PermissionsExt;
        // Keep the Unix socket path short on macOS and portable to Linux CI.
        let root = PathBuf::from("/tmp").join(format!("lumo-runner-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let socket = root.join("task.sock");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        let payload = json!({"version":1,"pid":std::process::id(),"updatedAtMs":now(),"runners":[{"connectionId":"a".repeat(64),"realm":"team","userId":"alice","origin":"https://server.example","socketPath":socket,"ready":true,"active":0}]});
        private_json(&root.join("runtime/connected-runners.json"), &payload).unwrap();
        (root, listener, payload)
    }

    #[cfg(unix)]
    #[test]
    fn discovery_requires_current_private_registration_and_exact_owner_binding() {
        let (root, _listener, payload) = fixture();
        let mut config = super::super::tests::configuration(&root);
        config.connection_id = "a".repeat(64);
        let registry = read_registry(&root).unwrap();
        assert!(select_socket(&config, Ok(&registry)).is_ok());
        assert_eq!(registry.views()[0].user_id, "alice");
        config.connection_id = "b".repeat(64);
        assert!(select_socket(&config, Ok(&registry)).is_err());
        config.connection_id = "a".repeat(64);
        config.realm = "other".into();
        assert!(select_socket(&config, Ok(&registry)).is_err());
        for mutation in [
            json!({"updatedAtMs":now()-16_000}),
            json!({"updatedAtMs":now()+60_000}),
            json!({"pid":0}),
            json!({"version":2}),
        ] {
            let mut changed = payload.clone();
            for (key, value) in mutation.as_object().unwrap() {
                changed[key] = value.clone();
            }
            private_json(&root.join("runtime/connected-runners.json"), &changed).unwrap();
            assert!(read_registry(&root).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn discovery_rejects_shared_permissions_symlinks_and_ambiguous_entries() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let (root, _listener, mut payload) = fixture();
        let path = root.join("runtime/connected-runners.json");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_registry(&root).is_err());
        fs::rename(&path, root.join("real.json")).unwrap();
        symlink(root.join("real.json"), &path).unwrap();
        assert!(read_registry(&root).is_err());
        fs::remove_file(&path).unwrap();
        let duplicate = payload["runners"][0].clone();
        payload["runners"].as_array_mut().unwrap().push(duplicate);
        private_json(&path, &payload).unwrap();
        let mut config = super::super::tests::configuration(&root);
        config.connection_id = "a".repeat(64);
        assert!(select_socket(&config, Ok(&read_registry(&root).unwrap())).is_err());
        let socket = PathBuf::from(payload["runners"][0]["socketPath"].as_str().unwrap());
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o666)).unwrap();
        config.task_runner_socket = socket.to_string_lossy().into();
        assert!(select_socket(&config, Err("unused")).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
