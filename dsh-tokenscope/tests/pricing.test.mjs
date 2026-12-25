import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Catalog, catalogUrl, normalizeCatalog } from '../src/catalog.js'
import { bundled, estimate, parseRates, priceKey, priceResolver, timeBand } from '../src/pricing.js'
import { buildReport, createReader, parseRange } from '../src/report.js'
import { pricesRoute } from '../src/index.js'
import { Ledger } from '../src/ledger.js'

function temporaryFile(t) {
  const prefix = join(tmpdir(), 'tokenscope-pricing-')
  const dir = mkdtempSync(prefix)
  t.after(() => {
    assert.ok(dir.startsWith(prefix) && dir.length > prefix.length)
    rmSync(dir, { recursive: true, force: true })
  })
  return join(dir, 'index.sqlite')
}

const million = 1_000_000
const at = (clock, day = '2026-12-17') => Date.parse(`${day}T${clock}+08:00`)
const flash = bundled.get('deepseek-flash')
function row(seq, extra = {}) {
  return { seq, time: at('09:00'), model: 'deepseek-v4.1-flash', provider: 'test', kind: 'message',
    uncached: 0, read: million, write: 0, output: 0, reasoning: 0, total: million, missing: 0, ...extra }
}

test('peak uses Beijing half-open windows, not the server timezone or make-up workdays', () => {
  for (const clock of ['09:00', '11:59:59', '14:00', '17:59:59']) assert.equal(timeBand(at(clock)), 'peak')
  for (const clock of ['08:59:59', '12:00', '13:59:59', '18:00', '23:59']) assert.equal(timeBand(at(clock)), 'valley')
  for (const date of ['2026-01-04', '2026-02-20', '2026-10-06', '2026-12-19', '2027-06-09', '2027-10-01']) {
    assert.equal(timeBand(at('10:30', date)), 'valley')
  }
  assert.equal(timeBand(at('09:00', '2028-01-03')), 'unknown')
  assert.equal(timeBand(undefined), 'unknown')
})

test('USD per million, cache hits, writes and reasoning are charged once', () => {
  const sample = row(0, { uncached: million, write: million, output: million, reasoning: 700000, total: 4 * million })
  assert.equal(estimate(sample, flash).low, 1.806)
  assert.equal(estimate(sample, flash, false).low, .903)
  assert.equal(estimate(row(1, { time: at('13:00') }), flash).low, .003)
  assert.equal(estimate(row(2, { total: 1, read: 1 }), flash).low, 6e-9)
  assert.equal(estimate(row(3, { read: null, uncached: million }), flash).fallback, true)
  const distinct = { input: 2, read: 0, write: 0, output: 4, reasoning: 6, peak: 1, tiers: [] }
  assert.equal(estimate(sample, distinct).low, 7.4)
  assert.equal(estimate(row(4), distinct).low, 0)
  assert.equal(estimate(row(5), null), null)
  assert.equal(estimate(row(6, { missing: 1 }), flash), null)
})

test('context thresholds use individual prompt size; imported days are bounded rather than assigned a clock', () => {
  const astra = bundled.get('gpt-6.3-astra')
  const sample = row(0, { uncached: 272000, read: 0, output: million, total: 1272000 })
  assert.equal(estimate(sample, astra).low, 42.176)
  const larger = { ...sample, total: 1272001, read: 1 }
  assert.equal(estimate(larger, astra).low, 64.3520008)
  const mixed = estimate({ ...larger, kind: 'imported', calls: 7 }, astra)
  assert.equal(mixed.low, 42.1760004)
  assert.equal(mixed.high, 64.3520008)
  const historic = estimate(row(1, { kind: 'imported', calls: 100 }), flash)
  assert.deepEqual([historic.band, historic.low, historic.high], ['unknown', .003, .006])
})

