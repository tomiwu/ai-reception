use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bar_app_core::events::Alert;
use bar_app_core::{
    AlertUi, AppInput, AppState, BarAppConfig, FeedbackAction, RunnerControl, ServiceClient,
    Snapshot, StepConfig, TrayMute, TrayStatus, alert_step, apply_effects, spawn_connection_runner,
    unix_ms_to_iso, wait_duration_label,
};
use eframe::egui::{self, Key, ViewportCommand};

use crate::beep::Beeper;
use crate::demo_image::demo_jpeg_bytes;

const TICK_EVERY: Duration = Duration::from_millis(200);
const BUTTON_HEIGHT: f32 = 48.0;

struct Runner {
    rx: Receiver<AppInput>,
    stop: Sender<RunnerControl>,
    join: JoinHandle<()>,
}

#[derive(Default)]
struct FrameView {
    texture: Option<egui::TextureHandle>,
    frame_at: Option<String>,
    no_new_frame: bool,
}

pub struct BarAlertApp {
    state: AppState,
    config: BarAppConfig,
    client: ServiceClient,
    beeper: Beeper,
    tray_mute: TrayMute,
    runner: Option<Runner>,
    feedback_tx: Sender<AppInput>,
    feedback_rx: Receiver<AppInput>,
    snapshot_tx: Sender<Option<Snapshot>>,
    snapshot_rx: Receiver<Option<Snapshot>>,
    snapshot_in_flight: bool,
    frame: FrameView,
    feedback_error: bool,
    last_tick: Instant,
    viewport: VecDeque<ViewportCommand>,
    hide_after: Option<Instant>,
    tray_status_tx: Sender<TrayStatus>,
}

impl BarAlertApp {
    /// `connect_service` false: no service, only the test alert (`--demo-alert`).
    pub(crate) fn new(
        ctx: &egui::Context,
        config: BarAppConfig,
        connect_service: bool,
        tray_status_tx: Sender<TrayStatus>,
    ) -> Self {
        let client = ServiceClient::new(
            config.service_url.clone(),
            config.token().to_string(),
            config.client_name.clone(),
        );
        let runner = connect_service.then(|| {
            let (rx, join, stop) = spawn_connection_runner(client.clone(), jitter_ms);
            Runner { rx, stop, join }
        });
        let (feedback_tx, feedback_rx) = mpsc::channel();
        let (snapshot_tx, snapshot_rx) = mpsc::channel();
        let mut app = Self {
            state: AppState::default(),
            config,
            client,
            beeper: Beeper::open(),
            tray_mute: TrayMute::default(),
            runner,
            feedback_tx,
            feedback_rx,
            snapshot_tx,
            snapshot_rx,
            snapshot_in_flight: false,
            frame: FrameView::default(),
            feedback_error: false,
            last_tick: Instant::now(),
            viewport: VecDeque::new(),
            hide_after: None,
            tray_status_tx,
        };
        if !connect_service {
            app.show_test_alert(ctx);
        }
        app
    }

    /// The staff opened the window. It must not hide again by the timer of the last alert.
    pub(crate) fn cancel_hide(&mut self) {
        self.hide_after = None;
    }

    /// The test alert gets no snapshot from the service and sends no feedback.
    pub(crate) fn show_test_alert(&mut self, ctx: &egui::Context) {
        self.dispatch_input(AppInput::SseAlert(Alert::demo(now_unix_ms())));
        self.show_snapshot(ctx, &demo_jpeg_bytes(), "demo".to_string());
    }

    /// Stops the beep now. No beep for `TRAY_MUTE_MS`, also for a new alert.
    pub(crate) fn mute_from_tray(&mut self) {
        self.tray_mute.start(now_unix_ms());
        self.beeper.stop();
    }

    fn test_alert_shown(&self) -> bool {
        self.alert().is_some_and(Alert::is_demo)
    }

    fn dispatch_input(&mut self, input: AppInput) {
        let cfg = StepConfig {
            now_ms: now_unix_ms(),
            beep_interval_ms: (self.config.beep_seconds * 1000.0) as u64,
            snapshot_interval_ms: (self.config.snapshot_seconds * 1000.0) as u64,
        };
        let (next, effects) = alert_step(&self.state, &input, cfg);
        self.state = next;
        apply_effects(self, &effects);
    }

    fn poll_io(&mut self, ctx: &egui::Context) {
        let mut inputs: Vec<AppInput> = self
            .runner
            .as_ref()
            .map(|runner| runner.rx.try_iter().collect())
            .unwrap_or_default();
        inputs.extend(self.feedback_rx.try_iter());
        if self.last_tick.elapsed() >= TICK_EVERY {
            self.last_tick = Instant::now();
            inputs.push(AppInput::Tick);
        }
        for input in inputs {
            self.dispatch_input(input);
        }
        let snapshots: Vec<Option<Snapshot>> = self.snapshot_rx.try_iter().collect();
        for snapshot in snapshots {
            self.snapshot_in_flight = false;
            match snapshot {
                Some(snap) => self.show_snapshot(ctx, &snap.jpeg, snap.frame_at),
                None => self.frame.no_new_frame = true,
            }
        }
        for cmd in self.viewport.drain(..) {
            ctx.send_viewport_cmd(cmd);
        }
        if self.hide_after.is_some_and(|until| Instant::now() >= until) {
            self.hide_after = None;
            ctx.send_viewport_cmd(ViewportCommand::Visible(false));
        }
    }

