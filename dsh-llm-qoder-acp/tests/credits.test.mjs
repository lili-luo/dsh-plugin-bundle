// Unit tests for Qoder account credits parsing, caching, disk persistence, and single-flight dedup.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CREDITS_CACHE_MS,
  CREDITS_MIN_REFRESH_AFTER_SPEND_MS,
  QoderCreditsReader,
  parseUsageScreen,
  stripAnsi,
} from '../lib/credits.js'

const REAL_ULTRA_USAGE_SCREEN = `
\x1b[36m Qoder CLI · Usage  Status\x1b[0m
────────────────────────────────────────────────────────────────────────────────
  API quota and session token usage for the current conversation.
  Qoder Plan: Ultra
  Plan Expires At: Jan 2, 2027, 00:00:00 GMT+8
  Plan Credits Used: 120.5/20,000
  Add-on Credits Used: 10/300
  Org Resource Package: N/A
  Total Duration (API): 0.0s
  Total Duration (wall): 2.6s
  Total Code Changes: 0 lines added, 0 lines removed
`

test('stripAnsi removes CSI/OSC/charset sequences and normalizes newlines', () => {
  assert.equal(stripAnsi('\x1b[32mOK\x1b[0m\r\n\x1b]0;title\x07line2'), 'OK\nline2')
})

test('parseUsageScreen parses real Qoder Intl Ultra and QoderCN usage tables', () => {
  const intl = parseUsageScreen(REAL_ULTRA_USAGE_SCREEN)
  assert.equal(intl.planName, 'Ultra')
  assert.equal(intl.expiresAt, '2027-01-01T16:00:00.000Z')
  assert.equal(intl.used, 130.5)
  assert.equal(intl.total, 20300)
  assert.equal(intl.remaining, 20169.5)
  assert.equal(intl.groups.length, 2)
  assert.deepEqual(intl.groups[0], { kind: 'plan', name: '套餐积分', used: 120.5, total: 20000, remaining: 19879.5, unit: 'credits' })
  assert.deepEqual(intl.groups[1], { kind: 'addon', name: '附加包积分', used: 10, total: 300, remaining: 290, unit: 'credits' })

  const cn = parseUsageScreen(`
    QoderCN Plan: Pro
    Plan Expires At: N/A
    Plan Credits Used: 500/2000
    Add-on Credits Used: N/A
    Org Resource Package: 50/500
  `)
  assert.equal(cn.planName, 'Pro')
  assert.equal(cn.expiresAt, undefined)
  assert.equal(cn.remaining, 1950)
  assert.equal(cn.total, 2500)
  assert.equal(cn.used, 550)
  assert.equal(cn.groups.length, 2)
  assert.equal(cn.groups[1].kind, 'org')

  assert.throws(() => parseUsageScreen('Version: 1.2.4\nAccount: Not logged in\n'), /未登录/)
  assert.throws(() => parseUsageScreen('当前环境无法打开企业用量页面'), /企业版/)
  assert.throws(() => parseUsageScreen('用量信息暂时不可用。'), /暂时未返回/)
  assert.throws(() => parseUsageScreen('just noise'), /未能从 Qoder CLI/)
})

