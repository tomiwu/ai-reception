use std::path::PathBuf;

pub fn config_path() -> PathBuf {
    known_folder("APPDATA")
        .join("ai-reception")
        .join("bar-app.toml")
}

pub fn log_path() -> PathBuf {
    known_folder("LOCALAPPDATA")
        .join("ai-reception")
        .join("bar-app.log")
}

fn known_folder(env_var: &str) -> PathBuf {
    std::env::var(env_var)
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}
