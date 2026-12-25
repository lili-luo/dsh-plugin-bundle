import { family, validLabel } from './models.js'

// USD per million text tokens. Snapshot: models.dev and official vendor cards,
// 2026-12-25. DeepSeek's off-peak base and schedule are cross-checked against
// its USD pricing page.
export const snapshotDate = '2026-12-25'
const base = (input, output, read = null, write = null, peak = 1, tiers = []) =>
  ({ input, output, read, write, peak, tiers })
const tier = (min, input, output, read, write = null) => ({ min, input, output, read, write })
const astra = base(8, 40, .4, 10, 1, [tier(272001, 16, 60, .8, 20)])
const sol = base(2, 10, .1, 2.5, 1, [tier(272001, 4, 15, .2, 5)])
export const bundled = new Map(Object.entries({
  'deepseek-flash': base(.15, .6, .003, .15, 2),
  'deepseek-v4-pro': base(.66, 1.98, .022, .66, 2),
  'gpt-6.3-astra': astra, 'gpt-6.2-astra': astra, 'gpt-6.2-sol': sol, 'gpt-6.1-sol': sol,
  'gpt-6-astra': base(10, 50, 1, 12.5, 1, [tier(272001, 20, 75, 2, 25)]),
  'gpt-6.1-terra': base(1, 5, .05, 1.25, 1, [tier(272001, 2, 7.5, .1, 2.5)]),
  'grok-4.7': base(2, 6, .5, null, 1, [tier(200000, 4, 12, 1)]),
  'glm-5.3': base(1.4, 4.4, .26, 0), 'glm-5.4': base(1.4, 4.4, .26, 0),
  'glm-5.3-flash': base(.15, .5, .03, 0), 'glm-5.3-flashx': base(.37, 1.25, .075, 0),
  'minimax-m4': base(.8, 3.1, .05), 'minimax-m4-highspeed': base(1.6, 6.2, .1),
  'minimax-m3.1-flash': base(.15, .6, .015),
  'kimi-k3.2-flash': base(.3, 1.2, .006, .3), 'kimi-k3.1-pro': base(2, 10, .2, 2),
  'kimi-k3.1-pro-highspeed': base(4, 20, .2, 4), 'kimi-k3': base(3, 15, .3, 3),
  'hy4': base(.834, 2.501, .042), 'hy4-flash': base(.07, .281, .003), 'hy4.1-flash': base(.07, .281, .003),
  'muse-spark-1.3': base(1.25, 4.25, .15), 'muse-spark-1.3-contributor': base(.1, .2, .002),
  'qwen4-max': base(1.413, 4.24, .071), 'qwen4-35b-a3b': base(.06, .36, .003),
  'claude-opus-5-6': base(4, 20, .2, 5), 'claude-sonnet-5-6': base(2, 10, .1, 2.5),
  'claude-opus-5-5': base(4, 20, .2, 5), 'claude-fable-5-2': base(8, 40, .2, 10),
  'gemini-4-argon': base(4, 20, .2), 'gemini-4-neon': base(3, 15, .15),
  'gemini-4-hydrogen': base(1.5, 7.5, .075), 'gemini-helium': base(1.5, 7.5, .075),
  'gemini-4-carbon': base(4, 20, .2), 'gemini-3.8-flash': base(1.5, 7.5, .15),
  'composer-2.5': base(3, 15, .5), 'swe-2': base(0, 0, 0, 0), 'swe-2-1': base(0, 0, 0, 0),
  'glyph-cluster': base(0, 0, 0, 0),
}))

// Published holiday spans (Beijing calendar). A weekend remains off-peak
// even if it is designated a make-up working day.
const holidays = {
  2026: [[101,103], [215,223], [404,406], [501,505], [619,621], [925,927], [1001,1007]],
  2027: [[101,103], [205,213], [403,405], [501,505], [609,609], [915,915], [1001,1007]],
}

export function timeBand(time) {
  if (!Number.isSafeInteger(time) || time <= 0 || time > 8.64e15) return 'unknown'
  const date = new Date(time)
  const h = date.getUTCHours()
  if (date.getUTCDay() % 6 === 0 || !(h >= 1 && h < 4 || h >= 6 && h < 10)) return 'valley'
  // Both windows fall on the same UTC and Beijing date.
  const spans = holidays[date.getUTCFullYear()]
  if (!spans) return 'unknown'
  const md = (date.getUTCMonth() + 1) * 100 + date.getUTCDate()
  return spans.some(([first, last]) => first <= md && md <= last) ? 'valley' : 'peak'
}

export function priceKey(model, imported = false) {
  const name = family(model, imported).toLowerCase()
  if (name === 'deepseek v4.1 flash' || /^(?:deepseek\/)?deepseek-(?:flash|v4-flash(?:-vision-exp)?|v4\.1-flash(?:-1214)?)$/.test(name)) return 'deepseek-flash'
  if (/^(?:(?:deepseek\/|person-))?deepseek-v4-pro(?:-(?:ga-)?(?:26)?0813)?$/.test(name)) return 'deepseek-v4-pro'
  return name
}

