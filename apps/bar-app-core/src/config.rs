use std::fmt;

#[derive(Clone, PartialEq)]
pub struct BarAppConfig {
    pub service_url: String,
    token: String,
    pub client_name: String,
    pub snapshot_seconds: f64,
    pub beep_seconds: f64,
    pub volume: f64,
    pub window_width: u32,
    pub window_height: u32,
}

impl fmt::Debug for BarAppConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BarAppConfig")
            .field("service_url", &self.service_url)
            .field("token", &"[redacted]")
            .field("client_name", &self.client_name)
            .field("snapshot_seconds", &self.snapshot_seconds)
            .field("beep_seconds", &self.beep_seconds)
            .field("volume", &self.volume)
            .field("window_width", &self.window_width)
            .field("window_height", &self.window_height)
            .finish()
    }
}

impl BarAppConfig {
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Config from the first-run settings form. The other fields get their default values.
    pub fn from_setup(
        service_url: &str,
        token: &str,
        client_name: &str,
    ) -> Result<Self, ConfigError> {
        let mut table = toml::Table::new();
        for (key, value) in [
            ("service_url", service_url),
            ("token", token),
            ("client_name", client_name),
        ] {
            let value = value.trim();
            if value.is_empty() {
                return Err(ConfigError::Missing {
                    field: key.to_string(),
                });
            }
            table.insert(key.to_string(), value.into());
        }
        Self::from_table(&table)
    }

    /// The text of `bar-app.toml`. It contains the token.
    pub fn to_toml_string(&self) -> String {
        let fields: [(&str, toml::Value); 8] = [
            ("service_url", self.service_url.as_str().into()),
            ("token", self.token().into()),
            ("client_name", self.client_name.as_str().into()),
            ("snapshot_seconds", self.snapshot_seconds.into()),
            ("beep_seconds", self.beep_seconds.into()),
            ("volume", self.volume.into()),
            ("window_width", self.window_width.into()),
            ("window_height", self.window_height.into()),
        ];
        let table: toml::Table = fields
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect();
        table.to_string()
    }

    pub fn parse(text: &str) -> Result<Self, ConfigError> {
        let table: toml::Table = toml::from_str(text).map_err(|source| ConfigError::Parse {
            message: source.message().to_string(),
        })?;
        Self::from_table(&table)
    }

