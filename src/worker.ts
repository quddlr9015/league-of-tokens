// The plugin's worker: scans the local Claude Code and Codex logs, prices them, uploads day totals
// to the Token Rank server once signed in, keeps the status bar item current and answers the panel.
// The status bar item makes Orca start this worker when the plugin is enabled and keep it running.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ApiError, request } from './api'
import { costMicros, MAKERS, modelMaker, normalizeModel, totalTokens, type Maker, type PricingTable } from './pricing'
import type {
  Account, Board, BoardEntry, BoardQuery, CountryBoard, DayUsage, Explorer, FamilySplit, FamilyUsage, League, ModelUsage, Overview, Period, Rival,
  SignInIdentity, SignInProvider, Totals
} from './protocol'
import { scan, type DayTotals, type ScanResult } from './scan'

/** Where the Orca CLI usually is; a worker's PATH may not include /usr/local/bin. */
const ORCA_CLIS = ['orca', '/usr/local/bin/orca', '/Applications/Orca.app/Contents/Resources/bin/orca']
/** The plugin's key from a catalog or a Git URL install, then from a local folder. */
const PLUGIN_KEYS = ['quddlr9015.ai-token-ranking', 'local.ai-token-ranking']
/** This plugin's version; keep it equal to "version" in orca-plugin.json, which a release changes. */
const PLUGIN_VERSION = '1.13.3'

/** -1, 0 or 1 as version a ("x.y.z") is older than, the same as or newer than b. */
function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

const runFile = (file: string, args: string[]) =>
  new Promise<boolean>((resolve) => execFile(file, args, { timeout: 15_000 }, (failure) => resolve(!failure)))

/**
 * Shows the panel in Orca's right sidebar. Orca has no host call for it, and status bar items
 * cannot open a popover yet (stablyai/orca#48088), so this asks the Orca CLI.
 */
async function showPanel(): Promise<boolean> {
  for (const cli of ORCA_CLIS) {
    for (const key of PLUGIN_KEYS) {
      if (await runFile(cli, ['plugin', 'open', key, '--panel', 'ai-token-ranking'])) return true
    }
  }
  return false
}

const TOKEN_KEY = 'session-token'
// Renamed when the server's table gains makers, so a copy cached before is not used for a day.
const PRICING_KEY = 'pricing-makers'
/** day -> what was last uploaded for it, so unchanged older days are not sent again. */
const UPLOADED_KEY = 'uploaded-days'
const STATUS_ITEM = 'today'
/** The last week's rank and neighbours seen, to tell when someone passed or was passed. */
const RIVAL_KEY = 'rival-seen'
/** The month's AI makers already announced. */
const EXPLORER_KEY = 'explorer-seen'
const ALERTS_KEY = 'alerts'
/** Makers that count toward the explorer tally; "other" is not one AI. */
const NAMED_MAKERS = MAKERS.filter((maker) => maker !== 'other')
/** The last scan's day totals, shown right away after the worker restarts while a new scan runs. */
const LAST_SCAN_KEY = 'last-scan'
/** Set when the person signs out here, so the Herdr mod's session is no longer borrowed. */
const HERDR_SESSION_OFF_KEY = 'herdr-session-off'
// The Herdr mod signs in to the same server; its session works here too until this plugin has its own.
const HERDR_AUTH_FILE = join(homedir(), '.local', 'state', 'herdr-token-rank', 'auth.json')
const PRICING_MAX_AGE_MS = 24 * 60 * 60 * 1000
const AUTO_SYNC_MS = 10 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
// The server keeps the last 40 UTC days; one fewer leaves room for a scan that ends at midnight.
const UPLOAD_DAYS = 39
const MAX_COMMITS_PER_UPLOAD = 5000

type StoredPricing = { fetchedAt: number; table: PricingTable }
type RivalSeen = { week: string; rank: number; above: string | null }
type ExplorerSeen = { month: string; used: string[] }
type DeviceFlow = {
  provider: SignInProvider; link: boolean; deviceCode: string; userCode: string; url: string; expiresAt: number; intervalMs: number
}
type Standing = { rank: number | null; tokens: number; cost_usd: number; commits: number }
/** A board line as the server sends it. */
type ServerEntry = {
  rank: number; previous_rank: number | null; login: string; avatar_url: string | null; country?: string | null
  tokens: number; cost_usd: number; commits: number; github?: string | null
}
type ServerLeague = { id: number; name: string; members: number; invite_code: string; owner: boolean }
const LEAGUE_REFUSALS = ['no_league', 'league_full', 'too_many_leagues', 'bad_invite_code', 'bad_league_name', 'not_owner']

