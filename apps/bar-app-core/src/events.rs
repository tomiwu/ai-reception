use serde::Deserialize;

use crate::time_fmt::unix_ms_to_iso;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReceptionState {
    Empty,
    StaffOnly,
    GuestWaiting,
    Serving,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub alert_id: String,
    pub started_at: String,
    pub wait_seconds: u32,
    pub reminders: u32,
    pub acknowledged_by: Option<String>,
}

const DEMO_ALERT_ID: &str = "demo-alert";
const DEMO_WAIT_SECONDS: u32 = 42;

impl Alert {
    /// The test alert of `--demo-alert` and of the tray menu. It has no snapshot and no feedback.
    pub fn demo(now_ms: u64) -> Self {
        Alert {
            alert_id: DEMO_ALERT_ID.to_string(),
            started_at: unix_ms_to_iso(now_ms.saturating_sub(u64::from(DEMO_WAIT_SECONDS) * 1000)),
            wait_seconds: DEMO_WAIT_SECONDS,
            reminders: 0,
            acknowledged_by: None,
        }
    }

    pub fn is_demo(&self) -> bool {
        self.alert_id == DEMO_ALERT_ID
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct StateEventData {
    pub state: ReceptionState,
    pub since: String,
    pub alert: Option<Alert>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertEndReason {
    Acknowledged,
    Served,
    Left,
    Dismissed,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertEndEventData {
    pub alert_id: String,
    pub reason: AlertEndReason,
    pub by: Option<String>,
    pub at: String,
}

pub fn parse_state_json(text: &str) -> Result<StateEventData, serde_json::Error> {
    serde_json::from_str(text)
}

pub fn parse_alert_json(text: &str) -> Result<Alert, serde_json::Error> {
    serde_json::from_str(text)
}

pub fn parse_alert_end_json(text: &str) -> Result<AlertEndEventData, serde_json::Error> {
    serde_json::from_str(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    const STATE_FIXTURE: &str = r#"{
  "state": "GUEST_WAITING",
  "since": "2026-01-15T10:00:00Z",
  "alert": {
    "alertId": "visit-10000",
    "startedAt": "2026-01-15T10:00:00Z",
    "waitSeconds": 12,
    "reminders": 0,
    "acknowledgedBy": null
  }
}"#;

    const ALERT_FIXTURE: &str = r#"{
  "alertId": "visit-10000",
  "startedAt": "2026-01-15T10:00:00Z",
  "waitSeconds": 12,
  "reminders": 1,
  "acknowledgedBy": null
}"#;

    const ALERT_END_FIXTURE: &str = r#"{
  "alertId": "visit-10000",
  "reason": "served",
  "by": null,
  "at": "2026-01-15T10:05:00.000Z"
}"#;

    fn fixture_or(name: &str, fallback: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/fixtures/client-api")
            .join(name);
        fs::read_to_string(path).unwrap_or_else(|_| fallback.to_string())
    }

    #[test]
    fn parses_state_event_from_inline_or_fixture() {
        let text = fixture_or("state-guest-waiting.json", STATE_FIXTURE);
        let parsed = parse_state_json(&text).expect("state");
        assert_eq!(parsed.state, ReceptionState::GuestWaiting);
        assert!(parsed.alert.is_some());
    }

    #[test]
    fn parses_alert_and_alert_end() {
        let alert_text = fixture_or("alert.json", ALERT_FIXTURE);
        let alert = parse_alert_json(&alert_text).expect("alert");
        assert_eq!(alert.alert_id, "visit-10000");
        assert_eq!(alert.reminders, 1);

        let end_text = fixture_or("alert-end-served.json", ALERT_END_FIXTURE);
        let end = parse_alert_end_json(&end_text).expect("alert-end");
        assert_eq!(end.alert_id, "visit-10000");
        assert_eq!(end.reason, AlertEndReason::Served);
        assert_eq!(end.by, None);
    }

    #[test]
    fn parses_each_state_and_end_reason() {
        for (name, state) in [
            ("EMPTY", ReceptionState::Empty),
            ("STAFF_ONLY", ReceptionState::StaffOnly),
            ("GUEST_WAITING", ReceptionState::GuestWaiting),
            ("SERVING", ReceptionState::Serving),
        ] {
            let text =
                format!(r#"{{"state":"{name}","since":"2026-01-15T10:00:00Z","alert":null}}"#);
            let parsed = parse_state_json(&text).expect(name);
            assert_eq!(parsed.state, state);
            assert!(parsed.alert.is_none());
        }
        for (name, reason) in [
            ("acknowledged", AlertEndReason::Acknowledged),
            ("served", AlertEndReason::Served),
            ("left", AlertEndReason::Left),
            ("dismissed", AlertEndReason::Dismissed),
        ] {
            let text = format!(
                r#"{{"alertId":"visit-1","reason":"{name}","by":null,"at":"2026-01-15T10:05:00Z"}}"#
            );
            let parsed = parse_alert_end_json(&text).expect(name);
            assert_eq!(parsed.reason, reason);
            assert_eq!(parsed.by, None);
        }
    }

    #[test]
    fn rejects_unknown_state_and_snake_case_alert_fields() {
        assert!(
            parse_state_json(r#"{"state":"WAITING","since":"2026-01-15T10:00:00Z","alert":null}"#)
                .is_err()
        );
        assert!(parse_alert_json(
            r#"{"alert_id":"visit-1","startedAt":"2026-01-15T10:00:00Z","waitSeconds":1,"reminders":0}"#
        )
        .is_err());
    }

    #[test]
    fn demo_alert_is_live_and_started_42_s_ago() {
        let demo = Alert::demo(1_768_471_242_000);
        assert!(demo.is_demo());
        assert_eq!(demo.started_at, "2026-01-15T10:00:00.000Z");
        assert_eq!(demo.acknowledged_by, None);
        assert!(!parse_alert_json(ALERT_FIXTURE).expect("alert").is_demo());
    }
}
