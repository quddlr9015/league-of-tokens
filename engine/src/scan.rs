//! Reads the usage logs AI coding tools keep on this machine (Claude Code, Codex, OpenCode, Gemini CLI, Qwen Code
//! and Aside) and git history, and totals them per local day. It keeps the ledger file and keys of the TypeScript engine
//! it replaces, so an update picks up where the last scan stopped.
use crate::pricing::{model_maker, Maker};
use base64::Engine;
use chrono::{DateTime, Local};
use memchr::memmem;
use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const WINDOW_DAYS: i64 = 40;
const KEEP_DAYS: i64 = 60;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// A first scan of a large history takes several runs; each run stops reading logs after this long.
const SCAN_BUDGET: Duration = Duration::from_secs(6 * 60);
const SAVE_EVERY_FILES: usize = 2000;

/// day, provider, model, bucket, input, cache_read, cache_write_5m, cache_write_1h, output, total
type LedgerRow = (String, String, String, u8, i64, i64, i64, i64, i64, i64);

#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    #[serde(default)]
    rows: HashMap<String, LedgerRow>,
    /// How far each log has been read, in bytes; logs only grow, so the next read starts there.
    #[serde(default)]
    files: HashMap<String, u64>,
    /// Where each Codex log was when last read: its session, model and last usage line, for picking up after it.
    #[serde(default, rename = "codexStates")]
    codex_states: HashMap<String, (String, String, String)>,
    /// Left empty: ledgers from before kept every working folder seen, which grew to tens of megabytes.
    #[serde(default)]
    cwds: Vec<String>,
    /// Shared git directories of those repositories.
    #[serde(default)]
    repos: Vec<String>,
    /// Skills used, by a key that counts each use once: (day, skill name). Claude Code's keys are "s|c|<conversation>|<call>",
    /// Codex's "s|x|<conversation>|<skill>|<day>". Kept on this computer; never uploaded.
    #[serde(default)]
    skills: HashMap<String, (String, String)>,
    /// How the rows' days are counted; a ledger counted another way is read again from the start.
    #[serde(default)]
    days: String,
    /// Size and modification time of each database last read whole (OpenCode), to skip unchanged ones.
    #[serde(default)]
    sources: HashMap<String, String>,
}

/// One day's usage of one model from one tool, in one prompt-size bucket.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UsageRow {
    pub provider: String,
    pub model: String,
    pub bucket: u8,
    pub input: i64,
    pub cache_read: i64,
    pub cache_write_5m: i64,
    pub cache_write_1h: i64,
    pub output: i64,
}

impl UsageRow {
    pub fn total_tokens(&self) -> i64 {
        self.input + self.cache_read + self.cache_write_5m + self.cache_write_1h + self.output
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct DayTotals {
    pub usage: Vec<UsageRow>,
    pub commits: Vec<String>,
    /// The conversations each skill was used in that day. For the app's own view only: uploads send usage and commits.
    #[serde(default, rename = "skillUses", skip_serializing_if = "BTreeMap::is_empty")]
    pub skill_uses: BTreeMap<String, SkillUse>,
}

/// One skill's use on one day: the conversations that used it in each tool, and Claude Code's calls of it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUse {
    pub claude: BTreeSet<String>,
    pub claude_calls: u32,
    pub codex: BTreeSet<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub days: BTreeMap<String, DayTotals>,
    pub device_id: String,
    pub pending_files: usize,
    /// The folders Claude Code's and Codex's logs were read from. Absent from results saved before folders were listed.
    #[serde(default)]
    pub folders: Vec<FolderSummary>,
}

/// One folder the scan reads, as Settings lists it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSummary {
    /// "claude" or "codex".
    pub tool: String,
    /// The folder, with the home folder written as ~.
    pub path: String,
    /// "default" (~/.claude, ~/.codex), "found" (named by a variable or found beside them), "orca" (an account Orca
    /// signed in to), "cowork" (Claude's Cowork) or "added" (picked in Settings).
    pub source: String,
    /// Logs in it changed in the last 40 days, and when the newest changed (ms), or None without any.
    pub files: usize,
    pub latest: Option<i64>,
}

/// A folder holding Claude Code's or Codex's logs, and the folders inside it that hold them.
struct LogFolder {
    tool: &'static str,
    shown: PathBuf,
    source: &'static str,
    roots: Vec<PathBuf>,
}

/// What reading one log found; it joins the ledger once every log of the batch is read.
#[derive(Default)]
struct FileRead {
    rows: Vec<(String, LedgerRow)>,
    cwds: Vec<String>,
    codex_state: Option<(String, String, String)>,
    skills: Vec<(String, (String, String))>,
}

static SCANNING: Mutex<()> = Mutex::new(());
static PATH_DAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[/\\](\d{4})[/\\](\d{2})[/\\](\d{2})[/\\]").unwrap());
static GEMINI_SESSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"session-(.+)\.jsonl?$").unwrap());
static GEMINI_FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^session-.*\.jsonl?$").unwrap());
static GIT_POINTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^gitdir: (.+)$").unwrap());
/// A skill's instructions being read: .../skills/<name>/SKILL.md, which is how Codex uses a skill.
static SKILL_FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"skills/([A-Za-z0-9_.:-]+)/SKILL\.md").unwrap());

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_default()
}

/// The engine's state folder; LOT_STATE_DIR moves it, for comparing engines without touching the real one.
pub fn state_dir() -> PathBuf {
    env("LOT_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| home().join(".local").join("state").join("ai-token-ranking"))
}

/// The herdr mod keeps its machine id here. Sharing it makes the server treat both as one machine.
pub fn herdr_state_dir() -> PathBuf {
    home().join(".local").join("state").join("herdr-token-rank")
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as i64).unwrap_or(0)
}

/// The day a moment falls on in this computer's time zone: a day is the person's own, wherever they are.
pub fn local_day(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms).map(|time| time.with_timezone(&Local).format("%Y-%m-%d").to_string()).unwrap_or_default()
}

fn is_day(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(index, byte)| if index == 4 || index == 7 { *byte == b'-' } else { byte.is_ascii_digit() })
}

fn bucket_of(prompt: i64) -> u8 {
    match prompt {
        p if p > 272_000 => 3,
        p if p > 200_000 => 2,
        p if p > 100_000 => 1,
        _ => 0,
    }
}

/// JavaScript truthiness, which the log formats were first read with.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// A token count, or 0 when it is missing.
fn count(value: &Value) -> i64 {
    match value {
        Value::Number(number) => number.as_i64().unwrap_or_else(|| number.as_f64().unwrap_or(0.0) as i64),
        _ => 0,
    }
}

fn number_text(number: &serde_json::Number) -> String {
    if let Some(whole) = number.as_i64() {
        return whole.to_string();
    }
    if let Some(whole) = number.as_u64() {
        return whole.to_string();
    }
    let value = number.as_f64().unwrap_or(0.0);
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{value:.0}")
    } else {
        value.to_string()
    }
}

/// A value as JavaScript's String() writes it, for the parts of a key.
fn text_of(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number_text(number),
        Value::Bool(flag) => flag.to_string(),
        Value::Null => "null".into(),
        Value::Array(_) | Value::Object(_) => "[object Object]".into(),
    }
}

/// A missing value as 0, the rest as text: one part of a Codex request's signature.
fn count_text(value: &Value) -> String {
    if value.is_null() {
        "0".into()
    } else {
        text_of(value)
    }
}

/// The local day of a timestamp string; one without a time zone (a bare day) keeps its first ten characters.
fn day_of(value: &Value) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    match DateTime::parse_from_rfc3339(text) {
        Ok(time) => time.with_timezone(&Local).format("%Y-%m-%d").to_string(),
        Err(_) => text.chars().take(10).collect(),
    }
}

/// A row for the ledger, or None when it has no tokens.
fn usage_row(key: String, day: String, provider: &str, model: String, prompt: i64, parts: [i64; 5]) -> Option<(String, LedgerRow)> {
    let total: i64 = parts.iter().sum();
    let [input, cache_read, write_5m, write_1h, output] = parts;
    (total > 0).then(|| (key, (day, provider.to_string(), model, bucket_of(prompt), input, cache_read, write_5m, write_1h, output, total)))
}

