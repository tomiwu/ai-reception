pub mod alert_state;
pub mod autostart;
pub mod backoff;
pub mod client;
pub mod config;
pub mod events;
pub mod feedback;
pub mod logging;
pub mod runner;
pub mod sse;
pub mod time_fmt;
pub mod ui_dispatch;

pub use alert_state::{
    AppEffect, AppInput, AppState, StepConfig, TrayMute, TrayStatus, step as alert_step,
};
pub use backoff::BackoffState;
pub use client::{ClientError, EventData, ServiceClient, Snapshot, StreamEvent};
pub use config::BarAppConfig;
pub use feedback::FeedbackAction;
pub use runner::{RunnerControl, spawn_connection_runner};
pub use time_fmt::{unix_ms_to_iso, wait_duration_label};
pub use ui_dispatch::{AlertUi, apply_effects};