test('aliases only affect display, while custom USD rates override individual price keys', () => {
  assert.equal(priceKey('person-deepseek-v4-1-flash-261017'), 'deepseek-flash')
  assert.equal(priceKey('person-deepseek-v4-pro-ga-260813'), 'deepseek-v4-pro')
  assert.equal(priceKey('deepseek-v4.1-flash-1214'), 'deepseek-flash')
  assert.equal(priceKey('deepseek-v4-flash-vision-exp'), 'deepseek-flash')
  assert.equal(priceKey('flash', true), 'deepseek-flash')
  assert.equal(priceKey('flash'), 'flash')
  assert.equal(priceKey('zai-glm-5-3-flashx'), 'glm-5.3-flashx')
  assert.equal(priceKey('person-kimi-k3-2-flash'), 'kimi-k3.2-flash')
  assert.equal(priceKey('tencent/hy4'), 'hy4')
  assert.equal(priceKey('hy4std'), 'hy4')
  assert.equal(bundled.get('kimi-k3.2-flash')?.input, .3)
  assert.equal(bundled.get('hy4')?.input, .834)
  assert.equal(bundled.get('hy4-flash')?.output, .281)
  assert.equal(bundled.get('muse-spark-1.3-contributor')?.output, .2)
  assert.equal(bundled.get('composer-2.5')?.output, 15)
  assert.equal(bundled.get('swe-2')?.output, 0)
  assert.equal(bundled.get('swe-2-1')?.output, 0)
  assert.equal(bundled.get('glyph-cluster')?.output, 0)
  const custom = [['local', 1, 2, 0, null, 3]]
  const query = parseRange(new URLSearchParams('tariff=peak'), undefined, encodeURIComponent(JSON.stringify(custom)))
  const resolved = priceResolver(new Map(), query.rates)(row(0, { model: 'local' }))
  assert.equal(resolved.source, 'custom')
  assert.equal(estimate(row(0), resolved.rate).low, 0)
  for (const bad of ['%', 'x'.repeat(4097), '[["a",-1,1,1,1,2]]', '[["a",null,1,1,1,1]]',
    '[["a",1,2,3,4,0]]', JSON.stringify([...custom, ...custom])]) assert.throws(() => parseRates(bad))
  assert.throws(() => parseRange(new URLSearchParams('tariff=bogus')))
})

test('a default rate and provider rates coexist, with strict scope validation', () => {
  const common = ['deepseek-flash', 1, 2, .2, null, 1]
  const scoped = ['deepseek-flash', 3, 4, 0, null, 2, 'route-A']
  const decode = rows => parseRates(encodeURIComponent(JSON.stringify(rows)))
  assert.deepEqual(decode([common, scoped]), [common, scoped])
  for (const provider of ['unknown', 'imported', null, '', 'bad\nname', 'https://example.com', 'x'.repeat(129)]) {
    assert.throws(() => decode([[...common, provider]]), RangeError)
  }
  assert.throws(() => decode([scoped, scoped]), /Duplicate/)
  assert.throws(() => decode([[...scoped, 'extra']]), RangeError)
  for (const sources of [['route-A', 'route-B'], ['route-B', 'route-A']]) {
    const resolve = priceResolver(new Map(), [common, scoped])
    for (const provider of sources) {
      const resolved = resolve(row(0, { provider }))
      assert.equal(resolved.rate.read, provider === 'route-A' ? 0 : .2)
    }
    assert.equal(resolve(row(1, { provider: 'route-A', kind: 'imported' })).rate.read, .2)
    assert.equal(resolve(row(2, { provider: 'unknown' })).rate.read, .2)
    assert.equal(resolve(row(3, { provider: 'route-a' })).rate.read, .2)
  }
  const onlyScoped = priceResolver(new Map(), [scoped])
  assert.equal(onlyScoped(row(4, { provider: 'route-A', model: 'person-deepseek-v4-1-flash-261017' })).rate.read, 0)
  assert.equal(onlyScoped(row(5, { provider: 'route-B' })).source, 'snapshot')
})

