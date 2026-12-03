#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod autostart;
mod beep;
mod demo_image;
mod desk;
mod file_log;
mod instance;
mod paths;
mod tray;

use std::fs;

use bar_app_core::BarAppConfig;

use crate::desk::Startup;
use crate::instance::PrimaryInstance;

fn main() -> eframe::Result<()> {
    file_log::install_panic_hook();
    file_log::init();

    let Some(primary) = PrimaryInstance::acquire().map_err(app_error)? else {
        return Ok(());
    };

    let startup = if std::env::args().any(|arg| arg == "--demo-alert") {
        Startup::Demo(demo_config())
    } else {
        match fs::read_to_string(paths::config_path()) {
            Err(_) => Startup::Setup { parse_error: None },
            Ok(text) => match BarAppConfig::parse(&text) {
                Ok(cfg) => {
                    file_log::add_secret(cfg.token());
                    Startup::Ready(cfg)
                }
                Err(err) => Startup::Setup {
                    parse_error: Some(err.to_string()),
                },
            },
        }
    };

    desk::run(startup, primary)
}

fn demo_config() -> BarAppConfig {
    BarAppConfig::from_setup(
        "http://192.0.2.10:8080",
        "demo-local-token-not-for-network",
        "demo-bar-pc",
    )
    .expect("demo config")
}

#[derive(Debug)]
struct AppError(String);

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AppError {}

pub(crate) fn app_error(message: String) -> eframe::Error {
    eframe::Error::AppCreation(Box::new(AppError(message)))
}
