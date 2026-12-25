import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReport, parseRange, createReader, family } from '../src/report.js'
import { Ledger } from '../src/ledger.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const today = '2026-03-09'
function row(seq, date, amount, model = 'demo', provider = 'one') {
  return { seq, time: Date.parse(`${date}T08:00:00`), model, provider, kind: 'message',
    total: amount, output: 1, uncached: amount - 1, read: 0, write: 0, reasoning: 0, missing: 0 }
}

function setup(t, file = ':memory:') {
  const db = new Ledger(file)
  t.after(() => db.close())
  const rows = [row(0, '2026-03-05', 1000), row(1, '2026-03-06', 40), row(2, '2026-03-07', 50),
    row(3, '2026-03-08', 10), row(4, today, 20), row(5, today, 30, 'second'), row(6, today, 60, 'demo', 'two')]
  db.commit({ id: 'alpha', agent: 'main', project: 'work', next: rows.length, anchor: 'latest', state: {}, rows })
  return db
}

test('preceding calendar period uses the same model and provider filters across DST', t => {
  const db = setup(t)
  const query = parseRange(new URLSearchParams(`from=2026-03-08&to=${today}&model=demo&provider=one&day=${today}`))
  const report = buildReport(db, query)
  assert.equal(report.totals.tokens, 30)
  assert.equal(report.previous.from, '2026-03-06')
  assert.equal(report.previous.to, '2026-03-07')
  assert.equal(report.previous.totals.tokens, 90)
  assert.equal(report.detail.totals.tokens, 20)
  for (const key of ['providers', 'models', 'projects', 'agents', 'sessions', 'kinds']) {
    assert.equal(report.detail[key].length, 1)
    assert.equal(report.detail[key][0].tokens, 20)
  }
  assert.equal(report.hours, null)
  assert.equal(buildReport(db).previous, null)
})

test('a mixed day separates time-stamped events from daily imports', t => {
  const db = setup(t)
  const range = { from: today, to: today }
  const native = buildReport(db, range)
  assert.equal(native.hours[0].key, '08:00')
  assert.equal(native.hours[0].tokens, 110)
  db.importHistory([{ id: 'gone', day: today, model: 'demo', total: 99, calls: 1, uncached: 98, read: 0, write: 0, output: 1, reasoning: 0 }])
  const mixed = buildReport(db, range)
  assert.equal(mixed.hours, null)
  assert.equal(mixed.timedHours[0].tokens, 110)
  assert.equal(mixed.totals.tokens, 209)
  assert.equal(mixed.importedCalls, 1)
  const filtered = buildReport(db, { ...range, provider: 'one' })
  assert.equal(filtered.importedCalls, 0)
  assert.equal(filtered.hours[0].tokens, 50)
  assert.equal(filtered.timedHours, null)
  const legacy = buildReport(db, { ...range, provider: 'imported' })
  assert.equal(legacy.hours, null)
  assert.equal(legacy.timedHours, null)
  assert.equal(legacy.totals.tokens, 99)
  assert.equal(buildReport(db, { from: '2026-03-10', to: '2026-03-10' }).previous.totals.tokens, 209)
})

test('partial prior coverage is distinguishable from a complete comparison', t => {
  const db = setup(t)
  const { previous } = buildReport(db, { from: '2026-03-07', to: today })
  assert.equal(previous.length, 3)
  assert.equal(previous.recordedDays, 2)
  assert.equal(previous.totals.tokens, 1040)
})

test('dimension parameters reject duplicates, unsafe labels, and unknown fields', () => {
  for (const value of ['model=a&model=b', 'provider=', 'model=bad%0Aname', 'team=one', `provider=${'x'.repeat(129)}`]) {
    assert.throws(() => parseRange(new URLSearchParams(value)), RangeError)
  }
  assert.equal(parseRange(new URLSearchParams('model=DeepSeek+V4.1+Flash')).model, 'DeepSeek V4.1 Flash')
})

test('worker pending requests and cached responses are isolated by both filters', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenscope-reader-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'test.sqlite')
  setup(t, file).close()
  const reader = createReader(file)
  try {
    const ranges = [{ model: 'demo' }, { model: 'second' }, { model: 'demo', provider: 'two' }, {}]
    for (let pass = 0; pass < 2; pass++) {
      const reports = await Promise.all(ranges.map(range => reader.query(range)))
      assert.deepEqual(reports.map(report => report.totals.tokens), [1180, 30, 60, 1210])
    }
  } finally { await reader.close() }
})

