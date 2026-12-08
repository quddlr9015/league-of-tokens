// Reads the usage logs AI coding tools keep on this machine (Claude Code, Codex, OpenCode, Gemini CLI,
// Qwen Code and Aside) and git history, and totals them per UTC day. Claude Code and Codex follow the herdr
// mod's counting rules, so both report one set of numbers for them.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import * as zlib from 'node:zlib'
import { modelMaker, type Provider, type UsageRow } from './pricing'

const WINDOW_DAYS = 40
const KEEP_DAYS = 60
const DAY_MS = 24 * 60 * 60 * 1000
const STATE_DIR = join(homedir(), '.local', 'state', 'ai-token-ranking')
// The herdr mod keeps its machine id here. Sharing it makes the server treat both as one machine.
const HERDR_STATE_DIR = join(homedir(), '.local', 'state', 'herdr-token-rank')
const HERDR_DEVICE_FILE = join(HERDR_STATE_DIR, 'device_id')
// A first scan of a large history takes several runs; each run stops reading logs after this long.
const SCAN_BUDGET_MS = 6 * 60 * 1000
const PARALLEL_FILES = 6
const SAVE_EVERY_FILES = 2000
/**
 * Codex compresses rollouts it has not touched for a while into .jsonl.zst next to where they were, and reads both.
 * Node has a zstd decoder from 22.15 on; on an older runtime those files are left out.
 */
const createZstdDecompress = (zlib as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress

/** day, provider, model, bucket, input, cache_read, cache_write_5m, cache_write_1h, output, total */
type LedgerRow = [string, Provider, string, 0 | 1 | 2 | 3, number, number, number, number, number, number]

type Ledger = {
  rows: Record<string, LedgerRow>
  /** How far each log has been read, in bytes; logs only grow, so the next read starts there. */
  files: Record<string, number>
  /** Where each Codex log was when last read: its session, model and last usage line, for picking up after it. */
  codexStates?: Record<string, [string, string, string]>
  /** Left empty: ledgers from before kept every working folder seen, which grew to tens of megabytes. */
  cwds: string[]
  /** Shared git directories of those repositories. */
  repos: string[]
  /** Size and modification time of each database last read whole (OpenCode), to skip unchanged ones. */
  sources: Record<string, string>
}

export type DayTotals = { usage: UsageRow[]; commits: string[] }
export type ScanResult = { days: Record<string, DayTotals>; deviceId: string; pendingFiles: number }

const todayMs = () => Date.now()
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)

function bucketOf(prompt: number): 0 | 1 | 2 | 3 {
  if (prompt > 272_000) return 3
  if (prompt > 200_000) return 2
  if (prompt > 100_000) return 1
  return 0
}

type Json = Record<string, any>

function addRow(
  ledger: Ledger,
  key: string,
  day: string,
  provider: Provider,
  model: string,
  prompt: number,
  parts: [number, number, number, number, number]
): void {
  const total = parts.reduce((sum, part) => sum + part, 0)
  const known = ledger.rows[key]
  // A streamed request is written more than once; the largest total is the finished one.
  if (total <= 0 || (known && known[9] >= total)) return
  ledger.rows[key] = [day, provider, model, bucketOf(prompt), ...parts, total]
}

function readClaudeLine(ledger: Ledger, line: string, cwds: Set<string>): void {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return
  let entry: Json
  try {
    entry = JSON.parse(line)
  } catch {
    return
  }
  const message = entry.message
  const usage = message?.usage
  if (entry.type !== 'assistant' || !usage || !message.id || !message.model || message.model === '<synthetic>') return
  const day = String(entry.timestamp ?? '').slice(0, 10)
  if (!isDay(day)) return
  if (typeof entry.cwd === 'string') cwds.add(entry.cwd)
  const input = usage.input_tokens ?? 0
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const created = usage.cache_creation_input_tokens ?? 0
  let write5m = usage.cache_creation?.ephemeral_5m_input_tokens ?? 0
  const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  if (write5m + write1h === 0) write5m = created
  addRow(ledger, 'c|' + message.id + '|' + (entry.requestId ?? ''), day, 'claude', message.model,
    input + cacheRead + write5m + write1h, [input, cacheRead, write5m, write1h, usage.output_tokens ?? 0])
}

type CodexFileState = { session: string; model: string; previous: string; pathDay: string }