test('provider quotes reconcile with daily drilldown, prior period and manual grouping', () => {
  using db = new Ledger(':memory:')
  const day = '2026-12-17'
  const noon = Date.parse(`${day}T12:00:00`)
  const rows = ['A', 'B', 'A', 'B'].map((provider, seq) => row(seq, { provider, model: 'sample',
    time: seq === 3 ? Date.parse('2026-12-16T12:00:00') : noon }))
  db.commit({ id: 'fixture', agent: 'main', project: 'demo', next: 4, anchor: 'test', state: {}, rows })
  const revision = db.version()
  const settings = { grouping: 'manual', aliases: [['A', 'sample', 'Grouped'], ['B', 'sample', 'Grouped']],
    rates: [['sample', 1, 1, .5, null, 1], ['sample', 0, 0, 0, 0, 1, 'A']] }
  const report = buildReport(db, { ...settings, day, from: day, to: day })
  assert.equal(report.totals.usd, .5)
  assert.equal(report.hours[0].usd, .5)
  assert.equal(report.previous.totals.usd, .5)
  assert.equal(report.detail.models[0].key, 'Grouped')
  assert.deepEqual(report.detail.models[0].providers.map(p => [p.key, p.tokens, p.usd]),
    [['A', 2 * million, 0], ['B', million, .5]])
  const [card] = report.pricing.used
  assert.equal(card.rate.read, .5)
  assert.deepEqual(card.providers.map(p => [p.provider, p.calls, p.source]), [['A', 2, 'provider'], ['B', 1, 'custom']])
  assert.equal(card.providers[0].rate.read, 0)
  const full = buildReport(db, { ...settings, day })
  assert.equal(full.models[0].providers[1].calls, 2)
  assert.equal(full.detail.models[0].providers[1].calls, 1)
  const single = buildReport(db, { ...settings, provider: 'B', model: 'Grouped' })
  assert.equal(single.totals.usd, 1)
  assert.equal(single.models[0].providers.length, 1)
  assert.equal(db.version(), revision)
})

test('worker isolates per-provider zero, paid and unpriced usage with the same model id', async t => {
  const path = temporaryFile(t)
  using db = new Ledger(path)
  const rows = ['A', 'B', 'unknown'].map((provider, seq) => row(seq, { provider, model: 'private' }))
  db.commit({ id: 'fixture', agent: 'main', project: 'demo', next: 3, anchor: 'test', state: {}, rows })
  const reader = createReader(path)
  try {
    const queries = ['A', 'B'].map(provider => ({ rates: [['private', 1, 1, 0, null, 1, provider]] }))
    for (let i = 0; i < 2; i++) {
      const results = await Promise.all(queries.map(q => reader.query(q)))
      for (const [index, result] of results.entries()) {
        assert.equal(result.totals.unpricedCalls, 2)
        assert.equal(result.totals.pricedTokens, million)
        assert.equal(result.totals.usd, 0)
        assert.equal(result.pricing.used[0].rate, null)
        assert.equal(result.models[0].providers.find(p => p.usd === 0).key, ['A', 'B'][index])
        assert.equal(result.models[0].providers.find(p => p.key === 'unknown').usd, null)
      }
    }
  } finally { await reader.close() }
})

test('model sources distinguish unmetered, reported zero and missing price on a selected day', () => {
  using db = new Ledger(':memory:')
  const day = '2026-12-16'
  const make = (seq, provider, total, missing = 0) => row(seq, { model: 'demo', provider,
    time: Date.parse(`${day}T12:00:00`), total, read: total, missing })
  const rows = [make(0, 'absent', 0, 1), make(1, 'zero', 0), make(2, 'no-price', 15),
    make(3, 'mixed', 10), make(4, 'mixed', 0, 1)]
  db.commit({ id: 'coverage', project: 'demo', agent: 'main', next: rows.length, state: {}, anchor: 'test', rows })
  const report = buildReport(db, { day, rates: [['demo', 1, 1, 1, 1, 1, 'zero']] })
  for (const scope of [report, report.detail]) {
    const byProvider = Object.fromEntries(scope.models[0].providers.map(r => [r.key, [r.calls, r.missing, r.tokens, r.usd, r.unpricedCalls]]))
    assert.deepEqual(byProvider, { absent: [0, 1, 0, null, 0], zero: [1, 0, 0, 0, 0],
      'no-price': [1, 0, 15, null, 1], mixed: [1, 1, 10, null, 1] })
    assert.equal(scope.totals.missing, 2)
    assert.equal(scope.totals.unpricedCalls, 2)
  }
})

