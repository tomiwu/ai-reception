//! The log file of the bar app: a time on each line, no secrets, rotation by size.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::PathBuf;

use crate::time_fmt::unix_ms_to_iso;

pub const LOG_MAX_BYTES: u64 = 1_048_576;
/// The current file and the old files together.
pub const LOG_KEEP_FILES: usize = 3;
/// A shorter secret could remove normal words from the log.
const MIN_SECRET_LEN: usize = 4;

pub struct RotatingLog {
    path: PathBuf,
    max_bytes: u64,
    secrets: Vec<String>,
}

impl RotatingLog {
    /// Makes the folder of `path`. When the file gets to `max_bytes`, it becomes `<path>.1`.
    pub fn open(path: PathBuf, max_bytes: u64) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        Ok(Self {
            path,
            max_bytes,
            secrets: Vec::new(),
        })
    }

    /// Later lines show `[redacted]` in place of `secret`.
    pub fn add_secret(&mut self, secret: &str) {
        if secret.len() >= MIN_SECRET_LEN {
            self.secrets.push(secret.to_string());
        }
    }

    pub fn append(&self, now_ms: u64, message: &str) -> io::Result<()> {
        let line = self
            .secrets
            .iter()
            .fold(message.to_string(), |line, secret| {
                line.replace(secret.as_str(), "[redacted]")
            });
        self.rotate_if_full()?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        writeln!(file, "{} {line}", unix_ms_to_iso(now_ms))
    }

    fn rotate_if_full(&self) -> io::Result<()> {
        let Ok(meta) = fs::metadata(&self.path) else {
            return Ok(());
        };
        if meta.len() < self.max_bytes {
            return Ok(());
        }
        for index in (1..LOG_KEEP_FILES - 1).rev() {
            let from = self.old_file(index);
            if from.exists() {
                fs::rename(&from, self.old_file(index + 1))?;
            }
        }
        fs::rename(&self.path, self.old_file(1))
    }

    fn old_file(&self, index: usize) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(format!(".{index}"));
        PathBuf::from(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_log(test: &str, max_bytes: u64) -> (PathBuf, RotatingLog) {
        let dir = std::env::temp_dir().join(format!("bar-app-log-{test}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("logs").join("bar-app.log");
        let log = RotatingLog::open(path.clone(), max_bytes).expect("open");
        (path, log)
    }

    fn read(path: &PathBuf) -> String {
        fs::read_to_string(path).unwrap_or_default()
    }

    #[test]
    fn lines_have_a_time_and_no_secret() {
        let (path, mut log) = temp_log("redact", LOG_MAX_BYTES);
        log.add_secret("abc-secret-xyz");
        log.add_secret("ab");
        log.append(0, "connect token=abc-secret-xyz tab=ab")
            .expect("append");
        assert_eq!(
            read(&path),
            "1970-01-01T00:00:00.000Z connect token=[redacted] tab=ab\n"
        );
    }

    #[test]
    fn a_full_file_rotates_and_only_three_files_stay() {
        let (path, log) = temp_log("rotate", 10);
        for n in 0..5 {
            log.append(0, &format!("line {n}")).expect("append");
        }
        assert!(read(&path).ends_with("line 4\n"));
        assert!(read(&log.old_file(1)).ends_with("line 3\n"));
        assert!(read(&log.old_file(2)).ends_with("line 2\n"));
        assert!(!log.old_file(3).exists());
    }
}
