//! MSYS mount tables belong to the installation and user, not to a Bash process.
//! The mutex coordinates only participating PosixLoom hosts; it is not a sandbox.
use super::*;
use windows_sys::Win32::Foundation::{WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex};

pub(super) struct ShellNamespaceGuard(OwnedHandle);
pub(super) enum NamespaceWait {
    Acquired(ShellNamespaceGuard),
    Stopped(&'static str),
}

impl ShellNamespaceGuard {
    pub(super) fn acquire(
        key: &str,
        started: Instant,
        timeout_ms: u64,
        cancelled: &AtomicBool,
    ) -> Result<NamespaceWait, String> {
        let name = wide(&format!("Global\\PosixLoom.Shell.{key}"));
        // Default user DACL, and deliberately non-inheritable. Mutex ownership is
        // released by Windows if this host thread/process terminates unexpectedly.
        let handle = OwnedHandle(unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) });
        if handle.0.is_null() {
            return Err(format!("CreateMutexW shell namespace failed: {}", unsafe {
                GetLastError()
            }));
        }
        loop {
            if cancelled.load(Ordering::SeqCst) {
                return Ok(NamespaceWait::Stopped("cancelled"));
            }
            if started.elapsed() >= Duration::from_millis(timeout_ms) {
                return Ok(NamespaceWait::Stopped("timed-out"));
            }
            let remaining = Duration::from_millis(timeout_ms).saturating_sub(started.elapsed());
            let wait_ms = remaining.as_millis().clamp(1, 50) as u32;
            match unsafe { WaitForSingleObject(handle.0, wait_ms) } {
                WAIT_OBJECT_0 | WAIT_ABANDONED => {
                    let guard = Self(handle);
                    // The timeout/cancel may have arrived during the kernel wait.
                    if cancelled.load(Ordering::SeqCst) {
                        drop(guard);
                        return Ok(NamespaceWait::Stopped("cancelled"));
                    }
                    if started.elapsed() >= Duration::from_millis(timeout_ms) {
                        drop(guard);
                        return Ok(NamespaceWait::Stopped("timed-out"));
                    }
                    return Ok(NamespaceWait::Acquired(guard));
                }
                WAIT_TIMEOUT => continue,
                _ => {
                    return Err(format!(
                        "WaitForSingleObject shell namespace failed: {}",
                        unsafe { GetLastError() }
                    ))
                }
            }
        }
    }
}

impl Drop for ShellNamespaceGuard {
    fn drop(&mut self) {
        // This guard is created and dropped on the execute thread which owns it.
        unsafe { ReleaseMutex(self.0 .0) };
    }
}

#[cfg(all(test, feature = "local-tests"))]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/local-tests/namespace.rs"
    ));
}
