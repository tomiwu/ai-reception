use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use bar_app_core::logging::{LOG_KEEP_FILES, LOG_MAX_BYTES, redact_secrets};

static LOG: Mutex<Option<FileLogger>> = Mutex::new(None);

pub fn init(path: PathBuf, secrets: Vec<String>) -> std::io::Result<()> {
    crate::paths::ensure_parent(&path)?;
    let logger = FileLogger::open(path, secrets)?;
    if let Ok(mut slot) = LOG.lock() {
        *slot = Some(logger);
    }
    Ok(())
}

pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log_line(&format!("panic: {info}"));
        default(info);
    }));
}

pub fn log_line(message: &str) {
    let Some(text) = LOG
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|l| l.format_line(message)))
    else {
        return;
    };
    if let Ok(mut guard) = LOG.lock()
        && let Some(logger) = guard.as_mut()
    {
        let _ = logger.append(&text);
    }
}

struct FileLogger {
    path: PathBuf,
    secrets: Vec<String>,
}

impl FileLogger {
    fn open(path: PathBuf, secrets: Vec<String>) -> std::io::Result<Self> {
        Ok(Self { path, secrets })
    }

    fn format_line(&self, message: &str) -> String {
        let secret_refs: Vec<&str> = self.secrets.iter().map(String::as_str).collect();
        redact_secrets(message.to_string(), &secret_refs)
    }

    fn append(&mut self, line: &str) -> std::io::Result<()> {
        self.rotate_if_needed()?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        writeln!(file, "{line}")?;
        Ok(())
    }

    fn rotate_if_needed(&self) -> std::io::Result<()> {
        let Ok(meta) = fs::metadata(&self.path) else {
            return Ok(());
        };
        if meta.len() < LOG_MAX_BYTES {
            return Ok(());
        }
        for index in (1..LOG_KEEP_FILES).rev() {
            let from = numbered_path(&self.path, index);
            let to = numbered_path(&self.path, index + 1);
            if from.exists() {
                let _ = fs::remove_file(&to);
                fs::rename(&from, &to)?;
            }
        }
        let first = numbered_path(&self.path, 1);
        let _ = fs::remove_file(&first);
        fs::rename(&self.path, &first)?;
        Ok(())
    }
}

fn numbered_path(base: &Path, index: usize) -> PathBuf {
    let file_name = base
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("bar-app.log");
    base.with_file_name(format!("{file_name}.{index}"))
}