/// A streamed request is written more than once; the largest total is the finished one.
fn add_row(rows: &mut HashMap<String, LedgerRow>, key: String, row: LedgerRow) {
    if rows.get(&key).is_some_and(|known| known.9 >= row.9) {
        return;
    }
    rows.insert(key, row);
}

fn read_claude_line(line: &str, found: &mut FileRead) {
    if !line.contains("\"usage\"") || !line.contains("\"assistant\"") {
        return;
    }
    let Ok(entry) = serde_json::from_str::<Value>(line) else { return };
    let message = &entry["message"];
    let usage = &message["usage"];
    if entry["type"] != "assistant" || !truthy(usage) || !truthy(&message["id"]) || !truthy(&message["model"]) || message["model"] == "<synthetic>" {
        return;
    }
    let day = day_of(&entry["timestamp"]);
    if !is_day(&day) {
        return;
    }
    // Claude Code calls a skill with its Skill tool; each call has its own id, kept with its conversation's.
    let session = entry["sessionId"].as_str().unwrap_or_default();
    for part in message["content"].as_array().into_iter().flatten() {
        if part["type"] == "tool_use" && part["name"] == "Skill" {
            if let (Some(id), Some(skill)) = (part["id"].as_str(), part["input"]["skill"].as_str()) {
                found.skills.push((format!("s|c|{}|{id}", if session.is_empty() { id } else { session }), (day.clone(), skill.to_string())));
            }
        }
    }
    if let Some(cwd) = entry["cwd"].as_str() {
        found.cwds.push(cwd.to_string());
    }
    let input = count(&usage["input_tokens"]);
    let cache_read = count(&usage["cache_read_input_tokens"]);
    let created = count(&usage["cache_creation_input_tokens"]);
    let mut write_5m = count(&usage["cache_creation"]["ephemeral_5m_input_tokens"]);
    let write_1h = count(&usage["cache_creation"]["ephemeral_1h_input_tokens"]);
    if write_5m + write_1h == 0 {
        write_5m = created;
    }
    let request = if entry["requestId"].is_null() { String::new() } else { text_of(&entry["requestId"]) };
    let key = format!("c|{}|{}", text_of(&message["id"]), request);
    let parts = [input, cache_read, write_5m, write_1h, count(&usage["output_tokens"])];
    found.rows.extend(usage_row(key, day, "claude", text_of(&message["model"]), input + cache_read + write_5m + write_1h, parts));
}

#[derive(Default)]
struct CodexState {
    session: String,
    model: String,
    previous: String,
    path_day: String,
}

fn read_codex_line(line: &str, state: &mut CodexState, found: &mut FileRead) {
    let is_meta = line.contains("\"session_meta\"");
    let is_context = line.contains("\"turn_context\"");
    let is_count = line.contains("\"token_count\"");
    // A tool call that reads a skill's SKILL.md: counted once per conversation and day, however often it is read.
    // Only the call itself counts; the instructions listing every skill name the files too, but are no use.
    let is_call = line.contains("\"type\":\"custom_tool_call\"") || line.contains("\"type\":\"function_call\"");
    if is_call && line.contains("SKILL.md") {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { return };
        let mut day = day_of(&entry["timestamp"]);
        if !is_day(&day) {
            day = state.path_day.clone();
        }
        let call = &entry["payload"];
        let text = format!("{}{}", text_of(&call["input"]), text_of(&call["arguments"]));
        let names: HashSet<&str> = SKILL_FILE.captures_iter(&text).filter_map(|found| found.get(1)).map(|name| name.as_str()).collect();
        for name in names {
            found.skills.push((format!("s|x|{}|{name}|{day}", state.session), (day.clone(), name.to_string())));
        }
        return;
    }
    if !is_meta && !is_context && !is_count {
        return;
    }
    let Ok(entry) = serde_json::from_str::<Value>(line) else { return };
    let payload = &entry["payload"];
    if entry["type"] == "session_meta" {
        if truthy(&payload["id"]) {
            state.session = text_of(&payload["id"]);
        }
        return;
    }
    if entry["type"] == "turn_context" {
        if truthy(&payload["model"]) {
            state.model = text_of(&payload["model"]);
        }
        if let Some(cwd) = payload["cwd"].as_str() {
            found.cwds.push(cwd.to_string());
        }
        return;
    }
    if payload["type"] != "token_count" || !truthy(&payload["info"]) {
        return;
    }
    let empty = Value::Object(Default::default());
    let running = match &payload["info"]["total_token_usage"] {
        Value::Null => &empty,
        value => value,
    };
    let last = match &payload["info"]["last_token_usage"] {
        Value::Null => running,
        value => value,
    };
    let request = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "total_tokens"]
        .map(|field| count_text(&last[field]))
        .join(",");
    if request == state.previous {
        return;
    }
    state.previous = request.clone();
    let mut day = day_of(&entry["timestamp"]);
    if !is_day(&day) {
        day = state.path_day.clone();
    }
    if !is_day(&day) {
        return;
    }
    let input = count(&last["input_tokens"]);
    let cached = count(&last["cached_input_tokens"]);
    let written = count(&last["cache_write_input_tokens"]);
    let uncached = (input - cached - written).max(0);
    // A resumed session or a subagent replays its parent's events in a new file: the same session,
    // model, request and running total produce the same key, so a replay counts once.
    let running_key = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"]
        .map(|field| count_text(&running[field]))
        .join(",");
    let key = codex_key(&["x", &state.session, &state.model, &request, &running_key].join("|"));
    let model = if state.model.is_empty() { "codex".to_string() } else { state.model.clone() };
    found.rows.extend(usage_row(key, day, "codex", model, input, [uncached, cached, written, 0, count(&last["output_tokens"])]));
}

/// A Codex request's key, shortened: in full it runs past a hundred characters, and a ledger holds hundreds of
/// thousands. The full key (x|session|model|request|running) is hashed, so equal keys stay equal.
fn codex_key(full: &str) -> String {
    let digest = Sha256::digest(full.as_bytes());
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
    format!("x#{}", &encoded[..22])
}

/// The start of the line holding byte at. The last read may have caught a line still being written; reading that
/// line again whole is harmless, since every usage is keyed and counted once.
fn line_start(file: &mut File, at: u64) -> io::Result<u64> {
    const CHUNK: u64 = 64 * 1024;
    let mut chunk = vec![0u8; CHUNK as usize];
    let mut end = at;
    while end > 0 && at - end < 4 * 1024 * 1024 {
        let start = end.saturating_sub(CHUNK);
        let length = (end - start) as usize;
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut chunk[..length])?;
        if let Some(newline) = memchr::memrchr(b'\n', &chunk[..length]) {
            return Ok(start + newline as u64 + 1);
        }
        end = start;
    }
    Ok(at)
}

/// A log from byte from on. A compressed log is written once, so it is always read whole.
fn open_log(path: &Path, from: u64) -> io::Result<Box<dyn Read>> {
    if path.extension().is_some_and(|extension| extension == "zst") {
        return Ok(Box::new(zstd::Decoder::new(File::open(path)?)?));
    }
    let mut file = File::open(path)?;
    if from > 0 {
        let start = line_start(&mut file, from)?;
        file.seek(SeekFrom::Start(start))?;
    }
    Ok(Box::new(file))
}

/// Calls take with each line holding one of patterns; the rest are skipped without being decoded.
fn each_line(reader: Box<dyn Read>, patterns: &[&str], mut take: impl FnMut(&str)) -> io::Result<()> {
    let finders: Vec<memmem::Finder> = patterns.iter().map(|pattern| memmem::Finder::new(pattern.as_bytes())).collect();
    let mut reader = BufReader::with_capacity(1 << 20, reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        let mut end = line.len();
        while end > 0 && (line[end - 1] == b'\n' || line[end - 1] == b'\r') {
            end -= 1;
        }
        let bytes = &line[..end];
        if finders.iter().any(|finder| finder.find(bytes).is_some()) {
            take(&String::from_utf8_lossy(bytes));
        }
    }
}

