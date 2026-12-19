//! No cookies, launch URLs, redirects or write requests. A listener on the
//! selected port is not proof that the desktop worker is ready.
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::{Duration, Instant},
};

const MAX_HEADERS: usize = 8192;
const TIMEOUT: Duration = Duration::from_millis(900);

pub struct RuntimeProbe {
    pub port: u16,
    pub marker: String,
}

impl RuntimeProbe {
    pub fn ready(&self) -> bool {
        self.check().unwrap_or(false)
    }

    fn check(&self) -> std::io::Result<bool> {
        let addr = SocketAddr::from(([127, 0, 0, 1], self.port));
        let deadline = Instant::now() + TIMEOUT;
        let mut stream = TcpStream::connect_timeout(&addr, TIMEOUT)?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        write!(
            stream,
            "HEAD /lumo/desktop-ready HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
        )?;
        let mut bytes = [0; MAX_HEADERS];
        let mut size = 0;
        while size < MAX_HEADERS {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            stream.set_read_timeout(Some(remaining))?;
            let read = stream.read(&mut bytes[size..])?;
            if read == 0 {
                break;
            }
            size += read;
            if bytes[..size].windows(4).any(|part| part == b"\r\n\r\n") {
                return Ok(matches_runtime(&bytes[..size], &self.marker));
            }
        }
        Ok(false)
    }
}

fn matches_runtime(response: &[u8], expected: &str) -> bool {
    let Ok(response) = std::str::from_utf8(response) else {
        return false;
    };
    let Some((head, _)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    let mut lines = head.split("\r\n");
    let mut status = lines.next().unwrap_or_default().split_whitespace();
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) || status.next() != Some("204") {
        return false;
    }
    let mut markers = lines.filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case("x-lumo-runtime")
            .then(|| value.trim())
    });
    markers.next() == Some(expected) && markers.next().is_none()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Check {
    Focus,
    Wake,
    Probe,
}

impl Check {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Focus => "focus",
            Self::Wake => "wake",
            Self::Probe => "probe",
        }
    }
}

#[derive(Default)]
pub struct Health {
    offline: bool,
    missed: bool,
}

impl Health {
    /// One slow periodic probe should not flicker the UI. A user-visible
    /// resume, however, must not announce readiness without fresh evidence.
    pub fn observe(&mut self, reason: Check, ready: bool) -> Option<&'static str> {
        if ready {
            let notify = self.offline || reason != Check::Probe;
            self.offline = false;
            self.missed = false;
            return notify.then_some("ready");
        }
        let notify = !self.offline && (self.missed || reason != Check::Probe);
        self.missed = true;
        self.offline |= notify;
        notify.then_some("offline")
    }

    pub fn interval(&self) -> Duration {
        Duration::from_secs(if self.missed { 3 } else { 15 })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, thread};

    #[test]
    fn checks_a_fragmented_head_without_disclosing_browser_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut bytes = Vec::new();
            while !bytes.ends_with(b"\r\n\r\n") {
                let mut buf = [0; 128];
                let n = stream.read(&mut buf).unwrap();
                assert!(n > 0 && bytes.len() < MAX_HEADERS);
                bytes.extend_from_slice(&buf[..n]);
            }
            assert_eq!(String::from_utf8(bytes).unwrap(), format!(
                "HEAD /lumo/desktop-ready HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ));
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nX-Lumo-")
                .unwrap();
            stream.write_all(b"Runtime: current\r\n\r\n").unwrap();
        });
        let probe = RuntimeProbe {
            port,
            marker: "current".to_string(),
        };
        assert!(probe.ready());
        server.join().unwrap();
        assert!(!probe.ready());
    }

    #[test]
    fn accepts_only_this_launch_on_a_complete_successful_head() {
        let header = "HTTP/1.1 204 No Content\r\nX-Lumo-Runtime: active";
        let response = format!("{header}\r\n\r\n");
        assert!(matches_runtime(response.as_bytes(), "active"));
        assert!(!matches_runtime(response.as_bytes(), "stale"));
        assert!(!matches_runtime(header.as_bytes(), "active"));
        assert!(!matches_runtime(
            b"HTTP/1.1 204 OK\r\n\r\nX-Lumo-Runtime: active",
            "active"
        ));
        assert!(!matches_runtime(
            format!("{header}\r\nX-Lumo-Runtime: stale\r\n\r\n").as_bytes(),
            "active"
        ));
        for code in ["200", "302", "401", "503"] {
            assert!(!matches_runtime(
                response.replace("204", code).as_bytes(),
                "active"
            ));
        }
    }

    #[test]
    fn emits_once_per_transition_and_rechecks_after_wake() {
        let mut state = Health::default();
        assert_eq!(state.observe(Check::Probe, false), None);
        assert_eq!(state.observe(Check::Probe, true), None);
        assert_eq!(state.observe(Check::Wake, false), Some("offline"));
        assert_eq!(state.observe(Check::Probe, false), None);
        assert_eq!(state.observe(Check::Probe, true), Some("ready"));
        assert_eq!(state.observe(Check::Probe, true), None);
        assert_eq!(state.observe(Check::Focus, true), Some("ready"));
        assert_eq!(state.observe(Check::Probe, false), None);
        assert_eq!(state.observe(Check::Probe, false), Some("offline"));
        assert_eq!(state.observe(Check::Wake, true), Some("ready"));
    }
}
