// Cost of AI usage from the server's price table (same math as the herdr mod and the server, which
// share mods/bellwether/lib/pricing.js). Rates are USD per million tokens, so tokens x rate is micro-dollars.

/** The tool whose log a row came from. */
export type Provider = 'claude' | 'codex' | 'opencode' | 'gemini' | 'qwen'

/** Model families by maker, in display order. */
export const MAKERS = ['claude', 'gpt', 'gemini', 'grok', 'deepseek', 'qwen', 'kimi', 'glm', 'mistral', 'llama', 'other'] as const
export type Maker = (typeof MAKERS)[number]

export type UsageRow = {
  provider: Provider
  model: string
  bucket: 0 | 1 | 2 | 3
  input: number
  cache_read: number
  cache_write_5m: number
  cache_write_1h: number
  output: number
}

type Rates = {
  input: number
  output: number
  cache_read?: number
  cache_write?: number
  cache_write_1h?: number
  cached_input?: number
}
type Entry = Rates & {
  match: string
  scheduled?: (Partial<Rates> & { from: string; high_context?: HighContext })[]
  high_context?: HighContext
}
type HighContext = Partial<Rates> & { threshold_tokens: number }
type Table = { default: string; models: Entry[] }
/** The server's tables: `claude` and `codex` (GPT), and one per other maker that has prices. */
export type PricingTable = { claude: Table; codex: Table } & Partial<Record<'gemini' | 'grok' | 'kimi' | 'glm' | 'deepseek', Table>>

const BUCKET_FLOORS = [0, 100_000, 200_000, 272_000]
const ANTHROPIC_FAMILIES = ['claude', 'opus', 'sonnet', 'haiku', 'fable', 'mythos']
const VENDOR_PREFIXES = ['anthropic', 'openai', 'azure', 'bedrock', 'vertex', 'google', 'litellm', 'omniroute', 'openrouter', 'kiro']
const RATE_FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h', 'cached_input'] as const

const canonical = (model: string) => model.toLowerCase().replace(/[._]/g, '-')
const isAnthropic = (id: string) => ANTHROPIC_FAMILIES.some((family) => id.includes(family))
const isOpenAI = (id: string) => id.includes('gpt') || id.includes('codex') || /(^|-)o[34](-|$)/.test(id)

/** One spelling per model: lowercase, hyphenated, without a gateway's vendor prefix. */
export function normalizeModel(model: string): string {
  const id = canonical(model).split('/').pop() ?? ''
  for (const vendor of VENDOR_PREFIXES) {
    const rest = id.startsWith(vendor + '-') ? id.slice(vendor.length + 1) : null
    if (rest && (isAnthropic(rest) || isOpenAI(rest))) return rest
  }
  return id
}

const OTHER_MAKERS: [Maker, RegExp][] = [
  ['gemini', /gemini|gemma/],
  ['grok', /grok/],
  ['deepseek', /deepseek/],
  ['qwen', /qwen|qwq/],
  ['kimi', /kimi|moonshot/],
  ['glm', /glm|zhipu/],
  ['mistral', /mistral|mixtral|codestral|devstral|magistral|ministral/],
  ['llama', /llama/]
]

/** The maker family of a model id, whichever tool ran it: a Claude model run through Codex is Claude. */
export function modelMaker(model: string): Maker {
  const id = normalizeModel(model)
  if (isAnthropic(id)) return 'claude'
  if (isOpenAI(id)) return 'gpt'
  return OTHER_MAKERS.find(([, pattern]) => pattern.test(id))?.[0] ?? 'other'
}

function findEntry(table: Table, model: string): Entry {
  const entry =
    table.models.find((candidate) => model.includes(canonical(candidate.match))) ??
    table.models.find((candidate) => candidate.match === table.default) ??
    table.models[0]
  if (!entry) throw new Error('pricing table is empty')
  return entry
}

/** The entry's rates on `day`: the latest schedule that started on or before it wins, field by field. */
function ratesOn(entry: Entry, day: string): Entry {
  const schedule = (entry.scheduled ?? [])
    .filter((candidate) => candidate.from <= day)
    .sort((a, b) => a.from.localeCompare(b.from))
    .pop()
  if (!schedule) return entry
  const resolved = { ...entry }
  for (const field of RATE_FIELDS) {
    const rate = schedule[field]
    if (rate) resolved[field] = rate
  }
  if (schedule.high_context) resolved.high_context = schedule.high_context
  return resolved
}

/**
 * Cost of one aggregated usage row in micro-dollars (not rounded). Claude and GPT use the shared
 * calculation; other makers use their own table, and makers without one cost nothing.
 */
export function costMicros(pricing: PricingTable, row: UsageRow, day: string): number {
  const maker = modelMaker(row.model)
  if (maker === 'claude' || maker === 'gpt') return claudeOrGptCost(pricing, maker, row, day)
  const table = maker === 'gemini' || maker === 'grok' || maker === 'kimi' || maker === 'glm' || maker === 'deepseek' ? pricing[maker] : undefined
  return table ? costFromTable(table, row, day) : 0
}

/** Cost from a maker's own table: cache writes at its cache-write rate when it has one, else as input. */
function costFromTable(table: Table, row: UsageRow, day: string): number {
  const rates = ratesOn(findEntry(table, normalizeModel(row.model)), day)
  const tier = rates.high_context
  const high = tier && BUCKET_FLOORS[row.bucket]! >= tier.threshold_tokens ? tier : undefined
  const input = high?.input || rates.input
  const output = high?.output || rates.output
  const cacheRead = high?.cached_input || high?.cache_read || rates.cache_read || rates.cached_input || 0
  const cacheWrite = high?.cache_write ?? rates.cache_write ?? input
  const cacheWrite1h = high?.cache_write_1h || rates.cache_write_1h || cacheWrite
  return (
    row.input * input + row.output * output + row.cache_read * cacheRead +
    row.cache_write_5m * cacheWrite + row.cache_write_1h * cacheWrite1h
  )
}

function claudeOrGptCost(pricing: PricingTable, maker: 'claude' | 'gpt', row: UsageRow, day: string): number {
  const model = normalizeModel(row.model)
  const family = maker === 'claude' ? 'claude' : 'codex'
  const rates = ratesOn(findEntry(pricing[family], model), day)
  const tier = rates.high_context
  const high = tier && BUCKET_FLOORS[row.bucket]! >= tier.threshold_tokens ? tier : undefined
  const input = high?.input || rates.input
  const output = high?.output || rates.output

  if (family === 'claude') {
    const cacheRead = high?.cached_input || rates.cache_read || 0
    const cacheWrite = high?.cache_write || rates.cache_write || 0
    const cacheWrite1h = high?.cache_write_1h || rates.cache_write_1h || cacheWrite
    return (
      row.input * input + row.output * output + row.cache_read * cacheRead +
      row.cache_write_5m * cacheWrite + row.cache_write_1h * cacheWrite1h
    )
  }
  // OpenAI tables have no cache-write rate: writes bill as ordinary input.
  const cachedInput = high?.cached_input || rates.cached_input || 0
  return (
    (row.input + row.cache_write_5m + row.cache_write_1h) * input +
    row.cache_read * cachedInput + row.output * output
  )
}

export function totalTokens(row: UsageRow): number {
  return row.input + row.cache_read + row.cache_write_5m + row.cache_write_1h + row.output
}


