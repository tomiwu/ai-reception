#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod autostart_win;
mod beep;
mod demo_image;
mod desk;
mod file_log;
mod instance;
mod paths;
mod tray;

use std::fmt;
use std::fs;

use bar_app_core::BarAppConfig;
use bar_app_core::config::ConfigError;

use crate::desk::{Startup, run as run_desk};
use crate::file_log::{init as init_log, install_panic_hook, log_line};
use crate::instance::PrimaryInstance;
use crate::paths::config_path;

fn main() -> eframe::Result<()> {
    install_panic_hook();
    init_log(paths::log_path(), vec![]).map_err(map_io_err)?;

    let primary = match PrimaryInstance::acquire() {
        Ok(p) => p,
        Err(err) if err == "second instance" => return Ok(()),
        Err(err) => return Err(eframe::Error::AppCreation(Box::new(StdIo(err)))),
    };

    let demo = std::env::args().any(|arg| arg == "--demo-alert");
    let startup = if demo {
        Startup::Demo(demo_config())
    } else {
        match load_config() {
            Ok(cfg) => {
                let secrets = vec![cfg.token().to_string()];
                if let Err(err) = init_log(paths::log_path(), secrets) {
                    log_line(&format!("log reinit failed: {err}"));
                }
                Startup::Ready(cfg)
            }
            Err(ConfigLoadError::Read { .. }) => Startup::Setup { parse_error: None },
            Err(ConfigLoadError::Parse(e)) => Startup::Setup {
                parse_error: Some(e.to_string()),
            },
        }
    };

    run_desk(startup, primary)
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

#[derive(Debug)]
enum ConfigLoadError {
    Read {
        path: String,
        source: std::io::Error,
    },
    Parse(ConfigError),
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

#[derive(Debug)]
struct StdIo(String);

impl fmt::Display for StdIo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StdIo {}

fn map_io_err(err: std::io::Error) -> eframe::Error {
    eframe::Error::AppCreation(Box::new(err))
}
