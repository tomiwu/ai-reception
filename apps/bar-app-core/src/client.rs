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
pub enum StreamEvent {
    State {
        id: Option<String>,
        data: StateEventData,
    },
    Alert {
        id: Option<String>,
        data: Alert,
    },
    AlertEnd {
        id: Option<String>,
        data: AlertEndEventData,
    },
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
        let agent: Agent = Agent::config_builder().build().into();
        Self {
            base_url: trim_trailing_slash(base_url.into()),
            token: token.into(),
            client_name: client_name.into(),
            agent,
        }
    }

    pub fn with_agent(
        base_url: impl Into<String>,
        token: impl Into<String>,
        client_name: impl Into<String>,
        agent: Agent,
    ) -> Self {
        Self {
            base_url: trim_trailing_slash(base_url.into()),
            token: token.into(),
            client_name: client_name.into(),
            agent,
        }
    }

    fn auth_header(&self) -> String {
        format!("Bearer {}", self.token)
    }

    pub fn open_events(&self, last_event_id: Option<&str>) -> Result<EventStream, ClientError> {
        let url = format!("{}/api/v1/events", self.base_url);
        let mut request = self
            .agent
            .get(&url)
            .header("Authorization", self.auth_header());
        if let Some(id) = last_event_id {
            request = request.header("Last-Event-ID", id);
        }
        let response = request.call().map_err(map_call_err)?;
        let status = response.status().as_u16();
        if status == 401 {
            return Err(ClientError::Unauthorized);
        }
        if !(200..300).contains(&status) {
            return Err(ClientError::Http(status));
        }
        let reader = response.into_parts().1.into_reader();
        Ok(EventStream {
            reader,
            parser: SseParser::new(),
            pending: VecDeque::new(),
            scratch: [0u8; 4096],
        })
    }

    pub fn snapshot(&self) -> Result<Snapshot, ClientError> {
        let url = format!("{}/api/v1/snapshot.jpg", self.base_url);
        let response = self
            .agent
            .get(&url)
            .header("Authorization", self.auth_header())
            .call()
            .map_err(map_call_err)?;
        let status = response.status().as_u16();
        map_response_status(status)?;
        let frame_at = response
            .headers()
            .get("X-Frame-At")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let mut jpeg = Vec::new();
        response
            .into_parts()
            .1
            .into_reader()
            .read_to_end(&mut jpeg)
            .map_err(|_| ClientError::Unreachable)?;
        Ok(Snapshot { jpeg, frame_at })
    }

    pub fn feedback(
        &self,
        alert_id: &str,
        action: FeedbackAction,
        at: &str,
    ) -> Result<(), ClientError> {
        let url = format!("{}/api/v1/alerts/{alert_id}/feedback", self.base_url);
        let body = FeedbackBody {
            action,
            client: self.client_name.clone(),
            at: at.to_string(),
        };
        let json = body
            .to_json()
            .map_err(|e| ClientError::Parse(e.to_string()))?;
        let response = self
            .agent
            .post(&url)
            .header("Authorization", self.auth_header())
            .header("Content-Type", "application/json")
            .send(json.as_bytes())
            .map_err(map_call_err)?;
        let status = response.status().as_u16();
        if status == 401 {
            return Err(ClientError::Unauthorized);
        }
        if status == 204 {
            return Ok(());
        }
        if status == 400 {
            return Err(ClientError::Parse("bad feedback body".to_string()));
        }
        Err(ClientError::Http(status))
    }
}

pub struct EventStream {
    reader: ureq::BodyReader<'static>,
    parser: SseParser,
    pending: VecDeque<StreamEvent>,
    scratch: [u8; 4096],
}

impl EventStream {
    pub fn next_event(&mut self) -> Result<Option<StreamEvent>, ClientError> {
        if let Some(ev) = self.pending.pop_front() {
            return Ok(Some(ev));
        }
        loop {
            let read = self
                .reader
                .read(&mut self.scratch)
                .map_err(|_| ClientError::Unreachable)?;
            if read == 0 {
                return Ok(None);
            }
            let chunk = std::str::from_utf8(&self.scratch[..read])
                .map_err(|e| ClientError::Parse(e.to_string()))?;
            let messages = self.parser.push(chunk);
            for msg in messages {
                if let Some(ev) = parse_sse_message(&msg)? {
                    self.pending.push_back(ev);
                }
            }
            if let Some(ev) = self.pending.pop_front() {
                return Ok(Some(ev));
            }
        }
    }
}

