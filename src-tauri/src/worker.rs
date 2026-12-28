//! The app's worker, as the Orca plugin had it: scans the AI tools' logs, prices them, uploads day totals to the
//! ranking server once signed in, keeps the menu bar text current and answers the panel's requests.
use crate::api::{encode, fetch_picture, query, request, ApiError};
use crate::limits::SERVICES;
use crate::store::{Secrets, Store};
use crate::texts::{compact, fill, match_language, texts_for, Texts};
use chrono::{Datelike, NaiveDate};
use lot_engine::pricing::{cost_micros, model_maker, normalize_model, Maker, MAKERS};
use lot_engine::scan::{self, now_ms, local_day, ScanResult, SkillUse, UsageRow};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

const TOKEN_KEY: &str = "session-token";
// Renamed when the server's table gains makers, so a copy cached before is not used for a day.
const PRICING_KEY: &str = "pricing-makers";
/// day -> what was last uploaded for it, so unchanged older days are not sent again.
const UPLOADED_KEY: &str = "uploaded-days";
/// The last week's rank and neighbours seen, to tell when someone passed or was passed.
const RIVAL_KEY: &str = "rival-seen";
/// The month's AI makers already announced.
const EXPLORER_KEY: &str = "explorer-seen";
const ALERTS_KEY: &str = "alerts";
/// The last scan's day totals, shown right away after the app starts while a new scan runs.
const LAST_SCAN_KEY: &str = "last-scan";
/// Set when the person signs out here, so the herdr mod's session is no longer borrowed.
const HERDR_SESSION_OFF_KEY: &str = "herdr-session-off";
/// Language the panel last chose (it tells the worker); before that, the system's.
const LANGUAGE_KEY: &str = "language";
/// The log folders added in Settings, as full paths.
const ADDED_FOLDERS_KEY: &str = "log-folders";
/// What the menu bar shows (macOS): each service's limit, the time to its reset, today's usage and this week's rank.
const MENU_BAR_KEY: &str = "menu-bar";
/// Set once Token Monster's look was given to everyone from before it (settle_monster_defaults).
const MONSTER_DEFAULTS_KEY: &str = "monster-defaults-set";
/// Per service, the limit window and level (80 or 95) last told about.
const LIMIT_ALERTS_KEY: &str = "limit-alerts";
/// The subscription limits last shown, kept so that a service that does not answer just after a start (Anthropic's usage
/// endpoint refuses often while Claude Code asks it too) still shows what was seen before.
/// Whether the services are asked for their limits; unset means yes.
const LIMITS_ON_KEY: &str = "limits-on";
const LIMITS_SEEN_KEY: &str = "limits-seen";
/// From this percent used, a limit shows in red when the warning is on.
const WARN_PERCENT: f64 = 90.0;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const PRICING_MAX_AGE_MS: i64 = DAY_MS;
const AUTO_SYNC: Duration = Duration::from_secs(10 * 60);
/// Subscription limits are asked for this often, and again when the window opens if older than LIMITS_ON_OPEN_MS.
/// Antigravity's are asked at most every ANTIGRAVITY_MAX_AGE_MS, as each time starts the agy CLI for some seconds.
const LIMITS_MAX_AGE_MS: i64 = 2 * 60 * 1000;
const LIMITS_ON_OPEN_MS: i64 = 30 * 1000;
const ANTIGRAVITY_MAX_AGE_MS: i64 = 5 * 60 * 1000;
/// The menu bar's time to a reset counts down in minutes.
const STATUS_TICK: Duration = Duration::from_secs(60);
// The server keeps the last 40 UTC days; one fewer leaves room for a scan that ends at midnight.
const UPLOAD_DAYS: i64 = 39;
const MAX_COMMITS_PER_UPLOAD: usize = 5000;
/// How many GitHub, Google or uploaded pictures are kept in memory as data URLs.
const MAX_CACHED_AVATARS: usize = 300;
const LEAGUE_REFUSALS: [&str; 6] = ["no_league", "league_full", "too_many_leagues", "bad_invite_code", "bad_league_name", "not_owner"];
/// Where the AI tools keep their logs when moved from the default; people set these in their shell profile.
const LOG_PLACES: [&str; 5] = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME"];
/// Started with this argument, the app scans once, prints the result as JSON and exits (see scan_in_child).
pub const SCAN_ARGUMENT: &str = "--scan";
/// Prints what the log folders hold (scan::diagnose) instead of opening the app.
pub const DIAGNOSE_ARGUMENT: &str = "--diagnose";

/// A sign-in waiting for its code to be entered in the browser; id tells a newer one from an abandoned one.
#[derive(Clone)]
struct DeviceFlow {
    id: u64,
    provider: String,
    link: bool,
    device_code: String,
    user_code: String,
    url: String,
    expires_at: i64,
    interval_ms: u64,
}

struct State {
    scan: Option<ScanResult>,
    scanned_at: Option<i64>,
    scanning: bool,
    error: Option<String>,
    pricing: Option<Value>,
    account: Option<Value>,
    week_rank: Option<i64>,
    week_tokens: i64,
    rival: Option<Value>,
    alerts: bool,
    texts: &'static Texts,
    uploaded_at: Option<i64>,
    device_flow: Option<DeviceFlow>,
    next_flow: u64,
    sign_in_providers: Vec<String>,
    /// A linked sign-in that belongs to another account, with the server's token for merging that account in.
    pending_merge: Option<(String, String)>,
    avatars: HashMap<String, String>,
    avatar_order: VecDeque<String>,
    /// Each service's subscription limits (limits.rs), in limits::SERVICES order, when it was last asked, and whether it is being asked.
    limits: Vec<Value>,
    /// Services signed in here whose limits cannot be shown, and why (limits::shown): "codex", "codex-expired" or "codex-waiting".
    limit_notes: Vec<&'static str>,
    /// Until when a service asked not to be asked (limits::Fetched::Busy).
    limits_wait: BTreeMap<&'static str, i64>,
    limits_at: Option<i64>,
    antigravity_at: Option<i64>,
    limits_fetching: bool,
}

pub struct Worker {
    app: AppHandle,
    pub storage: Store,
    secrets: Secrets,
    state: Mutex<State>,
    /// LOG_PLACES from the login shell, given to each scan.
    log_places: Mutex<BTreeMap<String, String>>,
}

/// A board line as the panel takes it, from the server's.
fn board_entry(entry: &Value) -> Value {
    json!({
        "rank": entry["rank"],
        "previousRank": entry["previous_rank"],
        "login": entry["login"],
        // The account's own name; absent from servers before handles.
        "handle": entry["handle"],
        "country": entry["country"],
        "avatarUrl": entry["avatar_url"],
        "github": entry["github"],
        // The partner monster picked in the Monster skin; absent from servers before partners.
        "partner": entry["partner"],
        "online": entry["online"],
        "tokens": entry["tokens"],
        "cost": entry["cost_usd"],
        "commits": entry["commits"],
    })
}

fn standing_of(mine: &Value) -> Value {
    json!({ "rank": mine["rank"], "tokens": mine["tokens"], "cost": mine["cost_usd"], "commits": mine["commits"] })
}

fn league_of(league: &Value) -> Value {
    json!({ "id": league["id"], "name": league["name"], "members": league["members"], "inviteCode": league["invite_code"], "owner": league["owner"] })
}

fn entries_of(list: &Value) -> Value {
    Value::Array(list.as_array().map(|entries| entries.iter().map(board_entry).collect()).unwrap_or_default())
}

/// value, or fallback when it is null or missing.
fn or(value: &Value, fallback: Value) -> Value {
    if value.is_null() {
        fallback
    } else {
        value.clone()
    }
}