function seed(db) {
  const rows = [row(0), row(1, { time: at('13:00') }), row(2, { model: 'glm-5.3' }),
    row(3, { model: 'no-price' }), row(4, { model: 'no-usage', read: 0, total: 0, missing: 1 })]
  db.commit({ id: 'sample', project: 'workspace', agent: 'main', state: {}, anchor: 'seed', rows, next: rows.length })
  db.importHistory([{ id: 'archived', model: 'flash', day: '2026-12-17', calls: 5, uncached: 0,
    read: million, write: 0, output: 0, reasoning: 0, total: million }])
}

test('band subtotals, coverage, date detail and grouped prices reconcile without ledger changes', t => {
  const db = new Ledger(':memory:')
  t.after(() => db.close())
  seed(db)
  const version = db.version()
  const q = { day: '2026-12-17', grouping: 'manual', aliases: [['test', 'glm-5.3', 'DeepSeek V4.1 Flash']] }
  const report = buildReport(db, q)
  const { totals: a } = report
  assert.deepEqual([a.peakUsd, a.valleyUsd, a.flatUsd, a.unknownUsd], [.006, .003, .26, .003])
  assert.deepEqual([a.usd, a.usdHigh], [.272, .275])
  assert.deepEqual([a.pricedCalls, a.unpricedCalls, a.missing, a.unknownBandCalls], [8, 1, 1, 5])
  assert.equal(a.pricedTokens, 4 * million)
  assert.equal(report.models.find(item => item.key === 'no-price').usd, null)
  assert.equal(report.models.find(item => item.key === 'DeepSeek V4.1 Flash').usd, a.usd)
  assert.equal(report.detail.totals.usd, report.days.find(day => day.key === q.day).usd)
  for (const key of ['models','days','providers','projects','sessions','agents','kinds']) {
    for (const field of ['usd', 'usdHigh']) {
      const sum = report[key].reduce((n, r) => n + (r[field] ?? 0), 0)
      assert.ok(Math.abs(sum - a[field]) < 1e-10)
    }
  }
  assert.deepEqual(buildReport(db, { grouping: 'raw' }).totals, a)
  const unpriced = report.pricing.used.find(p => p.id === 'no-price')
  assert.deepEqual([unpriced.calls, unpriced.tokens, unpriced.rate], [1, million, null])
  assert.equal(report.pricing.used.find(p => p.id === 'deepseek-flash').calls, 7)
  assert.equal(report.pricing.used.find(p => p.id === 'glm-5.3').tokens, million)
  assert.deepEqual(buildReport(db, { ...q, model: 'DeepSeek V4.1 Flash' }).totals.usd, a.usd)
  assert.equal(db.version(), version)
})

test('report worker separates tariff and override cache entries; offline catalog needs no network', async t => {
  const path = temporaryFile(t)
  const db = new Ledger(path)
  seed(db)
  const reader = createReader(path)
  try {
    const queries = [{ tariff: 'peak' }, { tariff: 'base' }, { tariff: 'peak', rates: [['no-price', 1, 2, 1, 0, 1]] }]
    for (let i = 0; i < 2; i++) {
      const results = await Promise.all(queries.map(q => reader.query(q)))
      assert.deepEqual(results.map(r => r.totals.usd), [.272, .269, 1.272])
      assert.equal(results[1].totals.unknownBandCalls, 0)
      assert.equal(results[1].totals.usdHigh, .269)
    }
    const prices = await reader.prices()
    assert.equal(prices.checkedAt, 0)
    assert.equal(prices.rates.length, bundled.size)
  } finally { await reader.close(); db.close() }
})

function fixture() {
  const make = (id, peak = false) => ({ id, cost: { text: { input: { price: .15, cache: { read: .003 } }, output: { price: .6 } },
    multipliers: peak ? [{ factor: 2, when: { utc_days: { in: ['mon','tue','wed','thu','fri'] },
      any: [['01:00','04:00'],['06:00','10:00']].map(([gte, lt]) => ({ all: [{ utc_hours: { gte } }, { utc_hours: { lt } }] })),
      not: { holiday: { equals: 'CN' } } } }] : [] } })
  const model = make('sample')
  model.cost.text.input.cache.write = { '5m': .2, '1h': .3 }
  model.cost.text.input.overrides = [{ when: { context: { gt: 100 } }, price: .3 }]
  model.cost.text.output.overrides = [{ when: { context: { gte: 101 } }, price: 1.2 }]
  return {
    deepseek: { models: { 'deepseek-flash': make('deepseek-flash', true), 'deepseek-v4-pro': make('deepseek-v4-pro', true) } },
    openai: { models: { sample: model, ...Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`a${i}`, make(`a${i}`)])) } },
  }
}