function readCodexLine(ledger: Ledger, line: string, state: CodexFileState, cwds: Set<string>): void {
  const isMeta = line.includes('"session_meta"')
  const isContext = line.includes('"turn_context"')
  const isCount = line.includes('"token_count"')
  if (!isMeta && !isContext && !isCount) return
  let entry: Json
  try {
    entry = JSON.parse(line)
  } catch {
    return
  }
  const payload = entry.payload ?? {}
  if (entry.type === 'session_meta') {
    if (payload.id) state.session = String(payload.id)
    return
  }
  if (entry.type === 'turn_context') {
    if (payload.model) state.model = String(payload.model)
    if (typeof payload.cwd === 'string') cwds.add(payload.cwd)
    return
  }
  if (payload.type !== 'token_count' || !payload.info) return
  const running = payload.info.total_token_usage ?? {}
  const last = payload.info.last_token_usage ?? running
  const request = [last.input_tokens, last.cached_input_tokens, last.cache_write_input_tokens, last.output_tokens, last.total_tokens]
    .map((value) => value ?? 0)
    .join(',')
  if (request === state.previous) return
  state.previous = request
  let day = String(entry.timestamp ?? '').slice(0, 10)
  if (!isDay(day)) day = state.pathDay
  if (!isDay(day)) return
  const input = last.input_tokens ?? 0
  const cached = last.cached_input_tokens ?? 0
  const written = last.cache_write_input_tokens ?? 0
  const uncached = Math.max(0, input - cached - written)
  // A resumed session or a subagent replays its parent's events in a new file: the same session,
  // model, request and running total produce the same key, so a replay counts once.
  const runningKey = [running.input_tokens, running.cached_input_tokens, running.output_tokens, running.reasoning_output_tokens, running.total_tokens]
    .map((value) => value ?? 0)
    .join(',')
  const key = codexKey(['x', state.session, state.model, request, runningKey].join('|'))
  addRow(ledger, key, day, 'codex', state.model || 'codex', input, [uncached, cached, written, 0, last.output_tokens ?? 0])
}

/**
 * A Codex request's key, shortened: in full it runs past a hundred characters, and a ledger holds hundreds of
 * thousands. The full key (`x|session|model|request|running`) is hashed, so equal keys stay equal.
 */
const codexKey = (full: string) => 'x#' + createHash('sha256').update(full).digest('base64url').slice(0, 22)

