//! The one log file of the app: `%LOCALAPPDATA%\ai-reception\bar-app.log`.
//! The log is best effort: a log error does not stop the app.

use std::sync::Mutex;

use bar_app_core::logging::{LOG_MAX_BYTES, RotatingLog};

use crate::app::now_unix_ms;
use crate::paths;

static LOG: Mutex<Option<RotatingLog>> = Mutex::new(None);

pub fn init() {
    if let (Ok(log), Ok(mut slot)) = (
        RotatingLog::open(paths::log_path(), LOG_MAX_BYTES),
        LOG.lock(),
    ) {
        *slot = Some(log);
    }
}

pub fn add_secret(secret: &str) {
    if let Ok(mut slot) = LOG.lock()
        && let Some(log) = slot.as_mut()
    {
        log.add_secret(secret);
    }
}

pub fn log_line(message: &str) {
    if let Ok(slot) = LOG.lock()
        && let Some(log) = slot.as_ref()
    {
        let _ = log.append(now_unix_ms(), message);
    }
}

pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log_line(&format!("panic: {info}"));
        default(info);
    }));
}
