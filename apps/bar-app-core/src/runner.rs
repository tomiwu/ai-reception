use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::alert_state::AppInput;
use crate::backoff::BackoffState;
use crate::client::{ClientError, ServiceClient, StreamEvent};
use crate::events::AlertEndEventData;

pub enum RunnerControl {
    Stop,
}

/// Inputs for the UI thread. Maps from the core state machine inputs.
#[derive(Debug, Clone, PartialEq)]
pub enum RunnerInput {
    ConnectionLost,
    ConnectionBack,
    SseState(crate::events::StateEventData),
    SseAlert(crate::events::Alert),
    SseAlertEnd(AlertEndEventData),
}

impl From<RunnerInput> for AppInput {
    fn from(value: RunnerInput) -> Self {
        match value {
            RunnerInput::ConnectionLost => AppInput::ConnectionLost,
            RunnerInput::ConnectionBack => AppInput::ConnectionBack,
            RunnerInput::SseState(data) => AppInput::SseState(data),
            RunnerInput::SseAlert(alert) => AppInput::SseAlert(alert),
            RunnerInput::SseAlertEnd(_) => AppInput::SseAlertEnd,
        }
    }
}

struct Shared {
    last_event_id: Option<String>,
    backoff: BackoffState,
    connected_since: Option<Instant>,
}

pub fn spawn_connection_runner(
    client: ServiceClient,
    jitter: impl Fn() -> u64 + Send + Sync + 'static,
) -> (Receiver<RunnerInput>, JoinHandle<()>, Sender<RunnerControl>) {
    let (ui_tx, ui_rx) = mpsc::channel();
    let (stop_tx, stop_rx) = mpsc::channel();
    let shared = Arc::new(Mutex::new(Shared {
        last_event_id: None,
        backoff: BackoffState::new(),
        connected_since: None,
    }));
    let join = thread::spawn(move || run_loop(client, ui_tx, stop_rx, shared, jitter));
    (ui_rx, join, stop_tx)
}

fn run_loop(
    client: ServiceClient,
    ui_tx: Sender<RunnerInput>,
    stop_rx: Receiver<RunnerControl>,
    shared: Arc<Mutex<Shared>>,
    jitter: impl Fn() -> u64,
) {
    loop {
        if stop_rx.try_recv().is_ok() {
            break;
        }
        let last_id = {
            let guard = shared.lock().expect("lock");
            guard.last_event_id.clone()
        };
        match client.open_events(last_id.as_deref()) {
            Ok(mut stream) => {
                let _ = ui_tx.send(RunnerInput::ConnectionBack);
                {
                    let mut guard = shared.lock().expect("lock");
                    guard.connected_since = Some(Instant::now());
                }
                loop {
                    if stop_rx.try_recv().is_ok() {
                        return;
                    }
                    match stream.next_event() {
                        Ok(Some(ev)) => dispatch_event(&ui_tx, &shared, ev),
                        Ok(None) => break,
                        Err(ClientError::Unauthorized) => {
                            let _ = ui_tx.send(RunnerInput::ConnectionLost);
                            break;
                        }
                        Err(_) => {
                            let _ = ui_tx.send(RunnerInput::ConnectionLost);
                            break;
                        }
                    }
                }
            }
            Err(_) => {
                let _ = ui_tx.send(RunnerInput::ConnectionLost);
            }
        }
        let delay_ms = {
            let mut guard = shared.lock().expect("lock");
            if let Some(since) = guard.connected_since.take() {
                let ms = since.elapsed().as_millis().min(u64::MAX as u128) as u64;
                guard.backoff = guard.backoff.on_connection_ended(ms);
            }
            let wait = guard.backoff.delay_ms(jitter());
            guard.backoff = guard.backoff.on_disconnect();
            wait
        };
        thread::sleep(Duration::from_millis(delay_ms));
    }
}

fn dispatch_event(ui_tx: &Sender<RunnerInput>, shared: &Mutex<Shared>, ev: StreamEvent) {
    let event_id = match &ev {
        StreamEvent::State { id, .. }
        | StreamEvent::Alert { id, .. }
        | StreamEvent::AlertEnd { id, .. } => id.clone(),
    };
    match ev {
        StreamEvent::State { data, .. } => {
            let _ = ui_tx.send(RunnerInput::SseState(data));
        }
        StreamEvent::Alert { data, .. } => {
            let _ = ui_tx.send(RunnerInput::SseAlert(data));
        }
        StreamEvent::AlertEnd { data, .. } => {
            let _ = ui_tx.send(RunnerInput::SseAlertEnd(data));
        }
    }
    if let Some(id) = event_id {
        let mut guard = shared.lock().expect("lock");
        guard.last_event_id = Some(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::parse_state_json;
    use std::io::Write;
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicU32, Ordering};

    const TOKEN: &str = "example-bar-api-token-24chars-min";

    #[test]
    fn runner_reconnects_after_drop() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("a").port();
        let connects = Arc::new(AtomicU32::new(0));
        let connects2 = Arc::clone(&connects);
        thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let mut stream = stream.expect("accept");
                let n = connects2.fetch_add(1, Ordering::SeqCst) + 1;
                let body = format!(
                    "id: {n}\r\nevent: state\r\ndata: {{\"state\":\"EMPTY\",\"since\":\"2026-01-15T10:00:00Z\",\"alert\":null}}\r\n\r\n"
                );
                write_sse(&mut stream, body.as_bytes());
                if n == 1 {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                }
            }
        });
        let client = ServiceClient::new(format!("http://127.0.0.1:{port}"), TOKEN, "bar");
        let (rx, join, _stop) = spawn_connection_runner(client, || 10);
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(2)).expect("conn"),
            RunnerInput::ConnectionBack
        ));
        let _ = rx.recv_timeout(Duration::from_secs(2)).expect("state");
        let _ = rx.recv_timeout(Duration::from_secs(2)).expect("lost");
        thread::sleep(Duration::from_millis(30));
        assert!(connects.load(Ordering::SeqCst) >= 2);
        drop(join);
    }

    fn write_sse(stream: &mut TcpStream, body: &[u8]) {
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(header.as_bytes());
        let _ = stream.write_all(body);
        let _ = stream.flush();
    }

    #[test]
    fn runner_input_converts_to_app_input() {
        let state =
            parse_state_json(r#"{"state":"EMPTY","since":"2026-01-15T10:00:00Z","alert":null}"#)
                .expect("state");
        let app: AppInput = RunnerInput::SseState(state).into();
        assert!(matches!(app, AppInput::SseState(_)));
    }
}
