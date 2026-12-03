use std::collections::VecDeque;
use std::fmt;
use std::io::Read;

use ureq::Agent;

use crate::events::{
    Alert, AlertEndEventData, StateEventData, parse_alert_end_json, parse_alert_json,
    parse_state_json,
};
use crate::feedback::{FeedbackAction, FeedbackBody};
use crate::sse::{SseMessage, SseParser};

#[derive(Clone)]
pub struct ServiceClient {
    base_url: String,
    token: String,
    client_name: String,
    agent: Agent,
}

impl fmt::Debug for ServiceClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServiceClient")
            .field("base_url", &self.base_url)
            .field("token", &"[redacted]")
            .field("client_name", &self.client_name)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientError {
    Unauthorized,
    Unreachable,
    Http(u16),
    Parse(String),
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClientError::Unauthorized => write!(f, "unauthorized"),
            ClientError::Unreachable => write!(f, "service unreachable"),
            ClientError::Http(status) => write!(f, "http status {status}"),
            ClientError::Parse(msg) => write!(f, "parse error: {msg}"),
        }
    }
}

impl std::error::Error for ClientError {}

#[derive(Debug, Clone, PartialEq)]
pub struct StreamEvent {
    pub id: Option<String>,
    pub data: EventData,
}

#[derive(Debug, Clone, PartialEq)]
pub enum EventData {
    State(StateEventData),
    Alert(Alert),
    AlertEnd(AlertEndEventData),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub jpeg: Vec<u8>,
    pub frame_at: String,
}

impl ServiceClient {
    pub fn new(
        base_url: impl Into<String>,
        token: impl Into<String>,
        client_name: impl Into<String>,
    ) -> Self {
        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            token: token.into(),
            client_name: client_name.into(),
            agent: Agent::new_with_defaults(),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base_url)
    }

    fn auth_header(&self) -> String {
        format!("Bearer {}", self.token)
    }

    pub fn open_events(&self, last_event_id: Option<&str>) -> Result<EventStream, ClientError> {
        let mut request = self
            .agent
            .get(self.url("/api/v1/events"))
            .header("Authorization", self.auth_header());
        if let Some(id) = last_event_id {
            request = request.header("Last-Event-ID", id);
        }
        let response = request.call().map_err(map_call_err)?;
        Ok(EventStream {
            reader: response.into_body().into_reader(),
            parser: SseParser::new(),
            bytes: Vec::new(),
            pending: VecDeque::new(),
        })
    }

    pub fn snapshot(&self) -> Result<Snapshot, ClientError> {
        let response = self
            .agent
            .get(self.url("/api/v1/snapshot.jpg"))
            .header("Authorization", self.auth_header())
            .call()
            .map_err(map_call_err)?;
        let frame_at = response
            .headers()
            .get("X-Frame-At")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| ClientError::Parse("missing X-Frame-At".to_string()))?
            .to_string();
        let mut jpeg = Vec::new();
        response
            .into_body()
            .into_reader()
            .read_to_end(&mut jpeg)
            .map_err(|_| ClientError::Unreachable)?;
        Ok(Snapshot { jpeg, frame_at })
    }

    /// `at` is the ISO time of the press. Send the same `at` on a retry.
    pub fn feedback(
        &self,
        alert_id: &str,
        action: FeedbackAction,
        at: &str,
    ) -> Result<(), ClientError> {
        let body = FeedbackBody {
            action,
            client: self.client_name.clone(),
            at: at.to_string(),
        };
        let json = body
            .to_json()
            .map_err(|e| ClientError::Parse(e.to_string()))?;
        self.agent
            .post(self.url(&format!("/api/v1/alerts/{alert_id}/feedback")))
            .header("Authorization", self.auth_header())
            .header("Content-Type", "application/json")
            .send(json.as_bytes())
            .map_err(map_call_err)?;
        Ok(())
    }
}

pub struct EventStream {
    reader: ureq::BodyReader<'static>,
    parser: SseParser,
    /// Bytes that are not yet a full UTF-8 character.
    bytes: Vec<u8>,
    pending: VecDeque<StreamEvent>,
}

