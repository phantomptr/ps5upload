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

/// Something harmless asked of the same program: on a Mac this is what makes the system ask whether
/// this app may control it. The other systems need no such yes.
fn permission_command(os: &str) -> Option<(&'static str, &'static [&'static str])> {
    (os == "macos").then_some((
        "/usr/bin/osascript",
        &["-e", "tell application \"System Events\" to get name"],
    ))
}

/// Whether the computer will let this app shut it down later, asked while someone is there.
#[tauri::command]
pub async fn computer_shutdown_allowed() -> Result<(), String> {
    match permission_command(std::env::consts::OS) {
        Some((program, args)) => run(program, args).await,
        None => Ok(()),
    }
}

/// Brings the window up for the countdown: it may be in the tray or behind others.
#[tauri::command]
pub fn computer_shutdown_soon(app: tauri::AppHandle) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    crate::tray::show_main(&app);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = app;
}

#[tauri::command]
pub async fn computer_shutdown() -> Result<(), String> {
    let (program, args) = shutdown_command(std::env::consts::OS)
        .ok_or_else(|| "not possible on this system".to_string())?;
    run(program, args).await
}

async fn run(program: &str, args: &[&str]) -> Result<(), String> {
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
    use super::{permission_command, shutdown_command};

    #[test]
    fn only_a_mac_is_asked_beforehand_and_nothing_is_shut_down_by_it() {
        let (_, args) = permission_command("macos").unwrap();
        assert!(!args.iter().any(|a| a.contains("shut down")));
        assert!(permission_command("windows").is_none() && permission_command("linux").is_none());
    }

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
