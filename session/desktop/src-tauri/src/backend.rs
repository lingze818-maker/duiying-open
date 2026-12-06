use std::path::Path;
use std::process::{Child, Command};
use std::thread;
use std::time::Duration;

pub struct BackendGuard {
    child: Option<Child>,
}

impl Drop for BackendGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
        }
    }
}

pub fn ensure_backend(root: &Path) -> Result<BackendGuard, String> {
    if !root.join("server.py").is_file() {
        return Err("DUIYING_ROOT 下没有 server.py".into());
    }
    let venv_unix = root.join(".venv").join("bin").join("python");
    let venv_win = root.join(".venv").join("Scripts").join("python.exe");
    let python = if venv_unix.is_file() {
        venv_unix
    } else if venv_win.is_file() {
        venv_win
    } else {
        Path::new("python3").to_path_buf()
    };
    let child = Command::new(python)
        .arg("server.py")
        .current_dir(root)
        .spawn()
        .map_err(|err| err.to_string())?;
    thread::sleep(Duration::from_millis(200));
    Ok(BackendGuard { child: Some(child) })
}
