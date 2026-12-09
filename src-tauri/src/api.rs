//! One JSON request to the ranking server (the same server the herdr mod uses).
use serde_json::{json, Value};
use std::io::Read;
use std::sync::LazyLock;
use std::time::Duration;

pub const API_ORIGIN: &str = "https://herdr-rank-api.kohanacloud.com";

static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(30))
        .user_agent("LeagueOfTokens")
        .build()
});

/// A refused or failed request: the server's status (0 when it was not reached), error code and message.
#[derive(Debug)]
pub struct ApiError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl From<ApiError> for String {
    fn from(failure: ApiError) -> String {
        failure.message
    }
}

pub fn request(method: &str, path: &str, token: Option<&str>, body: Option<Value>) -> Result<Value, ApiError> {
    let mut call = AGENT.request(method, &format!("{API_ORIGIN}{path}")).set("accept", "application/json");
    if let Some(token) = token {
        call = call.set("authorization", &format!("Bearer {token}"));
    }
    let reply = match body {
        Some(body) => call.send_json(body),
        None => call.call(),
    };
    match reply {
        Ok(response) => Ok(response.into_json::<Value>().unwrap_or_else(|_| json!({}))),
        Err(ureq::Error::Status(status, response)) => {
            let data = response.into_json::<Value>().unwrap_or_else(|_| json!({}));
            Err(ApiError {
                status,
                code: data["error"].as_str().unwrap_or("http_error").to_string(),
                message: data["message"].as_str().map(String::from).unwrap_or_else(|| format!("HTTP {status}")),
            })
        }
        Err(failure) => Err(ApiError { status: 0, code: "network".into(), message: failure.to_string() }),
    }
}

/// Where profile pictures come from: GitHub's and Google's picture servers, and this server's uploads.
fn picture_host(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    host == API_ORIGIN.trim_start_matches("https://") || host.ends_with(".githubusercontent.com") || host.ends_with(".googleusercontent.com")
}

/// A picture as a data URL, or None when it is not from a picture server (picture_host), not an image, or over 256 KB.
pub fn fetch_picture(url: &str) -> Option<String> {
    use base64::Engine;
    const MAX_BYTES: u64 = 256 * 1024;
    if !picture_host(url) {
        return None;
    }
    let response = AGENT.get(url).call().ok()?;
    let kind = response.header("content-type").unwrap_or_default().split(';').next().unwrap_or_default().trim().to_string();
    if !kind.starts_with("image/") {
        return None;
    }
    let mut bytes = Vec::new();
    response.into_reader().take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    Some(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// A query value or path part, escaped as encodeURIComponent does.
pub fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => (byte as char).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

/// name=value pairs joined into a query string.
pub fn query(pairs: &[(&str, String)]) -> String {
    pairs.iter().map(|(name, value)| format!("{name}={}", encode(value))).collect::<Vec<_>>().join("&")
}
