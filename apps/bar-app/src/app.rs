use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bar_app_core::events::Alert;
use bar_app_core::{
    AlertUi, AppInput, AppState, BarAppConfig, FeedbackAction, RunnerControl, ServiceClient,
    Snapshot, StepConfig, TrayStatus, alert_step, apply_effects, spawn_connection_runner,
    unix_ms_to_iso, wait_duration_label,
};
use eframe::Frame;
use eframe::egui::{self, Key, ViewportCommand};

use crate::beep::Beeper;
use crate::demo_image::demo_jpeg_bytes;

const TICK_EVERY: Duration = Duration::from_millis(200);

struct FrameView {
    texture: Option<egui::TextureHandle>,
    frame_at: Option<String>,
    stale_label: bool,
}

pub struct BarAlertApp {
    state: AppState,
    config: BarAppConfig,
    client: ServiceClient,
    demo: bool,
    beeper: Beeper,
    runner_rx: Option<Receiver<AppInput>>,
    runner_stop: Option<Sender<RunnerControl>>,
    runner_join: Option<JoinHandle<()>>,
    feedback_tx: Sender<AppInput>,
    feedback_rx: Receiver<AppInput>,
    snapshot_tx: Sender<SnapshotMsg>,
    snapshot_rx: Receiver<SnapshotMsg>,
    frame: FrameView,
    pending_jpeg: Option<Vec<u8>>,
    pending_frame_at: Option<String>,
    last_tick: Instant,
    feedback_error: bool,
    viewport: VecDeque<ViewportCommand>,
    hide_after: Option<Instant>,
    snapshot_in_flight: bool,
    clear_feedback_error_pending: bool,
}

enum SnapshotMsg {
    Ok(Snapshot),
    Fail,
}

pub fn run_demo(cfg: BarAppConfig) -> eframe::Result<()> {
    run_inner(cfg, true)
}

pub fn run_with_config(cfg: BarAppConfig) -> eframe::Result<()> {
    run_inner(cfg, false)
}

fn run_inner(cfg: BarAppConfig, demo: bool) -> eframe::Result<()> {
    let w = cfg.window_width as f32;
    let h = cfg.window_height as f32;
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([w, h])
            .with_visible(demo),
        ..Default::default()
    };
    let client = ServiceClient::new(
        cfg.service_url.clone(),
        cfg.token().to_string(),
        cfg.client_name.clone(),
    );
    eframe::run_native(
        "ai-reception bar app",
        options,
        Box::new(move |cc| Ok(Box::new(BarAlertApp::new(cc, cfg, client, demo)))),
    )
}

impl BarAlertApp {
    fn new(
        cc: &eframe::CreationContext<'_>,
        config: BarAppConfig,
        client: ServiceClient,
        demo: bool,
    ) -> Self {
        let (feedback_tx, feedback_rx) = mpsc::channel();
        let (snapshot_tx, snapshot_rx) = mpsc::channel();
        let mut app = Self {
            state: AppState::default(),
            config: config.clone(),
            client: client.clone(),
            demo,
            beeper: Beeper::open(),
            runner_rx: None,
            runner_stop: None,
            runner_join: None,
            feedback_tx,
            feedback_rx,
            snapshot_tx,
            snapshot_rx,
            frame: FrameView {
                texture: None,
                frame_at: None,
                stale_label: false,
            },
            pending_jpeg: None,
            pending_frame_at: None,
            last_tick: Instant::now(),
            feedback_error: false,
            viewport: VecDeque::new(),
            hide_after: None,
            snapshot_in_flight: false,
            clear_feedback_error_pending: false,
        };
        if demo {
            app.start_demo_alert(cc);
        } else {
            let (rx, join, stop) = spawn_connection_runner(client, jitter_ms);
            app.runner_rx = Some(rx);
            app.runner_join = Some(join);
            app.runner_stop = Some(stop);
        }
        app
    }

    fn start_demo_alert(&mut self, cc: &eframe::CreationContext<'_>) {
        let alert = Alert {
            alert_id: "demo-alert".to_string(),
            started_at: unix_ms_to_iso(now_unix_ms().saturating_sub(42_000)),
            wait_seconds: 42,
            reminders: 0,
            acknowledged_by: None,
        };
        self.dispatch_input(AppInput::SseAlert(alert));
        let jpeg = demo_jpeg_bytes();
        self.apply_snapshot_bytes(&cc.egui_ctx, &jpeg, "demo".to_string());
    }

