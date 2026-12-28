// The League of Tokens panel: draws what the worker (src-tauri/src/worker.rs) reports and sends the person's
// choices back with orca.plugin.request. The whole panel is redrawn from `state` on each change.
import { FAMILIES, FAMILY_IDS, familyColor, familyDot, rankSplit, stackBar } from './families.js'
import { logo } from './logos.js'
import { createMap, usageColor, usageStep } from './map.js'
import { LANGUAGES, matchLanguage, stringsFor } from './strings.js'

/** The language Orca runs in, used while Settings says "System". */
const SYSTEM_LANGUAGE = matchLanguage(orca.locale)
let language = SYSTEM_LANGUAGE
let t = stringsFor(language)
/** A family's name; "other" is translated, the rest are brand names. */
const familyLabel = (family) => (family === 'other' ? t.otherFamily : FAMILIES[family]?.label ?? family)
const PREFS_KEY = 'panel-prefs'
const DAY_MS = 24 * 60 * 60 * 1000
/** Uploaded pictures are squares this many pixels wide, and the server takes at most 64 KB. */
const AVATAR_SIZE = 128
const AVATAR_MAX_BYTES = 64 * 1024
const AVATAR_COLORS = ['#1e8e5a', '#c15f3c', '#a43f86', '#3e4fa8', '#9a4a21', '#5b6676']
/** Ready-made pictures in panel/avatars/; picking one uploads it like a photo of your own. */
const AVATAR_TEMPLATES = [
  'knight', 'wizard', 'ninja', 'viking', 'archer', 'robot', 'pirate', 'king',
  'fox', 'cat', 'shiba', 'panda', 'rabbit', 'penguin', 'raccoon', 'tiger'
]
/** Invite links open the server's invite page, which shows the code and how to join. */
const INVITE_ORIGIN = 'https://tokenmonster.app/join/'
const SITE_URL = 'https://tokenmonster.app/'
/** The plugin's page on Orca's site, whose Open in Orca button shows it in Orca with its Update button. */
const PLUGIN_PAGE = 'https://orca.dev/plugins/quddlr9015/ai-token-ranking'
/** The desktop app's own updater (absent in Orca), from app/bridge.js in the desktop app. */
const desktopApp = orca.desktopApp ?? null
const LEAGUE_ERRORS = ['no_league', 'league_full', 'too_many_leagues', 'bad_invite_code', 'bad_league_name', 'not_owner']

const state = {
  overview: null,
  board: null,
  boardError: null,
  countryBoard: null,
  selectedCountry: null,
  /** The signed-in user's leagues, null until asked for; the board of the chosen one. */
  leagues: null,
  leagueBoard: null,
  /** 'create' or 'join' while that window is open over the Ranking tab. */
  leagueDialog: null,
  /** Whose skills the skills card shows: 'all', 'claude' or 'codex'. */
  skillService: 'all',
  /** Whether the skills card lists the skills left out of it. */
  showHiddenSkills: false,
  /** What is typed in the league window, kept across redraws, and why the server refused it. */
  leagueDraft: '',
  leagueError: null,
  confirmingLeave: false,
  inviteCopied: false,
  /** A day inside the shown period; null shows the current one. */
  boardDate: null,
  /** The full ranking's page shown (null: yours), and the board's later hundreds by their offset, as they are asked for. */
  boardPage: null,
  boardPages: {},
  /** This month's worldwide board, which sets everyone's tier; undefined until asked for, null when it failed. */
  season: undefined,
  seasonError: null,
  /** Whether the board above is from before the last upload; it stays shown, so tiers do not blink, until the new one comes. */
  seasonStale: false,
  /** The user's last three saved seasons, newest first ({ season: "YYYY-MM", rank, participants }), null until asked for. */
  pastMonths: null,
  prefs: {
    tab: 'usage', scope: 'people', period: 'month', family: 'all', country: 'all', league: null, mapLayer: 'usage',
    countryMeasure: 'total', language: 'system',
    /** 'system' follows Orca's or the system's appearance; 'light' and 'dark' keep that one. */
    theme: 'system',
    /** The look: 'classic' (style.css as it was) or one of the new skins (skins/skins.css). */
    /** New people start on Token Monster; saved preferences keep the skin people picked. */
    skin: 'monster',
    /** Skills left out of the skills card, by name. */
    hiddenSkills: [],
    /** The daily chart: the last 7 or 30 days, in 'tokens' or 'cost'. */
    chartDays: 30,
    chartMeasure: 'tokens',
    /** The period the Activity card shows: week, month or lifetime. */
    recordPeriod: 'week',
    /** Token Monster's room colour: peach, milk, mint, sky, lemon or lilac. */
    room: 'peach',    /** Monster's partner monster (0 to 6) when signed out; signed in, the account's is used. */    partner: null
  },
  /** Pictures as data URLs by their address; the panel cannot load remote images, so the worker fetches them. */
  avatars: {},
  confirmingDelete: false,
  /** Whether the profile picture window is open over the Usage tab. */
  avatarPicker: false,
  /** Whether the account window (username, sign-ins, sign out) is open over the Usage tab. */
  accountPanel: false,
  /** The username being typed in Settings, kept across redraws; null shows the account's. */
  loginDraft: null,
  /** The handle being typed in the account window, kept across redraws, and why the server refused it. */
  handleDraft: null,
  handleError: null,
  loginError: null,
  /** The login of the person whose card is open over the ranking, or null. */
  player: null,
  /** True while the season's tier table is open over the Usage tab. */
  tierTable: false,
  /** The name of the dropdown whose menu is open, or null. */
  openDropdown: null,
  actionError: null,
  /** Why the folder last picked in Settings was not added, or null. */
  folderError: null,
  /** The report for someone whose usage does not show, once asked for: { text } or { error }; and that it was just copied. */
  report: null,
  reportCopied: false,
  /** In the desktop app: the downloaded update, { version, required }, or null. */
  appUpdate: null
}
/** Picture addresses already asked of the worker, so a failed one is not asked again on every redraw. */
const requestedAvatars = new Set()
/** Picture addresses drawn in the current redraw without the picture yet. */
const wantedAvatars = new Set()
/** What is being loaded now: 'leagues', 'months', or a board key. */
const loading = new Set()

const ICONS = {
  flame: '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M13 2c1 5-2 6-1 9 2-1 3-3 3-5 4 3 6 7 5 11a8.3 8.3 0 0 1-16-1c-.4-3.3 1.2-6.1 4-9 0 2 .4 3 1.3 4C9 7 12 5 13 2Zm0 11c-.3 2-3.5 3-3.5 5a2.6 2.6 0 0 0 5.2 0c0-1.7-1.2-2.6-1.7-5Z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12.5 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
  sliders: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  menubar: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/>',
  palette: '<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  ranking: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  up: '<path d="M7 17 17 7"/><path d="M8 7h9v9"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  pulse: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>'
}

const icon = (name, size = 16) =>
  '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + '</svg>'

const PROVIDER_NAMES = { github: 'GitHub', google: 'Google' }
/** Google's "G" in its own colours, as its sign-in guidelines ask. */
const GOOGLE_G = '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
  '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
  '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
  '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>'
const providerIcon = (provider, size = 15) => (provider === 'google'
  ? '<svg width="' + size + '" height="' + size + '" viewBox="0 0 48 48" aria-hidden="true">' + GOOGLE_G + '</svg>'
  : icon('github', size))
/** Same rule as the server: 3 to 39 letters, digits and hyphens, a letter or digit at each end. */
/** The server's rule: 2 to 39 letters of any language, digits and hyphens, starting and ending with a letter or digit. */

/** Text from the worker or the server goes into the page only through this. */
const esc = (value) =>
  String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

