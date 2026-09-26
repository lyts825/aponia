#![cfg(unix)]

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

const DEADLINE: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(10);

// The trap is installed before announcing the child. SIGUSR1 requests output
// after disconnect; the shell stays alive so normal command-exit cleanup cannot
// make the broken-protocol-writer test pass by accident.
const COMMAND: &str = r#"
trap 'printf "after-disconnect\n"' USR1
sleep 300 &
child=$!
printf '%s\n' "$child"
while :; do wait "$child"; done
"#;

struct Host {
    process: Child,
    events: Option<UnixStream>,
    group: Option<libc::pid_t>,
    descendant: libc::pid_t,
}

impl Host {
    fn start() -> Self {
        // A socket pair provides bounded protocol reads and lets the controller
        // close only the event channel, keeping stdin cancellation out of play.
        let (events, writer) = UnixStream::pair().unwrap();
        events.set_read_timeout(Some(DEADLINE)).unwrap();
        let process = Command::new(env!("CARGO_BIN_EXE_posixloom"))
            .args(["__exec-host", "--protocol-v1"])
            .stdin(Stdio::piped())
            .stdout(Stdio::from(OwnedFd::from(writer)))
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn native host");
        let mut host = Self {
            process,
            events: Some(events),
            group: None,
            descendant: 0,
        };
        assert_eq!(host.event()["type"], "hello");
        let request = serde_json::to_vec(&json!({
            "protocolVersion": 1,
            "type": "exec",
            "program": "/bin/sh",
            "args": ["-c", COMMAND],
            "cwd": std::env::current_dir().unwrap(),
            "env": {"PATH": "/usr/bin:/bin"},
            // Neither the command nor its watchdog can expire within the test.
            "timeoutMs": 60_000,
        }))
        .unwrap();
        let stdin = host.process.stdin.as_mut().unwrap();
        stdin
            .write_all(&(request.len() as u32).to_le_bytes())
            .unwrap();
        stdin.write_all(&request).unwrap();
        stdin.flush().unwrap();

        let started = host.event();
        assert_eq!(started["type"], "started", "{started}");
        let group = libc::pid_t::try_from(started["pid"].as_u64().unwrap()).unwrap();
        assert!(group > 0);
        assert_ne!(group, unsafe { libc::getpgrp() });
        host.group = Some(group);

        // Stream events need not align with lines; wait for the complete PID
        // handshake instead of sleeping and guessing whether the child exists.
        let mut output = Vec::new();
        while !output.contains(&b'\n') {
            let event = host.event();
            assert_eq!(event["type"], "stdout", "{event}");
            output.extend(BASE64.decode(event["data"].as_str().unwrap()).unwrap());
            assert!(
                output.len() <= 32,
                "unexpected readiness output: {output:?}"
            );
        }
        host.descendant = std::str::from_utf8(&output)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(host.descendant > 0);
        assert_ne!(host.descendant, group);
        assert_eq!(unsafe { libc::getpgid(group) }, group);
        assert_eq!(unsafe { libc::getpgid(host.descendant) }, group);
        host
    }

    fn event(&mut self) -> Value {
        let events = self.events.as_mut().unwrap();
        let mut header = [0; 4];
        events.read_exact(&mut header).expect("read event header");
        let length = u32::from_le_bytes(header) as usize;
        assert!((1..=16 * 1024 * 1024).contains(&length));
        let mut payload = vec![0; length];
        events.read_exact(&mut payload).expect("read event payload");
        let event: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(event["protocolVersion"], 1);
        event
    }

    fn assert_clean_exit(&mut self) -> ExitStatus {
        let deadline = Instant::now() + DEADLINE;
        let status = loop {
            if let Some(status) = self.process.try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "native host did not exit");
            std::thread::sleep(POLL_INTERVAL);
        };
        let group = self.group.unwrap();
        loop {
            let remaining = [-group, group, self.descendant]
                .into_iter()
                .filter(|&pid| process_exists(pid))
                .collect::<Vec<_>>();
            if remaining.is_empty() {
                self.group = None;
                return status;
            }
            assert!(
                Instant::now() < deadline,
                "host exited with {status}, but group/leader/child remain: {remaining:?}"
            );
            std::thread::sleep(POLL_INTERVAL);
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        // A failing assertion must also clean up the fixture. Give the host a
        // chance to reap the killed group before falling back to killing it.
        if let Some(group) = self.group {
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        self.events.take();
        self.process.stdin.take();
        let deadline = Instant::now() + DEADLINE;
        while matches!(self.process.try_wait(), Ok(None)) && Instant::now() < deadline {
            std::thread::sleep(POLL_INTERVAL);
        }
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn process_exists(pid: libc::pid_t) -> bool {
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    let error = std::io::Error::last_os_error();
    assert_eq!(
        error.raw_os_error(),
        Some(libc::ESRCH),
        "kill({pid}, 0): {error}"
    );
    false
}

fn signal(pid: libc::pid_t, signal: libc::c_int) {
    assert_eq!(
        unsafe { libc::kill(pid, signal) },
        0,
        "signal {pid}: {}",
        std::io::Error::last_os_error()
    );
}

#[test]
fn controller_disconnect_terminates_active_process_group() {
    let mut host = Host::start();
    drop(host.events.take());
    signal(host.group.unwrap(), libc::SIGUSR1);
    // stdin remains open throughout: only the failed event write triggers this.
    assert_eq!(host.assert_clean_exit().code(), Some(1));
}

#[test]
fn host_sigterm_terminates_active_process_group() {
    let mut host = Host::start();
    // Keep both controller channels open so only the termination handler runs.
    signal(
        libc::pid_t::try_from(host.process.id()).unwrap(),
        libc::SIGTERM,
    );
    host.assert_clean_exit();
}
