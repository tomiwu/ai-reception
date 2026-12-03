use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::alert_state::AppInput;
use crate::backoff::BackoffState;
use crate::client::{EventData, ServiceClient};

pub enum RunnerControl {
    Stop,
}

/// Runs the SSE connection on a thread and sends inputs for the alert state machine.
/// The thread stops on `RunnerControl::Stop`, or when the UI drops a channel end.
pub fn spawn_connection_runner(
    client: ServiceClient,
    jitter: impl Fn() -> u64 + Send + 'static,
) -> (Receiver<AppInput>, JoinHandle<()>, Sender<RunnerControl>) {
    let (ui_tx, ui_rx) = mpsc::channel();
    let (stop_tx, stop_rx) = mpsc::channel();
    let join = thread::spawn(move || run(&client, &ui_tx, &stop_rx, jitter));
    (ui_rx, join, stop_tx)
}

fn run(
    client: &ServiceClient,
    ui_tx: &Sender<AppInput>,
    stop_rx: &Receiver<RunnerControl>,
    jitter: impl Fn() -> u64,
) {
    let mut last_event_id: Option<String> = None;
    let mut backoff = BackoffState::new();
    loop {
        if let Ok(mut stream) = client.open_events(last_event_id.as_deref()) {
            let connected_at = Instant::now();
            if ui_tx.send(AppInput::ConnectionBack).is_err() {
                return;
            }
            while let Ok(Some(event)) = stream.next_event() {
                if !matches!(stop_rx.try_recv(), Err(TryRecvError::Empty)) {
                    return;
                }
                if event.id.is_some() {
                    last_event_id = event.id;
                }
                if ui_tx.send(to_input(event.data)).is_err() {
                    return;
                }
            }
            let connected_ms =
                u64::try_from(connected_at.elapsed().as_millis()).unwrap_or(u64::MAX);
            backoff = backoff.on_connection_ended(connected_ms);
        }
        if ui_tx.send(AppInput::ConnectionLost).is_err() {
            return;
        }
        let delay = Duration::from_millis(backoff.delay_ms(jitter()));
        backoff = backoff.on_disconnect();
        if !matches!(stop_rx.recv_timeout(delay), Err(RecvTimeoutError::Timeout)) {
            return;
        }
    }
}

fn to_input(data: EventData) -> AppInput {
    match data {
        EventData::State(state) => AppInput::SseState(state),
        EventData::Alert(alert) => AppInput::SseAlert(alert),
        EventData::AlertEnd(end) => AppInput::SseAlertEnd(end),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};

    const TOKEN: &str = "example-bar-api-token-24chars-min";
    const WAIT: Duration = Duration::from_secs(5);

    fn write_sse(stream: &mut TcpStream, body: &str) {
        let response = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
    }

    fn read_head(stream: &mut TcpStream) -> String {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
            head.push(byte[0]);
        }
        String::from_utf8_lossy(&head).to_ascii_lowercase()
    }

    #[test]
    fn reconnects_after_a_drop_with_the_last_event_id() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let (head_tx, head_rx) = mpsc::channel();
        thread::spawn(move || {
            for (n, stream) in listener.incoming().take(2).enumerate() {
                let mut stream = stream.expect("accept");
                let _ = head_tx.send(read_head(&mut stream));
                let body = format!(
                    "id: run-{n}\nevent: state\ndata: {{\"state\":\"EMPTY\",\"since\":\"2026-01-15T10:00:00Z\",\"alert\":null}}\n\n"
                );
                write_sse(&mut stream, &body);
            }
        });
        let client = ServiceClient::new(format!("http://127.0.0.1:{port}"), TOKEN, "bar");
        let (rx, join, stop) = spawn_connection_runner(client, || 0);
        let next = || rx.recv_timeout(WAIT).expect("input");
        assert_eq!(next(), AppInput::ConnectionBack);
        assert!(matches!(next(), AppInput::SseState(_)));
        assert_eq!(next(), AppInput::ConnectionLost);
        assert_eq!(next(), AppInput::ConnectionBack);
        assert!(matches!(next(), AppInput::SseState(_)));
        let first = head_rx.recv_timeout(WAIT).expect("first request");
        assert!(!first.contains("last-event-id"));
        let second = head_rx.recv_timeout(WAIT).expect("second request");
        assert!(second.contains("last-event-id: run-0\r\n"));
        stop.send(RunnerControl::Stop).expect("stop");
        join.join().expect("join");
    }

    #[test]
    fn stops_during_the_backoff_wait() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);
        let client = ServiceClient::new(format!("http://127.0.0.1:{port}"), TOKEN, "bar");
        let (rx, join, stop) = spawn_connection_runner(client, || 0);
        assert_eq!(
            rx.recv_timeout(WAIT).expect("lost"),
            AppInput::ConnectionLost
        );
        let started = Instant::now();
        stop.send(RunnerControl::Stop).expect("stop");
        join.join().expect("join");
        assert!(started.elapsed() < Duration::from_millis(900));
    }
}