// Token counts read as 12.3M / 4.5B in every language, as on the leaderboard and in Herdr.
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const tokens = (value) => compact.format(value)
const money = (value) => '$' + value.toLocaleString('en', { maximumFractionDigits: value >= 100 ? 0 : 2 })
const count = (value) => value.toLocaleString(language)
let relative = new Intl.RelativeTimeFormat(language, { numeric: 'auto' })
// Days are the person's own: today in this computer's time zone, as YYYY-MM-DD.
const localToday = () => new Date().toLocaleDateString('sv-SE')
const shiftDay = (day, days) => new Date(Date.parse(day + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10)
const shortDay = (day) =>
  new Date(day + 'T00:00:00Z').toLocaleDateString(language, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const monthName = (day) =>
  new Date(day + 'T00:00:00Z').toLocaleDateString(language, { month: 'long', year: 'numeric', timeZone: 'UTC' })
const failureText = (failure) => (failure instanceof Error ? failure.message : String(failure))
let regionNames = new Intl.DisplayNames([language], { type: 'region' })
const countryName = (code) => regionNames.of(code) ?? code
/** The flag emoji for an ISO 3166-1 alpha-2 code, from its two regional indicator letters. */
const flag = (code) => String.fromCodePoint(...[...code].map((letter) => 0x1f1a5 + letter.charCodeAt(0)))

function ago(ms) {
  const seconds = Math.round((ms - Date.now()) / 1000)
  if (seconds > -45) return t.justNow
  if (seconds > -3600) return relative.format(Math.round(seconds / 60), 'minute')
  if (seconds > -86400) return relative.format(Math.round(seconds / 3600), 'hour')
  return relative.format(Math.round(seconds / 86400), 'day')
}

/** A flag after a login, for accounts that chose to show theirs. */

/** The person's picture once the worker has fetched it, else their initial on a color picked from the login. */
function avatar(login, size, url = null) {
  const style = 'width:' + size + 'px;height:' + size + 'px'
  const picture = url && state.avatars[url]
  if (picture) return '<img class="avatar" style="' + style + '" src="' + esc(picture) + '" alt="">'
  if (url) wantedAvatars.add(url)
  let hash = 0
  for (const char of login) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  const color = AVATAR_COLORS[hash % AVATAR_COLORS.length]
  return '<span class="avatar" style="' + style + ';font-size:' + Math.round(size * 0.42) + 'px;background:' + color + '">' + esc(Array.from(login)[0] ?? '') + '</span>'
}

/** A button showing the current choice and, while open, its menu; a pick goes to pickOption under `name`. Options are [value, label] pairs. */
function dropdown(name, label, options, selected, markOnly = false) {
  const open = state.openDropdown === name
  const current = options.find(([value]) => value === selected) ?? options[0]
  // An option's third item, when there is one, is a mark drawn before its text (an AI maker's logo, a flag).
  const marked = ([, text, mark = '']) => mark + esc(text)
  // markOnly: closed, the button shows the choice's mark alone (its name is in the menu and the tooltip), to save room.
  const shown = markOnly && current[2] ? current[2] : marked(current)
  const menu = open
    ? '<div class="dropdown-menu" role="listbox" aria-label="' + esc(label) + '">' + options.map((option) =>
      '<button type="button" role="option" aria-selected="' + (option[0] === selected) + '" data-action="dropdown-pick" data-value="' + esc(name + ':' + option[0]) + '">' +
      '<span class="dropdown-check">' + (option[0] === selected ? icon('check', 13) : '') + '</span>' + marked(option) + '</button>').join('') + '</div>'
    : ''
  return '<div class="dropdown' + (markOnly ? ' mark-only' : '') + '"><button type="button" class="select" data-action="dropdown" data-value="' + name + '" aria-haspopup="listbox" aria-expanded="' + open + '" aria-label="' + esc(label) + '" title="' + esc(current[1]) + '">' +
    '<span class="dropdown-text">' + shown + '</span>' + icon('down', 14) + '</button>' + menu + '</div>'
}

/** Options are [value, label] pairs; a third item set to true disables that option alone. */
function segmented(name, options, selected, disabled = false) {
  return '<div class="segmented" role="group">' + options.map(([value, label, off = false]) =>
    '<button type="button" data-action="' + name + '" data-value="' + value + '" aria-pressed="' + (value === selected) + '"' + (disabled || off ? ' disabled' : '') + '>' + label + '</button>'
  ).join('') + '</div>'
}

function notice(title, body, tone = '') {
  return '<div class="notice ' + tone + '"><div class="title">' + esc(title) + '</div><div class="small">' + esc(body) + '</div></div>'
}

// ---- Tiers ----

/**
 * Tiers from lowest to highest, as in ranked games: a tier covers the top 'top' share of this month's worldwide board
 * (Gold is the top half, Challenger the top 1%). Names are t.tierNames in this order; the emblems are panel/tiers/<id>.png.
 * Each tier's colour is the CSS variable --tier-<id>, a darker shade in the light theme so its name stays readable.
 */
const TIERS = [
  { id: 'iron', top: 1 }, { id: 'bronze', top: 0.88 }, { id: 'silver', top: 0.7 }, { id: 'gold', top: 0.5 }, { id: 'platinum', top: 0.35 },
  { id: 'emerald', top: 0.22 }, { id: 'diamond', top: 0.12 }, { id: 'master', top: 0.06 }, { id: 'grandmaster', top: 0.03 }, { id: 'challenger', top: 0.01 }
]
/**
 * The new skins keep the same ten tiers underneath but show them as fewer levels, each starting at a tier:
 * Pace as five runners from Warm-up to Ultrarunner (two tiers each; small, a level is five bars filled up to it),
 * the whale skins as seven sea creatures from Plankton to Blue whale (Iron and Bronze are Plankton, as is no usage yet;
 * then Silver, Gold, Platinum and Emerald, Diamond, Master and Grandmaster, Challenger). Each level has its own picture
 * and colour (--level-<n>). Monster keeps the ranked-game tiers; its plush monsters are company, not levels.
 */
const LEVEL_STARTS = { pace: [0, 2, 4, 6, 8], 'whale-sticker': [0, 2, 3, 4, 6, 7, 9] }
const pace = () => state.prefs.skin === 'pace'
const whale = () => state.prefs.skin.startsWith('whale')
const monster = () => state.prefs.skin === 'monster'
/** Skins that draw characters (skins/<skin>/<n>.png) beside the settings window's sections. */
const creatures = () => whale() || monster()
const levels = () => LEVEL_STARTS[state.prefs.skin] ?? null
/** The level a tier is in, in the skin shown (Classic: the tier itself). */
const paceLevel = (tier) => (levels() ? levels().findLastIndex((start) => tier >= start) : tier)
/** The first tier of the level a tier is in, and the first tier of the next level (past the last one: TIERS.length). */
const levelStart = (tier) => (levels() ? levels()[paceLevel(tier)] : tier)
const nextLevel = (tier) => (levels() ? levels()[paceLevel(tier) + 1] ?? TIERS.length : tier + 1)
const tierColor = (tier) => (levels() ? 'var(--level-' + paceLevel(tier) + ')' : 'var(--tier-' + TIERS[tier].id + ')')
/** The lowest place a tier reaches on a board of 'participants'; first place always reaches every tier. */
const tierCutoff = (tier, participants) => Math.max(1, Math.floor(TIERS[tier].top * participants))
const tierOf = (rank, participants) => TIERS.findLastIndex((_, tier) => rank <= tierCutoff(tier, participants))
const DIAMOND = TIERS.findIndex((tier) => tier.id === 'diamond')

/**
 * A tier this season. With the season's token thresholds (Iron to Diamond, set from last season and fixed for this one),
 * this month's tokens decide up to Diamond and the place on the board decides Master and above; a season without
 * thresholds goes by place alone. No usage, no tier.
 */
function seasonTier(monthTokens, rank, season) {
  if (!season.thresholds) return rank ? tierOf(rank, season.participants) : null
  if (!(monthTokens > 0)) return null
  const byTokens = season.thresholds.findLastIndex((minimum) => monthTokens >= minimum)
  if (byTokens < DIAMOND || !rank) return byTokens
  return Math.max(DIAMOND, tierOf(rank, season.participants))
}
/** Classic and Monster keep the ranked-game names; Pace and the whale skins name their levels. */
const tierName = (tier) => (whale() ? t.whaleLevels : pace() ? t.paceLevels : t.tierNames)[paceLevel(tier)]

/** A tier's emblem; null draws the unranked one. */
/** The skins and their names; Classic keeps the original pictures, the others share the flat ones in skins/. */
const SKINS = [['monster', 'Token Monster'], ['classic', 'League of Tokens'], ['pace', 'Pace'], ['whale-sticker', 'Ocean']]
const skinPicture = (folder, id) => (state.prefs.skin === 'classic' ? folder + '/' + id + '.png' : 'skins/' + folder + '/' + id + '.svg')
/** The name and mark at the top of the panel and the settings window, in the skin shown. */
function brand() {
  if (whale()) return '<img class="brand-logo whale" src="skins/' + state.prefs.skin + '/6.png" alt="">' + t.whaleBrand
  if (monster()) return '<img class="brand-logo" src="logo.png" alt="">Token Monster'
  if (pace()) return '<span class="brand-pace">Pace<i>.</i></span>'
  return '<img class="brand-logo" src="logo.png" alt="">Token Monster'
}

function emblem(tier, size, className = '') {
  const id = tier === null ? 'iron' : TIERS[tier].id
  // The whale skins draw each level's creature; small, it stands in for the tier's mark.
  const folder = whale() ? 'skins/' + state.prefs.skin + '/' : 'skins/levels/'
  // Monster sews each tier as a felt patch (skins/monster/tiers/<id>.png).
  const src = levels() ? folder + (tier === null ? 0 : paceLevel(tier)) + '.png' : monster() ? 'skins/monster/tiers/' + id + '.png' : skinPicture('tiers', id)
  return '<img class="emblem' + (tier === null ? ' unranked' : '') + (className ? ' ' + className : '') + '" src="' + src + '" width="' + size + '" height="' + size + '" alt="">'
}

/** Someone's tier from this month's worldwide board, or null when that board does not list them. */
/**
 * Who a board line is: its handle, the account's own name, or its login on servers from before handles. Names shown
 * (logins) may be shared, so lines are told apart by this.
 */
const idOf = (entry) => entry.handle ?? entry.login
/** The signed-in account, as idOf names board lines. */
const myId = () => (state.overview.account ? state.overview.account.handle ?? state.overview.account.login : null)

function tierFor(id) {
  const season = state.season
  if (!season) return null
  const line = id === myId() ? season.mine : season.entries.find((entry) => idOf(entry) === id)
  return line ? seasonTier(line.tokens, line.rank, season) : null
}

/** A small emblem and the tier name, or nothing without a tier. */
function tierLabel(tier) {
  if (tier === null) return ''
  return '<span class="tier-label">' + emblem(tier, 14) + tierName(tier) + '</span>'
}


// ---- Record ----

const rankText = (rank) => t.rank(count(rank))
const monthLong = (day) => new Date(day + 'T00:00:00Z').toLocaleDateString(language, { month: 'long', timeZone: 'UTC' })
const monthShort = (day) => new Date(day + 'T00:00:00Z').toLocaleDateString(language, { month: 'short', timeZone: 'UTC' })

/** The profile: picture, name, the tiers of the last three saved seasons, and under the name the button that scans and uploads again. */
function profileHeader(overview) {
  const account = overview.account
  const seasons = (state.pastMonths ?? []).map((month) => {
    // The server saves the tier a season ended on; seasons saved before it did go by place.
    const past = month.tier ?? tierOf(month.rank, month.participants)
    return '<span class="season">' + emblem(past, 16) + esc(monthShort(month.season + '-01')) + ' ' + tierName(past) + '</span>'
  }).join('')
  const standing = seasonStanding()
  // The picture and the labelled button both open the account window, where the picture and the name are changed; an image dropped on the picture is uploaded.
  const name = '<div class="p-name">' + esc(account.login) +
    '<button class="p-account" data-action="account-panel" title="' + esc(t.accountSettings) + '">' + icon('settings', 13) + t.editProfile + '</button></div>'
  return '<section class="profile">' + emblem(tierFor(myId()), 120, 'ghost') +
    '<div class="p-row"><button class="avatar-edit avatar-drop" data-action="account-panel" title="' + esc(t.accountSettings) + '" aria-label="' + esc(t.accountSettings) + '">' +
    avatar(account.login, 52, account.avatarUrl) + '</button>' +
    '<div class="p-text">' + name + standing.line +
    (seasons ? '<div class="seasons">' + seasons + '</div>' : '') + '</div></div>' + standing.progress + '</section>'
}

/**
 * This month's tier for the profile: a line with the tier, the place and the share of the board at or above it, and a bar
 * to the next tier, whose goal is the tokens of whoever holds that tier's lowest place when the board lists them, else that place.
 */
function seasonStanding() {
  const season = state.season
  const mine = season?.mine
  const tier = mine ? seasonTier(mine.tokens, mine.rank, season) : null
  // The tier line opens the season's tier table.
  const open = ' data-action="tier-table" role="button" tabindex="0"'
  if (tier === null || !mine.rank) return { line: '<div class="standing"' + open + '>' + emblem(null, 16) + '<span class="muted">' + t.unrankedTier + '</span></div>', progress: '' }
  const share = Math.max(0.1, Math.round((mine.rank / season.participants) * 1000) / 10)
  // Below Diamond a token threshold sets the tier, so the share of the board would only confuse it.
  const shareText = season.thresholds && tier < DIAMOND ? '' : ' · ' + t.topShare(share)
  const line = '<div class="standing"' + open + '>' + emblem(tier, 16) + '<b style="color:' + tierColor(tier) + '">' + tierName(tier) + '</b>' +
    '<span class="muted">· ' + t.season(monthLong(localToday())) + ' <b class="num">' + rankText(mine.rank) + '</b>' + shareText + '</span>' + icon('right', 12) + '</div>'
  const next = nextLevel(tier)
  if (next >= TIERS.length) return { line, progress: '' }
  const bar = (filled, goal, end) => '<div class="progress" style="--tier:' + tierColor(next) + ';--tier-dim:' + tierColor(tier) + '"><div class="progress-track"><i style="width:' + Math.min(1, filled) * 100 + '%"></i></div>' +
    '<div class="progress-text"><span>' + goal + '</span><span class="num">' + end + '</span></div></div>'
  // Below Diamond, the next tier is a number of tokens away.
  if (season.thresholds && next <= DIAMOND) {
    const from = season.thresholds[levelStart(tier)]
    const to = season.thresholds[next]
    return { line, progress: bar((mine.tokens - from) / (to - from), t.toNextTier('<b>' + tierName(next) + '</b>', tokens(to - mine.tokens)), t.tokensUnit(tokens(to))) }
  }
  const here = tierCutoff(levelStart(tier), season.participants)
  const target = tierCutoff(next, season.participants)
  const filled = here === target ? 1 : (here - mine.rank + 1) / (here - target + 1)
  const holder = season.entries.find((entry) => entry.rank === target)
  const goal = holder ? t.toNextTier('<b>' + tierName(next) + '</b>', tokens(Math.max(0, holder.tokens - mine.tokens))) : t.toNextTierRank('<b>' + tierName(next) + '</b>', count(target))
  return { line, progress: bar(filled, goal, rankText(target)) }
}

/** The season's tiers (Pace: its levels) from the top: what each one takes, with the user's own marked. */
function tierTable() {
  const season = state.season
  const mine = season?.mine
  const own = mine ? seasonTier(mine.tokens, mine.rank, season) : null
  const rule = (tier) => {
    if (!season?.thresholds) return t.topShare(Math.round(TIERS[tier].top * 100))
    // Classic names Diamond as the floor of the top tiers; Pace's levels have no Diamond to name.
    if (tier > DIAMOND) return (levels() ? t.topShare : t.tierTopRule)(Math.round(TIERS[tier].top * 100))
    return tier === 0 ? t.tierIronRule : t.tierAtLeast(tokens(season.thresholds[tier]))
  }
  // A level's rule is its first tier's.
  const rows = TIERS.map((_, tier) => tier).filter((tier) => levelStart(tier) === tier).reverse().map((tier) => {
    const here = own !== null && levelStart(own) === tier
    return '<div class="tier-row' + (here ? ' own' : '') + '" style="--tier:' + tierColor(tier) + '">' + emblem(tier, 30) +
    '<span class="name" style="color:' + tierColor(tier) + '">' + tierName(tier) + '</span><span class="rule num">' + rule(tier) + '</span>' +
    (here ? '<span class="here">' + t.you + '</span>' : '') + '</div>'
  }).join('')
  return '<div class="picker-backdrop"><div class="picker tier-table" role="dialog" aria-modal="true" aria-label="' + esc(t.tierTableTitle(monthLong(localToday()))) + '">' +
    '<div class="picker-head">' + t.tierTableTitle(monthLong(localToday())) +
    '<button class="icon-button" data-action="overlay-close" aria-label="' + t.close + '">' + icon('close', 15) + '</button></div>' +
    '<div class="tier-rows">' + rows + '</div><p class="muted small">' + (season?.thresholds ? t.thresholdNote : t.tierRule) + '</p></div></div>'
}

/** Before signing in: this month's tokens, and that signing in gives a tier. */
function tierCard(overview) {
  return '<section class="card"><h2 title="' + esc(t.tierRule) + '">' + t.season(monthLong(localToday())) + '<small>' + t.globalLeague + '</small></h2>' +
    '<div class="tier">' + emblem(null, 44) + '<div><div class="tier-name muted">' + t.unrankedTier + '</div>' +
    '<div class="tier-sub">' + t.tokensUnit('<span class="num">' + tokens(overview.month.tokens) + '</span>') + '</div></div></div>' +
    '<p class="card-note">' + t.unrankedSignIn + '</p></section>'
}

/** Today, this week and this month: the cost large, the tokens under it. */
/** Today, this week and this month, and for a signed-in account everything it has uploaded. */
/**
 * What every skin's daily chart shares: the last 7 or 30 days in tokens or cost and the buttons that choose them,
 * each day's amount, its line for the readout under the chart, and the day names under the bars (each weekday for a
 * week; for a month each Monday's date, with a line on Mondays, so any bar's day can be counted from them).
 */
function dailyChart(overview, slots = null) {
  const span = slots ? slots.length : state.prefs.chartDays
  // The Activity card's period chart is always in tokens; the whale skins keep their buttons.
  const inCost = !slots && state.prefs.chartMeasure === 'cost'
  const days = slots ?? overview.recent.slice(-span)
  const past = days.filter((day) => !day.future)
  const todayAt = Math.max(0, days.findIndex((day) => day.day === localToday()))
  const lastAt = slots ? todayAt : days.length - 1
  const amountOfUsage = (usage) => (usage ? (inCost ? usage.cost : usage.tokens) : 0)
  const amountOf = (day) => Object.values(day.families).reduce((total, usage) => total + amountOfUsage(usage), 0)
  const sum = (day, field) => Object.values(day.families).reduce((total, usage) => total + usage[field], 0)
  const dateOf = (day) => new Date(day + 'T00:00:00Z')
  const fullDay = (day) => dateOf(day).toLocaleDateString(language, { month: 'short', day: 'numeric', weekday: 'short', timeZone: 'UTC' })
  const shortDate = (day) => dateOf(day).toLocaleDateString(language, { month: 'numeric', day: 'numeric', timeZone: 'UTC' }).replace(/\. /g, '/').replace(/\.$/, '')
  const shown = (amount) => (inCost ? money(amount) : tokens(amount))
  const best = past.reduce((top, day) => (amountOf(day) > amountOf(top) ? day : top), past[0])
  const names = days.map((day, index) => {
    // Today under its own bar; in the last column it keeps inside the chart's right edge.
    if (index === lastAt) return '<span class="today' + (index === days.length - 1 ? ' end' : '') + '">' + t.todayAxis + '</span>'
    if (span <= 7) return '<span>' + dateOf(day.day).toLocaleDateString(language, { weekday: 'short', timeZone: 'UTC' }) + '</span>'
    // A Monday right next to today would run into "today".
    return dateOf(day.day).getUTCDay() === 1 && Math.abs(index - lastAt) > 2 ? '<span>' + shortDate(day.day) + '</span>' : '<span></span>'
  }).join('')
  // Each maker's share: of the period's days for a period chart, else of the last 30 days.
  const mix = slots
    ? overview.mix.map((part) => ({ family: part.family, tokens: days.reduce((total, day) => total + (day.families[part.family]?.tokens ?? 0), 0) })).filter((part) => part.tokens > 0)
    : overview.mix
  const mixTotal = Math.max(1, mix.reduce((total, part) => total + part.tokens, 0))
  const restLine = (whale() ? t.seaDeepest : t.chartBest)(shortDay(best.day), shown(amountOf(best)))
  return {
    span,
    days,
    amountOf,
    amountOfUsage,
    shown,
    best,
    peak: Math.max(inCost ? 0.01 : 1, ...days.map(amountOf)),
    average: past.reduce((total, day) => total + amountOf(day), 0) / Math.max(1, past.length),
    totals: { tokens: days.reduce((total, day) => total + sum(day, 'tokens'), 0), cost: days.reduce((total, day) => total + sum(day, 'cost'), 0) },
    // The most used maker sits at the bottom of every bar, so the bars read alike.
    order: overview.mix.map((part) => part.family),
    // What a day's bar carries: its line for the readout, and whether it starts a week.
    marks: (day) => (span > 7 && dateOf(day.day).getUTCDay() === 1 ? ' monday' : '') + '" data-tip="' + esc(fullDay(day.day) + ' · ' + t.tokensUnit(tokens(sum(day, 'tokens'))) + ' · ' + money(sum(day, 'cost'))),
    controls: '<div class="chart-controls">' + segmented('chart-days', [['7', t.dayCount(7)], ['30', t.dayCount(30)]], String(span)) +
      segmented('chart-measure', [['tokens', t.tokens], ['cost', t.cost]], inCost ? 'cost' : 'tokens') + '</div>',
    dayNames: '<div class="day-names" style="--days:' + span + '">' + names + '</div>',
    // Under the chart: the day under the pointer, or else the biggest day; then each maker's share, when there are several.
    foot: '<div class="chart-foot"><small class="chart-readout num" data-rest="' + esc(restLine) + '">' + esc(restLine) + '</small>' +
      (mix.length > 1 ? '<span class="legend">' + mix.map((part) => '<span>' + familyDot(part.family) + familyLabel(part.family) + ' <b class="num">' + Math.round((part.tokens / mixTotal) * 100) + '%</b></span>').join('') + '</span>' : '') + '</div>'
  }
}

/** The average of the days shown, as a dashed line across the bars at level (0 to 1 of the tallest). */
const averageLine = (chart) => chart.average > 0
  ? '<div class="chart-average" style="--level:' + chart.average / chart.peak + '"><span class="num">' + t.chartAverage(chart.shown(chart.average)) + '</span></div>'
  : ''

/**
 * The days a period's chart draws: this week Monday to Sunday, this month from the 1st to its last day (days still
 * ahead are empty), or, for all time, the last 30 days.
 */
function recordDays(overview, period) {
  if (period === 'lifetime') return overview.recent.slice(-30)
  const today = localToday()
  const first = period === 'week' ? shiftDay(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7)) : today.slice(0, 8) + '01'
  const days = []
  for (let day = first; period === 'week' ? days.length < 7 : day.startsWith(first.slice(0, 8)); day = shiftDay(day, 1)) {
    days.push(overview.recent.find((known) => known.day === day) ?? { day, families: {}, future: day > today })
  }
  return days
}

/**
 * Activity's summary: a period (this week, this month, all time), its tokens large with what they would cost at API
 * prices under them, and its days as bars split by AI maker, with a scale on the left and the average across.
 */
function chartCard(overview) {
  const lifetime = overview.account?.lifetime
  const period = state.prefs.recordPeriod === 'lifetime' && !lifetime ? 'week' : state.prefs.recordPeriod
  const chart = dailyChart(overview, recordDays(overview, period))
  const totals = period === 'lifetime' ? lifetime : overview[period]
  const details = [t.costWorth(money(totals.cost))]
  // Commits only mean something to people who code on GitHub, so only they see them; the server keeps none for all time.
  if (period !== 'lifetime' && overview.account && signedInWithGitHub(overview.account) && totals.commits > 0) details.push(t.commitCount(count(totals.commits)))
  if (period === 'lifetime') details.push(t.lifetimeSince(new Date(lifetime.since + '-01T00:00:00Z').toLocaleDateString(language, { year: 'numeric', month: 'long', timeZone: 'UTC' })))
  const periods = [['week', t.thisWeek], ['month', t.thisMonth], ...(lifetime ? [['lifetime', t.lifetime]] : [])]
  const bars = chart.days.map((day) => {
    const segments = chart.order.filter((family) => chart.amountOfUsage(day.families[family]) > 0)
    if (segments.length === 0) return '<div class="bar empty' + (day.future ? ' future' : '') + chart.marks(day) + '"></div>'
    return '<div class="bar' + chart.marks(day) + '">' + segments.map((family) =>
      '<span style="height:' + (chart.amountOfUsage(day.families[family]) / chart.peak) * 100 + '%;--c:' + familyColor(family) + '"></span>').join('') + '</div>'
  }).join('')
  const scale = '<div class="chart-scale num"><span>' + chart.shown(chart.peak) + '</span><span>' + chart.shown(chart.peak / 2) + '</span><span>0</span></div>'
  return '<section class="card chart-card">' + segmented('record-period', periods, period) +
    '<div class="record-hero"><span class="num big">' + tokens(totals.tokens) + '<small>' + t.tokens + '</small></span><small class="num">' + esc(details.join(' · ')) + '</small></div>' +
    // All time has no days of its own to draw, so it shows the last 30 and says so.
    (period === 'lifetime' ? '<h2>' + t.lastDays(30) + '</h2>' : '') +
    '<div class="chart-wrap">' + scale + '<div class="chart" style="--days:' + chart.span + '">' + bars + averageLine(chart) + '</div></div>' +
    chart.dayNames + chart.foot + '</section>'
}

/** The models used most over the last 30 days, a line each: name, share bar, tokens, cost and share; up to shown of them. */
function modelsCard(overview, shown) {
  const total = Math.max(1, overview.last30.tokens)
  const rows = overview.topModels.slice(0, shown).map((model) => {
    const share = (model.tokens / total) * 100
    return '<div class="model-row"><strong title="' + esc(model.model) + '">' + esc(model.model) + '</strong>' +
      '<div class="meter"><span style="width:' + share + '%;background:' + familyColor(model.family) + '"></span></div>' +
      '<span class="num">' + tokens(model.tokens) + '</span><small class="num">' + money(model.cost) + '</small><small class="num">' + Math.round(share) + '%</small></div>'
  }).join('')
  return '<section class="card"><h2>' + t.topModels + '</h2>' + (rows || '<div class="empty-text small">' + t.noUsage + '</div>') + '</section>'
}

// ---- Subscription limits ----

/** The services whose limits the worker reads (src-tauri/src/limits.rs), with their names and logos. */
const SERVICES = [['claude', 'Claude', 'claude'], ['codex', 'Codex', 'gpt'], ['antigravity', 'Antigravity', 'antigravity']]
const IS_MAC = /Mac/.test(navigator.platform || navigator.userAgent)

/** The time to a reset as its two largest units, "3d 15h", "20h 5m" or "42m"; a zero second unit is left out. */
function timeLeft(ms) {
  const total = Math.max(1, Math.floor(ms / 60000))
  const [days, hours, minutes] = [Math.floor(total / 1440), Math.floor(total / 60) % 24, total % 60]
  const [first, second] = days > 0
    ? [t.limitDays(days), hours > 0 ? t.limitHours(hours) : '']
    : hours > 0 ? [t.limitHours(hours), minutes > 0 ? t.limitMinutes(minutes) : ''] : [t.limitMinutes(minutes), '']
  return second ? first + t.unitGap + second : first
}

/** "weekly", "5h", a model's name, or a group's ("Gemini weekly"). */
function windowLabel(window) {
  const label = { week: t.limitWeek, session: t.limitSession }[window.kind] ?? window.name
  return window.group ? window.group + ' ' + label : label
}

/** The window a service is closest to running out of: the one the menu bar shows. */
const fullest = (service) => service.windows.reduce((top, window) => (window.used > top.used ? window : top))

/** "96% 3d 15h", as a service shows in the menu bar; without the time when that is turned off or the window has not started. */
/** A subscription's menu bar text as the worker writes it (update_status): used or left, then the time to the reset; a bar has no number and the logo alone no text. */
function menuBarText(service, settings) {
  const top = fullest(service)
  const left = settings.resets && top.resetsAt ? ' ' + timeLeft(top.resetsAt - Date.now()) : ''
  if (settings.display === 'icon') return ''
  if (settings.display === 'bar') return left.trim()
  return Math.round(settings.value === 'left' ? 100 - top.used : top.used) + '%' + left
}

/** Logo sizes in the menu bar, in points, as the worker's pictures (main.rs tray_logo). */
const MENU_BAR_LOGO = { small: 12, medium: 14, large: 18 }
const WARN_PERCENT = 90

/** Asked every two minutes (Antigravity every five), so older numbers than this did not come this time. */
const LIMITS_OLD_MS = 15 * 60 * 1000

/** The program that renews a service's sign-in. */
const toolName = (service, name) => (service === 'claude' ? 'Claude Code' : name)

/** Under a service whose limits could not be read again: when they were read, and what renews them. */
function staleNote(service, name, now) {
  const old = service.at && now - service.at > LIMITS_OLD_MS
  if (!old && !service.expired) return ''
  const words = [old ? t.limitStale(ago(service.at)) : '', service.expired ? t.limitExpired(toolName(service.service, name)) : '']
  return '<p class="limit-note">' + esc(words.filter(Boolean).join(' ')) + '</p>'
}

/**
 * Each subscription the person has here: its plan, when its fullest limit resets, and a bar per limit, gold from 70% and
 * red from 90%. Limits of a group of models (Antigravity's Gemini and Claude/GPT) share a line led by the group's name.
 */
function limitsCard(overview) {
  const notes = overview.limitNotes ?? []
  if (overview.limits.length === 0 && notes.length === 0) return ''
  const now = Date.now()
  const rows = overview.limits.map((service) => {
    const [, name, logoId] = SERVICES.find(([id]) => id === service.service)
    const top = fullest(service)
    const reset = top.resetsAt ? '<small class="limit-reset">' + esc(t.resetsIn(timeLeft(top.resetsAt - now))) + '</small>' : ''
    const bar = (window) => {
      const tone = window.used >= 90 ? ' hot' : window.used >= 70 ? ' warm' : ''
      const title = window.resetsAt ? ' title="' + esc(t.resetsIn(timeLeft(window.resetsAt - now))) + '"' : ''
      return '<div class="limit-bar' + tone + '"' + title + '><span>' + esc(windowLabel({ ...window, group: null })) + '</span>' +
        '<div class="meter"><span style="width:' + window.used + '%"></span></div><b class="num">' + Math.round(window.used) + '%</b></div>'
    }
    const groups = [...new Set(service.windows.map((window) => window.group))]
    const bars = groups.map((group) => '<div class="limit-bars' + (group ? ' grouped' : '') + '">' + (group ? '<span class="limit-group">' + esc(group) + '</span>' : '') +
      service.windows.filter((window) => window.group === group).map(bar).join('') + '</div>').join('')
    return '<div class="limit"><div class="limit-head">' + logo(logoId, 16) + '<strong>' + name + '</strong>' +
      (service.plan ? '<small>' + esc(service.plan) + '</small>' : '') + reset + '</div>' + bars + staleNote(service, name, now) + '</div>'
  }).join('') + notes.map((id) => {
    // "codex", or with why its limits were never read: "codex-expired" (its sign-in ran out), "codex-waiting" (no answer yet).
    const [service, why] = id.split('-')
    const [, name, logoId] = SERVICES.find(([known]) => known === service)
    return '<div class="limit"><div class="limit-head">' + logo(logoId, 16) + '<strong>' + name + '</strong></div>' +
      '<p class="limit-note">' + esc(why ? (why === 'expired' ? t.limitExpired : t.limitWaiting)(toolName(service, name)) : t.limitUnreadable[service] ?? '') + '</p></div>'
  }).join('')
  return '<section class="card limits-card"><h2>' + t.limitsTitle + (overview.limitsAt ? '<small>' + ago(overview.limitsAt) + '</small>' : '') + '</h2>' + rows + '</section>'
}

/** How much of what the models read today came from the cache, under today's figure in every skin; nothing on a day without any. */
function cacheLine(overview) {
  const cache = overview.todayCache
  if (!cache) return ''
  // Cut, not rounded, so 100% only shows when everything came from the cache.
  const share = (Math.floor((cache.read / cache.prompt) * 1000) / 10).toFixed(1)
  // Ocean's card is narrow and leaves the unit out of its other figures too.
  const amount = whale() ? tokens(cache.read) : t.tokensUnit(tokens(cache.read))
  return '<div class="cache-note" title="' + esc(t.cacheNote) + '">' + icon('layers', 15) + '<span>' + t.cacheHit + ' <b class="num">' +
    share + '%</b> · <span class="num">' + esc(amount) + '</span></span></div>'
}

/**
 * Today, as the panel opens on: your profile, today's usage as one big figure with this week's beside it, then your
 * subscriptions' limits. The rest of the usage (periods, the 30 days, models) is on the Activity tab (activityTab).
 */
function todayTab(overview) {
  // Tokens lead, as on the boards; the cost is what they would be at API prices, not what was paid.
  const hero = '<section class="today-hero"><small>' + t.today + '</small><span class="num big">' + tokens(overview.today.tokens) + '<small>' + t.tokens + '</small></span>' +
    '<span class="num">' + esc(t.costWorth(money(overview.today.cost))) + '</span>' +
    '<div class="today-side"><small>' + t.thisWeek + '</small><span class="num">' + t.tokensUnit(tokens(overview.week.tokens)) + '</span><span class="num muted">' + esc(t.costWorth(money(overview.week.cost))) + '</span></div></section>'
  // The whale skins show today as the sea your creature swims in.
  if (whale()) return (overview.account ? '' : signInCard(overview)) + seaToday(overview)
  const top = monster() ? monsterToday(overview, hero) : hero.replace(/<\/section>$/, cacheLine(overview) + '</section>') + streakCard(overview)
  if (!overview.account) return signInCard(overview) + top + limitsCard(overview) + machineCard() + tierCard(overview)
  const error = state.seasonError ? notice(t.boardFailed, state.seasonError, 'error') : ''
  return profileHeader(overview) + error + top + limitsCard(overview) + machineCard()
}

// ---- What the AI tools use on this computer ----

const MACHINE_EVERY_MS = 3000
const TOOL_LOGOS = { 'Claude Code': 'claude', Claude: 'claude', Codex: 'gpt', 'Gemini CLI': 'gemini', 'Qwen Code': 'qwen', Antigravity: 'antigravity' }

/** "6.4 GB" or "820 MB". */
const bytes = (amount) => (amount >= 1e9 ? (amount / 2 ** 30).toFixed(1) + ' GB' : Math.round(amount / 2 ** 20) + ' MB')
const percent = (amount) => (amount === null ? '–' : (amount > 0 && amount < 0.95 ? '<1' : Math.round(amount)) + '%')

/** Processor and memory now (src-tauri/src/resources.rs): the whole computer, the AI tools together, then each tool. */
function machineCard() {
  return '<section class="card machine-card" title="' + esc(t.machineHint) + '">' + machineRows() + '</section>'
}

function machineRows() {
  const machine = state.machine
  const head = '<h2>' + t.machineTitle + '<span><small>CPU</small><small>' + t.machineMemory + '</small></span></h2>'
  if (!machine) return head
  const line = (name, copies, cpu, memory, kind, logoId) => '<div class="machine-row ' + kind + '">' + (logoId ? logo(logoId, 14) : '<i></i>') +
    '<strong>' + esc(name) + (copies ? '<small>' + esc(t.machineCopies(copies)) + '</small>' : '') + '</strong>' +
    '<span class="num">' + percent(cpu) + '</span><span class="num">' + memory + '</span></div>'
  const sum = (field) => machine.tools.reduce((total, tool) => total + (tool[field] ?? 0), 0)
  const cpu = machine.cpu === null ? null : sum('cpu')
  return head +
    line(t.machineWhole, 0, machine.cpu, bytes(machine.memory) + ' <small>/ ' + Math.round(machine.memoryTotal / 2 ** 30) + '</small>', 'whole') +
    (machine.tools.length === 0 ? '<p class="limit-note">' + t.machineNone + '</p>' :
      line(t.machineTools, 0, cpu, bytes(sum('memory')), 'whole') +
      machine.tools.map((tool) => line(tool.name, tool.copies, tool.cpu, bytes(tool.memory), 'tool', TOOL_LOGOS[tool.name])).join(''))
}

/** Asks again every few seconds, only while the card is on screen; one ask at a time. The first has no processor use yet, so the second follows soon. */
let machineTimer = 0
async function watchMachine() {
  if (machineTimer) return
  if (!document.querySelector('.machine-card') || document.hidden || !document.hasFocus()) return
  machineTimer = -1
  state.machine = await orca.plugin.request('resources.get').catch(() => state.machine)
  const card = document.querySelector('.machine-card')
  if (card) card.innerHTML = machineRows()
  machineTimer = setTimeout(() => {
    machineTimer = 0
    void watchMachine()
  }, state.machine?.cpu === null ? 1000 : MACHINE_EVERY_MS)
}
window.addEventListener('focus', () => void watchMachine())
document.addEventListener('visibilitychange', () => void watchMachine())

/** The monsters you have met, in the order of skins/monster/<n>.png, and how far you are toward each (1 is met). */
function monsterDex(overview) {
  const activity = overview.activity ?? {}
  const dayTokens = overview.recent.map((day) => Object.values(day.families).reduce((total, usage) => total + usage.tokens, 0))
  const bestDay = Math.max(activity.bestDay?.tokens ?? 0, overview.today.tokens, ...dayTokens)
  const total = overview.account?.lifetime?.tokens ?? dayTokens.reduce((sum, amount) => sum + amount, 0)
  const longest = Math.max(activity.longestStreak ?? 0, activity.streak ?? 0)
  const crowned = (state.pastMonths ?? []).some((month) => month.rank === 1) || state.season?.mine?.rank === 1
  // Each monster is met by one of these: any usage, 3 days in a row, 100M in a day, 10B in all, 1B in a day,
  // 30 days in a row, first place on a month's worldwide board.
  return [total > 0 ? 1 : 0, longest / 3, bestDay / 1e8, total / 1e10, bestDay / 1e9, longest / 30, crowned ? 1 : 0]
    .map((share) => Math.min(1, share))
}

/**
 * Your partner monster: the one you picked here, else the one on your account, else the last one you met. A pick is
 * kept as it is, even while the records behind the collection are still loading, so the room never swaps monsters.
 */
function myPartner(overview) {
  const picked = Number.isInteger(state.prefs.partner) ? state.prefs.partner : overview.account?.partner
  if (Number.isInteger(picked)) return picked
  return Math.max(0, monsterDex(overview).map((share) => share >= 1).lastIndexOf(true))
}

/** The partner picked here goes to the account once a session when the account has another, so boards show it too. */
function sendPartner() {
  const account = state.overview?.account
  if (!account || state.partnerSent || !Number.isInteger(state.prefs.partner) || account.partner === state.prefs.partner) return
  state.partnerSent = true
  void run('partner.set', { partner: state.prefs.partner })
}

/** A monster's picture, breathing and blinking (its closed-eye picture laid over it for a moment, skins.css). */
const monsterPicture = (index, className = 'monster-me') => '<span class="' + className + '"><img src="skins/monster/' + index + '.png" alt="">' +
  '<img class="blink" src="skins/monster/' + index + '-blink.png" alt=""></span>'

/**
 * The partner in the room moves: it looks at the pointer, breathes, blinks, laughs when clicked and when today's
 * tokens go up. Only monsters with a rig move (monster-motion/rigs/<name>.js); the others keep their pictures.
 */
const MOVING_MONSTERS = { 3: 'green' }
/** One moving monster per rig name: { host, monster } once loaded, false after a failure, a promise while loading. */
const movingMonsters = {}
let monsterEngine = null

/** Puts the moving monster over its still picture in the room just drawn; the picture stays until it has loaded, and for good if it fails. */
function attachMovingMonster() {
  const place = document.querySelector('.monster-me[data-moving]')
  if (!place) return
  const name = place.dataset.moving
  const ready = movingMonsters[name]
  if (ready?.host) {
    place.append(ready.host)
    place.classList.add('moving')
    ready.monster.wake()
    return
  }
  if (ready !== undefined) return
  movingMonsters[name] = (async () => {
    monsterEngine ??= await import('./monster-motion/monster.js')
    // People who asked for less motion keep the still picture.
    if (monsterEngine.reducedMotion()) return undefined
    const rig = (await import('./monster-motion/rigs/' + name + '.js')).default
    const host = document.createElement('span')
    host.className = 'monster-moving'
    const monster = await monsterEngine.mountMonster(host, rig, new URL('./monster-motion/rigs/', import.meta.url))
    return { host, monster }
  })().then((made) => {
    movingMonsters[name] = made
    if (made) attachMovingMonster()
  }, (failure) => {
    movingMonsters[name] = false
    console.warn('[moving monster]', failure)
  })
}

/** The moving monster laughs for a moment (new tokens arrived). */
function monsterLaugh() {
  for (const made of Object.values(movingMonsters)) made?.monster?.laugh(1.4)
}

/** Monster's today: the room with your partner, then today's card with the tummy in it. */
function monsterToday(overview, hero) {
  const { stage, belly } = monsterStage(overview)
  return stage + hero.replace(/<\/section>$/, belly + monsterStreak(overview.activity) + cacheLine(overview) + '</section>')
}

/** Show the partner in its room and compare today's tokens with the average of prior active days. */
function monsterStage(overview) {
  const partner = myPartner(overview)
  const past = overview.recent.slice(0, -1).map((day) => Object.values(day.families).reduce((total, usage) => total + usage.tokens, 0)).filter((amount) => amount > 0)
  const average = past.length ? past.reduce((sum, amount) => sum + amount, 0) / past.length : 0
  const full = average ? Math.round((overview.today.tokens / average) * 100) : null
  const moving = MOVING_MONSTERS[partner]
  const stage = '<section class="monster-stage">' + (moving ? monsterPicture(partner).replace('>', ' data-moving="' + moving + '">') : monsterPicture(partner)) +
    '<small class="monster-role">' + t.partnerLabel + '</small></section>'
  const belly = full === null ? '' : '<div class="belly" title="' + esc(t.bellyNote(tokens(average))) + '"><span>' + t.bellyTitle + '</span>' +
    '<div class="belly-bar"><i style="width:' + Math.min(100, full) + '%"></i></div><b class="num">' + full + '%</b></div>'
  return { stage, belly }
}

/** Monster's collection: the seven monsters, the ones not met yet as shadows with how to meet them; a tap picks a partner. */
function dexTab(overview) {
  const dex = monsterDex(overview)
  const partner = myPartner(overview)
  const cards = dex.map((share, index) => {
    const met = share >= 1
    return '<button class="mon' + (met ? '' : ' locked') + (index === partner ? ' partner' : '') + '"' + (met ? ' data-action="partner" data-value="' + index + '"' : ' disabled') + '>' +
      (index === partner ? '<em>' + t.partnerBadge + '</em>' : '') + '<span class="cubby"><img src="skins/monster/' + index + '.png" alt=""></span>' +
      '<b>' + (met ? esc(t.monsterNames[index]) : '???') + '</b><small>' + t.dexHow[index] + '</small></button>'
  }).join('')
  const next = dex.findIndex((share) => share < 1)
  const nextCard = next < 0 ? '<section class="dex-next"><b>' + t.dexAll + '</b></section>'
    : '<section class="dex-next"><img src="skins/monster/' + next + '.png" alt=""><div><small>' + t.dexNext + '</small><b>' + t.dexHow[next] + '</b>' +
      '<div class="belly-bar"><i style="width:' + Math.round(dex[next] * 100) + '%"></i></div><span class="num">' + Math.round(dex[next] * 100) + '%</span></div></section>'
  return '<div class="dex-head"><b>' + t.dexTitle + '</b><span class="num">' + dex.filter((share) => share >= 1).length + ' / ' + dex.length + '</span></div>' +
    '<div class="dex">' + cards + '</div><p class="dex-hint">' + t.dexPick + '</p>' + nextCard
}

/**
 * The whale skins' today, as the mockup drew it: the sea from edge to edge with your picture and a depth gauge, your
 * creature bobbing with something to say, today's meal on a card over the sea floor, your breath (the subscription
 * limits, as what is left) and this week's dives (the streak).
 */
function seaToday(overview) {
  const account = overview.account
  const season = state.season
  const tier = account ? tierFor(myId()) : null
  const level = tier === null ? 0 : paceLevel(tier)
  const picture = (step) => 'skins/' + state.prefs.skin + '/' + step + '.png'
  // No usage yet is Plankton too, on its way to Shrimp.
  const next = tier === null ? levels()[1] : nextLevel(tier)
  let goal = ''
  if (season?.thresholds && next <= DIAMOND && season.mine) goal = t.seaToNext(tierName(next), tokens(Math.max(0, season.thresholds[next] - season.mine.tokens)))
  const breath = overview.limits.map((service) => ({ service, top: fullest(service) })).sort((a, b) => b.top.used - a.top.used)
  const nameOf = (service) => SERVICES.find(([id]) => id === service.service)[1]
  const bubbles = [[14, 0], [32, 1.3], [58, 2.1], [76, 0.6], [62, 3.1]].map(([left, delay]) =>
    '<i class="bubble" style="left:' + left + '%;animation-delay:' + delay + 's"></i>').join('')
  const depth = [1, 5, 30, 120, 350, 900, 2000][level]
  // Your picture opens the account window; your level opens the levels and what each takes.
  const me = account ? '<div class="sea-who"><button data-action="account-panel" title="' + esc(t.accountSettings) + '">' + avatar(account.login, 22, account.avatarUrl) +
    '<span>' + esc(account.login) + '</span></button><button data-action="tier-table"><em>' + esc(tierName(tier ?? 0)) + ' ›</em></button></div>' : ''
  const sea = '<section class="sea-full"><div class="sea-water">' + bubbles + me +
    '<div class="sea-depth"><span>0m</span><span class="here">-' + depth + 'm</span></div>' +
    '<img class="sea-food" src="' + picture(0) + '" alt=""><img class="sea-food two" src="' + picture(0) + '" alt="">' +
    '<img class="sea-me" src="' + picture(level) + '" alt=""><div class="sea-floor"></div></div></section>'
  const change = next < TIERS.length
    ? '<div class="sea-next"><small>' + t.seaNext + '</small><span><img src="' + picture(level) + '" alt="">→<img src="' + picture(level + 1) + '" alt=""></span>' + (goal ? '<small>' + goal + '</small>' : '') + '</div>'
    : '<div class="sea-next"><small>' + t.seaTop + '</small></div>'
  const meal = '<section class="sea-card sea-meal"><div><small>' + t.seaEaten + '</small><span class="num big">' + tokens(overview.today.tokens) + '</span>' +
    '<small class="num">' + money(overview.today.cost) + ' · ' + t.thisWeek + ' ' + tokens(overview.week.tokens) + '</small>' + cacheLine(overview) + '</div>' + change + '</section>'
  const now = Date.now()
  const lowest = breath[0]
  const tanks = breath.length ? '<section class="sea-card"><h3>' + t.seaBreathTitle + '</h3>' + breath.map(({ service, top }) => {
    const left = Math.max(0, Math.round(100 - top.used))
    return '<div class="tank" title="' + esc(nameOf(service)) + '">' + logo(SERVICES.find(([id]) => id === service.service)[2], 16) +
      '<div class="tank-bar"><i class="' + (left <= 30 ? 'low' : '') + '" style="width:' + left + '%"></i></div><b class="num">' + left + '%</b></div>'
  }).join('') + (lowest.top.used >= 50 && lowest.top.resetsAt ? '<small>' + t.seaBreathLow(nameOf(lowest.service), timeLeft(lowest.top.resetsAt - now)) + '</small>' : '') + '</section>' : ''
  const activity = overview.activity
  const dives = activity ? '<section class="sea-card"><h3>' + t.seaDives(count(activity.streak), count(activity.longestStreak)) + '</h3><div class="waves">' +
    activity.week.map((day) => '<span class="' + (day.tokens > 0 ? 'on' : '') + '" title="' + esc(shortDay(day.day)) + '">' + (day.tokens > 0 ? '🌊' : '') + '</span>').join('') + '</div></section>' : ''
  return sea + meal + tanks + dives
}


/** Every period, the 30 days and the models used most, on the Activity tab; Pace leads with your records. */
function activityTab(overview) {
  // The whale skins keep a dive log.
  if (whale()) return seaActivity(overview)
  return (state.prefs.skin === 'pace' ? recordsCard(overview) : '') + chartCard(overview) + modelsCard(overview, 5) + skillsCard(overview)
}

/** Use the worker's reporting day so the date range matches the counted run at midnight. */
function monsterStreak(activity) {
  if (!activity || activity.streak < 1) return ''
  const current = activity.week.filter(day => !day.future).at(-1)
  if (!current) return ''
  const logged = current.tokens > 0
  const end = Date.parse(current.day + 'T00:00:00Z') - (logged ? 0 : DAY_MS)
  const start = end - (activity.streak - 1) * DAY_MS
  const date = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC',
    ...(new Date(start).getUTCFullYear() !== new Date(end).getUTCFullYear() ? { year: 'numeric' } : {}) })
  const range = date.formatRange(start, end)
  const detail = [logged ? t.streakLogged : t.streakPending, range, t.streakBest(count(activity.longestStreak))].join(' · ')
  const gap = /^(ko|ja|zh)/.test(language) ? '' : ' '
  return '<div class="monster-streak-note" title="' + esc(detail) + '">' +
    icon('flame', 15) + count(activity.streak) + gap + t.streakDays(activity.streak) + '</div>'
}

