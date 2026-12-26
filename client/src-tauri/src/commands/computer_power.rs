//! Turn this computer off once the work is done (the convert queue's switch, #1368). The page counts
//! down first and can be stopped; nothing here forces a program that has unsaved work to close.

/// The system's own way to shut down, asked the polite way on every system.
fn shutdown_command(os: &str) -> Option<(&'static str, &'static [&'static str])> {
    match os {
        "windows" => Some(("shutdown.exe", &["/s", "/t", "0"])),
        "macos" => Some((
            "/usr/bin/osascript",
            &["-e", "tell application \"System Events\" to shut down"],
        )),
        "linux" => Some(("systemctl", &["poweroff"])),
        _ => None,
    }
}

#[tauri::command]
pub async fn computer_shutdown() -> Result<(), String> {
    let (program, args) = shutdown_command(std::env::consts::OS)
        .ok_or_else(|| "not possible on this system".to_string())?;
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000); // no console window
    let out = cmd.output().await.map_err(|e| format!("{program}: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if why.is_empty() {
        format!("{program}: {}", out.status)
    } else {
        why
    })
}

#[cfg(test)]
mod tests {
    use super::shutdown_command;

    #[test]
    fn every_desktop_is_asked_and_never_forced() {
        for os in ["windows", "macos", "linux"] {
            let (program, args) = shutdown_command(os).unwrap();
            assert!(!program.is_empty() && !args.is_empty(), "{os}");
            assert!(!args.iter().any(|a| matches!(*a, "/f" | "-f" | "--force")));
        }
        assert!(shutdown_command("android").is_none() && shutdown_command("ios").is_none());
    }
}
