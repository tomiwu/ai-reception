use std::fs;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use bar_app_core::AppInput;
use bar_app_core::BarAppConfig;
use bar_app_core::TrayStatus;
use eframe::Frame;
use eframe::egui::{self, ViewportCommand};

use crate::app::BarAlertApp;
use crate::autostart_win::Autostart;
use crate::file_log::log_line;
use crate::instance::PrimaryInstance;
use crate::paths::{self, config_path};
use crate::tray::{TrayAction, TrayController};

const FIELD_SPACING: f32 = 8.0;

pub enum Startup {
    Demo(BarAppConfig),
    Ready(BarAppConfig),
    Setup { parse_error: Option<String> },
}

pub fn run(startup: Startup, primary: PrimaryInstance) -> eframe::Result<()> {
    let visible = matches!(startup, Startup::Demo(_) | Startup::Setup { .. });
    let (action_tx, action_rx) = mpsc::channel();
    let (status_tx, status_rx) = mpsc::channel();
    let autostart =
        autostart_for_run().map_err(|e| eframe::Error::AppCreation(Box::new(StdError(e))))?;
    let autostart_on = autostart
        .as_ref()
        .and_then(|a| a.is_enabled().ok())
        .unwrap_or(true);
    let tray = TrayController::install(action_tx, autostart_on)
        .map_err(|e| eframe::Error::AppCreation(Box::new(StdError(e))))?;

    let (width, height) = window_size(&startup);
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([width, height])
            .with_visible(visible),
        ..Default::default()
    };

    eframe::run_native(
        "ai-reception bar app",
        options,
        Box::new(move |cc| {
            Ok(Box::new(DeskApp::new(
                cc, startup, tray, action_rx, status_rx, status_tx, autostart, primary,
            )))
        }),
    )
}

fn window_size(startup: &Startup) -> (f32, f32) {
    match startup {
        Startup::Demo(cfg) | Startup::Ready(cfg) => {
            (cfg.window_width as f32, cfg.window_height as f32)
        }
        Startup::Setup { .. } => (480.0, 360.0),
    }
}

#[derive(Debug)]
struct StdError(String);

impl std::fmt::Display for StdError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StdError {}

enum Mode {
    Setup(SetupForm),
    Main(Box<BarAlertApp>),
}

struct SetupForm {
    service_url: String,
    token: String,
    client_name: String,
    error: Option<String>,
    parse_error: Option<String>,
}

struct DeskApp {
    mode: Mode,
    tray: TrayController,
    action_rx: Receiver<TrayAction>,
    status_rx: Receiver<TrayStatus>,
    status_tx: Sender<TrayStatus>,
    autostart: Option<Autostart>,
    really_quit: bool,
    primary: PrimaryInstance,
}

impl DeskApp {
    #[allow(clippy::too_many_arguments)]
    fn new(
        cc: &eframe::CreationContext<'_>,
        startup: Startup,
        tray: TrayController,
        action_rx: Receiver<TrayAction>,
        status_rx: Receiver<TrayStatus>,
        status_tx: Sender<TrayStatus>,
        autostart: Option<Autostart>,
        primary: PrimaryInstance,
    ) -> Self {
        let mode = match startup {
            Startup::Setup { parse_error } => Mode::Setup(SetupForm {
                service_url: "http://192.0.2.10:8080".to_string(),
                token: String::new(),
                client_name: "bar-pc-1".to_string(),
                error: None,
                parse_error,
            }),
            Startup::Demo(cfg) => Mode::Main(Box::new(BarAlertApp::new(
                &cc.egui_ctx,
                cfg,
                false,
                status_tx.clone(),
            ))),
            Startup::Ready(cfg) => Mode::Main(Box::new(BarAlertApp::new(
                &cc.egui_ctx,
                cfg,
                true,
                status_tx.clone(),
            ))),
        };
        log_line("bar app started");
        Self {
            mode,
            tray,
            action_rx,
            status_rx,
            status_tx,
            autostart,
            really_quit: false,
            primary,
        }
    }

    fn poll_tray_and_instance(&mut self, ctx: &egui::Context) {
        self.tray.poll_events();
        for status in self.status_rx.try_iter() {
            self.tray.set_status(status);
        }
        let actions: Vec<TrayAction> = self.action_rx.try_iter().collect();
        for action in actions {
            self.on_tray_action(ctx, action);
        }
        while self.primary.poll_show().is_some() {
            self.open_window(ctx);
        }
    }

    fn on_tray_action(&mut self, ctx: &egui::Context, action: TrayAction) {
        match action {
            TrayAction::Open => self.open_window(ctx),
            TrayAction::TestAlert => self.start_demo_alert(ctx),
            TrayAction::Mute15 => self.tray_mute(),
            TrayAction::ToggleAutostart(on) => self.set_autostart(on),
            TrayAction::Quit => {
                self.really_quit = true;
                ctx.send_viewport_cmd(ViewportCommand::Close);
            }
        }
    }