/**
 * The streak of days you used AI, and this week day by day (UTC days, as the board): a filled day had usage, an outlined
 * one is today, a faded one is still ahead. A streak still counts while only today is missing.
 */
function streakCard(overview) {
  const activity = overview.activity
  if (!activity) return ''
  const weekday = new Intl.DateTimeFormat(language, { weekday: 'narrow', timeZone: 'UTC' })
  const today = localToday()
  const days = activity.week.map((day) => {
    const state = day.future ? ' future' : day.tokens > 0 ? ' on' : ''
    const title = shortDay(day.day) + (day.tokens > 0 ? ' · ' + t.tokensUnit(tokens(day.tokens)) : '')
    return '<span class="streak-day' + state + (day.day === today ? ' today' : '') + '" title="' + esc(title) + '"><i></i>' + esc(weekday.format(new Date(day.day + 'T00:00:00Z'))) + '</span>'
  }).join('')
  const active = activity.week.filter((day) => day.tokens > 0).length
  return '<section class="streak-card"><div class="streak-head"><span class="streak-count num">' + count(activity.streak) + '</span>' +
    '<span class="streak-text"><b>' + t.streakDays(activity.streak) + '</b><small>' + t.streakBest(count(activity.longestStreak)) + '</small></span>' +
    '<small class="streak-week">' + t.streakWeek(active) + '</small></div><div class="streak-days">' + days + '</div></section>'
}

/** Pace's personal records: the longest streak, the best day and week, big weeks, and this week's cost per million tokens. */
function recordsCard(overview) {
  const activity = overview.activity
  if (!activity) return ''
  const record = (mark, title, value, detail) => '<div class="record"><span class="record-mark">' + mark + '</span><span class="record-text"><b>' + title + '</b>' +
    (detail ? '<small>' + detail + '</small>' : '') + '</span><span class="num record-value">' + value + '</span></div>'
  const rows = [record('<span class="num">' + activity.longestStreak + '</span>', t.recordStreak, count(activity.longestStreak) + t.daysUnit(activity.longestStreak), '')]
  if (activity.bestDay) rows.push(record(icon('up', 15), t.recordDay, tokens(activity.bestDay.tokens), esc(shortDay(activity.bestDay.day)) + ' · ' + money(activity.bestDay.cost)))
  if (activity.bestWeek) rows.push(record(icon('up', 15), t.recordWeek, tokens(activity.bestWeek.tokens), esc(shortDay(activity.bestWeek.week)) + ' · ' + money(activity.bestWeek.cost)))
  if (activity.bigWeeks > 0) rows.push(record('<span class="num">1B</span>', t.recordBigWeeks, count(activity.bigWeeks), ''))
  if (activity.costPerMillion !== null) {
    const change = activity.lastCostPerMillion ? Math.round((activity.costPerMillion / activity.lastCostPerMillion - 1) * 100) : null
    const detail = change === null ? '' : '<span class="' + (change <= 0 ? 'up' : 'down') + '">' + t.recordVsLast((change > 0 ? '+' : '') + change + '%') + '</span>'
    rows.push(record('$', t.recordEfficiency, money(activity.costPerMillion), detail))
  }
  return '<section class="card records-card"><h2>' + t.recordsTitle + '</h2>' + rows.join('') + '</section>'
}

/**
 * Pace's race: the runners around you on a track, from the one just behind the last shown to the one just ahead of the
 * first, each placed by their tokens; you are highlighted, and the line below says how far the one ahead is.
 */
function raceTrack(board, me) {
  const rank = board.mine?.rank
  const lines = board.nearby ?? board.entries
  if (!rank) return ''
  const runners = lines.filter((entry) => Math.abs(entry.rank - rank) <= SUMMARY_AROUND)
  if (runners.length < 2) return ''
  const above = runners.find((entry) => entry.rank === rank - 1)
  const low = Math.min(...runners.map((entry) => entry.tokens))
  const high = Math.max(...runners.map((entry) => entry.tokens))
  const place = (entry) => 6 + ((entry.tokens - low) / Math.max(1, high - low)) * 84
  const dots = runners.map((entry) => '<span class="runner' + (idOf(entry) === me ? ' me' : '') + '" style="left:' + place(entry) + '%" title="#' + entry.rank + ' ' + esc(entry.login) + '">' +
    avatar(entry.login, idOf(entry) === me ? 26 : 20, pictureOf(entry)) + '</span>').join('')
  const gap = above ? t.toPass(esc(above.login), t.tokensUnit(tokens(Math.max(0, above.tokens - board.mine.tokens)))) : t.leading
  return '<div class="race"><div class="race-track"><span class="race-line"></span>' + dots + '</div>' +
    '<div class="race-gap num">' + gap + '</div></div>'
}

// ---- Ranking ----

function signInCard(overview) {
  if (overview.signIn && !overview.signIn.link) return codeCard(overview.signIn)
  const buttons = overview.signInProviders.map((provider, index) =>
    '<button class="button' + (index === 0 ? ' primary' : '') + '" data-action="signin" data-value="' + provider + '">' +
    providerIcon(provider) + t.signInWith(PROVIDER_NAMES[provider]) + '</button>').join('')
  return '<div class="notice"><div class="title">' + t.joinTitle + '</div><div class="small muted">' + t.joinBody + '</div>' +
    '<div class="actions">' + buttons + '</div><div class="small muted join-public">' + t.joinPublic + '</div><div class="small muted scope-note">' + icon('lock', 12) + t.signInScope + '</div></div>'
}

/** The code to enter at GitHub or Google while a sign-in waits. */
function codeCard(signIn) {
  const name = PROVIDER_NAMES[signIn.provider]
  return '<div class="notice"><div class="title">' + t.codeOn(name) + '</div><div class="code">' + esc(signIn.userCode) + '</div>' +
    '<div class="muted small">' + esc(signIn.url) + '</div>' +
    '<div class="actions"><button class="button primary" data-action="open-signin">' + providerIcon(signIn.provider) + t.openSite(name) + '</button>' +
    '<button class="button ghost" data-action="cancel-signin">' + t.cancel + '</button>' +
    '<span class="muted small">' + t.waiting + '</span></div></div>'
}

/** Asks an account whose username the server made up to pick one; Settings has the field itself. */
function loginPrompt(overview) {
  const account = overview.account
  if (!account || state.accountPanel) return ''
  if (account.loginSource === 'generated') {
    return '<div class="notice accent"><div class="title">' + t.loginPromptTitle + '</div><div class="small">' + esc(t.loginPromptBody(account.login)) + '</div>' +
      '<div class="actions"><button class="button primary" data-action="choose-login">' + t.chooseLogin + '</button></div></div>'
  }
  return ''
}

