//! The autostart value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`.
//! The installer writes the same name and value.

pub const RUN_VALUE_NAME: &str = "ai-reception-bar-app";

/// The quotes keep a path with spaces (for example a user name with a space) as one path.
pub fn windows_run_value(exe_path: &str) -> String {
    format!("\"{exe_path}\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_value_quotes_the_exe_path() {
        assert_eq!(
            windows_run_value(r"C:\Users\Anna Nowak\bar-app.exe"),
            r#""C:\Users\Anna Nowak\bar-app.exe""#
        );
    }
}
