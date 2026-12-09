//! The few lines the app writes itself (menu bar tooltip, notifications), in the panel's languages.
pub struct Texts {
    pub today: &'static str,
    pub week_rank: &'static str,
    pub chase: &'static str,
    pub click_to_open: &'static str,
    pub up_title: &'static str,
    pub passed_body: &'static str,
    pub moved_up: &'static str,
    pub someone: &'static str,
    pub passed_you_title: &'static str,
    pub passed_you_body: &'static str,
    pub new_ai_title: &'static str,
    pub new_ai_body: &'static str,
    /// A subscription's weekly and five-hour limits, when one resets, and a time left as days, hours and minutes.
    pub limit_week: &'static str,
    pub limit_session: &'static str,
    pub resets_in: &'static str,
    pub days: &'static str,
    pub hours: &'static str,
    pub minutes: &'static str,
    /// Between days and hours, or hours and minutes.
    pub unit_gap: &'static str,
    /// A notification when a subscription's limit passes 80% or 95%.
    pub limit_alert: &'static str,
}

const LANGUAGES: [(&str, Texts); 8] = [
    ("en", Texts {
        today: "Today {tokens} tokens, {cost} estimated",
        week_rank: "#{rank} this week",
        chase: "{gap} to pass {login}",
        click_to_open: "click to open",
        up_title: "Up to #{rank} this week",
        passed_body: "You passed {login}.",
        moved_up: "You moved up.",
        someone: "Someone",
        passed_you_title: "{login} passed you",
        passed_you_body: "You are #{rank}, {gap} tokens behind.",
        new_ai_title: "New AI: {label}",
        new_ai_body: "Your AI number {count} this month.",
        limit_week: "weekly",
        limit_session: "5h",
        resets_in: "resets in {time}",
        days: "{n}d",
        hours: "{n}h",
        minutes: "{n}m",
        unit_gap: " ",
        limit_alert: "{name}: {percent}% of the limit used",
    }),
    ("ko", Texts {
        today: "오늘 {tokens} 토큰, 추정 {cost}",
        week_rank: "이번 주 {rank}위",
        chase: "{login}님까지 {gap}",
        click_to_open: "누르면 열기",
        up_title: "이번 주 {rank}위로 올라섰어요",
        passed_body: "{login}님을 추월했어요.",
        moved_up: "순위가 올랐어요.",
        someone: "누군가",
        passed_you_title: "{login}님이 나를 추월했어요",
        passed_you_body: "지금 {rank}위, {gap} 토큰 차이예요.",
        new_ai_title: "새 AI 발견: {label}",
        new_ai_body: "이번 달 {count}번째로 써 본 AI예요.",
        limit_week: "주간",
        limit_session: "5시간",
        resets_in: "{time} 후 초기화",
        days: "{n}일",
        hours: "{n}시간",
        minutes: "{n}분",
        unit_gap: " ",
        limit_alert: "{name} 한도 {percent}% 사용",
    }),
    ("ja", Texts {
        today: "今日 {tokens} トークン、推定 {cost}",
        week_rank: "今週 {rank} 位",
        chase: "{login} まであと {gap}",
        click_to_open: "クリックで開く",
        up_title: "今週 {rank} 位に上がりました",
        passed_body: "{login} を抜きました。",
        moved_up: "順位が上がりました。",
        someone: "誰か",
        passed_you_title: "{login} に抜かれました",
        passed_you_body: "現在 {rank} 位、差は {gap} トークンです。",
        new_ai_title: "新しい AI: {label}",
        new_ai_body: "今月 {count} 個目の AI です。",
        limit_week: "週間",
        limit_session: "5時間",
        resets_in: "{time}後にリセット",
        days: "{n}日",
        hours: "{n}時間",
        minutes: "{n}分",
        unit_gap: "",
        limit_alert: "{name} の上限を {percent}% 使用",
    }),
    ("zh-Hans", Texts {
        today: "今天 {tokens} tokens，约 {cost}",
        week_rank: "本周第 {rank} 名",
        chase: "距离 {login} 还差 {gap}",
        click_to_open: "点击打开",
        up_title: "本周升到第 {rank} 名",
        passed_body: "你超过了 {login}。",
        moved_up: "你的名次上升了。",
        someone: "有人",
        passed_you_title: "{login} 超过了你",
        passed_you_body: "你现在第 {rank} 名，相差 {gap} tokens。",
        new_ai_title: "新 AI：{label}",
        new_ai_body: "这是你本月用的第 {count} 个 AI。",
        limit_week: "每周",
        limit_session: "5小时",
        resets_in: "{time}后重置",
        days: "{n}天",
        hours: "{n}小时",
        minutes: "{n}分钟",
        unit_gap: "",
        limit_alert: "{name} 额度已用 {percent}%",
    }),
    ("zh-Hant", Texts {
        today: "今天 {tokens} tokens，約 {cost}",
        week_rank: "本週第 {rank} 名",
        chase: "距離 {login} 還差 {gap}",
        click_to_open: "點擊開啟",
        up_title: "本週升到第 {rank} 名",
        passed_body: "你超過了 {login}。",
        moved_up: "你的名次上升了。",
        someone: "有人",
        passed_you_title: "{login} 超過了你",
        passed_you_body: "你現在第 {rank} 名，相差 {gap} tokens。",
        new_ai_title: "新 AI：{label}",
        new_ai_body: "這是你本月用的第 {count} 個 AI。",
        limit_week: "每週",
        limit_session: "5小時",
        resets_in: "{time}後重置",
        days: "{n}天",
        hours: "{n}小時",
        minutes: "{n}分鐘",
        unit_gap: "",
        limit_alert: "{name} 額度已用 {percent}%",
    }),
    ("es", Texts {
        today: "Hoy {tokens} tokens, {cost} estimados",
        week_rank: "#{rank} esta semana",
        chase: "{gap} para pasar a {login}",
        click_to_open: "haz clic para abrir",
        up_title: "Subes al #{rank} esta semana",
        passed_body: "Has pasado a {login}.",
        moved_up: "Has subido.",
        someone: "Alguien",
        passed_you_title: "{login} te ha pasado",
        passed_you_body: "Vas #{rank}, a {gap} tokens.",
        new_ai_title: "Nueva IA: {label}",
        new_ai_body: "Tu IA número {count} este mes.",
        limit_week: "semanal",
        limit_session: "5 h",
        resets_in: "se reinicia en {time}",
        days: "{n} d",
        hours: "{n} h",
        minutes: "{n} min",
        unit_gap: " ",
        limit_alert: "{name}: {percent}% del límite usado",
    }),
    ("fr", Texts {
        today: "Aujourd'hui {tokens} tokens, {cost} estimés",
        week_rank: "n° {rank} cette semaine",
        chase: "{gap} pour dépasser {login}",
        click_to_open: "cliquer pour ouvrir",
        up_title: "Vous passez n° {rank} cette semaine",
        passed_body: "Vous avez dépassé {login}.",
        moved_up: "Vous montez au classement.",
        someone: "Quelqu'un",
        passed_you_title: "{login} vous a dépassé",
        passed_you_body: "Vous êtes n° {rank}, à {gap} tokens.",
        new_ai_title: "Nouvelle IA : {label}",
        new_ai_body: "Votre IA n° {count} ce mois-ci.",
        limit_week: "hebdo",
        limit_session: "5 h",
        resets_in: "réinitialisé dans {time}",
        days: "{n} j",
        hours: "{n} h",
        minutes: "{n} min",
        unit_gap: " ",
        limit_alert: "{name} : {percent} % de la limite utilisée",
    }),
    ("de", Texts {
        today: "Heute {tokens} Tokens, {cost} geschätzt",
        week_rank: "Platz {rank} diese Woche",
        chase: "noch {gap} bis {login}",
        click_to_open: "klicken zum Öffnen",
        up_title: "Diese Woche auf Platz {rank}",
        passed_body: "Du hast {login} überholt.",
        moved_up: "Du bist aufgestiegen.",
        someone: "Jemand",
        passed_you_title: "{login} hat dich überholt",
        passed_you_body: "Du bist auf Platz {rank}, {gap} Tokens dahinter.",
        new_ai_title: "Neue KI: {label}",
        new_ai_body: "Deine KI Nummer {count} diesen Monat.",
        limit_week: "wöchentlich",
        limit_session: "5 Std.",
        resets_in: "zurückgesetzt in {time}",
        days: "{n} T.",
        hours: "{n} Std.",
        minutes: "{n} Min.",
        unit_gap: " ",
        limit_alert: "{name}: {percent} % des Limits verbraucht",
    }),
];

