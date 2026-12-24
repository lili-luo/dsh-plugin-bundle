import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QoderCheckinService, normalizeCheckinConfig } from '../lib/checkin.js'
import { QoderRemote } from '../lib/remote.js'

const services = []
afterEach(async () => { while (services.length) await services.pop().dispose() })
const headers = {
  'Cosy-MachineId': 'test-device', 'Cosy-MachineToken': 'test-machine-token',
  'Cosy-MachineCode': 'test-machine-code', 'Cosy-MachineType': 'test-machine-type',
  'Cosy-MachineOS': 'arm64_darwin', 'Cosy-MachineHostname': 'example-machine', 'Cosy-Version': '1.2.4',
}
const daily = (now, overrides = {}) => ({
  campaignId: 'daily/test', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE',
  title: '每日 100 Credits', benefit: { kind: 'CREDITS', amount: 100, validity: { days: 30 } },
  startAt: new Date(now - 300000).toISOString(), endAt: new Date(now + 86400000 - 300000).toISOString(),
  ...overrides,
})
function fixture({ site = 'cn', config = { enabled: false, time: '10:05' }, respond, accounts, stateDir } = {}) {
  let now = Date.parse('2026-12-25T02:06:00Z')
  const calls = []
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), 'qoder-checkin-test-'))
  const service = new QoderCheckinService({ site, stateDir: dir,
    accounts: () => accounts ?? [{ accountId: 'default', label: 'Example', enabled: true }],
    config: () => config, now: () => now,
    fetch: async (input, init = {}) => {
      calls.push({ url: String(input), init })
      if (respond) return respond(String(input), init, now)
      if (String(input).endsWith('/exchange')) return new Response(JSON.stringify({ token: 'jt-test-access' }))
      if (String(input).endsWith('/campaigns')) return new Response(JSON.stringify({ campaigns: [daily(now)] }))
      return new Response(JSON.stringify({ status: 'CLAIMED', benefit: { amount: 100 } }))
    },
  })
  services.push(service)
  return { service, calls, dir, setNow: value => { now = value }, getNow: () => now }
}
const ready = service => service.setCredential('default', { accessToken: 'dt-test-access', headers })

test('checkin config defaults to opt-in and validates its clock', () => {
  assert.deepEqual(normalizeCheckinConfig({}), { enabled: false, time: '10:05' })
  assert.deepEqual(normalizeCheckinConfig({ enabled: true, time: '12:30' }), { enabled: true, time: '12:30' })
  assert.deepEqual(normalizeCheckinConfig({ enabled: 'true', time: '10:05' }), { enabled: false, time: '10:05' })
  assert.deepEqual(normalizeCheckinConfig({ enabled: true, time: '25:00' }), { enabled: true, time: '10:05' })
})

test('both realms discover only daily credits and preserve their separate claim wire shapes', async () => {
  for (const site of ['cn', 'intl']) {
    const { service, calls } = fixture({ site })
    ready(service)
    assert.equal(service.status().config.enabled, false)
    assert.equal(calls.length, 0, 'local status never requests upstream')
    const run = await service.run()
    assert.equal(run.results[0].state, 'success')
    assert.equal(run.results[0].credits, 100)
    const base = site === 'cn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
    assert.equal(calls[0].url, `${base}/sash/api/v1/me/campaigns`)
    const claim = calls.find(call => call.url.endsWith('/claim'))
    assert.ok(claim.url.includes('/daily%2Ftest/claim'))
    assert.equal(claim.init.method, 'POST')
    assert.equal(claim.init.redirect, 'error')
    assert.equal(claim.init.body, site === 'cn' ? undefined : '{}')
    assert.equal(new Headers(claim.init.headers).get('Authorization'), 'Bearer dt-test-access')
  }
})

test('PAT authentication exchanges credentials before querying either realm', async () => {
  for (const site of ['cn', 'intl']) {
    const { service, calls } = fixture({ site })
    service.setCredential('default', { personalToken: 'pt-test-personal', headers })
    assert.equal((await service.run()).results[0].state, 'success')
    assert.ok(calls[0].url.endsWith('/api/v1/jobToken/exchange'))
    assert.deepEqual(JSON.parse(calls[0].init.body), { personal_token: 'pt-test-personal' })
    assert.equal(new Headers(calls.find(call => call.url.endsWith('/campaigns')).init.headers).get('Authorization'), 'Bearer jt-test-access')
  }
})