/** Accounts from before Google sign-in have no identities listed and signed in with GitHub. */
const signedInWithGitHub = (account) => account.identities.length === 0 || account.identities.some((identity) => identity.provider === 'github')

function periodLabel(board) {
  if (board.periodTo >= localToday()) return { day: t.currentDay, week: t.currentWeek, month: t.currentMonth }[state.prefs.period]
  if (state.prefs.period === 'day') return shortDay(board.periodFrom)
  if (state.prefs.period === 'month') return monthName(board.periodFrom)
  return shortDay(board.periodFrom) + ' – ' + shortDay(board.periodTo)
}

/**
 * Your place on the board shown, in one line above it: the place, how many are ranked, and how far the next one up
 * is (or that you lead). Your name and usage are on your row, which the line takes you to.
 */
function meCard(overview, board) {
  const mine = board.mine
  if (!mine || !mine.rank) return '<div class="me compact"><span class="muted small">' + (mine && mine.tokens > 0 ? t.unranked : t.noUsageThisPeriod) + '</span></div>'
  const above = board.entries.find((entry) => entry.rank === mine.rank - 1)
  const chase = mine.rank === 1
    ? '<span class="lead">' + t.leading + '</span>'
    : above ? t.toPass(esc(above.login), t.tokensUnit(tokens(Math.max(0, above.tokens - mine.tokens)))) : ''
  return '<div class="me compact" data-action="jump-me" role="button" tabindex="0"><span class="me-place num">#' + mine.rank + '</span>' +
    '<span class="me-of">' + t.of(count(board.participants)) + '</span><span class="me-chase num">' + chase + '</span>' +
    '<span class="jump">' + t.jumpToMe + ' ' + icon('down', 12) + '</span></div>'
}

/** First, second and third place: a gold, silver or bronze trophy with the place written large on its cup. */
function trophy(rank) {
  return '<span class="trophy" role="img" aria-label="' + rank + '"><img src="' + skinPicture('trophies', ['gold', 'silver', 'bronze'][rank - 1]) + '" alt="">' +
    '<b class="num">' + rank + '</b></span>'
}

function change(entry) {
  if (entry.previousRank === null) return '<span class="change new">' + t.newEntry + '</span>'
  const moved = entry.previousRank - entry.rank
  if (moved > 0) return '<span class="change up">▲' + moved + '</span>'
  if (moved < 0) return '<span class="change down">▼' + -moved + '</span>'
  return ''
}

/**
 * One row of a ranking: place, person with tier and movement, the ranked amount and the estimated cost.
 * In Pace each row is a lane: the place painted as a lane number and today's tokens under the amount, with arrows
 * that light up in turn, faster the more they ran today.
 * Someone with the app open now has a dot on their picture.
 */
function rankRow(entry, me, amount, lane = null) {
  // In the whale skins each person's sea creature for their level rides on their picture's corner.
  const level = tierFor(idOf(entry)) === null ? 0 : paceLevel(tierFor(idOf(entry)))
  const buddy = whale() ? '<img class="buddy" src="skins/' + state.prefs.skin + '/' + level + '.png" alt="">' : ''
  const face = '<span class="face' + (entry.online ? ' online" title="' + t.onlineNow : '') + '">' + avatar(entry.login, 28, pictureOf(entry)) + buddy + '</span>'
  const movement = 'previousRank' in entry ? change(entry) : ''
  if (lane) {
    const today = lane.today(idOf(entry))
    let pace = ''
    if (today > 0) pace = '<small class="pace-today"><span class="pace-arrows speed' + Math.min(3, 1 + Math.floor((today / lane.fastest) * 3)) + '"><i>›</i><i>›</i><i>›</i></span>' + t.todayPlus(tokens(today)) + '</small>'
    else if (today === 0) pace = '<small class="pace-today rest">' + t.resting + '</small>'
    return '<div class="trow lane' + (idOf(entry) === me ? ' self' : '') + (entry.rank <= 3 ? ' podium' : '') + '"' + playerAction(entry) + '><span class="pos num"><b>' + (entry.rank ?? '–') + '</b></span>' +
      '<span class="who">' + face + '<span class="who-text"><strong>' + esc(entry.login) +
      (idOf(entry) === me ? '<span class="you">' + t.you + '</span>' : '') + '</strong>' +
      '<small>' + handleTag(entry) + tierLabel(tierFor(idOf(entry))) + movement + '</small></span></span>' +
      '<span class="val num">' + amount + pace + '</span><span class="val cost num">' + money(entry.cost) + '</span></div>'
  }
  // The whale skins' top three are gold, silver and bronze shells with the place on them; the others are bubbles.
  const podium = entry.rank && entry.rank <= 3
  const place = podium && whale() ? '<img class="shell" src="skins/' + state.prefs.skin + '/shell-' + entry.rank + '.png" alt="' + entry.rank + '">'
    : podium ? trophy(entry.rank) : (entry.rank ?? '–')
  return '<div class="trow' + (idOf(entry) === me ? ' self' : '') + '"' + playerAction(entry) + '><span class="pos num">' + place + '</span>' +
    '<span class="who">' + face + '<span class="who-text"><strong>' + esc(entry.login) +
    (idOf(entry) === me ? '<span class="you">' + t.you + '</span>' : '') + '</strong>' +
    '<small>' + handleTag(entry) + tierLabel(tierFor(idOf(entry))) + movement + '</small></span></span>' +
    '<span class="val num">' + amount + '</span><span class="val cost num">' + money(entry.cost) + '</span></div>'
}

/** A board line's handle, small beside its tier; names can be shared, handles cannot. */
const handleTag = (entry) => (entry.handle ? '<span class="handle-tag">@' + esc(entry.handle) + '</span>' : '')

/** Makes a row open that person's card. */
const playerAction = (entry) => ' data-action="player" data-value="' + esc(idOf(entry)) + '" role="button" tabindex="0"'

/**
 * A board line's picture; your own is your account's, so a picture just changed shows at once, while the board
 * (cached by the server for a minute, and loaded before the change) still names the old one.
 */
const pictureOf = (entry) => (idOf(entry) === myId() ? state.overview.account.avatarUrl : entry.avatarUrl)

/** The board line of someone on the board shown, worldwide or the league's. */
function playerEntry(login) {
  const board = state.prefs.scope === 'leagues' ? state.leagueBoard : state.board
  const entry = board?.entries.find((line) => idOf(line) === login)
  return entry ? { entry, board } : null
}

/** A small card for someone on a board: picture, name, tier, this period's place and usage, and their GitHub profile when they signed in with GitHub. */
function playerCard({ entry, board }) {
  const tier = tierFor(idOf(entry))
  const github = entry.github
    ? '<button class="button primary" data-action="open-github" data-value="' + esc(entry.github) + '">' + icon('github', 15) + t.githubProfile + '<span class="handle">@' + esc(entry.github) + '</span></button>'
    : ''
  const stat = (label, value) => '<div><span class="muted small">' + label + '</span><b class="num">' + value + '</b></div>'
  return '<div class="picker-backdrop"><div class="picker player-card" role="dialog" aria-modal="true" aria-label="' + esc(entry.login) + '">' +
    '<button class="icon-button close" data-action="overlay-close" aria-label="' + t.close + '">' + icon('close', 15) + '</button>' +
    avatar(entry.login, 72, pictureOf(entry)) +
    '<div class="name">' + esc(entry.login) + '</div>' + (entry.handle ? '<div class="muted small">@' + esc(entry.handle) + '</div>' : '') + tierLabel(tier) +
    '<div class="player-stats">' + stat(esc(periodLabel(board)), rankText(entry.rank)) + stat(t.tokens, tokens(entry.tokens)) + stat(t.cost, money(entry.cost)) + '</div>' +
    github + '</div></div>'
}

/** The board's rows; someone placed below what the board lists gets their own row pinned under it. */
const PAGE_SIZE = 10
/** The server sends a board 100 places at a time (offset 0, 100, 200 …). */
const SERVER_PAGE = 100
/** In the summary, places down to this one show without a gap. */
const SUMMARY_TOP = 3
const SUMMARY_AROUND = 2

/**
 * The board, as a summary (the top three, then the two above you, you and the two below, with how far the one just
 * above is) with a way into the full ranking, or as the full ranking ten to a page once a page is opened.
 * People without a place see the full ranking from the top.
 */
function rankTable(board, me) {
  const mine = board.mine
  const rank = mine?.rank ?? null
  const summary = state.boardPage === null
  const head = '<div class="thead"><span>#</span><span>' + (whale() ? t.whaleColPlayer : t.colPlayer) + '</span><span>' + t.tokens + '</span><span>' + t.cost + '</span></div>'
  // Pace's lanes need everyone's tokens today.
  const lanes = state.prefs.skin === 'pace' ? laneFacts(board, me) : null
  const row = (entry) => rankRow(entry, me, tokens(entry.tokens), lanes)
  // The rows near you come with the board (nearby) when you are past its top; on a short board they are in it.
  const nearby = board.nearby ?? board.entries
  const ownRow = (entry) => {
    if (entry.rank !== rank) return row(entry)
    const above = (board.nearby ?? board.entries).find((other) => other.rank === rank - 1)
    const gap = above ? tokens(Math.max(0, above.tokens - mine.tokens)) : ''
    // In Monster the line cheers you on toward the one above; the monsters stay on Today.
    const chase = !above ? '' : monster()
      ? '<div class="trow chase monster-chase"><span>' + t.monsterChase(esc(above.login), '<b class="num">' + gap + '</b>') + '</span></div>'
      : '<div class="trow chase num">▲ ' + t.toPass(esc(above.login), t.tokensUnit(gap)) + '</div>'
    return row(entry) + chase
  }
  // A board of one page shows whole in the summary too.
  if (summary && board.participants <= PAGE_SIZE) return '<div class="rank-table">' + head + board.entries.map(ownRow).join('') + '</div>'
  if (summary && rank) {
    // Someone off the public boards is not among the lines; their own row goes in at their place.
    const account = state.overview.account
    const own = { rank, login: me, avatarUrl: account.avatarUrl, tokens: mine.tokens, cost: mine.cost }
    const lines = nearby.some((entry) => entry.rank === rank) ? nearby : [...nearby, own].sort((a, b) => a.rank - b.rank)
    const near = lines.filter((entry) => Math.abs(entry.rank - rank) <= SUMMARY_AROUND)
    const top = board.entries.filter((entry) => entry.rank <= SUMMARY_TOP && entry.rank < near[0].rank)
    const hidden = near[0].rank - (top.length ? top[top.length - 1].rank : 0) - 1
    // The rows left out between the top and you open the full ranking; near the top there are none, so it goes below.
    const seeAll = '<b>' + t.rankSeeAll + ' ' + icon('right', 12) + '</b>'
    const gap = hidden > 0 ? '<button class="trow see-all" data-action="board-page" data-value="0"><span>' + t.rankHidden(count(hidden)) + '</span>' + seeAll + '</button>' : ''
    const below = hidden > 0 ? '' : '<button class="trow see-all" data-action="board-page" data-value="0">' + seeAll + '</button>'
    const lane = whale() ? seaLane(near, rank) : ''
    return lane + '<div class="rank-table">' + head + top.map(row).join('') + gap + near.map(ownRow).join('') + below + '</div>'
  }
  const pages = Math.max(1, Math.ceil(board.participants / PAGE_SIZE))
  const myPage = rank ? Math.floor((rank - 1) / PAGE_SIZE) : 0
  const page = Math.min(state.boardPage ?? 0, pages - 1)
  // Someone with a place came here from the summary and can go back to it.
  const back = rank ? '<div class="board-mode"><button class="board-back" data-action="board-summary">' + icon('left', 12) + ' ' + t.rankSummary + '</button>' +
    '<span class="muted small">' + t.rankAll + '</span></div>' : ''
  // The board comes with its top 100; a page past them is asked for in hundreds as it is opened.
  const loaded = board.entries.concat(...Object.values(state.boardPages))
  const shown = loaded.filter((entry) => entry.rank > page * PAGE_SIZE && entry.rank <= (page + 1) * PAGE_SIZE)
  if (shown.length === 0) {
    void loadBoardPage(Math.floor((page * PAGE_SIZE) / SERVER_PAGE) * SERVER_PAGE)
    return back + '<div class="rank-table paged">' + head + '<div class="empty-text">…</div></div>' + pager(page, pages, rank ? myPage : null)
  }
  // The line above the board says how far the next one up is, so your row here does not.
  return back + '<div class="rank-table paged">' + head + shown.map(row).join('') + '</div>' + pager(page, pages, rank ? myPage : null)
}

/** The whale skins' chase: you and the ones just ahead and behind, swimming in a strip of sea, and how far the one ahead is. */
function seaLane(near, rank) {
  const around = [near.find((entry) => entry.rank === rank - 1), near.find((entry) => entry.rank === rank), near.find((entry) => entry.rank === rank + 1)]
  const mine = around[1]
  const swimmer = (entry, role) => {
    if (!entry) return '<span class="lane-fish empty"></span>'
    const tier = tierFor(idOf(entry))
    return '<span class="lane-fish ' + role + '"><img src="skins/' + state.prefs.skin + '/' + (tier === null ? 0 : paceLevel(tier)) + '.png" alt="">' +
      '<small><b class="num">' + entry.rank + '</b> ' + esc(role === 'me' ? t.you : entry.login) + '</small></span>'
  }
  const above = around[0]
  const call = above && mine ? t.toPass(esc(above.login), t.tokensUnit(tokens(Math.max(0, above.tokens - mine.tokens)))) : t.leading
  return '<div class="sea-lane"><div class="lane-water">' + swimmer(around[0], 'ahead') + swimmer(mine, 'me') + swimmer(around[2], 'behind') + '</div>' +
    '<div class="lane-call num">' + call + '</div></div>'
}

/**
 * What Pace's lanes need besides the board: everyone's tokens today, from today's board (the board itself when it is
 * today's), and the most anyone ran today. A past period has no today, so its lanes show none.
 */
function laneFacts(board, me) {
  const { period, family, scope } = state.prefs
  const league = scope === 'leagues' ? currentLeague()?.id : null
  let today = null
  if (board.periodTo >= localToday() && period === 'day') today = board
  else if (board.periodTo >= localToday()) {
    // Asked for again after each upload, so today's figures keep up with the board's.
    const key = [family, league, localToday(), state.overview.uploadedAt].join(':')
    if (state.todayBoard?.key !== key) void loadTodayBoard(key, family, league)
    today = state.todayBoard?.value ?? null
  }
  const lines = today ? [...today.entries, ...(today.nearby ?? [])] : []
  const tokensToday = (login) => {
    if (!today) return null
    return login === me ? today.mine?.tokens ?? 0 : lines.find((entry) => idOf(entry) === login)?.tokens ?? 0
  }
  return { today: tokensToday, fastest: Math.max(1, ...lines.map((entry) => entry.tokens)) }
}

async function loadTodayBoard(key, family, league) {
  if (loading.has('today:' + key)) return
  loading.add('today:' + key)
  const query = { period: 'day', family, metric: 'tokens' }
  if (league) query.league = league
  const value = await orca.plugin.request('board.get', query).catch(() => null)
  state.todayBoard = { key, value }
  loading.delete('today:' + key)
  render()
}

/** Page buttons: the first and last page, the ones around the shown page, and gaps between. */
function pager(page, pages, myPage) {
  if (pages <= 1) return ''
  const numbers = [...new Set([0, page - 1, page, page + 1, pages - 1])].filter((number) => number >= 0 && number < pages).sort((a, b) => a - b)
  const buttons = numbers.map((number, index) => (index > 0 && number - numbers[index - 1] > 1 ? '<span class="pager-gap">…</span>' : '') +
    '<button class="pager-number num" data-action="board-page" data-value="' + number + '" aria-current="' + (number === page) + '">' + (number + 1) + '</button>').join('')
  const step = (to, name, label, off) => '<button class="icon-button" data-action="board-page" data-value="' + to + '" aria-label="' + label + '"' + (off ? ' disabled' : '') + '>' + icon(name, 14) + '</button>'
  const mineButton = myPage !== null && myPage !== page ? '<button class="pager-mine" data-action="board-page" data-value="' + myPage + '">' + t.jumpToMe + '</button>' : ''
  return '<div class="pager">' + step(page - 1, 'left', t.previous, page === 0) + buttons + step(page + 1, 'right', t.next, page === pages - 1) + mineButton + '</div>'
}


/** The AI a country uses most, with its share of the country's tokens as a whole percent. */
function leaderOf(entry) {
  const top = rankSplit(entry.families)[0]
  return top ? { family: top.family, label: familyLabel(top.family), share: Math.round(top.share * 100) } : null
}

/** The card under the map for the selected country, or for one the board does not list. */
function countryDetail(countryBoard, code) {
  const entry = countryBoard?.countries.find((item) => item.country === code)
  const place = countryBoard && rankedCountries(countryBoard).find((item) => item.country === code)?.rank
  const head = '<div class="detail-head"><span class="flag big" aria-hidden="true">' + flag(code) + '</span><div class="who"><div class="name">' + esc(countryName(code)) + '</div>' +
    (entry ? '<div class="muted small num">#' + place + ' · ' + t.members(count(entry.members)) + '</div>' : '') + '</div>' +
    '<button class="icon-button" data-action="country" data-value="' + code + '" aria-label="' + t.close + '">' + icon('close', 15) + '</button></div>'
  if (!entry) return '<div class="detail-card">' + head + '<div class="muted small">' + t.countryNoData(countryBoard?.minMembers ?? 3) + '</div></div>'
  const listedTotal = Math.max(1, countryBoard.countries.reduce((sum, item) => sum + item.tokens, 0))
  const parts = rankSplit(entry.families)
  const lines = parts.map((part) =>
    '<div class="mix-line">' + familyDot(part.family) + '<span class="name">' + familyLabel(part.family) + '</span>' +
    '<span class="tokens num">' + tokens(part.tokens) + '</span><span class="cost num">' + money(part.cost) + '</span>' +
    '<span class="share num">' + Math.round(part.share * 100) + '%</span></div>').join('')
  return '<div class="detail-card">' + head +
    '<div class="stats"><div><div class="label">' + t.tokens + '</div><div class="value num">' + tokens(entry.tokens) + '</div></div>' +
    '<div><div class="label">' + t.cost + '</div><div class="value num">' + money(entry.cost) + '</div></div>' +
    '<div><div class="label">' + t.perMember + '</div><div class="value num">' + tokens(entry.tokens / entry.members) + '</div></div></div>' +
    stackBar(parts, 'split big') + '<div class="mix">' + lines + '</div>' +
    '<div class="muted small">' + t.shareOfListed(Math.round((entry.tokens / listedTotal) * 100)) + '</div>' +
    '<button class="button" data-action="country-ranking" data-value="' + code + '">' + icon('ranking', 14) + t.seeCountryRanking + '</button></div>'
}

function countryRows(countryBoard, mine) {
  if (countryBoard.countries.length === 0) return '<div class="empty-text">' + t.countriesEmpty(countryBoard.minMembers) + '</div>'
  const ranked = rankedCountries(countryBoard)
  const peak = ranked[0].tokens
  return '<div class="rows">' + ranked.map((entry) => {
    const leader = leaderOf(entry)
    const classes = 'row country' + (entry.country === mine ? ' mine' : '') + (entry.country === state.selectedCountry ? ' selected' : '')
    return '<div class="' + classes + '" data-action="country" data-value="' + esc(entry.country) + '"><span class="place num">' + entry.rank + '</span>' +
      '<span class="flag" aria-hidden="true">' + flag(entry.country) + '</span>' +
      '<div class="who"><div class="line"><span class="login">' + esc(countryName(entry.country)) +
      (entry.country === mine ? '<span class="you">' + t.yourCountry + '</span>' : '') + '</span>' +
      '<span class="amount num">' + tokens(entry.tokens) + entry.unit + '</span></div>' +
      '<div class="meter"><span style="width:' + (entry.tokens / peak) * 100 + '%;background:' + usageColor(usageStep(entry.tokens, peak)) + '"></span></div>' +
      '<div class="line muted small"><span>' + t.members(count(entry.members)) + (leader ? ' · ' + (logo(leader.family, 12) ?? familyDot(leader.family)) + t.mostUsed(leader.label, leader.share) : '') + '</span>' +
      '<span class="num">' + money(entry.cost) + entry.unit + '</span></div></div></div>'
  }).join('') + '</div>'
}

/**
 * The countries as ranked now: by their total, or by the average of their members, ranked again.
 * Per member, `tokens` and `cost` are each member's share and `unit` names that; the AI split stays as shares of the total.
 */
function rankedCountries(countryBoard) {
  if (state.prefs.countryMeasure !== 'perMember') return countryBoard.countries.map((entry) => ({ ...entry, unit: '' }))
  return countryBoard.countries
    .map((entry) => ({ ...entry, tokens: entry.tokens / entry.members, cost: entry.cost / entry.members, unit: t.perMemberUnit }))
    .sort((a, b) => b.tokens - a.tokens || a.country.localeCompare(b.country))
    .map((entry, index) => ({ ...entry, rank: index + 1 }))
}

