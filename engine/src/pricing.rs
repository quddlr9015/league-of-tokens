//! Model names, makers and costs, the same rules as the server and the herdr mod. Prices come from the server's table
//! (GET /v1/pricing) in USD per million tokens, so tokens times a rate is micro-dollars.
use crate::scan::UsageRow;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// Model families by maker, in display order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Maker {
    Claude,
    Gpt,
    Gemini,
    Grok,
    Deepseek,
    Qwen,
    Kimi,
    Glm,
    Mistral,
    Llama,
    Other,
}

pub const MAKERS: [Maker; 11] = [
    Maker::Claude,
    Maker::Gpt,
    Maker::Gemini,
    Maker::Grok,
    Maker::Deepseek,
    Maker::Qwen,
    Maker::Kimi,
    Maker::Glm,
    Maker::Mistral,
    Maker::Llama,
    Maker::Other,
];

impl Maker {
    /// The maker's id, as the panel and the server name it.
    pub fn id(self) -> &'static str {
        match self {
            Maker::Claude => "claude",
            Maker::Gpt => "gpt",
            Maker::Gemini => "gemini",
            Maker::Grok => "grok",
            Maker::Deepseek => "deepseek",
            Maker::Qwen => "qwen",
            Maker::Kimi => "kimi",
            Maker::Glm => "glm",
            Maker::Mistral => "mistral",
            Maker::Llama => "llama",
            Maker::Other => "other",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Maker::Claude => "Claude",
            Maker::Gpt => "GPT",
            Maker::Gemini => "Gemini",
            Maker::Grok => "Grok",
            Maker::Deepseek => "DeepSeek",
            Maker::Qwen => "Qwen",
            Maker::Kimi => "Kimi",
            Maker::Glm => "GLM",
            Maker::Mistral => "Mistral",
            Maker::Llama => "Llama",
            Maker::Other => "Other",
        }
    }
}

const ANTHROPIC_FAMILIES: [&str; 6] = ["claude", "opus", "sonnet", "haiku", "fable", "mythos"];
const VENDOR_PREFIXES: [&str; 10] = ["anthropic", "openai", "azure", "bedrock", "vertex", "google", "litellm", "omniroute", "openrouter", "kiro"];

static OPENAI_O_SERIES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|-)o[34](-|$)").unwrap());
static OTHER_MAKERS: LazyLock<Vec<(Maker, Regex)>> = LazyLock::new(|| {
    [
        (Maker::Gemini, "gemini|gemma"),
        (Maker::Grok, "grok"),
        (Maker::Deepseek, "deepseek"),
        (Maker::Qwen, "qwen|qwq"),
        (Maker::Kimi, "kimi|moonshot"),
        (Maker::Glm, "glm|zhipu"),
        (Maker::Mistral, "mistral|mixtral|codestral|devstral|magistral|ministral"),
        (Maker::Llama, "llama"),
    ]
    .into_iter()
    .map(|(maker, pattern)| (maker, Regex::new(pattern).unwrap()))
    .collect()
});

/// Lowercase, with dots and underscores as hyphens.
pub fn canonical(model: &str) -> String {
    model.to_lowercase().replace(['.', '_'], "-")
}

fn is_anthropic(id: &str) -> bool {
    ANTHROPIC_FAMILIES.iter().any(|family| id.contains(family))
}

fn is_openai(id: &str) -> bool {
    id.contains("gpt") || id.contains("codex") || OPENAI_O_SERIES.is_match(id)
}

/// One spelling per model: lowercase, hyphenated, without a gateway's vendor prefix.
pub fn normalize_model(model: &str) -> String {
    let canonical = canonical(model);
    let id = canonical.rsplit('/').next().unwrap_or("");
    for vendor in VENDOR_PREFIXES {
        if let Some(rest) = id.strip_prefix(vendor).and_then(|rest| rest.strip_prefix('-')) {
            if is_anthropic(rest) || is_openai(rest) {
                return rest.to_string();
            }
        }
    }
    id.to_string()
}

/// The maker family of a model id, whichever tool ran it: a Claude model run through Codex is Claude.
pub fn model_maker(model: &str) -> Maker {
    let id = normalize_model(model);
    if is_anthropic(&id) {
        return Maker::Claude;
    }
    if is_openai(&id) {
        return Maker::Gpt;
    }
    OTHER_MAKERS.iter().find(|(_, pattern)| pattern.is_match(&id)).map(|(maker, _)| *maker).unwrap_or(Maker::Other)
}

const BUCKET_FLOORS: [f64; 4] = [0.0, 100_000.0, 200_000.0, 272_000.0];
const RATE_FIELDS: [&str; 6] = ["input", "output", "cache_read", "cache_write", "cache_write_1h", "cached_input"];

