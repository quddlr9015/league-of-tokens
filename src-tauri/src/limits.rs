//! How much of each AI subscription's limits is used, as the services report it: Claude (Claude Code's sign-in, Anthropic's
//! usage endpoint), Codex (Codex's sign-in, ChatGPT's usage endpoint) and Antigravity (the agy CLI's usage report).
//! Nothing here goes to the ranking server; the menu bar and the Usage tab show it on this computer only.
//!
//! A service's limits are a list of windows, each { kind, name, group, used, resetsAt }:
//! kind is "session" (a few hours), "week", or "model" (a weekly limit of one model, named in name);
//! group names a group of models that share the window (Antigravity's "Gemini" and "Claude/GPT"); used is 0 to 100;
//! resetsAt is in milliseconds, or null when the window has not started.
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::thread;
use std::time::Duration;

/// The services in the order the menu bar and the Usage tab show them.
pub const SERVICES: [&str; 3] = ["claude", "codex", "antigravity"];

static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .user_agent(concat!("league-of-tokens/", env!("CARGO_PKG_VERSION")))
        .build()
});

/// What asking one service gave.
pub enum Fetched {
    /// { service, plan, windows }.
    Limits(Value),
    /// The service is not signed in here (or its sign-in expired): its limits stop showing.
    Missing,
    /// The service did not answer this time (network, rate limit), or was not asked: the limits seen last keep showing.
    Failed,
}

/// Asks every service at once; Antigravity only when antigravity is set. log_places carries CLAUDE_CONFIG_DIR and
/// CODEX_HOME from the login shell.
pub fn fetch_all(log_places: &BTreeMap<String, String>, antigravity: bool) -> Vec<(&'static str, Fetched)> {
    let place = |name: &str, default: &str| {
        log_places.get(name).map(PathBuf::from).or_else(|| std::env::var_os(name).map(PathBuf::from)).or_else(|| dirs::home_dir().map(|home| home.join(default)))
    };
    let (claude_home, codex_home) = (place("CLAUDE_CONFIG_DIR", ".claude"), place("CODEX_HOME", ".codex"));
    thread::scope(|scope| {
        let claude = scope.spawn(|| claude(claude_home.as_ref()));
        let codex = scope.spawn(|| codex(codex_home.as_ref()));
        let antigravity = scope.spawn(move || if antigravity { self::antigravity() } else { Fetched::Failed });
        let joined = |handle: thread::ScopedJoinHandle<'_, Fetched>| handle.join().unwrap_or(Fetched::Failed);
        vec![("claude", joined(claude)), ("codex", joined(codex)), ("antigravity", joined(antigravity))]
    })
}

fn window(kind: &str, name: Option<&str>, group: Option<&str>, used: f64, resets_at: Option<i64>) -> Value {
    json!({ "kind": kind, "name": name, "group": group, "used": used.clamp(0.0, 100.0), "resetsAt": resets_at })
}

/// An RFC 3339 time in milliseconds; the Unix epoch, which Antigravity gives a window that has not started, is none.
fn time_ms(text: Option<&str>) -> Option<i64> {
    let ms = chrono::DateTime::parse_from_rfc3339(text?).ok()?.timestamp_millis();
    (ms > 0).then_some(ms)
}

/// A request's reply: Missing for a refused sign-in, Failed for anything else that went wrong.
fn get_json(call: ureq::Request) -> Result<Value, Fetched> {
    match call.call() {
        Ok(response) => response.into_json::<Value>().map_err(|_| Fetched::Failed),
        Err(ureq::Error::Status(401 | 403, _)) => Err(Fetched::Missing),
        Err(_) => Err(Fetched::Failed),
    }
}

// ---- Claude ----

/// Claude Code's sign-in: in the keychain on macOS (read with the security tool, which Claude Code writes it with, so
/// no permission prompt shows), else in .credentials.json in its folder. Its claudeAiOauth part, or None.
fn claude_sign_in(home: Option<&PathBuf>) -> Option<Value> {
    let parse = |text: &str| -> Option<Value> {
        let start = text.find('{')?;
        let value: Value = serde_json::from_str(text[start..].trim()).ok()?;
        value["claudeAiOauth"]["accessToken"].is_string().then(|| value["claudeAiOauth"].clone())
    };
    if cfg!(target_os = "macos") {
        // The service can hold more than one item; the one with claudeAiOauth is wanted.
        let user = std::env::var("USER").unwrap_or_default();
        for account in [Some("unknown"), Some(user.as_str()), None] {
            let mut security = Command::new("/usr/bin/security");
            security.args(["find-generic-password", "-s", "Claude Code-credentials", "-w"]);
            if let Some(account) = account {
                security.args(["-a", account]);
            }
            let Ok(output) = security.stderr(Stdio::null()).output() else { continue };
            if let Some(sign_in) = output.status.success().then(|| parse(&String::from_utf8_lossy(&output.stdout))).flatten() {
                return Some(sign_in);
            }
        }
    }
    parse(&std::fs::read_to_string(home?.join(".credentials.json")).ok()?)
}