    fn step_config(&self) -> StepConfig {
        StepConfig {
            now_ms: now_unix_ms(),
            beep_interval_ms: (self.config.beep_seconds * 1000.0) as u64,
            snapshot_interval_ms: (self.config.snapshot_seconds * 1000.0) as u64,
        }
    }

    fn dispatch_input(&mut self, input: AppInput) {
        let (next, effects) = alert_step(&self.state, &input, self.step_config());
        self.state = next;
        apply_effects(self, &effects);
    }

    fn poll_io(&mut self, ctx: &egui::Context) {
        let runner_inputs = self
            .runner_rx
            .as_ref()
            .map(drain_collect)
            .unwrap_or_default();
        for input in runner_inputs {
            self.dispatch_input(input);
        }
        for input in drain_collect(&self.feedback_rx) {
            self.dispatch_input(input);
        }
        for msg in drain_collect(&self.snapshot_rx) {
            self.snapshot_in_flight = false;
            match msg {
                SnapshotMsg::Ok(snap) => {
                    self.frame.stale_label = false;
                    self.pending_jpeg = Some(snap.jpeg);
                    self.pending_frame_at = Some(snap.frame_at);
                }
                SnapshotMsg::Fail => self.frame.stale_label = true,
            }
        }
        if self.last_tick.elapsed() >= TICK_EVERY {
            self.last_tick = Instant::now();
            self.dispatch_input(AppInput::Tick);
        }
        if let Some(jpeg) = self.pending_jpeg.take() {
            let at = self.pending_frame_at.take().unwrap_or_default();
            self.apply_snapshot_bytes(ctx, &jpeg, at);
        }
        for cmd in self.viewport.drain(..) {
            ctx.send_viewport_cmd(cmd);
        }
        if let Some(until) = self.hide_after
            && Instant::now() >= until
        {
            self.hide_after = None;
            ctx.send_viewport_cmd(ViewportCommand::Visible(false));
        }
        if self.clear_feedback_error_pending {
            self.feedback_error = false;
            self.clear_feedback_error_pending = false;
        }
    }

    fn apply_snapshot_bytes(&mut self, ctx: &egui::Context, jpeg: &[u8], frame_at: String) {
        let Ok(img) = image::load_from_memory(jpeg) else {
            self.frame.stale_label = true;
            return;
        };
        let rgba = img.to_rgba8();
        let size = [rgba.width() as usize, rgba.height() as usize];
        let color = egui::ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
        let tex = ctx.load_texture(
            format!("snapshot-{frame_at}"),
            color,
            egui::TextureOptions::LINEAR,
        );
        self.frame.texture = Some(tex);
        if !frame_at.is_empty() {
            self.frame.frame_at = Some(frame_at);
        }
    }

    fn draw_alert_ui(&mut self, ui: &mut egui::Ui, ctx: &egui::Context) {
        let showing = matches!(
            self.state,
            AppState::Alerting { .. } | AppState::Answered { .. }
        );
        if !showing {
            ui.label("Waiting for an alert…");
            return;
        }
        if self.feedback_error {
            ui.colored_label(egui::Color32::RED, "Feedback could not reach the service.");
        }
        let alert = match &self.state {
            AppState::Alerting { alert, .. } | AppState::Answered { alert, .. } => alert,
            _ => return,
        };
        let wait = wait_duration_label(&alert.started_at, now_unix_ms());
        ui.heading(format!("Guest waits at the reception: {wait}"));
        ui.label(format!("Reminders: {}", alert.reminders));
        if let Some(name) = alert.acknowledged_by.as_deref() {
            ui.label(format!("Coming: {name}"));
        }
        if let Some(tex) = &self.frame.texture {
            ui.image((tex.id(), tex.size_vec2()));
        }
        if let Some(at) = &self.frame.frame_at {
            ui.small(format!("Frame time: {at}"));
        }
        if self.frame.stale_label {
            ui.colored_label(egui::Color32::YELLOW, "No new frame");
        }
        ui.add_space(12.0);
        let w = ui.available_width();
        let btn_h = 48.0;
        if ui
            .add_sized(
                [w, btn_h],
                egui::Button::new("I am coming").fill(egui::Color32::from_rgb(50, 160, 70)),
            )
            .clicked()
        {
            self.dispatch_input(AppInput::ButtonPress(FeedbackAction::Coming));
        }
        if ui
            .add_sized([w, btn_h], egui::Button::new("Not important"))
            .clicked()
        {
            self.dispatch_input(AppInput::ButtonPress(FeedbackAction::NotImportant));
        }
        if ui
            .add_sized([w, btn_h], egui::Button::new("False alert"))
            .clicked()
        {
            self.dispatch_input(AppInput::ButtonPress(FeedbackAction::FalseAlert));
        }
        if ctx.input(|i| i.key_pressed(Key::Enter)) {
            self.dispatch_input(AppInput::ButtonPress(FeedbackAction::Coming));
        }
        if ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.dispatch_input(AppInput::MuteBeep);
        }
    }
}