/// Monday of the UTC week containing day.
fn week_start(day: &str) -> String {
    NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .map(|date| (date - chrono::Duration::days(date.weekday().num_days_from_monday() as i64)).format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// The named makers ("other" is not one AI) used this month, from the local scan.
/// Every skill used since a day, by how many conversations used them in each tool, and Claude Code's calls of them.
/// All are sent: the panel ranks them for both tools or one, and leaves out the ones the user hid.
fn skills_used(scan: Option<&ScanResult>, since: &str) -> Vec<Value> {
    let mut skills: HashMap<&str, SkillUse> = HashMap::new();
    for (_, data) in scan.into_iter().flat_map(|result| result.days.range(since.to_string()..)) {
        for (skill, used) in &data.skill_uses {
            let all = skills.entry(skill.as_str()).or_default();
            all.claude.extend(used.claude.iter().cloned());
            all.codex.extend(used.codex.iter().cloned());
            all.claude_calls += used.claude_calls;
        }
    }
    skills
        .into_iter()
        .map(|(name, used)| {
            let claude = (!used.claude.is_empty()).then(|| json!({ "chats": used.claude.len(), "calls": used.claude_calls }));
            let codex = (!used.codex.is_empty()).then(|| json!({ "chats": used.codex.len() }));
            json!({ "name": name, "claude": claude, "codex": codex })
        })
        .collect()
}

fn explorer_of(scan: Option<&ScanResult>) -> Vec<Maker> {
    let month = local_day(now_ms())[..7].to_string();
    let mut used = HashSet::new();
    for (day, data) in scan.map(|result| &result.days).into_iter().flatten() {
        if day.starts_with(&month) {
            used.extend(data.usage.iter().map(|row| model_maker(&row.model).id()));
        }
    }
    MAKERS.into_iter().filter(|maker| *maker != Maker::Other && used.contains(maker.id())).collect()
}

/// One day as uploaded, and as remembered to tell whether it changed: its fields in the order the server first saw.
#[derive(Serialize)]
struct UploadDay<'a> {
    usage: Vec<&'a UsageRow>,
    commits: Vec<String>,
}

/// What goes to the server in place of a commit id (its first 16 characters); the server hashes the ids older versions
/// and the Herdr mod send the same way (usage.ts, commitHash), so a commit counts once whichever sent it.
fn commit_hash(commit: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("token-monster:commit:{commit}")).iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

/// A day's commits as uploaded: hashed, and none unless the account shares them and the server takes hashes.
fn commits_to_send(commits: &[String], shared: bool, server_takes_hashes: bool) -> Vec<String> {
    if shared && server_takes_hashes { commits.iter().map(|commit| commit_hash(commit)).collect() } else { Vec::new() }
}

/// The variables in LOG_PLACES from the login shell, read once: an app opened from the Dock, Finder or a desktop menu
/// does not see what a shell profile sets. Windows apps get the user's variables already.
fn shell_log_places() -> BTreeMap<String, String> {
    let mut found = BTreeMap::new();
    let Ok(shell) = std::env::var("SHELL") else { return found };
    if cfg!(windows) {
        return found;
    }
    let script = LOG_PLACES.map(|name| format!("printf \"%s=%s\\0\" {name} \"{}{name}\"", '$')).join("; ");
    let Ok(mut child) = std::process::Command::new(shell)
        .args(["-ilc", &script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return found;
    };
    // A profile that waits for input is given up on after five seconds.
    for _ in 0..50 {
        if !matches!(child.try_wait(), Ok(None)) {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let Ok(output) = child.wait_with_output() else { return found };
    for pair in String::from_utf8_lossy(&output.stdout).split('\0') {
        let Some((name, value)) = pair.rsplit('\n').next().and_then(|line| line.split_once('=')) else { continue };
        if LOG_PLACES.contains(&name) && !value.is_empty() && std::env::var(name).is_err() {
            found.insert(name.to_string(), value.to_string());
        }
    }
    found
}

/// The scan, when the app is started with SCAN_ARGUMENT: its result on standard output, and the exit status.
pub fn scan_and_print() -> i32 {
    match scan::scan() {
        Ok(result) => {
            println!("{}", serde_json::to_string(&result).unwrap_or_default());
            0
        }
        Err(failure) => {
            eprintln!("{failure}");
            1
        }
    }
}

/// Scans in a child process, this same program started with SCAN_ARGUMENT. A scan holds the ledger of every request
/// read (hundreds of thousands of rows) in memory; a process that ends gives all of it back to the system, where the
/// app's own process would keep hundreds of megabytes between scans.
fn scan_in_child(log_places: &BTreeMap<String, String>, added_folders: &[PathBuf]) -> Result<ScanResult, String> {
    serde_json::from_slice(&run_in_child(SCAN_ARGUMENT, log_places, added_folders)?).map_err(|failure| failure.to_string())
}

/// What this same program prints when started with argument, which sees the log folders as a scan does.
fn run_in_child(argument: &str, log_places: &BTreeMap<String, String>, added_folders: &[PathBuf]) -> Result<Vec<u8>, String> {
    let program = std::env::current_exe().map_err(|failure| failure.to_string())?;
    let mut child = std::process::Command::new(program);
    child.arg(argument).envs(log_places).stdin(std::process::Stdio::null());
    if let Ok(list) = std::env::join_paths(added_folders) {
        child.env("LOT_EXTRA_FOLDERS", list);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window for the scan.
        child.creation_flags(0x0800_0000);
    }
    let output = child.output().map_err(|failure| failure.to_string())?;
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if reason.is_empty() { format!("The scan stopped ({}).", output.status) } else { reason });
    }
    Ok(output.stdout)
}

/// A failure's words without the home folder, whose name is often the person's.
fn without_home(text: &str) -> String {
    match dirs::home_dir().map(|home| home.to_string_lossy().into_owned()).filter(|home| home.len() > 1) {
        Some(home) => text.replace(&home, "~").replace(&home.replace('\\', "\\\\"), "~"),
        None => text.to_string(),
    }
}

impl Worker {
    pub fn new(app: AppHandle, storage: Store, secrets: Secrets) -> Arc<Self> {
        let language = sys_locale::get_locale().unwrap_or_else(|| "en".into());
        Arc::new(Worker {
            app,
            storage,
            secrets,
            state: Mutex::new(State {
                scan: None,
                scanned_at: None,
                scanning: false,
                error: None,
                pricing: None,
                account: None,
                week_rank: None,
                week_tokens: 0,
                rival: None,
                alerts: true,
                texts: texts_for(match_language(&language)),
                uploaded_at: None,
                device_flow: None,
                next_flow: 0,
                sign_in_providers: vec!["github".into()],
                pending_merge: None,
                avatars: HashMap::new(),
                avatar_order: VecDeque::new(),
                limits: Vec::new(),
                limit_notes: Vec::new(),
                limits_wait: BTreeMap::new(),
                limits_at: None,
                antigravity_at: None,
                limits_fetching: false,
            }),
            log_places: Mutex::new(BTreeMap::new()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn added_folders(&self) -> Vec<PathBuf> {
        let stored = self.storage.get(ADDED_FOLDERS_KEY);
        stored.as_array().into_iter().flatten().filter_map(|folder| folder.as_str().map(PathBuf::from)).collect()
    }

    fn save_added_folders(&self, folders: &[PathBuf]) {
        let list: Vec<String> = folders.iter().map(|folder| folder.to_string_lossy().into_owned()).collect();
        self.storage.set(ADDED_FOLDERS_KEY, json!(list));
    }

    /// Token Monster's look, given once to everyone from before it: the Token Monster skin, and the menu bar's logos (and
    /// the monster) in one colour, which macOS tints like the menu bar's other icons. Someone who picks another skin or
    /// colour logos afterwards keeps that.
    pub fn settle_monster_defaults(&self) {
        if !self.storage.get(MONSTER_DEFAULTS_KEY).is_null() {
            return;
        }
        let mut menu_bar = self.storage.get(MENU_BAR_KEY);
        if menu_bar.is_object() {
            menu_bar["logoStyle"] = json!("mono");
            self.storage.set(MENU_BAR_KEY, menu_bar);
        }
        let mut prefs = self.storage.get(crate::PREFS_KEY);
        if prefs.is_object() {
            prefs["skin"] = json!("monster");
            self.storage.set(crate::PREFS_KEY, prefs);
        }
        self.storage.set(MONSTER_DEFAULTS_KEY, true.into());
    }

    /// Scans again behind the reply, so a changed list of folders shows up once its logs are read.
    fn sync_in_background(self: &Arc<Self>) {
        let worker = self.clone();
        thread::spawn(move || {
            worker.sync();
        });
    }

    /// The menu bar settings, with their defaults: every service's limit and the time to its reset; no usage or rank.
    /// The menu bar's logos are one colour for someone new and stay in colour for people from before (who saw them so),
    /// written once at start when no menu bar setting is saved yet.
    pub fn settle_logo_style(&self, new_install: bool) {
        if self.storage.get(MENU_BAR_KEY).is_null() {
            self.storage.set(MENU_BAR_KEY, json!({ "logoStyle": if new_install { "mono" } else { "color" } }));
        }
    }

    /// What the menu bar shows and how, with each setting's default when it was never chosen or holds an unknown value:
    /// the services' logos in colour or one colour (mono), small, medium or large; each limit as a number, a bar or the
    /// logo alone; used or left; the services in an order, shown from a minimum used percent; red past WARN_PERCENT.
    fn menu_bar(&self) -> Value {
        let saved = self.storage.get(MENU_BAR_KEY);
        let on = |name: &str, default: bool| saved[name].as_bool().unwrap_or(default);
        let choice = |name: &str, choices: &[&'static str]| -> &'static str {
            let saved = saved[name].as_str().unwrap_or_default();
            choices.iter().copied().find(|choice| *choice == saved).unwrap_or(choices[0])
        };
        let order: Vec<&str> = saved["order"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let order = if order.len() == SERVICES.len() && SERVICES.iter().all(|service| order.contains(service)) { order } else { SERVICES.to_vec() };
        let minimum = [0, 50, 80].into_iter().find(|minimum| saved["minimum"].as_i64() == Some(*minimum)).unwrap_or(0);
        json!({
            "claude": on("claude", true),
            "codex": on("codex", true),
            "antigravity": on("antigravity", true),
            "resets": on("resets", true),
            "today": choice("today", &["off", "cost", "tokens"]),
            "rank": on("rank", false),
            "appIcon": on("appIcon", true),
            "logoStyle": choice("logoStyle", &["color", "mono"]),
            "logoSize": choice("logoSize", &["medium", "small", "large"]),
            "display": choice("display", &["number", "bar", "icon"]),
            "value": choice("value", &["used", "left"]),
            "order": order,
            "minimum": minimum,
            "warn": on("warn", true),
            "limitAlerts": on("limitAlerts", false),
        })
    }

    /// Tells once when a subscription's fullest limit passes 80% and again at 95% (if limit alerts are on); a reset starts over.
    fn announce_limits(&self, limits: &[Value]) {
        if self.menu_bar()["limitAlerts"] != true {
            return;
        }
        let texts = self.lock().texts;
        let mut told = self.storage.get(LIMIT_ALERTS_KEY);
        if !told.is_object() {
            told = json!({});
        }
        for limits in limits {
            let Some(fullest) = crate::limits::fullest(limits) else { continue };
            let used = fullest["used"].as_f64().unwrap_or(0.0);
            let Some(level) = [95, 80].into_iter().find(|level| used >= *level as f64) else { continue };
            let service = limits["service"].as_str().unwrap_or_default();
            let key = format!("{service}:{}", fullest["resetsAt"]);
            if told[service]["key"].as_str() == Some(key.as_str()) && told[service]["level"].as_i64() >= Some(level) {
                continue;
            }
            told[service] = json!({ "key": key, "level": level });
            let left = fullest["resetsAt"].as_i64().map(|at| fill(texts.resets_in, &[("time", time_left(texts, at - now_ms()))])).unwrap_or_default();
            self.notify(&fill(texts.limit_alert, &[("name", crate::limits::name(service).to_string()), ("percent", format!("{used:.0}"))]), &left);
        }
        self.storage.set(LIMIT_ALERTS_KEY, told);
    }

    /// Whether the services are asked for their limits with their sign-ins on this computer (Settings, General).
    fn limits_on(&self) -> bool {
        self.storage.get(LIMITS_ON_KEY) != Value::Bool(false)
    }

    /// Asks the services for their limits unless that was done within max_age_ms or is turned off, then shows them.
    fn refresh_limits(&self, max_age_ms: i64) {
        if !self.limits_on() {
            return;
        }
        let antigravity = {
            let mut state = self.lock();
            if state.limits_fetching || state.limits_at.is_some_and(|at| now_ms() - at < max_age_ms) {
                return;
            }
            state.limits_fetching = true;
            state.antigravity_at.is_none_or(|at| now_ms() - at >= ANTIGRAVITY_MAX_AGE_MS)
        };
        let log_places = self.log_places.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        // A service that said to wait is left alone until then, however often the window opens.
        let waiting: Vec<&str> = self.lock().limits_wait.iter().filter(|(_, until)| **until > now_ms()).map(|(service, _)| *service).collect();
        let fetched = crate::limits::fetch_all(&log_places, antigravity, &waiting);
        let stored = self.storage.get(LIMITS_SEEN_KEY);
        {
            let mut state = self.lock();
            // Turned off while the services were being asked: what they said is dropped.
            if !self.limits_on() {
                state.limits_fetching = false;
                return;
            }
            if antigravity {
                state.antigravity_at = Some(now_ms());
            }
            let (mut limits, mut notes, mut waits) = (Vec::new(), Vec::new(), Vec::new());
            for (service, result) in fetched {
                let seen = state.limits.iter().find(|seen| seen["service"] == service);
                let last = seen.or_else(|| stored.as_array()?.iter().find(|saved| saved["service"] == service));
                let noted = state.limit_notes.iter().copied().find(|note| note.split('-').next() == Some(service));
                let asked = !waiting.contains(&service) && (service != "antigravity" || antigravity);
                let wait = if let crate::limits::Fetched::Busy(seconds) = result { Some(now_ms() + seconds * 1000) } else { None };
                let (known, note) = crate::limits::shown(service, result, last, noted, asked, now_ms());
                notes.extend(note);
                limits.extend(known);
                waits.extend(wait.map(|until| (service, until)));
            }
            state.limits = limits;
            state.limits_wait.extend(waits);
            state.limit_notes = notes;
            state.limits_at = Some(now_ms());
            state.limits_fetching = false;
        }
        let limits = self.lock().limits.clone();
        if stored != json!(limits) {
            self.storage.set(LIMITS_SEEN_KEY, json!(limits));
        }
        self.announce_limits(&limits);
        self.publish();
    }

    /// Loads what the last run left, shows it, signs in and scans; then scans again every ten minutes. Alongside, keeps
    /// the subscription limits current and the menu bar's countdown to their resets.
    pub fn start(self: &Arc<Self>) {
        let ticker = self.clone();
        thread::spawn(move || {
            // The login shell's CLAUDE_CONFIG_DIR and CODEX_HOME are read first, by the thread below.
            thread::sleep(Duration::from_secs(5));
            loop {
                ticker.refresh_limits(LIMITS_MAX_AGE_MS);
                ticker.update_status(&ticker.overview());
                thread::sleep(STATUS_TICK);
            }
        });
        let worker = self.clone();
        thread::spawn(move || {
            *worker.log_places.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = shell_log_places();
            // On Windows the session of an Electron version this app replaced carries over; elsewhere people sign in again.
            #[cfg(windows)]
            if worker.secrets.get(TOKEN_KEY).is_none() {
                if let Some(token) = crate::store::electron_secret(TOKEN_KEY) {
                    worker.secrets.set(TOKEN_KEY, &token);
                }
            }
            {
                let mut state = worker.lock();
                state.alerts = worker.storage.get(ALERTS_KEY) != Value::Bool(false);
                if let Some(language) = worker.storage.get(LANGUAGE_KEY).as_str() {
                    state.texts = texts_for(match_language(language));
                }
                let last = worker.storage.get(LAST_SCAN_KEY);
                if let Ok(result) = serde_json::from_value::<ScanResult>(last["result"].clone()) {
                    state.scan = Some(result);
                    state.scanned_at = last["scannedAt"].as_i64();
                }
            }
            // Pricing, and the sign-ins the server offers, before the first overview the panel draws.
            let pricing = worker.load_pricing();
            worker.lock().pricing = pricing;
            worker.load_health();
            worker.publish();
            if let Some(token) = worker.token() {
                let _ = worker.load_account(&token);
            }
            loop {
                worker.sync();
                thread::sleep(AUTO_SYNC);
            }
        });
    }

    fn herdr_token(&self) -> Option<String> {
        if self.storage.get(HERDR_SESSION_OFF_KEY) == Value::Bool(true) {
            return None;
        }
        let auth = std::fs::read(scan::herdr_state_dir().join("auth.json")).ok()?;
        serde_json::from_slice::<Value>(&auth).ok()?["token"].as_str().map(String::from)
    }

    /// The app's own session, else the herdr mod's: it signs in to the same server, and its session works here too.
    fn token(&self) -> Option<String> {
        self.secrets.get(TOKEN_KEY).or_else(|| self.herdr_token())
    }

    fn signed_in(&self) -> Result<String, ApiError> {
        self.token().ok_or(ApiError { status: 401, code: "unauthorized".into(), message: "Sign in first.".into() })
    }

    fn load_pricing(&self) -> Option<Value> {
        let stored = self.storage.get(PRICING_KEY);
        if stored["fetchedAt"].as_i64().is_some_and(|fetched| now_ms() - fetched < PRICING_MAX_AGE_MS) {
            return Some(stored["table"].clone());
        }
        match request("GET", "/v1/pricing", None, None) {
            Ok(table) => {
                self.storage.set(PRICING_KEY, json!({ "fetchedAt": now_ms(), "table": table }));
                Some(table)
            }
            Err(_) => Some(stored["table"].clone()).filter(|table| !table.is_null()),
        }
    }

    /// The server's health, which also says which sign-ins it offers and which tools it takes rows from.
    fn load_health(&self) -> Value {
        let health = request("GET", "/v1/health", None, None).unwrap_or_else(|_| json!({}));
        if let Some(providers) = health["sign_in"].as_array() {
            self.lock().sign_in_providers = providers.iter().filter_map(|provider| provider.as_str().map(String::from)).collect();
        }
        health
    }

    fn load_account(&self, token: &str) -> Result<(), ApiError> {
        // The server's today is UTC; the week asked for is the one of the person's own today.
        let me = request("GET", &format!("/v1/me?period=week&metric=tokens&lifetime=1&date={}", local_day(now_ms())), Some(token), None)?;
        let user = &me["user"];
        let settings = &me["settings"];
        let lifetime = &me["lifetime"];
        let account = json!({
            "login": user["login"],
            "handle": user["handle"],
            "handleChangeableAt": user["handle_changeable_at"],
            // Absent on servers from before Google sign-in, where every account is a GitHub one.
            "loginSource": or(&user["login_source"], "github".into()),
            "identities": or(&user["identities"], json!([])),
            "avatarUrl": user["avatar_url"],
            "listed": settings["listed"],
            "shareCommits": settings["share_commits"],
            "shareCountry": or(&settings["share_country"], true.into()),
            "showFlag": or(&settings["show_flag"], false.into()),
            "avatarChoice": or(&settings["avatar"], "github".into()),
            "hasCustomAvatar": or(&settings["has_custom_avatar"], false.into()),
            "partner": settings["partner"],
            "githubAvatarUrl": or(&user["github_avatar_url"], user["avatar_url"].clone()),
            "country": user["country"],
            "lifetime": if lifetime["since"].as_str().is_some_and(|since| !since.is_empty()) {
                json!({ "tokens": lifetime["tokens"], "cost": lifetime["cost_usd"], "since": lifetime["since"] })
            } else {
                Value::Null
            },
        });
        let mut state = self.lock();
        state.account = Some(account);
        state.week_rank = me["rank"].as_i64();
        state.week_tokens = me["tokens"].as_i64().unwrap_or(0);
        Ok(())
    }

    fn account_known(&self, token: &str) -> Result<(), ApiError> {
        let known = self.lock().account.is_some();
        if known { Ok(()) } else { self.load_account(token) }
    }

    /// This week's neighbours, from the public board (its top 100).
    fn load_rival(&self) -> Result<(), ApiError> {
        let (rank, tokens) = {
            let state = self.lock();
            (state.week_rank, state.week_tokens)
        };
        let Some(rank) = rank else {
            self.lock().rival = None;
            return Ok(());
        };
        let board = request("GET", &format!("/v1/leaderboard?period=week&metric=tokens&date={}", local_day(now_ms())), None, None)?;
        let entries = board["entries"].as_array().cloned().unwrap_or_default();
        let at = |place: i64| entries.iter().find(|entry| entry["rank"].as_i64() == Some(place));
        let rival = json!({
            "rank": rank,
            "above": at(rank - 1).map(|entry| json!({ "login": entry["login"], "gap": (entry["tokens"].as_i64().unwrap_or(0) - tokens).max(0) })),
            "below": at(rank + 1).map(|entry| json!({ "login": entry["login"], "gap": (tokens - entry["tokens"].as_i64().unwrap_or(0)).max(0) })),
        });
        self.lock().rival = Some(rival.clone());
        self.announce_rank_change(board["period"]["key"].as_str().unwrap_or_default(), &rival);
        Ok(())
    }

    fn notify(&self, title: &str, body: &str) {
        if !self.lock().alerts {
            return;
        }
        if let Err(failure) = self.app.notification().builder().title(title).body(body).show() {
            eprintln!("notification: {failure}");
        }
    }

    /// Compares with the rank last seen this week; the first look and a new week only remember.
    fn announce_rank_change(&self, week: &str, current: &Value) {
        let seen = self.storage.get(RIVAL_KEY);
        self.storage.set(RIVAL_KEY, json!({ "week": week, "rank": current["rank"], "above": current["above"]["login"] }));
        let (Some(seen_rank), Some(rank)) = (seen["rank"].as_i64(), current["rank"].as_i64()) else { return };
        if seen["week"] != week || seen_rank == rank {
            return;
        }
        let texts = self.lock().texts;
        if rank < seen_rank {
            let body = match seen["above"].as_str() {
                Some(login) => fill(texts.passed_body, &[("login", login.into())]),
                None => texts.moved_up.into(),
            };
            self.notify(&fill(texts.up_title, &[("rank", rank.to_string())]), &body);
            return;
        }
        let passer = current["above"]["login"].as_str().unwrap_or(texts.someone).to_string();
        let gap = compact(current["above"]["gap"].as_f64().unwrap_or(0.0));
        self.notify(&fill(texts.passed_you_title, &[("login", passer)]), &fill(texts.passed_you_body, &[("rank", rank.to_string()), ("gap", gap)]));
    }

    /// Announces makers used for the first time this month; the first scan of a month only remembers.
    fn announce_new_makers(&self, used: &[Maker]) {
        let month = local_day(now_ms())[..7].to_string();
        let seen = self.storage.get(EXPLORER_KEY);
        self.storage.set(EXPLORER_KEY, json!({ "month": month, "used": used.iter().map(|maker| maker.id()).collect::<Vec<_>>() }));
        if seen["month"] != month.as_str() {
            return;
        }
        let known: Vec<&str> = seen["used"].as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let texts = self.lock().texts;
        for maker in used.iter().filter(|maker| !known.contains(&maker.id())) {
            self.notify(&fill(texts.new_ai_title, &[("label", maker.label().into())]), &fill(texts.new_ai_body, &[("count", used.len().to_string())]));
        }
    }

    fn forget_account(&self) {
        self.secrets.delete(TOKEN_KEY);
        self.storage.delete(UPLOADED_KEY);
        let mut state = self.lock();
        state.account = None;
        state.week_rank = None;
        state.rival = None;
        state.uploaded_at = None;
        state.pending_merge = None;
    }

    pub fn overview(&self) -> Value {
        let state = self.lock();
        let now = now_ms();
        let today_day = local_day(now);
        let this_week = week_start(&today_day);
        let this_month = today_day[..7].to_string();
        let since_30 = local_day(now - 29 * DAY_MS);
        let mut ranges = [(0i64, 0f64, 0usize); 4];
        let mut per_day: HashMap<String, Map<String, Value>> = HashMap::new();
        let mut models: Vec<(String, Maker, i64, f64)> = Vec::new();
        let mut mix: Vec<(Maker, i64, f64)> = Vec::new();
        // Every day's tokens and cost, for the streak and the records (activity_of).
        let mut daily: BTreeMap<String, (i64, f64)> = BTreeMap::new();
        for (day, data) in state.scan.iter().flat_map(|result| result.days.iter()) {
            let (mut tokens, mut cost) = (0i64, 0f64);
            let mut families: Vec<(Maker, i64, f64)> = Vec::new();
            for row in &data.usage {
                let row_tokens = row.total_tokens();
                let row_cost = state.pricing.as_ref().map(|pricing| cost_micros(pricing, row, day) / 1e6).unwrap_or(0.0);
                let family = model_maker(&row.model);
                tokens += row_tokens;
                cost += row_cost;
                add_usage(&mut families, family, row_tokens, row_cost);
                if day.as_str() >= since_30.as_str() {
                    add_usage(&mut mix, family, row_tokens, row_cost);
                    let model = normalize_model(&row.model);
                    match models.iter_mut().find(|known| known.0 == model) {
                        Some(known) => {
                            known.2 += row_tokens;
                            known.3 += row_cost;
                        }
                        None => models.push((model, family, row_tokens, row_cost)),
                    }
                }
            }
            let split = families.iter().map(|(family, tokens, cost)| (family.id().to_string(), json!({ "tokens": tokens, "cost": cost }))).collect();
            per_day.insert(day.clone(), split);
            daily.insert(day.clone(), (tokens, cost));
            let in_range = [*day == today_day, day.as_str() >= this_week.as_str(), day.starts_with(&this_month), day.as_str() >= since_30.as_str()];
            for (range, inside) in ranges.iter_mut().zip(in_range) {
                if inside {
                    range.0 += tokens;
                    range.1 += cost;
                    range.2 += data.commits.len();
                }
            }
        }
        let totals = |(tokens, cost, commits): (i64, f64, usize)| json!({ "tokens": tokens, "cost": cost, "commits": commits });
        // 31 days, so the panel can draw a whole month as well as the last 30 days.
        let recent: Vec<Value> = (0..31)
            .map(|index| {
                let day = local_day(now - (30 - index) * DAY_MS);
                let families = per_day.remove(&day).unwrap_or_default();
                json!({ "day": day, "families": families })
            })
            .collect();
        models.sort_by(|a, b| b.2.cmp(&a.2));
        mix.sort_by(|a, b| b.1.cmp(&a.1));
        let explorer = explorer_of(state.scan.as_ref());
        json!({
            "scannedAt": state.scanned_at,
            "scanning": state.scanning,
            "pendingFiles": state.scan.as_ref().map(|result| result.pending_files).unwrap_or(0),
            "error": state.error,
            "today": totals(ranges[0]),
            "todayCache": state.scan.as_ref().and_then(|result| result.days.get(&today_day)).map(|data| cache_of(&data.usage)),
            "week": totals(ranges[1]),
            "month": totals(ranges[2]),
            "last30": totals(ranges[3]),
            "recent": recent,
            "activity": activity_of(&daily, &today_day),
            "topModels": models.iter().take(5).map(|(model, family, tokens, cost)| json!({ "model": model, "family": family.id(), "tokens": tokens, "cost": cost })).collect::<Vec<_>>(),
            "topSkills": skills_used(state.scan.as_ref(), &since_30),
            "mix": mix.iter().map(|(family, tokens, cost)| json!({ "family": family.id(), "tokens": tokens, "cost": cost })).collect::<Vec<_>>(),
            "account": state.account,
            "weekRank": state.week_rank,
            "rival": state.rival,
            "explorer": { "used": explorer.iter().map(|maker| maker.id()).collect::<Vec<_>>(), "total": MAKERS.len() - 1 },
            "alerts": state.alerts,
            "uploadedAt": state.uploaded_at,
            "signIn": state.device_flow.as_ref().map(|flow| json!({ "provider": flow.provider, "userCode": flow.user_code, "url": flow.url, "link": flow.link })),
            "signInProviders": state.sign_in_providers,
            "pendingMerge": state.pending_merge.as_ref().map(|(login, _)| json!({ "login": login })),
            // Updates of the desktop app are the app's own (orca.desktopApp), not a plugin catalog's.
            "update": null,
            "folders": state.scan.as_ref().map(|result| json!(result.folders)).unwrap_or_else(|| json!([])),
            "addedFolders": self.added_folders().iter().map(|folder| json!({ "path": folder.to_string_lossy(), "shown": scan::shown(folder) })).collect::<Vec<_>>(),
            "limits": state.limits,
            "limitNotes": state.limit_notes,
            "limitsAt": state.limits_at,
            "limitsOn": self.limits_on(),
            "menuBar": self.menu_bar(),
        })
    }

    /// The report someone copies in Settings when their usage does not show. It says what was found and what failed,
    /// never a sign-in, a name, a folder of theirs, an amount or a word of a conversation. Nothing is sent.
    fn diagnostics(&self) -> String {
        let log_places = self.log_places.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        let folders = run_in_child(DIAGNOSE_ARGUMENT, &log_places, &self.added_folders()).map(|output| String::from_utf8_lossy(&output).trim().to_string());
        let limits_on = self.limits_on();
        let state = self.lock();
        let since = local_day(now_ms() - 29 * DAY_MS);
        let days_of = |provider: &str| state.scan.iter().flat_map(|result| result.days.iter()).filter(|(day, data)| **day >= since && data.usage.iter().any(|row| row.provider == provider)).count();
        let limit_of = |service: &str| match state.limits.iter().find(|limits| limits["service"] == service) {
            Some(limits) if limits["expired"] == true => "sign-in ran out".to_string(),
            Some(_) => "shown".to_string(),
            None => state.limit_notes.iter().find(|note| note.split('-').next() == Some(service)).map(|note| note.to_string()).unwrap_or_else(|| "not signed in".into()),
        };
        let scanned = state.scanned_at.map(|at| format!("{} min ago", (now_ms() - at).max(0) / 60_000)).unwrap_or_else(|| "never".into());
        let mut lines = vec![
            "Token Monster report".to_string(),
            format!("app {}, {} {}", self.app.package_info().version, sysinfo::System::long_os_version().unwrap_or_else(|| std::env::consts::OS.into()), std::env::consts::ARCH),
            format!("last scan: {scanned}, scanning now: {}, logs left: {}", state.scanning, state.scan.as_ref().map(|result| result.pending_files).unwrap_or(0)),
            format!("error: {}", state.error.as_deref().map(without_home).unwrap_or_else(|| "none".into())),
            format!("days with usage in the last 30: Claude {}, Codex {}", days_of("claude"), days_of("codex")),
            if limits_on { format!("limits: Claude {}, Codex {}", limit_of("claude"), limit_of("codex")) } else { "limits: turned off".into() },
        ];
        lines.push(folders.unwrap_or_else(|failure| format!("folders: {}", without_home(&failure))));
        lines.join("\n")
    }

    /// The menu bar (macOS): each shown service's most used limit, with the time to its reset, by the service's logo;
    /// then today's usage and this week's rank as chosen. Someone without any subscription limits sees today's tokens and
    /// cost and the week's rank, as before limits were shown. The tooltip has everything, a line each.
    fn update_status(&self, current: &Value) {
        let texts = self.lock().texts;
        let settings = &current["menuBar"];
        let tokens = compact(current["today"]["tokens"].as_f64().unwrap_or(0.0));
        let cost = format!("{}{:.2}", '$', current["today"]["cost"].as_f64().unwrap_or(0.0));
        let above = &current["rival"]["above"];
        let rank = current["weekRank"].as_i64();
        let mut tooltip = Vec::new();
        let limits = current["limits"].as_array().cloned().unwrap_or_default();
        let mut items = Vec::new();
        for service in settings["order"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let found = limits.iter().find(|limits| limits["service"] == service);
            let Some((limits, fullest)) = found.and_then(|limits| Some((limits, crate::limits::fullest(limits)?))) else {
                items.push(crate::TrayLimit { service: service.to_string(), title: None, used: 0.0, hot: false, shown: false });
                continue;
            };
            let used = fullest["used"].as_f64().unwrap_or(0.0);
            let percent = format!("{:.0}%", if settings["value"] == "left" { 100.0 - used } else { used });
            let left = fullest["resetsAt"].as_i64().map(|at| time_left(texts, at - now_ms()));
            let name = [Some(crate::limits::name(service)), limits["plan"].as_str()].into_iter().flatten().collect::<Vec<_>>().join(" ");
            let reset = left.as_ref().map(|left| format!(" · {}", fill(texts.resets_in, &[("time", left.clone())]))).unwrap_or_default();
            tooltip.push(format!("{name} · {} {:.0}%{reset}", window_label(texts, fullest), used));
            let shown_left = left.filter(|_| settings["resets"] == true).map(|left| format!(" {left}")).unwrap_or_default();
            // A bar or a logo alone needs no number; the time to the reset still follows a bar.
            let title = match settings["display"].as_str() {
                Some("icon") => None,
                Some("bar") => Some(shown_left.trim().to_string()).filter(|text| !text.is_empty()),
                _ => Some(format!("{percent}{shown_left}")),
            };
            let shown = settings[service] == true && used >= settings["minimum"].as_f64().unwrap_or(0.0);
            items.push(crate::TrayLimit { service: service.to_string(), title, used, hot: settings["warn"] == true && used >= WARN_PERCENT, shown });
        }
        let mut parts = Vec::new();
        if limits.is_empty() {
            parts.extend([tokens.clone(), cost.clone()]);
        } else {
            match settings["today"].as_str() {
                Some("cost") => parts.push(cost.clone()),
                Some("tokens") => parts.push(tokens.clone()),
                _ => {}
            }
        }
        if let Some(rank) = rank.filter(|_| limits.is_empty() || settings["rank"] == true) {
            let chase = if above.is_null() { String::new() } else { format!(" ▲{}", compact(above["gap"].as_f64().unwrap_or(0.0))) };
            parts.push(format!("#{rank}{chase}"));
        }
        tooltip.push(fill(texts.today, &[("tokens", tokens), ("cost", cost)]));
        if let Some(rank) = rank {
            tooltip.push(fill(texts.week_rank, &[("rank", rank.to_string())]));
        }
        if let Some(login) = above["login"].as_str() {
            tooltip.push(fill(texts.chase, &[("login", login.into()), ("gap", compact(above["gap"].as_f64().unwrap_or(0.0)))]));
        }
        tooltip.push(texts.click_to_open.into());
        let text = if current["scannedAt"].is_null() && limits.is_empty() { "…".to_string() } else { parts.join(" · ") };
        let tooltip = match current["error"].as_str() {
            Some(error) => error.chars().take(256).collect(),
            None => tooltip.join("
"),
        };
        let look = crate::TrayLook {
            color: settings["logoStyle"] != "mono",
            size: settings["logoSize"].as_str().unwrap_or("medium").to_string(),
            bar: settings["display"] == "bar",
            app_icon: settings["appIcon"] != false,
        };
        crate::set_tray_status(&self.app, &text, &items, &look, &tooltip);
    }

    fn publish(&self) -> Value {
        let current = self.overview();
        let _ = self.app.emit("plugin-event", json!({ "name": "overview.changed", "payload": current }));
        self.update_status(&current);
        current
    }

    /// Today and yesterday always (they are still growing), older days only when they changed since their last upload.
    /// A server that names no tools it accepts is from before OpenCode and Gemini CLI support: only Claude Code and Codex rows go to it.
    fn upload(&self, token: &str, result: &ScanResult) -> Result<(), ApiError> {
        let health = self.load_health();
        let accepted: Vec<String> = match health["providers"].as_array() {
            Some(providers) => providers.iter().filter_map(|provider| provider.as_str().map(String::from)).collect(),
            None => vec!["claude".into(), "codex".into()],
        };
        let shares_commits = self.lock().account.as_ref().is_some_and(|account| account["shareCommits"] == true);
        let takes_hashes = health["hashed_commits"] == true;
        let sent = self.storage.get(UPLOADED_KEY);
        let now = now_ms();
        let growing = [local_day(now), local_day(now - DAY_MS)];
        let oldest = local_day(now - UPLOAD_DAYS * DAY_MS);
        let mut signatures = Map::new();
        let mut commit_room = MAX_COMMITS_PER_UPLOAD;
        let mut days = Vec::new();
        for (day, everything) in result.days.iter().rev() {
            if day.as_str() < oldest.as_str() {
                continue;
            }
            let data = UploadDay { usage: everything.usage.iter().filter(|row| accepted.contains(&row.provider)).collect(), commits: commits_to_send(&everything.commits, shares_commits, takes_hashes) };
            // The prefix changes whenever a day's meaning or what the server keeps per day changes, so every day goes up
            // once more: "models:" since the server keeps each day's usage per model too, for the website's models board.
            let signature = format!("models:{}", serde_json::to_string(&data).unwrap_or_default());
            let unchanged = sent[day.as_str()].as_str() == Some(signature.as_str());
            signatures.insert(day.clone(), signature.into());
            if !growing.contains(day) && unchanged {
                continue;
            }
            let commits = &data.commits[..data.commits.len().min(commit_room)];
            commit_room -= commits.len();
            days.push(json!({ "day": day, "usage": data.usage, "commits": commits }));
        }
        if !days.is_empty() {
            request("POST", "/v1/usage", Some(token), Some(json!({ "device_id": result.device_id, "commits_hashed": true, "days": days })))?;
        }
        self.storage.set(UPLOADED_KEY, Value::Object(signatures));
        self.lock().uploaded_at = Some(now_ms());
        Ok(())
    }

    /// Scans, uploads when signed in and reloads the account; a scan already running answers what is known.
    pub fn sync(self: &Arc<Self>) -> Value {
        // Opening the window or pressing refresh brings the limits up to date too.
        let worker = self.clone();
        thread::spawn(move || worker.refresh_limits(LIMITS_ON_OPEN_MS));
        {
            let mut state = self.lock();
            if state.scanning {
                drop(state);
                return self.overview();
            }
            state.scanning = true;
            state.error = None;
        }
        self.publish();
        let pricing = self.load_pricing();
        self.lock().pricing = pricing;
        let log_places = self.log_places.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        let error = match scan_in_child(&log_places, &self.added_folders()) {
            Ok(result) => {
                let scanned_at = now_ms();
                {
                    let mut state = self.lock();
                    state.scan = Some(result.clone());
                    state.scanned_at = Some(scanned_at);
                }
                self.announce_new_makers(&explorer_of(Some(&result)));
                self.storage.set(LAST_SCAN_KEY, json!({ "scannedAt": scanned_at, "result": result }));
                match self.token() {
                    // The account says whether commits are shared, so it is known before anything is sent.
                    Some(token) => match self.account_known(&token).and_then(|_| self.upload(&token, &result)).and_then(|_| self.load_account(&token)) {
                        Ok(()) => {
                            if let Err(failure) = self.load_rival() {
                                eprintln!("rival: {}", failure.message);
                            }
                            None
                        }
                        Err(failure) if failure.status == 401 => {
                            self.forget_account();
                            None
                        }
                        Err(failure) => Some(failure.message),
                    },
                    None => None,
                }
            }
            Err(failure) => Some(failure),
        };
        let pending = {
            let mut state = self.lock();
            state.scanning = false;
            state.error = error.clone();
            state.scan.as_ref().map(|result| result.pending_files).unwrap_or(0)
        };
        // A large first history is read in several runs; continue right away until it is done.
        if error.is_none() && pending > 0 {
            let worker = self.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(1));
                worker.sync();
            });
        }
        self.publish()
    }

    fn poll_sign_in(self: Arc<Self>, flow: DeviceFlow) {
        let current = |worker: &Worker| worker.lock().device_flow.as_ref().map(|known| known.id) == Some(flow.id);
        let mut interval = flow.interval_ms;
        while current(&self) && now_ms() < flow.expires_at {
            thread::sleep(Duration::from_millis(interval));
            if !current(&self) {
                return;
            }
            let body = json!({ "device_code": flow.device_code, "provider": flow.provider, "link": flow.link });
            let reply = match flow.link {
                true => self.signed_in().and_then(|token| request("POST", "/v1/auth/token", Some(&token), Some(body))),
                false => request("POST", "/v1/auth/token", None, Some(body)),
            };
            let reply = match reply {
                Ok(reply) => reply,
                Err(failure) => {
                    self.lock().error = Some(failure.message);
                    break;
                }
            };
            let status = reply["status"].as_str().unwrap_or_default();
            if status == "slow_down" {
                interval += 5000;
            }
            // Linking: the sign-in was added, or it has its own account, which the owner may merge in.
            if status == "linked" || status == "in_use" {
                {
                    let mut state = self.lock();
                    if status == "in_use" {
                        let field = |name: &str| reply[name].as_str().unwrap_or_default().to_string();
                        state.pending_merge = Some((field("login"), field("merge_token")));
                    }
                    state.device_flow = None;
                }
                if let Err(failure) = self.signed_in().and_then(|token| self.load_account(&token)) {
                    self.lock().error = Some(failure.message);
                }
                break;
            }
            if let ("ok", Some(token)) = (status, reply["token"].as_str()) {
                self.secrets.set(TOKEN_KEY, token);
                self.storage.delete(HERDR_SESSION_OFF_KEY);
                self.lock().device_flow = None;
                self.sync();
                return;
            }
            if status == "expired" || status == "denied" {
                break;
            }
        }
        if current(&self) {
            self.lock().device_flow = None;
        }
        self.publish();
    }

    fn fetch_board(&self, input: &Value) -> Result<Value, ApiError> {
        let text = |name: &str| input[name].as_str().unwrap_or_default().to_string();
        // Servers from before every maker had a board call GPT "codex"; newer ones accept that name too.
        let family = match text("family").as_str() {
            "gpt" => "codex".to_string(),
            family => family.to_string(),
        };
        let mut pairs = vec![("period", text("period")), ("family", family), ("metric", text("metric"))];
        // Without a date, the current period is the one of the person's own today, not the server's UTC one.
        let date = Some(text("date")).filter(|date| !date.is_empty()).unwrap_or_else(|| local_day(now_ms()));
        pairs.push(("date", date));
        if !input["league"].is_null() {
            let path = format!("/v1/leagues/{}/board?{}", input["league"], query(&pairs));
            let reply = request("GET", &path, Some(&self.signed_in()?), None)?;
            return Ok(json!({
                "periodFrom": reply["period"]["from"],
                "periodTo": reply["period"]["to"],
                "participants": reply["participants"],
                "entries": entries_of(&reply["entries"]),
                "countries": [],
                "mine": standing_of(&reply["mine"]),
                // The lines around your place, for the board's summary; absent on servers from before it.
                "nearby": Some(entries_of(&reply["mine"]["nearby"])).filter(|lines| lines.as_array().is_some_and(|lines| !lines.is_empty())),
                "thresholds": null,
            }));
        }
        if !text("country").is_empty() {
            pairs.push(("country", text("country")));
        }
        // A later page of the board (from place offset + 1) asks only for it, without your standing.
        if let Some(offset) = input["offset"].as_u64().filter(|offset| *offset > 0) {
            pairs.push(("offset", offset.to_string()));
            let page = request("GET", &format!("/v1/leaderboard?{}", query(&pairs)), None, None)?;
            return Ok(json!({ "entries": entries_of(&page["entries"]) }));
        }
        let query = query(&pairs);
        let token = self.token();
        let (board, mine) = thread::scope(|scope| {
            let mine = scope.spawn(|| token.as_deref().and_then(|token| request("GET", &format!("/v1/me?{query}"), Some(token), None).ok()));
            let board = request("GET", &format!("/v1/leaderboard?{query}"), None, None);
            (board, mine.join().ok().flatten())
        });
        let board = board?;
        Ok(json!({
            "periodFrom": board["period"]["from"],
            "periodTo": board["period"]["to"],
            "participants": board["participants"],
            "entries": entries_of(&board["entries"]),
            // Absent on servers from before country boards and token thresholds.
            "countries": or(&board["countries"], json!([])),
            "mine": mine.as_ref().map(standing_of),
            // The lines around your place, for the board's summary; absent on servers from before it.
            "nearby": mine.as_ref().map(|mine| entries_of(&mine["nearby"])).filter(|lines| lines.as_array().is_some_and(|lines| !lines.is_empty())),
            "thresholds": board["thresholds"],
        }))
    }

    /// Makes, joins or renames a league; refusals the panel words itself come back as their code.
    fn league_request(&self, method: &str, path: &str, body: Value) -> Result<Value, String> {
        match request(method, path, Some(&self.signed_in()?), Some(body)) {
            Ok(reply) => Ok(league_of(&reply["league"])),
            Err(failure) if LEAGUE_REFUSALS.contains(&failure.code.as_str()) => Err(failure.code),
            Err(failure) => Err(failure.message),
        }
    }

    fn countries(&self, input: &Value) -> Result<Value, ApiError> {
        let mut pairs = vec![("period", input["period"].as_str().unwrap_or_default().to_string())];
        let date = input["date"].as_str().filter(|date| !date.is_empty()).map(String::from).unwrap_or_else(|| local_day(now_ms()));
        pairs.push(("date", date));
        let reply = request("GET", &format!("/v1/countries?{}", query(&pairs)), None, None)?;
        let countries: Vec<Value> = reply["countries"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|entry| {
                let families: Map<String, Value> = entry["families"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(family, side)| (family.clone(), json!({ "tokens": side["tokens"], "cost": side["cost_usd"] })))
                    .collect();
                json!({ "rank": entry["rank"], "country": entry["country"], "members": entry["members"], "tokens": entry["tokens"], "cost": entry["cost_usd"], "families": families })
            })
            .collect();
        Ok(json!({ "periodFrom": reply["period"]["from"], "periodTo": reply["period"]["to"], "minMembers": reply["min_members"], "countries": countries }))
    }

    /// Fetches each picture once; GitHub avatars are asked for at 96 px, which is plenty for the panel.
    fn avatars(&self, urls: &[String]) -> Value {
        let wanted: Vec<&String> = urls.iter().take(120).filter(|url| url.starts_with("https://")).collect();
        let missing: Vec<&String> = {
            let state = self.lock();
            wanted.iter().copied().filter(|url| !state.avatars.contains_key(*url)).collect()
        };
        let fetched: Vec<(String, String)> = thread::scope(|scope| {
            let workers: Vec<_> = missing
                .chunks(missing.len().div_ceil(8).max(1))
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .filter_map(|url| {
                                let sized = match url.starts_with("https://avatars.githubusercontent.com/") {
                                    true => format!("{url}{}s=96", if url.contains('?') { "&" } else { "?" }),
                                    false => url.to_string(),
                                };
                                fetch_picture(&sized).map(|picture| (url.to_string(), picture))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            workers.into_iter().flat_map(|worker| worker.join().unwrap_or_default()).collect()
        });
        let mut state = self.lock();
        for (url, picture) in fetched {
            if state.avatars.len() >= MAX_CACHED_AVATARS {
                if let Some(oldest) = state.avatar_order.pop_front() {
                    state.avatars.remove(&oldest);
                }
            }
            state.avatar_order.push_back(url.clone());
            state.avatars.insert(url, picture);
        }
        let answer: Map<String, Value> = wanted.iter().filter_map(|url| state.avatars.get(*url).map(|picture| ((*url).clone(), picture.clone().into()))).collect();
        Value::Object(answer)
    }

    /// Answers one panel request (the names in src/protocol.ts).
    pub fn handle(self: &Arc<Self>, name: &str, input: Value) -> Result<Value, String> {
        let text = |field: &str| input[field].as_str().unwrap_or_default().to_string();
        match name {
            "overview.get" => Ok(self.overview()),
            "overview.refresh" => Ok(self.sync()),
            "resources.get" => Ok(crate::resources::now()),
            "board.get" => Ok(self.fetch_board(&input)?),
            "countries.get" => Ok(self.countries(&input)?),
            "leagues.get" => {
                let reply = request("GET", "/v1/leagues", Some(&self.signed_in()?), None)?;
                Ok(Value::Array(reply["leagues"].as_array().into_iter().flatten().map(league_of).collect()))
            }
            "seasons.get" => {
                let seasons = match request("GET", "/v1/me/seasons", Some(&self.signed_in()?), None) {
                    Ok(reply) => reply["seasons"].as_array().cloned().unwrap_or_default(),
                    // Servers from before seasons were saved.
                    Err(failure) if failure.status == 404 => Vec::new(),
                    Err(failure) => return Err(failure.message),
                };
                let seasons = seasons.iter().map(|season| json!({ "season": season["season"], "rank": season["rank"], "participants": season["participants"], "tier": season["tier"] }));
                Ok(Value::Array(seasons.collect()))
            }
            "league.create" => self.league_request("POST", "/v1/leagues", json!({ "name": input["name"] })),
            "league.join" => self.league_request("POST", "/v1/leagues/join", json!({ "code": input["code"] })),
            "league.rename" => self.league_request("PATCH", &format!("/v1/leagues/{}", input["id"]), json!({ "name": input["name"] })),
            "league.leave" => {
                request("DELETE", &format!("/v1/leagues/{}", input["id"]), Some(&self.signed_in()?), None)?;
                Ok(Value::Null)
            }
            "auth.start" => {
                let provider = text("provider");
                let reply = request("POST", "/v1/auth/device", None, Some(json!({ "provider": provider })))?;
                let flow = {
                    let mut state = self.lock();
                    state.next_flow += 1;
                    let flow = DeviceFlow {
                        id: state.next_flow,
                        provider,
                        link: input["link"].as_bool().unwrap_or(false),
                        device_code: reply["device_code"].as_str().unwrap_or_default().into(),
                        user_code: reply["user_code"].as_str().unwrap_or_default().into(),
                        url: reply["verification_uri"].as_str().unwrap_or_default().into(),
                        expires_at: now_ms() + reply["expires_in"].as_i64().unwrap_or(900) * 1000,
                        interval_ms: reply["interval"].as_u64().unwrap_or(5).max(5) * 1000,
                    };
                    state.device_flow = Some(flow.clone());
                    flow
                };
                let worker = self.clone();
                thread::spawn(move || worker.poll_sign_in(flow));
                Ok(self.publish())
            }
            "auth.cancel" => {
                self.lock().device_flow = None;
                Ok(self.publish())
            }
            "merge.confirm" => {
                let Some((_, merge_token)) = self.lock().pending_merge.clone() else { return Ok(self.publish()) };
                request("POST", "/v1/me/merge", Some(&self.signed_in()?), Some(json!({ "merge_token": merge_token })))?;
                self.lock().pending_merge = None;
                // The merged account's totals changed; syncing reloads them and the rank.
                Ok(self.sync())
            }
            "merge.cancel" => {
                self.lock().pending_merge = None;
                Ok(self.publish())
            }
            // Whether a login is free and allowed, asked while it is typed: { available, reason }.
            "login.check" => Ok(request("GET", &format!("/v1/me/login-check?login={}", encode(&text("login"))), Some(&self.signed_in()?), None)?),
            "login.set" => {
                let token = self.signed_in()?;
                match request("PATCH", "/v1/me", Some(&token), Some(json!({ "login": input["login"] }))) {
                    // The panel words these two itself.
                    Err(failure) if failure.code == "login_taken" || failure.code == "bad_login" => return Err(failure.code),
                    Err(failure) => return Err(failure.message),
                    Ok(_) => {}
                }
                self.load_account(&token)?;
                Ok(self.publish())
            }
            // Whether a handle is free and allowed, asked while it is typed: { available, reason }.
            "handle.check" => Ok(request("GET", &format!("/v1/me/handle-check?handle={}", encode(&text("handle"))), Some(&self.signed_in()?), None)?),
            "handle.set" => {
                let token = self.signed_in()?;
                match request("PATCH", "/v1/me", Some(&token), Some(json!({ "handle": input["handle"] }))) {
                    // The panel words these itself.
                    Err(failure) if ["handle_taken", "bad_handle", "handle_too_soon"].contains(&failure.code.as_str()) => return Err(failure.code),
                    Err(failure) => return Err(failure.message),
                    Ok(_) => {}
                }
                self.load_account(&token)?;
                Ok(self.publish())
            }
            "identity.remove" => {
                let token = self.signed_in()?;
                let path = format!("/v1/me/identities/{}/{}", encode(&text("provider")), encode(&text("subject")));
                request("DELETE", &path, Some(&token), None)?;
                self.load_account(&token)?;
                Ok(self.publish())
            }
            "auth.signOut" => {
                // Only the app's own session is ended on the server; a borrowed herdr session keeps working in herdr.
                if let Some(own) = self.secrets.get(TOKEN_KEY) {
                    let _ = request("POST", "/v1/auth/logout", Some(&own), None);
                }
                self.storage.set(HERDR_SESSION_OFF_KEY, true.into());
                self.forget_account();
                self.lock().device_flow = None;
                Ok(self.publish())
            }
            "account.set" => {
                let fields = [("listed", "listed"), ("shareCommits", "share_commits"), ("shareCountry", "share_country"), ("showFlag", "show_flag")];
                let body: Map<String, Value> = fields.iter().filter_map(|(field, server)| input[*field].as_bool().map(|on| (server.to_string(), on.into()))).collect();
                request("PATCH", "/v1/me", Some(&self.signed_in()?), Some(Value::Object(body)))?;
                if let Some(account) = self.lock().account.as_mut() {
                    for (field, _) in fields {
                        if let Some(on) = input[field].as_bool() {
                            account[field] = on.into();
                        }
                    }
                    // The server forgets the country when sharing is turned off and records it again on the next upload.
                    if input["shareCountry"] == false {
                        account["country"] = Value::Null;
                    }
                }
                // Turning commit sharing back on has to send the commits again.
                if input["shareCommits"] == true {
                    self.storage.delete(UPLOADED_KEY);
                }
                Ok(self.publish())
            }
            "language.set" => {
                self.lock().texts = texts_for(match_language(&text("language")));
                self.storage.set(LANGUAGE_KEY, input["language"].clone());
                self.publish();
                Ok(Value::Null)
            }
            "partner.set" => {
                let token = self.signed_in()?;
                request("PATCH", "/v1/me", Some(&token), Some(json!({ "partner": input["partner"] })))?;
                if let Some(account) = self.lock().account.as_mut() {
                    account["partner"] = input["partner"].clone();
                }
                Ok(self.publish())
            }
            "avatar.set" | "avatar.upload" => {
                let token = self.signed_in()?;
                match name {
                    "avatar.set" => request("PATCH", "/v1/me", Some(&token), Some(json!({ "avatar": input["choice"] })))?,
                    _ => request("PUT", "/v1/me/avatar", Some(&token), Some(json!({ "image": input["image"] })))?,
                };
                self.load_account(&token)?;
                Ok(self.publish())
            }
            "avatars.get" => {
                let urls: Vec<String> = input["urls"].as_array().into_iter().flatten().filter_map(|url| url.as_str().map(String::from)).collect();
                Ok(self.avatars(&urls))
            }
            // Refusals the panel words itself come back as their code.
            "folders.add" => {
                let Some(folder) = crate::pick_folder(&self.app) else { return Ok(self.overview()) };
                let mut added = self.added_folders();
                if scan::folder_tool(&folder).is_none() {
                    return Err("not_log_folder".into());
                }
                if scan::reads_already(&folder, &added) {
                    return Err("folder_known".into());
                }
                added.push(folder);
                self.save_added_folders(&added);
                self.sync_in_background();
                Ok(self.publish())
            }
            "diagnostics.get" => Ok(json!({ "text": self.diagnostics() })),
            "folders.remove" => {
                let mut added = self.added_folders();
                added.retain(|folder| folder.to_string_lossy() != text("path"));
                self.save_added_folders(&added);
                self.sync_in_background();
                Ok(self.publish())
            }
            // Changes some of the menu bar settings: { claude, codex, antigravity, resets, today, rank }.
            "menubar.set" => {
                let mut settings = self.menu_bar();
                for (name, value) in input.as_object().into_iter().flatten() {
                    if settings.get(name).is_some_and(|known| std::mem::discriminant(known) == std::mem::discriminant(value)) {
                        settings[name] = value.clone();
                    }
                }
                // Saved, then read back through menu_bar, which drops an unknown choice for its default.
                self.storage.set(MENU_BAR_KEY, settings);
                self.storage.set(MENU_BAR_KEY, self.menu_bar());
                Ok(self.publish())
            }
            "alerts.set" => {
                let on = input["on"].as_bool().unwrap_or(true);
                self.lock().alerts = on;
                self.storage.set(ALERTS_KEY, on.into());
                Ok(self.publish())
            }
            // Off stops reading the services' sign-ins and forgets the limits they gave.
            "limits.set" => {
                let on = input["on"].as_bool().unwrap_or(true);
                {
                    let mut state = self.lock();
                    self.storage.set(LIMITS_ON_KEY, on.into());
                    state.limits_at = None;
                    state.antigravity_at = None;
                    if !on {
                        state.limits.clear();
                        state.limit_notes.clear();
                        self.storage.delete(LIMITS_SEEN_KEY);
                    }
                }
                if on {
                    let worker = self.clone();
                    thread::spawn(move || worker.refresh_limits(0));
                }
                Ok(self.publish())
            }
            "account.delete" => {
                request("DELETE", "/v1/me", Some(&self.signed_in()?), None)?;
                self.forget_account();
                Ok(self.publish())
            }
            _ => Err(format!("No such request: {name}")),
        }
    }
}

fn add_usage(list: &mut Vec<(Maker, i64, f64)>, family: Maker, tokens: i64, cost: f64) {
    match list.iter_mut().find(|known| known.0 == family) {
        Some(known) => {
            known.1 += tokens;
            known.2 += cost;
        }
        None => list.push((family, tokens, cost)),
    }
}

/// "weekly", "5h", a model's name, or a group's ("Gemini weekly").
fn window_label(texts: &Texts, window: &Value) -> String {
    let label = match window["kind"].as_str() {
        Some("week") => texts.limit_week.to_string(),
        Some("session") => texts.limit_session.to_string(),
        _ => window["name"].as_str().unwrap_or_default().to_string(),
    };
    match window["group"].as_str() {
        Some(group) => format!("{group} {label}"),
        None => label,
    }
}

/// The time to a reset as its two largest units: "3d 15h", "20h 5m", "42m" (at least a minute); a zero second unit is left out.
fn time_left(texts: &Texts, ms: i64) -> String {
    let minutes = (ms.max(0) / 60_000).max(1);
    let (days, hours, minutes) = (minutes / (24 * 60), minutes / 60 % 24, minutes % 60);
    let unit = |template: &str, amount: i64| fill(template, &[("n", amount.to_string())]);
    let (first, second) = if days > 0 {
        (unit(texts.days, days), (hours > 0).then(|| unit(texts.hours, hours)))
    } else if hours > 0 {
        (unit(texts.hours, hours), (minutes > 0).then(|| unit(texts.minutes, minutes)))
    } else {
        (unit(texts.minutes, minutes), None)
    };
    match second {
        Some(second) => format!("{first}{}{second}", texts.unit_gap),
        None => first,
    }
}

/// What the models read from the cache out of all they read (new input, cache reads and cache writes; not the output),
/// or null when nothing came from the cache.
fn cache_of(rows: &[UsageRow]) -> Value {
    let read: i64 = rows.iter().map(|row| row.cache_read).sum();
    let prompt: i64 = rows.iter().map(|row| row.total_tokens() - row.output).sum();
    if read > 0 { json!({ "read": read, "prompt": prompt }) } else { Value::Null }
}

/** A day counts as active when it has any tokens. */
const ACTIVE_TOKENS: i64 = 1;
/** A week of this many tokens is a big week. */
const BIG_WEEK_TOKENS: i64 = 1_000_000_000;

/**
 * The habits behind the usage, from every day the logs reach (UTC days, as the board): the streak of active days up to
 * today (still alive when only today is missing), the longest one, this week day by day, the best day and week, the
 * weeks of BIG_WEEK_TOKENS or more, and the cost of a million tokens this week against last week's.
 */
fn activity_of(daily: &BTreeMap<String, (i64, f64)>, today: &str) -> Value {
    let active = |day: &str| daily.get(day).is_some_and(|(tokens, _)| *tokens >= ACTIVE_TOKENS);
    let day_at = |offset: i64| NaiveDate::parse_from_str(today, "%Y-%m-%d").map(|date| (date + chrono::Duration::days(offset)).format("%Y-%m-%d").to_string()).unwrap_or_default();
    let start = if active(today) { 0 } else { -1 };
    let streak = (0..).take_while(|back| active(&day_at(start - back))).count();
    let mut longest = 0;
    let mut run = 0;
    let mut previous: Option<NaiveDate> = None;
    for (day, (tokens, _)) in daily {
        let Ok(date) = NaiveDate::parse_from_str(day, "%Y-%m-%d") else { continue };
        if *tokens < ACTIVE_TOKENS {
            continue;
        }
        run = if previous.is_some_and(|before| date - before == chrono::Duration::days(1)) { run + 1 } else { 1 };
        longest = longest.max(run);
        previous = Some(date);
    }
    let this_week = week_start(today);
    let week: Vec<Value> = (0..7)
        .map(|index| {
            let day = NaiveDate::parse_from_str(&this_week, "%Y-%m-%d").map(|date| (date + chrono::Duration::days(index)).format("%Y-%m-%d").to_string()).unwrap_or_default();
            let (tokens, cost) = daily.get(&day).copied().unwrap_or((0, 0.0));
            json!({ "day": day, "tokens": tokens, "cost": cost, "future": day.as_str() > today })
        })
        .collect();
    let mut weeks: BTreeMap<String, (i64, f64)> = BTreeMap::new();
    for (day, (tokens, cost)) in daily {
        let entry = weeks.entry(week_start(day)).or_insert((0, 0.0));
        entry.0 += tokens;
        entry.1 += cost;
    }
    let best_day = daily.iter().max_by_key(|(_, (tokens, _))| *tokens).filter(|(_, (tokens, _))| *tokens > 0);
    let best_week = weeks.iter().max_by_key(|(_, (tokens, _))| *tokens).filter(|(_, (tokens, _))| *tokens > 0);
    let last_week = NaiveDate::parse_from_str(&this_week, "%Y-%m-%d").map(|date| (date - chrono::Duration::days(7)).format("%Y-%m-%d").to_string()).unwrap_or_default();
    let per_million = |(tokens, cost): (i64, f64)| (tokens > 0).then(|| cost / tokens as f64 * 1e6);
    json!({
        "streak": streak,
        "longestStreak": longest,
        "activeDays": daily.values().filter(|(tokens, _)| *tokens >= ACTIVE_TOKENS).count(),
        "week": week,
        "bestDay": best_day.map(|(day, (tokens, cost))| json!({ "day": day, "tokens": tokens, "cost": cost })),
        "bestWeek": best_week.map(|(week, (tokens, cost))| json!({ "week": week, "tokens": tokens, "cost": cost })),
        "bigWeeks": weeks.values().filter(|(tokens, _)| *tokens >= BIG_WEEK_TOKENS).count(),
        "costPerMillion": weeks.get(&this_week).copied().and_then(per_million),
        "lastCostPerMillion": weeks.get(&last_week).copied().and_then(per_million),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_a_commit_id_the_way_the_server_does() {
        // The same value is checked in the server: worker/test/commit-marks.test.ts.
        assert_eq!(commit_hash("0123456789abcdef"), "8802dfa10e606ae8");
    }

    #[test]
    fn sends_no_commits_unless_they_are_shared_and_the_server_takes_hashes() {
        let commits = ["0123456789abcdef".to_string()];
        assert_eq!(commits_to_send(&commits, true, true), ["8802dfa10e606ae8"]);
        assert!(commits_to_send(&commits, false, true).is_empty());
        assert!(commits_to_send(&commits, true, false).is_empty());
    }

    #[test]
    fn counts_the_cached_share_of_what_the_models_read() {
        let row = |input, cache_read, cache_write_5m, cache_write_1h, output| UsageRow {
            provider: "claude".into(), model: "claude-opus-5-5".into(), bucket: 0, input, cache_read, cache_write_5m, cache_write_1h, output,
        };
        // Output is not read, so it stays out; writes were read in full the first time.
        let rows = [row(10, 60, 5, 5, 1000), row(20, 100, 0, 0, 7)];
        assert_eq!(cache_of(&rows), json!({ "read": 160, "prompt": 200 }));
        // Nothing from the cache (or no usage at all) shows no line.
        assert_eq!(cache_of(&[row(10, 0, 5, 0, 3)]), Value::Null);
        assert_eq!(cache_of(&[]), Value::Null);
    }
}