fn path_day(path: &str) -> Option<String> {
    PATH_DAY.captures(path).map(|found| format!("{}-{}-{}", &found[1], &found[2], &found[3]))
}

fn read_log(provider: &str, path: &str, read_to: u64, saved: Option<&(String, String, String)>) -> FileRead {
    let mut found = FileRead::default();
    let is_codex = provider == "codex";
    // A Codex log names its session and model once, near the top, so picking up partway needs them from the last read;
    // a log last read by a version that did not keep them is read whole once more.
    let from = if is_codex && saved.is_none() { 0 } else { read_to };
    let mut state = CodexState { path_day: path_day(path).unwrap_or_default(), ..Default::default() };
    if let (true, Some((session, model, previous))) = (from > 0, saved) {
        state.session = session.clone();
        state.model = model.clone();
        state.previous = previous.clone();
    }
    let patterns: &[&str] = if is_codex { &["\"token_count\"", "\"turn_context\"", "\"session_meta\"", "SKILL.md"] } else { &["\"usage\""] };
    let read = open_log(Path::new(path), from).and_then(|reader| {
        each_line(reader, patterns, |line| {
            if is_codex {
                read_codex_line(line, &mut state, &mut found)
            } else {
                read_claude_line(line, &mut found)
            }
        })
    });
    if read.is_ok() && is_codex && !path.ends_with(".zst") {
        found.codex_state = Some((state.session, state.model, state.previous));
    }
    found
}

/// Gemini CLI and Qwen Code (a fork of it) record each chat in <tmp>/<project>/chats/session-*.json or,
/// in newer versions, .jsonl: a header line, then messages and {"$set": {"messages": [...]}} updates.
/// Model replies carry tokens: { input, output, cached, thoughts, tool, total }, where input includes the cached part.
fn read_gemini_session(provider: &str, path: &str) -> FileRead {
    let mut found = FileRead::default();
    let Ok(bytes) = fs::read(path) else { return found };
    let text = String::from_utf8_lossy(&bytes);
    let mut records = Vec::new();
    if path.ends_with(".json") {
        match serde_json::from_str::<Value>(&text) {
            Ok(record) => records.push(record),
            Err(_) => return found,
        }
    } else {
        // A line that does not parse is still being written.
        records.extend(text.split('\n').filter(|line| !line.trim().is_empty()).filter_map(|line| serde_json::from_str::<Value>(line).ok()));
    }
    let mut session = GEMINI_SESSION.captures(path).map(|found| found[1].to_string()).unwrap_or_else(|| path.to_string());
    let mut messages: Vec<&Value> = Vec::new();
    for record in &records {
        if let Some(id) = record["sessionId"].as_str() {
            session = id.to_string();
        }
        if let Some(list) = record["messages"].as_array() {
            messages.extend(list);
        }
        if let Some(list) = record["$set"]["messages"].as_array() {
            messages.extend(list);
        }
        if truthy(&record["id"]) && truthy(&record["type"]) {
            messages.push(record);
        }
    }
    for message in messages {
        let tokens = &message["tokens"];
        let day = day_of(&message["timestamp"]);
        if !(tokens.is_object() || tokens.is_array()) || !truthy(&message["id"]) || !is_day(&day) {
            continue;
        }
        let cached = count(&tokens["cached"]);
        let uncached = (count(&tokens["input"]) - cached).max(0) + count(&tokens["tool"]);
        let model = if truthy(&message["model"]) { text_of(&message["model"]) } else { "gemini".into() };
        let key = format!("g|{}|{}", session, text_of(&message["id"]));
        let output = count(&tokens["output"]) + count(&tokens["thoughts"]);
        found.rows.extend(usage_row(key, day, provider, model, uncached + cached, [uncached, cached, 0, 0, output]));
    }
    found
}

/// One Aside reply per line, with usage: { input, output, cacheRead, cacheWrite, totalTokens } where input leaves out
/// the cached part and output takes in reasoning. Its maker's provider carries it: Claude models under Claude, Gemini
/// under Gemini, the rest under Codex, which is what most Aside replies are.
fn read_aside_session(path: &str, from: u64) -> FileRead {
    let mut found = FileRead::default();
    let _ = open_log(Path::new(path), from).and_then(|reader| {
        each_line(reader, &["\"totalTokens\""], |line| {
            let Ok(message) = serde_json::from_str::<Value>(line) else { return };
            let usage = &message["usage"];
            let (Some(model), Some(timestamp)) = (message["model"].as_str(), message["timestamp"].as_f64()) else { return };
            if message["role"] != "assistant" || !truthy(usage) {
                return;
            }
            let day = local_day(timestamp as i64);
            if day.is_empty() {
                return;
            }
            let input = count(&usage["input"]);
            let cache_read = count(&usage["cacheRead"]);
            let cache_write = count(&usage["cacheWrite"]);
            let provider = match model_maker(model) {
                Maker::Claude => "claude",
                Maker::Gemini => "gemini",
                _ => "codex",
            };
            let id = match &message["responseId"] {
                Value::Null => format!("{}:{}", path, text_of(&message["timestamp"])),
                value => text_of(value),
            };
            let parts = [input, cache_read, cache_write, 0, count(&usage["output"])];
            found.rows.extend(usage_row(format!("a|{id}"), day, provider, model.to_string(), input + cache_read + cache_write, parts));
        })
    });
    found
}

fn modified_ms(metadata: &fs::Metadata) -> i64 {
    metadata.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|elapsed| elapsed.as_millis() as i64).unwrap_or(0)
}

/// A message OpenCode keeps, read by one of OPENCODE_TABLES: its id, model, time, working folder and tokens.
type OpencodeRow = [rusqlite::types::Value; 5];

/// Where OpenCode keeps its messages: version 1 in message, version 2 in session_message, where a compaction carries
/// tokens of its own. Moving to version 2 keeps the old table and the messages' ids, so one in both counts once.
const OPENCODE_TABLES: [(&str, &str); 2] = [
    (
        "message",
        "SELECT id, json_extract(data, '$.modelID'), json_extract(data, '$.time.created'), json_extract(data, '$.path.cwd'), \
         json_extract(data, '$.tokens') FROM message \
         WHERE time_created >= ?1 AND json_valid(data) AND json_extract(data, '$.role') = 'assistant'",
    ),
    (
        "session_message",
        "SELECT id, json_extract(data, '$.model.id'), time_created, \
         (SELECT directory FROM session_v2 WHERE session_v2.id = session_message.session_id), json_extract(data, '$.tokens') \
         FROM session_message WHERE time_created >= ?1 AND type IN ('assistant', 'compaction') AND json_valid(data)",
    ),
];

fn opencode_rows(database: &Path, modified_after: i64) -> rusqlite::Result<Vec<OpencodeRow>> {
    let mut connection = rusqlite::Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(Duration::from_secs(2))?;
    // Both tables as of one moment, as OpenCode may be moving messages between them.
    let snapshot = connection.transaction()?;
    let mut found = Vec::new();
    for (table, query) in OPENCODE_TABLES {
        if !snapshot.table_exists(None, table)? {
            continue;
        }
        let mut statement = snapshot.prepare(query)?;
        let rows = statement.query_map([modified_after], |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?]))?;
        for row in rows {
            found.push(row?);
        }
    }
    Ok(found)
}

