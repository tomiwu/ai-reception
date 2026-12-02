use crate::events::{Alert, StateEventData};
use crate::feedback::FeedbackAction;

pub const HIDE_AFTER_MS: u64 = 10_000;
pub const FEEDBACK_MAX_ATTEMPTS: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayStatus {
    Connected,
    Disconnected,
    Alert,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AppState {
    Idle,
    Alerting {
        alert: Alert,
        since_ms: u64,
        muted_until_ms: Option<u64>,
        last_beep_ms: Option<u64>,
        last_snapshot_ms: Option<u64>,
    },
    Answered {
        alert: Alert,
        action: FeedbackAction,
        feedback_failures: u8,
        feedback_error: bool,
        hide_at_ms: Option<u64>,
    },
    Disconnected {
        since_ms: u64,
        resume: ResumeHint,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum ResumeHint {
    Idle,
    KeepAlert(Alert),
}

#[derive(Debug, Clone, PartialEq)]
pub enum AppInput {
    SseState(StateEventData),
    SseAlert(Alert),
    SseAlertEnd,
    ButtonPress(FeedbackAction),
    ConnectionLost,
    ConnectionBack,
    Tick,
    FeedbackPostFailed,
    FeedbackPostOk,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AppEffect {
    ShowWindow,
    HideWindow,
    HideWindowAfter {
        delay_ms: u64,
    },
    StartBeep,
    StopBeep,
    SetAlwaysOnTop(bool),
    FetchSnapshot,
    PostFeedback {
        alert_id: String,
        action: FeedbackAction,
    },
    SetTrayStatus(TrayStatus),
    ShowFeedbackError,
    ClearFeedbackError,
}

#[derive(Debug, Clone, Copy)]
pub struct StepConfig {
    pub now_ms: u64,
    pub beep_interval_ms: u64,
    pub snapshot_interval_ms: u64,
}

pub fn step(state: &AppState, input: &AppInput, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    match (state, input) {
        (AppState::Idle, AppInput::SseState(data)) => on_state_idle(data, cfg),
        (AppState::Idle, AppInput::SseAlert(alert)) => enter_alerting(alert.clone(), cfg, None),
        (AppState::Idle, AppInput::ConnectionLost) => disconnect_from_idle(cfg),
        (AppState::Idle, AppInput::ConnectionBack) => (AppState::Idle, vec![]),
        (AppState::Idle, AppInput::Tick) => (AppState::Idle, vec![]),

        (s @ AppState::Alerting { .. }, AppInput::SseState(data)) => {
            on_state_alerting(s, data, cfg)
        }
        (s @ AppState::Alerting { .. }, AppInput::SseAlert(alert)) => {
            on_reminder(s, alert.clone(), cfg)
        }
        (s @ AppState::Alerting { .. }, AppInput::SseAlertEnd) => {
            on_alert_end_from_alerting(s, cfg)
        }
        (s @ AppState::Alerting { .. }, AppInput::ButtonPress(action)) => {
            on_button_press(s, *action, cfg)
        }
        (s @ AppState::Alerting { .. }, AppInput::ConnectionLost) => disconnect_keep_alert(s, cfg),
        (s @ AppState::Alerting { .. }, AppInput::Tick) => on_tick_alerting(s, cfg),
        (AppState::Alerting { .. }, AppInput::ConnectionBack) => (state.clone(), vec![]),
        (AppState::Alerting { .. }, AppInput::FeedbackPostFailed)
        | (AppState::Alerting { .. }, AppInput::FeedbackPostOk) => (state.clone(), vec![]),

        (s @ AppState::Answered { .. }, AppInput::SseAlertEnd) => on_alert_end_answered(s, cfg),
        (s @ AppState::Answered { .. }, AppInput::FeedbackPostFailed) => on_feedback_failed(s, cfg),
        (s @ AppState::Answered { .. }, AppInput::FeedbackPostOk) => on_feedback_ok(s),
        (s @ AppState::Answered { .. }, AppInput::Tick) => on_tick_answered(s, cfg),
        (s @ AppState::Answered { .. }, AppInput::ConnectionLost) => {
            disconnect_from_answered(s, cfg)
        }
        (AppState::Answered { .. }, AppInput::ButtonPress(_))
        | (AppState::Answered { .. }, AppInput::SseAlert(_))
        | (AppState::Answered { .. }, AppInput::SseState(_))
        | (AppState::Answered { .. }, AppInput::ConnectionBack) => (state.clone(), vec![]),

        (AppState::Disconnected { .. }, AppInput::ConnectionBack) => (
            AppState::Idle,
            vec![AppEffect::SetTrayStatus(TrayStatus::Connected)],
        ),
        (s @ AppState::Disconnected { .. }, AppInput::SseState(data)) => {
            on_state_after_disconnect(s, data, cfg)
        }
        (AppState::Disconnected { .. }, AppInput::ConnectionLost) => (state.clone(), vec![]),
        (AppState::Disconnected { .. }, AppInput::Tick) => (state.clone(), vec![]),
        (AppState::Disconnected { .. }, AppInput::SseAlert(alert)) => {
            enter_alerting(alert.clone(), cfg, None)
        }
        (AppState::Disconnected { .. }, AppInput::SseAlertEnd) => (state.clone(), vec![]),
        (AppState::Disconnected { .. }, AppInput::ButtonPress(_)) => (state.clone(), vec![]),
        (AppState::Disconnected { .. }, AppInput::FeedbackPostFailed)
        | (AppState::Disconnected { .. }, AppInput::FeedbackPostOk) => (state.clone(), vec![]),

        _ => (state.clone(), vec![]),
    }
}

fn on_state_idle(data: &StateEventData, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    if let Some(alert) = data.alert.clone() {
        enter_alerting(alert, cfg, Some(cfg.now_ms))
    } else {
        (AppState::Idle, vec![])
    }
}

fn enter_alerting(
    alert: Alert,
    cfg: StepConfig,
    since_ms: Option<u64>,
) -> (AppState, Vec<AppEffect>) {
    let since = since_ms.unwrap_or(cfg.now_ms);
    let effects = vec![
        AppEffect::ShowWindow,
        AppEffect::SetAlwaysOnTop(true),
        AppEffect::StartBeep,
        AppEffect::FetchSnapshot,
        AppEffect::SetTrayStatus(TrayStatus::Alert),
    ];
    (
        AppState::Alerting {
            alert,
            since_ms: since,
            muted_until_ms: None,
            last_beep_ms: Some(cfg.now_ms),
            last_snapshot_ms: Some(cfg.now_ms),
        },
        effects,
    )
}

fn disconnect_from_idle(cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    (
        AppState::Disconnected {
            since_ms: cfg.now_ms,
            resume: ResumeHint::Idle,
        },
        vec![AppEffect::SetTrayStatus(TrayStatus::Disconnected)],
    )
}

fn on_state_alerting(
    state: &AppState,
    data: &StateEventData,
    cfg: StepConfig,
) -> (AppState, Vec<AppEffect>) {
    let AppState::Alerting {
        alert,
        since_ms,
        muted_until_ms,
        last_beep_ms,
        last_snapshot_ms,
    } = state
    else {
        return (state.clone(), vec![]);
    };
    if let Some(new_alert) = data.alert.clone() {
        if new_alert.alert_id != alert.alert_id {
            return enter_alerting(new_alert, cfg, Some(*since_ms));
        }
        (
            AppState::Alerting {
                alert: new_alert,
                since_ms: *since_ms,
                muted_until_ms: *muted_until_ms,
                last_beep_ms: *last_beep_ms,
                last_snapshot_ms: *last_snapshot_ms,
            },
            vec![],
        )
    } else {
        // Service says no alert; end locally.
        on_alert_end_from_alerting(state, cfg)
    }
}

fn on_reminder(state: &AppState, alert: Alert, _cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Alerting {
        since_ms,
        muted_until_ms,
        last_beep_ms,
        last_snapshot_ms,
        ..
    } = state
    else {
        return (state.clone(), vec![]);
    };
    (
        AppState::Alerting {
            alert,
            since_ms: *since_ms,
            muted_until_ms: *muted_until_ms,
            last_beep_ms: *last_beep_ms,
            last_snapshot_ms: *last_snapshot_ms,
        },
        vec![AppEffect::FetchSnapshot],
    )
}

fn on_alert_end_from_alerting(_state: &AppState, _cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    (
        AppState::Idle,
        vec![
            AppEffect::StopBeep,
            AppEffect::SetAlwaysOnTop(false),
            AppEffect::HideWindowAfter {
                delay_ms: HIDE_AFTER_MS,
            },
            AppEffect::SetTrayStatus(TrayStatus::Connected),
        ],
    )
}

fn on_button_press(
    state: &AppState,
    action: FeedbackAction,
    _cfg: StepConfig,
) -> (AppState, Vec<AppEffect>) {
    let AppState::Alerting { alert, .. } = state else {
        return (state.clone(), vec![]);
    };
    let alert_id = alert.alert_id.clone();
    let effects = vec![
        AppEffect::StopBeep,
        AppEffect::PostFeedback {
            alert_id: alert_id.clone(),
            action,
        },
        AppEffect::SetAlwaysOnTop(false),
    ];
    (
        AppState::Answered {
            alert: alert.clone(),
            action,
            feedback_failures: 0,
            feedback_error: false,
            hide_at_ms: None,
        },
        effects,
    )
}

fn on_tick_alerting(state: &AppState, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Alerting {
        alert,
        since_ms,
        muted_until_ms,
        last_beep_ms,
        last_snapshot_ms,
    } = state
    else {
        return (state.clone(), vec![]);
    };

    let mut effects = Vec::new();
    let muted = muted_until_ms.is_some_and(|until| cfg.now_ms < until);

    let next_beep = if muted {
        *last_beep_ms
    } else if last_beep_ms.is_some_and(|t| cfg.now_ms.saturating_sub(t) >= cfg.beep_interval_ms) {
        effects.push(AppEffect::StartBeep);
        Some(cfg.now_ms)
    } else {
        *last_beep_ms
    };

    let next_snapshot = if last_snapshot_ms
        .is_some_and(|t| cfg.now_ms.saturating_sub(t) >= cfg.snapshot_interval_ms)
    {
        effects.push(AppEffect::FetchSnapshot);
        Some(cfg.now_ms)
    } else {
        *last_snapshot_ms
    };

    (
        AppState::Alerting {
            alert: alert.clone(),
            since_ms: *since_ms,
            muted_until_ms: *muted_until_ms,
            last_beep_ms: next_beep,
            last_snapshot_ms: next_snapshot,
        },
        effects,
    )
}

fn disconnect_keep_alert(state: &AppState, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Alerting { alert, .. } = state else {
        return disconnect_from_idle(cfg);
    };
    (
        AppState::Disconnected {
            since_ms: cfg.now_ms,
            resume: ResumeHint::KeepAlert(alert.clone()),
        },
        vec![
            AppEffect::StopBeep,
            AppEffect::SetTrayStatus(TrayStatus::Disconnected),
        ],
    )
}

fn on_alert_end_answered(state: &AppState, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Answered {
        action,
        feedback_failures,
        feedback_error,
        ..
    } = state
    else {
        return (state.clone(), vec![]);
    };
    let _ = (action, feedback_failures, feedback_error, cfg);
    (
        AppState::Idle,
        vec![
            AppEffect::HideWindowAfter {
                delay_ms: HIDE_AFTER_MS,
            },
            AppEffect::SetTrayStatus(TrayStatus::Connected),
        ],
    )
}

fn on_feedback_failed(state: &AppState, _cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Answered {
        alert,
        action,
        feedback_failures,
        feedback_error,
        hide_at_ms,
    } = state
    else {
        return (state.clone(), vec![]);
    };
    let failures = feedback_failures.saturating_add(1);
    if failures < FEEDBACK_MAX_ATTEMPTS {
        return (
            AppState::Answered {
                alert: alert.clone(),
                action: *action,
                feedback_failures: failures,
                feedback_error: *feedback_error,
                hide_at_ms: *hide_at_ms,
            },
            vec![AppEffect::PostFeedback {
                alert_id: alert.alert_id.clone(),
                action: *action,
            }],
        );
    }
    (
        AppState::Answered {
            alert: alert.clone(),
            action: *action,
            feedback_failures: failures,
            feedback_error: true,
            hide_at_ms: *hide_at_ms,
        },
        vec![AppEffect::ShowFeedbackError],
    )
}

fn on_feedback_ok(state: &AppState) -> (AppState, Vec<AppEffect>) {
    let AppState::Answered {
        alert,
        action,
        feedback_failures,
        hide_at_ms,
        ..
    } = state
    else {
        return (state.clone(), vec![]);
    };
    (
        AppState::Answered {
            alert: alert.clone(),
            action: *action,
            feedback_failures: *feedback_failures,
            feedback_error: false,
            hide_at_ms: *hide_at_ms,
        },
        vec![AppEffect::ClearFeedbackError],
    )
}

fn on_tick_answered(state: &AppState, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Answered {
        hide_at_ms,
        feedback_error,
        ..
    } = state
    else {
        return (state.clone(), vec![]);
    };
    if let Some(at) = hide_at_ms
        && cfg.now_ms >= *at
    {
        return (
            AppState::Idle,
            vec![
                AppEffect::HideWindow,
                AppEffect::SetTrayStatus(TrayStatus::Connected),
            ],
        );
    }
    let _ = feedback_error;
    (state.clone(), vec![])
}

fn disconnect_from_answered(state: &AppState, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let AppState::Answered { alert, .. } = state else {
        return disconnect_from_idle(cfg);
    };
    (
        AppState::Disconnected {
            since_ms: cfg.now_ms,
            resume: ResumeHint::KeepAlert(alert.clone()),
        },
        vec![AppEffect::SetTrayStatus(TrayStatus::Disconnected)],
    )
}

fn on_state_after_disconnect(
    state: &AppState,
    data: &StateEventData,
    cfg: StepConfig,
) -> (AppState, Vec<AppEffect>) {
    let _ = state;
    if let Some(alert) = data.alert.clone() {
        enter_alerting(alert, cfg, Some(cfg.now_ms))
    } else {
        (
            AppState::Idle,
            vec![AppEffect::SetTrayStatus(TrayStatus::Connected)],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{ReceptionState, parse_alert_json, parse_state_json};

    const BEEP_MS: u64 = 2_000;
    const SNAP_MS: u64 = 1_500;

    fn cfg(now_ms: u64) -> StepConfig {
        StepConfig {
            now_ms,
            beep_interval_ms: BEEP_MS,
            snapshot_interval_ms: SNAP_MS,
        }
    }

    fn sample_alert() -> Alert {
        parse_alert_json(
            r#"{"alertId":"visit-1","startedAt":"2026-01-15T10:00:00Z","waitSeconds":10,"reminders":0,"acknowledgedBy":null}"#,
        )
        .expect("alert")
    }

    fn state_with_alert() -> StateEventData {
        parse_state_json(
            r#"{"state":"GUEST_WAITING","since":"2026-01-15T10:00:00Z","alert":{"alertId":"visit-1","startedAt":"2026-01-15T10:00:00Z","waitSeconds":10,"reminders":0,"acknowledgedBy":null}}"#,
        )
        .expect("state")
    }

    #[test]
    fn idle_to_alerting_on_state_with_alert() {
        let (state, effects) = step(
            &AppState::Idle,
            &AppInput::SseState(state_with_alert()),
            cfg(0),
        );
        assert!(matches!(state, AppState::Alerting { .. }));
        assert!(effects.contains(&AppEffect::ShowWindow));
        assert!(effects.contains(&AppEffect::StartBeep));
        assert!(
            effects
                .iter()
                .any(|e| matches!(e, AppEffect::SetTrayStatus(TrayStatus::Alert)))
        );
    }

    #[test]
    fn reconnect_state_restarts_alert() {
        let disconnected = AppState::Disconnected {
            since_ms: 0,
            resume: ResumeHint::Idle,
        };
        let (state, _) = step(
            &disconnected,
            &AppInput::SseState(state_with_alert()),
            cfg(1),
        );
        assert!(matches!(state, AppState::Alerting { .. }));
    }

    #[test]
    fn button_stops_beep_before_post() {
        let alerting = AppState::Alerting {
            alert: sample_alert(),
            since_ms: 0,
            muted_until_ms: None,
            last_beep_ms: Some(0),
            last_snapshot_ms: Some(0),
        };
        let (_, effects) = step(
            &alerting,
            &AppInput::ButtonPress(FeedbackAction::Coming),
            cfg(100),
        );
        let stop_idx = effects
            .iter()
            .position(|e| matches!(e, AppEffect::StopBeep))
            .expect("stop");
        let post_idx = effects
            .iter()
            .position(|e| matches!(e, AppEffect::PostFeedback { .. }))
            .expect("post");
        assert!(stop_idx < post_idx);
    }

    #[test]
    fn feedback_retries_three_times_then_error() {
        let answered = AppState::Answered {
            alert: sample_alert(),
            action: FeedbackAction::Coming,
            feedback_failures: 0,
            feedback_error: false,
            hide_at_ms: None,
        };
        let (s1, e1) = step(&answered, &AppInput::FeedbackPostFailed, cfg(0));
        assert_eq!(e1.len(), 1);
        assert!(matches!(e1[0], AppEffect::PostFeedback { .. }));
        let AppState::Answered {
            feedback_failures: 1,
            ..
        } = s1
        else {
            panic!("answered");
        };
        let (s2, _) = step(&s1, &AppInput::FeedbackPostFailed, cfg(0));
        let AppState::Answered {
            feedback_failures: 2,
            ..
        } = s2
        else {
            panic!("answered");
        };
        let (_, e3) = step(&s2, &AppInput::FeedbackPostFailed, cfg(0));
        assert!(e3.contains(&AppEffect::ShowFeedbackError));
    }

    #[test]
    fn connection_lost_sets_disconnected_tray() {
        let (state, effects) = step(&AppState::Idle, &AppInput::ConnectionLost, cfg(0));
        assert!(matches!(state, AppState::Disconnected { .. }));
        assert!(effects.contains(&AppEffect::SetTrayStatus(TrayStatus::Disconnected)));
    }

    #[test]
    fn tick_beep_and_snapshot_intervals() {
        let alerting = AppState::Alerting {
            alert: sample_alert(),
            since_ms: 0,
            muted_until_ms: None,
            last_beep_ms: Some(0),
            last_snapshot_ms: Some(0),
        };
        let (_, effects) = step(&alerting, &AppInput::Tick, cfg(BEEP_MS));
        assert!(effects.contains(&AppEffect::StartBeep));
        assert!(effects.contains(&AppEffect::FetchSnapshot));
    }

    #[test]
    fn alert_end_clears_alerting() {
        let alerting = AppState::Alerting {
            alert: sample_alert(),
            since_ms: 0,
            muted_until_ms: None,
            last_beep_ms: Some(0),
            last_snapshot_ms: Some(0),
        };
        let (state, effects) = step(&alerting, &AppInput::SseAlertEnd, cfg(0));
        assert!(matches!(state, AppState::Idle));
        assert!(effects.contains(&AppEffect::StopBeep));
        assert!(
            effects
                .iter()
                .any(|e| matches!(e, AppEffect::HideWindowAfter { delay_ms: 10_000 }))
        );
    }

    #[test]
    fn all_idle_inputs() {
        let idle = AppState::Idle;
        for input in [
            AppInput::SseAlert(sample_alert()),
            AppInput::SseAlertEnd,
            AppInput::ButtonPress(FeedbackAction::FalseAlert),
            AppInput::ConnectionBack,
            AppInput::Tick,
            AppInput::FeedbackPostFailed,
            AppInput::FeedbackPostOk,
        ] {
            let _ = step(&idle, &input, cfg(0));
        }
        let empty_state =
            parse_state_json(r#"{"state":"EMPTY","since":"2026-01-15T10:00:00Z","alert":null}"#)
                .expect("state");
        let (s, _) = step(&idle, &AppInput::SseState(empty_state), cfg(0));
        assert!(matches!(s, AppState::Idle));
    }

    #[test]
    fn reception_state_roundtrip_in_machine() {
        let data = state_with_alert();
        assert_eq!(data.state, ReceptionState::GuestWaiting);
    }

    #[test]
    fn every_input_variants_accepted() {
        let alert = sample_alert();
        let state_data = state_with_alert();
        let cases: Vec<(AppState, AppInput)> = vec![
            (AppState::Idle, AppInput::SseState(state_data.clone())),
            (AppState::Idle, AppInput::SseAlert(alert.clone())),
            (AppState::Idle, AppInput::SseAlertEnd),
            (
                AppState::Idle,
                AppInput::ButtonPress(FeedbackAction::NotImportant),
            ),
            (AppState::Idle, AppInput::ConnectionLost),
            (AppState::Idle, AppInput::ConnectionBack),
            (AppState::Idle, AppInput::Tick),
            (AppState::Idle, AppInput::FeedbackPostFailed),
            (AppState::Idle, AppInput::FeedbackPostOk),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::SseState(state_data.clone()),
            ),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::SseAlert(alert.clone()),
            ),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::SseAlertEnd,
            ),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::ButtonPress(FeedbackAction::FalseAlert),
            ),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::ConnectionLost,
            ),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::ConnectionBack,
            ),
            (
                AppState::Alerting {
                    alert: alert.clone(),
                    since_ms: 0,
                    muted_until_ms: None,
                    last_beep_ms: None,
                    last_snapshot_ms: None,
                },
                AppInput::Tick,
            ),
            (
                AppState::Answered {
                    alert: alert.clone(),
                    action: FeedbackAction::Coming,
                    feedback_failures: 0,
                    feedback_error: false,
                    hide_at_ms: None,
                },
                AppInput::SseAlertEnd,
            ),
            (
                AppState::Answered {
                    alert: alert.clone(),
                    action: FeedbackAction::Coming,
                    feedback_failures: 0,
                    feedback_error: false,
                    hide_at_ms: None,
                },
                AppInput::FeedbackPostFailed,
            ),
            (
                AppState::Answered {
                    alert: alert.clone(),
                    action: FeedbackAction::Coming,
                    feedback_failures: 0,
                    feedback_error: false,
                    hide_at_ms: None,
                },
                AppInput::FeedbackPostOk,
            ),
            (
                AppState::Answered {
                    alert: alert.clone(),
                    action: FeedbackAction::Coming,
                    feedback_failures: 0,
                    feedback_error: false,
                    hide_at_ms: None,
                },
                AppInput::Tick,
            ),
            (
                AppState::Answered {
                    alert: alert.clone(),
                    action: FeedbackAction::Coming,
                    feedback_failures: 0,
                    feedback_error: false,
                    hide_at_ms: None,
                },
                AppInput::ConnectionLost,
            ),
            (
                AppState::Disconnected {
                    since_ms: 0,
                    resume: ResumeHint::Idle,
                },
                AppInput::ConnectionBack,
            ),
            (
                AppState::Disconnected {
                    since_ms: 0,
                    resume: ResumeHint::Idle,
                },
                AppInput::SseState(state_data),
            ),
            (
                AppState::Disconnected {
                    since_ms: 0,
                    resume: ResumeHint::Idle,
                },
                AppInput::SseAlert(alert),
            ),
            (
                AppState::Disconnected {
                    since_ms: 0,
                    resume: ResumeHint::Idle,
                },
                AppInput::SseAlertEnd,
            ),
        ];
        for (state, input) in cases {
            let _ = step(&state, &input, cfg(100));
        }
    }
}