/// "Max 20x" from the subscription type "max" and the tier "default_claude_max_20x"; "Pro", "Team" and so on.
fn claude_plan(sign_in: &Value) -> Option<String> {
    let kind = sign_in["subscriptionType"].as_str()?;
    let tier = sign_in["rateLimitTier"].as_str().unwrap_or_default();
    let size = ["20x", "5x"].into_iter().find(|size| tier.ends_with(size));
    Some(match size {
        Some(size) => format!("{} {size}", capitalized(kind)),
        None => capitalized(kind),
    })
}

fn capitalized(word: &str) -> String {
    let mut letters = word.chars();
    letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default()
}

fn claude(home: Option<&PathBuf>) -> Fetched {
    let Some(sign_in) = claude_sign_in(home) else { return Fetched::Missing };
    let token = sign_in["accessToken"].as_str().unwrap_or_default();
    let call = AGENT.get("https://api.anthropic.com/api/oauth/usage").set("authorization", &format!("Bearer {token}")).set("anthropic-beta", "oauth-2025-04-20");
    let usage = match get_json(call) {
        Ok(usage) => usage,
        Err(fetched) => return fetched,
    };
    let mut windows = Vec::new();
    let mut add = |kind: &str, name: Option<&str>, part: &Value| {
        if let Some(used) = part["utilization"].as_f64() {
            windows.push(window(kind, name, None, used, time_ms(part["resets_at"].as_str())));
        }
    };
    add("session", None, &usage["five_hour"]);
    add("week", None, &usage["seven_day"]);
    add("model", Some("Opus"), &usage["seven_day_opus"]);
    add("model", Some("Sonnet"), &usage["seven_day_sonnet"]);
    // Newer per-model weekly limits come in a list instead.
    for limit in usage["limits"].as_array().into_iter().flatten() {
        let name = limit["scope"]["model"]["display_name"].as_str().map(str::trim).filter(|name| !name.is_empty());
        let known = windows.iter().any(|known| known["name"].as_str() == name);
        if let (Some(name), Some(used), false) = (name, limit["percent"].as_f64(), known) {
            windows.push(window("model", Some(name), None, used, time_ms(limit["resets_at"].as_str())));
        }
    }
    if windows.is_empty() {
        return Fetched::Missing;
    }
    Fetched::Limits(json!({ "service": "claude", "plan": claude_plan(&sign_in), "windows": windows }))
}

// ---- Codex ----

fn codex(home: Option<&PathBuf>) -> Fetched {
    let Some(auth) = home.and_then(|home| std::fs::read_to_string(home.join("auth.json")).ok()).and_then(|text| serde_json::from_str::<Value>(&text).ok()) else {
        return Fetched::Missing;
    };
    // Signed in with an API key instead of ChatGPT: no subscription limits.
    let (Some(token), Some(account)) = (auth["tokens"]["access_token"].as_str(), auth["tokens"]["account_id"].as_str()) else { return Fetched::Missing };
    let call = AGENT.get("https://chatgpt.com/backend-api/wham/usage").set("authorization", &format!("Bearer {token}")).set("chatgpt-account-id", account);
    let usage = match get_json(call) {
        Ok(usage) => usage,
        Err(fetched) => return fetched,
    };
    let windows: Vec<Value> = ["primary_window", "secondary_window"]
        .iter()
        .filter_map(|key| {
            let part = &usage["rate_limit"][key];
            let used = part["used_percent"].as_f64()?;
            // Five hours, or a week; a window under a day is the short one.
            let kind = if part["limit_window_seconds"].as_i64().unwrap_or(0) < 24 * 60 * 60 { "session" } else { "week" };
            Some(window(kind, None, None, used, part["reset_at"].as_i64().map(|seconds| seconds * 1000)))
        })
        .collect();
    if windows.is_empty() {
        return Fetched::Missing;
    }
    let plan = usage["plan_type"].as_str().map(|plan| match plan {
        "prolite" => "Pro Lite".to_string(),
        other => capitalized(other),
    });
    Fetched::Limits(json!({ "service": "codex", "plan": plan, "windows": windows }))
}