/** ripgrep prints only the lines that can hold usage, which is far faster than reading every line in Node. */
function findRipgrep(): string | null {
  const name = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const candidates = [
    ...(process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name)),
    '/opt/homebrew/bin/rg',
    '/usr/local/bin/rg'
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function usageLines(provider: Provider, path: string, ripgrep: string | null): AsyncIterable<string> {
  if (path.endsWith('.zst') && createZstdDecompress) {
    return createInterface({ input: createReadStream(path).pipe(createZstdDecompress()), crlfDelay: Infinity })
  }
  if (!ripgrep) return createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  const patterns = provider === 'claude' ? ['"usage"'] : ['"token_count"', '"turn_context"', '"session_meta"']
  const args = ['--no-config', '--no-messages', '-a', '-F', '-I', '--no-heading', '-N', ...patterns.flatMap((pattern) => ['-e', pattern]), '--', path]
  const child = spawn(ripgrep, args, { stdio: ['ignore', 'pipe', 'ignore'] })
  return createInterface({ input: child.stdout, crlfDelay: Infinity })
}

/**
 * The lines of a log from byte `from` on. A whole log is searched with ripgrep for the lines that can hold usage,
 * which beats reading every line in Node; the end of a growing log is read directly, being small. A compressed log is
 * written once, so it is always read whole.
 */
async function usageLinesFrom(provider: Provider, path: string, ripgrep: string | null, from: number): Promise<AsyncIterable<string>> {
  if (from === 0 || path.endsWith('.zst')) return usageLines(provider, path, ripgrep)
  return createInterface({ input: createReadStream(path, { encoding: 'utf8', start: await lineStart(path, from) }), crlfDelay: Infinity })
}

/**
 * The start of the line holding byte `at`. The last read may have caught a line still being written; reading that
 * line again whole is harmless, since every usage is keyed and counted once.
 */
async function lineStart(path: string, at: number): Promise<number> {
  const file = await open(path, 'r')
  try {
    const chunk = Buffer.alloc(64 * 1024)
    for (let end = at; end > 0 && at - end < 4 * 1024 * 1024; end -= chunk.length) {
      const start = Math.max(0, end - chunk.length)
      const { bytesRead } = await file.read(chunk, 0, end - start, start)
      const newline = chunk.subarray(0, bytesRead).lastIndexOf(10)
      if (newline >= 0) return start + newline + 1
    }
    return at
  } finally {
    await file.close()
  }
}

async function readLog(ledger: Ledger, provider: Provider, path: string, cwds: Set<string>, ripgrep: string | null, readTo: number): Promise<void> {
  const pathDay = /\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(path)?.slice(1, 4).join('-') ?? ''
  // A Codex log names its session and model once, near the top, so picking up partway needs them from the last read;
  // a log last read by a version that did not keep them is read whole once more.
  const saved = ledger.codexStates?.[path]
  const from = provider === 'codex' && !saved ? 0 : readTo
  const [session, model, previous] = (from > 0 && saved) || ['', '', '']
  const state: CodexFileState = { session, model, previous, pathDay }
  for await (const line of await usageLinesFrom(provider, path, ripgrep, from)) {
    if (provider === 'claude') readClaudeLine(ledger, line, cwds)
    else readCodexLine(ledger, line, state, cwds)
  }
  if (provider === 'codex' && !path.endsWith('.zst')) (ledger.codexStates ??= {})[path] = [state.session, state.model, state.previous]
}

/**
 * Gemini CLI and Qwen Code (a fork of it) record each chat in <tmp>/<project>/chats/session-*.json or,
 * in newer versions, .jsonl: a header line, then messages and `{"$set": {"messages": [...]}}` updates.
 * Model replies carry `tokens: { input, output, cached, thoughts, tool, total }`, where `input`
 * includes the cached part.
 */
async function readGeminiSession(ledger: Ledger, provider: Provider, path: string): Promise<void> {
  const text = await readFile(path, 'utf8')
  const records: Json[] = []
  if (path.endsWith('.json')) {
    records.push(JSON.parse(text) as Json)
  } else {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line) as Json)
      } catch {
        // A line still being written.
      }
    }
  }
  let session = /session-(.+)\.jsonl?$/.exec(path)?.[1] ?? path
  const messages: Json[] = []
  for (const record of records) {
    if (typeof record.sessionId === 'string') session = record.sessionId
    if (Array.isArray(record.messages)) messages.push(...record.messages)
    if (Array.isArray(record.$set?.messages)) messages.push(...record.$set.messages)
    if (record.id && record.type) messages.push(record)
  }
  for (const message of messages) {
    const tokens = message?.tokens
    const day = String(message?.timestamp ?? '').slice(0, 10)
    if (!tokens || typeof tokens !== 'object' || !message.id || !isDay(day)) continue
    const cached = tokens.cached ?? 0
    const uncached = Math.max(0, (tokens.input ?? 0) - cached) + (tokens.tool ?? 0)
    addRow(ledger, 'g|' + session + '|' + message.id, day, provider, String(message.model || 'gemini'),
      uncached + cached, [uncached, cached, 0, 0, (tokens.output ?? 0) + (tokens.thoughts ?? 0)])
  }
}

async function sessionFiles(root: string, modifiedAfter: number): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = []
  const projects = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const chats = join(root, project.name, 'chats')
    for (const name of await readdir(chats).catch(() => [] as string[])) {
      if (!/^session-.*\.jsonl?$/.test(name)) continue
      const info = await stat(join(chats, name)).catch(() => null)
      if (info && info.mtimeMs >= modifiedAfter) found.push({ path: join(chats, name), size: info.size })
    }
  }
  return found
}

/**
 * Aside keeps each chat in ~/.aside/u/<account>/sessions/<session>/messages.jsonl. It calls the AI itself with the
 * user's Claude or ChatGPT subscription or its own credit, so none of it is in Claude Code's or Codex's logs.
 */
async function asideFiles(modifiedAfter: number): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = []
  const accounts = join(homedir(), '.aside', 'u')
  for (const account of await readdir(accounts).catch(() => [] as string[])) {
    const sessions = join(accounts, account, 'sessions')
    for (const session of await readdir(sessions).catch(() => [] as string[])) {
      const path = join(sessions, session, 'messages.jsonl')
      const info = await stat(path).catch(() => null)
      if (info && info.mtimeMs >= modifiedAfter) found.push({ path, size: info.size })
    }
  }
  return found
}

