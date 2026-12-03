//! Pure helpers for the Windows Run registry value (no I/O).

/// Value name under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
pub const RUN_VALUE_NAME: &str = "ai-reception-bar-app";

/// Build the string stored in the Run key for a given executable path.
pub fn windows_run_value(exe_path: &str) -> String {
    format!("\"{exe_path}\"")
}

/// True when `stored` points at the same executable as `exe_path`.
pub fn run_entry_matches(stored: &str, exe_path: &str) -> bool {
    let stored = stored.trim();
    stored == windows_run_value(exe_path) || stored == exe_path.trim()
}

/// Resolve checkbox state after a user toggle or the install default.
pub fn autostart_enabled_after_toggle(was_enabled: bool, user_checked: bool) -> bool {
    if user_checked == was_enabled {
        was_enabled
    } else {
        user_checked
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_value_quotes_the_exe_path() {
        assert_eq!(
            windows_run_value(r"C:\apps\bar-app.exe"),
            r#""C:\apps\bar-app.exe""#
        );
    }

    #[test]
    fn run_entry_matches_quoted_and_plain_paths() {
        let exe = r"C:\apps\bar-app.exe";
        assert!(run_entry_matches(r#""C:\apps\bar-app.exe""#, exe));
        assert!(run_entry_matches(exe, exe));
        assert!(!run_entry_matches(r"C:\other.exe", exe));
    }

    #[test]
    fn toggle_flips_only_when_the_user_changes_the_box() {
        assert!(autostart_enabled_after_toggle(true, true));
        assert!(!autostart_enabled_after_toggle(true, false));
        assert!(autostart_enabled_after_toggle(false, true));
    }
}