impl EventStream {
    /// Blocks until the next event. `Ok(None)` when the service closes the stream.
    pub fn next_event(&mut self) -> Result<Option<StreamEvent>, ClientError> {
        let mut scratch = [0u8; 4096];
        while self.pending.is_empty() {
            let read = self
                .reader
                .read(&mut scratch)
                .map_err(|_| ClientError::Unreachable)?;
            if read == 0 {
                return Ok(None);
            }
            self.bytes.extend_from_slice(&scratch[..read]);
            let valid = match std::str::from_utf8(&self.bytes) {
                Ok(text) => text.len(),
                Err(e) if e.error_len().is_none() => e.valid_up_to(),
                Err(e) => return Err(ClientError::Parse(e.to_string())),
            };
            let text = std::str::from_utf8(&self.bytes[..valid])
                .map_err(|e| ClientError::Parse(e.to_string()))?;
            let messages = self
                .parser
                .push(text)
                .map_err(|_| ClientError::Parse("sse event is too large".to_string()))?;
            self.bytes.drain(..valid);
            for message in messages {
                if let Some(event) = parse_sse_message(message)? {
                    self.pending.push_back(event);
                }
            }
        }
        Ok(self.pending.pop_front())
    }
}

fn parse_sse_message(message: SseMessage) -> Result<Option<StreamEvent>, ClientError> {
    let data = message.data.join("\n");
    let parsed = match message.event.as_deref() {
        Some("state") => parse_state_json(&data).map(EventData::State),
        Some("alert") => parse_alert_json(&data).map(EventData::Alert),
        Some("alert-end") => parse_alert_end_json(&data).map(EventData::AlertEnd),
        _ => return Ok(None),
    };
    let data = parsed.map_err(|e| ClientError::Parse(e.to_string()))?;
    Ok(Some(StreamEvent {
        id: message.id,
        data,
    }))
}