    fn from_table(table: &toml::Table) -> Result<Self, ConfigError> {
        let service_url = required_string(table, "service_url")?;
        let token = required_string(table, "token")?;
        let client_name = required_string(table, "client_name")?;
        let snapshot_seconds = positive_seconds(
            optional_f64(table, "snapshot_seconds")?.unwrap_or(1.5),
            "snapshot_seconds",
        )?;
        let beep_seconds = positive_seconds(
            optional_f64(table, "beep_seconds")?.unwrap_or(2.0),
            "beep_seconds",
        )?;
        let volume = optional_f64(table, "volume")?.unwrap_or(1.0);
        if !volume.is_finite() || !(0.0..=1.0).contains(&volume) {
            return Err(ConfigError::BadValue {
                field: "volume".to_string(),
            });
        }

        let window_width = optional_u32(table, "window_width")?
            .unwrap_or(900)
            .clamp(400, 4096);
        let window_height = optional_u32(table, "window_height")?
            .unwrap_or(700)
            .clamp(300, 4096);

        Ok(BarAppConfig {
            service_url,
            token,
            client_name,
            snapshot_seconds,
            beep_seconds,
            volume,
            window_width,
            window_height,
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
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Parse { message } => write!(formatter, "config parse error: {message}"),
            ConfigError::Missing { field } => write!(formatter, "missing config field: {field}"),
            ConfigError::BadValue { field } => write!(formatter, "bad config value: {field}"),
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
    let Some(value) = table.get(key) else {
        return Ok(None);
    };
    toml_number(value)
        .map(Some)
        .ok_or_else(|| ConfigError::BadValue {
            field: key.to_string(),
        })
}

fn toml_number(value: &toml::Value) -> Option<f64> {
    if let Some(number) = value.as_float() {
        return Some(number);
    }
    value.as_integer()?.to_string().parse().ok()
}

fn optional_u32(table: &toml::Table, key: &str) -> Result<Option<u32>, ConfigError> {
    table
        .get(key)
        .map(|value| {
            value
                .as_integer()
                .and_then(|int| u32::try_from(int).ok())
                .ok_or_else(|| ConfigError::BadValue {
                    field: key.to_string(),
                })
        })
        .transpose()
}

fn positive_seconds(value: f64, field: &str) -> Result<f64, ConfigError> {
    if value.is_finite() && value > 0.0 {
        Ok(value)
    } else {
        Err(ConfigError::BadValue {
            field: field.to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = r#"
service_url = "http://192.0.2.10:8080"
token = "test-secret-token"
client_name = "bar-pc-1"
"#;

    #[test]
    fn parse_defaults_and_redacts_token_in_debug() {
        let cfg = BarAppConfig::parse(BASE).expect("parse");
        assert_eq!(cfg.service_url, "http://192.0.2.10:8080");
        assert_eq!(cfg.client_name, "bar-pc-1");
        assert_eq!(cfg.snapshot_seconds, 1.5);
        assert_eq!(cfg.beep_seconds, 2.0);
        assert_eq!(cfg.volume, 1.0);
        assert_eq!(cfg.window_width, 900);
        assert_eq!(cfg.window_height, 700);
        assert_eq!(cfg.token(), "test-secret-token");
        let debug = format!("{cfg:?}");
        assert!(!debug.contains("test-secret-token"));
        assert!(debug.contains("[redacted]"));
        assert!(debug.contains("192.0.2.10"));
    }

    #[test]
    fn parse_accepts_integers_and_zero_volume() {
        let text = format!("{BASE}snapshot_seconds = 3\nbeep_seconds = 2\nvolume = 0\n");
        let cfg = BarAppConfig::parse(&text).expect("parse");
        assert_eq!(cfg.snapshot_seconds, 3.0);
        assert_eq!(cfg.beep_seconds, 2.0);
        assert_eq!(cfg.volume, 0.0);
    }

    #[test]
    fn parse_clamps_the_window_size() {
        let text = format!("{BASE}window_width = 100\nwindow_height = 99999\n");
        let cfg = BarAppConfig::parse(&text).expect("parse");
        assert_eq!(cfg.window_width, 400);
        assert_eq!(cfg.window_height, 4096);
    }

    #[test]
    fn parse_rejects_bad_values() {
        for (extra, field) in [
            ("volume = 1.5\n", "volume"),
            ("volume = -0.1\n", "volume"),
            ("volume = nan\n", "volume"),
            ("snapshot_seconds = 0\n", "snapshot_seconds"),
            ("snapshot_seconds = -1\n", "snapshot_seconds"),
            ("snapshot_seconds = nan\n", "snapshot_seconds"),
            ("snapshot_seconds = inf\n", "snapshot_seconds"),
            ("beep_seconds = 0\n", "beep_seconds"),
            ("beep_seconds = inf\n", "beep_seconds"),
            ("snapshot_seconds = \"fast\"\n", "snapshot_seconds"),
            ("window_width = -1\n", "window_width"),
            ("window_height = 1.5\n", "window_height"),
        ] {
            let err = BarAppConfig::parse(&format!("{BASE}{extra}")).unwrap_err();
            assert_eq!(
                err,
                ConfigError::BadValue {
                    field: field.to_string(),
                },
                "{extra}"
            );
        }
    }

    #[test]
    fn to_toml_round_trips_through_parse() {
        let cfg = BarAppConfig::parse(
            r#"
service_url = "http://192.0.2.10:8080"
token = "round-trip-token"
client_name = "bar-setup-pc"
snapshot_seconds = 2
beep_seconds = 3
volume = 0.5
window_width = 800
window_height = 600
"#,
        )
        .expect("parse");
        let text = cfg.to_toml_string();
        let again = BarAppConfig::parse(&text).expect("parse again");
        assert_eq!(cfg, again);
        assert!(text.contains("round-trip-token"));
    }

    #[test]
    fn setup_form_values_with_quotes_and_new_lines_round_trip() {
        let cfg = BarAppConfig::from_setup(
            " http://192.0.2.10:8080 ",
            "tok\"en\\with\nnew line",
            "bar \"pc\"",
        )
        .expect("setup");
        assert_eq!(cfg.service_url, "http://192.0.2.10:8080");
        assert_eq!(cfg.token(), "tok\"en\\with\nnew line");
        assert_eq!(cfg.snapshot_seconds, 1.5);
        assert_eq!(cfg.window_width, 900);
        let again = BarAppConfig::parse(&cfg.to_toml_string()).expect("parse");
        assert_eq!(cfg, again);
    }

    #[test]
    fn setup_form_rejects_an_empty_field() {
        for (url, token, name, field) in [
            ("", "t", "pc", "service_url"),
            ("http://192.0.2.10", "  ", "pc", "token"),
            ("http://192.0.2.10", "t", "", "client_name"),
        ] {
            assert_eq!(
                BarAppConfig::from_setup(url, token, name),
                Err(ConfigError::Missing {
                    field: field.to_string()
                })
            );
        }
    }

    #[test]
    fn parse_rejects_a_missing_field_and_bad_toml() {
        let err = BarAppConfig::parse(
            r#"
service_url = "http://192.0.2.10:8080"
client_name = "bar-pc-1"
"#,
        )
        .unwrap_err();
        assert_eq!(
            err,
            ConfigError::Missing {
                field: "token".to_string(),
            }
        );
        assert!(matches!(
            BarAppConfig::parse("not toml {"),
            Err(ConfigError::Parse { .. })
        ));
    }
}
