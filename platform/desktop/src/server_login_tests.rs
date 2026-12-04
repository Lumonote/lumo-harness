use super::*;
#[test]
fn callback_is_bound_and_does_not_accept_other_hosts_paths_or_repeated_state() {
    let state = opaque();
    let code = opaque();
    let raw=format!("GET /lumo-native/callback?code={code}&state={state} HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n");
    assert_eq!(callback_request(&raw, 1234, &state), Ok(code));
    for bad in [
        raw.replace("127.0.0.1:1234", "evil.example"),
        raw.replace("/lumo-native/callback", "/other"),
        raw.replace(" HTTP/1.1", &format!("&state={state} HTTP/1.1")),
        raw.replace("GET ", "POST "),
    ] {
        assert!(callback_request(&bad, 1234, &state).is_err())
    }
}
#[test]
fn server_storage_accounts_are_isolated() {
    assert_ne!(account("https://a.example"), account("https://b.example"));
    assert_ne!(account("http://127.0.0.1:1"), account("http://127.0.0.1:2"));
}

#[test]
fn logout_reservation_cancels_listener_and_blocks_restore_until_finished() {
    let origin = "https://cancel-test.example";
    let active = reserve(origin, false).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let worker = std::thread::spawn(move || receive(listener, opaque(), origin.into(), active));
    let logout = reserve(origin, true).unwrap();
    assert!(
        reserve(origin, false).is_none(),
        "navigation must not restore during logout"
    );
    finish(origin, active);
    assert!(
        current(origin, logout),
        "old login completion must not release logout reservation"
    );
    assert!(
        worker.join().unwrap().is_err(),
        "cancelled listener accepted login"
    );
    finish(origin, logout);
    let next = reserve(origin, false).unwrap();
    finish(origin, next);
}
#[test]
fn loopback_listener_rejects_unbound_request_then_accepts_valid_callback() {
    use std::net::TcpStream;
    let origin = "https://callback-test.example";
    let generation = reserve(origin, false).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let state = opaque();
    let code = opaque();
    let expected = state.clone();
    let worker = std::thread::spawn(move || receive(listener, expected, origin.into(), generation));
    for (host, status) in [
        ("evil.example".to_string(), "400"),
        (address.to_string(), "200"),
    ] {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream.write_all(format!("GET /lumo-native/callback?code={code}&state={state} HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes()).unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        assert!(reply.starts_with(&format!("HTTP/1.1 {status}")));
        assert!(!reply.contains(&code));
    }
    assert_eq!(worker.join().unwrap(), Ok(code));
    finish(origin, generation);
}
#[test]
fn loopback_listener_waits_for_complete_callback_headers() {
    use std::net::TcpStream;
    let origin = "https://fragmented-callback-test.example";
    let generation = reserve(origin, false).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let state = opaque();
    let code = opaque();
    let mut stream = TcpStream::connect(address).unwrap();
    stream
        .write_all(format!("GET /lumo-native/callback?code={code}&state={state} HTTP/1.1\r\n").as_bytes())
        .unwrap();
    let worker = std::thread::spawn(move || receive(listener, state, origin.into(), generation));
    stream
        .set_read_timeout(Some(Duration::from_millis(150)))
        .unwrap();
    let mut first = [0u8; 1];
    let pending = stream.read(&mut first).unwrap_err();
    assert!(matches!(
        pending.kind(),
        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
    ));
    stream
        .write_all(format!("Host: {address}\r\n\r\n").as_bytes())
        .unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut reply = String::new();
    stream.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 200 OK"));
    assert_eq!(worker.join().unwrap(), Ok(code));
    finish(origin, generation);
}
#[test]
fn per_origin_operations_serialize_refresh_and_logout_without_blocking_other_servers() {
    tauri::async_runtime::block_on(async {
        let first = operation("https://lock-a.example").unwrap();
        let logout = operation("https://lock-a.example").unwrap();
        let other = operation("https://lock-b.example").unwrap();
        let refresh = first.lock().await;
        assert!(logout.try_lock().is_err());
        assert!(other.try_lock().is_ok());
        drop(refresh);
        assert!(logout.try_lock().is_ok());
    });
}
#[test]
fn native_http_rejects_redirect_and_bounds_streamed_response() {
    for oversized in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf);
            if oversized {
                let _ = socket.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n",
                );
                let _ = socket.write_all(&vec![b' '; 65536]);
            } else {
                let _ = socket.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/collect\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            }
        });
        let result = tauri::async_runtime::block_on(request(
            &origin,
            "refresh",
            json!({"refresh_token":"sensitive"}),
        ));
        assert!(result.is_err());
        if oversized {
            assert_eq!(result.unwrap_err(), "登录响应过大");
        } else {
            assert!(result.unwrap_err().contains("302"));
        }
        worker.join().unwrap();
    }
}

#[test]
fn keyring_pending_logout_survives_reload_and_write_failure_removes_restore_secret() {
    let entry =
        keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
    let origin = "https://keyring-test.example";
    let mut saved = Stored {
        origin: origin.into(),
        window_id: opaque(),
        refresh_token: opaque(),
        logout_pending: false,
    };
    entry
        .set_password(&serde_json::to_string(&saved).unwrap())
        .unwrap();
    assert!(read_stored(&entry, "https://other.example").is_err());
    assert!(!read_stored(&entry, origin).unwrap().unwrap().logout_pending);
    persist_pending(&entry, &mut saved).unwrap();
    let reloaded = read_stored(&entry, origin).unwrap().unwrap();
    assert!(reloaded.logout_pending);
    assert_eq!(reloaded.refresh_token, saved.refresh_token);
    let mock: &keyring::mock::MockCredential = entry.get_credential().downcast_ref().unwrap();
    mock.set_error(keyring::Error::Invalid(
        "mock".into(),
        "write denied".into(),
    ));
    persist_pending(&entry, &mut saved).unwrap();
    assert!(read_stored(&entry, origin).unwrap().is_none());
    assert!(
        !saved.refresh_token.is_empty(),
        "caller retains credential for remote revoke"
    );
}
