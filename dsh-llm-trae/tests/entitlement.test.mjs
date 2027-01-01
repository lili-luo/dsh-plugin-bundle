import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateAcpGate,
  parseEntitlementFromSubscriptionPacks,
  parsePayStatusPayload,
  TraeEntitlementReader,
} from '../lib/entitlement.js'
import { parseSubscriptionPack, TraeCreditsReader } from '../lib/credits.js'
import { ACP_PLAN_REQUIRED_CODE, classifyAcpError } from '../lib/failure.js'
import { asAcpPermissionMode, asAcpPermissionPolicy, asEngineMode, asMcpTransport, isAcpEngine } from '../lib/config.js'

const NOW = Date.UTC(2027, 0, 1, 4, 0, 0)
const FUTURE_SEC = Math.floor((NOW + 30 * 86_400_000) / 1000)
const PAST_SEC = Math.floor((NOW - 86_400_000) / 1000)

test('config enum helpers validate engine modes and ACP options', () => {
  assert.equal(asEngineMode('solo'), 'solo')
  assert.equal(asEngineMode('acp_native'), 'acp_native')
  assert.equal(asEngineMode('acp_bridge'), 'acp_bridge')
  assert.equal(asEngineMode('invalid'), undefined)
  assert.equal(isAcpEngine('solo'), false)
  assert.equal(isAcpEngine('acp_native'), true)
  assert.equal(isAcpEngine('acp_bridge'), true)

  assert.equal(asAcpPermissionMode('auto'), 'auto')
  assert.equal(asAcpPermissionMode('bypass_permissions'), 'bypass_permissions')
  assert.equal(asAcpPermissionMode('nope'), undefined)

  assert.equal(asAcpPermissionPolicy('ask-dsh'), 'ask-dsh')
  assert.equal(asAcpPermissionPolicy('auto-deny'), 'auto-deny')
  assert.equal(asAcpPermissionPolicy('nope'), undefined)

  assert.equal(asMcpTransport('auto'), 'auto')
  assert.equal(asMcpTransport('http'), 'http')
  assert.equal(asMcpTransport('stdio'), 'stdio')
  assert.equal(asMcpTransport('sse'), undefined)
})

test('parsePayStatusPayload maps Free, Lite, Pro, Pro+, Ultra, Enterprise, Trial, and unknown fail-closed', () => {
  const free = parsePayStatusPayload('acc-1', 'uid-1', { user_pay_identity: 0, user_pay_identity_str: 'Free' }, { nowMs: NOW })
  assert.equal(free.plan, 'free')
  assert.equal(free.acpEligibility, 'denied')
  assert.equal(free.acpAllowed, false)
  assert.equal(free.validUntil, undefined)

  const lite = parsePayStatusPayload('acc-2', 'uid-2', { user_pay_identity: 5, user_pay_identity_str: 'Lite' }, { nowMs: NOW })
  assert.equal(lite.plan, 'lite')
  assert.equal(lite.acpEligibility, 'allowed')
  assert.equal(lite.acpAllowed, true)

  const pro = parsePayStatusPayload('acc-3', 'uid-3', { user_pay_identity: 1, user_pay_identity_str: 'Pro' }, { nowMs: NOW })
  assert.equal(pro.plan, 'pro')
  assert.equal(pro.acpAllowed, true)

  const proPlus = parsePayStatusPayload('acc-4', 'uid-4', { user_pay_identity: 2, user_pay_identity_str: 'Pro+' }, { nowMs: NOW })
  assert.equal(proPlus.plan, 'pro_plus')
  assert.equal(proPlus.planLabel, 'Pro+')
  assert.equal(proPlus.acpAllowed, true)

  const ultra = parsePayStatusPayload('acc-5', 'uid-5', { user_pay_identity: 3, user_pay_identity_str: 'Ultra' }, { nowMs: NOW })
  assert.equal(ultra.plan, 'ultra')
  assert.equal(ultra.acpAllowed, true)

  const numericLite = parsePayStatusPayload('acc-6', 'uid-6', { user_pay_identity: 5 }, { nowMs: NOW })
  assert.equal(numericLite.plan, 'lite')
  assert.equal(numericLite.acpAllowed, true)

  const numericEnt = parsePayStatusPayload('acc-7', 'uid-7', { user_pay_identity: 100 }, { nowMs: NOW })
  assert.equal(numericEnt.plan, 'enterprise')
  assert.equal(numericEnt.acpAllowed, true)

  const trial = parsePayStatusPayload('acc-8', 'uid-8', { user_pay_identity: 9, user_pay_identity_str: 'Trial' }, { nowMs: NOW })
  assert.equal(trial.plan, 'trial')
  assert.equal(trial.acpEligibility, 'denied')
  assert.equal(trial.acpAllowed, false)

  const unknown = parsePayStatusPayload('acc-9', 'uid-9', { user_pay_identity: 777 }, { nowMs: NOW })
  assert.equal(unknown.plan, 'unknown')
  assert.equal(unknown.acpEligibility, 'unknown')
  assert.equal(unknown.acpAllowed, false)
})

