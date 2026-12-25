import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { priceKey, validPrice } from './pricing.js'
import { validLabel } from './models.js'

export const catalogUrl = 'https://models.dev/experimental/v2.0/api.json'
export const refreshInterval = 6 * 60 * 60 * 1000
const vendors = ['deepseek', 'openai', 'anthropic', 'google', 'xai', 'zai', 'minimax', 'mistral',
  'moonshotai', 'alibaba', 'cohere', 'perplexity', 'stepfun', 'xiaomi', 'meta', 'tencent-tokenhub', 'nvidia']

// Accept only the schedule the local calendar knows how to evaluate. Reject
// changes in the conditions rather than silently using an outdated schedule.
function multiplier(cost) {
  const timed = cost.multipliers?.filter(m => JSON.stringify(m.when ?? {}).includes('utc_hours')) ?? []
  if (!timed.length) return 1
  const [{ when, factor }] = timed
  const windows = when.any?.map(rule => rule.all?.map(c => c.utc_hours))
  if (timed.length !== 1 || !Number.isFinite(factor) || factor < 1 || factor > 100 ||
      when.utc_days?.in?.join(',') !== 'mon,tue,wed,thu,fri' || when.not?.holiday?.equals !== 'CN' ||
      Object.keys(when).length !== 3 || JSON.stringify(windows) !==
      '[[{"gte":"01:00"},{"lt":"04:00"}],[{"gte":"06:00"},{"lt":"10:00"}]]') return null
  return factor
}

function rates(input, output) {
  const cache = input.cache
  let write = cache?.write
  if (write && typeof write === 'object') write = write['5m'] ?? write['30m'] ?? write['1h']
  return { input: input.price, output: output.price, read: cache?.read ?? null, write: write ?? null,
    reasoning: output.reasoning === output.price ? null : output.reasoning ?? null }
}

function validBase(r) {
  return validPrice(r.input) && validPrice(r.output) && [r.read, r.write, r.reasoning].every(n => n == null || validPrice(n))
}

function validCard(card) {
  return card && validBase(card) && Number.isFinite(card.peak) && card.peak >= 1 && card.peak <= 100 &&
    vendors.includes(card.vendor) && Array.isArray(card.tiers) && card.tiers.length <= 16 &&
    card.tiers.every(t => Number.isSafeInteger(t.min) && t.min > 0 && validBase(t))
}

function modelCard(vendor, cost) {
  const { input, output } = cost?.text ?? {}
  if (!input || !output || (input.unit && input.unit !== 'token') || (output.unit && output.unit !== 'token')) return null
  const card = { vendor, ...rates(input, output), peak: multiplier(cost), tiers: [] }
  const steps = new Map()
  for (const [side, values] of [['input', input], ['output', output]]) {
    for (const row of values.overrides ?? []) {
      const context = row.when?.context
      if (!context || Object.keys(row.when).length !== 1) continue
      const min = context.gte ?? (context.gt + 1)
      const step = steps.get(min) ?? {}
      step[side] = row
      steps.set(min, step)
    }
  }
  let prompt = input, completion = output
  for (const [min, step] of [...steps].sort(([a], [b]) => a - b)) {
    if (step.input) prompt = { ...prompt, ...step.input, cache: { ...prompt.cache, ...step.input.cache } }
    if (step.output) completion = { ...completion, ...step.output }
    card.tiers.push({ min, ...rates(prompt, completion) })
  }
  return validCard(card) ? card : null
}

export function normalizeCatalog(data) {
  const cards = new Map()
  for (const vendor of vendors) {
    for (const [name, model] of Object.entries(data?.[vendor]?.models ?? {})) {
      if (!validLabel(name) || !model?.cost || model.id !== name) continue
      const id = priceKey(name)
      if (vendor === 'deepseek' && id !== name) continue
      if (id.startsWith('deepseek-') && vendor !== 'deepseek') continue
      if (vendor === 'tencent-tokenhub' && !/^hy(?:\d|-)/.test(id)) continue
      if (cards.has(id)) continue
      const card = modelCard(vendor, model.cost)
      if (card) cards.set(id, card)
    }
  }
  return cards
}

function verifyCatalog(cards) {
  if (cards.size < 20 || ![...cards].every(([key, value]) => validLabel(key) && validCard(value))) throw new Error('Invalid catalog')
  for (const key of ['deepseek-flash', 'deepseek-v4-pro']) {
    const item = cards.get(key)
    if (item?.vendor !== 'deepseek' || item.peak !== 2 || !(item.read > 0 && item.read < item.input && item.output > 0)) {
      throw new Error('Unrecognized DeepSeek schedule')
    }
  }
}

async function readCatalog(response) {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel()
    throw new Error('Catalog unavailable')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > 32 * 1024 * 1024) throw new Error('Catalog too large')
    chunks.push(chunk)
  }
  const cards = normalizeCatalog(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  verifyCatalog(cards)
  return cards
}

// Only the normalized public text prices live in this cache. Keep it separate
// from the usage DB, and never build the upstream URL from a user's model ID.
export class Catalog {
  cards = new Map()
  checkedAt = 0
  failed = false
  #pending
  #attempt = 0
  #etag = ''

  constructor(file, request = fetch) {
    this.file = file
    this.request = request
    try {
      const snapshot = JSON.parse(readFileSync(file, 'utf8'))
      if (snapshot.schema !== 1 || !Number.isSafeInteger(snapshot.checkedAt) || snapshot.checkedAt > Date.now()) return
      const cards = new Map(snapshot.cards)
      verifyCatalog(cards)
      this.cards = cards
      this.checkedAt = snapshot.checkedAt
      this.#etag = snapshot.etag ?? ''
    } catch { /* First start or malformed cache: use the bundled rates. */ }
  }

  status() {
    return { checkedAt: this.checkedAt, count: this.cards.size, failed: this.failed }
  }

  sync(force = false) {
    if (this.#pending) return this.#pending
    const now = Date.now()
    if ((!force && now - this.checkedAt < refreshInterval) || now - this.#attempt < (force ? 5000 : 600000)) {
      return Promise.resolve(this.status())
    }
    this.#attempt = now
    this.#pending = this.#download().catch(() => {
      this.failed = true
      return this.status()
    }).finally(() => { this.#pending = undefined })
    return this.#pending
  }

  async #download() {
    const headers = { Accept: 'application/json' }
    if (this.#etag) headers['If-None-Match'] = this.#etag
    const response = await this.request(catalogUrl, { headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000) })
    const unchanged = response.status === 304 && !!this.#etag && this.cards.size > 0
    const cards = unchanged ? this.cards : await readCatalog(response)
    const etag = unchanged ? this.#etag : response.headers.get('etag') ?? ''
    const checkedAt = Date.now()
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ schema: 1, checkedAt, etag, cards: [...cards] }), { mode: 0o600 })
    renameSync(temp, this.file)
    this.cards = cards
    this.checkedAt = checkedAt
    this.#etag = etag
    this.failed = false
    return this.status()
  }
}
