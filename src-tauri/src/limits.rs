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
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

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
    /// The service is not signed in here: its limits stop showing.
    Missing,
    /// The service did not answer this time (network, rate limit), or was not asked: the limits seen last keep showing.
    Failed,
    /// The service said to wait this many seconds before asking again (HTTP 429); otherwise as Failed.
    Busy(i64),
    /// The sign-in here ran out; its tool renews it the next time it runs. The limits seen last keep showing, with that said.
    Expired,
    /// The service is signed in, but keeps its sign-in where this app does not read it: the panel says so instead.
    Unreadable,
}

/// Asks every service at once, except those waiting (Fetched::Busy); Antigravity only when antigravity is set.
/// log_places carries CLAUDE_CONFIG_DIR and CODEX_HOME from the login shell.
pub fn fetch_all(log_places: &BTreeMap<String, String>, antigravity: bool, waiting: &[&str]) -> Vec<(&'static str, Fetched)> {
    let place = |name: &str, default: &str| {
        log_places.get(name).map(PathBuf::from).or_else(|| std::env::var_os(name).map(PathBuf::from)).or_else(|| dirs::home_dir().map(|home| home.join(default)))
    };
    let (claude_home, codex_home) = (place("CLAUDE_CONFIG_DIR", ".claude"), place("CODEX_HOME", ".codex"));
    let custom_claude_home = log_places.contains_key("CLAUDE_CONFIG_DIR") || std::env::var_os("CLAUDE_CONFIG_DIR").is_some();
    thread::scope(|scope| {
        let claude = scope.spawn(|| if waiting.contains(&"claude") { Fetched::Failed } else { claude(claude_home.as_ref(), custom_claude_home) });
        let codex = scope.spawn(|| if waiting.contains(&"codex") { Fetched::Failed } else { codex(codex_home.as_ref()) });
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

/// How long a 429 asks to wait, in seconds: at least a minute, at most an hour, five minutes when it does not say.
fn wait_of(retry_after: Option<&str>) -> i64 {
    retry_after.and_then(|seconds| seconds.trim().parse::<i64>().ok()).unwrap_or(5 * 60).clamp(60, 60 * 60)
}

/// A request's reply: Missing for a refused sign-in, Failed for anything else that went wrong.
fn get_json(call: ureq::Request) -> Result<Value, Fetched> {
    match call.call() {
        Ok(response) => response.into_json::<Value>().map_err(|_| Fetched::Failed),
        Err(ureq::Error::Status(401, _)) => Err(Fetched::Expired),
        Err(ureq::Error::Status(403, _)) => Err(Fetched::Missing),
        Err(ureq::Error::Status(429, response)) => Err(Fetched::Busy(wait_of(response.header("retry-after")))),
        Err(_) => Err(Fetched::Failed),
    }
}

// ---- Claude ----

/// Claude Code's sign-in: in the keychain on macOS (read with the security tool, which Claude Code writes it with, so
/// no permission prompt shows), or in .credentials.json in its folder, where it goes when the keychain is locked (over
/// SSH, say). Old ones stay behind, so the one that runs out last is used. Its claudeAiOauth part, or None.
/// With CLAUDE_CONFIG_DIR set, Claude Code names the keychain item after that folder (keychain_services).
fn claude_sign_in(home: Option<&PathBuf>, custom_home: bool) -> Option<Value> {
    let mut sign_ins = Vec::new();
    if cfg!(target_os = "macos") {
        // The service can hold more than one item; the one with claudeAiOauth is wanted.
        let user = std::env::var("USER").unwrap_or_default();
        for service in keychain_services(home.filter(|_| custom_home)) {
            sign_ins = keychain_sign_ins(&service, &user);
            if !sign_ins.is_empty() {
                break;
            }
        }
    }
    sign_ins.extend(home.and_then(|home| std::fs::read_to_string(home.join(".credentials.json")).ok()).and_then(|text| claude_oauth(&text)));
    // A folder that only a shell alias names (CLAUDE_CONFIG_DIR=~/.claude-work claude) has its sign-in under its own name.
    if sign_ins.is_empty() {
        let user = std::env::var("USER").unwrap_or_default();
        for folder in lot_engine::scan::claude_folders() {
            if cfg!(target_os = "macos") {
                sign_ins.extend(keychain_sign_ins(&folder_service(&folder), &user));
            }
            sign_ins.extend(std::fs::read_to_string(folder.join(".credentials.json")).ok().and_then(|text| claude_oauth(&text)));
        }
    }
    newest(sign_ins)
}

/// The sign-ins in one keychain service, whichever account they are under.
fn keychain_sign_ins(service: &str, user: &str) -> Vec<Value> {
    let read = |account: Option<&str>| {
        let mut security = Command::new("/usr/bin/security");
        security.args(["find-generic-password", "-s", service, "-w"]);
        if let Some(account) = account {
            security.args(["-a", account]);
        }
        let output = security.stderr(Stdio::null()).output().ok()?;
        output.status.success().then(|| claude_oauth(&String::from_utf8_lossy(&output.stdout))).flatten()
    };
    [Some("unknown"), Some(user), None].into_iter().filter_map(read).collect()
}

/// The sign-in that runs out last, the first of equals; one without an end never runs out.
fn newest(sign_ins: Vec<Value>) -> Option<Value> {
    sign_ins.into_iter().rev().max_by_key(|sign_in| sign_in["expiresAt"].as_i64().unwrap_or(i64::MAX))
}

/// The keychain items to look in: for a CLAUDE_CONFIG_DIR folder, "Claude Code-credentials-" and the first 8 hex digits
/// of the folder's SHA-256 first, then the plain one.
fn keychain_services(custom_home: Option<&PathBuf>) -> Vec<String> {
    custom_home.map(|home| folder_service(home)).into_iter().chain(["Claude Code-credentials".to_string()]).collect()
}

fn folder_service(folder: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(folder.to_string_lossy().as_bytes());
    let short: String = digest.iter().take(4).map(|byte| format!("{byte:02x}")).collect();
    format!("Claude Code-credentials-{short}")
}

/// The claudeAiOauth part of the stored sign-in. `security -w` prints the item in hex when it holds any non-ASCII
/// character (a name in Korean, say), so hex is decoded first.
fn claude_oauth(text: &str) -> Option<Value> {
    let text = text.trim();
    let decoded = from_hex(text);
    let text = decoded.as_deref().unwrap_or(text);
    let start = text.find('{')?;
    let value: Value = serde_json::from_str(text[start..].trim()).ok()?;
    value["claudeAiOauth"]["accessToken"].is_string().then(|| value["claudeAiOauth"].clone())
}

fn from_hex(text: &str) -> Option<String> {
    if text.is_empty() || text.len() % 2 != 0 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let bytes: Option<Vec<u8>> = (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).ok()).collect();
    String::from_utf8(bytes?).ok()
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

/// The limits in a reply of the usage endpoint.
fn claude_windows(usage: &Value) -> Vec<Value> {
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
    // Newer replies list every limit instead: the shared ones by kind, the per-model ones by name.
    for (listed, kind) in [("session", "session"), ("weekly_all", "week")] {
        let limit = usage["limits"].as_array().into_iter().flatten().find(|limit| limit["kind"] == listed);
        let known = windows.iter().any(|known: &Value| known["kind"] == kind);
        if let (Some(limit), false) = (limit, known) {
            if let Some(used) = limit["percent"].as_f64() {
                windows.push(window(kind, None, None, used, time_ms(limit["resets_at"].as_str())));
            }
        }
    }
    for limit in usage["limits"].as_array().into_iter().flatten() {
        let name = limit["scope"]["model"]["display_name"].as_str().map(str::trim).filter(|name| !name.is_empty());
        let known = windows.iter().any(|known| known["name"].as_str() == name);
        if let (Some(name), Some(used), false) = (name, limit["percent"].as_f64(), known) {
            windows.push(window("model", Some(name), None, used, time_ms(limit["resets_at"].as_str())));
        }
    }
    windows
}

fn claude(home: Option<&PathBuf>, custom_home: bool) -> Fetched {
    let Some(mut sign_in) = claude_sign_in(home, custom_home) else { return Fetched::Missing };
    let ran_out = |sign_in: &Value| sign_in["expiresAt"].as_i64().is_some_and(|at| at <= chrono::Utc::now().timestamp_millis());
    // Claude Code renews its sign-in only while it runs, so it is run once for that.
    if ran_out(&sign_in) {
        let renewed = renewal_due() && claude_program().is_some_and(|program| renew_claude_sign_in(&program, home.filter(|_| custom_home), RENEWAL_WAIT));
        match claude_sign_in(home, custom_home).filter(|found| renewed && !ran_out(found)) {
            Some(found) => sign_in = found,
            None => return Fetched::Expired,
        }
    }
    let token = sign_in["accessToken"].as_str().unwrap_or_default();
    let call = AGENT.get("https://api.anthropic.com/api/oauth/usage").set("authorization", &format!("Bearer {token}")).set("anthropic-beta", "oauth-2025-04-20");
    let usage = match get_json(call) {
        Ok(usage) => usage,
        Err(fetched) => return fetched,
    };
    let windows = claude_windows(&usage);
    if windows.is_empty() {
        return Fetched::Missing;
    }
    Fetched::Limits(json!({ "service": "claude", "plan": claude_plan(&sign_in), "windows": windows }))
}

/// How long Claude Code is waited for while it renews its sign-in, and how often it is run for that at most.
const RENEWAL_WAIT: Duration = Duration::from_secs(15);
const RENEWAL_EVERY: Duration = Duration::from_secs(60 * 60);

fn renewal_due() -> bool {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let due = last.is_none_or(|at| at.elapsed() >= RENEWAL_EVERY);
    if due {
        *last = Some(Instant::now());
    }
    due
}

/// The claude CLI: on the PATH, or where its installers and Homebrew put it.
fn claude_program() -> Option<PathBuf> {
    program(if cfg!(windows) { "claude.exe" } else { "claude" }, &[".local/bin", ".claude/local"])
}

/// Runs `claude auth status`, which starts no model and, when the sign-in ran out, renews and stores it as any run of
/// Claude Code does. folder is its CLAUDE_CONFIG_DIR, when set. Whether it ended in time: it is never stopped, as a
/// sign-in renewed but not yet stored would be lost.
fn renew_claude_sign_in(program: &Path, folder: Option<&PathBuf>, wait: Duration) -> bool {
    let mut claude = Command::new(program);
    claude.args(["auth", "status", "--json"]).current_dir(std::env::temp_dir()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(folder) = folder {
        claude.env("CLAUDE_CONFIG_DIR", folder);
    }
    // Installed with npm, it is a script that looks for node on the PATH, which an app started from the Finder lacks.
    #[cfg(unix)]
    {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let beside = program.parent().map(Path::to_path_buf).into_iter().chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
        claude.env("PATH", std::env::join_paths(std::env::split_paths(&path).chain(beside)).unwrap_or(path));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        claude.creation_flags(0x0800_0000);
    }
    let Ok(mut child) = claude.spawn() else { return false };
    let started = Instant::now();
    while started.elapsed() < wait {
        if !matches!(child.try_wait(), Ok(None)) {
            return true;
        }
        thread::sleep(Duration::from_millis(100));
    }
    thread::spawn(move || child.wait());
    false
}

// ---- Codex ----

fn codex(home: Option<&PathBuf>) -> Fetched {
    let Some(auth) = home.and_then(|home| std::fs::read_to_string(home.join("auth.json")).ok()).and_then(|text| serde_json::from_str::<Value>(&text).ok()) else {
        return if home.is_some_and(|home| codex_signed_in_elsewhere(home)) { Fetched::Unreadable } else { Fetched::Missing };
    };
    // Signed in with an API key instead of ChatGPT: no subscription limits.
    let (Some(token), Some(account)) = (auth["tokens"]["access_token"].as_str(), auth["tokens"]["account_id"].as_str()) else { return Fetched::Missing };
    // Codex renews its sign-in only while it runs.
    if jwt_expires_at(token).is_some_and(|at| at <= chrono::Utc::now().timestamp()) {
        return Fetched::Expired;
    }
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

/// Whether Codex keeps its sign-in in the keychain or its encrypted store (cli_auth_credentials_store in config.toml)
/// rather than auth.json. Reading its keychain item would ask the person for access, so it is only noticed: on macOS by
/// the item's presence (no password is read), elsewhere by the setting alone.
fn codex_signed_in_elsewhere(home: &PathBuf) -> bool {
    let Some(store) = std::fs::read_to_string(home.join("config.toml")).ok().and_then(|config| codex_auth_store(&config)) else { return false };
    if store == "file" {
        return false;
    }
    if cfg!(target_os = "macos") && store != "encrypted" {
        let found = Command::new("/usr/bin/security").args(["find-generic-password", "-s", "Codex Auth"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
        return found.is_ok_and(|status| status.success());
    }
    true
}

/// cli_auth_credentials_store from the top of Codex's config.toml (before any [table]).
fn codex_auth_store(config: &str) -> Option<String> {
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            return None;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        if key.trim() == "cli_auth_credentials_store" {
            let value = value.split('#').next().unwrap_or_default().trim().trim_matches(|c| c == '"' || c == '\'');
            return Some(value.to_string());
        }
    }
    None
}

/// A JWT's exp claim, in seconds.
fn jwt_expires_at(token: &str) -> Option<i64> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()?["exp"].as_i64()
}

// ---- Antigravity ----

/// Whether agy's error says its account cannot be used until someone signs in or verifies it; other errors (the
/// network, Google's servers) are passing, and the limits seen last keep showing.
fn agy_signed_out(error: &str) -> bool {
    let error = error.to_lowercase();
    ["sign in", "signing in", "sign-in", "log in", "login", "not eligible", "verify your account", "unauthenticated", "credentials"].iter().any(|word| error.contains(word))
}

/// A command line tool: on the PATH, in one of the folders at home given, or where Homebrew puts it.
fn program(name: &str, at_home: &[&str]) -> Option<PathBuf> {
    let on_path = std::env::var_os("PATH").map(|list| std::env::split_paths(&list).collect::<Vec<_>>()).unwrap_or_default();
    let installed = dirs::home_dir().into_iter().flat_map(|home| at_home.iter().map(move |folder| home.join(folder)));
    let homebrew = ["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from);
    on_path.into_iter().chain(installed).chain(homebrew).map(|folder| folder.join(name)).find(|path| path.is_file())
}

/// The agy CLI: where ANTIGRAVITY_CLI_PATH says, on the PATH, or where its installer and Homebrew put it.
fn agy_program() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ANTIGRAVITY_CLI_PATH") {
        return Some(PathBuf::from(path)).filter(|path| path.is_file());
    }
    program(if cfg!(windows) { "agy.exe" } else { "agy" }, &[".local/bin"])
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
    let started = Instant::now();
    while matches!(child.try_wait(), Ok(None)) && started.elapsed() < LIMIT {
        thread::sleep(Duration::from_millis(200));
    }
    let _ = child.kill();
    let Ok(output) = child.wait_with_output() else { return Fetched::Failed };
    let Ok(report) = serde_json::from_slice::<Value>(&output.stdout) else { return Fetched::Failed };
    if report["status"].as_str() != Some("SUCCESS") {
        return if agy_signed_out(report["error"].as_str().unwrap_or_default()) { Fetched::Missing } else { Fetched::Failed };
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

/// The limits to show for a service after asking it at now, and the note the panel shows when there are none. last is
/// what was shown before; asked is false for a service left out this time. Each keeps when it was read (at), so old numbers are never shown as new ones, and whether
/// only its tool's next run can renew them (expired).
pub fn shown(service: &'static str, fetched: Fetched, last: Option<&Value>, note: Option<&'static str>, asked: bool, now: i64) -> (Option<Value>, Option<&'static str>) {
    let kept = |expired: bool| {
        last.map(|last| {
            let mut limits = aged(last, now);
            limits["expired"] = json!(expired);
            limits
        })
    };
    // Asked and not answered, with nothing from before: said, as a subscription that shows nowhere looks like a fault.
    let waiting = match (service, &fetched) {
        (_, Fetched::Failed) if !asked => None,
        ("claude", _) => Some("claude-waiting"),
        ("codex", _) => Some("codex-waiting"),
        _ => None,
    };
    match fetched {
        Fetched::Limits(mut found) => {
            found["at"] = json!(now);
            (Some(found), None)
        }
        Fetched::Missing => (None, None),
        // Not asked or no answer: what was known of the sign-in still holds.
        Fetched::Failed | Fetched::Busy(_) => (kept(last.is_some_and(|last| last["expired"] == true)), note.or(waiting).filter(|_| last.is_none())),
        Fetched::Expired => (kept(true), Some(if service == "claude" { "claude-expired" } else { "codex-expired" }).filter(|_| last.is_none())),
        Fetched::Unreadable => (None, Some(service)),
    }
}

/// A service's limits as saved earlier, at now: a window whose reset has passed starts over.
pub fn aged(limits: &Value, now: i64) -> Value {
    let mut limits = limits.clone();
    for window in limits["windows"].as_array_mut().into_iter().flatten() {
        if window["resetsAt"].as_i64().is_some_and(|at| at <= now) {
            window["used"] = json!(0.0);
            window["resetsAt"] = Value::Null;
        }
    }
    limits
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_sign_in_security_prints_in_hex() {
        let stored = r#"{"claudeAiOauth":{"accessToken":"token","subscriptionType":"max"},"mcpOAuth":{"서버":{}}}"#;
        let hex: String = stored.bytes().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(claude_oauth(&format!("{hex}\n")).unwrap()["accessToken"], "token");
        assert_eq!(claude_oauth(stored).unwrap()["subscriptionType"], "max");
        assert!(claude_oauth(r#"{"mcpOAuth":{}}"#).is_none());
    }

    #[test]
    fn reads_a_jwt_expiry() {
        use base64::Engine;
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"exp":1700000000}"#);
        assert_eq!(jwt_expires_at(&format!("head.{payload}.sig")), Some(1_700_000_000));
        assert_eq!(jwt_expires_at("not-a-jwt"), None);
    }

    #[test]
    fn a_saved_window_past_its_reset_starts_over() {
        let saved = json!({ "service": "claude", "windows": [
            { "kind": "session", "used": 40.0, "resetsAt": 1_000 },
            { "kind": "week", "used": 56.0, "resetsAt": 9_000 }
        ] });
        let now = aged(&saved, 5_000);
        assert_eq!(now["windows"][0]["used"], 0.0);
        assert!(now["windows"][0]["resetsAt"].is_null());
        assert_eq!(now["windows"][1]["used"], 56.0);
    }

    #[test]
    fn the_sign_in_that_runs_out_last_is_used() {
        let sign_in = |token: &str, at: Option<i64>| json!({ "accessToken": token, "expiresAt": at });
        assert_eq!(newest(vec![sign_in("old", Some(1)), sign_in("new", Some(2))]).unwrap()["accessToken"], "new");
        assert_eq!(newest(vec![sign_in("endless", None), sign_in("new", Some(2))]).unwrap()["accessToken"], "endless");
        assert_eq!(newest(vec![sign_in("first", Some(2)), sign_in("second", Some(2))]).unwrap()["accessToken"], "first");
        assert!(newest(Vec::new()).is_none());
    }

    #[test]
    fn limits_not_read_this_time_keep_when_they_were() {
        let (read, _) = shown("claude", Fetched::Limits(json!({ "service": "claude", "windows": [{ "used": 40.0, "resetsAt": 3_000 }] })), None, None, true, 1_000);
        let read = read.unwrap();
        assert_eq!(read["at"], 1_000);
        // The sign-in ran out: the same numbers, said to be old; a passing error after that changes neither.
        let (old, _) = shown("claude", Fetched::Expired, Some(&read), None, true, 2_000);
        let (old, note) = shown("claude", Fetched::Failed, old.as_ref(), None, true, 2_500);
        let old = old.unwrap();
        assert_eq!((&old["at"], &old["expired"], &old["windows"][0]["used"], note), (&json!(1_000), &json!(true), &json!(40.0), None));
        // Past its reset the window starts over, and the next answer clears the rest.
        assert_eq!(shown("claude", Fetched::Failed, Some(&old), None, true, 4_000).0.unwrap()["windows"][0]["used"], 0.0);
        let (again, _) = shown("claude", Fetched::Limits(json!({ "windows": [] })), Some(&old), None, true, 5_000);
        assert!(again.unwrap()["expired"].is_null());
        // Never read: the panel says why instead of showing nothing.
        assert_eq!(shown("claude", Fetched::Expired, None, None, true, 1_000), (None, Some("claude-expired")));
        assert_eq!(shown("codex", Fetched::Failed, None, Some("codex-expired"), true, 1_000), (None, Some("codex-expired")));
        assert_eq!(shown("claude", Fetched::Missing, Some(&old), None, true, 1_000), (None, None));
        // No answer yet: said, unless the service was left out this time or older numbers are there.
        assert_eq!(shown("claude", Fetched::Busy(60), None, None, true, 1_000), (None, Some("claude-waiting")));
        assert_eq!(shown("antigravity", Fetched::Failed, None, None, false, 1_000), (None, None));
        assert_eq!(shown("claude", Fetched::Busy(60), Some(&old), None, true, 2_000).1, None);
    }

    #[cfg(unix)]
    #[test]
    fn claude_is_run_to_renew_its_sign_in_and_never_stopped() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("lot-renew-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let program = folder.join("claude");
        let script = |line: &str| {
            std::fs::write(&program, format!("#!/bin/sh\n{line}\n")).unwrap();
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        script("echo \"$*\" > \"$CLAUDE_CONFIG_DIR/quick\"");
        assert!(renew_claude_sign_in(&program, Some(&folder), Duration::from_secs(10)));
        assert_eq!(std::fs::read_to_string(folder.join("quick")).unwrap(), "auth status --json\n");
        // Slower than it is waited for, it still gets to store what it renewed.
        script("sleep 1; echo stored > \"$CLAUDE_CONFIG_DIR/slow\"");
        assert!(!renew_claude_sign_in(&program, Some(&folder), Duration::from_millis(200)));
        assert!(!folder.join("slow").exists());
        thread::sleep(Duration::from_secs(3));
        assert!(folder.join("slow").exists());
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn waits_as_long_as_a_busy_service_asks() {
        assert_eq!([Some("90"), Some("5"), Some("999999"), Some("soon"), None].map(wait_of), [90, 60, 3600, 300, 300]);
    }

    #[test]
    fn reads_claude_limits_in_either_form() {
        let old = claude_windows(&json!({ "five_hour": { "utilization": 12.0, "resets_at": null }, "seven_day": { "utilization": 34.0, "resets_at": "2026-12-19T20:00:00Z" } }));
        let listed = json!([
            { "kind": "session", "percent": 12, "resets_at": null },
            { "kind": "weekly_all", "percent": 34, "resets_at": "2026-12-19T20:00:00Z" },
            { "kind": "weekly_scoped", "percent": 5, "resets_at": null, "scope": { "model": { "display_name": "Fable" } } },
            { "kind": "weekly_scoped", "percent": null, "scope": null }
        ]);
        let new = claude_windows(&json!({ "five_hour": null, "seven_day": null, "limits": listed }));
        assert_eq!(new[..2], old[..]);
        assert_eq!((new.len(), &new[2]["name"]), (3, &json!("Fable")));
        // Both forms at once, as replies come now: each limit once.
        assert_eq!(claude_windows(&json!({ "seven_day": { "utilization": 34.0 }, "limits": listed })).len(), 3);
    }

    #[test]
    fn reads_where_codex_keeps_its_sign_in() {
        assert_eq!(codex_auth_store("model = \"o3\"\ncli_auth_credentials_store = \"keyring\" # mac\n").as_deref(), Some("keyring"));
        assert_eq!(codex_auth_store("cli_auth_credentials_store = 'auto'").as_deref(), Some("auto"));
        assert_eq!(codex_auth_store("[projects.\"/x\"]\ncli_auth_credentials_store = \"keyring\""), None);
        assert_eq!(codex_auth_store("model = \"o3\""), None);
    }

    #[test]
    fn tells_a_signed_out_agy_from_a_passing_error() {
        assert!(agy_signed_out("Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue."));
        assert!(agy_signed_out("Please sign in to continue"));
        assert!(!agy_signed_out("request failed: connection reset by peer"));
        assert!(!agy_signed_out(""));
    }

    #[test]
    fn looks_in_the_folder_item_first_for_a_custom_folder() {
        assert_eq!(keychain_services(None), ["Claude Code-credentials"]);
        let services = keychain_services(Some(&PathBuf::from("/Users/me/.claude-work")));
        assert_eq!(services.len(), 2);
        assert!(services[0].starts_with("Claude Code-credentials-") && services[0].len() == "Claude Code-credentials-".len() + 8);
        assert_eq!(services[1], "Claude Code-credentials");
    }
}
