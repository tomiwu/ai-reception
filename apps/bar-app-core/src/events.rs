use serde::Deserialize;
use std::fs;
use std::path::Path;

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

pub fn load_fixture_if_present(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATE_FIXTURE: &str = r#"{
  "state": "GUEST_WAITING",
  "since": "2026-01-15T10:00:00Z",
  "alert": {
    "alertId": "visit-1",
    "startedAt": "2026-01-15T10:00:00Z",
    "waitSeconds": 12,
    "reminders": 0,
    "acknowledgedBy": null
  }
}"#;

    const ALERT_FIXTURE: &str = r#"{
  "alertId": "visit-1",
  "startedAt": "2026-01-15T10:00:00Z",
  "waitSeconds": 12,
  "reminders": 1,
  "acknowledgedBy": null
}"#;

    const ALERT_END_FIXTURE: &str = r#"{
  "alertId": "visit-1",
  "reason": "served",
  "by": "Ada",
  "at": "2026-01-15T10:05:00Z"
}"#;

    fn fixture_dir() -> Option<std::path::PathBuf> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/fixtures/client-api");
        if root.is_dir() { Some(root) } else { None }
    }

    #[test]
    fn parses_state_event_from_inline_or_fixture() {
        let text = fixture_dir()
            .and_then(|d| load_fixture_if_present(&d.join("state-guest-waiting.json")))
            .unwrap_or_else(|| STATE_FIXTURE.to_string());
        let parsed = parse_state_json(&text).expect("state");
        assert_eq!(parsed.state, ReceptionState::GuestWaiting);
        assert!(parsed.alert.is_some());
    }

    #[test]
    fn parses_alert_and_alert_end() {
        let alert_text = fixture_dir()
            .and_then(|d| load_fixture_if_present(&d.join("alert.json")))
            .unwrap_or_else(|| ALERT_FIXTURE.to_string());
        let alert = parse_alert_json(&alert_text).expect("alert");
        assert_eq!(alert.alert_id, "visit-1");
        assert_eq!(alert.reminders, 1);

        let end_text = fixture_dir()
            .and_then(|d| load_fixture_if_present(&d.join("alert-end-served.json")))
            .unwrap_or_else(|| ALERT_END_FIXTURE.to_string());
        let end = parse_alert_end_json(&end_text).expect("alert-end");
        assert_eq!(end.reason, AlertEndReason::Served);
        assert_eq!(end.by.as_deref(), Some("Ada"));
    }
}