fn map_call_err(err: ureq::Error) -> ClientError {
    match err {
        ureq::Error::StatusCode(401) => ClientError::Unauthorized,
        ureq::Error::StatusCode(code) => ClientError::Http(code),
        _ => ClientError::Unreachable,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::alert_state::{AppEffect, AppInput, AppState, StepConfig, step};
    use crate::events::{AlertEndReason, ReceptionState};
    use std::io::Write;
    use std::net::{TcpListener, TcpStream};
    use std::path::Path;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    const TOKEN: &str = "example-bar-api-token-24chars-min";
    const TINY_JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xd9];
    const AT: &str = "2026-01-15T10:04:00.000Z";

    struct Request {
        path: String,
        /// Request line and headers, in lower case.
        head: String,
        body: String,
    }

    /// A fake service on a free local port. The handler answers each request.
    fn spawn_fake(
        handler: impl Fn(&Request, &mut TcpStream) + Send + 'static,
    ) -> (String, mpsc::Receiver<Request>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let base = format!(
            "http://127.0.0.1:{}",
            listener.local_addr().expect("addr").port()
        );
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.expect("accept");
                let request = read_request(&mut stream);
                handler(&request, &mut stream);
                let _ = tx.send(request);
            }
        });
        (base, rx)
    }

    fn read_request(stream: &mut TcpStream) -> Request {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head).to_string();
        let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
        let head = head.to_ascii_lowercase();
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|value| value.trim().parse().ok())
            .unwrap_or(0);
        let mut body = vec![0u8; length];
        stream.read_exact(&mut body).expect("body");
        Request {
            path,
            head,
            body: String::from_utf8_lossy(&body).to_string(),
        }
    }

    fn respond(stream: &mut TcpStream, status: &str, headers: &str, body: &[u8]) {
        let head = format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n",
            body.len()
        );
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(body);
        let _ = stream.flush();
    }

    fn respond_sse(stream: &mut TcpStream, body: &str) {
        respond(
            stream,
            "200 OK",
            "Content-Type: text/event-stream\r\n",
            body.as_bytes(),
        );
    }

    fn client(base: String) -> ServiceClient {
        ServiceClient::new(base, TOKEN, "bar-staff-pc")
    }

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/fixtures/client-api")
            .join(name);
        std::fs::read_to_string(path).expect("fixture")
    }

    fn sse(id: &str, event: &str, json: &str) -> String {
        let data: serde_json::Value = serde_json::from_str(json).expect("json");
        format!("id: {id}\nevent: {event}\ndata: {data}\n\n")
    }

    fn read_all(stream: &mut EventStream) -> Vec<StreamEvent> {
        std::iter::from_fn(|| stream.next_event().expect("event")).collect()
    }

    #[test]
    fn a_401_is_unauthorized_and_no_text_shows_the_token() {
        let (base, requests) = spawn_fake(|_, stream| respond(stream, "401 Unauthorized", "", b""));
        let client = client(base);
        let Err(err) = client.open_events(None) else {
            panic!("expected an error");
        };
        assert_eq!(err, ClientError::Unauthorized);
        let request = requests.recv().expect("request");
        assert!(
            request
                .head
                .contains(&format!("authorization: bearer {TOKEN}\r\n"))
        );
        assert!(!format!("{err} {err:?} {client:?}").contains(TOKEN));
    }

    #[test]
    fn sse_fixtures_parse() {
        let mut body = String::new();
        for (n, (event, name)) in [
            ("state", "state-empty.json"),
            ("state", "state-guest-waiting.json"),
            ("alert", "alert.json"),
            ("alert-end", "alert-end-acknowledged.json"),
            ("alert-end", "alert-end-served.json"),
            ("alert-end", "alert-end-left.json"),
            ("alert-end", "alert-end-dismissed.json"),
        ]
        .into_iter()
        .enumerate()
        {
            body.push_str(&sse(&format!("run-{n}"), event, &fixture(name)));
        }
        body.push_str(": keep-alive\n\nevent: unknown\ndata: {}\n\n");
        let (base, _) = spawn_fake(move |_, stream| respond_sse(stream, &body));
        let events = read_all(&mut client(base).open_events(None).expect("open"));

        assert_eq!(events.len(), 7);
        assert_eq!(events[6].id.as_deref(), Some("run-6"));
        let EventData::State(empty) = &events[0].data else {
            panic!("state");
        };
        assert_eq!(
            (&empty.state, &empty.alert),
            (&ReceptionState::Empty, &None)
        );
        let EventData::State(waiting) = &events[1].data else {
            panic!("state");
        };
        assert_eq!(waiting.state, ReceptionState::GuestWaiting);
        assert!(waiting.alert.is_some());
        let EventData::Alert(alert) = &events[2].data else {
            panic!("alert");
        };
        assert_eq!(
            (alert.alert_id.as_str(), alert.reminders),
            ("visit-10000", 1)
        );
        let reasons: Vec<_> = events[3..]
            .iter()
            .map(|event| match &event.data {
                EventData::AlertEnd(end) => end.reason.clone(),
                other => panic!("alert-end: {other:?}"),
            })
            .collect();
        assert_eq!(
            reasons,
            [
                AlertEndReason::Acknowledged,
                AlertEndReason::Served,
                AlertEndReason::Left,
                AlertEndReason::Dismissed,
            ]
        );
    }

    #[test]
    fn a_character_split_between_two_reads_parses() {
        let body = "event: alert-end\ndata: {\"alertId\":\"visit-1\",\"reason\":\"acknowledged\",\"by\":\"bar-ø\",\"at\":\"2026-01-15T10:05:00Z\"}\n\n";
        let split = body.find('ø').expect("char") + 1;
        let (base, _) = spawn_fake(move |_, stream| {
            let head = format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body.as_bytes()[..split]);
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(50));
            let _ = stream.write_all(&body.as_bytes()[split..]);
        });
        let events = read_all(&mut client(base).open_events(None).expect("open"));
        let [
            StreamEvent {
                data: EventData::AlertEnd(end),
                ..
            },
        ] = events.as_slice()
        else {
            panic!("one alert-end: {events:?}");
        };
        assert_eq!(end.by.as_deref(), Some("bar-ø"));
    }

    #[test]
    fn reconnect_after_a_drop_sends_the_last_event_id() {
        let (base, requests) = spawn_fake(|request, stream| {
            if request.head.contains("last-event-id") {
                respond_sse(
                    stream,
                    &sse("run-2", "alert-end", &fixture("alert-end-served.json")),
                );
            } else {
                respond_sse(stream, &sse("run-1", "alert", &fixture("alert.json")));
            }
        });
        let client = client(base);
        let first = read_all(&mut client.open_events(None).expect("open"));
        assert!(matches!(
            first[..],
            [StreamEvent {
                data: EventData::Alert(_),
                ..
            }]
        ));
        let last_id = first[0].id.as_deref();
        let second = read_all(&mut client.open_events(last_id).expect("reopen"));
        assert!(matches!(
            second[..],
            [StreamEvent {
                data: EventData::AlertEnd(_),
                ..
            }]
        ));
        let _ = requests.recv().expect("first request");
        let reconnect = requests.recv().expect("second request");
        assert!(reconnect.head.contains("last-event-id: run-1\r\n"));
    }

    #[test]
    fn a_closed_port_is_unreachable() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let base = format!(
            "http://127.0.0.1:{}",
            listener.local_addr().expect("addr").port()
        );
        drop(listener);
        assert!(matches!(
            client(base).open_events(None),
            Err(ClientError::Unreachable)
        ));
    }

    #[test]
    fn snapshot_gives_the_bytes_and_the_frame_time() {
        let (base, requests) = spawn_fake(|_, stream| {
            respond(
                stream,
                "200 OK",
                "X-Frame-At: 2026-01-15T10:00:00.000Z\r\nContent-Type: image/jpeg\r\n",
                TINY_JPEG,
            );
        });
        let shot = client(base).snapshot().expect("snapshot");
        assert_eq!(shot.jpeg, TINY_JPEG);
        assert_eq!(shot.frame_at, "2026-01-15T10:00:00.000Z");
        let request = requests.recv().expect("request");
        assert_eq!(request.path, "/api/v1/snapshot.jpg");
        assert!(
            request
                .head
                .contains(&format!("authorization: bearer {TOKEN}\r\n"))
        );
    }

    #[test]
    fn snapshot_without_a_frame_time_is_a_parse_error() {
        let (base, _) = spawn_fake(|_, stream| {
            respond(stream, "200 OK", "Content-Type: image/jpeg\r\n", TINY_JPEG);
        });
        let err = client(base).snapshot().expect_err("frame time");
        assert_eq!(err, ClientError::Parse("missing X-Frame-At".to_string()));
        assert!(!err.to_string().contains(TOKEN));
    }

    #[test]
    fn snapshot_without_a_fresh_frame_is_http_503() {
        let (base, _) = spawn_fake(|_, stream| respond(stream, "503 Service Unavailable", "", b""));
        assert_eq!(client(base).snapshot(), Err(ClientError::Http(503)));
    }

    #[test]
    fn feedback_posts_the_body_of_the_contract() {
        let (base, requests) = spawn_fake(|_, stream| respond(stream, "204 No Content", "", b""));
        client(base)
            .feedback("visit-10000", FeedbackAction::Coming, AT)
            .expect("post");
        let request = requests.recv().expect("request");
        assert!(
            request
                .head
                .starts_with("post /api/v1/alerts/visit-10000/feedback ")
        );
        assert!(request.head.contains("content-type: application/json\r\n"));
        let body: serde_json::Value = serde_json::from_str(&request.body).expect("body");
        let expected: serde_json::Value =
            serde_json::from_str(&fixture("feedback-coming.json")).expect("fixture");
        assert_eq!(body, expected);
    }

    #[test]
    fn a_failed_post_is_retried_with_the_same_body() {
        let (answers_tx, answers_rx) = mpsc::channel();
        for status in [
            "500 Internal Server Error",
            "502 Bad Gateway",
            "204 No Content",
        ] {
            answers_tx.send(status).expect("answer");
        }
        let (base, requests) = spawn_fake(move |_, stream| {
            let status = answers_rx.recv().unwrap_or("204 No Content");
            respond(stream, status, "", b"");
        });
        let client = client(base);
        let cfg = StepConfig {
            now_ms: 1_000,
            beep_interval_ms: 2_000,
            snapshot_interval_ms: 1_500,
        };
        let mut state = AppState::Alerting {
            alert: crate::events::parse_alert_json(&fixture("alert.json")).expect("alert"),
            since_ms: 0,
            muted_until_ms: None,
            last_beep_ms: 0,
            last_snapshot_ms: 0,
        };
        let mut input = AppInput::ButtonPress(FeedbackAction::Coming);
        let mut posts = 0;
        loop {
            let (next, effects) = step(&state, &input, cfg);
            state = next;
            let Some(AppEffect::PostFeedback {
                alert_id, action, ..
            }) = effects
                .into_iter()
                .find(|effect| matches!(effect, AppEffect::PostFeedback { .. }))
            else {
                break;
            };
            posts += 1;
            input = match client.feedback(&alert_id, action, AT) {
                Ok(()) => AppInput::FeedbackPostOk,
                Err(err) => {
                    assert!(matches!(err, ClientError::Http(500 | 502)));
                    AppInput::FeedbackPostFailed
                }
            };
        }
        assert_eq!(posts, 3);
        let mut bodies = Vec::with_capacity(posts);
        for _ in 0..posts {
            let request = requests
                .recv_timeout(Duration::from_secs(1))
                .expect("request");
            bodies.push(request.body);
        }
        assert_eq!(bodies.len(), 3);
        assert!(bodies.iter().all(|body| body == &bodies[0]));
    }
}