/// A rate that is set and not zero, as the table's || fallbacks read it.
fn rate(rates: &Value, field: &str) -> Option<f64> {
    rates.get(field).and_then(Value::as_f64).filter(|value| *value != 0.0)
}

/// The table entry whose match the model contains, else the table's default, else its first.
fn find_entry<'a>(table: &'a Value, model: &str) -> Option<&'a Value> {
    let models = table["models"].as_array()?;
    let matching = |candidate: &&Value| candidate["match"].as_str().is_some_and(|pattern| model.contains(&canonical(pattern)));
    models.iter().find(matching).or_else(|| models.iter().find(|candidate| candidate["match"] == table["default"])).or(models.first())
}

/// The entry's rates on day: the latest schedule that started on or before it wins, field by field.
fn rates_on(entry: &Value, day: &str) -> Value {
    let mut started: Vec<&Value> = entry["scheduled"]
        .as_array()
        .map(|schedules| schedules.iter().filter(|schedule| schedule["from"].as_str().is_some_and(|from| from <= day)).collect())
        .unwrap_or_default();
    started.sort_by(|a, b| a["from"].as_str().cmp(&b["from"].as_str()));
    let Some(schedule) = started.last() else { return entry.clone() };
    let mut resolved = entry.clone();
    for field in RATE_FIELDS {
        if let Some(value) = rate(schedule, field) {
            resolved[field] = value.into();
        }
    }
    if !schedule["high_context"].is_null() {
        resolved["high_context"] = schedule["high_context"].clone();
    }
    resolved
}

/// The high-context rates when the row's prompts reach the entry's threshold, else nothing.
fn high_tier(rates: &Value, bucket: u8) -> Value {
    let tier = &rates["high_context"];
    match tier["threshold_tokens"].as_f64() {
        Some(threshold) if BUCKET_FLOORS[bucket.min(3) as usize] >= threshold => tier.clone(),
        _ => Value::Null,
    }
}

/// Cost of one aggregated usage row in micro-dollars (not rounded). Claude and GPT use the shared
/// calculation; other makers use their own table, and makers without one cost nothing.
pub fn cost_micros(pricing: &Value, row: &UsageRow, day: &str) -> f64 {
    let maker = model_maker(&row.model);
    let model = normalize_model(&row.model);
    let table = match maker {
        Maker::Claude => &pricing["claude"],
        Maker::Gpt => &pricing["codex"],
        Maker::Gemini | Maker::Grok | Maker::Kimi | Maker::Glm | Maker::Deepseek => &pricing[maker.id()],
        _ => return 0.0,
    };
    let Some(entry) = find_entry(table, &model) else { return 0.0 };
    let rates = rates_on(entry, day);
    let high = high_tier(&rates, row.bucket);
    let input = rate(&high, "input").or(rate(&rates, "input")).unwrap_or(0.0);
    let output = rate(&high, "output").or(rate(&rates, "output")).unwrap_or(0.0);
    let tokens = |count: i64| count as f64;
    match maker {
        Maker::Claude => {
            let cache_read = rate(&high, "cached_input").or(rate(&rates, "cache_read")).unwrap_or(0.0);
            let cache_write = rate(&high, "cache_write").or(rate(&rates, "cache_write")).unwrap_or(0.0);
            let cache_write_1h = rate(&high, "cache_write_1h").or(rate(&rates, "cache_write_1h")).unwrap_or(cache_write);
            tokens(row.input) * input + tokens(row.output) * output + tokens(row.cache_read) * cache_read
                + tokens(row.cache_write_5m) * cache_write + tokens(row.cache_write_1h) * cache_write_1h
        }
        // OpenAI tables have no cache-write rate: writes bill as ordinary input.
        Maker::Gpt => {
            let cached_input = rate(&high, "cached_input").or(rate(&rates, "cached_input")).unwrap_or(0.0);
            tokens(row.input + row.cache_write_5m + row.cache_write_1h) * input + tokens(row.cache_read) * cached_input + tokens(row.output) * output
        }
        // A maker's own table: cache writes at its cache-write rate when it has one, else as input.
        _ => {
            let cache_read = rate(&high, "cached_input")
                .or(rate(&high, "cache_read"))
                .or(rate(&rates, "cache_read"))
                .or(rate(&rates, "cached_input"))
                .unwrap_or(0.0);
            let set = |rates: &Value, field: &str| rates.get(field).and_then(Value::as_f64);
            let cache_write = set(&high, "cache_write").or(set(&rates, "cache_write")).unwrap_or(input);
            let cache_write_1h = rate(&high, "cache_write_1h").or(rate(&rates, "cache_write_1h")).unwrap_or(cache_write);
            tokens(row.input) * input + tokens(row.output) * output + tokens(row.cache_read) * cache_read
                + tokens(row.cache_write_5m) * cache_write + tokens(row.cache_write_1h) * cache_write_1h
        }
    }
}