test('successful window state prevents duplicate claims across service recreation', async () => {
  const first = fixture()
  ready(first.service)
  await first.service.run()
  const before = first.calls.filter(call => call.url.endsWith('/claim')).length
  await first.service.run()
  assert.equal(first.calls.filter(call => call.url.endsWith('/claim')).length, before)
  const second = fixture({ stateDir: first.dir })
  assert.equal((await second.service.run()).results[0].state, 'success', 'a cached successful receipt is preserved without issuing another claim')
  assert.equal(second.calls.length, 0)
})

test('auth failure and malformed upstream responses never masquerade as completed checkin', async () => {
  for (const response of [new Response('{}', { status: 401 }), new Response('{}'), new Response('{"status":"SUCCESS"}', { status: 500 })]) {
    const { service } = fixture({ respond: () => response.clone() })
    ready(service)
    const run = await service.run()
    assert.notEqual(run.results[0].state, 'success')
    assert.notEqual(run.results[0].state, 'already')
  }
})

test('unrelated model-limited promotions are never claimed', async () => {
  const { service, calls } = fixture({ respond: (url, init, now) => new Response(JSON.stringify({ campaigns: [
    daily(now, { title: 'Sonus upgrade', benefit: { kind: 'CREDITS', amount: 100, modelScope: { modelSeries: { key: 'SONUS' } } } }),
    daily(now, { actionType: 'VIEW_DETAILS' }),
    daily(now, { endAt: new Date(now - 1).toISOString() }),
  ] })) })
  ready(service)
  const run = await service.run()
  assert.equal(run.results[0].state, 'inactive')
  assert.equal(calls.filter(call => call.url.endsWith('/claim')).length, 0)
})

test('device blocking does not count as successful personal checkin', async () => {
  const { service } = fixture({ respond: (url, init, now) => new Response(JSON.stringify(url.endsWith('/campaigns')
    ? { campaigns: [daily(now)] }
    : { status: 'BLOCKED', failureCode: 'SAME_PERSON_ALREADY_CLAIMED' })) })
  ready(service)
  const run = await service.run()
  assert.notEqual(run.results[0].state, 'success')
  assert.notEqual(run.results[0].state, 'already')
})

test('private credentials are never returned and reject arbitrary request headers', () => {
  const { service, dir } = fixture()
  ready(service)
  const status = JSON.stringify(service.status())
  assert.doesNotMatch(status, /dt-test-access|test-machine-token|test-machine-code/)
  assert.equal(statSync(join(dir, 'checkin-credentials.json')).mode & 0o777, 0o600)
  assert.throws(() => service.setCredential('default', { accessToken: 'secret', headers: { Authorization: 'Bearer foreign' } }))
  assert.throws(() => service.setCredential('default', { accessToken: 'line\r\nbreak', headers }))
  assert.throws(() => service.setCredential('ghost', { accessToken: 'secret', headers }))
  assert.ok(readFileSync(join(dir, 'checkin-credentials.json'), 'utf8').includes('dt-test-access'))
})

test('auto checkin is opt-in, observes the UTC+8 clock, and deduplicates the current window', async () => {
  const config = { enabled: false, time: '10:05' }
  const { service, calls, setNow } = fixture({ config })
  ready(service)
  await service.tick()
  assert.equal(calls.length, 0)
  config.enabled = true
  setNow(Date.parse('2026-12-25T01:59:00Z'))
  await service.tick()
  assert.equal(calls.length, 0)
  setNow(Date.parse('2026-12-25T02:06:00Z'))
  await service.tick()
  const count = calls.length
  assert.ok(count > 0)
  await service.tick()
  assert.equal(calls.length, count)
})

test('rate limits are backed off rather than retried every timer tick', async () => {
  const { service, calls, setNow, getNow } = fixture({ config: { enabled: true, time: '10:05' },
    respond: () => new Response('{}', { status: 429 }) })
  ready(service)
  await service.tick()
  const count = calls.length
  assert.ok(count > 0)
  setNow(getNow() + 60000)
  await service.tick()
  assert.equal(calls.length, count)
})

test('numeric authentication errors precede empty campaign interpretation', async () => {
  for (const code of [105, '105', 1001, '1001', 10019901001, '10019901001']) {
    const { service } = fixture({ respond: () => new Response(JSON.stringify({ data: { code, campaigns: [] } })) })
    ready(service)
    assert.equal((await service.run()).results[0].state, 'auth_required')
  }
})

