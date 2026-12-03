//! The app around the alert window: tray menu, first-run settings form, close to tray, one copy.

use std::fs;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use bar_app_core::{BarAppConfig, TrayStatus};
use eframe::Frame;
use eframe::egui::{self, ViewportCommand};

use crate::app::BarAlertApp;
use crate::app_error;
use crate::autostart::Autostart;
use crate::file_log::{self, log_line};
use crate::instance::PrimaryInstance;
use crate::paths::config_path;
use crate::tray::{TrayAction, TrayController};

const FIELD_SPACING: f32 = 8.0;
const SETUP_WINDOW_SIZE: [f32; 2] = [480.0, 360.0];
/// The tray menu and a second start must work while no alert window is on screen.
const POLL_EVERY: Duration = Duration::from_millis(200);

pub enum Startup {
    Demo(BarAppConfig),
    Ready(BarAppConfig),
    Setup { parse_error: Option<String> },
}

pub fn run(startup: Startup, primary: PrimaryInstance) -> eframe::Result<()> {
    let autostart = Autostart::for_this_exe().map_err(app_error)?;
    let tray =
        TrayController::install(autostart.is_enabled().unwrap_or(true)).map_err(app_error)?;
    let (inner_size, visible) = match &startup {
        Startup::Demo(cfg) => (window_size(cfg), true),
        Startup::Ready(cfg) => (window_size(cfg), false),
        Startup::Setup { .. } => (SETUP_WINDOW_SIZE.into(), true),
    };
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size(inner_size)
            .with_visible(visible),
        ..Default::default()
    };
    eframe::run_native(
        "ai-reception bar app",
        options,
        Box::new(move |cc| {
            let (status_tx, status_rx) = mpsc::channel();
            let mode = match startup {
                Startup::Setup { parse_error } => Mode::Setup(SetupForm::new(parse_error)),
                Startup::Demo(cfg) => Mode::main(&cc.egui_ctx, cfg, false, &status_tx),
                Startup::Ready(cfg) => Mode::main(&cc.egui_ctx, cfg, true, &status_tx),
            };
            log_line("bar app started");
            Ok(Box::new(DeskApp {
                mode,
                tray,
                status_rx,
                status_tx,
                autostart,
                quit: false,
                primary,
            }))
        }),
    )
}

fn window_size(cfg: &BarAppConfig) -> egui::Vec2 {
    egui::vec2(cfg.window_width as f32, cfg.window_height as f32)
}

enum Mode {
    Setup(SetupForm),
    Main(Box<BarAlertApp>),
}

impl Mode {
    fn main(
        ctx: &egui::Context,
        cfg: BarAppConfig,
        connect_service: bool,
        status_tx: &Sender<TrayStatus>,
    ) -> Self {
        Mode::Main(Box::new(BarAlertApp::new(
            ctx,
            cfg,
            connect_service,
            status_tx.clone(),
        )))
    }
}

struct SetupForm {
    service_url: String,
    token: String,
    client_name: String,
    error: Option<String>,
    parse_error: Option<String>,
}

impl SetupForm {
    fn new(parse_error: Option<String>) -> Self {
        Self {
            service_url: "http://192.0.2.10:8080".to_string(),
            token: String::new(),
            client_name: "bar-pc-1".to_string(),
            error: None,
            parse_error,
        }
    }

    /// Returns the saved config after a press on "Save".
    fn draw(&mut self, ui: &mut egui::Ui) -> Option<BarAppConfig> {
        ui.heading("Bar app settings");
        ui.label("Stored at:");
        ui.monospace(config_path().display().to_string());
        if let Some(err) = &self.parse_error {
            ui.colored_label(egui::Color32::YELLOW, err);
        }
        ui.add_space(FIELD_SPACING);
        ui.label("Service URL");
        ui.text_edit_singleline(&mut self.service_url);
        ui.label("Token");
        ui.add(egui::TextEdit::singleline(&mut self.token).password(true));
        ui.label("PC name (client_name)");
        ui.text_edit_singleline(&mut self.client_name);
        if let Some(err) = &self.error {
            ui.colored_label(egui::Color32::RED, err);
        }
        if !ui.button("Save").clicked() {
            return None;
        }
        self.save().map_err(|err| self.error = Some(err)).ok()
    }