function countriesView(overview) {
  const { countryBoard, prefs } = state
  const atCurrent = !countryBoard || countryBoard.periodTo >= localToday()
  const parts = ['<div class="controls bare"><div class="line">' +
    '<div class="period"><button class="icon-button" data-action="prev" aria-label="' + t.previous + '"' + (countryBoard ? '' : ' disabled') + '>' + icon('left', 15) + '</button>' +
    '<span class="label">' + (countryBoard ? periodLabel(countryBoard) : '…') + '</span>' +
    '<button class="icon-button" data-action="next" aria-label="' + t.next + '"' + (atCurrent ? ' disabled' : '') + '>' + icon('right', 15) + '</button></div>' +
    segmented('period', [['day', t.day], ['week', t.week], ['month', t.month]], prefs.period) + '</div>' +
    '<div class="line">' + segmented('country-measure', [['total', t.countryTotal], ['perMember', t.perMember]], prefs.countryMeasure) + '</div></div>']
  // The map shows even before totals arrive, in plain grey.
  parts.push('<div id="map-slot"></div>')
  if (state.selectedCountry) parts.push(countryDetail(countryBoard, state.selectedCountry))
  if (state.boardError) parts.push(notice(t.boardFailed, state.boardError, 'error'))
  if (countryBoard) parts.push('<section>' + countryRows(countryBoard, overview.account?.country) + '</section>', '<div class="muted small note">' + t.countriesRule(countryBoard.minMembers) + '</div>')
  return parts.join('')
}

function rankingTab(overview) {
  // The countries' board is left out until there are people in more countries; countries are still sent and kept.
  const scope = segmented('scope', [['people', t.people], ['leagues', t.leagues]], state.prefs.scope)
  if (state.prefs.scope === 'countries') return '<div class="scope">' + scope + '</div>' + countriesView(overview)
  if (state.prefs.scope === 'leagues') return '<div class="scope">' + scope + '</div>' + leaguesView(overview)
  const { board } = state
  const parts = ['<div class="scope">' + scope + '</div>']
  if (!overview.account) parts.push(signInCard(overview))
  // The full ranking has no row of yours on most pages, so it keeps your place above it; the summary shows your row.
  else if (board && state.boardPage !== null) parts.push('<section class="me-bar">' + meCard(overview, board) + '</section>')
  // The board is worldwide for now; the country filter comes back with the countries' board.
  parts.push(boardSection(board, familyDropdown(), ''))
  if (state.boardError) parts.push(notice(t.boardFailed, state.boardError, 'error'))
  return parts.join('')
}

function familyDropdown() {
  const families = [['all', t.allAis], ...FAMILY_IDS.map((family) => [family, familyLabel(family), logo(family, 14) ?? ''])]
  return dropdown('family', 'AI', families, state.prefs.family)
}

/** A board with its filters, period controls and rows. */
function boardSection(board, filters, note) {
  const { prefs } = state
  const atCurrent = !board || board.periodTo >= localToday()
  // One line: the filters, then the period's buttons between the arrows to earlier and later periods. Looking at an
  // earlier period, its button reads that period ("Nov 3", "November") instead of "Day" or "Month".
  const earlier = board && !atCurrent ? (prefs.period === 'week' ? shortDay(board.periodFrom) + '~' : periodLabel(board)) : null
  const periods = [['day', t.day], ['week', t.week], ['month', t.month]].map(([value, text]) => [value, value === prefs.period && earlier ? earlier : text])
  const stepper = '<div class="period-step"><button class="icon-button" data-action="prev" aria-label="' + t.previous + '"' + (board ? '' : ' disabled') + '>' + icon('left', 14) + '</button>' +
    segmented('period', periods, prefs.period) +
    '<button class="icon-button" data-action="next" aria-label="' + t.next + '"' + (atCurrent ? ' disabled' : '') + '>' + icon('right', 14) + '</button></div>'
  const boardParts = ['<div class="controls"><div class="filters one-line">' + filters + stepper + '</div>' + note + '</div>']

  if (board) {
    const me = myId()
    if (board.entries.length === 0) boardParts.push('<div class="empty-text">' + t.emptyBoard + '</div>')
    else boardParts.push(rankTable(board, me))
  }
  return '<section class="board">' + boardParts.join('') + '</section>'
}

const currentLeague = () => state.leagues?.find((league) => league.id === state.prefs.league) ?? state.leagues?.[0] ?? null
const shownCode = (league) => league.inviteCode.slice(0, 4) + '-' + league.inviteCode.slice(4)

/** The leagues tab: an invitation to make or join one, or the chosen league with its invite and board. */
function leaguesView(overview) {
  if (!overview.account) return signInCard(overview)
  const error = state.boardError ? notice(t.boardFailed, state.boardError, 'error') : ''
  if (!state.leagues) return error || '<div class="empty-text">…</div>'
  const league = currentLeague()
  if (!league) {
    return '<section class="stack"><div class="title">' + t.leaguesTitle + '</div><div class="muted small">' + t.leaguesIntro + '</div>' +
      '<div class="avatar-buttons"><button class="button primary" data-action="league-dialog" data-value="create">' + t.leagueCreate + '</button>' +
      '<button class="button" data-action="league-dialog" data-value="join">' + t.leagueJoin + '</button></div></section>' + error
  }
  const choices = state.leagues.map((item) => [String(item.id), item.name + ' · ' + t.leagueMembers(count(item.members))])
  const iconButton = (action, value, name, label) =>
    '<button class="icon-button" data-action="' + action + '"' + (value ? ' data-value="' + value + '"' : '') + ' aria-label="' + label + '" title="' + label + '">' + icon(name, 16) + '</button>'
  const parts = ['<div class="league-head"><div class="league-pick">' + dropdown('league', t.leagues, choices, String(league.id)) +
    iconButton('league-copy', '', state.inviteCopied ? 'check' : 'link', t.leagueCopyLink) +
    iconButton('league-dialog', 'settings', 'settings', t.leagueSettings) +
    iconButton('league-dialog', 'create', 'plus', t.leagueAdd) + '</div>' +
    '<div class="muted small">' + (state.inviteCopied ? t.leagueCopied : t.leagueInvite + ' <span class="num">' + shownCode(league) + '</span>') + '</div></div>']
  const board = state.leagueBoard
  // As on the people's board, the summary shows your row and only the full ranking keeps your place above it.
  if (board && state.boardPage !== null) parts.push('<section class="me-bar">' + meCard(overview, board) + '</section>')
  parts.push(boardSection(board, familyDropdown(), ''))
  parts.push(error)
  return parts.join('')
}

/** The window over the Ranking tab for making a league, joining one with a code, or a league's settings. */
function leagueDialog() {
  if (state.leagueDialog === 'settings') return leagueSettings(currentLeague())
  const creating = state.leagueDialog === 'create'
  const hint = state.leagueError
    ? '<div class="small error-text">' + esc(state.leagueError) + '</div>'
    : '<div class="muted small">' + (creating ? t.leagueCreateHint : t.leagueJoinHint + ' ' + t.leagueVisibility) + '</div>'
  return '<div class="picker-backdrop"><form class="picker" data-form="league" role="dialog" aria-modal="true" aria-label="' + t.leaguesTitle + '">' +
    '<div class="picker-head">' + segmented('league-dialog', [['create', t.leagueCreate], ['join', t.leagueJoin]], state.leagueDialog) +
    '<button type="button" class="icon-button" data-action="overlay-close" aria-label="' + t.close + '">' + icon('close', 15) + '</button></div>' +
    '<input id="league-input" class="input" name="value" value="' + esc(state.leagueDraft) + '" maxlength="' + (creating ? 40 : 200) + '"' +
    ' placeholder="' + (creating ? t.leagueNamePlaceholder : t.leagueCodePlaceholder) + '" autocomplete="off" spellcheck="false" data-input="league">' +
    hint + '<button class="button primary" type="submit">' + (creating ? t.leagueCreate : t.leagueJoin) + '</button></form></div>'
}

/** A league's settings: its owner renames or deletes it, a member leaves it. */
function leagueSettings(league) {
  const leaveLabel = league.owner ? t.leagueDelete : t.leagueLeave
  const rename = league.owner
    ? '<label class="title small" for="league-input">' + t.leagueNamePlaceholder + '</label>' +
      '<div class="league-pick"><input id="league-input" class="input" name="value" value="' + esc(state.leagueDraft) + '" maxlength="40" autocomplete="off" spellcheck="false" data-input="league">' +
      '<button class="button" type="submit"' + (state.leagueDraft.trim() === league.name ? ' disabled' : '') + ' data-league-save>' + t.save + '</button></div>' +
      (state.leagueError ? '<div class="small error-text">' + esc(state.leagueError) + '</div>' : '')
    : '<div class="title">' + esc(league.name) + '</div>'
  const leave = state.confirmingLeave
    ? '<div class="small">' + (league.owner ? t.leagueDeleteConfirm : t.leagueLeaveConfirm)(esc(league.name)) + '</div>' +
      '<div class="danger-row"><button type="button" class="button ghost" data-action="league-leave-cancel">' + t.cancel + '</button>' +
      '<button type="button" class="button danger solid" data-action="league-leave-confirm">' + leaveLabel + '</button></div>'
    : '<div class="danger-row"><button type="button" class="button ghost danger" data-action="league-leave">' + leaveLabel + '</button></div>'
  return '<div class="picker-backdrop"><form class="picker" data-form="league" role="dialog" aria-modal="true" aria-label="' + t.leagueSettings + '">' +
    '<div class="picker-head">' + t.leagueSettings +
    '<button type="button" class="icon-button" data-action="overlay-close" aria-label="' + t.close + '">' + icon('close', 15) + '</button></div>' +
    rename + '<div class="muted small">' + t.leagueMembers(count(league.members)) + ' · ' + t.leagueInvite + ' <span class="num">' + shownCode(league) + '</span></div>' +
    '<div class="muted small">' + t.leagueVisibility + '</div>' +
    '<div class="picker-divider"></div>' + leave + '</form></div>'
}

// ---- Settings ----

function setting(action, title, detail, checked, disabled = false, value = null) {
  return '<div class="setting' + (disabled ? ' disabled' : '') + '"><div class="text"><div class="title">' + title + '</div><div class="detail">' + detail + '</div></div>' +
    '<button class="switch" role="switch" aria-checked="' + checked + '" aria-label="' + esc(title) + '" data-action="' + action + '"' +
    (value ? ' data-value="' + esc(value) + '"' : '') + (disabled ? ' disabled' : '') + '></button></div>'
}

function languageSetting() {
  const systemName = LANGUAGES.find(([code]) => code === SYSTEM_LANGUAGE)[1]
  const options = [['system', t.languageSystem(systemName)], ...LANGUAGES]
  return '<div class="setting"><div class="text"><div class="title">' + t.language + '</div></div>' +
    dropdown('language', t.language, options, state.prefs.language) + '</div>'
}

/** A chosen theme is set on the page; without one, the stylesheet follows the 'dark' class Orca or the app sets. */
/**
 * Token Monster's rooms; the chosen one colours the whole panel (skins.css, data-room). Peach is the light and dark
 * look; each other room is a look of its own, in its daytime colours.
 */
const ROOMS = ['peach', 'milk', 'mint', 'sky', 'lemon', 'lilac']
function applyRoom() {
  if (monster()) document.documentElement.dataset.room = state.prefs.room
  else delete document.documentElement.dataset.room
}