test('credential persistence failures do not change in-memory credentials', () => {
  const { service, dir } = fixture()
  mkdirSync(join(dir, 'checkin-credentials.json'))
  assert.throws(() => ready(service), /持久化/)
  assert.equal(service.status().accounts[0].hasCredential, false)
})

test('disabled accounts are not contacted by manual batches or explicit requests', async () => {
  const { service, calls } = fixture({ accounts: [{ accountId: 'default', label: 'Disabled', enabled: false }] })
  ready(service)
  assert.equal((await service.run()).results.length, 0)
  assert.equal((await service.run({ accountId: 'default' })).results[0].state, 'inactive')
  assert.equal(calls.length, 0)
})

test('empty campaigns may be manually rechecked rather than cached as completed', async () => {
  const { service, calls } = fixture({ respond: () => new Response('{"campaigns":[]}') })
  ready(service)
  assert.equal((await service.run()).results[0].state, 'inactive')
  assert.equal((await service.run()).results[0].state, 'inactive')
  assert.equal(calls.length, 2)
})

test('cancelling one caller does not cancel a shared claim or poison timer retry state', async () => {
  let unblock
  let entered
  const gate = new Promise(resolve => { unblock = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const { service, calls } = fixture({ config: { enabled: true, time: '10:05' }, respond: async (url, init, now) => {
    if (url.endsWith('/campaigns')) {
      entered()
      await gate
      return new Response(JSON.stringify({ campaigns: [daily(now)] }))
    }
    return new Response('{"status":"CLAIMED","benefit":{"amount":100}}')
  } })
  ready(service)
  const controller = new AbortController()
  const first = service.run({ accountId: 'default' }, controller.signal)
  await started
  const second = service.run({ accountId: 'default' })
  controller.abort()
  const cancelled = await first
  assert.match(cancelled.results[0].message, /取消/)
  unblock()
  assert.equal((await second).results[0].state, 'success')
  assert.equal(calls.filter(call => call.url.endsWith('/claim')).length, 1)
  await service.tick()
  assert.equal(calls.filter(call => call.url.endsWith('/claim')).length, 1)
})

test('expired environment PAT job tokens are discarded before a manual retry', async () => {
  const { service, calls } = fixture({ accounts: [{ accountId: 'default', label: 'PAT', enabled: true, personalToken: 'pt-example' }],
    respond: url => new Response(JSON.stringify(url.endsWith('/exchange') ? { token: 'jt-test' } : { code: 'TOKEN_EXPIRE' })) })
  assert.equal((await service.run()).results[0].state, 'auth_required')
  assert.equal((await service.run()).results[0].state, 'auth_required')
  assert.equal(calls.filter(call => call.url.endsWith('/exchange')).length, 2)
})

test('remote schedule writes precede live changes and reject invalid clocks', async () => {
  const config = { enabled: false, time: '10:05' }
  const { service } = fixture({ config })
  let writes = 0
  const self = { options: { checkin: service, settingsNs: 'qoder-test', checkinConfig: () => config,
    setCheckinConfig: next => Object.assign(config, next) }, ctx: { get: () => ({ writable: true, update: async (ns, patch) => {
      assert.equal(config.enabled, false)
      assert.equal(ns, 'qoder-test')
      assert.equal(patch.checkin.enabled, true)
      writes++
    } }) } }
  await assert.rejects(QoderRemote.prototype.configureCheckin.call(self, { enabled: true, time: '25:00' }), /Invalid/)
  assert.equal(writes, 0)
  await QoderRemote.prototype.configureCheckin.call(self, { enabled: true, time: '11:30' })
  assert.equal(config.enabled, true)
  assert.equal(config.time, '11:30')
  assert.equal(writes, 1)
})

test('failed schedule persistence leaves automation disabled', async () => {
  const config = { enabled: false, time: '10:05' }
  const { service } = fixture({ config })
  const self = { options: { checkin: service, settingsNs: 'qoder-test', checkinConfig: () => config,
    setCheckinConfig: next => Object.assign(config, next) }, ctx: { get: () => ({ writable: true,
      update: async () => { throw new Error('write conflict') } }) } }
  await assert.rejects(QoderRemote.prototype.configureCheckin.call(self, { enabled: true, time: '11:30' }), /write conflict/)
  assert.deepEqual(config, { enabled: false, time: '10:05' })
})