test('automatic matching recognizes route spelling, not lookalike tiers or unknown vendor names', () => {
  for (const name of ['deepseek-v4.1-flash', 'person-deepseek-v4-1-flash-261017', 'route/DeepSeek_V41_Flash',
    'deepseek-4.1flash', 'gateway/deepseek-v4.1-flash-1017[context=1m]']) {
    assert.equal(family(name), 'DeepSeek V4.1 Flash')
  }
  assert.equal(family('zai-glm-5-3'), 'glm-5.3')
  assert.equal(family('person-glm-5-3-261111'), 'glm-5.3')
  assert.equal(family('person-glm-5-3-flash-261111'), 'glm-5.3-flash')
  assert.equal(family('person-glm-5-4'), 'glm-5.4')
  assert.equal(family('a/GLM_5_3_FLASH'), 'glm-5.3-flash')
  assert.equal(family('vendor/claude-opus-5.5'), 'claude-opus-5-5')
  assert.equal(family('xai/grok-4-7[context=500k]'), 'grok-4.7')
  assert.equal(family('person-kimi-k3-2-flash'), 'kimi-k3.2-flash')
  assert.equal(family('moonshotai/kimi-k3.2-flash'), 'kimi-k3.2-flash')
  assert.equal(family('person-kimi-k3-1-pro-261111'), 'kimi-k3.1-pro')
  assert.equal(family('person-kimi-k3-1-pro-highspeed-261111'), 'kimi-k3.1-pro-highspeed')
  assert.equal(family('person-kimi-k3-261111'), 'kimi-k3')
  assert.equal(family('person-minimax-m4'), 'minimax-m4')
  assert.equal(family('person-minimax-m4-highspeed'), 'minimax-m4-highspeed')
  assert.equal(family('MiniMax-M3.1-Flash'), 'minimax-m3.1-flash')
  assert.equal(family('tencent/hy4'), 'hy4')
  assert.equal(family('hy4std'), 'hy4')
  assert.equal(family('tencent/hy4-flash'), 'hy4-flash')
  assert.equal(family('hy4flash'), 'hy4-flash')
  assert.equal(family('tencent/hy4.1-flash'), 'hy4.1-flash')
  for (const id of ['route/custom', 'flash', 'glm-5.3-flashx', 'deepseek-v4.1-pro', 'deepseek-v4.10-flash',
    'gpt-6.3-sol', 'gemini-4-carbon-build', 'kimi-k3-1', 'kimi-k2.8-preview', 'hy4free', 'hy4flash-free']) {
    assert.equal(family(id), id)
  }
})

test('model grouping preserves counters, raw identifiers, history and daily precision', t => {
  const db = new Ledger(':memory:')
  t.after(() => db.close())
  const rows = [row(0, today, 10, 'deepseek-v4.1-flash'), row(1, today, 30, 'vendor/deepseek-v41-flash', 'two'),
    row(2, today, 50, 'deepseek-v4.1-flash[context=1m]'), row(3, today, 90, 'flash')]
  db.commit({ id: 'native', agent: 'main', project: 'project', next: 4, anchor: 'boundary', state: {}, rows })
  db.importHistory([{ id: 'old', day: today, model: 'flash', total: 20, calls: 2, uncached: 19, read: 0, write: 0, output: 1, reasoning: 0 }])
  const version = db.version()
  const raw = buildReport(db, { grouping: 'raw', day: today })
  const auto = buildReport(db, { day: today })
  assert.equal(auto.modelSources.length, 5)
  assert.equal(raw.models.length, 4)
  assert.deepEqual(auto.models.map(r => [r.key, r.tokens, r.calls]), [['DeepSeek V4.1 Flash', 110, 5], ['flash', 90, 1]])
  assert.deepEqual(raw.models, raw.detail.models)
  assert.deepEqual(auto.models, auto.detail.models)
  for (const key of ['totals', 'days', 'providers', 'sessions', 'projects', 'agents', 'kinds']) assert.deepEqual(raw[key], auto[key])
  assert.equal(buildReport(db, { grouping: 'raw', model: rows[2].model }).totals.tokens, 50)
  assert.equal(buildReport(db, { model: 'DeepSeek V4.1 Flash', provider: 'two' }).totals.tokens, 30)
  assert.equal(db.version(), version)
})

test('manual rules apply once per provider before filtering, including previous period and detail', t => {
  const db = setup(t)
  const rules = [['one', 'demo', '自选组'], ['one', 'second', '自选组'], ['two', 'demo', 'separate']]
  const query = parseRange(new URLSearchParams({ grouping: 'manual', model: '自选组', from: today, to: today, day: today }),
    encodeURIComponent(JSON.stringify(rules)))
  const result = buildReport(db, query)
  assert.deepEqual(result.models.map(r => [r.key, r.tokens]), [['自选组', 50]])
  assert.equal(result.previous.totals.tokens, 10)
  assert.equal(result.hours[0].tokens, 50)
  assert.equal(result.detail.models[0].tokens, 50)
  assert.equal(result.providers.length, 1)
  assert.equal(buildReport(db, { ...query, model: 'separate' }).totals.tokens, 60)
  assert.deepEqual(buildReport(db, { grouping: 'manual' }).models, buildReport(db).models)
})

test('malformed, duplicate or oversized model rules do not silently change grouping', () => {
  for (const header of ['%', 'x'.repeat(6145), '{}', '[["one","demo"]]', '[["one","demo","=123"]]',
    '[["one","demo","one"],["one","demo","two"]]']) {
    assert.throws(() => parseRange(new URLSearchParams('grouping=manual'), header))
  }
  assert.throws(() => parseRange(new URLSearchParams('grouping=auto'), '[]'))
  assert.throws(() => parseRange(new URLSearchParams('grouping=unsupported')))
})

test('worker caches do not mix custom names between simultaneous viewers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenscope-groups-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'groups.sqlite')
  setup(t, file).close()
  const reader = createReader(file)
  try {
    const ranges = ['one', 'two'].map(provider => ({ grouping: 'manual', aliases: [[provider, 'demo', 'custom']], model: 'custom' }))
    for (let pass = 0; pass < 2; pass++) {
      const results = await Promise.all([...ranges, { grouping: 'raw', model: 'custom' }].map(q => reader.query(q)))
      assert.deepEqual(results.map(r => r.totals.tokens), [1120, 60, 0])
    }
  } finally { await reader.close() }
})
