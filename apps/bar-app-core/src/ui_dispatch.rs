//! Map `AppEffect` values to a UI port. Tested with a fake recorder.

use crate::alert_state::{AppEffect, TrayStatus};
use crate::feedback::FeedbackAction;

/// Platform UI: window, sound, HTTP side effects.
pub trait AlertUi {
    fn show_window(&mut self);
    fn hide_window_after(&mut self, delay_ms: u64);
    fn start_beep(&mut self);
    fn stop_beep(&mut self);
    fn set_always_on_top(&mut self, on: bool);
    fn fetch_snapshot(&mut self);
    fn post_feedback(&mut self, alert_id: &str, action: FeedbackAction, at_ms: u64);
    fn set_tray_status(&mut self, status: TrayStatus);
    fn show_feedback_error(&mut self);
    fn clear_feedback_error(&mut self);
}

pub fn apply_effects(ui: &mut impl AlertUi, effects: &[AppEffect]) {
    for effect in effects {
        match effect {
            AppEffect::ShowWindow => ui.show_window(),
            AppEffect::HideWindowAfter { delay_ms } => ui.hide_window_after(*delay_ms),
            AppEffect::StartBeep => ui.start_beep(),
            AppEffect::StopBeep => ui.stop_beep(),
            AppEffect::SetAlwaysOnTop(on) => ui.set_always_on_top(*on),
            AppEffect::FetchSnapshot => ui.fetch_snapshot(),
            AppEffect::PostFeedback {
                alert_id,
                action,
                at_ms,
            } => ui.post_feedback(alert_id, *action, *at_ms),
            AppEffect::SetTrayStatus(status) => ui.set_tray_status(*status),
            AppEffect::ShowFeedbackError => ui.show_feedback_error(),
            AppEffect::ClearFeedbackError => ui.clear_feedback_error(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alert_state::AppEffect::*;

    #[derive(Debug, Clone, PartialEq)]
    enum UiCall {
        ShowWindow,
        Hide(u64),
        StartBeep,
        StopBeep,
        AlwaysOnTop(bool),
        FetchSnapshot,
        Post {
            alert_id: String,
            action: FeedbackAction,
            at_ms: u64,
        },
        Tray(TrayStatus),
        FeedbackError,
        ClearFeedbackError,
    }

    struct FakeUi {
        calls: Vec<UiCall>,
    }

    impl AlertUi for FakeUi {
        fn show_window(&mut self) {
            self.calls.push(UiCall::ShowWindow);
        }
        fn hide_window_after(&mut self, delay_ms: u64) {
            self.calls.push(UiCall::Hide(delay_ms));
        }
        fn start_beep(&mut self) {
            self.calls.push(UiCall::StartBeep);
        }
        fn stop_beep(&mut self) {
            self.calls.push(UiCall::StopBeep);
        }
        fn set_always_on_top(&mut self, on: bool) {
            self.calls.push(UiCall::AlwaysOnTop(on));
        }
        fn fetch_snapshot(&mut self) {
            self.calls.push(UiCall::FetchSnapshot);
        }
        fn post_feedback(&mut self, alert_id: &str, action: FeedbackAction, at_ms: u64) {
            self.calls.push(UiCall::Post {
                alert_id: alert_id.to_string(),
                action,
                at_ms,
            });
        }
        fn set_tray_status(&mut self, status: TrayStatus) {
            self.calls.push(UiCall::Tray(status));
        }
        fn show_feedback_error(&mut self) {
            self.calls.push(UiCall::FeedbackError);
        }
        fn clear_feedback_error(&mut self) {
            self.calls.push(UiCall::ClearFeedbackError);
        }
    }

    use crate::feedback::FeedbackAction::Coming;

    #[test]
    fn dispatch_calls_the_fake_ui_in_order() {
        let effects = vec![
            ShowWindow,
            SetAlwaysOnTop(true),
            StartBeep,
            FetchSnapshot,
            StopBeep,
            PostFeedback {
                alert_id: "visit-1".to_string(),
                action: Coming,
                at_ms: 99,
            },
            HideWindowAfter { delay_ms: 10_000 },
            SetAlwaysOnTop(false),
        ];
        let mut ui = FakeUi { calls: vec![] };
        apply_effects(&mut ui, &effects);
        assert_eq!(
            ui.calls,
            vec![
                UiCall::ShowWindow,
                UiCall::AlwaysOnTop(true),
                UiCall::StartBeep,
                UiCall::FetchSnapshot,
                UiCall::StopBeep,
                UiCall::Post {
                    alert_id: "visit-1".to_string(),
                    action: Coming,
                    at_ms: 99,
                },
                UiCall::Hide(10_000),
                UiCall::AlwaysOnTop(false),
            ]
        );
    }
}
