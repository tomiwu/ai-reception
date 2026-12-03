//! Log file limits and secret redaction (no I/O).

pub const LOG_MAX_BYTES: u64 = 1_048_576;
pub const LOG_KEEP_FILES: usize = 3;

/// Remove secret substrings from one log line before it is written.
pub fn redact_secrets(mut line: String, secrets: &[&str]) -> String {
    for secret in secrets {
        if secret.len() >= 4 {
            line = line.replace(secret, "[redacted]");
        }
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_removes_token_substrings() {
        let out = redact_secrets(
            "connect token=abc-secret-xyz ok".to_string(),
            &["abc-secret-xyz"],
        );
        assert!(!out.contains("abc-secret-xyz"));
        assert!(out.contains("[redacted]"));
    }

    #[test]
    fn redact_skips_short_secrets() {
        let line = "tok=ab".to_string();
        assert_eq!(redact_secrets(line.clone(), &["ab"]), line);
    }
}