function applyTheme() {
  applyRoom()
  if (state.prefs.skin === 'classic') delete document.documentElement.dataset.skin
  else document.documentElement.dataset.skin = state.prefs.skin
  // Token Monster's rooms other than peach have one look each, in their daytime colours.
  const theme = monster() && state.prefs.room !== 'peach' ? 'light' : state.prefs.theme
  if (theme === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
}

/** The username field in the account window. */
function loginForm(account) {
  const draft = state.loginDraft ?? account.login
  return '<form class="login-form' + (account.loginSource === 'generated' ? ' needed' : '') + '" data-form="login">' +
    '<label class="title" for="login-input">' + t.loginTitle + '</label>' +
    '<div class="line"><input id="login-input" class="input" name="login" value="' + esc(draft) + '" autocomplete="off" spellcheck="false" data-input="login">' +
    '<button class="button primary" type="submit"' + (draft === account.login ? ' disabled' : '') + '>' + t.save + '</button></div>' +
    '<div class="small ' + (state.loginError ? 'error-text' : 'muted') + '" data-login-hint>' + esc(state.loginError ?? t.loginHint) + '</div></form>'
}

/**
 * The handle field in the account window: the account's own name, lowercase letters and digits, for telling apart
 * people who show the same name. It can be changed once in 30 days; the first change after it was given out is free.
 */
function handleForm(account) {
  if (!account.handle) return ''
  const draft = state.handleDraft ?? account.handle
  const waitUntil = account.handleChangeableAt && account.handleChangeableAt > Date.now() ? account.handleChangeableAt : null
  const hint = state.handleError ?? (waitUntil ? t.handleWait(shortDay(new Date(waitUntil).toLocaleDateString('sv-SE'))) : t.handleHint)
  return '<form class="login-form handle-form" data-form="handle">' +
    '<label class="title" for="handle-input">' + t.handleTitle + '</label>' +
    '<div class="line"><span class="handle-at">@</span><input id="handle-input" class="input" name="handle" value="' + esc(draft) + '" autocomplete="off" spellcheck="false" autocapitalize="off" data-input="handle"' + (waitUntil ? ' disabled' : '') + '>' +
    '<button class="button primary" type="submit"' + (draft === account.handle || waitUntil ? ' disabled' : '') + '>' + t.save + '</button></div>' +
    '<div class="small ' + (state.handleError ? 'error-text' : 'muted') + '" data-handle-hint>' + esc(hint) + '</div></form>'
}

/** The top of the account window: the picture, which opens the picture window, the last upload, and the username field. */
function profileCard(overview) {
  const account = overview.account
  return '<section class="stack"><div class="account">' +
    '<button class="avatar-edit avatar-drop" data-action="avatar-picker" title="' + esc(t.avatarTitle + ' · ' + t.avatarDrop) + '" aria-label="' + esc(t.avatarTitle) + '">' +
    avatar(account.login, 56, account.avatarUrl) + '<span class="avatar-edit-badge">' + icon('pencil', 11) + '</span></button>' +
    '<div><div class="login">' + esc(account.login) + '</div>' + (account.handle ? '<div class="muted small">@' + esc(account.handle) + '</div>' : '') +
    '<div class="muted small">' + (overview.uploadedAt ? t.lastUpload(ago(overview.uploadedAt)) : t.notUploaded) + '</div></div></div>' +
    loginForm(account) + handleForm(account) + '</section>'
}

/**
 * The picture window: one grid with uploading your own first, then your sign-in picture (GitHub's when linked, else
 * Google's) and the ready-made characters. Picking one or clicking outside closes it.
 */
function avatarPicker() {
  const account = state.overview.account
  const pictureFrom = signedInWithGitHub(account) ? 'github' : 'google'
  const signInPicture = account.githubAvatarUrl
    ? '<button class="avatar-tile' + (account.avatarChoice === 'github' ? ' chosen' : '') + '" data-action="avatar-choice" data-value="github" title="' + esc(t.avatarFrom(PROVIDER_NAMES[pictureFrom])) + '" aria-label="' + esc(t.avatarFrom(PROVIDER_NAMES[pictureFrom])) + '">' +
      avatar(account.login, 48, account.githubAvatarUrl) + '<span class="avatar-tile-badge">' + providerIcon(pictureFrom, 11) + '</span></button>'
    : ''
  return '<div class="picker-backdrop"><div class="picker" role="dialog" aria-modal="true" aria-label="' + esc(t.avatarTitle) + '">' +
    '<div class="picker-head">' + t.avatarTitle +
    '<button class="icon-button" data-action="overlay-close" aria-label="' + t.close + '">' + icon('close', 15) + '</button></div>' +
    '<div class="avatar-templates">' +
    '<label class="avatar-tile upload avatar-drop" title="' + esc(t.avatarChoose + ' · ' + t.avatarDrop) + '" aria-label="' + esc(t.avatarChoose) + '">' + icon('plus', 20) +
    '<input type="file" accept="image/png,image/jpeg,image/webp" data-change="avatar-file" hidden></label>' +
    signInPicture +
    AVATAR_TEMPLATES.map((name) => '<button class="avatar-tile" data-action="avatar-template" data-value="' + name + '"><img src="avatars/' + name + '.jpg" alt=""></button>').join('') +
    '</div>' + monsterPictures() + '<div class="muted small">' + t.avatarHint + '</div></div></div>'
}

/** Backdrops for the monsters as profile pictures, one per monster, soft enough for its colour to stand out. */
const MONSTER_BACKDROPS = ['#FFE3D3', '#FFE9C7', '#DDF3E6', '#E7E1FF', '#DCEFFF', '#FFF1C2', '#E6D9FF']

/** The monsters met so far (the collection), as profile pictures; none until the first one is met. */
function monsterPictures() {
  const met = monsterDex(state.overview).map((share, index) => (share >= 1 ? index : null)).filter((index) => index !== null)
  if (!met.length) return ''
  return '<div class="avatar-group">' + t.avatarMonsters + '</div><div class="avatar-templates">' + met.map((index) =>
    '<button class="avatar-tile monster-tile" style="background:' + MONSTER_BACKDROPS[index] + '" data-action="avatar-monster" data-value="' + index + '" title="' + esc(t.monsterNames[index]) + '">' +
    '<img src="skins/monster/' + index + '.png" alt=""></button>').join('') + '</div>'
}

/** The account window over the Usage tab: the username, the sign-ins, and signing out or deleting the account. */
function accountPanel(overview) {
  const deleteButtons = state.confirmingDelete
    ? '<div class="small">' + t.deleteWarning + '</div><div class="buttons"><button class="button danger solid" data-action="delete-confirm">' + t.confirmDelete + '</button>' +
      '<button class="button ghost" data-action="delete-cancel">' + t.cancel + '</button></div>'
    : '<div class="buttons"><button class="button" data-action="signout">' + t.signOut + '</button><button class="button danger" data-action="delete">' + t.deleteData + '</button></div>'
  return '<div class="picker-backdrop"><div class="picker account-panel" role="dialog" aria-modal="true" aria-label="' + esc(t.accountSettings) + '">' +
    '<div class="picker-head">' + t.accountSettings +
    '<button class="icon-button" data-action="overlay-close" aria-label="' + t.close + '">' + icon('close', 15) + '</button></div>' +
    profileCard(overview) + connectionsCard(overview) + '<div class="picker-divider"></div>' + deleteButtons + '</div></div>'
}

/** The window open over the current tab, if any. */
function overlay() {
  if (state.avatarPicker && state.prefs.tab === 'usage' && state.overview.account) return avatarPicker()
  if (state.accountPanel && state.prefs.tab === 'usage' && state.overview.account) return accountPanel(state.overview)
  if (state.tierTable && state.prefs.tab === 'usage') return tierTable()
  if (state.leagueDialog && state.prefs.tab === 'ranking') return leagueDialog()
  const player = state.player && state.prefs.tab === 'ranking' ? playerEntry(state.player) : null
  if (player) return playerCard(player)
  return ''
}

/** The sign-ins that open this account, with buttons to add the missing ones and remove extra ones. */
function connectionsCard(overview) {
  const { identities } = overview.account
  // Servers from before Google sign-in do not list them.
  if (identities.length === 0) return ''
  const rows = identities.map((identity) =>
    '<div class="identity">' + providerIcon(identity.provider, 18) +
    '<div class="text"><div class="title">' + PROVIDER_NAMES[identity.provider] + '</div><div class="detail">' + esc(identity.name ?? '') + '</div></div>' +
    (identities.length > 1
      ? '<button class="button ghost" data-action="remove-identity" data-value="' + identity.provider + '/' + esc(identity.subject) + '">' + t.disconnect + '</button>'
      : '') + '</div>').join('')
  const linked = new Set(identities.map((identity) => identity.provider))
  // While a code is shown, its card stands in for the buttons.
  const missing = overview.signIn ? [] : overview.signInProviders.filter((provider) => !linked.has(provider))
  const connect = missing.length === 0 ? '' : '<div class="buttons">' + missing.map((provider) =>
    '<button class="button" data-action="link" data-value="' + provider + '">' + providerIcon(provider) + t.connect(PROVIDER_NAMES[provider]) + '</button>').join('') + '</div>'
  const merge = overview.pendingMerge
    ? '<div class="notice accent"><div class="title">' + esc(t.mergeTitle(overview.pendingMerge.login)) + '</div><div class="small">' + esc(t.mergeBody(overview.pendingMerge.login)) + '</div>' +
      '<div class="actions"><button class="button primary" data-action="merge-confirm">' + t.mergeConfirm + '</button>' +
      '<button class="button ghost" data-action="merge-cancel">' + t.cancel + '</button></div></div>'
    : ''
  const code = overview.signIn?.link ? codeCard(overview.signIn) : ''
  return '<section class="stack"><div><div class="section-head"><span class="title">' + t.connections + '</span></div><div class="muted small">' + t.connectionsDetail + '</div></div>' +
    '<div class="identities">' + rows + '</div>' + connect + code + merge + '</section>'
}

const groupTitle = (title) => '<h2 class="group-title">' + title + '</h2>'

const FOLDER_TOOLS = [['claude', 'Claude Code', 'claude'], ['codex', 'Codex', 'gpt']]

/**
 * The folders the last scan read Claude Code's and Codex's logs from, by tool, and the button to add one. An added
 * folder the scan did not read (it has no logs, or is being read for the first time) is listed too, so it can go.
 */
function foldersGroup(overview) {
  const tags = { default: t.folderDefault, found: t.folderFound, orca: t.folderOrca }
  const read = new Set(overview.folders.filter((folder) => folder.source === 'added').map((folder) => folder.path))
  const unread = overview.addedFolders.filter((folder) => !read.has(folder.shown))
  const addedPath = (shown) => overview.addedFolders.find((folder) => folder.shown === shown)?.path
  const row = (title, tag, detail, removePath) =>
    '<div class="identity folder-row"><div class="text"><div class="title">' + title + (tag ? '<span class="folder-tag">' + tag + '</span>' : '') + '</div>' +
    '<div class="detail">' + detail + '</div></div>' +
    (removePath ? '<button class="button ghost" data-action="folder-remove" data-value="' + esc(removePath) + '">' + t.folderRemove + '</button>' : '') + '</div>'
  const folderRow = (folder) => {
    // Orca's and Cowork's folders have long machine-made paths, so they show a name and keep the path as a tooltip.
    const named = { orca: t.folderOrca, cowork: t.folderCowork }[folder.source]
    const title = named ? '<span class="plain" title="' + esc(folder.path) + '">' + named + '</span>' : '<span class="path">' + esc(folder.path) + '</span>'
    const detail = folder.files > 0 ? t.folderFiles(count(folder.files), ago(folder.latest)) : t.folderNoRecent
    return row(title, folder.source === 'orca' ? '' : tags[folder.source], detail, folder.source === 'added' ? addedPath(folder.path) : null)
  }
  // A folder just removed stays in the last scan's list until the next scan ends; it is hidden at once.
  const listed = overview.folders.filter((folder) => folder.source !== 'added' || addedPath(folder.path))
  const tools = FOLDER_TOOLS.map(([tool, name, logoId]) => {
    const folders = listed.filter((folder) => folder.tool === tool)
    return '<div class="folder-tool">' + logo(logoId, 15) + name + '</div>' +
      '<div class="identities">' + (folders.map(folderRow).join('') || '<div class="muted small">' + t.folderNone + '</div>') + '</div>'
  }).join('')
  const waiting = unread.length === 0 ? '' : '<div class="identities">' +
    unread.map((folder) => row('<span class="path">' + esc(folder.shown) + '</span>', '', overview.scanning ? t.folderWaiting : t.folderMissing, folder.path)).join('') + '</div>'
  const error = state.folderError ? '<div class="small error-text">' + esc(state.folderError) + '</div>' : ''
  return groupTitle(t.groupFolders) + '<section class="stack"><div class="muted small">' + t.foldersDetail + '</div>' + tools + waiting +
    '<div class="buttons"><button class="button" data-action="folder-add">' + icon('plus', 14) + t.folderAdd + '</button></div>' + error +
    '<div class="muted small">' + t.folderHint + '</div></section>' + reportGroup()
}

/** The report to pass on when usage does not show: a button that makes it, then what it says and a button to copy it. */
function reportGroup() {
  const report = state.report
  const button = (action, name, label, primary) => '<button class="button' + (primary ? '' : ' ghost') + '" data-action="' + action + '"' + (report?.loading ? ' disabled' : '') + '>' + icon(name, 14) + label + '</button>'
  return groupTitle(t.reportTitle) + '<section class="stack"><div class="muted small">' + t.reportDetail + '</div>' +
    (report?.text ? '<pre class="report">' + esc(report.text) + '</pre>' : '') +
    (report?.error ? '<div class="small error-text">' + esc(report.error) + '</div>' : '') +
    '<div class="buttons">' + (report?.text ? button('report-copy', state.reportCopied ? 'check' : 'copy', state.reportCopied ? t.reportCopied : t.reportCopy, true)
      : button('report-make', 'pulse', report?.loading ? t.reportMaking : t.reportMake, true)) + '</div></section>'
}

/**
 * What the macOS menu bar shows, at the top of Settings: a preview of the bar, then a switch for each service's limit
 * (with its logo and how much is used now), then what shows beside them. Windows and Linux trays take no text, so
 * they have no such settings.
 */
function menuBarGroup(overview) {
  if (!IS_MAC) return ''
  const settings = overview.menuBar
  const found = (id) => overview.limits.find((service) => service.service === id)
  const switchFor = (name, label, checked, disabled = false) =>
    '<button class="switch" role="switch" aria-checked="' + checked + '" aria-label="' + esc(label) + '" data-action="menubar-toggle" data-value="' + name + '"' + (disabled ? ' disabled' : '') + '></button>'
  const services = SERVICES.map(([id, name, logoId]) => {
    const service = found(id)
    const top = service && fullest(service)
    const detail = service ? [service.plan, windowLabel(top) + ' ' + Math.round(top.used) + '%'].filter(Boolean).map(esc).join(' · ') : overview.limitsOn ? t.limitNone : t.checkLimitsOff
    return '<div class="setting with-logo' + (service ? '' : ' disabled') + '">' + logo(logoId, 20) +
      '<div class="text"><div class="title">' + name + '</div><div class="detail">' + detail + '</div></div>' +
      switchFor(id, t.menuBarLimit(name), settings[id] && Boolean(service), !service) + '</div>'
  }).join('')
  const line = (title, control) => '<div class="setting"><div class="text"><div class="title">' + title + '</div></div>' + control + '</div>'
  const extras = line(t.menuBarResets, switchFor('resets', t.menuBarResets, settings.resets)) +
    line(t.menuBarToday, segmented('menubar-today', [['off', t.menuBarOff], ['cost', t.menuBarCost], ['tokens', t.menuBarTokens]], settings.today)) +
    line(t.menuBarRank, switchFor('rank', t.menuBarRank, settings.rank))
    + setting('menubar-toggle', t.mbAppIcon, t.mbAppIconDetail, settings.appIcon, false, 'appIcon')
  // The preview follows the worker's update_status: with no limits at all the bar keeps today's usage and the rank.
  const size = MENU_BAR_LOGO[settings.logoSize]
  const shown = settings.order.map((id) => SERVICES.find(([known]) => known === id))
    .filter(([id]) => settings[id] && found(id) && fullest(found(id)).used >= settings.minimum)
    .map(([id, , logoId]) => {
      const used = fullest(found(id)).used
      const hot = settings.warn && used >= WARN_PERCENT
      const style = hot ? ' hot' : settings.logoStyle === 'mono' ? ' mono' : ''
      const bar = settings.display === 'bar' ? '<span class="mb-bar' + (hot ? ' hot' : '') + '"><i style="width:' + used + '%"></i></span>' : ''
      return '<span class="mb-item' + style + '">' + logo(logoId, size) + bar + esc(menuBarText(found(id), settings)) + '</span>'
    })
  const parts = []
  const todayText = { cost: '$' + overview.today.cost.toFixed(2), tokens: tokens(overview.today.tokens) }
  if (overview.limits.length === 0) parts.push(tokens(overview.today.tokens), todayText.cost)
  else if (todayText[settings.today]) parts.push(todayText[settings.today])
  if (overview.weekRank && (overview.limits.length === 0 || settings.rank)) parts.push('#' + overview.weekRank)
  // The services' items sit left of the app's (set_tray_status in main.rs).
  const appIcon = settings.appIcon || shown.length === 0 ? '<img src="logo.png" alt="">' : ''
  const appItem = appIcon || parts.length ? '<span class="mb-item">' + appIcon + esc(parts.join(' · ')) + '</span>' : ''
  const preview = '<div class="menubar-preview">' + shown.join('') + appItem + '</div>'
  const choose = (name, options) => segmented('menubar-choice', options.map(([value, label]) => [name + ':' + value, label]), name + ':' + settings[name])
  const look = line(t.mbLogoStyle, choose('logoStyle', [['color', t.mbColor], ['mono', t.mbMono]])) +
    line(t.mbLogoSize, choose('logoSize', [['small', t.mbSmall], ['medium', t.mbMedium], ['large', t.mbLarge]])) +
    line(t.mbDisplay, choose('display', [['number', t.mbNumber], ['bar', t.mbBar], ['icon', t.mbIcon]])) +
    line(t.mbValue, choose('value', [['used', t.mbUsed], ['left', t.mbLeft]]))
  // The services in their menu bar order, each with arrows to move it.
  const order = '<div class="mb-order">' + settings.order.map((id, index) => {
    // "codex", or "codex-expired" when its sign-in ran out before its limits were ever read.
    const [service, expired] = id.split('-')
    const [, name, logoId] = SERVICES.find(([known]) => known === service)
    const move = (to, iconName, label, off) => '<button class="icon-button" data-action="menubar-move" data-value="' + id + ':' + to + '" aria-label="' + label + '"' + (off ? ' disabled' : '') + '>' + icon(iconName, 13) + '</button>'
    return '<span class="mb-chip">' + move(index - 1, 'left', t.previous, index === 0) + logo(logoId, 14) + name + move(index + 1, 'right', t.next, index === settings.order.length - 1) + '</span>'
  }).join('') + '</div>'
  const minimum = '<div class="setting"><div class="text"><div class="title">' + t.mbMinimum + '</div><div class="detail">' + t.mbMinimumDetail + '</div></div>' +
    segmented('menubar-minimum', [['0', t.mbAlways], ['50', '50%'], ['80', '80%']], String(settings.minimum)) + '</div>'
  const alerts = setting('menubar-toggle', t.mbWarn, t.mbWarnDetail, settings.warn, false, 'warn') +
    setting('menubar-toggle', t.mbLimitAlerts, t.mbLimitAlertsDetail, settings.limitAlerts, false, 'limitAlerts')
  return groupTitle(t.groupMenuBar) + '<section class="stack menubar-group">' + preview + '<div class="muted small">' + t.menuBarDetail + '</div>' +
    '<div class="mb-section">' + t.mbLook + '</div>' + look +
    '<div class="mb-section">' + t.limitsTitle + '</div>' + services + line(t.mbOrder, order) + minimum +
    '<div class="mb-section">' + t.menuBarExtras + '</div>' + extras +
    '<div class="mb-section">' + t.mbAlertsTitle + '</div>' + alerts + '</section>'
}

// ---- World map ----

/** Created the first time the country view shows, then moved into each redraw's slot. */
let worldMap = null

function placeMap() {
  const slot = document.getElementById('map-slot')
  if (!slot) return
  worldMap ??= createMap({
    layer: state.prefs.mapLayer,
    strings: t,
    format: { tokens, money, count, name: countryName, flag, familyLabel },
    onSelect: (code) => selectCountry(code, false),
    onLayerChange: (layer) => choose({ mapLayer: layer })
  })
  slot.replaceWith(worldMap.element)
  const shown = state.countryBoard ? rankedCountries(state.countryBoard) : []
  worldMap.update(shown, state.overview.account?.country ?? null, state.selectedCountry)
}

/** Selecting the selected country again closes its card. From the map, the card is in view already;
 *  from a row further down, zoom the map to the country and scroll back up to it. */
function selectCountry(code, fromRow) {
  // Clicking the map again (a double-click zooms) keeps the country; its row and the card's close button toggle it.
  state.selectedCountry = fromRow && state.selectedCountry === code ? null : code
  render()
  if (!state.selectedCountry || !fromRow) return
  worldMap?.zoomTo(code)
  document.querySelector('.map-card')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

// ---- Frame ----

function statusText(overview) {
  if (overview.scanning) return t.scanning
  if (overview.pendingFiles > 0) return t.pending(count(overview.pendingFiles))
  return overview.scannedAt ? t.updated(ago(overview.scannedAt)) : t.scanning
}

/**
 * A newer version: in the desktop app, one already downloaded, installed by restarting; in Orca, one its catalog
 * offers, updated from the plugin's page. Red when the server asks for it now.
 */
function updateBanner(overview) {
  // The Orca plugin is no longer updated; it asks people to move to the desktop app, which reads the same logs.
  if (!desktopApp) {
    return '<div class="notice update-banner"><div class="text"><div class="title">' + esc(t.pluginEndTitle) + '</div>' +
      '<div class="small">' + esc(t.pluginEndBody) + '</div></div>' +
      '<button class="button primary" data-action="open-download">' + t.pluginEndAction + '</button></div>'
  }
  return ''
}

/**
 * The bottom line: when the last scan was, or a downloaded update with its restart button, which waits there instead of
 * pushing the window's content down; red when the server asks for it now.
 */
function footer(overview) {
  const update = desktopApp && state.appUpdate
  const status = update
    ? '<span class="status update' + (update.required ? ' required' : '') + '" title="' + esc(update.required ? t.updateRequired : '') + '">' +
      esc(t.updateReady(update.version)) + '</span><button class="button primary small" data-action="app-restart">' + t.updateRestart + '</button>'
    : '<span class="status">' + esc(statusText(overview)) + '</span>'
  return '<footer>' + status +
    '<button class="icon-button' + (overview.scanning ? ' spin' : '') + '" data-action="refresh" aria-label="' + t.refresh + '" title="' + t.refresh + '"' + (overview.scanning ? ' disabled' : '') + '>' + icon('refresh', 15) + '</button></footer>'
}

function render() {
  draw()
  attachMovingMonster()
  void watchMachine()
}

function draw() {
  // A panel left open past midnight moves to the next day's room.
  applyRoom()
  const overview = state.overview
  const app = document.getElementById('app')
  if (!overview) {
    app.innerHTML = '<main><div class="empty-text">' + t.scanning + '</div></main>'
    return
  }
  wantedAvatars.clear()
  if (WINDOW === 'settings') {
    app.innerHTML = settingsWindow(overview) + overlay()
    void fetchAvatars()
    openMenuWhereItFits()
    return
  }
  // Usage is split in two in every skin: today (today's figure and the limits) and the activity behind it.
  // Settings open in their own window, from the gear in the header.
  const tabs = [['usage', t.tabToday], ['activity', t.tabActivity], ['ranking', t.tabRanking], ...(monster() ? [['dex', t.tabDex]] : [])]
  if (!tabs.some(([id]) => id === state.prefs.tab)) state.prefs.tab = 'usage'
  const body = { usage: todayTab, activity: activityTab, ranking: rankingTab, dex: dexTab }[state.prefs.tab](overview)
  const errors = [overview.error, state.actionError].filter(Boolean).map((message) => notice(t.failed, message, 'error')).join('')
  // The record's profile has its own update button and status, so the footer would repeat them.
  // A redraw replaces every element; the field being typed in keeps its focus and caret.
  const focused = document.activeElement?.id ? document.activeElement : null
  const caret = focused && [focused.selectionStart, focused.selectionEnd]
  app.innerHTML =
    '<header><div class="brand">' + brand() +
    (overview.weekRank ? '<span class="rank-pill num">' + t.weekRank(overview.weekRank) + '</span>' : '') +
    '<button class="site-link" data-action="open-website" title="' + SITE_URL + '">' + icon('globe', 13) + t.website + '</button>' +
    (desktopApp ? '<button class="icon-button header-gear" data-action="open-settings" title="' + t.tabSettings + '" aria-label="' + t.tabSettings + '">' + icon('settings', 16) + '</button>' : '') + '</div>' +
    '<nav class="tabs" role="tablist">' + tabs.map(([id, label]) =>
      '<button class="tab" role="tab" data-action="tab" data-value="' + id + '" aria-selected="' + (state.prefs.tab === id) + '">' + label + '</button>'
    ).join('') + '</nav></header>' +
    '<main>' + updateBanner(overview) + errors + loginPrompt(overview) + body + '</main>' + footer(overview) + (state.onboarding ? onboarding(overview) : overlay())
  const refocus = focused && document.getElementById(focused.id)
  if (refocus) {
    refocus.focus()
    refocus.setSelectionRange?.(...caret)
  }
  placeMap()
  void fetchAvatars()
  openMenuWhereItFits()
  loadMissing()
  rankMoment()
}

// ---- Pace: the moment your place changed ----

const SEEN_KEY = 'race-seen'
/** Per board shown (scope, league, period, AI): the period, your place and who was just ahead of and behind you when you last looked. */
let seenPlaces = {}
/** Boards already looked at since the panel opened: the moment plays once each. */
const lookedAt = new Set()

/**
 * In Pace, opening the current period's board after your place moved plays the change once over the panel: the old
 * place rolls up (or down) to the new one, with who you passed, or who passed you, since you last looked.
 * Whatever you see is remembered for next time.
 */
function rankMoment() {
  const { prefs } = state
  if (prefs.skin !== 'pace' || prefs.tab !== 'ranking' || state.boardDate) return
  const board = { people: state.board, leagues: state.leagueBoard }[prefs.scope]
  const rank = board?.mine?.rank
  const me = myId()
  if (!rank || board.periodTo < localToday()) return
  const key = [prefs.scope, prefs.scope === 'leagues' ? currentLeague()?.id : '', prefs.period, prefs.family].join(':')
  if (lookedAt.has(key)) return
  lookedAt.add(key)

  const lines = [...board.entries, ...(board.nearby ?? [])]
  const near = lines.filter((entry) => entry.login !== me && Math.abs(entry.rank - rank) <= SUMMARY_AROUND)
  const seen = seenPlaces[key]
  seenPlaces[key] = {
    period: board.periodFrom, rank,
    ahead: near.filter((entry) => entry.rank < rank).map(idOf),
    behind: near.filter((entry) => entry.rank > rank).map(idOf)
  }
  void orca.storage.set(SEEN_KEY, seenPlaces).catch(() => undefined)
  if (!seen || seen.period !== board.periodFrom || seen.rank === rank) return

  const up = rank < seen.rank
  const placeOf = (login) => lines.find((entry) => idOf(entry) === login)?.rank
  const people = up ? seen.ahead.filter((login) => placeOf(login) > rank) : seen.behind.filter((login) => placeOf(login) < rank)
  void playRankMoment(seen.rank, rank, people, lines)
}

/**
 * The banner itself, laid over the panel outside the redrawn page so a redraw does not restart it. The faces in it
 * are fetched first, as the board's first drawing may still be waiting for them.
 */
async function playRankMoment(from, to, people, lines) {
  const up = to < from
  const pictures = people.slice(0, 3).map((login) => pictureOf(lines.find((entry) => idOf(entry) === login)))
  const missing = pictures.filter((url) => url && !state.avatars[url])
  if (missing.length) Object.assign(state.avatars, await orca.plugin.request('avatars.get', { urls: missing }).catch(() => ({})))
  const names = people.slice(0, 2).join(', ') + (people.length > 2 ? ' ' + t.momentMore(people.length - 2) : '')
  const text = people.length ? (up ? t.momentPassed(esc(names)) : t.momentPassedBy(esc(names))) : (up ? t.momentUp : t.momentDown)
  const faces = people.slice(0, 3).map((login, index) => avatar(login, 24, pictures[index])).join('')
  document.querySelector('.rank-moment')?.remove()
  const moment = document.createElement('div')
  moment.className = 'rank-moment ' + (up ? 'up' : 'down')
  moment.setAttribute('role', 'status')
  moment.innerHTML = '<div class="rm-rank num"><span class="rm-old">' + from + '</span><span class="rm-new">' + to + '</span></div>' +
    '<div class="rm-text"><b class="num">' + (up ? '▲' : '▼') + Math.abs(from - to) + ' · ' + t.momentSince + '</b><small>' + text + '</small></div>' +
    (faces ? '<div class="rm-faces">' + faces + '</div>' : '')
  document.body.append(moment)
  moment.addEventListener('animationend', (event) => {
    if (event.animationName !== 'rm-out') return
    moment.remove()
    // Then your row on the board flashes, as "Jump to my row" does.
    const row = document.querySelector('.board .trow.self')
    row?.classList.remove('flash')
    void row?.offsetWidth
    row?.classList.add('flash')
  })
}


// ---- Settings window ----

/** The panel opened with ?window=settings is the settings window: a sidebar of sections and the chosen one beside it. */
const WINDOW = new URLSearchParams(location.search).get('window')
const WINDOW_SECTIONS = [['general', 'sliders'], ['menubar', 'menubar'], ['skin', 'palette'], ['account', 'user'], ['folders', 'folder']]

function settingsWindow(overview) {
  const account = overview.account
  // The menu bar section is for the Mac's menu bar only.
  const sections = WINDOW_SECTIONS.filter(([id]) => id !== 'menubar' || IS_MAC)
  const section = sections.some(([id]) => id === state.windowSection) ? state.windowSection : sections[0][0]
  // Each skin marks the sections its own way: sea creatures in the whale skins, tier emblems in League of Tokens,
  // and in Pace a lane number on a track.
  const creature = { general: 3, menubar: 2, skin: 5, account: 4, folders: 1 }
  const emblemOf = { general: 'gold', menubar: 'platinum', skin: 'diamond', account: 'master', folders: 'emerald' }
  const navIcon = (id, name, index) => {
    if (creatures()) return '<span class="win-nav-icon creature"><img src="skins/' + state.prefs.skin + '/' + creature[id] + '.png" alt=""></span>'
    if (pace()) return '<span class="win-nav-icon lane num">' + (index + 1) + '</span>'
    return '<span class="win-nav-icon emblem-icon"><img src="tiers/' + emblemOf[id] + '.png" alt=""></span>'
  }
  const nav = sections.map(([id, name], index) => '<button type="button" class="win-nav" data-action="window-section" data-value="' + id + '" aria-current="' + (id === section) + '">' +
    navIcon(id, name, index) + t.winSections[id] + '</button>').join('')
  // Every skin in light and in dark, side by side: a card sets both. Someone still following the system from before
  // keeps it until they pick a card; the card marked is the one showing now.
  const dark = state.prefs.theme === 'dark' || (state.prefs.theme === 'system' && document.documentElement.classList.contains('dark'))
  // Token Monster's other rooms are looks of their own, next to its light and dark (the peach room by day and at night).
  const looksOf = (id) => [['light', t.themeLight], ['dark', t.themeDark], ...(id === 'monster' ? ROOMS.slice(1).map((room) => [room, t.roomNames[room]]) : [])]
  const chosen = (id, look) => id === state.prefs.skin && (ROOMS.includes(look) ? state.prefs.room === look
    : dark === (look === 'dark') && (id !== 'monster' || state.prefs.room === 'peach'))
  const cards = SKINS.map(([id, name]) => '<div class="skin-pair"><div class="skin-pair-name"><b>' + name + '</b><small>' + t.skinNotes[id] + '</small></div>' +
    '<div class="skin-looks' + (id === 'monster' ? ' many' : '') + '">' + looksOf(id).map(([look, label]) =>
      '<button type="button" class="skin-card" data-action="skin-look" data-value="' + id + ':' + look + '" aria-pressed="' + chosen(id, look) + '">' +
      '<img src="skins/previews/' + id + '-' + look + '.png" alt=""><span class="skin-name">' + label + '</span></button>').join('') + '</div></div>').join('')
  const visibility = account ? '<section class="stack">' +
    setting('toggle-listed', t.listed, t.listedDetail, account.listed) +
    setting('toggle-commits', t.shareCommits, t.shareCommitsDetail, account.shareCommits) +
    setting('toggle-country', t.shareCountry, t.shareCountryDetail(account.country ? flag(account.country) + ' ' + esc(countryName(account.country)) : t.unknownCountry), account.shareCountry) +
    '</section>' + notice(t.privacyTitle, t.privacy) : signInCard(overview)
  const content = {
    general: '<section class="stack">' + setting('toggle-alerts', t.alerts, t.alertsDetail, overview.alerts) + setting('toggle-limits', t.checkLimits, t.checkLimitsDetail, overview.limitsOn) + languageSetting() + '</section>',
    menubar: menuBarGroup(overview),
    skin: '<div class="skin-pairs">' + cards + '</div>',
    account: visibility,
    folders: foldersGroup(overview),
  }[section]
  const who = account ? '<div class="win-foot">' + avatar(account.login, 22, account.avatarUrl) + '<span>' + esc(account.login) + '</span></div>' : ''
  return '<div class="win"><aside class="win-side"><div class="win-brand">' + brand() + '</div>' +
    '<div class="win-group">' + t.tabSettings + '</div>' + nav + who + '</aside>' +
    '<main class="win-main"><h1 class="win-title">' + t.winSections[section] + '</h1>' + content + '</main></div>'
}


/**
 * The whale skins' activity, as a dive log: what you ate today, this week, this month and in all, as depth cards; the
 * last 30 days as dives hanging from the surface, each as deep as that day's usage, the deepest one marked; your deepest
 * dives (best day and week, longest streak); and what you ate most, the top models, as a menu.
 */
function seaActivity(overview) {
  const lifetime = overview.account?.lifetime
  const gauge = (label, totals) => '<div class="log-gauge"><small>' + label + '</small><b class="num">' + tokens(totals.tokens) + '</b><span class="num">' + money(totals.cost) + '</span></div>'
  const gauges = '<section class="sea-card log-card log-gauges">' + gauge(t.today, overview.today) + gauge(t.thisWeek, overview.week) + gauge(t.thisMonth, overview.month) +
    (lifetime ? gauge(t.lifetime, lifetime) : '') + '</section>'

  // The dive log: each day hangs from the surface as deep as that day's amount, the whale at the deepest.
  const chart = dailyChart(overview)
  const dives = chart.days.map((day) => {
    const amount = chart.amountOf(day)
    if (amount === 0) return '<div class="dive empty' + chart.marks(day) + '"></div>'
    const parts = chart.order.filter((family) => chart.amountOfUsage(day.families[family]) > 0).map((family) =>
      '<span style="flex:' + chart.amountOfUsage(day.families[family]) + ';--c:' + familyColor(family) + '"></span>').join('')
    return '<div class="dive' + (day === chart.best ? ' deepest' : '') + chart.marks(day) + '"><i style="height:' + Math.max(4, (amount / chart.peak) * 100) + '%">' + parts + '</i>' +
      (day === chart.best ? '<img src="skins/' + state.prefs.skin + '/6.png" alt="">' : '') + '</div>'
  }).join('')
  // A depth gauge down the left: the surface, half the deepest day and the deepest.
  const depthScale = '<div class="dive-depth num"><span>0</span><span>' + chart.shown(chart.peak / 2) + '</span><span>' + chart.shown(chart.peak) + '</span></div>'
  const diveLog = '<section class="sea-card log-card dive-card"><h3>' + t.seaDiveLog(chart.span) + '<span class="num">' + t.tokensUnit(tokens(chart.totals.tokens)) + ' · ' + money(chart.totals.cost) + '</span></h3>' +
    chart.controls + '<div class="dive-sea">' + depthScale + '<div class="dives" style="--days:' + chart.span + '">' + dives + averageLine(chart) + '</div></div>' +
    chart.dayNames + chart.foot + '</section>'

  const activity = overview.activity
  // Each record has a sea creature of this skin: a dolphin for the best day, the blue whale for the best week, an orca for the streak.
  const creature = (level) => '<img src="skins/' + state.prefs.skin + '/' + level + '.png" alt="">'
  const record = (icon, title, value, detail) => '<div class="log-record"><span>' + icon + '</span><div><b>' + title + '</b><small>' + detail + '</small></div><b class="num">' + value + '</b></div>'
  const records = activity ? '<section class="sea-card log-card"><h3>' + t.seaRecords + '</h3>' +
    (activity.bestDay ? record(creature(3), t.recordDay, tokens(activity.bestDay.tokens), esc(shortDay(activity.bestDay.day)) + ' · ' + money(activity.bestDay.cost)) : '') +
    (activity.bestWeek ? record(creature(6), t.recordWeek, tokens(activity.bestWeek.tokens), esc(shortDay(activity.bestWeek.week)) + ' · ' + money(activity.bestWeek.cost)) : '') +
    record(creature(4), t.recordStreak, count(activity.longestStreak) + t.daysUnit(activity.longestStreak), t.seaDives(count(activity.streak), count(activity.longestStreak))) + '</section>' : ''

  const total = Math.max(1, overview.last30.tokens)
  const menu = overview.topModels.slice(0, 5).map((model, index) => {
    const share = (model.tokens / total) * 100
    return '<div class="menu-row"><span class="menu-place num">' + (index + 1) + '</span><strong title="' + esc(model.model) + '">' + esc(model.model) + '</strong>' +
      '<div class="tank-bar"><i style="width:' + share + '%;background:' + familyColor(model.family) + '"></i></div><span class="num">' + tokens(model.tokens) + '</span><small class="num">' + Math.round(share) + '%</small></div>'
  }).join('')
  const menuCard = '<section class="sea-card log-card"><h3>' + t.seaMenu + '</h3>' + (menu || '<div class="empty-text small">' + t.noUsage + '</div>') + '</section>'
  return gauges + diveLog + records + menuCard + skillsCard(overview)
}


// ---- First run ----

const ONBOARDED_KEY = 'onboarded'

/**
 * The first run, once, built on the person's own numbers rather than a tour: what their AI tools used in the last 30
 * days (still counting while the logs are read, with no need to wait), a skin to see it in, and where this month's
 * usage would place them on the public board, which signing in makes real. "Skip" and the last button close it.
 */
function onboarding(overview) {
  const step = state.onboarding
  const skip = '<button class="ob-skip" data-action="ob-step" data-value="0">' + t.obSkip + '</button>'
  const head = '<div class="ob-top"><span class="ob-step num">' + step + ' / ' + (overview.account ? 2 : 3) + '</span>' + skip + '</div>'
  const next = (to, label = t.obNext) => '<button class="button primary ob-next" data-action="ob-step" data-value="' + to + '">' + label + ' ' + icon('right', 14) + '</button>'
  let body = ''
  if (step === 1) {
    const reading = overview.scanning || overview.pendingFiles > 0 || !overview.scannedAt
    const names = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', gemini: 'Gemini CLI' }
    const tools = [...new Set(overview.folders.filter((folder) => folder.files > 0).map((folder) => names[folder.tool] ?? folder.tool))]
    const top = overview.topModels[0]
    // In Token Monster a monster says hello first.
    const hello = monster() ? '<div class="ob-hello"><img src="skins/monster/3.png" alt=""><span>' + t.obHello + '</span></div>' : ''
    body = hello + '<p class="ob-kicker">' + (tools.length ? t.obUsedWith(tools.map(esc).join(' · ')) : t.obLooking) + '</p>' +
      '<div class="ob-number num">' + tokens(overview.last30.tokens) + '</div>' +
      '<p class="ob-under">' + t.obLast30(money(overview.last30.cost)) + (reading ? '<span class="ob-live">' + t.obCounting + '</span>' : '') + '</p>' +
      (top ? '<div class="ob-fact"><span>' + t.obMostUsed + '</span><b>' + esc(top.model) + '</b></div>' : '') +
      (overview.activity ? '<div class="ob-fact"><span>' + t.obStreakNow + '</span><b class="num">' + t.streakDays(overview.activity.streak).replace(/^/, count(overview.activity.streak) + ' ') + '</b></div>' : '') +
      '<div class="ob-end"><small>' + t.obPrivate + '</small>' + next(2) + '</div>'
  } else if (step === 2) {
    const dark = state.prefs.theme === 'dark' || (state.prefs.theme === 'system' && document.documentElement.classList.contains('dark'))
    const mode = dark ? 'dark' : 'light'
    const cards = SKINS.map(([id, name]) => '<button type="button" class="ob-skin" data-action="skin" data-value="' + id + '" aria-pressed="' + (id === state.prefs.skin) + '">' +
      '<img src="skins/previews/' + id + '-' + mode + '.png" alt=""><b>' + name + '</b></button>').join('')
    body = '<h1>' + t.obSkinTitle + '</h1><div class="ob-skins">' + cards + '</div>' +
      '<div class="ob-end">' + segmented('ob-mode', [['light', t.themeLight], ['dark', t.themeDark]], mode) + next(overview.account ? 0 : 3, overview.account ? t.obStart : t.obNext) + '</div>'
  } else {
    // Where this month's usage would land on the public board, before signing in.
    const board = state.board
    const mine = overview.month.tokens
    const above = board ? board.entries.filter((entry) => entry.tokens > mine).length : null
    const inTop = board && (above < board.entries.length || board.entries.length >= board.participants)
    const place = board && mine > 0 ? (inTop ? t.obWouldPlace(count(above + 1), count(board.participants + 1)) : t.obWouldPlaceOut(count(board.entries.length))) : t.obNoPlace
    const buttons = overview.signInProviders.map((provider, index) =>
      '<button class="button' + (index === 0 ? ' primary' : '') + '" data-action="signin" data-value="' + provider + '">' + providerIcon(provider) + t.signInWith(PROVIDER_NAMES[provider]) + '</button>').join('')
    // As in a ranked game's placement: the tier this month's usage would earn, then the place.
    const rank = board && mine > 0 && inTop ? above + 1 : null
    const tier = board?.thresholds && mine > 0 ? seasonTier(mine, rank, { ...board, participants: board.participants + 1 }) : null
    body = '<div class="ob-place"><p class="ob-kicker">' + t.obPlacement + '</p>' + (tier !== null ? '<div class="ob-tier">' + emblem(tier, 96) + '<b>' + tierName(tier) + '</b></div>' : '') +
      '<div class="ob-number num">' + place + '</div><p class="ob-under">' + t.obThisMonth(tokens(mine)) + '</p></div>' +
      '<p class="ob-under">' + t.obJoinBody + '</p><div class="ob-sign">' + buttons + '</div>' +
      '<div class="ob-end"><small>' + t.signInScope + '</small><button class="button ghost" data-action="ob-step" data-value="0">' + t.obLater + '</button></div>'
  }
  return '<div class="ob" role="dialog" aria-modal="true"><div class="ob-col">' + head + body + '</div></div>'
}



/** An open menu opens on the side of its button with more room, no taller than that room, so it is never cut off. */
function openMenuWhereItFits() {
  const menu = document.querySelector('.dropdown-menu')
  if (!menu) return
  const button = menu.parentElement.getBoundingClientRect()
  const below = window.innerHeight - button.bottom - 12
  const above = button.top - 12
  const up = below < menu.scrollHeight && above > below
  menu.classList.toggle('up', up)
  menu.style.maxHeight = Math.min(260, up ? above : below) + 'px'
}

/** The skills used most in the last 30 days, by how many conversations used them, for both services or one. Claude Code also shows its calls. Read on this computer only. */
function skillsCard(overview) {
  const service = state.skillService
  const chatsOf = (skill) => service === 'all' ? (skill.claude?.chats ?? 0) + (skill.codex?.chats ?? 0) : skill[service]?.chats ?? 0
  const hidden = state.prefs.hiddenSkills
  const skills = (overview.topSkills ?? []).filter((skill) => chatsOf(skill) > 0 && !hidden.includes(skill.name)).sort((a, b) => chatsOf(b) - chatsOf(a)).slice(0, 8)
  const most = Math.max(1, ...skills.map(chatsOf))
  const logoOf = (id) => logo(SERVICES.find(([serviceId]) => serviceId === id)[2], 11)
  const rows = skills.map((skill, index) => {
    // Under the number: which tools used it, or for Claude Code alone its calls.
    const under = service === 'all' ? '<small class="skill-tools">' + ['claude', 'codex'].filter((id) => skill[id]).map(logoOf).join('') + '</small>'
      : service === 'claude' ? '<small>' + t.skillCalls(count(skill.claude.calls)) + '</small>' : ''
    return '<div class="skill-row"><span class="skill-place num">' + (index + 1) + '</span>' +
      '<strong class="skill-name" title="' + esc(skill.name) + '">' + esc(skill.name) + '</strong>' +
      '<div class="meter"><span style="width:' + (chatsOf(skill) / most) * 100 + '%"></span></div>' +
      '<span class="skill-count num">' + t.skillChats(count(chatsOf(skill))) + under + '</span>' +
      '<button type="button" class="skill-hide" data-action="skill-hide" data-value="' + esc(skill.name) + '" title="' + esc(t.skillHide) + '" aria-label="' + esc(t.skillHide + ': ' + skill.name) + '">' + icon('eyeOff', 13) + '</button></div>'
  }).join('')
  const filter = segmented('skill-service', [['all', t.skillsAll], ['claude', logoOf('claude') + 'Claude'], ['codex', logoOf('codex') + 'Codex']], service)
  const card = whale() ? 'sea-card log-card' : 'card'
  const heading = whale() ? 'h3' : 'h2'
  // The skills left out, and a way to bring each back.
  const hiddenList = hidden.length === 0 ? '' : '<div class="skills-hidden"><button type="button" class="skills-hidden-toggle" data-action="skills-hidden" aria-expanded="' + state.showHiddenSkills + '">' +
    t.skillsHidden(count(hidden.length)) + icon('down', 12) + '</button>' +
    (state.showHiddenSkills ? '<div class="skill-chips">' + hidden.map((name) => '<button type="button" class="skill-chip" data-action="skill-show" data-value="' + esc(name) + '" title="' + esc(t.skillShow) + '">' +
      esc(name) + icon('plus', 11) + '</button>').join('') + '</div>' : '') + '</div>'
  return '<section class="' + card + ' skills-card"><' + heading + '><span>' + t.skillsTitle + '</span>' + filter + '</' + heading + '>' +
    (rows || '<div class="empty-text small">' + t.skillsNone + '</div>') + hiddenList + '<p class="skills-note">' + t.skillsNote + '</p></section>'
}


// ---- Talking to the worker ----

/** Asks the worker for pictures drawn in the last redraw that it has not fetched yet, then redraws with them. */
async function fetchAvatars() {
  const urls = [...wantedAvatars].filter((url) => !requestedAvatars.has(url))
  if (urls.length === 0) return
  for (const url of urls) requestedAvatars.add(url)
  const pictures = await orca.plugin.request('avatars.get', { urls }).catch(() => ({}))
  if (Object.keys(pictures).length === 0) return
  Object.assign(state.avatars, pictures)
  render()
}

/** Starts loading what the shown tab needs and does not have: leagues, this month's worldwide board, past tiers. */
function loadMissing() {
  if (!state.overview.account) return
  if (state.leagues === null && !loading.has('leagues')) void loadLeagues()
  // Tiers come from the worldwide board, so it is loaded whatever the tab shows.
  if ((state.season === undefined || state.seasonStale) && !loading.has('season')) void loadSeason()
  if (state.prefs.tab === 'usage' && state.pastMonths === null && !loading.has('months')) void loadPastMonths()
}

async function loadLeagues() {
  loading.add('leagues')
  try {
    state.leagues = await orca.plugin.request('leagues.get')
    loading.delete('leagues')
    render()
  } catch {
    // Tried once; the Leagues view asks again and shows why it failed.
  }
}

/** This month's worldwide board, for the tiers. */
async function loadSeason() {
  loading.add('season')
  state.seasonStale = false
  try {
    state.season = await orca.plugin.request('board.get', { period: 'month', family: 'all', metric: 'tokens' })
    state.seasonError = null
  } catch (failure) {
    // A board already shown stays; without one, null keeps it from being asked again on every redraw, until a refresh or new upload.
    if (!state.season) {
      state.season = null
      state.seasonError = failureText(failure)
    }
  }
  loading.delete('season')
  render()
}

/**
 * The user's last three seasons as the server saved them, for the tiers under the name. They never change once saved;
 * there are none before the first season (December 2026) has been saved on January 3.
 */
async function loadPastMonths() {
  loading.add('months')
  const seasons = await orca.plugin.request('seasons.get').catch(() => [])
  state.pastMonths = seasons.slice(0, 3)
  loading.delete('months')
  render()
}

/**
 * This month's board changes with every upload, so it is asked for again; the one shown stays until the new one comes.
 * Another account's board is dropped at once.
 */
function forgetRecords(sameAccount = true) {
  state.seasonError = null
  if (sameAccount && state.season) state.seasonStale = true
  else state.season = undefined
}

/** Crops the middle square of an image file or loaded image to AVATAR_SIZE pixels and encodes it as WebP. */
async function squareImage(source) {
  const bitmap = await createImageBitmap(source)
  const side = Math.min(bitmap.width, bitmap.height)
  const canvas = document.createElement('canvas')
  canvas.width = AVATAR_SIZE
  canvas.height = AVATAR_SIZE
  canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE)
  const image = canvas.toDataURL('image/webp', 0.85)
  if ((image.length - image.indexOf(',') - 1) * 0.75 > AVATAR_MAX_BYTES) throw new Error('too large')
  return image
}

async function uploadAvatar(source) {
  if (!source) return
  let image
  try {
    image = await squareImage(source)
  } catch {
    state.actionError = t.avatarFailed
    render()
    return
  }
  await run('avatar.upload', { image })
}

/** A monster on its backdrop, square, as the profile picture. */
async function uploadMonster(index) {
  const image = new Image()
  image.src = 'skins/monster/' + index + '.png'
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = AVATAR_SIZE
  canvas.height = AVATAR_SIZE
  const context = canvas.getContext('2d')
  context.fillStyle = MONSTER_BACKDROPS[index]
  context.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE)
  // The monster fills most of the square, sitting a little low like on a floor.
  const scale = (AVATAR_SIZE * 0.84) / Math.max(image.width, image.height)
  const width = image.width * scale
  const height = image.height * scale
  context.drawImage(image, (AVATAR_SIZE - width) / 2, AVATAR_SIZE - height - AVATAR_SIZE * 0.04, width, height)
  await uploadAvatar(canvas)
}