/**
 * One Aside reply per line, with `usage: { input, output, cacheRead, cacheWrite, totalTokens }` where `input` leaves out
 * the cached part and `output` takes in reasoning. Its maker's provider carries it: Claude models under Claude, Gemini
 * under Gemini, the rest under Codex, which is what most Aside replies are.
 */
async function readAsideSession(ledger: Ledger, path: string, ripgrep: string | null, from: number): Promise<void> {
  const lines = from > 0
    ? createInterface({ input: createReadStream(path, { encoding: 'utf8', start: await lineStart(path, from) }), crlfDelay: Infinity })
    : ripgrep
    ? createInterface({ input: spawn(ripgrep, ['--no-config', '--no-messages', '-a', '-F', '-I', '--no-heading', '-N', '-e', '"totalTokens"', '--', path], { stdio: ['ignore', 'pipe', 'ignore'] }).stdout, crlfDelay: Infinity })
    : createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.includes('"totalTokens"')) continue
    let message: Json
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    const usage = message.usage
    if (message.role !== 'assistant' || !usage || typeof message.model !== 'string' || typeof message.timestamp !== 'number') continue
    const day = utcDay(message.timestamp)
    const input = usage.input ?? 0
    const cacheRead = usage.cacheRead ?? 0
    const cacheWrite = usage.cacheWrite ?? 0
    const maker = modelMaker(message.model)
    const provider: Provider = maker === 'claude' ? 'claude' : maker === 'gemini' ? 'gemini' : 'codex'
    const id = message.responseId ?? path + ':' + message.timestamp
    addRow(ledger, 'a|' + id, day, provider, message.model, input + cacheRead + cacheWrite, [input, cacheRead, cacheWrite, 0, usage.output ?? 0])
  }
}

/**
 * OpenCode keeps every message in a SQLite database; assistant messages carry `modelID` and
 * `tokens: { input, output, reasoning, cache: { read, write } }`, with `input` excluding the cache.
 * It is read only when the database (or its write-ahead log) changed since the last scan.
 */
async function readOpenCode(ledger: Ledger, modifiedAfter: number, cwds: Set<string>): Promise<void> {
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share')
  const database = join(dataHome, 'opencode', 'opencode.db')
  const sizes = await Promise.all([database, database + '-wal'].map((file) => stat(file).then((info) => info.size + ':' + info.mtimeMs, () => '')))
  if (!sizes[0]) return
  const signature = sizes.join('|')
  const key = 'opencode:' + database
  if (ledger.sources[key] === signature) return
  const query =
    "SELECT id, json_extract(data, '$.modelID') AS model, json_extract(data, '$.time.created') AS created, " +
    "json_extract(data, '$.path.cwd') AS cwd, json_extract(data, '$.tokens') AS tokens FROM message " +
    "WHERE json_extract(data, '$.role') = 'assistant' AND time_created >= " + Math.floor(modifiedAfter)
  const output = await run('sqlite3', ['-readonly', '-json', '-cmd', '.timeout 2000', database, query])
  let rows: Json[] = []
  try {
    rows = output.trim() ? (JSON.parse(output) as Json[]) : []
  } catch {
    return
  }
  for (const row of rows) {
    let tokens: Json
    try {
      tokens = JSON.parse(row.tokens ?? 'null') as Json
    } catch {
      continue
    }
    if (!tokens || typeof row.created !== 'number') continue
    if (typeof row.cwd === 'string') cwds.add(row.cwd)
    const input = tokens.input ?? 0
    const cacheRead = tokens.cache?.read ?? 0
    const cacheWrite = tokens.cache?.write ?? 0
    addRow(ledger, 'o|' + row.id, utcDay(row.created), 'opencode', String(row.model || 'opencode'),
      input + cacheRead + cacheWrite, [input, cacheRead, cacheWrite, 0, (tokens.output ?? 0) + (tokens.reasoning ?? 0)])
  }
  ledger.sources[key] = signature
}

async function jsonlFiles(root: string, modifiedAfter: number): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name.endsWith('.jsonl') || (createZstdDecompress && entry.name.endsWith('.jsonl.zst'))) {
        const info = await stat(path).catch(() => null)
        if (info && info.mtimeMs >= modifiedAfter) found.push({ path, size: info.size })
      }
    }
  }
  await walk(root)
  return found
}