export const validPrice = n => Number.isFinite(n) && n >= 0 && n <= 100000

// Six entries are the original model-wide rule. A seventh narrows it to one
// reported DSH provider. Placeholder buckets never identify a real route.
const providerKey = (id, provider) => `${id}\0${provider}`
const canScope = provider => validLabel(provider) && provider !== 'imported' && provider !== 'unknown'

export function parseRates(header) {
  if (typeof header !== 'string' || header.length > 4096) throw new RangeError('Invalid price header')
  const rows = JSON.parse(decodeURIComponent(header))
  if (!Array.isArray(rows)) throw new RangeError('Invalid price list')
  const seen = new Set()
  for (const row of rows) {
    if (!Array.isArray(row) || !(row.length === 6 || (row.length === 7 && canScope(row[6]))) || !validLabel(row[0]) ||
        !validPrice(row[1]) || !validPrice(row[2]) || !row.slice(3, 5).every(v => v === null || validPrice(v)) ||
        !Number.isFinite(row[5]) || row[5] < 1 || row[5] > 100) throw new RangeError('Invalid price')
    const key = providerKey(row[0], row[6] ?? '')
    if (seen.has(key)) throw new RangeError('Duplicate price')
    seen.add(key)
  }
  return rows
}

export function priceResolver(catalog = new Map(), custom = []) {
  const changes = new Map(), scoped = new Map()
  for (const [id, input, output, read, write, peak, provider] of custom) {
    const rate = base(input, output, read, write, peak)
    if (provider === undefined) changes.set(id, rate)
    else if (canScope(provider)) scoped.set(providerKey(id, provider), rate)
  }
  const seen = new Map()
  return row => {
    const imported = row.kind === 'imported'
    const key = imported ? `h:${row.model}` : `l:${providerKey(row.model, row.provider)}`
    if (!seen.has(key)) {
      const id = priceKey(row.model, imported)
      const source = changes.has(id) ? 'custom' : catalog.has(id) ? 'models.dev' : bundled.has(id) ? 'snapshot' : 'unpriced'
      const rate = changes.get(id) ?? catalog.get(id) ?? bundled.get(id) ?? null
      const fallback = { id, source, rate }
      const override = !imported && scoped.get(providerKey(id, row.provider))
      seen.set(key, override ? { id, source: 'provider', rate: override, fallback } : fallback)
    }
    return seen.get(key)
  }
}

function charge(row, rate) {
  const read = row.read ?? 0, write = row.write ?? 0
  const input = row.total - row.output - read - write
  const reasoning = row.reasoning ?? 0
  return (input * rate.input + read * (rate.read ?? rate.input) + write * (rate.write ?? rate.input)
    + (row.output - reasoning) * rate.output + reasoning * (rate.reasoning ?? rate.output)) / 1e6
}

// Price each original settlement *before* grouping. For a daily import the
// time and individual prompt sizes are unavailable: bound it, never invent them.
export function estimate(row, rate, usePeak = true) {
  if (row.missing || rate == null) return null
  const historical = row.kind === 'imported'
  const band = usePeak && rate.peak > 1 ? timeBand(historical ? undefined : row.time) : 'flat'
  const prompt = row.total - row.output
  let selected = rate, lower = charge(row, rate), upper = lower
  for (const step of rate.tiers) {
    if (prompt < step.min) break
    if (historical && row.calls > 1) {
      const amount = charge(row, step)
      lower = Math.min(lower, amount)
      upper = Math.max(upper, amount)
    } else {
      selected = step
      lower = upper = charge(row, step)
    }
  }
  if (band === 'peak') lower *= rate.peak
  if (band === 'peak' || band === 'unknown') upper *= rate.peak
  const fallback = (row.read > 0 && selected.read == null) || (row.write > 0 && selected.write == null)
    || prompt > row.uncached + (row.read ?? 0) + (row.write ?? 0)
    || (prompt > 0 && row.read == null && selected.read != null) || (selected.reasoning != null && row.reasoning == null)
  return { low: lower, high: upper, band, fallback }
}

export function costFields() {
  return { usd: 0, usdHigh: 0, peakUsd: 0, valleyUsd: 0, flatUsd: 0, unknownUsd: 0,
    pricedCalls: 0, pricedTokens: 0, unpricedCalls: 0, approximateCalls: 0, unknownBandCalls: 0 }
}

export function addCost(stats, quote, row) {
  const n = row.calls ?? 1
  if (!quote) { stats.unpricedCalls += n; return }
  stats.usd += quote.low
  stats.usdHigh += quote.high
  stats[`${quote.band}Usd`] += quote.low
  stats.pricedCalls += n
  stats.pricedTokens += row.total
  if (quote.fallback || quote.low !== quote.high) stats.approximateCalls += n
  if (quote.band === 'unknown') stats.unknownBandCalls += n
}

export function finishCost(stats) {
  for (const key of ['usd', 'usdHigh', 'peakUsd', 'valleyUsd', 'flatUsd', 'unknownUsd']) {
    stats[key] = stats.pricedCalls ? Number(stats[key].toFixed(12)) : null
  }
}
