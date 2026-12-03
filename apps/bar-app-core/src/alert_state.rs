//! Pure alert state machine of the bar app: `(state, input, now) -> (state, effects)`.

use crate::events::{Alert, AlertEndEventData, StateEventData};
use crate::feedback::FeedbackAction;

pub const HIDE_AFTER_MS: u64 = 10_000;
/// Esc mute duration in the alert window (no button label).
pub const BEEP_MUTE_MS: u64 = 60_000;
/// Tray menu “Mute for 15 min”.
pub const TRAY_MUTE_MS: u64 = 15 * 60 * 1000;
/// The app sends a failed feedback POST again this number of times. Then the window shows an error.
pub const FEEDBACK_RETRIES: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayStatus {
    Connected,
    Disconnected,
    Alert,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AppState {
    /// `ended` is the id of the last alert that ended. The service keeps an ended alert in
    /// the `state` events until the visit ends, so the app must not start it again.
    Idle { ended: Option<String> },
    Alerting {
        alert: Alert,
        since_ms: u64,
        muted_until_ms: Option<u64>,
        last_beep_ms: u64,
        last_snapshot_ms: u64,
    },
    /// The staff pressed a button. The state stays while the connection is lost, so the
    /// feedback retries continue.
    Answered {
        alert: Alert,
        action: FeedbackAction,
        pressed_at_ms: u64,
        failures: u8,
    },
    Disconnected {
        since_ms: u64,
        ended: Option<String>,
    },
}

impl Default for AppState {
    fn default() -> Self {
        AppState::Idle { ended: None }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum AppInput {
    SseState(StateEventData),
    SseAlert(Alert),
    SseAlertEnd(AlertEndEventData),
    ButtonPress(FeedbackAction),
    /// Staff pressed Esc: stop the beep and mute further beeps for `BEEP_MUTE_MS`.
    MuteBeep,
    /// Tray menu: mute beeps for `TRAY_MUTE_MS`.
    TrayMuteBeep,
    ConnectionLost,
    ConnectionBack,
    Tick,
    FeedbackPostFailed,
    FeedbackPostOk,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AppEffect {
    ShowWindow,
    /// A later `ShowWindow` cancels the hide.
    HideWindowAfter {
        delay_ms: u64,
    },
    StartBeep,
    StopBeep,
    SetAlwaysOnTop(bool),
    FetchSnapshot,
    /// `at_ms` is the time of the press. A retry sends the same time, so the service
    /// stores the press one time.
    PostFeedback {
        alert_id: String,
        action: FeedbackAction,
        at_ms: u64,
    },
    SetTrayStatus(TrayStatus),
    ShowFeedbackError,
    ClearFeedbackError,
}

#[derive(Debug, Clone, Copy)]
pub struct StepConfig {
    /// Unix time in milliseconds.
    pub now_ms: u64,
    pub beep_interval_ms: u64,
    pub snapshot_interval_ms: u64,
}

pub fn step(state: &AppState, input: &AppInput, cfg: StepConfig) -> (AppState, Vec<AppEffect>) {
    let now = cfg.now_ms;
    let unchanged = || (state.clone(), vec![]);
    match state {
        AppState::Idle { ended } => match input {
            AppInput::SseState(StateEventData {
                alert: Some(alert), ..
            })
            | AppInput::SseAlert(alert)
                if is_live(alert, ended.as_deref()) =>
            {
                start_alert(alert, now)
            }
            AppInput::ConnectionBack => (state.clone(), vec![tray(TrayStatus::Connected)]),
            AppInput::ConnectionLost => (
                AppState::Disconnected {
                    since_ms: now,
                    ended: ended.clone(),
                },
                vec![tray(TrayStatus::Disconnected)],
            ),
            _ => unchanged(),
        },

        AppState::Disconnected { ended, .. } => match input {
            AppInput::SseState(StateEventData {
                alert: Some(alert), ..
            })
            | AppInput::SseAlert(alert)
                if is_live(alert, ended.as_deref()) =>
            {
                start_alert(alert, now)
            }
            AppInput::SseState(_) | AppInput::ConnectionBack => (
                AppState::Idle {
                    ended: ended.clone(),
                },
                vec![tray(TrayStatus::Connected)],
            ),
            _ => unchanged(),
        },

        AppState::Alerting {
            alert,
            since_ms,
            muted_until_ms,
            last_beep_ms,
            last_snapshot_ms,
        } => {
            let with_alert = |alert: &Alert| AppState::Alerting {
                alert: alert.clone(),
                since_ms: *since_ms,
                muted_until_ms: *muted_until_ms,
                last_beep_ms: *last_beep_ms,
                last_snapshot_ms: *last_snapshot_ms,
            };
            match input {
                AppInput::SseState(StateEventData {
                    alert: Some(new), ..
                }) if same_live_alert(new, alert) => (with_alert(new), vec![]),
                AppInput::SseAlert(new) if same_live_alert(new, alert) => {
                    (with_alert(new), vec![AppEffect::FetchSnapshot])
                }
                AppInput::SseState(StateEventData {
                    alert: Some(new), ..
                })
                | AppInput::SseAlert(new)
                    if is_live(new, Some(&alert.alert_id)) =>
                {
                    start_alert(new, now)
                }
                AppInput::SseState(_) => end_alert(alert),
                AppInput::SseAlertEnd(end) if end.alert_id == alert.alert_id => end_alert(alert),
                AppInput::ButtonPress(action) => (
                    AppState::Answered {
                        alert: alert.clone(),
                        action: *action,
                        pressed_at_ms: now,
                        failures: 0,
                    },
                    vec![
                        AppEffect::StopBeep,
                        post_feedback(alert, *action, now),
                        AppEffect::SetAlwaysOnTop(false),
                    ],
                ),
                AppInput::MuteBeep => mute_beep(
                    alert,
                    *since_ms,
                    *last_beep_ms,
                    *last_snapshot_ms,
                    now,
                    BEEP_MUTE_MS,
                ),
                AppInput::TrayMuteBeep => mute_beep(
                    alert,
                    *since_ms,
                    *last_beep_ms,
                    *last_snapshot_ms,
                    now,
                    TRAY_MUTE_MS,
                ),
                AppInput::ConnectionLost => (
                    AppState::Disconnected {
                        since_ms: now,
                        ended: None,
                    },
                    close_window(TrayStatus::Disconnected),
                ),
                AppInput::Tick => {
                    let muted = muted_until_ms.is_some_and(|until| now < until);
                    let beep = !muted && now.saturating_sub(*last_beep_ms) >= cfg.beep_interval_ms;
                    let snapshot =
                        now.saturating_sub(*last_snapshot_ms) >= cfg.snapshot_interval_ms;
                    let mut effects = Vec::new();
                    if beep {
                        effects.push(AppEffect::StartBeep);
                    }
                    if snapshot {
                        effects.push(AppEffect::FetchSnapshot);
                    }
                    (
                        AppState::Alerting {
                            alert: alert.clone(),
                            since_ms: *since_ms,
                            muted_until_ms: *muted_until_ms,
                            last_beep_ms: if beep { now } else { *last_beep_ms },
                            last_snapshot_ms: if snapshot { now } else { *last_snapshot_ms },
                        },
                        effects,
                    )
                }
                _ => unchanged(),
            }
        }

        AppState::Answered {
            alert,
            action,
            pressed_at_ms,
            failures,
        } => match input {
            AppInput::SseAlertEnd(end) if end.alert_id == alert.alert_id => end_alert(alert),
            AppInput::SseState(StateEventData {
                alert: Some(new), ..
            }) if new.alert_id == alert.alert_id => {
                if new.acknowledged_by.is_none() {
                    unchanged()
                } else {
                    end_alert(alert)
                }
            }
            AppInput::SseState(StateEventData {
                alert: Some(new), ..
            })
            | AppInput::SseAlert(new)
                if is_live(new, Some(&alert.alert_id)) =>
            {
                start_alert(new, now)
            }
            AppInput::SseState(_) => end_alert(alert),
            AppInput::FeedbackPostFailed if *failures < FEEDBACK_RETRIES => (
                AppState::Answered {
                    alert: alert.clone(),
                    action: *action,
                    pressed_at_ms: *pressed_at_ms,
                    failures: failures + 1,
                },
                vec![post_feedback(alert, *action, *pressed_at_ms)],
            ),
            AppInput::FeedbackPostFailed => (state.clone(), vec![AppEffect::ShowFeedbackError]),
            AppInput::FeedbackPostOk => (state.clone(), vec![AppEffect::ClearFeedbackError]),
            AppInput::ConnectionLost => (state.clone(), vec![tray(TrayStatus::Disconnected)]),
            AppInput::ConnectionBack => (state.clone(), vec![tray(TrayStatus::Alert)]),
            _ => unchanged(),
        },
    }
}

/// The service keeps an ended alert in later state events.
/// An acknowledged alert is already handled.
/// `ended` blocks the same id when `acknowledgedBy` is still null.
fn is_live(alert: &Alert, ended: Option<&str>) -> bool {
    alert.acknowledged_by.is_none() && ended != Some(alert.alert_id.as_str())
}

fn same_live_alert(new: &Alert, current: &Alert) -> bool {
    new.alert_id == current.alert_id && new.acknowledged_by.is_none()
}

fn start_alert(alert: &Alert, now: u64) -> (AppState, Vec<AppEffect>) {
    (
        AppState::Alerting {
            alert: alert.clone(),
            since_ms: now,
            muted_until_ms: None,
            last_beep_ms: now,
            last_snapshot_ms: now,
        },
        vec![
            AppEffect::ShowWindow,
            AppEffect::SetAlwaysOnTop(true),
            AppEffect::StartBeep,
            AppEffect::FetchSnapshot,
            tray(TrayStatus::Alert),
        ],
    )
}

fn end_alert(alert: &Alert) -> (AppState, Vec<AppEffect>) {
    (
        AppState::Idle {
            ended: Some(alert.alert_id.clone()),
        },
        close_window(TrayStatus::Connected),
    )
}

fn close_window(status: TrayStatus) -> Vec<AppEffect> {
    vec![
        AppEffect::StopBeep,
        AppEffect::SetAlwaysOnTop(false),
        AppEffect::HideWindowAfter {
            delay_ms: HIDE_AFTER_MS,
        },
        tray(status),
    ]
}

fn post_feedback(alert: &Alert, action: FeedbackAction, at_ms: u64) -> AppEffect {
    AppEffect::PostFeedback {
        alert_id: alert.alert_id.clone(),
        action,
        at_ms,
    }
}

fn mute_beep(
    alert: &Alert,
    since_ms: u64,
    last_beep_ms: u64,
    last_snapshot_ms: u64,
    now: u64,
    mute_ms: u64,
) -> (AppState, Vec<AppEffect>) {
    (
        AppState::Alerting {
            alert: alert.clone(),
            since_ms,
            muted_until_ms: Some(now.saturating_add(mute_ms)),
            last_beep_ms,
            last_snapshot_ms,
        },
        vec![AppEffect::StopBeep],
    )
}

fn tray(status: TrayStatus) -> AppEffect {
    AppEffect::SetTrayStatus(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{AlertEndReason, ReceptionState};
    use AppEffect::*;
    use FeedbackAction::*;

    const BEEP_MS: u64 = 2_000;
    const SNAP_MS: u64 = 1_500;
    const NOW: u64 = 100_000;
    const PRESSED: u64 = 50_000;

    fn cfg(now_ms: u64) -> StepConfig {
        StepConfig {
            now_ms,
            beep_interval_ms: BEEP_MS,
            snapshot_interval_ms: SNAP_MS,
        }
    }

    fn alert(id: &str) -> Alert {
        Alert {
            alert_id: id.to_string(),
            started_at: "2026-01-15T10:00:00.000Z".to_string(),
            wait_seconds: 12,
            reminders: 0,
            acknowledged_by: None,
        }
    }

    fn reminder(id: &str) -> Alert {
        Alert {
            reminders: 1,
            ..alert(id)
        }
    }

    fn acknowledged(id: &str) -> Alert {
        Alert {
            acknowledged_by: Some("bar-staff-pc".to_string()),
            ..alert(id)
        }
    }

    fn state_event(alert: Option<Alert>) -> AppInput {
        AppInput::SseState(StateEventData {
            state: ReceptionState::GuestWaiting,
            since: "2026-01-15T10:00:00.000Z".to_string(),
            alert,
        })
    }

    fn alert_end(id: &str) -> AppInput {
        AppInput::SseAlertEnd(AlertEndEventData {
            alert_id: id.to_string(),
            reason: AlertEndReason::Served,
            by: None,
            at: "2026-01-15T10:05:00.000Z".to_string(),
        })
    }

    fn idle(ended: Option<&str>) -> AppState {
        AppState::Idle {
            ended: ended.map(str::to_string),
        }
    }

    fn disconnected(since_ms: u64, ended: Option<&str>) -> AppState {
        AppState::Disconnected {
            since_ms,
            ended: ended.map(str::to_string),
        }
    }

    fn alerting_with(alert: Alert) -> AppState {
        AppState::Alerting {
            alert,
            since_ms: 0,
            muted_until_ms: None,
            last_beep_ms: 0,
            last_snapshot_ms: 0,
        }
    }

    fn alerting(id: &str) -> AppState {
        alerting_with(alert(id))
    }

    fn answered(action: FeedbackAction, failures: u8) -> AppState {
        AppState::Answered {
            alert: alert("visit-1"),
            action,
            pressed_at_ms: PRESSED,
            failures,
        }
    }

    fn started(id: &str) -> (AppState, Vec<AppEffect>) {
        (
            AppState::Alerting {
                alert: alert(id),
                since_ms: NOW,
                muted_until_ms: None,
                last_beep_ms: NOW,
                last_snapshot_ms: NOW,
            },
            vec![
                ShowWindow,
                SetAlwaysOnTop(true),
                StartBeep,
                FetchSnapshot,
                SetTrayStatus(TrayStatus::Alert),
            ],
        )
    }

    fn ended(tray: TrayStatus) -> Vec<AppEffect> {
        vec![
            StopBeep,
            SetAlwaysOnTop(false),
            HideWindowAfter { delay_ms: 10_000 },
            SetTrayStatus(tray),
        ]
    }

    fn post(action: FeedbackAction, at_ms: u64) -> AppEffect {
        PostFeedback {
            alert_id: "visit-1".to_string(),
            action,
            at_ms,
        }
    }

    #[test]
    fn table_of_each_state_and_input() {
        let same = |state: AppState| (state, vec![]);
        let cases = [
            (
                "idle + state with alert",
                idle(None),
                state_event(Some(alert("visit-1"))),
                started("visit-1"),
            ),
            (
                "idle + state without alert",
                idle(None),
                state_event(None),
                same(idle(None)),
            ),
            (
                "idle + state with the ended alert",
                idle(Some("visit-1")),
                state_event(Some(alert("visit-1"))),
                same(idle(Some("visit-1"))),
            ),
            (
                "idle + state with an acknowledged alert",
                idle(None),
                state_event(Some(acknowledged("visit-1"))),
                same(idle(None)),
            ),
            (
                "idle + alert",
                idle(None),
                AppInput::SseAlert(alert("visit-1")),
                started("visit-1"),
            ),
            (
                "idle + alert-end",
                idle(None),
                alert_end("visit-1"),
                same(idle(None)),
            ),
            (
                "idle + button",
                idle(None),
                AppInput::ButtonPress(Coming),
                same(idle(None)),
            ),
            (
                "idle + connection lost",
                idle(Some("visit-1")),
                AppInput::ConnectionLost,
                (
                    disconnected(NOW, Some("visit-1")),
                    vec![SetTrayStatus(TrayStatus::Disconnected)],
                ),
            ),
            (
                "idle + connection back",
                idle(None),
                AppInput::ConnectionBack,
                (idle(None), vec![SetTrayStatus(TrayStatus::Connected)]),
            ),
            ("idle + tick", idle(None), AppInput::Tick, same(idle(None))),
            (
                "idle + post failed",
                idle(None),
                AppInput::FeedbackPostFailed,
                same(idle(None)),
            ),
            (
                "idle + post ok",
                idle(None),
                AppInput::FeedbackPostOk,
                same(idle(None)),
            ),
            (
                "alerting + state with the same alert",
                alerting("visit-1"),
                state_event(Some(reminder("visit-1"))),
                same(alerting_with(reminder("visit-1"))),
            ),
            (
                "alerting + state with a new alert",
                alerting("visit-1"),
                state_event(Some(alert("visit-2"))),
                started("visit-2"),
            ),
            (
                "alerting + state without alert",
                alerting("visit-1"),
                state_event(None),
                (idle(Some("visit-1")), ended(TrayStatus::Connected)),
            ),
            (
                "alerting + state with the alert acknowledged",
                alerting("visit-1"),
                state_event(Some(acknowledged("visit-1"))),
                (idle(Some("visit-1")), ended(TrayStatus::Connected)),
            ),
            (
                "alerting + reminder",
                alerting("visit-1"),
                AppInput::SseAlert(reminder("visit-1")),
                (alerting_with(reminder("visit-1")), vec![FetchSnapshot]),
            ),
            (
                "alerting + new alert",
                alerting("visit-1"),
                AppInput::SseAlert(alert("visit-2")),
                started("visit-2"),
            ),
            (
                "alerting + alert-end",
                alerting("visit-1"),
                alert_end("visit-1"),
                (idle(Some("visit-1")), ended(TrayStatus::Connected)),
            ),
            (
                "alerting + alert-end of another alert",
                alerting("visit-1"),
                alert_end("visit-0"),
                same(alerting("visit-1")),
            ),
            (
                "alerting + mute beep",
                alerting("visit-1"),
                AppInput::MuteBeep,
                (
                    AppState::Alerting {
                        alert: alert("visit-1"),
                        since_ms: 0,
                        muted_until_ms: Some(NOW + BEEP_MUTE_MS),
                        last_beep_ms: 0,
                        last_snapshot_ms: 0,
                    },
                    vec![StopBeep],
                ),
            ),
            (
                "alerting + tray mute 15 min",
                alerting("visit-1"),
                AppInput::TrayMuteBeep,
                (
                    AppState::Alerting {
                        alert: alert("visit-1"),
                        since_ms: 0,
                        muted_until_ms: Some(NOW + TRAY_MUTE_MS),
                        last_beep_ms: 0,
                        last_snapshot_ms: 0,
                    },
                    vec![StopBeep],
                ),
            ),
            (
                "alerting + button stops the beep before the post answer",
                alerting("visit-1"),
                AppInput::ButtonPress(NotImportant),
                (
                    AppState::Answered {
                        alert: alert("visit-1"),
                        action: NotImportant,
                        pressed_at_ms: NOW,
                        failures: 0,
                    },
                    vec![StopBeep, post(NotImportant, NOW), SetAlwaysOnTop(false)],
                ),
            ),
            (
                "alerting + connection lost",
                alerting("visit-1"),
                AppInput::ConnectionLost,
                (disconnected(NOW, None), ended(TrayStatus::Disconnected)),
            ),
            (
                "alerting + connection back",
                alerting("visit-1"),
                AppInput::ConnectionBack,
                same(alerting("visit-1")),
            ),
            (
                "alerting + post failed",
                alerting("visit-1"),
                AppInput::FeedbackPostFailed,
                same(alerting("visit-1")),
            ),
            (
                "alerting + post ok",
                alerting("visit-1"),
                AppInput::FeedbackPostOk,
                same(alerting("visit-1")),
            ),
            (
                "answered + alert-end",
                answered(Coming, 0),
                alert_end("visit-1"),
                (idle(Some("visit-1")), ended(TrayStatus::Connected)),
            ),
            (
                "answered + alert-end of another alert",
                answered(Coming, 0),
                alert_end("visit-0"),
                same(answered(Coming, 0)),
            ),
            (
                "answered + state with the same live alert",
                answered(Coming, 0),
                state_event(Some(reminder("visit-1"))),
                same(answered(Coming, 0)),
            ),
            (
                "answered + state with the same alert acknowledged",
                answered(Coming, 0),
                state_event(Some(acknowledged("visit-1"))),
                (idle(Some("visit-1")), ended(TrayStatus::Connected)),
            ),
            (
                "answered + state with a new alert",
                answered(Coming, 0),
                state_event(Some(alert("visit-2"))),
                started("visit-2"),
            ),
            (
                "answered + state without alert",
                answered(Coming, 0),
                state_event(None),
                (idle(Some("visit-1")), ended(TrayStatus::Connected)),
            ),
            (
                "answered + reminder",
                answered(Coming, 0),
                AppInput::SseAlert(reminder("visit-1")),
                same(answered(Coming, 0)),
            ),
            (
                "answered + new alert",
                answered(Coming, 0),
                AppInput::SseAlert(alert("visit-2")),
                started("visit-2"),
            ),
            (
                "answered + second button",
                answered(Coming, 0),
                AppInput::ButtonPress(FalseAlert),
                same(answered(Coming, 0)),
            ),
            (
                "answered + post failed",
                answered(FalseAlert, 0),
                AppInput::FeedbackPostFailed,
                (answered(FalseAlert, 1), vec![post(FalseAlert, PRESSED)]),
            ),
            (
                "answered + post failed after the last retry",
                answered(Coming, FEEDBACK_RETRIES),
                AppInput::FeedbackPostFailed,
                (answered(Coming, FEEDBACK_RETRIES), vec![ShowFeedbackError]),
            ),
            (
                "answered + post ok",
                answered(Coming, 1),
                AppInput::FeedbackPostOk,
                (answered(Coming, 1), vec![ClearFeedbackError]),
            ),
            (
                "answered + connection lost keeps the retries",
                answered(Coming, 0),
                AppInput::ConnectionLost,
                (
                    answered(Coming, 0),
                    vec![SetTrayStatus(TrayStatus::Disconnected)],
                ),
            ),
            (
                "answered + connection back",
                answered(Coming, 0),
                AppInput::ConnectionBack,
                (answered(Coming, 0), vec![SetTrayStatus(TrayStatus::Alert)]),
            ),
            (
                "answered + tick",
                answered(Coming, 0),
                AppInput::Tick,
                same(answered(Coming, 0)),
            ),
            (
                "disconnected + connection back",
                disconnected(0, Some("visit-1")),
                AppInput::ConnectionBack,
                (
                    idle(Some("visit-1")),
                    vec![SetTrayStatus(TrayStatus::Connected)],
                ),
            ),
            (
                "disconnected + state with alert",
                disconnected(0, None),
                state_event(Some(alert("visit-1"))),
                started("visit-1"),
            ),
            (
                "disconnected + state with the ended alert",
                disconnected(0, Some("visit-1")),
                state_event(Some(alert("visit-1"))),
                (
                    idle(Some("visit-1")),
                    vec![SetTrayStatus(TrayStatus::Connected)],
                ),
            ),
            (
                "disconnected + state without alert",
                disconnected(0, None),
                state_event(None),
                (idle(None), vec![SetTrayStatus(TrayStatus::Connected)]),
            ),
            (
                "disconnected + alert",
                disconnected(0, None),
                AppInput::SseAlert(alert("visit-1")),
                started("visit-1"),
            ),
            (
                "disconnected + alert-end",
                disconnected(0, None),
                alert_end("visit-1"),
                same(disconnected(0, None)),
            ),
            (
                "disconnected + button",
                disconnected(0, None),
                AppInput::ButtonPress(Coming),
                same(disconnected(0, None)),
            ),
            (
                "disconnected + connection lost",
                disconnected(0, None),
                AppInput::ConnectionLost,
                same(disconnected(0, None)),
            ),
            (
                "disconnected + tick",
                disconnected(0, None),
                AppInput::Tick,
                same(disconnected(0, None)),
            ),
            (
                "disconnected + post failed",
                disconnected(0, None),
                AppInput::FeedbackPostFailed,
                same(disconnected(0, None)),
            ),
            (
                "disconnected + post ok",
                disconnected(0, None),
                AppInput::FeedbackPostOk,
                same(disconnected(0, None)),
            ),
        ];
        for (name, state, input, expected) in cases {
            assert_eq!(step(&state, &input, cfg(NOW)), expected, "{name}");
        }
    }

    #[test]
    fn tick_beeps_and_fetches_a_snapshot_at_their_intervals() {
        let at = |muted_until_ms: Option<u64>| AppState::Alerting {
            alert: alert("visit-1"),
            since_ms: 0,
            muted_until_ms,
            last_beep_ms: 0,
            last_snapshot_ms: 0,
        };
        let after = |muted_until_ms, last_beep_ms, last_snapshot_ms| AppState::Alerting {
            alert: alert("visit-1"),
            since_ms: 0,
            muted_until_ms,
            last_beep_ms,
            last_snapshot_ms,
        };
        let cases = [
            (None, SNAP_MS - 1, after(None, 0, 0), vec![]),
            (None, SNAP_MS, after(None, 0, SNAP_MS), vec![FetchSnapshot]),
            (
                None,
                BEEP_MS,
                after(None, BEEP_MS, BEEP_MS),
                vec![StartBeep, FetchSnapshot],
            ),
            (
                Some(BEEP_MS + 1),
                BEEP_MS,
                after(Some(BEEP_MS + 1), 0, BEEP_MS),
                vec![FetchSnapshot],
            ),
        ];
        for (muted, now, state, effects) in cases {
            assert_eq!(
                step(&at(muted), &AppInput::Tick, cfg(now)),
                (state, effects),
                "now {now}"
            );
        }
    }

    #[test]
    fn a_state_event_after_a_reconnect_starts_the_alert_again() {
        let (lost, _) = step(&alerting("visit-1"), &AppInput::ConnectionLost, cfg(1));
        let (back, _) = step(&lost, &AppInput::ConnectionBack, cfg(2));
        let next = step(&back, &state_event(Some(alert("visit-1"))), cfg(NOW));
        assert_eq!(next, started("visit-1"));
    }

    #[test]
    fn an_acknowledged_state_after_a_reconnect_ends_the_answer() {
        let (lost, _) = step(&answered(Coming, 1), &AppInput::ConnectionLost, cfg(1));
        let (back, _) = step(&lost, &AppInput::ConnectionBack, cfg(2));
        let next = step(&back, &state_event(Some(acknowledged("visit-1"))), cfg(NOW));
        assert_eq!(next, (idle(Some("visit-1")), ended(TrayStatus::Connected)));
    }

    #[test]
    fn an_ended_alert_in_a_later_state_event_does_not_beep_again() {
        let (idle, _) = step(&alerting("visit-1"), &alert_end("visit-1"), cfg(1));
        let next = step(&idle, &state_event(Some(alert("visit-1"))), cfg(2));
        assert_eq!(next, (idle, vec![]));
    }

    #[test]
    fn a_failed_post_is_retried_three_times_with_the_same_time_then_shown() {
        let (mut state, effects) = step(
            &alerting("visit-1"),
            &AppInput::ButtonPress(Coming),
            cfg(PRESSED),
        );
        assert!(effects.contains(&post(Coming, PRESSED)));
        for _ in 0..FEEDBACK_RETRIES {
            let (next, effects) = step(&state, &AppInput::FeedbackPostFailed, cfg(NOW));
            assert_eq!(effects, vec![post(Coming, PRESSED)]);
            state = next;
        }
        let (_, effects) = step(&state, &AppInput::FeedbackPostFailed, cfg(NOW));
        assert_eq!(effects, vec![ShowFeedbackError]);
    }
}