fn parse_sse_message(msg: &SseMessage) -> Result<Option<StreamEvent>, ClientError> {
    let data = msg.data.join("\n");
    if data.is_empty() {
        return Ok(None);
    }
    let id = msg.id.clone();
    let name = msg.event.as_deref().unwrap_or("message");
    match name {
        "state" => {
            let parsed = parse_state_json(&data).map_err(|e| ClientError::Parse(e.to_string()))?;
            Ok(Some(StreamEvent::State { id, data: parsed }))
        }
        "alert" => {
            let parsed = parse_alert_json(&data).map_err(|e| ClientError::Parse(e.to_string()))?;
            Ok(Some(StreamEvent::Alert { id, data: parsed }))
        }
        "alert-end" => {
            let parsed =
                parse_alert_end_json(&data).map_err(|e| ClientError::Parse(e.to_string()))?;
            Ok(Some(StreamEvent::AlertEnd { id, data: parsed }))
        }
        _ => Ok(None),
    }
}

fn map_call_err(err: ureq::Error) -> ClientError {
    match err {
        ureq::Error::StatusCode(code) => {
            if code == 401 {
                ClientError::Unauthorized
            } else {
                ClientError::Http(code)
            }
        }
        _ => ClientError::Unreachable,
    }
}

fn map_response_status(status: u16) -> Result<(), ClientError> {
    if status == 401 {
        Err(ClientError::Unauthorized)
    } else if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(ClientError::Http(status))
    }
}