    fn open_window(&mut self, ctx: &egui::Context) {
        if let Mode::Main(main) = &mut self.mode {
            main.as_mut().open_from_tray();
        }
        ctx.send_viewport_cmd(ViewportCommand::Visible(true));
        ctx.send_viewport_cmd(ViewportCommand::Focus);
    }

    fn start_demo_alert(&mut self, ctx: &egui::Context) {
        if let Mode::Main(main) = &mut self.mode {
            main.as_mut().trigger_demo_alert(ctx);
            self.open_window(ctx);
        }
    }

    fn tray_mute(&mut self) {
        if let Mode::Main(main) = &mut self.mode {
            main.as_mut().dispatch_input(AppInput::TrayMuteBeep);
        }
    }

    fn set_autostart(&mut self, on: bool) {
        let Some(autostart) = &self.autostart else {
            return;
        };
        match autostart.set_enabled(on) {
            Ok(()) => {
                self.tray.set_autostart_checked(on);
                log_line(if on {
                    "autostart enabled"
                } else {
                    "autostart disabled"
                });
            }
            Err(err) => log_line(&format!("autostart change failed: {err}")),
        }
    }

    fn handle_close(&mut self, ctx: &egui::Context) {
        let close = ctx.input(|i| i.viewport().close_requested());
        if !close {
            return;
        }
        if self.really_quit {
            return;
        }
        ctx.send_viewport_cmd(ViewportCommand::CancelClose);
        ctx.send_viewport_cmd(ViewportCommand::Visible(false));
    }
}

impl eframe::App for DeskApp {
    fn logic(&mut self, ctx: &egui::Context, frame: &mut Frame) {
        self.poll_tray_and_instance(ctx);
        self.handle_close(ctx);
        match &mut self.mode {
            Mode::Main(main) => main.as_mut().logic(ctx, frame),
            Mode::Setup(_) => {
                ctx.request_repaint_after(Duration::from_millis(200));
            }
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, frame: &mut Frame) {
        if let Mode::Main(main) = &mut self.mode {
            main.as_mut().ui(ui, frame);
            return;
        }
        if let Mode::Setup(form) = &mut self.mode
            && let Some(main) = draw_setup(ui, form, &self.status_tx)
        {
            self.mode = Mode::Main(Box::new(main));
        }
    }

    fn on_exit(&mut self, gl: Option<&eframe::glow::Context>) {
        log_line("bar app exit");
        if let Mode::Main(main) = &mut self.mode {
            main.as_mut().on_exit(gl);
        }
    }
}

fn draw_setup(
    ui: &mut egui::Ui,
    form: &mut SetupForm,
    status_tx: &Sender<TrayStatus>,
) -> Option<BarAlertApp> {
    ui.heading("Bar app settings");
    ui.label("Stored at:");
    ui.monospace(config_path().display().to_string());
    if let Some(err) = &form.parse_error {
        ui.colored_label(egui::Color32::YELLOW, err);
    }
    ui.add_space(FIELD_SPACING);
    ui.label("Service URL");
    ui.text_edit_singleline(&mut form.service_url);
    ui.label("Token");
    ui.add(egui::TextEdit::singleline(&mut form.token).password(true));
    ui.label("PC name (client_name)");
    ui.text_edit_singleline(&mut form.client_name);
    if let Some(err) = &form.error {
        ui.colored_label(egui::Color32::RED, err);
    }
    if !ui.button("Save").clicked() {
        return None;
    }
    let snapshot = SetupForm {
        service_url: form.service_url.clone(),
        token: form.token.clone(),
        client_name: form.client_name.clone(),
        error: None,
        parse_error: None,
    };
    match write_setup(&snapshot) {
        Ok(cfg) => {
            form.error = None;
            form.token.clear();
            let cc = ui.ctx();
            let size = egui::vec2(cfg.window_width as f32, cfg.window_height as f32);
            let token = cfg.token().to_string();
            let _ = crate::file_log::init(paths::log_path(), vec![token]);
            let main = BarAlertApp::new(cc, cfg, true, status_tx.clone());
            cc.send_viewport_cmd(ViewportCommand::Visible(false));
            cc.send_viewport_cmd(ViewportCommand::InnerSize(size));
            Some(main)
        }
        Err(err) => {
            form.error = Some(err);
            None
        }
    }
}

fn write_setup(form: &SetupForm) -> Result<BarAppConfig, String> {
    if form.token.trim().is_empty() {
        return Err("Token is required.".to_string());
    }
    let draft = format!(
        r#"service_url = "{}"
token = "{}"
client_name = "{}"
"#,
        escape(&form.service_url),
        escape(&form.token),
        escape(&form.client_name),
    );
    let cfg = BarAppConfig::parse(&draft).map_err(|e| e.to_string())?;
    let path = config_path();
    paths::ensure_parent(&path).map_err(|e| e.to_string())?;
    fs::write(&path, cfg.to_toml_string()).map_err(|e| e.to_string())?;
    log_line("config saved");
    Ok(cfg)
}

fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\"', "\\\"")
}

fn autostart_for_run() -> Result<Option<Autostart>, String> {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(Some(Autostart::new(exe)?))
    }
    #[cfg(not(windows))]
    {
        Ok(None)
    }
}