/**
 * Claude's Cowork runs Claude Code inside a virtual machine and keeps each session's logs, in Claude Code's
 * format, under <Claude app data>/local-agent-mode-sessions/<account>/<organization>/<session>/.claude/projects.
 * The session folder also holds audit.jsonl, a second copy of the same replies, so only the projects folder is read.
 */
async function coworkProjectDirs(): Promise<string[]> {
  const appData = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  const folders = async (dir: string) =>
    (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name))
  const found: string[] = []
  for (const account of await folders(join(appData, 'Claude', 'local-agent-mode-sessions'))) {
    for (const organization of await folders(account)) {
      for (const session of await folders(organization)) found.push(join(session, '.claude', 'projects'))
    }
  }
  return found
}

const run = (command: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (error, stdout) => resolve(error ? '' : stdout))
  })

/**
 * The shared git directory of each folder, so a repository's worktrees are read once. It is found on disk, from the
 * .git in the folder or a parent, rather than by asking git: a long history names tens of thousands of folders, and
 * starting git for each took many minutes.
 */
async function gitDirsOf(folders: string[]): Promise<string[]> {
  const known = new Map<string, string | null>()
  const found = new Set<string>()
  for (const folder of folders) {
    const gitDir = await commonGitDir(folder, known)
    if (gitDir) found.add(gitDir)
  }
  return [...found]
}

/** The shared git directory of the repository holding `folder`, or null; `known` remembers the folders already looked at. */
async function commonGitDir(folder: string, known: Map<string, string | null>): Promise<string | null> {
  const looked: string[] = []
  let gitDir: string | null = null
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    if (known.has(dir)) {
      gitDir = known.get(dir)!
      break
    }
    looked.push(dir)
    const dotGit = join(dir, '.git')
    const info = await stat(dotGit).catch(() => null)
    if (info?.isDirectory()) {
      gitDir = dotGit
      break
    }
    if (info?.isFile()) {
      gitDir = await linkedGitDir(dir, dotGit)
      break
    }
    if (dirname(dir) === dir) break
  }
  for (const dir of looked) known.set(dir, gitDir)
  return gitDir
}

/** A worktree's or submodule's .git file names its own git directory; a worktree's has a commondir file naming the shared one. */
async function linkedGitDir(dir: string, dotGit: string): Promise<string | null> {
  const pointer = /^gitdir: (.+)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''))?.[1]?.trim()
  if (!pointer) return null
  const own = resolve(dir, pointer)
  const common = (await readFile(join(own, 'commondir'), 'utf8').catch(() => '')).trim()
  return common ? resolve(own, common) : own
}

/** Commit ids authored by each repository's configured git email inside the window, as day -> 16-hex ids. */
async function readCommits(gitDirs: string[], sinceDay: string): Promise<Record<string, string[]>> {
  const seen = new Set<string>()
  const byDay: Record<string, string[]> = {}
  for (const gitDir of gitDirs) {
    const email = (await run('git', ['--git-dir=' + gitDir, 'config', 'user.email'])).trim()
    if (!email) continue
    const log = await run('git', [
      '--git-dir=' + gitDir, 'log', '--all', '--no-merges', '--since=' + sinceDay + ' 00:00:00 +0000',
      '--fixed-strings', '--author=<' + email + '>', '--date=format-local:%Y-%m-%d', '--format=%ad %H'
    ].filter(Boolean))
    for (const line of log.split('\n')) {
      const [day, sha] = line.split(' ')
      if (!day || !sha || seen.has(sha)) continue
      seen.add(sha)
      ;(byDay[day] ??= []).push(sha.slice(0, 16))
    }
  }
  return byDay
}

/** The herdr mod's ledger and file list use the same keys, so a first run can start from them instead of rereading every log. */
async function seedFromHerdr(): Promise<Ledger> {
  const ledger: Ledger = { rows: {}, files: {}, cwds: [], repos: [], sources: {} }
  const read = (name: string) => readFile(join(HERDR_STATE_DIR, name), 'utf8').catch(() => '')
  for (const line of (await read('ledger.tsv')).split('\n')) {
    const field = line.split('\t')
    if (field.length !== 11) continue
    const [key, day, provider, model, bucket, input, cacheRead, write5m, write1h, output, total] = field as [string, ...string[]]
    ledger.rows[key] = [day, provider as Provider, model, Number(bucket) as 0 | 1 | 2 | 3,
      Number(input), Number(cacheRead), Number(write5m), Number(write1h), Number(output), Number(total)]
  }
  for (const line of (await read('files.tsv')).split('\n')) {
    const [, size, path] = line.split('\t')
    if (path) ledger.files[path] = Number(size)
  }
  ledger.repos = (await read('repos.txt')).split('\n').filter(Boolean)
  return ledger
}