/// OpenCode keeps every message in a SQLite database; assistant messages carry a model and
/// tokens: { input, output, reasoning, cache: { read, write } }, with input excluding the cache.
/// It is read only when the database (or its write-ahead log) changed since the last scan.
fn read_opencode(database: &Path, ledger: &mut Ledger, modified_after: i64, cwds: &mut HashSet<String>) {
    let signature_of = |path: PathBuf| fs::metadata(path).map(|info| format!("{}:{}", info.len(), modified_ms(&info))).unwrap_or_default();
    let main = signature_of(database.to_path_buf());
    if main.is_empty() {
        return;
    }
    let signature = format!("{}|{}", main, signature_of(PathBuf::from(format!("{}-wal", database.display()))));
    // "opencode:" was the key while only version 1's table was read, so a database known by it is read again.
    ledger.sources.remove(&format!("opencode:{}", database.display()));
    let key = format!("opencode2:{}", database.display());
    if ledger.sources.get(&key) == Some(&signature) {
        return;
    }
    let Ok(rows) = opencode_rows(database, modified_after) else { return };
    use rusqlite::types::Value as Sql;
    let text = |value: &Sql| match value {
        Sql::Text(text) => Some(text.clone()),
        Sql::Integer(whole) => Some(whole.to_string()),
        Sql::Real(real) => Some(real.to_string()),
        _ => None,
    };
    for [id, model, created, cwd, tokens] in &rows {
        let created = match created {
            Sql::Integer(whole) => *whole,
            Sql::Real(real) => *real as i64,
            _ => continue,
        };
        let Sql::Text(tokens) = tokens else { continue };
        let Ok(tokens) = serde_json::from_str::<Value>(tokens) else { continue };
        if !truthy(&tokens) {
            continue;
        }
        if let Sql::Text(folder) = cwd {
            cwds.insert(folder.clone());
        }
        let input = count(&tokens["input"]);
        let cache_read = count(&tokens["cache"]["read"]);
        let cache_write = count(&tokens["cache"]["write"]);
        let model = text(model).filter(|name| !name.is_empty() && name != "0").unwrap_or_else(|| "opencode".into());
        let output = count(&tokens["output"]) + count(&tokens["reasoning"]);
        let key = format!("o|{}", text(id).unwrap_or_else(|| "null".into()));
        if let Some((key, row)) = usage_row(key, local_day(created), "opencode", model, input + cache_read + cache_write, [input, cache_read, cache_write, 0, output]) {
            add_row(&mut ledger.rows, key, row);
        }
    }
    ledger.sources.insert(key, signature);
}

struct LogFile {
    path: String,
    provider: &'static str,
    size: u64,
    modified: i64,
}

/// Files under root (any depth) ending in .jsonl or .jsonl.zst, modified since modified_after.
/// Linked folders are read too, as people keep projects on another disk or share them between accounts that way; each
/// link's target once, so a link back to a folder above ends.
fn jsonl_files(root: &Path, modified_after: i64, provider: &'static str, found: &mut Vec<LogFile>) {
    let mut entered = fs::canonicalize(root).into_iter().collect();
    jsonl_files_in(root, modified_after, provider, found, &mut entered);
}

fn jsonl_files_in(root: &Path, modified_after: i64, provider: &'static str, found: &mut Vec<LogFile>, entered: &mut HashSet<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let linked = kind.is_symlink() && path.is_dir();
        if linked && !fs::canonicalize(&path).is_ok_and(|target| entered.insert(target)) {
            continue;
        }
        if kind.is_dir() || linked {
            jsonl_files_in(&path, modified_after, provider, found, entered);
        } else if name.ends_with(".jsonl") || name.ends_with(".jsonl.zst") {
            if let Ok(info) = fs::metadata(&path) {
                if modified_ms(&info) >= modified_after {
                    found.push(LogFile { path: path.to_string_lossy().into_owned(), provider, size: info.len(), modified: modified_ms(&info) });
                }
            }
        }
    }
}

fn subfolders(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().map(|entry| entry.path()).filter(|path| path.is_dir()).collect()
}

fn entry_names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
}

fn recent_file(path: PathBuf, modified_after: i64, provider: &'static str) -> Option<LogFile> {
    let info = fs::metadata(&path).ok()?;
    (info.is_file() && modified_ms(&info) >= modified_after).then(|| LogFile { path: path.to_string_lossy().into_owned(), provider, size: info.len(), modified: modified_ms(&info) })
}

/// Gemini CLI's and Qwen Code's chats: <root>/<project>/chats/session-*.json(l).
fn session_files(root: &Path, modified_after: i64, provider: &'static str, found: &mut Vec<LogFile>) {
    for project in subfolders(root) {
        let chats = project.join("chats");
        for name in entry_names(&chats).into_iter().filter(|name| GEMINI_FILE.is_match(name)) {
            found.extend(recent_file(chats.join(name), modified_after, provider));
        }
    }
}

/// Aside keeps each chat in ~/.aside/u/<account>/sessions/<session>/messages.jsonl. It calls the AI itself with the
/// user's Claude or ChatGPT subscription or its own credit, so none of it is in Claude Code's or Codex's logs.
fn aside_files(modified_after: i64) -> Vec<LogFile> {
    let accounts = home().join(".aside").join("u");
    let mut found = Vec::new();
    for account in entry_names(&accounts) {
        let sessions = accounts.join(account).join("sessions");
        for session in entry_names(&sessions) {
            found.extend(recent_file(sessions.join(session).join("messages.jsonl"), modified_after, "codex"));
        }
    }
    found
}

/// Where desktop apps keep their data: Application Support (macOS), AppData\Roaming (Windows), ~/.config (Linux).
fn app_data_dir() -> PathBuf {
    if cfg!(target_os = "macos") {
        home().join("Library").join("Application Support")
    } else if cfg!(windows) {
        env("APPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Roaming"))
    } else {
        env("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config"))
    }
}

/// Claude's desktop app's data folders: <app data>/Claude, and on Windows also where the system moves it for the app
/// installed as a package (MSIX): AppData\Local\Packages\Claude_<publisher>\LocalCache\Roaming\Claude. Only the app
/// itself sees that one at the first path.
fn claude_app_dirs() -> Vec<PathBuf> {
    let mut found = vec![app_data_dir().join("Claude")];
    if cfg!(windows) {
        let local = env("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Local"));
        found.extend(packaged_claude_dirs(&local.join("Packages")));
    }
    found
}

fn packaged_claude_dirs(packages: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = entry_names(packages)
        .into_iter()
        .filter(|name| name.starts_with("Claude_"))
        .map(|name| packages.join(name).join("LocalCache").join("Roaming").join("Claude"))
        .filter(|folder| folder.is_dir())
        .collect();
    found.sort();
    found
}

/// Claude's Cowork runs Claude Code inside a virtual machine and keeps each session's logs, in Claude Code's
/// format, under <Claude app data>/local-agent-mode-sessions/<account>/<organization>/<session>/.claude/projects.
/// The session folder also holds audit.jsonl, a second copy of the same replies, so only the projects folder is read.
fn cowork_project_dirs(sessions: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for account in subfolders(sessions) {
        for organization in subfolders(&account) {
            found.extend(subfolders(&organization).into_iter().map(|session| session.join(".claude").join("projects")));
        }
    }
    found
}

/// The homes Orca gives each extra Claude or Codex account it signs in to: <Orca data>/claude-profiles/<id>/home (a
/// Claude config folder) and <Orca data>/codex-accounts/<id>/home (a Codex home). Its main account uses ~/.claude and
/// ~/.codex, which its own homes link to; the scan reads each folder once whatever leads to it.
fn orca_account_homes(accounts_folder: &str) -> Vec<PathBuf> {
    subfolders(&app_data_dir().join("orca").join(accounts_folder)).into_iter().map(|account| account.join("home")).collect()
}

/// Folders in the home folder named like ~/.claude-work or ~/.codex-personal, which people make for a second account
/// and point CLAUDE_CONFIG_DIR or CODEX_HOME at from a shell alias.
fn account_folders(prefix: &str) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = subfolders(&home()).into_iter().filter(|folder| folder.file_name().is_some_and(|name| name.to_string_lossy().starts_with(prefix))).collect();
    found.sort();
    found
}

/// Claude Code's config folders that only a shell alias may name, so its sign-in is looked for in them too.
pub fn claude_folders() -> Vec<PathBuf> {
    let config_home = env("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config"));
    let mut folders = vec![home().join(".claude"), config_home.join("claude")];
    folders.extend(account_folders(".claude-"));
    folders.retain(|folder| folder.is_dir());
    folders
}