async function uploadTemplate(name) {
  const image = new Image()
  image.src = 'avatars/' + name + '.jpg'
  await image.decode()
  await uploadAvatar(image)
}

/** The login last typed, checked with the server after a pause; an answer for an older one is dropped. */
let typedLogin = null

/** Says under the field whether the typed login is free and allowed, once typing pauses. */
async function checkTypedLogin(form, login) {
  typedLogin = login
  await new Promise((done) => setTimeout(done, 400))
  if (typedLogin !== login) return
  const answer = await orca.plugin.request('login.check', { login }).catch(() => null)
  if (typedLogin !== login || !answer || !form.isConnected) return
  const hint = form.querySelector('[data-login-hint]')
  hint.className = 'small ' + (answer.available ? 'ok-text' : 'error-text')
  hint.textContent = answer.available ? t.loginAvailable : answer.reason === 'login_taken' ? t.loginTaken : t.loginInvalid
}

/** The handle last typed, checked with the server after a pause; an answer for an older one is dropped. */
let typedHandle = null

/** Says under the field whether the typed handle is free and allowed, once typing pauses. */
async function checkTypedHandle(form, handle) {
  typedHandle = handle
  await new Promise((done) => setTimeout(done, 400))
  if (typedHandle !== handle) return
  const answer = await orca.plugin.request('handle.check', { handle }).catch(() => null)
  if (typedHandle !== handle || !answer || !form.isConnected) return
  const hint = form.querySelector('[data-handle-hint]')
  hint.className = 'small ' + (answer.available ? 'ok-text' : 'error-text')
  hint.textContent = answer.available ? t.handleAvailable : answer.reason === 'handle_taken' ? t.handleTaken : t.handleInvalid
}