async function loadLedger(): Promise<Ledger> {
  try {
    const ledger = JSON.parse(await readFile(join(STATE_DIR, 'ledger.json'), 'utf8')) as Ledger
    // Ledgers written before databases were read have no `sources`.
    ledger.sources ??= {}
    shortenCodexKeys(ledger)
    return ledger
  } catch {
    const ledger = await seedFromHerdr()
    shortenCodexKeys(ledger)
    return ledger
  }
}

/** Older ledgers, and the herdr mod's, keep Codex keys in full; they become the short ones, so a request read again is still counted once. */
function shortenCodexKeys(ledger: Ledger): void {
  for (const [key, row] of Object.entries(ledger.rows)) {
    if (!key.startsWith('x|')) continue
    delete ledger.rows[key]
    const short = codexKey(key)
    const known = ledger.rows[short]
    if (!known || known[9] < row[9]) ledger.rows[short] = row
  }
}

/** Written to a temporary file and renamed over the old one, so an interrupted save leaves the last good ledger. */
async function saveLedger(ledger: Ledger): Promise<void> {
  const temporary = join(STATE_DIR, 'ledger.json.tmp')
  await writeFile(temporary, JSON.stringify(ledger), { mode: 0o600 })
  await rename(temporary, join(STATE_DIR, 'ledger.json'))
}

async function loadDeviceId(): Promise<string> {
  for (const file of [HERDR_DEVICE_FILE, join(STATE_DIR, 'device_id')]) {
    const id = (await readFile(file, 'utf8').catch(() => '')).trim()
    if (/^[0-9a-f]{32}$/.test(id)) return id
  }
  const id = randomBytes(16).toString('hex')
  await writeFile(join(STATE_DIR, 'device_id'), id, { mode: 0o600 })
  return id
}

function totalsPerDay(ledger: Ledger, sinceDay: string, commits: Record<string, string[]>): Record<string, DayTotals> {
  const days: Record<string, DayTotals> = {}
  const grouped = new Map<string, UsageRow>()
  for (const [day, provider, model, bucket, input, cacheRead, write5m, write1h, output] of Object.values(ledger.rows)) {
    if (day < sinceDay) continue
    const key = [day, provider, model, bucket].join('|')
    let row = grouped.get(key)
    if (!row) {
      row = { provider, model, bucket, input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0 }
      grouped.set(key, row)
      ;(days[day] ??= { usage: [], commits: [] }).usage.push(row)
    }
    row.input += input
    row.cache_read += cacheRead
    row.cache_write_5m += write5m
    row.cache_write_1h += write1h
    row.output += output
  }
  for (const [day, shas] of Object.entries(commits)) (days[day] ??= { usage: [], commits: [] }).commits = shas.sort()
  for (const data of Object.values(days)) {
    data.usage.sort((a, b) => (a.provider + a.model + a.bucket).localeCompare(b.provider + b.model + b.bucket))
  }
  return days
}

let running: Promise<ScanResult> | null = null

/** Reads logs that are new or grew since the last scan. Concurrent calls share one scan. */
export function scan(): Promise<ScanResult> {
  running ??= scanOnce().finally(() => { running = null })
  return running
}