/// The folders added in Settings, which the app passes to the scan in LOT_EXTRA_FOLDERS, joined as PATH is.
fn added_folders() -> Vec<PathBuf> {
    let list = std::env::var_os("LOT_EXTRA_FOLDERS").unwrap_or_default();
    std::env::split_paths(&list).filter(|folder| !folder.as_os_str().is_empty()).collect()
}

/// Which tool's logs a folder holds: a Claude Code config folder has projects, a Codex home sessions or archived_sessions.
pub fn folder_tool(folder: &Path) -> Option<&'static str> {
    if folder.join("projects").is_dir() {
        return Some("claude");
    }
    if folder.join("sessions").is_dir() || folder.join("archived_sessions").is_dir() {
        return Some("codex");
    }
    None
}

/// The folders inside a Claude Code config folder or a Codex home that hold its logs.
fn tool_roots(tool: &str, folder: &Path) -> Vec<PathBuf> {
    match tool {
        "claude" => vec![folder.join("projects")],
        _ => vec![folder.join("sessions"), folder.join("archived_sessions")],
    }
}

/// Every folder Claude Code's and Codex's logs are read from, most important first: ~/.claude, the folders
/// CLAUDE_CONFIG_DIR names (like ccusage, a comma-separated list), ~/.config/claude, ~/.claude-* folders, Orca's extra
/// Claude accounts and Cowork; then the same for Codex; then the folders added in Settings. The defaults are read even
/// when a variable moves the tool elsewhere, as another app (the Codex app, Claude's desktop app) may still write
/// there, and first, so their logs keep the names the ledger knows. A folder reached twice, through a link or a
/// variable naming the default, is read once, under its first name; one whose logs are all read through another is
/// left out, as Orca's main account is, whose folders link to ~/.claude and ~/.codex.
fn log_folders(added: &[PathBuf]) -> Vec<LogFolder> {
    let named = |variable: &str| -> Vec<PathBuf> {
        let list = env(variable).unwrap_or_default();
        list.split(',').map(str::trim).filter(|folder| !folder.is_empty()).map(PathBuf::from).collect()
    };
    let config_home = env("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config"));
    let mut homes: Vec<(&'static str, PathBuf, &'static str)> = vec![("claude", home().join(".claude"), "default")];
    homes.extend(named("CLAUDE_CONFIG_DIR").into_iter().map(|folder| ("claude", folder, "found")));
    homes.push(("claude", config_home.join("claude"), "found"));
    homes.extend(account_folders(".claude-").into_iter().map(|folder| ("claude", folder, "found")));
    homes.extend(orca_account_homes("claude-profiles").into_iter().map(|folder| ("claude", folder, "orca")));
    homes.push(("codex", home().join(".codex"), "default"));
    homes.extend(named("CODEX_HOME").into_iter().map(|folder| ("codex", folder, "found")));
    homes.extend(account_folders(".codex-").into_iter().map(|folder| ("codex", folder, "found")));
    homes.extend(orca_account_homes("codex-accounts").into_iter().map(|folder| ("codex", folder, "orca")));

    let mut folders: Vec<LogFolder> =
        homes.into_iter().map(|(tool, folder, source)| LogFolder { tool, roots: tool_roots(tool, &folder), shown: folder, source }).collect();
    // Cowork keeps one projects folder per session, listed as one folder.
    let cowork = claude_app_dirs().into_iter().map(|app| app.join("local-agent-mode-sessions")).map(|sessions| LogFolder {
        tool: "claude",
        source: "cowork",
        roots: cowork_project_dirs(&sessions),
        shown: sessions,
    });
    let first_codex = folders.iter().position(|folder| folder.tool == "codex").unwrap_or(folders.len());
    folders.splice(first_codex..first_codex, cowork);
    for folder in added {
        if let Some(tool) = folder_tool(folder) {
            folders.push(LogFolder { tool, roots: tool_roots(tool, folder), shown: folder.clone(), source: "added" });
        }
    }
    let mut seen = HashSet::new();
    for folder in &mut folders {
        folder.roots.retain(|root| root.is_dir() && seen.insert(fs::canonicalize(root).unwrap_or_else(|_| root.clone())));
    }
    folders.retain(|folder| !folder.roots.is_empty());
    folders
}

/// Whether the logs in a folder are read already, by default or as an added folder, so adding it changes nothing.
pub fn reads_already(folder: &Path, added: &[PathBuf]) -> bool {
    let Some(tool) = folder_tool(folder) else { return false };
    let read: HashSet<PathBuf> = log_folders(added).iter().flat_map(|known| known.roots.iter()).map(|root| fs::canonicalize(root).unwrap_or_else(|_| root.clone())).collect();
    tool_roots(tool, folder).iter().filter(|root| root.is_dir()).any(|root| read.contains(&fs::canonicalize(root).unwrap_or_else(|_| root.clone())))
}

/// A folder as Settings shows it, with the home folder written as ~.
pub fn shown(folder: &Path) -> String {
    match folder.strip_prefix(home()) {
        Ok(rest) if !rest.as_os_str().is_empty() => format!("~{}{}", std::path::MAIN_SEPARATOR, rest.display()),
        _ => folder.display().to_string(),
    }
}

/// How many of a folder's newest logs diagnose reads through.
const DIAGNOSED_LOGS: usize = 5;

/// What someone whose usage does not show can send: for each folder logs are read from, how many logs it has and
/// whether usage is found in the newest; and which of the Claude desktop app's folders are here. It names no folder
/// but the usual ones and holds no text of a log, so it can be passed on as it is.
pub fn diagnose() -> Vec<String> {
    let now = now_ms();
    let recent = now - (WINDOW_DAYS + 1) * DAY_MS;
    let yes = |known: bool| if known { "yes" } else { "no" };
    let set = |name: &str| yes(env(name).is_some());
    let mut lines = vec![format!("CLAUDE_CONFIG_DIR set: {}, CODEX_HOME set: {}", set("CLAUDE_CONFIG_DIR"), set("CODEX_HOME"))];
    lines.push(format!("~/.claude: {}, ~/.claude/projects: {}", yes(home().join(".claude").is_dir()), yes(home().join(".claude").join("projects").is_dir())));
    for folder in log_folders(&added_folders()) {
        let mut logs = Vec::new();
        for root in &folder.roots {
            jsonl_files(root, 0, folder.tool, &mut logs);
        }
        logs.sort_by_key(|log| std::cmp::Reverse(log.modified));
        let newest = logs.first().map(|log| format!("{} days ago", (now - log.modified).max(0) / DAY_MS)).unwrap_or_else(|| "none".into());
        let read: Vec<&LogFile> = logs.iter().take(DIAGNOSED_LOGS).collect();
        let with_usage = read.iter().filter(|log| !read_log(folder.tool, &log.path, 0, None).rows.is_empty()).count();
        let mut line = format!("{} ({}): {} logs, {} in 40 days, newest {newest}, usage in {with_usage} of the newest {}",
            folder.tool, folder.source, logs.len(), logs.iter().filter(|log| log.modified >= recent).count(), read.len());
        let started_by: BTreeSet<String> = read.iter().filter_map(|log| entrypoint(&log.path)).collect();
        if !started_by.is_empty() {
            line += &format!(", started by {}", started_by.into_iter().collect::<Vec<_>>().join(" "));
        }
        lines.push(line);
    }
    for (index, app) in claude_app_dirs().iter().enumerate() {
        let sessions: Vec<PathBuf> = subfolders(&app.join("local-agent-mode-sessions")).iter().flat_map(|account| subfolders(account)).flat_map(|organization| subfolders(&organization))
            .filter(|session| session.file_name().is_some_and(|name| name.to_string_lossy().starts_with("local_"))).collect();
        let code: usize = subfolders(&app.join("claude-code-sessions")).iter().flat_map(|account| subfolders(account))
            .map(|organization| entry_names(&organization).iter().filter(|name| name.starts_with("local_")).count()).sum();
        lines.push(format!("Claude app{}: {}, Cowork sessions {} ({} with logs), Code sessions {code}", if index == 0 { "" } else { " (Windows package)" }, yes(app.is_dir()),
            sessions.len(), sessions.iter().filter(|session| session.join(".claude").join("projects").is_dir()).count()));
    }
    lines
}