/// The offered language for a BCP 47 tag, as panel/strings.js picks it.
pub fn match_language(tag: &str) -> &'static str {
    let lower = tag.to_lowercase().replace('_', "-");
    if lower.starts_with("zh") {
        let traditional = ["hant", "-tw", "-hk", "-mo"].iter().any(|mark| lower.contains(mark));
        return if traditional { "zh-Hant" } else { "zh-Hans" };
    }
    let base = lower.split('-').next().unwrap_or("en");
    LANGUAGES.iter().map(|(code, _)| *code).find(|code| *code == base).unwrap_or("en")
}

pub fn texts_for(language: &str) -> &'static Texts {
    LANGUAGES.iter().find(|(code, _)| *code == language).map(|(_, texts)| texts).unwrap_or(&LANGUAGES[0].1)
}

/// A line with its {name} places filled in.
pub fn fill(template: &str, values: &[(&str, String)]) -> String {
    values.iter().fold(template.to_string(), |line, (name, value)| line.replace(&format!("{{{name}}}"), value))
}

/// A count as English compact notation writes it, with at most one decimal: 950, 1.2K, 3.4M, 5B.
pub fn compact(value: f64) -> String {
    const TIERS: [(f64, &str); 5] = [(1.0, ""), (1e3, "K"), (1e6, "M"), (1e9, "B"), (1e12, "T")];
    let size = value.abs();
    let round = |shown: f64| (shown * 10.0).round() / 10.0;
    let mut tier = TIERS.iter().rposition(|(floor, _)| size >= *floor).unwrap_or(0);
    let mut shown = round(size / TIERS[tier].0);
    if shown >= 1000.0 && tier + 1 < TIERS.len() {
        tier += 1;
        shown = round(size / TIERS[tier].0);
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let digits = if shown.fract() == 0.0 { format!("{shown:.0}") } else { format!("{shown:.1}") };
    format!("{sign}{digits}{}", TIERS[tier].1)
}