    fn save(&self) -> Result<BarAppConfig, String> {
        let cfg = BarAppConfig::from_setup(&self.service_url, &self.token, &self.client_name)
            .map_err(|e| e.to_string())?;
        let path = config_path();
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        fs::write(&path, cfg.to_toml_string()).map_err(|e| e.to_string())?;
        file_log::add_secret(cfg.token());
        log_line("config saved");
        Ok(cfg)
    }
}

struct DeskApp {
    mode: Mode,
    tray: TrayController,
    status_rx: Receiver<TrayStatus>,
    status_tx: Sender<TrayStatus>,
    autostart: Autostart,
    /// Set by "Quit". Without it, a close request only hides the window.
    quit: bool,
    primary: PrimaryInstance,
}

impl DeskApp {
    fn poll_tray_and_instance(&mut self, ctx: &egui::Context) {
        for status in self.status_rx.try_iter() {
            self.tray.set_status(status);
        }
        for action in self.tray.poll_actions() {
            match action {
                TrayAction::Open => self.open_window(ctx),
                TrayAction::TestAlert => {
                    if let Mode::Main(main) = &mut self.mode {
                        main.show_test_alert(ctx);
                        self.open_window(ctx);
                    }
                }
                TrayAction::Mute15 => {
                    if let Mode::Main(main) = &mut self.mode {
                        main.mute_from_tray();
                    }
                }
                TrayAction::SetAutostart(on) => self.set_autostart(on),
                TrayAction::Quit => {
                    self.quit = true;
                    ctx.send_viewport_cmd(ViewportCommand::Close);
                }
            }
        }
        if self.primary.show_requested() {
            self.open_window(ctx);
        }
    }

    fn open_window(&mut self, ctx: &egui::Context) {
        if let Mode::Main(main) = &mut self.mode {
            main.cancel_hide();
        }
        ctx.send_viewport_cmd(ViewportCommand::Visible(true));
        ctx.send_viewport_cmd(ViewportCommand::Focus);
    }

    /// If the change fails, the check box goes back to the old state.
    fn set_autostart(&mut self, on: bool) {
        let checked = match self.autostart.set_enabled(on) {
            Ok(()) => {
                log_line(if on {
                    "autostart enabled"
                } else {
                    "autostart disabled"
                });
                on
            }
            Err(err) => {
                log_line(&format!("autostart change failed: {err}"));
                !on
            }
        };
        self.tray.set_autostart_checked(checked);
    }
}

impl eframe::App for DeskApp {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut Frame) {
        self.poll_tray_and_instance(ctx);
        if !self.quit && ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(ViewportCommand::CancelClose);
            ctx.send_viewport_cmd(ViewportCommand::Visible(false));
        }
        match &mut self.mode {
            Mode::Main(main) => main.logic(ctx),
            Mode::Setup(_) => ctx.request_repaint_after(POLL_EVERY),
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut Frame) {
        match &mut self.mode {
            Mode::Main(main) => main.ui(ui),
            Mode::Setup(form) => {
                if let Some(cfg) = form.draw(ui) {
                    let ctx = ui.ctx().clone();
                    ctx.send_viewport_cmd(ViewportCommand::Visible(false));
                    ctx.send_viewport_cmd(ViewportCommand::InnerSize(window_size(&cfg)));
                    self.mode = Mode::main(&ctx, cfg, true, &self.status_tx);
                }
            }
        }
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        log_line("bar app exit");
        if let Mode::Main(main) = &mut self.mode {
            main.on_exit();
        }
    }
}