test('QoderCreditsReader caches within TTL, persists across restarts, deduplicates in-flight probes, and invalidates on spend/creds change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qdr-credits-test-'))
  const qoderDir = join(dir, 'acct-qoder')
  mkdirSync(join(qoderDir, '.auth'), { recursive: true })
  writeFileSync(join(qoderDir, '.auth', 'user'), 'encrypted-v1')
  const cacheFile = join(dir, 'credits-cache.json')
  try {
    let clock = 1_766_550_000_000
    let probeCalls = 0
    let failNext = false
    const probe = async () => {
      probeCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (failNext) throw new Error('network down')
      return REAL_ULTRA_USAGE_SCREEN
    }
    const target = {
      accountId: 'default',
      accountLabel: 'user@example.com',
      site: 'intl',
      binary: '/fake/qoder',
      qoderConfigDir: qoderDir,
    }
    const reader = new QoderCreditsReader(cacheFile, probe, () => clock)

    // Concurrent calls share one single-flight probe.
    const [a, b] = await Promise.all([reader.read(target), reader.read(target)])
    assert.equal(probeCalls, 1)
    assert.equal(a.status, 'ok')
    assert.equal(b.status, 'ok')
    assert.equal(a.remaining, 20169.5)
    assert.equal(a.planName, 'Ultra')

    // Within TTL, read serves from cache without spawning again.
    clock += 10_000
    const cached = await reader.read(target)
    assert.equal(probeCalls, 1)
    assert.equal(cached.cached, true)
    assert.equal(cached.remaining, 20169.5)

    // A brand-new reader loads the persisted disk cache immediately when creds signature matches.
    const reloaded = new QoderCreditsReader(cacheFile, probe, () => clock)
    const fromDisk = await reloaded.read(target)
    assert.equal(probeCalls, 1)
    assert.equal(fromDisk.cached, true)
    assert.equal(fromDisk.remaining, 20169.5)

    // Spending before min refresh window keeps cache; after min window, markStaleAfterSpend triggers refresh.
    reader.markStaleAfterSpend('default')
    await reader.read(target)
    assert.equal(probeCalls, 1)
    clock += CREDITS_MIN_REFRESH_AFTER_SPEND_MS
    reader.markStaleAfterSpend('default')
    const afterSpend = await reader.read(target)
    assert.equal(probeCalls, 2)
    assert.equal(afterSpend.cached, false)

    // After TTL expires, transient probe failure returns status=error while preserving last known balance.
    clock += CREDITS_CACHE_MS + 1
    failNext = true
    const errSnap = await reader.read(target)
    assert.equal(probeCalls, 3)
    assert.equal(errSnap.status, 'error')
    assert.match(errSnap.error, /network down/)
    assert.equal(errSnap.remaining, 20169.5)
    assert.equal(errSnap.planName, 'Ultra')
    assert.equal(errSnap.groups.length, 2)

    // Changing `.auth/user` invalidates cache automatically.
    failNext = false
    writeFileSync(join(qoderDir, '.auth', 'user'), 'encrypted-v2-longer-payload')
    const freshAfterRelogin = await reader.read(target)
    assert.equal(probeCalls, 4)
    assert.equal(freshAfterRelogin.status, 'ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('QoderCreditsReader caches PAT/SAK accounts via non-secret hash and aborts in-flight probes on dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qdr-credits-pat-'))
  const qoderDir = join(dir, 'empty-qoder')
  mkdirSync(qoderDir, { recursive: true })
  const cacheFile = join(dir, 'credits-cache.json')
  try {
    let probeCalls = 0
    const reader = new QoderCreditsReader(cacheFile, async () => {
      probeCalls += 1
      return REAL_ULTRA_USAGE_SCREEN
    })
    const patTarget = {
      accountId: 'pat-acc',
      accountLabel: 'PAT',
      site: 'intl',
      binary: '/fake/qoder',
      qoderConfigDir: qoderDir,
      envOverlay: { QODER_PERSONAL_ACCESS_TOKEN: 'secret-pat-value-1' },
    }
    const first = await reader.read(patTarget)
    assert.equal(first.status, 'ok')
    assert.equal(probeCalls, 1)
    const second = await reader.read(patTarget)
    assert.equal(second.status, 'ok')
    assert.equal(second.cached, true)
    assert.equal(probeCalls, 1)

    // Disk cache must NEVER contain the raw secret token.
    const { readFileSync } = await import('node:fs')
    const persisted = readFileSync(cacheFile, 'utf8')
    assert.equal(persisted.includes('secret-pat-value-1'), false)
    assert.match(persisted, /"sig":\s*"pat:[0-9a-f]{16}"/)

    // Rotating the PAT value changes the signature hash and refreshes.
    const rotated = await reader.read({
      ...patTarget,
      envOverlay: { QODER_PERSONAL_ACCESS_TOKEN: 'secret-pat-value-2' },
    })
    assert.equal(rotated.status, 'ok')
    assert.equal(rotated.cached, false)
    assert.equal(probeCalls, 2)

    // dispose() aborts any in-flight probe via AbortSignal and rejects subsequent reads gracefully.
    let aborted = false
    const slowReader = new QoderCreditsReader(join(dir, 'slow-cache.json'), (_target, _timeoutMs, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true
        reject(new Error('Qoder 额度查询已取消'))
      }, { once: true })
    }))
    const pending = slowReader.read(patTarget)
    await new Promise((resolve) => setTimeout(resolve, 10))
    slowReader.dispose()
    const cancelled = await pending
    assert.equal(aborted, true)
    assert.equal(cancelled.status, 'error')
    const afterDispose = await slowReader.read(patTarget)
    assert.equal(afterDispose.status, 'error')
    assert.match(afterDispose.error, /disposed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
