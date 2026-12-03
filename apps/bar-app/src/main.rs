#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod beep;
mod demo_image;

use std::fmt;
use std::fs;
use std::path::PathBuf;

use bar_app_core::BarAppConfig;

fn main() -> eframe::Result<()> {
    let demo = std::env::args().any(|arg| arg == "--demo-alert");
    let cfg = if demo {
        demo_config()
    } else {
        load_config().map_err(to_eframe)?
    };
    if demo {
        app::run_demo(cfg)
    } else {
        app::run_with_config(cfg)
    }
}

fn demo_config() -> BarAppConfig {
    BarAppConfig::parse(
        r#"
service_url = "http://192.0.2.10:8080"
token = "demo-local-token-not-for-network"
client_name = "demo-bar-pc"
"#,
    )
    .expect("demo config")
}

fn load_config() -> Result<BarAppConfig, ConfigLoadError> {
    let path = config_path();
    let text = fs::read_to_string(&path).map_err(|source| ConfigLoadError::Read {
        path: path.display().to_string(),
        source,
    })?;
    BarAppConfig::parse(&text).map_err(ConfigLoadError::Parse)
}

fn config_path() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata)
            .join("ai-reception")
            .join("bar-app.toml");
    }
    PathBuf::from("bar-app.toml")
}

#[derive(Debug)]
enum ConfigLoadError {
    Read {
        path: String,
        source: std::io::Error,
    },
    Parse(bar_app_core::config::ConfigError),
}

// Config errors are shown once at startup on the main thread.
unsafe impl Send for ConfigLoadError {}
unsafe impl Sync for ConfigLoadError {}

impl std::error::Error for ConfigLoadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            ConfigLoadError::Read { source, .. } => Some(source),
            ConfigLoadError::Parse(_) => None,
        }
    }
}

impl fmt::Display for ConfigLoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigLoadError::Read { path, source } => {
                write!(f, "could not read config at {path}: {source}")
            }
            ConfigLoadError::Parse(e) => write!(f, "{e}"),
        }
    }
}

fn to_eframe(err: ConfigLoadError) -> eframe::Error {
    eframe::Error::AppCreation(Box::new(err))
}
