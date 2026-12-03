use std::path::{Path, PathBuf};

pub fn config_path() -> PathBuf {
    appdata().join("ai-reception").join("bar-app.toml")
}

pub fn log_path() -> PathBuf {
    local_appdata().join("ai-reception").join("bar-app.log")
}

pub fn ensure_parent(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    Ok(())
}

fn appdata() -> PathBuf {
    std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn local_appdata() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}