test('normalize only supported text pricing, preserve cache zeros, and respect strict vs inclusive tiers', () => {
  const data = fixture()
  data.openai.models.a0.cost.text.input.cache.read = 0
  data.openai.models.a1.cost.text.output.price = -4
  data.openai.models.a2.cost.text.output.unit = 'image'
  data['tencent-tokenhub'] = {
    models: {
      hy4: { id: 'hy4', cost: { text: { input: { price: .834, cache: { read: .042 } }, output: { price: 2.501 } } } },
      'hy4-flash': { id: 'hy4-flash', cost: { text: { input: { price: .07, cache: { read: .003 } }, output: { price: .281 } } } },
      'kimi-k2.8-preview': { id: 'kimi-k2.8-preview', cost: { text: { input: { price: 1 }, output: { price: 4 } } } },
    },
  }
  const catalog = normalizeCatalog(data)
  assert.equal(catalog.get('deepseek-flash').peak, 2)
  assert.equal(catalog.get('a0').read, 0)
  assert.equal(catalog.has('a1'), false)
  assert.equal(catalog.has('a2'), false)
  assert.equal(catalog.get('hy4')?.vendor, 'tencent-tokenhub')
  assert.equal(catalog.get('hy4')?.input, .834)
  assert.equal(catalog.get('hy4-flash')?.output, .281)
  assert.equal(catalog.has('kimi-k2.8-preview'), false)
  const r = catalog.get('sample')
  assert.equal(r.write, .2)
  assert.deepEqual(r.tiers.map(t => [t.min, t.input, t.output]), [[101, .3, 1.2]])
})

test('one fixed public URL, concurrent refresh coalescing, 304, invalid feeds and offline recovery', async t => {
  const path = temporaryFile(t)
  let calls = 0
  const catalog = new Catalog(path, async (url, options) => {
    assert.equal(url, catalogUrl)
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert.deepEqual(Object.keys(options.headers), ['Accept'])
    calls++
    return Response.json(fixture(), { headers: { ETag: 'abc' } })
  })
  const [a, b] = await Promise.all([catalog.sync(true), catalog.sync(true)])
  assert.deepEqual(a, b)
  assert.equal(a.count, 21)
  await catalog.sync(false)
  assert.equal(calls, 1)
  const cached = new Catalog(path, async (_, { headers }) => {
    assert.equal(headers['If-None-Match'], 'abc')
    return new Response(null, { status: 304 })
  })
  assert.equal((await cached.sync(true)).failed, false)
  const broken = fixture()
  broken.deepseek.models['deepseek-flash'].cost.multipliers[0].when.utc_days.in.pop()
  for (const request of [async () => { throw new Error('offline') }, async () => Response.json({}),
    async () => new Response('invalid'), async () => Response.json(broken)]) {
    const fallback = new Catalog(path, request)
    const status = await fallback.sync(true)
    assert.equal(status.failed, true)
    assert.equal(status.count, 21)
    assert.equal(fallback.cards.get('deepseek-flash').peak, 2)
  }
})

test('price refresh endpoint requires DSH owner plus same-origin intent, and rejects arbitrary sources', async () => {
  const visits = []
  const route = pricesRoute({ prices: async (mode = 'read') => { visits.push(mode); return {} } })
  async function status(mode, kind = 'owner', method = 'POST', site = 'same-origin') {
    const res = { writeHead(code) { this.code = code }, end() {} }
    await route.handler({ method, headers: { 'sec-fetch-site': site, 'x-tokenscope': '1', 'x-tokenscope-sync': mode } }, res, { principal: { kind } })
    return res.code
  }
  assert.equal(route.auth, 'required')
  assert.equal(await status('now', 'guest'), 403)
  assert.equal(await status('auto', 'owner', 'POST', 'cross-site'), 403)
  assert.equal(await status('arbitrary'), 400)
  assert.equal(await status('now', 'owner', 'GET'), 200)
  assert.equal(await status('now'), 200)
  assert.deepEqual(visits, ['read', 'now'])
})