// ---- Antigravity ----

/// The agy CLI: where ANTIGRAVITY_CLI_PATH says, on the PATH, or where its installer and Homebrew put it.
fn agy_program() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ANTIGRAVITY_CLI_PATH") {
        return Some(PathBuf::from(path)).filter(|path| path.is_file());
    }
    let name = if cfg!(windows) { "agy.exe" } else { "agy" };
    let on_path = std::env::var_os("PATH").map(|list| std::env::split_paths(&list).map(|folder| folder.join(name)).collect::<Vec<_>>()).unwrap_or_default();
    let installed = dirs::home_dir().map(|home| home.join(".local/bin").join(name));
    let homebrew = [PathBuf::from("/opt/homebrew/bin/agy"), PathBuf::from("/usr/local/bin/agy")];
    on_path.into_iter().chain(installed).chain(homebrew).find(|path| path.is_file())
}

/// Runs agy's usage report (agy 1.1.11 and later), which asks Google without starting a model, and reads its groups.
/// agy is kept from updating itself and, signed out, from opening a browser to sign in: its BROWSER and the open
/// commands it would find on the PATH fail.
fn antigravity() -> Fetched {
    const LIMIT: Duration = Duration::from_secs(90);
    let Some(program) = agy_program() else { return Fetched::Missing };
    let mut agy = Command::new(program);
    agy.args(["-p", "/usage", "--output-format", "json"])
        .current_dir(std::env::temp_dir())
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("BROWSER", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    if let Some(guard) = open_guard() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let joined = std::env::join_paths(std::iter::once(guard).chain(std::env::split_paths(&path))).unwrap_or(path);
        agy.env("PATH", joined);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        agy.creation_flags(0x0800_0000);
    }
    let Ok(mut child) = agy.spawn() else { return Fetched::Failed };
    let started = std::time::Instant::now();
    while matches!(child.try_wait(), Ok(None)) && started.elapsed() < LIMIT {
        thread::sleep(Duration::from_millis(200));
    }
    let _ = child.kill();
    let Ok(output) = child.wait_with_output() else { return Fetched::Failed };
    let Ok(report) = serde_json::from_slice::<Value>(&output.stdout) else { return Fetched::Failed };
    if report["status"].as_str() != Some("SUCCESS") {
        return Fetched::Missing;
    }
    let mut windows = Vec::new();
    for group in report["command"]["data"]["groups"].as_array().into_iter().flatten() {
        let name = match group["name"].as_str().unwrap_or_default() {
            "Gemini Models" => "Gemini",
            "Claude and GPT models" => "Claude/GPT",
            other => other,
        };
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let kind = if bucket["window"].as_str() == Some("weekly") { "week" } else { "session" };
            // A spent window leaves remaining_fraction out.
            let remaining = bucket["remaining_fraction"].as_f64().unwrap_or(0.0);
            windows.push(window(kind, None, Some(name), (1.0 - remaining) * 100.0, time_ms(bucket["reset_time"].as_str())));
        }
    }
    if windows.is_empty() {
        return Fetched::Missing;
    }
    Fetched::Limits(json!({ "service": "antigravity", "plan": null, "windows": windows }))
}

/// A folder with open and xdg-open commands that only fail, put first on agy's PATH.
#[cfg(unix)]
fn open_guard() -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let folder = crate::store::data_dir().join("agy-guard");
    std::fs::create_dir_all(&folder).ok()?;
    for name in ["open", "xdg-open"] {
        let path = folder.join(name);
        if !path.exists() {
            std::fs::write(&path, "#!/bin/sh\nexit 1\n").ok()?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).ok()?;
        }
    }
    Some(folder)
}

pub fn name(service: &str) -> &'static str {
    match service {
        "claude" => "Claude",
        "codex" => "Codex",
        _ => "Antigravity",
    }
}

/// The window a service is closest to running out of, which the menu bar shows: the most used one, the first of equals
/// (as the panel's fullest picks it).
pub fn fullest(limits: &Value) -> Option<&Value> {
    let used = |window: &Value| window["used"].as_f64().unwrap_or(0.0);
    limits["windows"].as_array()?.iter().fold(None, |top: Option<&Value>, window| match top {
        Some(top) if used(window) <= used(top) => Some(top),
        _ => Some(window),
    })
}