test('credits reader preserves subscription packs before skipping zero-credit rows and ignores Free expiry as paid validUntil', async () => {
  const payload = {
    user_entitlement_pack_list: [
      {
        display_desc: '免费',
        status: 1,
        expire_time: FUTURE_SEC,
        entitlement_base_info: {
          entitlement_id: 'free_utc20271_1001',
          product_id: 0,
          product_type: 0,
          charge_amount: 0,
          start_time: PAST_SEC,
          end_time: FUTURE_SEC,
          product_extra: { subscription_extra: { period_type: 0, quota: { enable_solo_agent: true } } },
          quota: { enable_solo_agent: true },
        },
        usage: {},
      },
      {
        display_desc: '签到奖励',
        group_name: '每日签到',
        status: 1,
        expire_time: FUTURE_SEC,
        entitlement_base_info: {
          entitlement_id: 'checkin_20270101_1001',
          product_id: 208,
          product_type: 2,
          available_endpoint: 0,
          product_extra: { package_extra: { package_name: '签到奖励', quota: { credits_limit: 50 } } },
          quota: { credits_limit: 50 },
        },
        usage: { credits_amount: 0 },
      },
    ],
  }

  const reader = new TraeCreditsReader({
    ugHost: 'https://api.example.com',
    fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
  })
  const snap = await reader.read('acc-1', 'FreeUser', { accessToken: 'tok-test' })
  assert.equal(snap.status, 'ok')
  assert.equal(snap.usable, 50)
  assert.equal(snap.packages.length, 1)
  assert.equal(snap.subscriptionPacks?.length, 1)
  assert.equal(snap.subscriptionPacks?.[0]?.productType, 0)

  const summary = parseEntitlementFromSubscriptionPacks(snap.subscriptionPacks ?? [], NOW)
  assert.equal(summary.plan, 'free')
  assert.equal(summary.hasActivePaid, false)
  assert.equal(summary.validUntil, undefined)
})

test('parseSubscriptionPack extracts paid subscription validUntil and detects expired paid plan', () => {
  const activePro = parseSubscriptionPack({
    display_desc: 'Pro',
    status: 1,
    expire_time: FUTURE_SEC,
    entitlement_base_info: {
      entitlement_id: 'pro_monthly_1002',
      product_id: 101,
      product_type: 1,
      charge_amount: 8900,
      end_time: FUTURE_SEC,
      product_extra: { subscription_extra: { period_type: 1 } },
    },
  })
  assert.ok(activePro)
  const parsedActive = parseEntitlementFromSubscriptionPacks([activePro], NOW)
  assert.equal(parsedActive.plan, 'pro')
  assert.equal(parsedActive.status, 'active')
  assert.equal(parsedActive.hasActivePaid, true)
  assert.equal(parsedActive.validUntil, FUTURE_SEC * 1000)

  const expiredPro = parseSubscriptionPack({
    display_desc: 'Pro',
    status: 1,
    expire_time: PAST_SEC,
    entitlement_base_info: {
      entitlement_id: 'pro_monthly_old',
      product_id: 101,
      product_type: 1,
      charge_amount: 8900,
      end_time: PAST_SEC,
      product_extra: { subscription_extra: { period_type: 1 } },
    },
  })
  assert.ok(expiredPro)
  const parsedExpired = parseEntitlementFromSubscriptionPacks([expiredPro], NOW)
  assert.equal(parsedExpired.plan, 'free')
  assert.equal(parsedExpired.status, 'expired')
  assert.equal(parsedExpired.hasActivePaid, false)
})