async function saveHandle(handle) {
  try {
    state.overview = await orca.plugin.request('handle.set', { handle })
    state.handleDraft = null
    state.handleError = null
  } catch (failure) {
    const reason = failureText(failure)
    state.handleError = { handle_taken: t.handleTaken, bad_handle: t.handleInvalid, handle_too_soon: t.handleTooSoon }[reason.match(/handle_taken|bad_handle|handle_too_soon/)?.[0]] ?? reason
  }
  render()
}

/** The server decides which logins are allowed (any visible characters, 1 to 39) and that each is free. */
async function saveLogin(login) {
  if (!login) {
    state.loginError = t.loginInvalid
    render()
    return
  }
  try {
    state.overview = await orca.plugin.request('login.set', { login })
    state.loginDraft = null
    state.loginError = null
  } catch (failure) {
    const reason = failureText(failure)
    state.loginError = { login_taken: t.loginTaken, bad_login: t.loginInvalid }[reason.match(/login_taken|bad_login/)?.[0]] ?? reason
  }
  render()
}

/** Switches the panel's text, numbers and dates, and tells the worker for its status bar and notifications. */
function applyLanguage() {
  language = state.prefs.language === 'system' ? SYSTEM_LANGUAGE : matchLanguage(state.prefs.language)
  // League of Tokens and Monster keep the ranked-game words; the other skins use the sport ones.
  t = stringsFor(language, !['classic', 'monster'].includes(state.prefs.skin))
  relative = new Intl.RelativeTimeFormat(language, { numeric: 'auto' })
  regionNames = new Intl.DisplayNames([language], { type: 'region' })
  document.documentElement.lang = language
  // The map keeps the strings it was made with, so the next redraw makes it again.
  worldMap = null
  void orca.plugin.request('language.set', { language }).catch(() => undefined)
}

/** Places offset + 1 to offset + 100 of the people's board shown, for the full ranking's pages past its top 100. */
async function loadBoardPage(offset) {
  if (state.boardPages[offset] || loading.has('page:' + offset)) return
  loading.add('page:' + offset)
  const { period, family, country } = state.prefs
  const query = { period, family, metric: 'tokens', offset }
  if (state.boardDate) query.date = state.boardDate
  if (country !== 'all') query.country = country
  try {
    state.boardPages[offset] = (await orca.plugin.request('board.get', query)).entries
  } catch (failure) {
    state.boardError = failureText(failure)
  }
  loading.delete('page:' + offset)
  render()
}

async function loadBoard() {
  if (state.prefs.scope === 'countries') return loadCountries()
  if (state.prefs.scope === 'leagues') return loadLeagueBoard()
  const { period, family, country } = state.prefs
  const query = { period, family, metric: 'tokens' }
  if (state.boardDate) query.date = state.boardDate
  if (country !== 'all') query.country = country
  try {
    state.board = await orca.plugin.request('board.get', query)
    state.boardError = null
  } catch (failure) {
    state.boardError = failureText(failure)
  }
  render()
}

async function loadCountries() {
  const query = { period: state.prefs.period }
  if (state.boardDate) query.date = state.boardDate
  try {
    state.countryBoard = await orca.plugin.request('countries.get', query)
    state.boardError = null
  } catch (failure) {
    // A server without the country board answers 404.
    state.boardError = /HTTP 404|not_found|No such/i.test(failureText(failure)) ? t.countriesUnavailable : failureText(failure)
  }
  render()
}

/** Loads the user's leagues the first time, then the chosen league's board. */
async function loadLeagueBoard() {
  if (!state.overview?.account) return render()
  try {
    state.leagues ??= await orca.plugin.request('leagues.get')
    const league = currentLeague()
    if (league) {
      const { period, family } = state.prefs
      const query = { period, family, metric: 'tokens', league: league.id }
      if (state.boardDate) query.date = state.boardDate
      state.leagueBoard = await orca.plugin.request('board.get', query)
    }
    state.boardError = null
  } catch (failure) {
    state.boardError = failureText(failure)
  }
  render()
}

function openLeagueDialog(mode) {
  state.leagueDialog = mode
  state.leagueDraft = mode === 'settings' ? currentLeague().name : ''
  state.leagueError = null
  state.confirmingLeave = false
  render()
  document.getElementById('league-input')?.focus()
}

/** Makes, joins or renames a league from its window, then shows that league's board. */
async function submitLeague(value) {
  const mode = state.leagueDialog
  try {
    const requests = {
      create: () => orca.plugin.request('league.create', { name: value }),
      join: () => orca.plugin.request('league.join', { code: value }),
      settings: () => orca.plugin.request('league.rename', { id: currentLeague().id, name: value })
    }
    const league = await requests[mode]()
    state.leagueDialog = null
    state.leagueDraft = ''
    state.leagueError = null
    state.leagues = null
    chooseBoard({ scope: 'leagues', league: league.id })
  } catch (failure) {
    const reason = failureText(failure)
    const code = LEAGUE_ERRORS.find((name) => reason.includes(name))
    state.leagueError = code ? t.leagueErrors[code] : reason
    render()
  }
}

async function leaveLeague() {
  state.confirmingLeave = false
  state.leagueDialog = null
  try {
    await orca.plugin.request('league.leave', { id: currentLeague().id })
    state.leagues = null
    state.leagueBoard = null
    chooseBoard({ league: null })
  } catch (failure) {
    state.boardError = failureText(failure)
    render()
  }
}

/** Makes the report and shows it, to be read before it is copied. */
async function makeReport() {
  state.report = { loading: true }
  render()
  try {
    state.report = await orca.plugin.request('diagnostics.get')
  } catch (failure) {
    state.report = { error: failureText(failure) }
  }
  render()
}

/** Copied in the press itself: the Mac's web view refuses the clipboard once a press has been waited on. */
async function copyReport() {
  await copyText(state.report.text)
  state.reportCopied = true
  render()
  setTimeout(() => {
    state.reportCopied = false
    render()
  }, 3000)
}

/** Copies text; where the clipboard is not offered, it is copied from a field made for that. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    field.value = text
    document.body.append(field)
    field.select()
    document.execCommand('copy')
    field.remove()
  }
}

async function copyInvite() {
  await copyText(INVITE_ORIGIN + shownCode(currentLeague()))
  state.inviteCopied = true
  render()
  setTimeout(() => {
    state.inviteCopied = false
    render()
  }, 2000)
}

async function run(name, input) {
  try {
    state.overview = await orca.plugin.request(name, input)
    state.actionError = null
  } catch (failure) {
    state.actionError = failureText(failure)
  }
  render()
}

/** Adds or removes a log folder; the refusals the worker answers with a code read as a line under the button. */
async function changeFolders(name, input) {
  try {
    state.overview = await orca.plugin.request(name, input)
    state.folderError = null
  } catch (failure) {
    const reason = failureText(failure)
    state.folderError = t.folderErrors[reason] ?? reason
  }
  render()
}

function choose(changes) {
  Object.assign(state.prefs, changes)
  void orca.storage.set(PREFS_KEY, state.prefs).catch(() => undefined)
  render()
}

function chooseBoard(changes, boardDate = null) {
  state.boardDate = boardDate
  // A new board opens on the summary again, and its later hundreds are asked for again.
  state.boardPage = null
  state.boardPages = {}
  choose(changes)
  void loadBoard()
}

const shownBoard = () => ({ countries: state.countryBoard, leagues: state.leagueBoard })[state.prefs.scope] ?? state.board

const ACTIONS = {
  tab: (value) => choose({ tab: value }),
  theme: (value) => {
    state.prefs.theme = value
    applyTheme()
    choose({})
  },
  // A skin card in the settings window picks the skin and light or dark together.
  // The first run's steps; 0 closes it for good.
  'ob-step': (value) => {
    state.onboarding = Number(value) || null
    if (!state.onboarding) void orca.storage.set(ONBOARDED_KEY, true).catch(() => undefined)
    render()
  },
  'ob-mode': (value) => {
    state.prefs.theme = value
    applyTheme()
    choose({})
  },
  'skin-look': (value) => {
    const [skin, look] = value.split(':')
    const room = ROOMS.includes(look) ? look : 'peach'
    state.prefs.theme = room === 'peach' ? look : 'light'
    if (skin === 'monster') state.prefs.room = room
    ACTIONS.skin(skin)
  },

  skin: (value) => {
    state.prefs.skin = value
    applyTheme()
    // The new skins have their own words for seasons and tiers.
    applyLanguage()
    choose({})
  },
  period: (value) => chooseBoard({ period: value }),
  'chart-days': (value) => choose({ chartDays: Number(value) }),
  // Monster's partner: kept here, and on the account so boards show it.
  partner: (value) => {
    choose({ partner: Number(value) })
    if (state.overview.account) void run('partner.set', { partner: Number(value) })
  },
  'chart-measure': (value) => choose({ chartMeasure: value }),
  'record-period': (value) => choose({ recordPeriod: value }),
  'skill-service': (value) => { state.skillService = value; render() },
  'skill-hide': (name) => choose({ hiddenSkills: [...state.prefs.hiddenSkills, name] }),
  'skill-show': (name) => choose({ hiddenSkills: state.prefs.hiddenSkills.filter((hidden) => hidden !== name) }),
  'skills-hidden': () => { state.showHiddenSkills = !state.showHiddenSkills; render() },
  scope: (value) => chooseBoard({ scope: value }),
  'board-page': (value) => { state.boardPage = Number(value); render() },
  'board-summary': () => { state.boardPage = null; render() },
  'country-measure': (value) => choose({ countryMeasure: value }),
  country: (value) => selectCountry(value, true),
  'country-ranking': (value) => chooseBoard({ scope: 'people', country: value }),
  prev: () => chooseBoard({}, shiftDay(shownBoard().periodFrom, -1)),
  next: () => chooseBoard({}, shiftDay(shownBoard().periodTo, 1)),
  refresh: async () => {
    await run('overview.refresh')
    forgetRecords()
    render()
  },
  signin: (provider) => run('auth.start', { provider }),
  link: (provider) => run('auth.start', { provider, link: true }),
  'cancel-signin': () => run('auth.cancel'),
  'open-signin': () => orca.shell?.openExternal(state.overview.signIn.url),
  'plugin-update': () => orca.shell?.openExternal(PLUGIN_PAGE),
  'app-restart': () => desktopApp.restart(),
  'merge-confirm': () => run('merge.confirm'),
  'merge-cancel': () => run('merge.cancel'),
  'remove-identity': (value) => {
    const slash = value.indexOf('/')
    return run('identity.remove', { provider: value.slice(0, slash), subject: value.slice(slash + 1) })
  },
  'choose-login': () => {
    state.accountPanel = true
    choose({ tab: 'usage' })
    document.getElementById('login-input')?.focus()
  },
  'account-panel': () => { state.accountPanel = true; render() },
  'jump-me': () => {
    // In the full ranking your row is on your page; in the summary it is always shown.
    const rank = shownBoard()?.mine?.rank
    if (state.boardPage !== null && rank) {
      state.boardPage = Math.floor((rank - 1) / PAGE_SIZE)
      render()
    }
    const row = document.querySelector('.board .trow.self')
    if (!row) return
    row.scrollIntoView({ behavior: 'smooth', block: 'center' })
    // A short flash shows which row is yours once it is in view.
    row.classList.remove('flash')
    void row.offsetWidth
    row.classList.add('flash')
  },
  'toggle-listed': () => run('account.set', { listed: !state.overview.account.listed }),
  'toggle-commits': () => run('account.set', { shareCommits: !state.overview.account.shareCommits }),
  'toggle-country': () => run('account.set', { shareCountry: !state.overview.account.shareCountry }),
  'toggle-limits': () => run('limits.set', { on: !state.overview.limitsOn }),
  'toggle-alerts': () => run('alerts.set', { on: !state.overview.alerts }),
  'menubar-toggle': (name) => run('menubar.set', { [name]: !state.overview.menuBar[name] }),
  'menubar-today': (shown) => run('menubar.set', { today: shown }),
  'menubar-choice': (picked) => {
    const [name, value] = picked.split(':')
    return run('menubar.set', { [name]: value })
  },
  'menubar-minimum': (value) => run('menubar.set', { minimum: Number(value) }),
  'menubar-move': (picked) => {
    const [id, to] = picked.split(':')
    const order = state.overview.menuBar.order.filter((known) => known !== id)
    order.splice(Number(to), 0, id)
    return run('menubar.set', { order })
  },
  'folder-add': () => changeFolders('folders.add'),
  'folder-remove': (value) => changeFolders('folders.remove', { path: value }),
  'avatar-choice': (value) => {
    state.avatarPicker = false
    return run('avatar.set', { choice: value })
  },
  'avatar-picker': () => { state.avatarPicker = true; render() },
  dropdown: (name) => {
    state.openDropdown = state.openDropdown === name ? null : name
    render()
  },
  'dropdown-pick': (picked) => {
    const colon = picked.indexOf(':')
    state.openDropdown = null
    pickOption(picked.slice(0, colon), picked.slice(colon + 1))
  },
  player: (login) => {
    state.player = login
    render()
  },
  'open-github': (login) => orca.shell?.openExternal('https://github.com/' + encodeURIComponent(login)),
  'open-website': () => orca.shell?.openExternal(SITE_URL),
  'open-download': () => orca.shell?.openExternal(SITE_URL + '#downloads'),
  'overlay-close': () => {
    state.avatarPicker = false
    state.accountPanel = false
    state.confirmingDelete = false
    state.leagueDialog = null
    state.player = null
    state.tierTable = false
    render()
  },
  'tier-table': () => { state.tierTable = true; render() },
  'open-settings': () => desktopApp?.openSettings(),
  'window-section': (value) => { state.windowSection = value; render() },
  'avatar-monster': (index) => {
    state.avatarPicker = false
    render()
    return uploadMonster(Number(index))
  },
  'avatar-template': (name) => {
    state.avatarPicker = false
    render()
    return uploadTemplate(name)
  },
  'league-dialog': (mode) => openLeagueDialog(mode),
  'league-copy': () => copyInvite(),
  'report-make': () => makeReport(),
  'report-copy': () => copyReport(),
  'league-leave': () => { state.confirmingLeave = true; render() },
  'league-leave-cancel': () => { state.confirmingLeave = false; render() },
  'league-leave-confirm': () => leaveLeague(),
  signout: () => {
    state.accountPanel = false
    return run('auth.signOut')
  },
  delete: () => { state.confirmingDelete = true; render() },
  'delete-cancel': () => { state.confirmingDelete = false; render() },
  'delete-confirm': () => {
    state.confirmingDelete = false
    state.accountPanel = false
    return run('account.delete')
  }
}

// The daily chart names the day under the pointer in its readout, and goes back to the biggest day when the pointer leaves.
document.addEventListener('mouseover', (event) => {
  const readout = document.querySelector('.chart-readout')
  if (!readout) return
  const bar = event.target.closest?.('[data-tip]')
  readout.textContent = bar ? bar.dataset.tip : readout.dataset.rest
  document.querySelector('.pointed')?.classList.remove('pointed')
  bar?.classList.add('pointed')
})

document.addEventListener('click', (event) => {
  // A click on the dimmed area around a window closes it.
  if (event.target.classList.contains('picker-backdrop')) return ACTIONS['overlay-close']()
  const target = event.target.closest('[data-action]')
  // A click anywhere outside an open menu closes it, and still does what it was aimed at.
  if (state.openDropdown && !event.target.closest('.dropdown')) {
    state.openDropdown = null
    if (!target) return render()
  }
  if (!target || target.disabled) return
  void ACTIONS[target.dataset.action]?.(target.dataset.value)
})

/** What a dropdown's choice changes. */
function pickOption(name, value) {
  if (name === 'language') {
    state.prefs.language = value
    applyLanguage()
    choose({})
  }
  if (name === 'family' || name === 'country') chooseBoard({ [name]: value })
  if (name === 'league') {
    state.confirmingLeave = false
    chooseBoard({ league: Number(value) })
  }
}

document.addEventListener('change', (event) => {
  if (event.target.dataset.change !== 'avatar-file') return
  state.avatarPicker = false
  void uploadAvatar(event.target.files[0])
})

document.addEventListener('input', (event) => {
  if (event.target.dataset.input === 'league') {
    state.leagueDraft = event.target.value
    // In a league's settings, Save turns on once the name differs; a redraw here would be needless.
    const save = event.target.form.querySelector('[data-league-save]')
    if (save) save.disabled = event.target.value.trim() === currentLeague().name
    return
  }
  if (event.target.dataset.input === 'handle') {
    // Handles are lowercase; what is typed is shown that way at once.
    const handle = event.target.value.toLowerCase().replace(/\s+/g, '')
    if (handle !== event.target.value) event.target.value = handle
    state.handleDraft = handle
    state.handleError = null
    const form = event.target.form
    form.querySelector('button').disabled = handle === state.overview.account.handle
    const hint = form.querySelector('[data-handle-hint]')
    hint.className = 'small muted'
    hint.textContent = t.handleHint
    if (handle && handle !== state.overview.account.handle) void checkTypedHandle(form, handle)
    else typedHandle = null
    return
  }
  if (event.target.dataset.input !== 'login') return
  state.loginDraft = event.target.value
  state.loginError = null
  // Only the Save button and the hint change while typing; a full redraw here would be needless.
  const form = event.target.form
  form.querySelector('button').disabled = event.target.value === state.overview.account.login
  const hint = form.querySelector('[data-login-hint]')
  hint.className = 'small muted'
  hint.textContent = t.loginHint
  const login = event.target.value.trim().normalize('NFC')
  if (login && login !== state.overview.account.login) void checkTypedLogin(form, login)
  else typedLogin = null
})

document.addEventListener('submit', (event) => {
  if (event.target.dataset.form === 'league') {
    event.preventDefault()
    void submitLeague(new FormData(event.target).get('value').trim())
    return
  }
  if (event.target.dataset.form === 'handle') {
    event.preventDefault()
    void saveHandle(String(new FormData(event.target).get('handle')).trim().toLowerCase())
    return
  }
  if (event.target.dataset.form !== 'login') return
  event.preventDefault()
  void saveLogin(new FormData(event.target).get('login').trim().normalize('NFC'))
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.openDropdown) {
    state.openDropdown = null
    return render()
  }
  if (event.key === 'Escape' && (state.avatarPicker || state.accountPanel || state.leagueDialog || state.player || state.tierTable)) ACTIONS['overlay-close']()
  // Rows and your own card act with Enter or Space too.
  if ((event.key === 'Enter' || event.key === ' ') && event.target.getAttribute?.('role') === 'button' && event.target.dataset.action) {
    event.preventDefault()
    void ACTIONS[event.target.dataset.action]?.(event.target.dataset.value)
  }
})

// A picture dropped on your own picture in Settings becomes the uploaded one.
document.addEventListener('dragover', (event) => {
  if (event.target.closest('.avatar-drop')) event.preventDefault()
})
document.addEventListener('drop', (event) => {
  if (!event.target.closest('.avatar-drop')) return
  event.preventDefault()
  void uploadAvatar(event.dataTransfer.files[0])
})

// The popup and the settings window share the preferences; a change saved in one is taken up by the other.
orca.plugin.on('prefs.changed', (prefs) => {
  if (!prefs || typeof prefs !== 'object') return
  const looks = prefs.skin !== state.prefs.skin || prefs.language !== state.prefs.language
  Object.assign(state.prefs, prefs)
  applyTheme()
  if (looks) applyLanguage()
  render()
})

orca.plugin.on('overview.changed', (overview) => {
  const previous = state.overview
  state.overview = overview
  // Another account (or none) has other leagues and records.
  if (previous?.account?.login !== overview.account?.login) {
    state.leagues = null
    state.leagueBoard = null
    state.pastMonths = null
    loading.clear()
  }
  if (previous?.account?.login !== overview.account?.login) forgetRecords(false)
  else if (previous?.uploadedAt !== overview.uploadedAt) forgetRecords()
  render()
  // The moving monster laughs when today's tokens go up.
  if (previous && overview.today?.tokens > previous.today?.tokens) monsterLaugh()
  sendPartner()
  if (previous?.account?.login !== overview.account?.login || previous?.uploadedAt !== overview.uploadedAt) void loadBoard()
})

const saved = await orca.storage.get(PREFS_KEY).catch(() => null)
// Someone new (no preferences saved yet, no first run seen) gets the first run; people from before do not.
if (!saved && !(await orca.storage.get(ONBOARDED_KEY).catch(() => null))) state.onboarding = 1
if (saved && typeof saved === 'object') Object.assign(state.prefs, saved)
// Someone who last looked at the countries' board or one country's people, both left out for now, opens on everyone.
if (state.prefs.scope === 'countries') state.prefs.scope = 'people'
state.prefs.country = 'all'
// Ocean Doodle was taken out; its people go on to Ocean, the same creatures. Ember and Signal, tried before, go on to Pace.
if (state.prefs.skin === 'whale-doodle') state.prefs.skin = 'whale-sticker'
// Preferences saved before skins (or with one taken out) open on Token Monster.
if (!SKINS.some(([id]) => id === state.prefs.skin)) state.prefs.skin = 'monster'
if (!ROOMS.includes(state.prefs.room)) state.prefs.room = 'peach'
seenPlaces = (await orca.storage.get(SEEN_KEY).catch(() => null)) ?? {}
applyTheme()
applyLanguage()
render()
state.overview = await orca.plugin.request('overview.get')
sendPartner()
if (desktopApp) {
  state.appUpdate = await desktopApp.update().catch(() => null)
  orca.plugin.on('app.update', (update) => {
    state.appUpdate = update
    render()
  })
}
render()
void loadBoard()
// Keeps "updated 3 minutes ago" current.
setInterval(render, 30_000)
















