use super::super::{private_json, tests::configuration};
use super::*;
use std::fs;

struct Fixture {
    dir: PathBuf,
    service: Mutex<Connections>,
}

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("lumo-handoff-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let binary = dir.join("agent");
        fs::write(&binary, b"").unwrap();
        let service = Connections::new(&dir, Some(binary));
        let config = configuration(&dir);
        private_json(&service.config_file(), &config).unwrap();
        Self {
            dir,
            service: Mutex::new(service),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn send() -> Value {
    json!({
        "action":"send","kind":"conversation","expected_node_id":"laptop",
        "request_id":"request1","target_id":"workstation","title":"private title",
        "text":"private text","messages":[{"role":"user","text":"private message"}]
    })
}

#[test]
fn refuses_unbound_and_unsupported_requests_before_consent() {
    let fixture = Fixture::new();
    let call = |body: Value| {
        request(&fixture.service, &body, |_| {
            panic!("unexpected confirmation")
        })
    };
    for action in [
        "get", "send", "accept", "reject", "cancel", "complete", "fail",
    ] {
        assert_eq!(call(json!({"action":action})).0, 400);
        assert_eq!(
            call(json!({"action":action,"expected_node_id":"different"})),
            changed()
        );
    }
    assert_eq!(
        call(json!({"action":"list","expected_node_id":"different"})),
        changed()
    );
    assert_eq!(
        call(json!({"action":"list","gateway":"https://other.example"})),
        invalid()
    );
    assert_eq!(call(json!({"action":"list","state_dir":"/tmp"})), invalid());
    assert_eq!(
        call(json!({"action":"list","expected_node_id":null})),
        invalid()
    );
    assert_eq!(
        call(json!({"action":"leave","expected_node_id":"laptop"})),
        invalid()
    );
    let mut body = send();
    body["target_id"] = json!("laptop");
    assert_eq!(call(body.clone()), invalid());
    body["target_id"] = json!("other\nspoof");
    assert_eq!(call(body.clone()), invalid());
    body["target_id"] = json!("other");
    body["text"] = json!("x".repeat(MAX_INPUT));
    assert_eq!(call(body).0, 413);
}

#[test]
fn paused_devices_cannot_accept_pending_work() {
    let fixture = Fixture::new();
    fixture
        .service
        .lock()
        .unwrap()
        .action("pause", &json!({}), |_| panic!())
        .unwrap();
    let body = json!({"action":"accept","id":"abc","expected_node_id":"laptop"});
    let (status, out) = request(&fixture.service, &body, |_| panic!());
    assert_eq!(status, 409);
    assert_eq!(out["error"], "handoff_paused");
}

#[test]
fn send_requires_local_consent_and_rechecks_connection_afterwards() {
    let fixture = Fixture::new();
    let call = |allow: bool| {
        request(&fixture.service, &send(), |detail| {
            assert!(detail.contains("workstation"));
            assert!(detail.contains("1 条"));
            assert!(!detail.contains("private"));
            let service = fixture
                .service
                .try_lock()
                .expect("lock released during consent");
            if allow {
                let mut config = service.config().unwrap().unwrap();
                config.realm = "other".into();
                private_json(&service.config_file(), &config).unwrap();
            }
            Ok(allow)
        })
    };
    assert_eq!(call(false).0, 403);
    assert_eq!(call(true), changed());
    assert_eq!(
        request(&fixture.service, &send(), |_| Err("no prompt".into())).0,
        503
    );
}

#[test]
fn replies_require_one_capped_status_and_object_envelope() {
    for raw in [
        r#"{"status":200,"body":{"ok":true},"key":"secret"}"#,
        r#"{"status":302,"body":{}}"#,
        r#"{"status":200,"body":[]}"#,
        r#"{"status":200,"body":{}} {}"#,
        "invalid output",
    ] {
        assert_eq!(parse(raw.as_bytes()), bad_response());
    }
    let mut output = br#"{"status":201,"body":{"ok":true}}"#.to_vec();
    assert_eq!(parse(&output), (201, json!({"ok":true})));
    output.resize(MAX_OUTPUT + 1, b' ');
    assert_eq!(parse(&output), bad_response());
    assert_eq!(
        parse(br#"{"status":409,"body":{"error":"conflict"}}"#),
        (409, json!({"error":"conflict"}))
    );
}

#[cfg(unix)]
#[test]
fn only_managed_arguments_are_used_and_input_stays_on_stdin() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let binary = fixture.dir.join("agent");
    fs::write(
        &binary,
        r#"#!/bin/sh
set -e
printf '%s\n' "$@" > "$9/args"
/bin/cat > "$9/input"
printf '%s\n' '{"status":201,"body":{"created":true}}'
"#,
    )
    .unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    let ca = fixture.dir.join("gateway trust.pem");
    fs::write(&ca, b"test").unwrap();
    let state = {
        let service = fixture.service.lock().unwrap();
        let mut config = service.config().unwrap().unwrap();
        config.server_ca = ca.display().to_string();
        private_json(&service.config_file(), &config).unwrap();
        service.identity_dir(&config)
    };
    fs::create_dir_all(&state).unwrap();
    let mut body = send();
    assert_eq!(
        request(&fixture.service, &body, |_| Ok(true)),
        (201, json!({"created":true}))
    );
    assert_eq!(fs::read_to_string(state.join("args")).unwrap(), format!(
        "-handoff\n-gateway\nhttps://devices.example.com\n-realm\nteam\n-node\nlaptop\n-state-dir\n{}\n-control-file\n{}\n-server-ca\n{}\n",
        state.display(), state.join("control.json").display(), ca.display()
    ));
    body.as_object_mut().unwrap().remove("expected_node_id");
    let input: Value = serde_json::from_slice(&fs::read(state.join("input")).unwrap()).unwrap();
    assert_eq!(input, body);
    assert_eq!(
        request(&fixture.service, &json!({"action":"list"}), |_| panic!()).0,
        201
    );
    for action in ["get", "accept", "reject", "cancel", "complete", "fail"] {
        let body = json!({"action":action, "expected_node_id":"laptop", "id":"item1"});
        assert_eq!(request(&fixture.service, &body, |_| panic!()).0, 201);
        let input: Value = serde_json::from_slice(&fs::read(state.join("input")).unwrap()).unwrap();
        assert_eq!(input, json!({"action":action, "id":"item1"}));
    }
}

#[cfg(unix)]
#[test]
fn a_stalled_agent_cannot_block_a_large_write_indefinitely() {
    let mut command = Command::new("/bin/sleep");
    command.arg("5");
    let start = Instant::now();
    let result = run(command, &vec![b'x'; MAX_INPUT], Duration::from_millis(100));
    assert_eq!(result.0, 504);
    assert!(start.elapsed() < Duration::from_secs(3));
}