test('TraeEntitlementReader isolates cache across UID changes, detects enterprise, and enforces runtime rejection backstop', async () => {
  let payStatusCalls = 0
  let currentPayPayload = { user_pay_identity: 1, user_pay_identity_str: 'Pro' }
  const reader = new TraeEntitlementReader({
    ugHost: 'https://api.example.com',
    fetchImpl: async (url) => {
      if (String(url).includes('ide_user_pay_status')) {
        payStatusCalls += 1
        return new Response(JSON.stringify(currentPayPayload), { status: 200 })
      }
      return new Response(JSON.stringify({ user_entitlement_pack_list: [] }), { status: 200 })
    },
  })

  // Enterprise account unlocks immediately without personal pay_status query
  const ent = await reader.read('ent-1', {
    accessToken: 'tok-ent',
    uid: 'uid-ent',
    enterpriseId: 'org-42',
    deviceId: 'dev-1',
    machineId: 'mach-1',
  })
  assert.equal(ent.plan, 'enterprise')
  assert.equal(ent.acpAllowed, true)
  assert.equal(payStatusCalls, 0)

  // Personal Pro account cached under uid-a
  const pro = await reader.read('acc-1', {
    accessToken: 'tok-a',
    uid: 'uid-a',
    enterpriseId: '',
    deviceId: 'dev-a',
    machineId: 'mach-a',
  })
  assert.equal(pro.plan, 'pro')
  assert.equal(pro.acpAllowed, true)
  assert.equal(payStatusCalls, 1)

  // UID swap in same account slot invalidates old Pro cache and re-fetches as Free
  currentPayPayload = { user_pay_identity: 0, user_pay_identity_str: 'Free' }
  assert.equal(reader.peek('acc-1', 'uid-b'), undefined)
  const swapped = await reader.read('acc-1', {
    accessToken: 'tok-b',
    uid: 'uid-b',
    enterpriseId: '',
    deviceId: 'dev-b',
    machineId: 'mach-b',
  })
  assert.equal(swapped.plan, 'free')
  assert.equal(swapped.acpAllowed, false)
  assert.equal(payStatusCalls, 2)

  // Runtime backstop pins denial until forced refresh confirms paid
  currentPayPayload = { user_pay_identity: 5, user_pay_identity_str: 'Lite' }
  const lite = await reader.read('acc-1', {
    accessToken: 'tok-b',
    uid: 'uid-b',
    enterpriseId: '',
    deviceId: 'dev-b',
    machineId: 'mach-b',
  }, { force: true })
  assert.equal(lite.acpAllowed, true)

  const pinned = reader.markRuntimeAcpDenied('acc-1', 'uid-b', '会员可使用 CLI 功能，请升级权益')
  assert.equal(pinned.acpAllowed, false)
  assert.equal(pinned.source, 'runtime_rejection')

  // Non-forced read respects runtime denial
  const stillPinned = await reader.read('acc-1', {
    accessToken: 'tok-b',
    uid: 'uid-b',
    enterpriseId: '',
    deviceId: 'dev-b',
    machineId: 'mach-b',
  })
  assert.equal(stillPinned.acpAllowed, false)

  // Forced refresh lifts runtime denial once upstream confirms Lite
  const recovered = await reader.read('acc-1', {
    accessToken: 'tok-b',
    uid: 'uid-b',
    enterpriseId: '',
    deviceId: 'dev-b',
    machineId: 'mach-b',
  }, { force: true })
  assert.equal(recovered.acpAllowed, true)
  assert.equal(recovered.plan, 'lite')
})

