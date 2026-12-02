use std::fmt;
use std::str::FromStr;

#[derive(Clone, PartialEq)]
pub struct BarAppConfig {
    pub service_url: String,
    token: String,
    pub client_name: String,
    pub snapshot_seconds: f64,
    pub beep_seconds: f64,
    pub volume: f64,
}

impl fmt::Debug for BarAppConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BarAppConfig")
            .field("service_url", &self.service_url)
            .field("token", &"[redacted]")
            .field("client_name", &self.client_name)
            .field("snapshot_seconds", &self.snapshot_seconds)
            .field("beep_seconds", &self.beep_seconds)
            .field("volume", &self.volume)
            .finish()
    }
}

impl BarAppConfig {
    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn parse(text: &str) -> Result<Self, ConfigError> {
        let table: toml::Table = toml::from_str(text).map_err(|source| ConfigError::Parse {
            message: source.message().to_string(),
        })?;

        let service_url = required_string(&table, "service_url")?;
        let token = required_string(&table, "token")?;
        let client_name = required_string(&table, "client_name")?;

        let snapshot_seconds = optional_f64(&table, "snapshot_seconds")?.unwrap_or(1.5);
        let beep_seconds = optional_f64(&table, "beep_seconds")?.unwrap_or(2.0);
        let volume = optional_f64(&table, "volume")?.unwrap_or(1.0);

        if snapshot_seconds <= 0.0 {
            return Err(ConfigError::BadValue {
                field: "snapshot_seconds".to_string(),
            });
        }
        if beep_seconds <= 0.0 {
            return Err(ConfigError::BadValue {
                field: "beep_seconds".to_string(),
            });
        }
        if !(0.0..=1.0).contains(&volume) {
            return Err(ConfigError::BadValue {
                field: "volume".to_string(),
            });
        }

        Ok(BarAppConfig {
            service_url,
            token,
            client_name,
            snapshot_seconds,
            beep_seconds,
            volume,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    Parse { message: String },
    Missing { field: String },
    BadValue { field: String },
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Parse { message } => write!(f, "config parse error: {message}"),
            ConfigError::Missing { field } => write!(f, "missing config field: {field}"),
            ConfigError::BadValue { field } => write!(f, "bad config value: {field}"),
        }
    }
}

fn required_string(table: &toml::Table, key: &str) -> Result<String, ConfigError> {
    let value = table.get(key).ok_or_else(|| ConfigError::Missing {
        field: key.to_string(),
    })?;
    value
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| ConfigError::BadValue {
            field: key.to_string(),
        })
}

fn optional_f64(table: &toml::Table, key: &str) -> Result<Option<f64>, ConfigError> {
    match table.get(key) {
        None => Ok(None),
        Some(value) => match value {
            toml::Value::Float(n) => Ok(Some(*n)),
            toml::Value::Integer(n) => {
                f64::from_str(&n.to_string())
                    .map(Some)
                    .map_err(|_| ConfigError::BadValue {
                        field: key.to_string(),
                    })
            }
            _ => Err(ConfigError::BadValue {
                field: key.to_string(),
            }),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_defaults_and_redacts_token_in_debug() {
        let text = r#"
service_url = "http://192.0.2.10:8080"
token = "test-secret-token"
client_name = "bar-pc-1"
"#;
        let cfg = BarAppConfig::parse(text).expect("parse");
        assert_eq!(cfg.snapshot_seconds, 1.5);
        assert_eq!(cfg.beep_seconds, 2.0);
        assert_eq!(cfg.volume, 1.0);
        assert_eq!(cfg.token(), "test-secret-token");
        let debug = format!("{cfg:?}");
        assert!(!debug.contains("test-secret-token"));
        assert!(debug.contains("[redacted]"));
    }

    #[test]
    fn parse_rejects_bad_volume() {
        let text = r#"
service_url = "http://192.0.2.10:8080"
token = "t"
client_name = "bar"
volume = 1.5
"#;
        let err = BarAppConfig::parse(text).unwrap_err();
        assert_eq!(
            err,
            ConfigError::BadValue {
                field: "volume".to_string(),
            }
        );
    }
}
