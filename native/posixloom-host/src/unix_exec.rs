use crate::protocol::*;
use std::io::{Read, Write};
use std::process::Command;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::sync::Mutex;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::io::{AsRawFd, RawFd};
#[cfg(unix)]
use std::os::unix::process::CommandExt;

/// 与 windows_exec::execute 同构的 Unix 实现：spawn 后轮询 try_wait，
/// 期间响应协作取消与超时；三路 IO 各占一个线程，退出时在有限期限内
/// 排水并回收，避免控制端断开后因继承管道而永久阻塞宿主。
pub(crate) fn execute(
    request: ExecRequest,
    cancelled: Arc<AtomicBool>,
    controls: std::sync::mpsc::Receiver<RuntimeControl>,
) -> Result<(), String> {
    if request.kind != "exec" || request.protocol_version != PROTOCOL_VERSION {
        return Err("unsupported request or protocol version".to_string());
    }
    if request.tty {
        return Err(
            "PTY_UNAVAILABLE: pseudoconsole execution is only supported on Windows".to_string(),
        );
    }
    if request.shell_namespace.is_some() {
        return Err("shellNamespace coordination is only supported on Windows".to_string());
    }
    // Linux subreaper mode makes descendants which call setsid(2) reparent to
    // this host instead of PID 1.  The cleanup path can then enumerate and
    // terminate them together with the original process group.  Other Unix
    // systems do not expose this facility, but still get process-group cleanup.
    enable_child_subreaper();
    drop(controls);
    let input = decode_input(request.input_base64)?;
    let mut command = Command::new(&request.program);
    command
        .args(&request.args)
        .current_dir(&request.cwd)
        .env_clear()
        .envs(&request.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Put the command in its own process group.  Killing only the direct child
    // leaves shell grandchildren holding our pipes open indefinitely.
    #[cfg(unix)]
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let process_group = child.id();
    crate::protocol::set_active_process_group(process_group);
    send_started(child.id());
    let stop_readers = Arc::new(AtomicBool::new(false));
    let output_state = OutputState::new();
    let mut stdin = child
        .stdin
        .take()
        .map(|mut stream| spawn_with_done(move || stream.write_all(&input)));
    let stdout = child.stdout.take().map(|stream| {
        let stop = stop_readers.clone();
        let output_state = output_state.clone();
        spawn_with_done(move || stream_bytes(stream, "stdout", stop, output_state))
    });
    let stderr = child.stderr.take().map(|stream| {
        let stop = stop_readers.clone();
        let output_state = output_state.clone();
        spawn_with_done(move || stream_bytes(stream, "stderr", stop, output_state))
    });
    let started = Instant::now();
    // 轮询循环：正常退出 / 协作取消 / 超时。try_wait 非阻塞，
    // sleep 25ms 控制轮询频率。
    let (mut code, mut outcome) = loop {
        if crate::protocol::termination_requested() {
            terminate_process_group(process_group);
            break (143, "cancelled");
        }
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            // Match Windows Job Object semantics: a command is not allowed to
            // leave detached descendants behind after its leader exits.
            terminate_process_group(process_group);
            break (status.code().unwrap_or(1), "exited");
        }
        if cancelled.load(Ordering::SeqCst) {
            terminate_process_group(process_group);
            let _ = child.kill();
            break (130, "cancelled");
        }
        if started.elapsed() >= Duration::from_millis(request.timeout_ms) {
            terminate_process_group(process_group);
            let _ = child.kill();
            break (124, "timed-out");
        }
        if stdin
            .as_ref()
            .is_some_and(|thread| thread.handle.is_finished())
        {
            let thread = stdin.take().unwrap();
            if !matches!(thread.handle.join(), Ok(Ok(()))) {
                terminate_process_group(process_group);
                let _ = child.kill();
                break (1, "crashed");
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    // On cancellation/timeout stop immediately; after a normal exit, drain
    // bytes already buffered before the process-group cleanup closes the pipes.
    if outcome != "exited" {
        stop_readers.store(true, Ordering::SeqCst);
    }
    let _ = child.wait();
    if let Some(thread) = stdin {
        let input = finish_with_deadline(thread, &stop_readers);
        // A successful child exit must not hide a failed or incomplete stdin
        // write. Preserve timeout/cancellation when they caused the broken pipe.
        if outcome == "exited" && !matches!(input, Some(Ok(()))) {
            code = 1;
            outcome = "crashed";
        }
    }
    if let Some(thread) = stdout {
        let _ = finish_with_deadline(thread, &stop_readers);
    }
    if let Some(thread) = stderr {
        let _ = finish_with_deadline(thread, &stop_readers);
    }
    crate::protocol::clear_active_process_group(process_group);
    output_state.finish(code, outcome);
    Ok(())
}

/// 排空一条输出管道，把读到的字节逐块（32KB）转发为流式事件；
/// 读错误按流结束处理。
fn stream_bytes<R: Read + AsRawFd>(
    mut stream: R,
    kind: &'static str,
    stop: Arc<AtomicBool>,
    state: Arc<OutputState>,
) {
    set_nonblocking(stream.as_raw_fd());
    let mut buffer = [0u8; 32 * 1024];
    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(size) => {
                if !state.with_output(|| send_stream(kind, &buffer[..size])) {
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => break,
        }
    }
}

struct OutputState {
    terminal: AtomicBool,
    gate: Mutex<()>,
}

impl OutputState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            terminal: AtomicBool::new(false),
            gate: Mutex::new(()),
        })
    }

    fn finish(&self, code: i32, outcome: &str) {
        let _guard = self
            .gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.terminal.store(true, Ordering::SeqCst);
        send_exit(code, outcome);
    }

    fn with_output(&self, emit: impl FnOnce()) -> bool {
        let _guard = self
            .gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.terminal.load(Ordering::SeqCst) {
            return false;
        }
        emit();
        true
    }
}