    /// A JPEG that does not decode keeps the last image.
    fn show_snapshot(&mut self, ctx: &egui::Context, jpeg: &[u8], frame_at: String) {
        let Ok(img) = image::load_from_memory(jpeg) else {
            self.frame.no_new_frame = true;
            return;
        };
        let rgba = img.to_rgba8();
        let size = [rgba.width() as usize, rgba.height() as usize];
        let color = egui::ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
        self.frame = FrameView {
            texture: Some(ctx.load_texture("snapshot", color, egui::TextureOptions::LINEAR)),
            frame_at: Some(frame_at),
            no_new_frame: false,
        };
    }

    fn alert(&self) -> Option<&Alert> {
        match &self.state {
            AppState::Alerting { alert, .. } | AppState::Answered { alert, .. } => Some(alert),
            _ => None,
        }
    }

    /// The buttons are in a bottom panel, so a large camera image cannot push them out of the window.
    fn draw_buttons(&mut self, ui: &mut egui::Ui) {
        let buttons = [
            (
                FeedbackAction::Coming,
                egui::Button::new("I am coming").fill(egui::Color32::from_rgb(50, 160, 70)),
            ),
            (
                FeedbackAction::NotImportant,
                egui::Button::new("Not important"),
            ),
            (FeedbackAction::FalseAlert, egui::Button::new("False alert")),
        ];
        let width = ui.available_width();
        for (action, button) in buttons {
            if ui.add_sized([width, BUTTON_HEIGHT], button).clicked() {
                self.dispatch_input(AppInput::ButtonPress(action));
            }
        }
        if ui.input(|i| i.key_pressed(Key::Enter)) {
            self.dispatch_input(AppInput::ButtonPress(FeedbackAction::Coming));
        }
        if ui.input(|i| i.key_pressed(Key::Escape)) {
            self.dispatch_input(AppInput::MuteBeep);
        }
    }

    fn draw_alert(&self, ui: &mut egui::Ui, alert: &Alert) {
        if self.feedback_error {
            ui.colored_label(egui::Color32::RED, "Feedback could not reach the service.");
        }
        let wait = wait_duration_label(&alert.started_at, now_unix_ms());
        ui.heading(format!("Guest waits at the reception: {wait}"));
        ui.label(format!("Reminders: {}", alert.reminders));
        if let Some(name) = &alert.acknowledged_by {
            ui.label(format!("Coming: {name}"));
        }
        if let Some(at) = &self.frame.frame_at {
            ui.small(format!("Frame time: {at}"));
        }
        if self.frame.no_new_frame {
            ui.colored_label(egui::Color32::YELLOW, "No new frame");
        }
        if let Some(tex) = &self.frame.texture {
            ui.add(egui::Image::from_texture(tex).shrink_to_fit());
        }
    }

    pub(crate) fn logic(&mut self, ctx: &egui::Context) {
        self.poll_io(ctx);
        ctx.request_repaint_after(TICK_EVERY);
    }

    pub(crate) fn ui(&mut self, ui: &mut egui::Ui) {
        let Some(alert) = self.alert().cloned() else {
            egui::CentralPanel::default().show(ui, |ui| ui.label("Waiting for an alert…"));
            return;
        };
        egui::Panel::bottom("buttons").show(ui, |ui| self.draw_buttons(ui));
        egui::CentralPanel::default().show(ui, |ui| self.draw_alert(ui, &alert));
    }

    pub(crate) fn on_exit(&mut self) {
        if let Some(runner) = self.runner.take() {
            let _ = runner.stop.send(RunnerControl::Stop);
            let _ = runner.join.join();
        }
    }
}

impl AlertUi for BarAlertApp {
    /// A new alert must not show the error or the image of the last alert.
    fn show_window(&mut self) {
        self.frame = FrameView::default();
        self.feedback_error = false;
        self.hide_after = None;
        self.viewport.extend([
            ViewportCommand::Visible(true),
            ViewportCommand::Minimized(false),
            ViewportCommand::Focus,
            ViewportCommand::WindowLevel(egui::WindowLevel::AlwaysOnTop),
            ViewportCommand::RequestUserAttention(egui::UserAttentionType::Critical),
        ]);
    }

    fn hide_window_after(&mut self, delay_ms: u64) {
        self.hide_after = Some(Instant::now() + Duration::from_millis(delay_ms));
    }

    fn start_beep(&mut self) {
        if !self.tray_mute.is_muted(now_unix_ms()) {
            self.beeper.play(self.config.volume as f32);
        }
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
        if self.snapshot_in_flight || self.test_alert_shown() {
            return;
        }
        self.snapshot_in_flight = true;
        let client = self.client.clone();
        let tx = self.snapshot_tx.clone();
        thread::spawn(move || {
            let _ = tx.send(client.snapshot().ok());
        });
    }

    fn post_feedback(&mut self, alert_id: &str, action: FeedbackAction, at_ms: u64) {
        if self.test_alert_shown() {
            return;
        }
        let client = self.client.clone();
        let alert_id = alert_id.to_string();
        let at = unix_ms_to_iso(at_ms);
        let tx = self.feedback_tx.clone();
        thread::spawn(move || {
            let input = match client.feedback(&alert_id, action, &at) {
                Ok(()) => AppInput::FeedbackPostOk,
                Err(_) => AppInput::FeedbackPostFailed,
            };
            let _ = tx.send(input);
        });
    }

    fn set_tray_status(&mut self, status: TrayStatus) {
        let _ = self.tray_status_tx.send(status);
    }

    fn show_feedback_error(&mut self) {
        self.feedback_error = true;
    }

    fn clear_feedback_error(&mut self) {
        self.feedback_error = false;
    }
}

pub(crate) fn now_unix_ms() -> u64 {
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
