const MAX_EVENT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SseTooLarge;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseMessage {
    pub id: Option<String>,
    pub event: Option<String>,
    pub data: Vec<String>,
}

#[derive(Debug, Default)]
pub struct SseParser {
    buffer: String,
    id: Option<String>,
    event: Option<String>,
    data: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> Result<Vec<SseMessage>, SseTooLarge> {
        if self.stored_len().saturating_add(chunk.len()) > MAX_EVENT_BYTES {
            return Err(SseTooLarge);
        }
        self.buffer.push_str(chunk);
        let mut out = Vec::new();
        while let Some((line_end, next)) = line_span(&self.buffer) {
            let line = self.buffer[..line_end].to_string();
            self.buffer.replace_range(..next, "");
            if line.is_empty() {
                if let Some(message) = self.dispatch() {
                    out.push(message);
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            self.apply_field(&line);
        }
        Ok(out)
    }

    fn stored_len(&self) -> usize {
        self.buffer.len()
            + self.id.as_ref().map_or(0, String::len)
            + self.event.as_ref().map_or(0, String::len)
            + self.data.iter().map(String::len).sum::<usize>()
    }

    fn dispatch(&mut self) -> Option<SseMessage> {
        let data = std::mem::take(&mut self.data);
        let event = self.event.take();
        if !has_data(&data) {
            return None;
        }
        Some(SseMessage {
            id: self.id.clone(),
            event,
            data,
        })
    }

    fn apply_field(&mut self, line: &str) {
        let (name, raw) = line.split_once(':').unwrap_or((line, ""));
        let value = raw.strip_prefix(' ').unwrap_or(raw);
        match name {
            "id" => self.id = Some(value.to_string()),
            "event" => self.event = Some(value.to_string()),
            "data" => self.data.push(value.to_string()),
            _ => {}
        }
    }
}

fn has_data(lines: &[String]) -> bool {
    lines.len() > 1 || lines.iter().any(|line| !line.is_empty())
}

fn line_span(buffer: &str) -> Option<(usize, usize)> {
    let bytes = buffer.as_bytes();
    let end = bytes
        .iter()
        .position(|byte| *byte == b'\n' || *byte == b'\r')?;
    let next = if bytes[end] == b'\r' && bytes.get(end + 1) == Some(&b'\n') {
        end + 2
    } else {
        end + 1
    };
    Some((end, next))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_basic_event_with_crlf() {
        let mut parser = SseParser::new();
        let chunk = "id: 1\r\nevent: state\r\ndata: {\"state\":\"EMPTY\"}\r\n\r\n";
        let msgs = parser.push(chunk).expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id.as_deref(), Some("1"));
        assert_eq!(msgs[0].event.as_deref(), Some("state"));
        assert_eq!(msgs[0].data, vec!["{\"state\":\"EMPTY\"}".to_string()]);
    }

    #[test]
    fn splits_chunks_and_skips_comments() {
        let mut parser = SseParser::new();
        let first = parser.push("id: 2\r\nevent: alert\r\n").expect("sse");
        assert!(first.is_empty());
        let second = parser
            .push(": keep-alive\r\ndata: {}\r\n\r\nid: 3\r\ndata: x\r\n")
            .expect("sse");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].id.as_deref(), Some("2"));
        assert_eq!(second[0].event.as_deref(), Some("alert"));
        let third = parser.push("\r\n").expect("sse");
        assert_eq!(third.len(), 1);
        assert_eq!(third[0].id.as_deref(), Some("3"));
        assert_eq!(third[0].data, vec!["x".to_string()]);
    }

    #[test]
    fn splits_a_crlf_across_chunks() {
        let mut parser = SseParser::new();
        assert!(parser.push("data: z\r").expect("sse").is_empty());
        let msgs = parser.push("\n\r\n").expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].data, vec!["z".to_string()]);
    }

    #[test]
    fn blank_line_of_lf_and_crlf_ends_the_event() {
        let mut parser = SseParser::new();
        let msgs = parser.push("data: q\n\r\n").expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].data, vec!["q".to_string()]);
    }

    #[test]
    fn does_not_merge_events_across_a_blank_line() {
        let mut parser = SseParser::new();
        let msgs = parser
            .push("event: state\r\n\r\ndata: {}\n\n")
            .expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].event, None);
        assert_eq!(msgs[0].data, vec!["{}".to_string()]);
    }

    #[test]
    fn skips_comment_only_blocks_and_keeps_the_id() {
        let mut parser = SseParser::new();
        assert!(parser.push(": keep-alive\n\n").expect("sse").is_empty());
        let msgs = parser.push("id: 4\n\ndata: b\n\n").expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id.as_deref(), Some("4"));
        assert_eq!(msgs[0].data, vec!["b".to_string()]);
    }

    #[test]
    fn strips_one_leading_space_from_a_field() {
        let mut parser = SseParser::new();
        let msgs = parser.push("data:  hi\n\n").expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].data, vec![" hi".to_string()]);
    }

    #[test]
    fn keeps_each_data_line_and_skips_an_empty_one() {
        let mut parser = SseParser::new();
        assert!(parser.push("data:\n\n").expect("sse").is_empty());
        let msgs = parser.push("data: a\ndata: b\n\n").expect("sse");
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].data, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn rejects_an_event_past_the_size_limit() {
        let mut parser = SseParser::new();
        let chunk = format!("data: {}\n\n", "x".repeat(MAX_EVENT_BYTES));
        assert_eq!(parser.push(&chunk), Err(SseTooLarge));
    }
}
