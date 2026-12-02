use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FeedbackAction {
    Coming,
    NotImportant,
    FalseAlert,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FeedbackBody {
    pub action: FeedbackAction,
    pub client: String,
    pub at: String,
}

impl FeedbackBody {
    pub fn to_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/fixtures/client-api")
            .join(name);
        fs::read_to_string(path).expect("fixture")
    }

    #[test]
    fn body_matches_contract_fixtures() {
        for (name, action) in [
            ("feedback-coming.json", FeedbackAction::Coming),
            ("feedback-not-important.json", FeedbackAction::NotImportant),
            ("feedback-false-alert.json", FeedbackAction::FalseAlert),
        ] {
            let expected: serde_json::Value =
                serde_json::from_str(&fixture(name)).expect("fixture json");
            let body = FeedbackBody {
                action,
                client: expected["client"].as_str().unwrap().to_string(),
                at: expected["at"].as_str().unwrap().to_string(),
            };
            let got: serde_json::Value =
                serde_json::from_str(&body.to_json().expect("json")).expect("parse");
            assert_eq!(got, expected, "{name}");
        }
    }
}