/// What started the conversation in a Claude Code log ("cli", "claude-desktop"), from its first lines.
fn entrypoint(path: &str) -> Option<String> {
    use std::io::BufRead;
    static ENTRYPOINT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""entrypoint":"([a-z0-9_-]{1,30})""#).unwrap());
    let lines = io::BufReader::new(File::open(path).ok()?).lines().take(20).map_while(Result::ok);
    lines.into_iter().find_map(|line| ENTRYPOINT.captures(&line).map(|found| found[1].to_string()))
}

fn run(command: &str, args: &[String]) -> String {
    let mut child = Command::new(command);
    child.args(args).stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window flashing up for each git call from a windowed app.
        child.creation_flags(0x0800_0000);
    }
    match child.output() {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout).into_owned(),
        _ => String::new(),
    }
}

/// A path with . and .. folded away, as Node's path.resolve leaves it.
fn resolve(base: &Path, path: &str) -> PathBuf {
    let mut resolved = PathBuf::new();
    for part in base.join(path).components() {
        match part {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            other => resolved.push(other),
        }
    }
    resolved
}

/// The shared git directory of each folder, so a repository's worktrees are read once. It is found on disk, from the
/// .git in the folder or a parent, rather than by asking git: a long history names tens of thousands of folders, and
/// starting git for each took many minutes.
fn git_dirs_of(folders: &HashSet<String>) -> Vec<String> {
    let mut known: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    let mut found = HashSet::new();
    for folder in folders {
        if let Some(git_dir) = common_git_dir(&resolve(&std::env::current_dir().unwrap_or_default(), folder), &mut known) {
            found.insert(git_dir.to_string_lossy().into_owned());
        }
    }
    found.into_iter().collect()
}

/// The shared git directory of the repository holding folder, or None; known remembers the folders already looked at.
fn common_git_dir(folder: &Path, known: &mut HashMap<PathBuf, Option<PathBuf>>) -> Option<PathBuf> {
    let mut looked = Vec::new();
    let mut git_dir = None;
    let mut dir = folder.to_path_buf();
    loop {
        if let Some(answer) = known.get(&dir) {
            git_dir = answer.clone();
            break;
        }
        looked.push(dir.clone());
        let dot_git = dir.join(".git");
        if let Ok(info) = fs::metadata(&dot_git) {
            git_dir = if info.is_dir() { Some(dot_git) } else { linked_git_dir(&dir, &dot_git) };
            break;
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
    for dir in looked {
        known.insert(dir, git_dir.clone());
    }
    git_dir
}

/// A worktree's or submodule's .git file names its own git directory; a worktree's has a commondir file naming the shared one.
fn linked_git_dir(dir: &Path, dot_git: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(dot_git).ok()?;
    let pointer = GIT_POINTER.captures(&text)?[1].trim().to_string();
    let own = resolve(dir, &pointer);
    let common = fs::read_to_string(own.join("commondir")).unwrap_or_default().trim().to_string();
    Some(if common.is_empty() { own } else { resolve(&own, &common) })
}

/// Commit ids authored by each repository's configured git email inside the window, as day -> 16-hex ids.
fn read_commits(git_dirs: &[String], since_day: &str) -> BTreeMap<String, Vec<String>> {
    let mut seen = HashSet::new();
    let mut by_day: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for git_dir in git_dirs {
        let git = format!("--git-dir={git_dir}");
        let email = run("git", &[git.clone(), "config".into(), "user.email".into()]).trim().to_string();
        if email.is_empty() {
            continue;
        }
        let log = run("git", &[
            git,
            "log".into(),
            "--all".into(),
            "--no-merges".into(),
            format!("--since={since_day} 00:00:00 +0000"),
            "--fixed-strings".into(),
            format!("--author=<{email}>"),
            "--date=format-local:%Y-%m-%d".into(),
            "--format=%ad %H".into(),
        ]);
        for line in log.lines() {
            let mut fields = line.split(' ');
            let (Some(day), Some(sha)) = (fields.next(), fields.next()) else { continue };
            if day.is_empty() || sha.len() < 16 || !seen.insert(sha.to_string()) {
                continue;
            }
            by_day.entry(day.to_string()).or_default().push(sha[..16].to_string());
        }
    }
    by_day
}


/// The ledger as last saved, or an empty one on a first scan. It holds usage whose logs are gone (Claude Code deletes
/// its logs after a month), so a damaged one is put aside and its daily copy used, and one that cannot be read right now
/// stops the scan rather than being written over.
fn load_ledger(state: &Path) -> io::Result<Ledger> {
    let path = state.join("ledger.json");
    let copy = state.join("ledger.backup.json");
    let from_copy = || fs::read(&copy).ok().and_then(|bytes| parse_ledger(&bytes));
    let saved = match fs::read(&path) {
        // Missing also when the app was stopped between putting a damaged one aside and saving again.
        Err(failure) if failure.kind() == io::ErrorKind::NotFound => from_copy(),
        Err(failure) => return Err(failure),
        Ok(bytes) => match parse_ledger(&bytes) {
            Some(ledger) => {
                copy_daily(&path, &copy);
                Some(ledger)
            }
            None => {
                fs::rename(&path, state.join("ledger.damaged.json"))?;
                from_copy()
            }
        },
    };
    // Ledgers from before kept UTC days, so they are read again from the start into local days.
    let mut ledger = saved.filter(|ledger| ledger.days == LOCAL_DAYS).unwrap_or_default();
    ledger.days = LOCAL_DAYS.to_string();
    shorten_codex_keys(&mut ledger);
    Ok(ledger)
}

/// Keeps a copy of a ledger that was just read well, a day old at most. Without one the scan goes on all the same.
fn copy_daily(path: &Path, copy: &Path) {
    let recent = fs::metadata(copy).and_then(|info| info.modified()).is_ok_and(|at| at.elapsed().unwrap_or_default() < Duration::from_secs(24 * 60 * 60));
    if recent {
        return;
    }
    // A copy keeps the original's time on some systems; the copy's age counts from now.
    let temporary = copy.with_extension("json.tmp");
    let copied = fs::copy(path, &temporary)
        .and_then(|_| File::options().write(true).open(&temporary)?.set_modified(SystemTime::now()))
        .and_then(|_| fs::rename(&temporary, copy));
    if let Err(failure) = copied {
        eprintln!("ledger copy: {failure}");
    }
}

fn parse_ledger(bytes: &[u8]) -> Option<Ledger> {
    serde_json::from_slice(bytes).ok()
}

/// The ledger's days are the computer's local days, and it counts skills: one from before either is read again.
const LOCAL_DAYS: &str = "local+skills";

/// Older ledgers, and the herdr mod's, keep Codex keys in full; they become the short ones, so a request read again is still counted once.
fn shorten_codex_keys(ledger: &mut Ledger) {
    let long: Vec<String> = ledger.rows.keys().filter(|key| key.starts_with("x|")).cloned().collect();
    for key in long {
        let row = ledger.rows.remove(&key).unwrap();
        add_row(&mut ledger.rows, codex_key(&key), row);
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    // On the disk before it takes the old one's place, so a power cut leaves one of the two whole.
    file.sync_all()
}

/// Written to a temporary file and renamed over the old one, so an interrupted save leaves the last good ledger.
fn save_ledger(state: &Path, ledger: &Ledger) -> io::Result<()> {
    let temporary = state.join("ledger.json.tmp");
    write_private(&temporary, &serde_json::to_vec(ledger)?)?;
    fs::rename(temporary, state.join("ledger.json"))
}

pub fn load_device_id() -> io::Result<String> {
    for file in [herdr_state_dir().join("device_id"), state_dir().join("device_id")] {
        let id = fs::read_to_string(file).unwrap_or_default().trim().to_string();
        if id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
            return Ok(id);
        }
    }
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|failure| io::Error::other(failure.to_string()))?;
    let id: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    write_private(&state_dir().join("device_id"), id.as_bytes())?;
    Ok(id)
}

fn totals_per_day(ledger: &Ledger, since_day: &str, commits: BTreeMap<String, Vec<String>>) -> BTreeMap<String, DayTotals> {
    let mut grouped: BTreeMap<(String, String, String, u8), UsageRow> = BTreeMap::new();
    for (day, provider, model, bucket, input, cache_read, write_5m, write_1h, output, _) in ledger.rows.values() {
        if day.as_str() < since_day {
            continue;
        }
        let row = grouped.entry((day.clone(), provider.clone(), model.clone(), *bucket)).or_insert_with(|| UsageRow {
            provider: provider.clone(),
            model: model.clone(),
            bucket: *bucket,
            input: 0,
            cache_read: 0,
            cache_write_5m: 0,
            cache_write_1h: 0,
            output: 0,
        });
        row.input += input;
        row.cache_read += cache_read;
        row.cache_write_5m += write_5m;
        row.cache_write_1h += write_1h;
        row.output += output;
    }
    let mut days: BTreeMap<String, DayTotals> = BTreeMap::new();
    for ((day, ..), row) in grouped {
        days.entry(day).or_default().usage.push(row);
    }
    for (day, mut shas) in commits {
        shas.sort();
        days.entry(day).or_default().commits = shas;
    }
    for (key, (day, skill)) in &ledger.skills {
        if day.as_str() < since_day {
            continue;
        }
        let used = days.entry(day.clone()).or_default().skill_uses.entry(skill.clone()).or_default();
        let mut parts = key.split('|').skip(1);
        let (tool, conversation) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default().to_string());
        if tool == "c" {
            used.claude.insert(conversation);
            used.claude_calls += 1;
        } else {
            used.codex.insert(conversation);
        }
    }
    for data in days.values_mut() {
        data.usage.sort_by_cached_key(|row| format!("{}{}{}", row.provider, row.model, row.bucket));
    }
    days
}