const boardEntry = (entry: ServerEntry): BoardEntry => ({
  rank: entry.rank,
  previousRank: entry.previous_rank,
  login: entry.login,
  country: entry.country ?? null,
  avatarUrl: entry.avatar_url,
  github: entry.github ?? null,
  tokens: entry.tokens,
  cost: entry.cost_usd,
  commits: entry.commits
})
const standingOf = (mine: Standing) => ({ rank: mine.rank, tokens: mine.tokens, cost: mine.cost_usd, commits: mine.commits })
const leagueOf = (league: ServerLeague): League => ({
  id: league.id, name: league.name, members: league.members, inviteCode: league.invite_code, owner: league.owner
})

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const emptyTotals = (): Totals => ({ tokens: 0, cost: 0, commits: 0 })
const message = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure))
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
/** The few lines the worker writes itself (status bar tooltip, notifications), in the panel's languages. */
type WorkerText = {
  today: (tokens: string, cost: string) => string
  weekRank: (rank: number) => string
  chase: (login: string, gap: string) => string
  clickToOpen: string
  upTitle: (rank: number) => string
  passedBody: (login: string) => string
  movedUp: string
  someone: string
  passedYouTitle: (login: string) => string
  passedYouBody: (rank: number, gap: string) => string
  newAiTitle: (label: string) => string
  newAiBody: (count: number) => string
}
const WORKER_TEXT: Record<string, WorkerText> = {
  en: {
    today: (tokens, cost) => 'Today ' + tokens + ' tokens, ' + cost + ' estimated', weekRank: (rank) => '#' + rank + ' this week',
    chase: (login, gap) => gap + ' to pass ' + login, clickToOpen: 'click to open',
    upTitle: (rank) => 'Up to #' + rank + ' this week', passedBody: (login) => 'You passed ' + login + '.', movedUp: 'You moved up.',
    someone: 'Someone', passedYouTitle: (login) => login + ' passed you', passedYouBody: (rank, gap) => 'You are #' + rank + ', ' + gap + ' tokens behind.',
    newAiTitle: (label) => 'New AI: ' + label, newAiBody: (count) => 'Your AI number ' + count + ' this month.'
  },
  ko: {
    today: (tokens, cost) => '오늘 ' + tokens + ' 토큰, 추정 ' + cost, weekRank: (rank) => '이번 주 ' + rank + '위',
    chase: (login, gap) => login + '님까지 ' + gap, clickToOpen: '누르면 열기',
    upTitle: (rank) => '이번 주 ' + rank + '위로 올라섰어요', passedBody: (login) => login + '님을 추월했어요.', movedUp: '순위가 올랐어요.',
    someone: '누군가', passedYouTitle: (login) => login + '님이 나를 추월했어요', passedYouBody: (rank, gap) => '지금 ' + rank + '위, ' + gap + ' 토큰 차이예요.',
    newAiTitle: (label) => '새 AI 발견: ' + label, newAiBody: (count) => '이번 달 ' + count + '번째로 써 본 AI예요.'
  },
  ja: {
    today: (tokens, cost) => '今日 ' + tokens + ' トークン、推定 ' + cost, weekRank: (rank) => '今週 ' + rank + ' 位',
    chase: (login, gap) => login + ' まであと ' + gap, clickToOpen: 'クリックで開く',
    upTitle: (rank) => '今週 ' + rank + ' 位に上がりました', passedBody: (login) => login + ' を抜きました。', movedUp: '順位が上がりました。',
    someone: '誰か', passedYouTitle: (login) => login + ' に抜かれました', passedYouBody: (rank, gap) => '現在 ' + rank + ' 位、差は ' + gap + ' トークンです。',
    newAiTitle: (label) => '新しい AI: ' + label, newAiBody: (count) => '今月 ' + count + ' 個目の AI です。'
  },
  'zh-Hans': {
    today: (tokens, cost) => '今天 ' + tokens + ' tokens，约 ' + cost, weekRank: (rank) => '本周第 ' + rank + ' 名',
    chase: (login, gap) => '距离 ' + login + ' 还差 ' + gap, clickToOpen: '点击打开',
    upTitle: (rank) => '本周升到第 ' + rank + ' 名', passedBody: (login) => '你超过了 ' + login + '。', movedUp: '你的名次上升了。',
    someone: '有人', passedYouTitle: (login) => login + ' 超过了你', passedYouBody: (rank, gap) => '你现在第 ' + rank + ' 名，相差 ' + gap + ' tokens。',
    newAiTitle: (label) => '新 AI：' + label, newAiBody: (count) => '这是你本月用的第 ' + count + ' 个 AI。'
  },
  'zh-Hant': {
    today: (tokens, cost) => '今天 ' + tokens + ' tokens，約 ' + cost, weekRank: (rank) => '本週第 ' + rank + ' 名',
    chase: (login, gap) => '距離 ' + login + ' 還差 ' + gap, clickToOpen: '點擊開啟',
    upTitle: (rank) => '本週升到第 ' + rank + ' 名', passedBody: (login) => '你超過了 ' + login + '。', movedUp: '你的名次上升了。',
    someone: '有人', passedYouTitle: (login) => login + ' 超過了你', passedYouBody: (rank, gap) => '你現在第 ' + rank + ' 名，相差 ' + gap + ' tokens。',
    newAiTitle: (label) => '新 AI：' + label, newAiBody: (count) => '這是你本月用的第 ' + count + ' 個 AI。'
  },
  es: {
    today: (tokens, cost) => 'Hoy ' + tokens + ' tokens, ' + cost + ' estimados', weekRank: (rank) => '#' + rank + ' esta semana',
    chase: (login, gap) => gap + ' para pasar a ' + login, clickToOpen: 'haz clic para abrir',
    upTitle: (rank) => 'Subes al #' + rank + ' esta semana', passedBody: (login) => 'Has pasado a ' + login + '.', movedUp: 'Has subido.',
    someone: 'Alguien', passedYouTitle: (login) => login + ' te ha pasado', passedYouBody: (rank, gap) => 'Vas #' + rank + ', a ' + gap + ' tokens.',
    newAiTitle: (label) => 'Nueva IA: ' + label, newAiBody: (count) => 'Tu IA número ' + count + ' este mes.'
  },
  fr: {
    today: (tokens, cost) => "Aujourd'hui " + tokens + ' tokens, ' + cost + ' estimés', weekRank: (rank) => 'n° ' + rank + ' cette semaine',
    chase: (login, gap) => gap + ' pour dépasser ' + login, clickToOpen: 'cliquer pour ouvrir',
    upTitle: (rank) => 'Vous passez n° ' + rank + ' cette semaine', passedBody: (login) => 'Vous avez dépassé ' + login + '.', movedUp: 'Vous montez au classement.',
    someone: "Quelqu'un", passedYouTitle: (login) => login + ' vous a dépassé', passedYouBody: (rank, gap) => 'Vous êtes n° ' + rank + ', à ' + gap + ' tokens.',
    newAiTitle: (label) => 'Nouvelle IA : ' + label, newAiBody: (count) => 'Votre IA n° ' + count + ' ce mois-ci.'
  },
  de: {
    today: (tokens, cost) => 'Heute ' + tokens + ' Tokens, ' + cost + ' geschätzt', weekRank: (rank) => 'Platz ' + rank + ' diese Woche',
    chase: (login, gap) => 'noch ' + gap + ' bis ' + login, clickToOpen: 'klicken zum Öffnen',
    upTitle: (rank) => 'Diese Woche auf Platz ' + rank, passedBody: (login) => 'Du hast ' + login + ' überholt.', movedUp: 'Du bist aufgestiegen.',
    someone: 'Jemand', passedYouTitle: (login) => login + ' hat dich überholt', passedYouBody: (rank, gap) => 'Du bist auf Platz ' + rank + ', ' + gap + ' Tokens dahinter.',
    newAiTitle: (label) => 'Neue KI: ' + label, newAiBody: (count) => 'Deine KI Nummer ' + count + ' diesen Monat.'
  }
}
/** Language the panel last chose (it tells the worker); before that, the worker's own locale. */
const LANGUAGE_KEY = 'language'
/** The offered language for a BCP 47 tag, as panel/strings.js picks it. */
function matchLanguage(tag: string): string {
  const lower = tag.toLowerCase()
  if (lower.startsWith('zh')) return /hant|-tw|-hk|-mo/.test(lower) ? 'zh-Hant' : 'zh-Hans'
  const base = lower.split('-')[0] ?? 'en'
  return WORKER_TEXT[base] ? base : 'en'
}
/** How many uploaded, GitHub or Google pictures the worker keeps in memory as data URLs. */
const MAX_CACHED_AVATARS = 300
const MAKER_LABELS: Record<Maker, string> = {
  claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', grok: 'Grok', deepseek: 'DeepSeek', qwen: 'Qwen',
  kimi: 'Kimi', glm: 'GLM', mistral: 'Mistral', llama: 'Llama', other: 'Other'
}