struct DoneThread<T> {
    handle: JoinHandle<T>,
    done: Receiver<()>,
}

fn spawn_with_done<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> DoneThread<T> {
    let (done_tx, done_rx) = mpsc::channel();
    let handle = std::thread::spawn(move || {
        let value = job();
        let _ = done_tx.send(());
        value
    });
    DoneThread {
        handle,
        done: done_rx,
    }
}

/// A peer that stops reading stdout must not hold the host forever.  Waiting
/// for completion is preferred, but after this deadline the thread is detached
/// and its pipe/read loop is allowed to finish independently.
fn finish_with_deadline<T>(thread: DoneThread<T>, stop: &AtomicBool) -> Option<T> {
    // Even the normal-exit path is bounded.  A descendant which called
    // setsid(2) can retain stdout/stderr after its leader exits, so waiting for
    // EOF indefinitely would hang the host forever.  Give already-buffered
    // bytes a short drain window, then tell the reader to stop and detach it.
    let done = thread.done.recv_timeout(Duration::from_secs(2)).is_ok();
    if done {
        thread.handle.join().ok()
    } else {
        stop.store(true, Ordering::SeqCst);
        if thread.done.recv_timeout(Duration::from_millis(250)).is_ok() {
            thread.handle.join().ok()
        } else {
            None
        }
    }
}

#[cfg(unix)]
fn terminate_process_group(group: u32) {
    if let Ok(group) = libc::pid_t::try_from(group) {
        terminate_process_group_id(group);
    }
}

/// Kill a process group and descendants reparented to the Linux subreaper.
/// This is also called by the protocol writer when the controller disconnects.
#[cfg(unix)]
pub(crate) fn terminate_process_group_id(group: libc::pid_t) {
    unsafe {
        // Negative pid addresses the entire process group. ESRCH is benign
        // when the leader already exited and the group was reaped.
        let _ = libc::kill(-group, libc::SIGKILL);
    }
    terminate_reparented_descendants();
}

#[cfg(not(unix))]
fn terminate_process_group(_group: u32) {}

#[cfg(target_os = "linux")]
fn enable_child_subreaper() {
    unsafe {
        let _ = libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
    }
}

#[cfg(not(target_os = "linux"))]
fn enable_child_subreaper() {}

#[cfg(target_os = "linux")]
fn terminate_reparented_descendants() {
    // Reparenting happens asynchronously after the group leader dies.  Repeat
    // the scan for a short bounded period; each pass kills direct and indirect
    // children of this host and reaps any resulting zombies.
    let host_pid = std::process::id() as i32;
    for _ in 0..40 {
        let descendants = linux_descendants(host_pid);
        if descendants.is_empty() {
            unsafe {
                let mut status = 0;
                while libc::waitpid(-1, &mut status, libc::WNOHANG) > 0 {}
            }
            break;
        }
        for pid in descendants {
            unsafe {
                let _ = libc::kill(pid, libc::SIGKILL);
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    unsafe {
        let mut status = 0;
        while libc::waitpid(-1, &mut status, libc::WNOHANG) > 0 {}
    }
}

#[cfg(target_os = "linux")]
fn linux_descendants(root: i32) -> Vec<i32> {
    use std::collections::{HashMap, HashSet};
    let mut parents = HashMap::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Ok(pid) = name.parse::<i32>() else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some(end) = stat.rfind(") ") else {
            continue;
        };
        let fields: Vec<_> = stat[end + 2..].split_whitespace().collect();
        // After the comm field, state is field 3 and ppid is field 4.
        if fields.len() > 1 {
            if let Ok(ppid) = fields[1].parse::<i32>() {
                parents.insert(pid, ppid);
            }
        }
    }
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        for (&pid, &ppid) in &parents {
            if ppid == parent && pid != root && seen.insert(pid) {
                result.push(pid);
                frontier.push(pid);
            }
        }
    }
    result
}

#[cfg(not(target_os = "linux"))]
fn terminate_reparented_descendants() {}

#[cfg(unix)]
fn set_nonblocking(fd: RawFd) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags >= 0 {
            let _ = libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn process_group_termination_reaches_shell_descendants() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 30"]);
        unsafe {
            command.pre_exec(|| {
                if libc::setpgid(0, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = command.spawn().expect("spawn shell process group");
        let started = Instant::now();
        terminate_process_group(child.id());
        let _ = child.wait();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "process group did not terminate promptly"
        );
    }

    #[test]
    fn output_state_suppresses_events_after_terminal() {
        let state = OutputState::new();
        let emitted = std::sync::atomic::AtomicUsize::new(0);
        assert!(state.with_output(|| {
            emitted.fetch_add(1, Ordering::SeqCst);
        }));
        state.terminal.store(true, Ordering::SeqCst);
        assert!(!state.with_output(|| {
            emitted.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(emitted.load(Ordering::SeqCst), 1);
    }
}
