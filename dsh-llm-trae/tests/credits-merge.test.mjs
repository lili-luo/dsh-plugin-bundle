import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeCreditPackages } from '../lib/credits.js'

/** Build one parsed pack the way `fetchNow` does. */
function pack(key, name, total, used, remain, expireAt, expireMs) {
  return { key, name, total, used, remain, usable: true, expireAt, expireMs }
}

test('same-named packs collapse into one row that sums credits and spans expiries', () => {
  const rows = mergeCreditPackages([
    pack('a', '每日签到', 100, 0, 100, '2026-12-28T00:00:00+08:00', 1_798_463_925_000),
    pack('b', '每日签到', 100, 0, 100, '2026-12-29T00:00:00+08:00', 1_798_506_025_000),
    pack('c', '每日签到', 100, 0, 100, '2027-01-01T00:00:00+08:00', 1_798_765_252_000),
  ])
  assert.equal(rows.length, 1)
  const [row] = rows
  assert.equal(row.name, '每日签到')
  assert.equal(row.remain, 300)
  assert.equal(row.total, 300)
  assert.equal(row.count, 3)
  assert.equal(row.expiresSpan, true)
  assert.equal(row.earliestExpireAt.slice(0, 10), '2026-12-28')
  assert.equal(row.latestExpireAt.slice(0, 10), '2027-01-01')
  // The row's own expiry is the earliest: those credits must be spent first.
  assert.equal(row.expireAt.slice(0, 10), '2026-12-28')
})

test('differently named packs stay separate rows in first-seen order', () => {
  const rows = mergeCreditPackages([
    pack('f', '用户福利', 2000, 20.82, 1979.18, '2026-12-10T00:00:00+08:00', 1_796_892_992_000),
    pack('g', '邀请好友奖励', 500, 0, 500, '2026-12-28T00:00:00+08:00', 1_798_464_125_000),
    pack('h', '每月登录积分', 500, 0, 500, '2026-12-31T00:00:00+08:00', 1_798_732_799_000),
  ])
  assert.deepEqual(rows.map(r => r.name), ['用户福利', '邀请好友奖励', '每月登录积分'])
  // A single pack keeps its exact numbers and is not flagged as a span.
  assert.equal(rows[0].remain, 1979.18)
  assert.equal(rows[0].count, undefined)
  assert.equal(rows[0].expiresSpan, undefined)
})

test('packs expiring the same day are merged without a misleading span', () => {
  // TRAE re-stamps the same day's pack with a slightly different second, so a
  // timestamp comparison would wrongly report a span.
  const rows = mergeCreditPackages([
    pack('a', '每日签到', 100, 0, 100, '2026-12-28T00:10:00+08:00', 1_798_464_600_000),
    pack('b', '每日签到', 100, 0, 100, '2026-12-28T22:45:00+08:00', 1_798_546_100_000),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].remain, 200)
  assert.equal(rows[0].count, 2)
  assert.equal(rows[0].expiresSpan, undefined)
  assert.equal(rows[0].expireAt.slice(0, 10), '2026-12-28')
})

test('a perpetual pack alongside expiring ones keeps a finite expiry', () => {
  const rows = mergeCreditPackages([
    pack('a', '每日签到', 100, 0, 100, '', 0),
    pack('b', '每日签到', 100, 0, 100, '2026-12-28T00:00:00+08:00', 1_798_463_925_000),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].remain, 200)
  // The merged row must still report the expiring half, not become perpetual.
  assert.equal(rows[0].expireAt.slice(0, 10), '2026-12-28')
  assert.equal(rows[0].expireMs, 1_798_463_925_000)
})

test('usable and client-only packs with the same name do not merge', () => {
  const rows = mergeCreditPackages([
    pack('a', '活动积分', 100, 0, 100, '2026-12-28T00:00:00+08:00', 1_798_463_925_000),
    { ...pack('b', '活动积分', 50, 0, 50, '2026-12-28T00:00:00+08:00', 1_798_463_925_000), usable: false },
  ])
  // Different usability is a different bucket: the totals must not mix.
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(r => r.usable), [true, false])
})

test('an empty pack list stays empty', () => {
  assert.deepEqual(mergeCreditPackages([]), [])
})