/** Monday of the UTC week containing `day`. */
function weekStart(day: string): string {
  const date = new Date(day + 'T00:00:00Z')
  const sinceMonday = (date.getUTCDay() + 6) % 7
  return utcDay(date.getTime() - sinceMonday * DAY_MS)
}

export default function activate(orca: OrcaWorkerApi): void {
  let scanResult: ScanResult | null = null
  let scannedAt: number | null = null
  let scanning = false
  let error: string | null = null
  let pricing: PricingTable | null = null
  let account: Account | null = null
  let weekRank: number | null = null
  let weekTokens = 0
  let rival: Rival | null = null
  let alerts = true
  let text: WorkerText = WORKER_TEXT[matchLanguage(Intl.DateTimeFormat().resolvedOptions().locale)]!
  const avatarCache = new Map<string, string>()
  let uploadedAt: number | null = null
  let deviceFlow: DeviceFlow | null = null
  let signInProviders: SignInProvider[] = ['github']
  /** A linked sign-in that belongs to another account, with the server's token for merging that account in. */
  let pendingMerge: { login: string; token: string } | null = null
  let update: Overview['update'] = null

  async function herdrToken(): Promise<string | null> {
    if ((await orca.storage.get(HERDR_SESSION_OFF_KEY)) === true) return null
    try {
      const auth = JSON.parse(await readFile(HERDR_AUTH_FILE, 'utf8')) as { token?: unknown }
      return typeof auth.token === 'string' ? auth.token : null
    } catch {
      return null
    }
  }

  async function token(): Promise<string | null> {
    return (await orca.secrets.get(TOKEN_KEY)) ?? (await herdrToken())
  }

  async function loadPricing(): Promise<PricingTable | null> {
    const stored = (await orca.storage.get(PRICING_KEY)) as StoredPricing | null
    if (stored && Date.now() - stored.fetchedAt < PRICING_MAX_AGE_MS) return stored.table
    try {
      const table = await request<PricingTable>('GET', '/v1/pricing')
      await orca.storage.set(PRICING_KEY, { fetchedAt: Date.now(), table } as never)
      return table
    } catch {
      return stored?.table ?? null
    }
  }

  async function loadAccount(sessionToken: string): Promise<void> {
    const me = await request<Standing & {
      user: {
        login: string; avatar_url: string | null; github_avatar_url?: string | null; country?: string | null
        // Absent on servers from before Google sign-in, where every account is a GitHub one.
        login_source?: Account['loginSource']; identities?: SignInIdentity[]
      }
      settings: {
        listed: boolean; share_commits: boolean; share_country?: boolean; show_flag?: boolean
        avatar?: 'github' | 'custom' | 'initials'; has_custom_avatar?: boolean
      }
      // Absent on servers from before lifetime totals.
      lifetime?: { tokens: number; cost_usd: number; since: string | null }
    }>('GET', '/v1/me?period=week&metric=tokens&lifetime=1', { token: sessionToken })
    account = {
      login: me.user.login,
      loginSource: me.user.login_source ?? 'github',
      identities: me.user.identities ?? [],
      avatarUrl: me.user.avatar_url,
      listed: me.settings.listed,
      shareCommits: me.settings.share_commits,
      // Servers older than the country board answer neither field.
      shareCountry: me.settings.share_country ?? true,
      showFlag: me.settings.show_flag ?? false,
      avatarChoice: me.settings.avatar ?? 'github',
      hasCustomAvatar: me.settings.has_custom_avatar ?? false,
      githubAvatarUrl: me.user.github_avatar_url ?? me.user.avatar_url,
      country: me.user.country ?? null,
      lifetime: me.lifetime && me.lifetime.since ? { tokens: me.lifetime.tokens, cost: me.lifetime.cost_usd, since: me.lifetime.since } : null
    }
    weekRank = me.rank
    weekTokens = me.tokens
  }

  /** This week's neighbours, from the public board (its top 100). */
  async function loadRival(): Promise<void> {
    if (!weekRank) {
      rival = null
      return
    }
    const myRank = weekRank
    const board = await request<{ period: { key: string }; entries: { rank: number; login: string; tokens: number }[] }>(
      'GET', '/v1/leaderboard?period=week&metric=tokens'
    )
    const above = board.entries.find((entry) => entry.rank === myRank - 1)
    const below = board.entries.find((entry) => entry.rank === myRank + 1)
    rival = {
      rank: myRank,
      above: above ? { login: above.login, gap: Math.max(0, above.tokens - weekTokens) } : null,
      below: below ? { login: below.login, gap: Math.max(0, weekTokens - below.tokens) } : null
    }
    await announceRankChange(board.period.key, rival)
  }

  function notify(title: string, body: string): void {
    if (!alerts) return
    orca.log('notification: ' + title)
    void orca.host.call('notifications.show', { title, body }).catch((failure) => orca.log('notification: ' + message(failure)))
  }

  /** Compares with the rank last seen this week; the first look and a new week only remember. */
  async function announceRankChange(week: string, current: Rival): Promise<void> {
    const seen = (await orca.storage.get(RIVAL_KEY)) as RivalSeen | null
    await orca.storage.set(RIVAL_KEY, { week, rank: current.rank, above: current.above?.login ?? null })
    if (!seen || seen.week !== week || seen.rank === current.rank) return
    if (current.rank < seen.rank) {
      notify(text.upTitle(current.rank), seen.above ? text.passedBody(seen.above) : text.movedUp)
      return
    }
    const passer = current.above?.login ?? text.someone
    notify(text.passedYouTitle(passer), text.passedYouBody(current.rank, compact.format(current.above?.gap ?? 0)))
  }

  /** The named makers used this month, from the local scan. */
  function explorerOf(days: Record<string, { usage: { model: string }[] }>): Explorer {
    const month = utcDay(Date.now()).slice(0, 7)
    const used = new Set<Maker>()
    for (const [day, data] of Object.entries(days)) {
      if (!day.startsWith(month)) continue
      for (const row of data.usage) used.add(modelMaker(row.model))
    }
    return { used: NAMED_MAKERS.filter((maker) => used.has(maker)), total: NAMED_MAKERS.length }
  }

  /** Announces makers used for the first time this month; the first scan of a month only remembers. */
  async function announceNewMakers(explorer: Explorer): Promise<void> {
    const month = utcDay(Date.now()).slice(0, 7)
    const seen = (await orca.storage.get(EXPLORER_KEY)) as ExplorerSeen | null
    await orca.storage.set(EXPLORER_KEY, { month, used: explorer.used })
    if (!seen || seen.month !== month) return
    for (const maker of explorer.used.filter((item) => !seen.used.includes(item))) {
      const label = MAKER_LABELS[maker]
      notify(text.newAiTitle(label), text.newAiBody(explorer.used.length))
    }
  }

  async function forgetAccount(): Promise<void> {
    await orca.secrets.delete(TOKEN_KEY)
    await orca.storage.delete(UPLOADED_KEY)
    account = null
    weekRank = null
    rival = null
    uploadedAt = null
    pendingMerge = null
  }

  function overview(): Overview {
    const today = emptyTotals()
    const week = emptyTotals()
    const month = emptyTotals()
    const last30 = emptyTotals()
    const perDay = new Map<string, DayUsage>()
    const models = new Map<string, ModelUsage>()
    const now = Date.now()
    const todayDay = utcDay(now)
    const thisWeek = weekStart(todayDay)
    const thisMonth = todayDay.slice(0, 7)
    const since30 = utcDay(now - 29 * DAY_MS)
    const mix: Partial<Record<Maker, FamilyUsage>> = {}

    for (const [day, data] of Object.entries(scanResult?.days ?? {})) {
      const totals: Totals = { tokens: 0, cost: 0, commits: data.commits.length }
      const usage: DayUsage = { day, families: {} }
      for (const row of data.usage) {
        const tokens = totalTokens(row)
        const cost = pricing ? costMicros(pricing, row, day) / 1e6 : 0
        const family = modelMaker(row.model)
        const model = normalizeModel(row.model)
        totals.tokens += tokens
        totals.cost += cost
        const split = (usage.families[family] ??= { tokens: 0, cost: 0 })
        split.tokens += tokens
        split.cost += cost
        if (day >= since30) {
          const share = (mix[family] ??= { tokens: 0, cost: 0 })
          share.tokens += tokens
          share.cost += cost
          const known = models.get(model) ?? { model, family, tokens: 0, cost: 0 }
          known.tokens += tokens
          known.cost += cost
          models.set(model, known)
        }
      }
      perDay.set(day, usage)
      const ranges = [[today, day === todayDay], [week, day >= thisWeek], [month, day.startsWith(thisMonth)], [last30, day >= since30]] as const
      for (const [range, inRange] of ranges) {
        if (!inRange) continue
        range.tokens += totals.tokens
        range.cost += totals.cost
        range.commits += totals.commits
      }
    }

    return {
      scannedAt,
      scanning,
      pendingFiles: scanResult?.pendingFiles ?? 0,
      error,
      today,
      week,
      month,
      last30,
      recent: Array.from({ length: 30 }, (_, index) => {
        const day = utcDay(now - (29 - index) * DAY_MS)
        return perDay.get(day) ?? { day, families: {} }
      }),
      topModels: [...models.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 5),
      mix: Object.entries(mix)
        .map(([family, usage]) => ({ family: family as Maker, ...usage }))
        .sort((a, b) => b.tokens - a.tokens),
      account,
      weekRank,
      rival,
      explorer: explorerOf(scanResult?.days ?? {}),
      alerts,
      uploadedAt,
      signIn: deviceFlow ? { provider: deviceFlow.provider, userCode: deviceFlow.userCode, url: deviceFlow.url, link: deviceFlow.link } : null,
      signInProviders,
      pendingMerge: pendingMerge && { login: pendingMerge.login },
      update
    }
  }

  async function updateStatusBar(current: Overview): Promise<void> {
    const parts = [compact.format(current.today.tokens), '$' + current.today.cost.toFixed(2)]
    if (current.weekRank) parts.push('#' + current.weekRank + (current.rival?.above ? ' ▲' + compact.format(current.rival.above.gap) : ''))
    const above = current.rival?.above
    const tooltip = [
      text.today(parts[0]!, parts[1]!),
      current.weekRank ? text.weekRank(current.weekRank) : '',
      above ? text.chase(above.login, compact.format(above.gap)) : '',
      text.clickToOpen
    ].filter(Boolean).join(' · ')
    await orca.host
      .call('statusBar.update', {
        id: STATUS_ITEM,
        text: current.scannedAt === null ? '…' : parts.join(' · '),
        tone: current.error ? 'warning' : 'neutral',
        tooltip: current.error ? current.error.slice(0, 256) : tooltip
      })
      .catch((failure) => orca.log('status bar: ' + message(failure)))
  }

  const publish = (): Overview => {
    const current = overview()
    orca.panels.post('overview.changed', current as never)
    void updateStatusBar(current)
    return current
  }

  /** Today and yesterday always (they are still growing), older days only when they changed since their last upload. */
  /**
   * The tools the server accepts rows from. A server from before OpenCode and Gemini CLI support
   * answers no list and refuses their rows, so only Claude Code and Codex rows go to it.
   */
  async function serverProviders(): Promise<Set<string>> {
    const health = await loadHealth()
    return new Set(health.providers ?? ['claude', 'codex'])
  }

  /** The server's health, which also says which sign-ins it offers (GitHub only before Google sign-in). */
  async function loadHealth(): Promise<{ providers?: string[]; sign_in?: SignInProvider[] }> {
    const health = await request<{ providers?: string[]; sign_in?: SignInProvider[] }>('GET', '/v1/health').catch(() => ({}))
    if ('sign_in' in health && health.sign_in) signInProviders = health.sign_in
    return health
  }

  /**
   * Whether Orca's catalog has a newer version, from the server; required when this one is below the server's minimum.
   * Servers from before /v1/updates, and failed asks, leave the last answer.
   */
  async function loadUpdate(): Promise<void> {
    const reply = await request<{ plugin?: { latest: string | null; minimum: string | null } }>('GET', '/v1/updates').catch(() => null)
    const latest = reply?.plugin?.latest
    if (!reply || !latest) return
    const minimum = reply.plugin?.minimum
    update = compareVersions(PLUGIN_VERSION, latest) < 0
      ? { version: latest, required: Boolean(minimum && compareVersions(PLUGIN_VERSION, minimum) < 0) }
      : null
  }

  async function upload(sessionToken: string, result: ScanResult): Promise<void> {
    const accepted = await serverProviders()
    const sent = ((await orca.storage.get(UPLOADED_KEY)) ?? {}) as Record<string, string>
    const growing = new Set([utcDay(Date.now()), utcDay(Date.now() - DAY_MS)])
    const oldest = utcDay(Date.now() - UPLOAD_DAYS * DAY_MS)
    const signatures: Record<string, string> = {}
    let commitRoom = MAX_COMMITS_PER_UPLOAD
    const days: (DayTotals & { day: string })[] = []
    for (const [day, everything] of Object.entries(result.days).sort(([a], [b]) => b.localeCompare(a))) {
      if (day < oldest) continue
      const data = { ...everything, usage: everything.usage.filter((row) => accepted.has(row.provider)) }
      // "makers:" changes whenever the server starts keeping something new per day, so every day goes up once more.
      const signature = 'makers:' + JSON.stringify(data)
      signatures[day] = signature
      if (!growing.has(day) && sent[day] === signature) continue
      const commits = data.commits.slice(0, commitRoom)
      commitRoom -= commits.length
      days.push({ day, usage: data.usage, commits })
    }
    if (days.length > 0) {
      await request('POST', '/v1/usage', { token: sessionToken, body: { device_id: result.deviceId, days } })
    }
    await orca.storage.set(UPLOADED_KEY, signatures)
    uploadedAt = Date.now()
  }

  async function sync(): Promise<Overview> {
    if (scanning) return overview()
    scanning = true
    error = null
    publish()
    try {
      pricing = await loadPricing()
      await loadUpdate()
      scanResult = await scan()
      scannedAt = Date.now()
      await announceNewMakers(explorerOf(scanResult.days))
      await orca.storage.set(LAST_SCAN_KEY, { scannedAt, result: scanResult } as never)
      const sessionToken = await token()
      if (sessionToken) {
        try {
          await upload(sessionToken, scanResult)
          await loadAccount(sessionToken)
          await loadRival().catch((failure) => orca.log('rival: ' + message(failure)))
        } catch (failure) {
          if (failure instanceof ApiError && failure.status === 401) await forgetAccount()
          else error = message(failure)
        }
      }
    } catch (failure) {
      error = message(failure)
    } finally {
      scanning = false
    }
    // A large first history is read in several runs; continue right away until it is done.
    if (!error && scanResult && scanResult.pendingFiles > 0) setTimeout(() => void sync(), 1000)
    return publish()
  }

  async function pollSignIn(flow: DeviceFlow): Promise<void> {
    let intervalMs = flow.intervalMs
    while (deviceFlow === flow && Date.now() < flow.expiresAt) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
      if (deviceFlow !== flow) return
      try {
        const reply = await request<{ status: string; token?: string; login?: string; merge_token?: string }>(
          'POST', '/v1/auth/token',
          { body: { device_code: flow.deviceCode, provider: flow.provider, link: flow.link }, token: flow.link ? await signedIn() : undefined }
        )
        if (reply.status === 'slow_down') intervalMs += 5000
        // Linking: the sign-in was added, or it has its own account, which the owner may merge in.
        if (reply.status === 'linked' || reply.status === 'in_use') {
          if (reply.status === 'in_use') pendingMerge = { login: reply.login!, token: reply.merge_token! }
          deviceFlow = null
          await loadAccount(await signedIn())
          break
        }
        if (reply.status === 'ok' && reply.token) {
          await orca.secrets.set(TOKEN_KEY, reply.token)
          await orca.storage.delete(HERDR_SESSION_OFF_KEY)
          deviceFlow = null
          await sync()
          return
        }
        if (reply.status === 'expired' || reply.status === 'denied') break
      } catch (failure) {
        error = message(failure)
        break
      }
    }
    if (deviceFlow === flow) deviceFlow = null
    publish()
  }

  async function signedIn(): Promise<string> {
    const sessionToken = await token()
    if (!sessionToken) throw new ApiError(401, 'unauthorized', 'Sign in first.')
    return sessionToken
  }

  orca.commands.register('ai-token-ranking.refresh', async () => {
    await sync()
    return 'League of Tokens refreshed'
  })

  // The status bar item: show the panel, and refresh behind it.
  orca.commands.register('ai-token-ranking.show', async () => {
    void sync()
    return (await showPanel()) ? 'League of Tokens' : 'Open League of Tokens from the right sidebar'
  })

  orca.panels.handle('overview.get', () => overview())

  orca.panels.handle('overview.refresh', () => sync())

  async function fetchBoard({ period, family, metric, date, country, league }: BoardQuery): Promise<Board> {
    // Servers from before every maker had a board call GPT "codex"; newer ones accept that name too.
    const query = new URLSearchParams({ period, family: family === 'gpt' ? 'codex' : family, metric })
    if (date) query.set('date', date)
    if (league !== undefined) {
      const reply = await request<{ period: { from: string; to: string }; participants: number; entries: ServerEntry[]; mine: Standing }>(
        'GET', '/v1/leagues/' + league + '/board?' + query, { token: await signedIn() }
      )
      const result: Board = {
        periodFrom: reply.period.from,
        periodTo: reply.period.to,
        participants: reply.participants,
        entries: reply.entries.map(boardEntry),
        countries: [],
        mine: standingOf(reply.mine),
        thresholds: null
      }
      return result
    }
    if (country) query.set('country', country)
    const sessionToken = await token()
    const [board, mine] = await Promise.all([
      request<{
        period: { from: string; to: string }; participants: number; entries: ServerEntry[]
        // Absent on servers from before country boards.
        countries?: { country: string; participants: number }[]
        // Absent on servers from before token thresholds.
        thresholds?: number[] | null
      }>('GET', '/v1/leaderboard?' + query),
      sessionToken
        ? request<Standing>('GET', '/v1/me?' + query, { token: sessionToken }).catch(() => null)
        : Promise.resolve(null)
    ])
    const result: Board = {
      periodFrom: board.period.from,
      periodTo: board.period.to,
      participants: board.participants,
      entries: board.entries.map(boardEntry),
      countries: board.countries ?? [],
      mine: mine && standingOf(mine),
      thresholds: board.thresholds ?? null
    }
    return result
  }

  orca.panels.handle('board.get', (query: BoardQuery) => fetchBoard(query))

  orca.panels.handle('leagues.get', async () => {
    const reply = await request<{ leagues: ServerLeague[] }>('GET', '/v1/leagues', { token: await signedIn() })
    return reply.leagues.map(leagueOf)
  })

  orca.panels.handle('seasons.get', async () => {
    const reply = await request<{ seasons: { season: string; rank: number; participants: number; tier?: number | null }[] }>(
      'GET', '/v1/me/seasons', { token: await signedIn() }
    ).catch((failure) => {
      if (failure instanceof ApiError && failure.status === 404) return { seasons: [] }
      throw failure
    })
    return reply.seasons.map(({ season, rank, participants, tier }) => ({ season, rank, participants, tier: tier ?? null }))
  })

  orca.panels.handle('league.create', async ({ name }: { name: string }) => {
    return leagueRequest('POST', '/v1/leagues', { name })
  })

  orca.panels.handle('league.join', async ({ code }: { code: string }) => {
    return leagueRequest('POST', '/v1/leagues/join', { code })
  })

  orca.panels.handle('league.rename', async ({ id, name }: { id: number; name: string }) => {
    return leagueRequest('PATCH', '/v1/leagues/' + id, { name })
  })

  /** Makes, joins or renames a league; refusals the panel words itself come back as their code. */
  async function leagueRequest(method: string, path: string, body: { name: string } | { code: string }): Promise<League> {
    try {
      const reply = await request<{ league: ServerLeague }>(method, path, { token: await signedIn(), body })
      return leagueOf(reply.league)
    } catch (failure) {
      if (failure instanceof ApiError && LEAGUE_REFUSALS.includes(failure.code)) throw new Error(failure.code)
      throw failure
    }
  }

  orca.panels.handle('league.leave', async ({ id }: { id: number }) => {
    await request('DELETE', '/v1/leagues/' + id, { token: await signedIn() })
    return null
  })

  orca.panels.handle('countries.get', async ({ period, date }: { period: Period; date?: string }) => {
    const query = new URLSearchParams({ period })
    if (date) query.set('date', date)
    type Side = { tokens: number; cost_usd: number }
    const reply = await request<{
      period: { from: string; to: string }
      min_members: number
      countries: { rank: number; country: string; members: number; tokens: number; cost_usd: number; families: Record<string, Side> }[]
    }>('GET', '/v1/countries?' + query)
    const result: CountryBoard = {
      periodFrom: reply.period.from,
      periodTo: reply.period.to,
      minMembers: reply.min_members,
      countries: reply.countries.map((entry) => ({
        rank: entry.rank,
        country: entry.country,
        members: entry.members,
        tokens: entry.tokens,
        cost: entry.cost_usd,
        families: Object.fromEntries(
          Object.entries(entry.families).map(([family, side]) => [family, { tokens: side.tokens, cost: side.cost_usd }])
        ) as FamilySplit
      }))
    }
    return result
  })

  orca.panels.handle('auth.start', async ({ provider, link = false }: { provider: SignInProvider; link?: boolean }) => {
    const reply = await request<{
      device_code: string
      user_code: string
      verification_uri: string
      expires_in: number
      interval: number
    }>('POST', '/v1/auth/device', { body: { provider } })
    const flow: DeviceFlow = {
      provider,
      link,
      deviceCode: reply.device_code,
      userCode: reply.user_code,
      url: reply.verification_uri,
      expiresAt: Date.now() + reply.expires_in * 1000,
      intervalMs: Math.max(reply.interval, 5) * 1000
    }
    deviceFlow = flow
    void pollSignIn(flow)
    return publish()
  })

  orca.panels.handle('auth.cancel', () => {
    deviceFlow = null
    return publish()
  })

  orca.panels.handle('merge.confirm', async () => {
    const merge = pendingMerge
    if (!merge) return publish()
    await request('POST', '/v1/me/merge', { token: await signedIn(), body: { merge_token: merge.token } })
    pendingMerge = null
    // The merged account's totals changed; sync reloads them and the rank.
    return sync()
  })

  orca.panels.handle('merge.cancel', () => {
    pendingMerge = null
    return publish()
  })

  orca.panels.handle('login.set', async ({ login }: { login: string }) => {
    const sessionToken = await signedIn()
    try {
      await request('PATCH', '/v1/me', { token: sessionToken, body: { login } })
    } catch (failure) {
      // The panel words these two itself.
      if (failure instanceof ApiError && (failure.code === 'login_taken' || failure.code === 'bad_login')) throw new Error(failure.code)
      throw failure
    }
    await loadAccount(sessionToken)
    return publish()
  })

  orca.panels.handle('identity.remove', async ({ provider, subject }: { provider: SignInProvider; subject: string }) => {
    const sessionToken = await signedIn()
    await request('DELETE', '/v1/me/identities/' + provider + '/' + encodeURIComponent(subject), { token: sessionToken })
    await loadAccount(sessionToken)
    return publish()
  })

  orca.panels.handle('auth.signOut', async () => {
    // Only this plugin's own session is ended on the server; a borrowed Herdr session keeps working in Herdr.
    const ownToken = await orca.secrets.get(TOKEN_KEY)
    if (ownToken) await request('POST', '/v1/auth/logout', { token: ownToken }).catch(() => undefined)
    await orca.storage.set(HERDR_SESSION_OFF_KEY, true)
    await forgetAccount()
    deviceFlow = null
    return publish()
  })

  orca.panels.handle('account.set', async ({ listed, shareCommits, shareCountry, showFlag }: { listed?: boolean; shareCommits?: boolean; shareCountry?: boolean; showFlag?: boolean }) => {
    const body: Record<string, boolean> = {}
    if (listed !== undefined) body.listed = listed
    if (shareCommits !== undefined) body.share_commits = shareCommits
    if (shareCountry !== undefined) body.share_country = shareCountry
    if (showFlag !== undefined) body.show_flag = showFlag
    await request('PATCH', '/v1/me', { token: await signedIn(), body })
    // The server forgets the country when sharing is turned off and records it again on the next upload.
    if (account) {
      account = {
        ...account,
        listed: listed ?? account.listed,
        shareCommits: shareCommits ?? account.shareCommits,
        shareCountry: shareCountry ?? account.shareCountry,
        showFlag: showFlag ?? account.showFlag,
        country: shareCountry === false ? null : account.country
      }
    }
    // Turning commit sharing back on has to send the commits again.
    if (shareCommits) await orca.storage.delete(UPLOADED_KEY)
    return publish()
  })

  orca.panels.handle('language.set', async ({ language }: { language: string }) => {
    text = WORKER_TEXT[matchLanguage(language)]!
    await orca.storage.set(LANGUAGE_KEY, language)
    publish()
    return null
  })

  orca.panels.handle('avatar.set', async ({ choice }: { choice: 'github' | 'custom' | 'initials' }) => {
    const sessionToken = await signedIn()
    await request('PATCH', '/v1/me', { token: sessionToken, body: { avatar: choice } })
    await loadAccount(sessionToken)
    return publish()
  })

  orca.panels.handle('avatar.upload', async ({ image }: { image: string }) => {
    const sessionToken = await signedIn()
    await request('PUT', '/v1/me/avatar', { token: sessionToken, body: { image } })
    await loadAccount(sessionToken)
    return publish()
  })

  /** Fetches each picture once; GitHub avatars are asked for at 96 px, which is plenty for the panel. */
  orca.panels.handle('avatars.get', async ({ urls }: { urls: string[] }) => {
    const answer: Record<string, string> = {}
    await Promise.all(urls.slice(0, 120).map(async (url) => {
      if (!/^https:\/\//.test(url)) return
      let dataUrl = avatarCache.get(url)
      if (!dataUrl) {
        const sized = url.startsWith('https://avatars.githubusercontent.com/') ? url + (url.includes('?') ? '&' : '?') + 's=96' : url
        const response = await fetch(sized).catch(() => null)
        const type = response?.headers.get('content-type') ?? ''
        if (!response?.ok || !type.startsWith('image/')) return
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.byteLength > 256 * 1024) return
        dataUrl = 'data:' + type.split(';')[0] + ';base64,' + bytes.toString('base64')
        if (avatarCache.size >= MAX_CACHED_AVATARS) avatarCache.delete(avatarCache.keys().next().value!)
        avatarCache.set(url, dataUrl)
      }
      answer[url] = dataUrl
    }))
    return answer
  })

  orca.panels.handle('alerts.set', async ({ on }: { on: boolean }) => {
    alerts = on
    await orca.storage.set(ALERTS_KEY, on)
    return publish()
  })

  orca.panels.handle('account.delete', async () => {
    await request('DELETE', '/v1/me', { token: await signedIn() })
    await forgetAccount()
    return publish()
  })

  void (async () => {
    alerts = (await orca.storage.get(ALERTS_KEY)) !== false
    const language = await orca.storage.get(LANGUAGE_KEY)
    if (typeof language === 'string') text = WORKER_TEXT[matchLanguage(language)]!
    const last = (await orca.storage.get(LAST_SCAN_KEY)) as { scannedAt: number; result: ScanResult } | null
    if (last) {
      scanResult = last.result
      scannedAt = last.scannedAt
    }
    // Pricing, and the sign-ins the server offers, before the first overview the panel draws.
    ;[pricing] = await Promise.all([loadPricing(), loadHealth()])
    publish()
    const sessionToken = await token()
    if (sessionToken) await loadAccount(sessionToken).catch(() => undefined)
    await sync()
  })()
  setInterval(() => void sync(), AUTO_SYNC_MS)
}