impl eframe::App for BarAlertApp {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut Frame) {
        self.poll_io(ctx);
        ctx.request_repaint_after(TICK_EVERY);
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut Frame) {
        let ctx = ui.ctx().clone();
        egui::CentralPanel::default().show(ui, |ui| {
            self.draw_alert_ui(ui, &ctx);
        });
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        if let Some(stop) = self.runner_stop.take() {
            let _ = stop.send(RunnerControl::Stop);
        }
        if let Some(join) = self.runner_join.take() {
            let _ = join.join();
        }
    }
}

impl AlertUi for BarAlertApp {
    fn show_window(&mut self) {
        self.viewport.push_back(ViewportCommand::Visible(true));
        self.viewport.push_back(ViewportCommand::Minimized(false));
        self.viewport.push_back(ViewportCommand::Focus);
        self.viewport
            .push_back(ViewportCommand::WindowLevel(egui::WindowLevel::AlwaysOnTop));
        self.viewport
            .push_back(ViewportCommand::RequestUserAttention(
                egui::UserAttentionType::Critical,
            ));
        self.hide_after = None;
    }

    fn hide_window_after(&mut self, delay_ms: u64) {
        self.hide_after = Some(Instant::now() + Duration::from_millis(delay_ms));
    }

    fn start_beep(&mut self) {
        self.beeper.play(self.config.volume as f32);
    }

    fn stop_beep(&mut self) {
        self.beeper.stop();
    }

    fn set_always_on_top(&mut self, on: bool) {
        let level = if on {
            egui::WindowLevel::AlwaysOnTop
        } else {
            egui::WindowLevel::Normal
        };
        self.viewport.push_back(ViewportCommand::WindowLevel(level));
    }

    fn fetch_snapshot(&mut self) {
        if self.demo || self.snapshot_in_flight {
            return;
        }
        self.snapshot_in_flight = true;
        let client = self.client.clone();
        let tx = self.snapshot_tx.clone();
        std::thread::spawn(move || {
            let msg = match client.snapshot() {
                Ok(s) => SnapshotMsg::Ok(s),
                Err(_) => SnapshotMsg::Fail,
            };
            let _ = tx.send(msg);
        });
    }

    fn post_feedback(&mut self, alert_id: &str, action: FeedbackAction, at_ms: u64) {
        if self.demo {
            return;
        }
        let client = self.client.clone();
        let alert_id = alert_id.to_string();
        let at = unix_ms_to_iso(at_ms);
        let tx = self.feedback_tx.clone();
        std::thread::spawn(move || {
            let input = match client.feedback(&alert_id, action, &at) {
                Ok(()) => AppInput::FeedbackPostOk,
                Err(_) => AppInput::FeedbackPostFailed,
            };
            let _ = tx.send(input);
        });
    }

    fn set_tray_status(&mut self, _status: TrayStatus) {}

    fn show_feedback_error(&mut self) {
        self.feedback_error = true;
    }

    fn clear_feedback_error(&mut self) {
        self.clear_feedback_error_pending = true;
    }
}

fn drain_collect<T>(rx: &Receiver<T>) -> Vec<T> {
    let mut out = Vec::new();
    while let Ok(v) = rx.try_recv() {
        out.push(v);
    }
    out
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn jitter_ms() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    u64::from(nanos % 500)
}