test('evaluateAcpGate covers all 5 pool gate states and enforces fail-closed fallback to solo', () => {
  const freeEnt = parsePayStatusPayload('acc-1', 'uid-1', { user_pay_identity: 0, user_pay_identity_str: 'Free' }, { nowMs: NOW })
  const proEnt = parsePayStatusPayload('acc-2', 'uid-2', { user_pay_identity: 1, user_pay_identity_str: 'Pro' }, { nowMs: NOW })
  const unknownEnt = parsePayStatusPayload('acc-3', 'uid-3', {}, { nowMs: NOW })

  // 1. No signed-in account
  const noAcc = evaluateAcpGate({
    configuredEngineMode: 'acp_bridge',
    accounts: [],
    cli: { found: true, path: '/usr/local/bin/traecli', version: '0.228.0' },
  })
  assert.equal(noAcc.unlocked, false)
  assert.equal(noAcc.gateState, 'locked_no_account')
  assert.equal(noAcc.effectiveEngineMode, 'solo')
  assert.deepEqual(noAcc.availableEngineModes, ['solo'])

  // 2. Free-only pool locks ACP and falls back effectiveEngineMode to solo
  const freeOnly = evaluateAcpGate({
    configuredEngineMode: 'acp_native',
    accounts: [
      { id: 'acc-1', enabled: true, signedIn: true, entitlement: freeEnt },
      { id: 'acc-2', enabled: false, signedIn: true, entitlement: proEnt },
    ],
    cli: { found: true, path: '/usr/local/bin/traecli', version: '0.228.0' },
  })
  assert.equal(freeOnly.unlocked, false)
  assert.equal(freeOnly.gateState, 'locked_free_only')
  assert.equal(freeOnly.effectiveEngineMode, 'solo')
  assert.equal(freeOnly.eligibleAccountCount, 0)
  assert.equal(freeOnly.signedInAccountCount, 1)

  // 3. Unknown plan fails closed
  const unknownGate = evaluateAcpGate({
    configuredEngineMode: 'acp_bridge',
    accounts: [{ id: 'acc-3', enabled: true, signedIn: true, entitlement: unknownEnt }],
    cli: { found: true, path: '/usr/local/bin/traecli', version: '0.228.0' },
  })
  assert.equal(unknownGate.unlocked, false)
  assert.equal(unknownGate.gateState, 'locked_unknown_plan')
  assert.equal(unknownGate.effectiveEngineMode, 'solo')

  // 4. Paid account present but CLI missing
  const missingCli = evaluateAcpGate({
    configuredEngineMode: 'acp_bridge',
    accounts: [{ id: 'acc-2', enabled: true, signedIn: true, entitlement: proEnt }],
    cli: { found: false },
  })
  assert.equal(missingCli.unlocked, false)
  assert.equal(missingCli.gateState, 'locked_missing_cli')
  assert.equal(missingCli.eligibleAccountCount, 1)
  assert.equal(missingCli.effectiveEngineMode, 'solo')

  // 5. Mixed Free + enabled Pro pool with CLI present unlocks ACP
  const unlocked = evaluateAcpGate({
    configuredEngineMode: 'acp_bridge',
    accounts: [
      { id: 'acc-1', enabled: true, signedIn: true, entitlement: freeEnt },
      { id: 'acc-2', enabled: true, signedIn: true, entitlement: proEnt },
    ],
    cli: { found: true, path: '/usr/local/bin/traecli', version: '0.228.0', source: 'local-bin' },
  })
  assert.equal(unlocked.unlocked, true)
  assert.equal(unlocked.gateState, 'unlocked')
  assert.equal(unlocked.effectiveEngineMode, 'acp_bridge')
  assert.deepEqual(unlocked.availableEngineModes, ['solo', 'acp_native', 'acp_bridge'])
  assert.equal(unlocked.eligibleAccountCount, 1)
  assert.equal(unlocked.signedInAccountCount, 2)
})

test('classifyAcpError isolates CLI plan requirement from auth, quota, rate limit, and context errors', () => {
  const planErr = classifyAcpError({
    code: -32603,
    message: 'Internal error',
    data: { message: '会员可使用 CLI 功能，请升级权益 (https://www.trae.cn/pricing?utm_source=traecli&utm_content=login_blocked)' },
  })
  assert.equal(planErr.code, ACP_PLAN_REQUIRED_CODE)
  assert.equal(planErr.kind, 'plan_required')
  assert.equal(planErr.accountFailover, true)

  const nestedRpcPlanErr = classifyAcpError(Object.assign(new Error('session/prompt: Internal error'), {
    rpc: {
      code: -32603,
      message: 'Internal error',
      data: { message: '会员可使用 CLI 功能，请升级权益 (https://www.trae.cn/pricing?utm_source=traecli&utm_content=login_blocked)' },
    },
  }))
  assert.equal(nestedRpcPlanErr.code, ACP_PLAN_REQUIRED_CODE)
  assert.equal(nestedRpcPlanErr.kind, 'plan_required')
  assert.equal(nestedRpcPlanErr.accountFailover, true)

  const nestedAuthErr = classifyAcpError(Object.assign(new Error('session/new: auth failed'), {
    rpc: { code: -32000, message: 'auth failed' },
  }))
  assert.equal(nestedAuthErr.code, 'AUTH')
  assert.equal(nestedAuthErr.kind, 'auth')

  const authErr = classifyAcpError({ code: -32000, message: 'Authentication required' })
  assert.equal(authErr.code, 'AUTH')
  assert.equal(authErr.kind, 'auth')

  const quotaErr = classifyAcpError(new Error("You don't have enough credits to complete this request"))
  assert.equal(quotaErr.kind, 'hard_credit')

  const rateErr = classifyAcpError(new Error('rate_limit_exceeded'))
  assert.equal(rateErr.kind, 'soft_rate')

  const ctxErr = classifyAcpError(new Error('context_window_exceeded'))
  assert.equal(ctxErr.kind, 'context')
})
