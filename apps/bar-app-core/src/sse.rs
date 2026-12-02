#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseMessage {
    pub id: Option<String>,
    pub event: Option<String>,
    pub data: Vec<String>,
}

#[derive(Debug, Default)]
pub struct SseParser {
    buffer: String,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> Vec<SseMessage> {
        self.buffer.push_str(chunk);
        let mut out = Vec::new();
        while let Some(split) = find_event_boundary(&self.buffer) {
            let (raw, rest) = self.buffer.split_at(split);
            let event_text = raw.trim_end_matches(['\r', '\n']);
            if !event_text.is_empty() {
                out.push(parse_one_event(event_text));
            }
            self.buffer = rest.to_string();
        }
        out
    }
}

fn find_event_boundary(buf: &str) -> Option<usize> {
    buf.find("\n\n")
        .map(|i| i + 2)
        .or_else(|| buf.find("\r\n\r\n").map(|i| i + 4))
}

fn parse_one_event(block: &str) -> SseMessage {
    let mut id = None;
    let mut event = None;
    let mut data = Vec::new();
    let normalized = block.replace("\r\n", "\n");
    for line in normalized.lines() {
        if line.is_empty() {
            continue;
        }
        if let Some(comment) = line.strip_prefix(':') {
            let _ = comment;
            continue;
        }
        if let Some(value) = line.strip_prefix("id:") {
            id = Some(value.trim_start().to_string());
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            event = Some(value.trim_start().to_string());
            continue;
        }
        if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start().to_string());
        }
    }
    SseMessage { id, event, data }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_basic_event_with_crlf() {
        let mut p = SseParser::new();
        let chunk = "id: 1\r\nevent: state\r\ndata: {\"state\":\"EMPTY\"}\r\n\r\n";
        let msgs = p.push(chunk);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id.as_deref(), Some("1"));
        assert_eq!(msgs[0].event.as_deref(), Some("state"));
        assert_eq!(msgs[0].data, vec!["{\"state\":\"EMPTY\"}".to_string()]);
    }

    #[test]
    fn splits_chunks_and_skips_comments() {
        let mut p = SseParser::new();
        let a = p.push("id: 2\r\nevent: alert\r\n");
        assert!(a.is_empty());
        let b = p.push(": keep-alive\r\ndata: {}\r\n\r\nid: 3\r\ndata: x\r\n");
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].id.as_deref(), Some("2"));
        let c = p.push("\r\n");
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].id.as_deref(), Some("3"));
        assert_eq!(c[0].data, vec!["x".to_string()]);
    }
}