/// Reads logs that are new or grew since the last scan. A second call while one runs waits for it, then reads what is left.
pub fn scan() -> io::Result<ScanResult> {
    let _one_at_a_time = SCANNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = state_dir();
    fs::create_dir_all(&state)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&state, fs::Permissions::from_mode(0o700));
    }
    let mut ledger = load_ledger(&state)?;
    let now = now_ms();
    let since_day = local_day(now - WINDOW_DAYS * DAY_MS);
    let modified_after = now - (WINDOW_DAYS + 1) * DAY_MS;

    let mut files = Vec::new();
    let mut folders = Vec::new();
    for folder in log_folders(&added_folders()) {
        let mut found = Vec::new();
        for root in &folder.roots {
            jsonl_files(root, modified_after, folder.tool, &mut found);
        }
        folders.push(FolderSummary {
            tool: folder.tool.to_string(),
            path: shown(&folder.shown),
            source: folder.source.to_string(),
            files: found.len(),
            latest: found.iter().map(|file| file.modified).max(),
        });
        files.extend(found);
    }
    let gemini_home = env("GEMINI_CLI_HOME").map(PathBuf::from).unwrap_or_else(home);
    session_files(&gemini_home.join(".gemini").join("tmp"), modified_after, "gemini", &mut files);
    session_files(&home().join(".qwen").join("tmp"), modified_after, "qwen", &mut files);
    let aside = aside_files(modified_after);
    let aside_paths: HashSet<String> = aside.iter().map(|file| file.path.clone()).collect();
    files.extend(aside);
    // A path listed twice keeps its last listing, as the roots are in order of precedence.
    let listed: HashMap<String, LogFile> = files.into_iter().map(|file| (file.path.clone(), file)).collect();

    // Oldest path first, so an original session is recorded before a later file that replays it.
    // Claude Code's skill calls kept without their conversation ("s|c|<call>") are dropped and its logs read whole again
    // to find them; the usage read again is the same and counted once.
    let before = ledger.skills.len();
    ledger.skills.retain(|key, _| !key.starts_with("s|c|") || key.matches('|').count() == 3);
    if ledger.skills.len() < before {
        ledger.files.retain(|path, _| listed.get(path).is_none_or(|file| file.provider != "claude"));
    }
    let mut changed: Vec<&LogFile> = listed.values().filter(|file| ledger.files.get(&file.path) != Some(&file.size)).collect();
    changed.sort_by(|a, b| a.path.cmp(&b.path));
    let mut cwds = HashSet::new();
    let deadline = Instant::now() + SCAN_BUDGET;
    let threads = std::thread::available_parallelism().map(|count| count.get() / 2).unwrap_or(2).clamp(2, 6);
    let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().map_err(io::Error::other)?;
    let batches: Vec<&[&LogFile]> = changed.chunks(SAVE_EVERY_FILES).collect();
    let mut finished = 0;
    for (index, batch) in batches.iter().enumerate() {
        if Instant::now() >= deadline {
            break;
        }
        let reads: Vec<Option<FileRead>> = pool.install(|| {
            batch
                .par_iter()
                .map(|file| {
                    if Instant::now() >= deadline {
                        return None;
                    }
                    // A log that grew is read from where the last read stopped; one that shrank was rewritten and is read whole.
                    let read = ledger.files.get(&file.path).copied().unwrap_or(0);
                    let from = if read < file.size { read } else { 0 };
                    Some(if aside_paths.contains(&file.path) {
                        read_aside_session(&file.path, from)
                    } else if file.provider == "gemini" || file.provider == "qwen" {
                        read_gemini_session(file.provider, &file.path)
                    } else {
                        read_log(file.provider, &file.path, from, ledger.codex_states.get(&file.path))
                    })
                })
                .collect()
        });
        for (file, read) in batch.iter().zip(reads) {
            let Some(read) = read else { continue };
            for (key, row) in read.rows {
                add_row(&mut ledger.rows, key, row);
            }
            ledger.skills.extend(read.skills);
            cwds.extend(read.cwds);
            if let Some(codex_state) = read.codex_state {
                ledger.codex_states.insert(file.path.clone(), codex_state);
            }
            ledger.files.insert(file.path.clone(), file.size);
            finished += 1;
        }
        if index + 1 < batches.len() {
            save_ledger(&state, &ledger)?;
        }
    }
    let data_home = env("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".local").join("share"));
    read_opencode(&data_home.join("opencode").join("opencode.db"), &mut ledger, modified_after, &mut cwds);
    // The folders worked in since the last scan, which now reads only new lines, are few, and finding their repositories is quick.
    let mut repos: Vec<String> = ledger.repos.iter().cloned().chain(git_dirs_of(&cwds)).collect::<HashSet<_>>().into_iter().collect();
    repos.sort();
    ledger.repos = repos;
    ledger.cwds.clear();

    // Forget logs that left the window and rows older than the retention.
    // Only after a complete pass: an interrupted one still needs the unread files listed.
    let pending_files = changed.len() - finished;
    if pending_files == 0 {
        ledger.files.retain(|path, _| listed.contains_key(path));
        ledger.codex_states.retain(|path, _| listed.contains_key(path));
    }
    // Codex files sit in a folder for the day their session started; older sessions rarely grow, and one that does is
    // read whole again, so only the last week's are kept ready to pick up.
    let state_since = local_day(now - 7 * DAY_MS);
    ledger.codex_states.retain(|path, _| path_day(path).is_some_and(|started| started >= state_since));
    let keep_day = local_day(now - KEEP_DAYS * DAY_MS);
    ledger.rows.retain(|_, row| row.0 >= keep_day);
    ledger.skills.retain(|_, (day, _)| day.as_str() >= keep_day.as_str());

    save_ledger(&state, &ledger)?;

    let commits = read_commits(&ledger.repos, &since_day);
    Ok(ScanResult { days: totals_per_day(&ledger, &since_day, commits), device_id: load_device_id()?, pending_files, folders })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lot-engine-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn cowork_logs_of_the_packaged_windows_app_are_found() {
        let packages = folder("packages");
        let app = packages.join("Claude_pzs8sxrjxfjjc").join("LocalCache").join("Roaming").join("Claude");
        let projects = app.join("local-agent-mode-sessions").join("account").join("organization").join("local_1").join(".claude").join("projects");
        fs::create_dir_all(&projects).unwrap();
        fs::create_dir_all(packages.join("Other_1").join("LocalCache").join("Roaming").join("Claude")).unwrap();
        fs::create_dir_all(packages.join("Claude_empty")).unwrap();
        assert_eq!(packaged_claude_dirs(&packages), vec![app.clone()]);
        assert_eq!(cowork_project_dirs(&app.join("local-agent-mode-sessions")), vec![projects]);
        fs::remove_dir_all(&packages).unwrap();
    }

    #[test]
    fn a_log_says_what_started_it_only_in_plain_words() {
        let base = folder("entrypoint");
        let log = |name: &str, text: &str| {
            fs::write(base.join(name), text).unwrap();
            entrypoint(&base.join(name).to_string_lossy())
        };
        assert_eq!(log("a", "{\"type\":\"mode\"}\n{\"entrypoint\":\"claude-desktop\"}\n"), Some("claude-desktop".into()));
        assert_eq!(log("b", "{\"entrypoint\":\"/Users/someone/secret\"}\n"), None);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn logs_in_linked_folders_are_found_and_a_link_back_ends() {
        let base = folder("links");
        let root = base.join("projects");
        for place in [root.join("plain"), base.join("elsewhere")] {
            fs::create_dir_all(&place).unwrap();
            fs::write(place.join("log.jsonl"), "{}").unwrap();
        }
        symlink(base.join("elsewhere"), root.join("linked")).unwrap();
        symlink(&root, root.join("plain").join("back")).unwrap();
        symlink(base.join("gone"), root.join("broken")).unwrap();
        let mut found = Vec::new();
        jsonl_files(&root, 0, "claude", &mut found);
        let mut paths: Vec<_> = found.iter().map(|file| Path::new(&file.path).strip_prefix(&root).unwrap().display().to_string()).collect();
        paths.sort();
        assert_eq!(paths, ["linked/log.jsonl", "plain/log.jsonl"]);
        assert_eq!(subfolders(&root).len(), 2);
        fs::remove_dir_all(base).unwrap();
    }

    fn ledger_with(tokens: i64) -> Ledger {
        let mut ledger = Ledger { days: LOCAL_DAYS.to_string(), ..Default::default() };
        ledger.rows.insert("c|old|".into(), ("2026-11-10".into(), "claude".into(), "claude-opus-5-5".into(), 0, tokens, 0, 0, 0, 0, tokens));
        ledger
    }

    #[test]
    fn a_damaged_ledger_comes_back_from_its_copy() {
        let state = folder("ledger");
        assert!(load_ledger(&state).unwrap().rows.is_empty());
        save_ledger(&state, &ledger_with(1_000)).unwrap();
        load_ledger(&state).unwrap();
        // Cut short, as by a full disk or a power cut: the logs behind its rows may be gone by now.
        fs::write(state.join("ledger.json"), "{\"rows\":{").unwrap();
        assert_eq!(load_ledger(&state).unwrap().rows["c|old|"].9, 1_000);
        // The damaged one is put aside, and is no reason to replace the copy.
        assert_eq!(fs::read_to_string(state.join("ledger.damaged.json")).unwrap(), "{\"rows\":{");
        assert_eq!(load_ledger(&state).unwrap().rows["c|old|"].9, 1_000);
        fs::remove_dir_all(&state).unwrap();
    }

    #[test]
    fn a_ledger_that_cannot_be_read_now_is_not_replaced() {
        let state = folder("locked");
        // A folder in its place fails to read as a locked file would.
        fs::create_dir(state.join("ledger.json")).unwrap();
        assert!(load_ledger(&state).is_err());
        fs::remove_dir_all(&state).unwrap();
    }

    #[test]
    fn the_copy_is_taken_anew_once_a_day() {
        let state = folder("copy");
        let copied = |state: &Path| parse_ledger(&fs::read(state.join("ledger.backup.json")).unwrap()).unwrap().rows["c|old|"].9;
        save_ledger(&state, &ledger_with(1)).unwrap();
        load_ledger(&state).unwrap();
        save_ledger(&state, &ledger_with(2)).unwrap();
        load_ledger(&state).unwrap();
        assert_eq!(copied(&state), 1);
        let yesterday = SystemTime::now() - Duration::from_secs(25 * 60 * 60);
        File::options().write(true).open(state.join("ledger.backup.json")).unwrap().set_modified(yesterday).unwrap();
        load_ledger(&state).unwrap();
        assert_eq!(copied(&state), 2);
        fs::remove_dir_all(&state).unwrap();
    }

    /// An OpenCode database: version 1 keeps its messages in message, version 2 in session_message.
    fn opencode(path: &Path, first: &[(&str, i64)], second: Option<&[(&str, &str, i64)]>) {
        let database = rusqlite::Connection::open(path).unwrap();
        let tokens = |input: i64| serde_json::json!({ "input": input, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } });
        let now = now_ms();
        if !first.is_empty() {
            database.execute_batch("CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)").unwrap();
        }
        for (id, input) in first {
            let data = serde_json::json!({ "role": "assistant", "modelID": "gpt-6.1-sol", "path": { "cwd": "/first" }, "time": { "created": now }, "tokens": tokens(*input) });
            database.execute("INSERT INTO message VALUES (?1, 's', ?2, ?3)", (id, now, data.to_string())).unwrap();
        }
        let Some(second) = second else { return };
        database.execute_batch("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT); CREATE TABLE session_v2 (id TEXT, directory TEXT); INSERT INTO session_v2 VALUES ('s', '/second')").unwrap();
        for (id, kind, input) in second {
            let data = serde_json::json!({ "model": { "providerID": "openai", "id": "gpt-6.1-sol" }, "time": { "created": now }, "tokens": tokens(*input) });
            database.execute("INSERT INTO session_message VALUES (?1, 's', ?2, ?3, ?4)", (id, kind, now, data.to_string())).unwrap();
        }
    }

    #[test]
    fn opencode_is_counted_from_both_of_its_versions() {
        let base = folder("opencode");
        let read = |name: &str, ledger: &mut Ledger| {
            let mut cwds = HashSet::new();
            read_opencode(&base.join(name), ledger, 0, &mut cwds);
            let mut cwds: Vec<String> = cwds.into_iter().collect();
            cwds.sort();
            (ledger.rows.values().map(|row| row.9).sum::<i64>(), cwds.join(","))
        };
        opencode(&base.join("first.db"), &[("m1", 1_000)], None);
        assert_eq!(read("first.db", &mut Ledger::default()), (1_000, "/first".into()));
        // Moved to version 2: what was there is in both tables and counts once.
        opencode(&base.join("moved.db"), &[("m1", 1_000)], Some(&[("m1", "assistant", 1_000), ("m2", "assistant", 5_000), ("m3", "compaction", 300), ("m4", "user", 70)]));
        let mut ledger = Ledger::default();
        assert_eq!(read("moved.db", &mut ledger), (6_300, "/first,/second".into()));
        // Installed as version 2, without the old table.
        opencode(&base.join("second.db"), &[], Some(&[("m5", "assistant", 40)]));
        assert_eq!(read("second.db", &mut Ledger::default()), (40, "/second".into()));
        // A database read by a version that knew only the old table is read again, though it has not changed.
        let key = format!("opencode:{}", base.join("moved.db").display());
        let signature = ledger.sources.values().next().unwrap().clone();
        let mut before = Ledger { sources: HashMap::from([(key, signature)]), ..Default::default() };
        assert_eq!(read("moved.db", &mut before).0, 6_300);
        assert_eq!(before.sources.len(), 1);
        fs::remove_dir_all(&base).unwrap();
    }
}