async function scanOnce(): Promise<ScanResult> {
  await mkdir(STATE_DIR, { recursive: true, mode: 0o700 })
  const ledger = await loadLedger()
  const now = todayMs()
  const sinceDay = utcDay(now - WINDOW_DAYS * DAY_MS)
  const modifiedAfter = now - (WINDOW_DAYS + 1) * DAY_MS
  // Like ccusage, CLAUDE_CONFIG_DIR and CODEX_HOME may list several folders separated by commas, for several accounts.
  const folders = (value: string | undefined, fallback: string) => (value ? value.split(',').map((folder) => folder.trim()).filter(Boolean) : [fallback])
  const claudeHomes = folders(process.env.CLAUDE_CONFIG_DIR, join(homedir(), '.claude'))
  const codexHomes = folders(process.env.CODEX_HOME, join(homedir(), '.codex'))
  const roots: [Provider, string][] = [
    ...claudeHomes.map((home): [Provider, string] => ['claude', join(home, 'projects')]),
    ['claude', join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'claude', 'projects')],
    ...(await coworkProjectDirs()).map((dir): [Provider, string] => ['claude', dir]),
    ...codexHomes.flatMap((home): [Provider, string][] => [['codex', join(home, 'sessions')], ['codex', join(home, 'archived_sessions')]])
  ]

  const sessionRoots: [Provider, string][] = [
    ['gemini', join(process.env.GEMINI_CLI_HOME ?? homedir(), '.gemini', 'tmp')],
    ['qwen', join(homedir(), '.qwen', 'tmp')]
  ]

  const listed = new Map<string, { provider: Provider; size: number }>()
  for (const [provider, root] of roots) {
    for (const file of await jsonlFiles(root, modifiedAfter)) listed.set(file.path, { provider, size: file.size })
  }
  for (const [provider, root] of sessionRoots) {
    for (const file of await sessionFiles(root, modifiedAfter)) listed.set(file.path, { provider, size: file.size })
  }
  const aside = new Set<string>()
  for (const file of await asideFiles(modifiedAfter)) {
    aside.add(file.path)
    listed.set(file.path, { provider: 'codex', size: file.size })
  }

  // Oldest path first, so an original session is recorded before a later file that replays it.
  const changed = [...listed.entries()].filter(([path, file]) => ledger.files[path] !== file.size).sort(([a], [b]) => a.localeCompare(b))
  const cwds = new Set<string>()
  const ripgrep = findRipgrep()
  const deadline = Date.now() + SCAN_BUDGET_MS
  let next = 0
  let finished = 0
  const readNext = async (): Promise<void> => {
    while (next < changed.length && Date.now() < deadline) {
      const [path, file] = changed[next++]!
      // A log that grew is read from where the last read stopped; one that shrank was rewritten and is read whole.
      const read = ledger.files[path] ?? 0
      const from = read < file.size ? read : 0
      const reading = aside.has(path)
        ? readAsideSession(ledger, path, ripgrep, from)
        : file.provider === 'gemini' || file.provider === 'qwen'
          ? readGeminiSession(ledger, file.provider, path)
          : readLog(ledger, file.provider, path, cwds, ripgrep, from)
      await reading.catch(() => undefined)
      ledger.files[path] = file.size
      finished += 1
      if (finished % SAVE_EVERY_FILES === 0) await saveLedger(ledger)
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_FILES }, readNext))
  await readOpenCode(ledger, modifiedAfter, cwds).catch(() => undefined)
  // The folders worked in since the last scan, which now reads only new lines, are few, and finding their repositories is quick.
  ledger.repos = [...new Set([...ledger.repos, ...(await gitDirsOf([...cwds]))])].sort()
  ledger.cwds = []

  // Forget logs that left the window and rows older than the retention.
  // Only after a complete pass: an interrupted one still needs the unread files listed.
  const pendingFiles = changed.length - finished
  if (pendingFiles === 0) for (const path of Object.keys(ledger.files)) if (!listed.has(path)) delete ledger.files[path]
  if (pendingFiles === 0) for (const path of Object.keys(ledger.codexStates ?? {})) if (!listed.has(path)) delete ledger.codexStates![path]
  // Codex files sit in a folder for the day their session started; older sessions rarely grow, and one that does is
  // read whole again, so only the last week's are kept ready to pick up.
  const stateSince = utcDay(now - 7 * DAY_MS)
  for (const path of Object.keys(ledger.codexStates ?? {})) {
    const started = /\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(path)?.slice(1, 4).join('-')
    if (!started || started < stateSince) delete ledger.codexStates![path]
  }
  const keepDay = utcDay(now - KEEP_DAYS * DAY_MS)
  for (const [key, row] of Object.entries(ledger.rows)) if (row[0] < keepDay) delete ledger.rows[key]

  await saveLedger(ledger)

  const commits = await readCommits(ledger.repos, sinceDay)
  return { days: totalsPerDay(ledger, sinceDay, commits), deviceId: await loadDeviceId(), pendingFiles }
}