fn trim_trailing_slash(url: String) -> String {
    url.trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::thread;
    use std::time::Duration;

    const TOKEN: &str = "example-bar-api-token-24chars-min";
    const TINY_JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xd9];

    fn spawn_fake(handler: impl Fn(&mut TcpStream, &str, &str) + Send + Sync + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handler = Arc::new(handler);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.expect("accept");
                let mut buf = Vec::new();
                let _ = read_http_request(&mut stream, &mut buf);
                let req = String::from_utf8_lossy(&buf);
                let first = req.lines().next().unwrap_or("");
                let path = first.split_whitespace().nth(1).unwrap_or("/");
                handler(&mut stream, path, &req);
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    fn read_http_request(stream: &mut TcpStream, buf: &mut Vec<u8>) -> std::io::Result<()> {
        let mut byte = [0u8; 1];
        while stream.read(&mut byte)? > 0 {
            buf.push(byte[0]);
            if buf.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let header_end = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|i| i + 4)
            .unwrap_or(buf.len());
        let headers = String::from_utf8_lossy(&buf[..header_end]);
        if let Some(len) = headers.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        }) {
            let body_start = header_end;
            let mut body = vec![0u8; len];
            let mut read = 0usize;
            if body_start < buf.len() {
                let in_buf = buf.len() - body_start;
                let take = in_buf.min(len);
                body[..take].copy_from_slice(&buf[body_start..body_start + take]);
                read = take;
                buf.truncate(body_start + take);
            }
            while read < len {
                read += stream.read(&mut body[read..])?;
            }
            buf.extend_from_slice(&body);
        }
        Ok(())
    }

    fn write_response(stream: &mut TcpStream, status: &str, headers: &str, body: &[u8]) {
        let mut out = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\n", body.len());
        for line in headers.lines() {
            if !line.is_empty() {
                out.push_str(line);
                out.push_str("\r\n");
            }
        }
        out.push_str("\r\n");
        let _ = stream.write_all(out.as_bytes());
        let _ = stream.write_all(body);
        let _ = stream.flush();
    }

    #[test]
    fn unauthorized_on_events() {
        let base = spawn_fake(|stream, path, req| {
            if path == "/api/v1/events" {
                assert!(req.contains("Bearer "));
                write_response(stream, "401 Unauthorized", "", b"");
            }
        });
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        let err = match client.open_events(None) {
            Err(err) => err,
            Ok(_) => panic!("expected unauthorized"),
        };
        assert_eq!(err, ClientError::Unauthorized);
        let debug = format!("{client:?}");
        assert!(!debug.contains(TOKEN));
    }

    #[test]
    fn events_stream_parses_and_sends_last_event_id() {
        let chunk = "id: 7\r\nevent: state\r\ndata: {\"state\":\"EMPTY\",\"since\":\"2026-01-15T10:00:00Z\",\"alert\":null}\r\n\r\n";
        let base = spawn_fake(move |stream, path, req| {
            if path == "/api/v1/events" {
                assert!(req.to_ascii_lowercase().contains("last-event-id: 6"));
                write_response(
                    stream,
                    "200 OK",
                    "Content-Type: text/event-stream\r\n",
                    chunk.as_bytes(),
                );
            }
        });
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        let mut stream = client.open_events(Some("6")).expect("open");
        let ev = stream.next_event().expect("read").expect("event");
        assert!(matches!(ev, StreamEvent::State { .. }));
        assert!(stream.next_event().expect("read2").is_none());
    }

    #[test]
    fn snapshot_bytes_and_frame_at() {
        let base = spawn_fake(|stream, path, _| {
            if path == "/api/v1/snapshot.jpg" {
                write_response(
                    stream,
                    "200 OK",
                    "X-Frame-At: 2026-01-15T10:00:00.000Z\r\nContent-Type: image/jpeg\r\n",
                    TINY_JPEG,
                );
            }
        });
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        let shot = client.snapshot().expect("snapshot");
        assert_eq!(shot.jpeg, TINY_JPEG);
        assert_eq!(shot.frame_at, "2026-01-15T10:00:00.000Z");
    }

    #[test]
    fn feedback_body_on_post() {
        let hits = Arc::new(AtomicU32::new(0));
        let hits2 = Arc::clone(&hits);
        let base = spawn_fake(move |stream, path, req| {
            if path == "/api/v1/alerts/visit-1/feedback" {
                hits2.fetch_add(1, Ordering::SeqCst);
                assert!(req.contains(r#""action":"coming""#));
                assert!(req.contains(r#""client":"bar-pc""#));
                write_response(stream, "204 No Content", "", b"");
            }
        });
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        client
            .feedback(
                "visit-1",
                FeedbackAction::Coming,
                "2026-01-15T10:04:00.000Z",
            )
            .expect("post");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn feedback_surfaces_http_error_for_retry() {
        let hits = Arc::new(AtomicU32::new(0));
        let hits2 = Arc::clone(&hits);
        let base = spawn_fake(move |stream, path, _| {
            if path == "/api/v1/alerts/visit-1/feedback" {
                hits2.fetch_add(1, Ordering::SeqCst);
                write_response(stream, "500 Server Error", "", b"error");
            }
        });
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        let err = client
            .feedback(
                "visit-1",
                FeedbackAction::Coming,
                "2026-01-15T10:04:00.000Z",
            )
            .unwrap_err();
        assert_eq!(err, ClientError::Http(500));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn dropped_connection_is_unreachable() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let base = format!("http://127.0.0.1:{}", addr.port());
        drop(listener);
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        assert!(matches!(
            client.open_events(None),
            Err(ClientError::Unreachable)
        ));
    }

    #[test]
    fn reconnect_sends_last_event_id_after_drop() {
        let hits = Arc::new(AtomicU32::new(0));
        let hits2 = Arc::clone(&hits);
        let base = spawn_fake(move |stream, path, req| {
            if path == "/api/v1/events" {
                let n = hits2.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    write_response(
                        stream,
                        "200 OK",
                        "Content-Type: text/event-stream\r\n",
                        b"id: 9\r\nevent: alert\r\ndata: {\"alertId\":\"visit-1\",\"startedAt\":\"2026-01-15T10:00:00Z\",\"waitSeconds\":1,\"reminders\":0,\"acknowledgedBy\":null}\r\n\r\n",
                    );
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                } else {
                    assert!(req.to_ascii_lowercase().contains("last-event-id: 9"));
                    write_response(
                        stream,
                        "200 OK",
                        "Content-Type: text/event-stream\r\n",
                        b"id: 10\r\nevent: alert-end\r\ndata: {\"alertId\":\"visit-1\",\"reason\":\"served\",\"by\":null,\"at\":\"2026-01-15T10:05:00Z\"}\r\n\r\n",
                    );
                }
            }
        });
        let client = ServiceClient::new(base, TOKEN, "bar-pc");
        let mut stream = client.open_events(None).expect("open");
        let first = stream.next_event().expect("ev").expect("some");
        assert!(matches!(first, StreamEvent::Alert { .. }));
        assert!(stream.next_event().expect("eof").is_none());
        thread::sleep(Duration::from_millis(50));
        let mut stream2 = client.open_events(Some("9")).expect("reopen");
        let second = stream2.next_event().expect("ev2").expect("some2");
        assert!(matches!(second, StreamEvent::AlertEnd { .. }));
    }
}
