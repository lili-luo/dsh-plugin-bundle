/**
 * Automatic TRAE account plan detection and fail-closed ACP eligibility gate.
 *
 * Primary source: `GET /trae/api/v2/pay/ide_user_pay_status` (the exact endpoint
 * used by official `traecli` to read `user_pay_identity` and `user_pay_identity_str`).
 * Secondary source & expiry enrichment: subscription entries extracted from
 * `POST /trae/api/v2/pay/web_user_ent_usage` (`product_extra.subscription_extra`).
 * Enterprise accounts are additionally identified via `GetUserInfo.EnterpriseID`.
 *
 * Fail-closed invariant: ACP is unlocked ONLY when at least one enabled signed-in
 * account is positively verified as Lite / Pro / Pro+ / Ultra / Express / Enterprise
 * AND the local `traecli` binary is available. Free, Trial, expired, or unverified
 * (`unknown`) accounts never unlock ACP.
 * @module dsh-llm-trae/entitlement
 */

import type { StoredTraeCredential } from './auth.ts'
import type { EngineMode } from './config.ts'
import { parseSubscriptionPack, type TraeSubscriptionPack } from './credits.ts'
import { EP_ENT_USAGE, EP_PAY_STATUS, TRAE_UG_HOST, ugHeaders } from './protocol.ts'

/** Normalized TRAE subscription plan tier. */
export type TraePlanTier =
  | 'free'
  | 'lite'
  | 'pro'
  | 'pro_plus'
  | 'ultra'
  | 'trial'
  | 'express'
  | 'enterprise'
  | 'unknown'

/** Lifecycle status of the detected subscription plan. */
export type TraePlanStatus = 'active' | 'expired' | 'inactive' | 'unknown'

/** Per-account ACP eligibility verdict. */
export type AcpEligibility = 'allowed' | 'denied' | 'unknown'

/** Pool-level ACP gate state exposed to Settings UI and runtime routing. */
export type AcpGateState =
  | 'unlocked'
  | 'locked_free_only'
  | 'locked_no_account'
  | 'locked_unknown_plan'
  | 'locked_missing_cli'

/** Cached plan and ACP eligibility snapshot for one TRAE account. */
export interface TraeAccountEntitlement {
  accountId: string
  uid: string
  plan: TraePlanTier
  planLabel: string
  payIdentity?: number
  payIdentityStr?: string
  status: TraePlanStatus
  /** Paid subscription validity deadline in epoch milliseconds (never token or check-in expiry). */
  validUntil?: number
  acpEligibility: AcpEligibility
  /** Convenience boolean: strictly `acpEligibility === 'allowed'`. */
  acpAllowed: boolean
  source: 'pay_status' | 'ent_usage' | 'enterprise' | 'runtime_rejection' | 'none'
  checkedAt: number
  stale: boolean
  reason?: string
}

/** Pool-level ACP auto-gating evaluation result. */
export interface AcpGateStatus {
  unlocked: boolean
  effectiveEngineMode: EngineMode
  configuredEngineMode: EngineMode
  availableEngineModes: EngineMode[]
  eligibleAccountCount: number
  signedInAccountCount: number
  gateState: AcpGateState
  reason?: string
  cliFound: boolean
  cliPath?: string
  cliVersion?: string
  cliSource?: string
}

const CACHE_TTL_MS = 120_000

const PLAN_LABELS: Readonly<Record<TraePlanTier, string>> = {
  free: 'Free',
  lite: 'Lite',
  pro: 'Pro',
  pro_plus: 'Pro+',
  ultra: 'Ultra',
  trial: 'Trial',
  express: 'Express',
  enterprise: 'Enterprise',
  unknown: '未知',
}

const PAID_TIERS: ReadonlySet<TraePlanTier> = new Set([
  'lite',
  'pro',
  'pro_plus',
  'ultra',
  'express',
  'enterprise',
])

/** Map a normalized {@link TraePlanTier} to its display label. */
export function planLabelForTier(tier: TraePlanTier): string {
  return PLAN_LABELS[tier]
}

/** Whether a plan tier qualifies for official TRAE CLI (ACP). */
export function isPaidAcpTier(tier: TraePlanTier): boolean {
  return PAID_TIERS.has(tier)
}

function normalizePlanFromString(raw: string): TraePlanTier | undefined {
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (cleaned === '') return undefined
  if (cleaned === 'free' || cleaned === '免费' || cleaned === '免费版' || cleaned === 'free_plan') return 'free'
  if (cleaned === 'lite' || cleaned === '会员_lite' || cleaned === 'pro_lite') return 'lite'
  if (cleaned === 'pro+' || cleaned === 'pro_plus' || cleaned === 'proplus' || cleaned === 'pro_+' || cleaned === '会员_pro+') return 'pro_plus'
  if (cleaned === 'pro' || cleaned === '会员_pro') return 'pro'
  if (cleaned === 'ultra' || cleaned === '会员_ultra') return 'ultra'
  if (cleaned === 'enterprise' || cleaned === '企业版' || cleaned === 'tob' || cleaned === 'team') return 'enterprise'
  if (cleaned === 'express') return 'express'
  if (cleaned === 'trial' || cleaned === '试用' || cleaned === '体验版') return 'trial'
  return undefined
}

/**
 * Numeric `user_pay_identity` mapping corroborated by `ide_user_pay_status`
 * (`0` = Free) and `traecli` model access `allowed_identities: [5, 1, 2, 3, 100]`.
 */
function normalizePlanFromIdentityCode(code: number): TraePlanTier | undefined {
  switch (code) {
    case 0: return 'free'
    case 1: return 'pro'
    case 2: return 'pro_plus'
    case 3: return 'ultra'
    case 5: return 'lite'
    case 100: return 'enterprise'
    default: return undefined
  }
}

/**
 * Numeric `entitlement_base_info.product_type` mapping for subscription packs
 * in `web_user_ent_usage` / `ide_user_ent_usage`.
 */
function normalizePlanFromProductType(productType: number): TraePlanTier | undefined {
  switch (productType) {
    case 0: return 'free'
    case 1: return 'pro'
    case 4:
    case 5: return 'pro_plus'
    case 6: return 'ultra'
    case 8: return 'lite'
    case 9: return 'trial'
    default: return undefined
  }
}

function packExpiryMs(pack: TraeSubscriptionPack): number | undefined {
  const sec = pack.yearlyExpireTimeSec > 0
    ? pack.yearlyExpireTimeSec
    : (pack.expireTimeSec > 0 ? pack.expireTimeSec : pack.endTimeSec)
  return sec > 0 ? sec * 1000 : undefined
}

function isPackActive(pack: TraeSubscriptionPack, nowMs: number): boolean {
  if (pack.status === 2 || pack.status === 3 || pack.status < 0) return false
  const expMs = packExpiryMs(pack)
  if (expMs !== undefined && expMs <= nowMs) return false
  return pack.status === 1 || pack.status === 0
}

function classifySubscriptionPack(pack: TraeSubscriptionPack): TraePlanTier | undefined {
  const byDesc = normalizePlanFromString(pack.displayDesc)
  if (byDesc !== undefined) return byDesc
  const idLower = pack.entitlementId.toLowerCase()
  if (idLower.startsWith('free_')) return 'free'
  if (idLower.startsWith('lite_')) return 'lite'
  if (idLower.startsWith('pro_plus_') || idLower.startsWith('proplus_')) return 'pro_plus'
  if (idLower.startsWith('pro_')) return 'pro'
  if (idLower.startsWith('ultra_')) return 'ultra'
  if (idLower.startsWith('trial_')) return 'trial'
  const byType = normalizePlanFromProductType(pack.productType)
  if (byType !== undefined) return byType
  if (pack.chargeAmount > 0 && pack.productType > 0) return 'pro'
  return undefined
}

const TIER_RANK: Readonly<Record<TraePlanTier, number>> = {
  unknown: 0,
  free: 1,
  trial: 2,
  lite: 3,
  express: 4,
  pro: 5,
  pro_plus: 6,
  ultra: 7,
  enterprise: 8,
}

/**
 * Inspect raw subscription packs (from `web_user_ent_usage`) to infer active plan
 * tier and paid subscription validity deadline.
 * @param packs - raw subscription packs retained before zero-credit filtering.
 * @param nowMs - reference timestamp in ms.
 * @returns detected tier, status, and optional paid `validUntil` epoch ms.
 */
export function parseEntitlementFromSubscriptionPacks(
  packs: readonly TraeSubscriptionPack[],
  nowMs: number = Date.now(),
): { plan: TraePlanTier; status: TraePlanStatus; validUntil?: number; hasActivePaid: boolean } {
  let bestActiveTier: TraePlanTier = 'unknown'
  let bestPaidValidUntil: number | undefined
  let sawExpiredPaid = false
  let hasActivePaid = false

  for (const pack of packs) {
    const tier = classifySubscriptionPack(pack)
    if (tier === undefined || tier === 'unknown') continue
    const active = isPackActive(pack, nowMs)
    const expMs = packExpiryMs(pack)
    if (active) {
      if (TIER_RANK[tier] > TIER_RANK[bestActiveTier]) {
        bestActiveTier = tier
      }
      if (isPaidAcpTier(tier)) {
        hasActivePaid = true
        if (expMs !== undefined && (bestPaidValidUntil === undefined || expMs > bestPaidValidUntil)) {
          bestPaidValidUntil = expMs
        }
      }
    } else if (isPaidAcpTier(tier)) {
      sawExpiredPaid = true
    }
  }

  if (bestActiveTier !== 'unknown') {
    return {
      plan: bestActiveTier,
      status: 'active',
      ...(bestPaidValidUntil === undefined ? {} : { validUntil: bestPaidValidUntil }),
      hasActivePaid,
    }
  }
  if (sawExpiredPaid) {
    return { plan: 'free', status: 'expired', hasActivePaid: false }
  }
  return { plan: 'unknown', status: 'unknown', hasActivePaid: false }
}

/**
 * Parse a `GET /trae/api/v2/pay/ide_user_pay_status` JSON payload into a
 * normalized {@link TraeAccountEntitlement}.
 */
export function parsePayStatusPayload(
  accountId: string,
  uid: string,
  payload: unknown,
  options: { subscriptionPacks?: readonly TraeSubscriptionPack[]; nowMs?: number } = {},
): TraeAccountEntitlement {
  const nowMs = options.nowMs ?? Date.now()
  const rec = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {}
  const rawIdentity = typeof rec.user_pay_identity === 'number' && Number.isFinite(rec.user_pay_identity)
    ? Math.trunc(rec.user_pay_identity)
    : undefined
  const rawIdentityStr = typeof rec.user_pay_identity_str === 'string' && rec.user_pay_identity_str.trim() !== ''
    ? rec.user_pay_identity_str.trim()
    : undefined

  const packSummary = options.subscriptionPacks !== undefined && options.subscriptionPacks.length > 0
    ? parseEntitlementFromSubscriptionPacks(options.subscriptionPacks, nowMs)
    : undefined

  let tier: TraePlanTier = 'unknown'
  if (rawIdentityStr !== undefined) {
    tier = normalizePlanFromString(rawIdentityStr) ?? 'unknown'
  }
  if (tier === 'unknown' && rawIdentity !== undefined) {
    tier = normalizePlanFromIdentityCode(rawIdentity) ?? 'unknown'
  }
  // If pay_status returned an unrecognized positive identity, accept a corroborated active paid subscription pack.
  if (tier === 'unknown' && rawIdentity !== undefined && rawIdentity > 0 && packSummary?.hasActivePaid) {
    tier = packSummary.plan
  }

  const validUntil = packSummary?.validUntil
  let status: TraePlanStatus = tier === 'unknown' ? 'unknown' : 'active'
  let acpEligibility: AcpEligibility
  let reason: string | undefined

  if (tier === 'free') {
    acpEligibility = 'denied'
    reason = '当前账号为免费版（Free），TRAE CLI (ACP) 需 Lite 及以上会员或企业版'
  } else if (tier === 'trial') {
    acpEligibility = 'denied'
    reason = '当前账号为试用版（Trial），TRAE CLI (ACP) 需 Lite 及以上正式会员或企业版'
  } else if (isPaidAcpTier(tier)) {
    acpEligibility = 'allowed'
    if (validUntil !== undefined && validUntil <= nowMs) {
      status = 'expired'
      acpEligibility = 'denied'
      reason = `${planLabelForTier(tier)} 会员已到期，请续费后刷新以恢复 TRAE CLI (ACP)`
    }
  } else {
    acpEligibility = 'unknown'
    reason = rawIdentityStr !== undefined || rawIdentity !== undefined
      ? `未能识别的套餐标识（${rawIdentityStr ?? String(rawIdentity)}），保守关闭 ACP`
      : '未能从上游响应读取套餐信息，保守关闭 ACP'
  }

  return {
    accountId,
    uid,
    plan: tier,
    planLabel: rawIdentityStr !== undefined && tier === 'unknown' ? rawIdentityStr : planLabelForTier(tier),
    ...(rawIdentity === undefined ? {} : { payIdentity: rawIdentity }),
    ...(rawIdentityStr === undefined ? {} : { payIdentityStr: rawIdentityStr }),
    status,
    ...(validUntil === undefined ? {} : { validUntil }),
    acpEligibility,
    acpAllowed: acpEligibility === 'allowed',
    source: rawIdentity !== undefined || rawIdentityStr !== undefined ? 'pay_status' : 'none',
    checkedAt: nowMs,
    stale: false,
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * Evaluate pool-level ACP availability from all accounts' plan verdicts and local CLI probe.
 * Fail-closed: unlocks ACP only when at least one enabled signed-in account has
 * `entitlement.acpAllowed === true` AND `cli.found === true`.
 */
export function evaluateAcpGate(input: {
  configuredEngineMode: EngineMode
  accounts: ReadonlyArray<{
    id: string
    enabled: boolean
    signedIn: boolean
    entitlement?: TraeAccountEntitlement
  }>
  cli: {
    found: boolean
    path?: string
    version?: string
    source?: string
  }
}): AcpGateStatus {
  const activeSignedIn = input.accounts.filter(acc => acc.enabled && acc.signedIn)
  const signedInAccountCount = activeSignedIn.length
  const eligibleAccounts = activeSignedIn.filter(acc => acc.entitlement?.acpAllowed === true)
  const eligibleAccountCount = eligibleAccounts.length

  const cliMeta = {
    cliFound: input.cli.found,
    ...(input.cli.path === undefined ? {} : { cliPath: input.cli.path }),
    ...(input.cli.version === undefined ? {} : { cliVersion: input.cli.version }),
    ...(input.cli.source === undefined ? {} : { cliSource: input.cli.source }),
  }

  if (signedInAccountCount === 0) {
    return {
      unlocked: false,
      effectiveEngineMode: 'solo',
      configuredEngineMode: input.configuredEngineMode,
      availableEngineModes: ['solo'],
      eligibleAccountCount: 0,
      signedInAccountCount: 0,
      gateState: 'locked_no_account',
      reason: '尚未登录启用任何 TRAE 账号，登录后将自动检测套餐并决定是否开放 ACP',
      ...cliMeta,
    }
  }

  if (eligibleAccountCount === 0) {
    const deniedAccounts = activeSignedIn.filter(acc => acc.entitlement?.acpEligibility === 'denied')
    const hasDenied = deniedAccounts.length > 0
    if (hasDenied) {
      const tiers = [...new Set(deniedAccounts.map(acc => acc.entitlement?.planLabel || 'Free'))].join(' / ')
      return {
        unlocked: false,
        effectiveEngineMode: 'solo',
        configuredEngineMode: input.configuredEngineMode,
        availableEngineModes: ['solo'],
        eligibleAccountCount: 0,
        signedInAccountCount,
        gateState: 'locked_free_only',
        reason: `当前已启用账号均为 ${tiers}，TRAE CLI (ACP) 需 Lite 及以上会员或企业版；升级并刷新后将自动开放`,
        ...cliMeta,
      }
    }
    return {
      unlocked: false,
      effectiveEngineMode: 'solo',
      configuredEngineMode: input.configuredEngineMode,
      availableEngineModes: ['solo'],
      eligibleAccountCount: 0,
      signedInAccountCount,
      gateState: 'locked_unknown_plan',
      reason: '尚未完成账号套餐检测或检测失败，ACP 已保守锁定；请点击刷新重试',
      ...cliMeta,
    }
  }

  if (!input.cli.found) {
    return {
      unlocked: false,
      effectiveEngineMode: 'solo',
      configuredEngineMode: input.configuredEngineMode,
      availableEngineModes: ['solo'],
      eligibleAccountCount,
      signedInAccountCount,
      gateState: 'locked_missing_cli',
      reason: `已检测到 ${String(eligibleAccountCount)} 个支持 ACP 的付费/企业账号，但本机未找到 traecli；安装后刷新即可启用`,
      ...cliMeta,
    }
  }

  return {
    unlocked: true,
    effectiveEngineMode: input.configuredEngineMode,
    configuredEngineMode: input.configuredEngineMode,
    availableEngineModes: ['solo', 'acp_native', 'acp_bridge'],
    eligibleAccountCount,
    signedInAccountCount,
    gateState: 'unlocked',
    ...cliMeta,
  }
}

/** Reads, caches (120s TTL, UID-bound), and enforces runtime backstops for per-account TRAE plans. */
export class TraeEntitlementReader {
  private readonly ugHost: string
  private readonly fetchImpl: typeof fetch
  private readonly cache = new Map<string, TraeAccountEntitlement>()
  private readonly inFlight = new Map<string, Promise<TraeAccountEntitlement>>()

  constructor(options: { ugHost?: string; fetchImpl?: typeof fetch } = {}) {
    this.ugHost = (options.ugHost ?? TRAE_UG_HOST).replace(/\/$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /**
   * Peek cached entitlement without performing network I/O.
   * When `uid` is provided and differs from the cached entry's `uid`, returns
   * `undefined` so re-logging another user into the same account slot never
   * inherits the previous user's plan verdict.
   */
  peek(accountId: string, uid?: string): TraeAccountEntitlement | undefined {
    const cached = this.cache.get(accountId)
    if (cached === undefined) return undefined
    if (uid !== undefined && uid !== '' && cached.uid !== '' && cached.uid !== uid) {
      this.cache.delete(accountId)
      return undefined
    }
    return cached
  }

  /** Remove cached entitlement for a deleted or re-bound account. */
  clear(accountId: string): void {
    this.cache.delete(accountId)
  }

  /**
   * Runtime backstop: pin an account as ACP-ineligible after `traecli` rejects
   * a turn with `ACP_PLAN_REQUIRED` (`会员可使用 CLI 功能` / `code=1005`).
   * Preserved across ordinary cache reads until an explicit `read(..., { force: true })`
   * confirms a paid or enterprise plan.
   */
  markRuntimeAcpDenied(accountId: string, uid: string, reason: string): TraeAccountEntitlement {
    const prev = this.peek(accountId, uid)
    const denied: TraeAccountEntitlement = {
      accountId,
      uid,
      plan: prev !== undefined && !isPaidAcpTier(prev.plan) ? prev.plan : 'free',
      planLabel: prev !== undefined && !isPaidAcpTier(prev.plan) ? prev.planLabel : 'Free',
      ...(prev?.payIdentity === undefined ? {} : { payIdentity: prev.payIdentity }),
      ...(prev?.payIdentityStr === undefined ? {} : { payIdentityStr: prev.payIdentityStr }),
      status: prev?.status ?? 'active',
      acpEligibility: 'denied',
      acpAllowed: false,
      source: 'runtime_rejection',
      checkedAt: Date.now(),
      stale: false,
      reason: reason.trim() || 'TRAE CLI 运行时提示需要会员权益方可使用',
    }
    this.cache.set(accountId, denied)
    return denied
  }

  /**
   * Detect or return cached plan & ACP eligibility for `accountId`.
   * @param accountId - pool account id.
   * @param cred - stored TRAE credential (checked for `enterpriseId` and `uid`).
   * @param options - force refresh and optional subscription packs already fetched by `TraeCreditsReader`.
   */
  async read(
    accountId: string,
    cred: Pick<StoredTraeCredential, 'accessToken' | 'uid' | 'deviceId' | 'machineId' | 'enterpriseId'>,
    options: { force?: boolean; subscriptionPacks?: readonly TraeSubscriptionPack[] } = {},
  ): Promise<TraeAccountEntitlement> {
    const existing = this.peek(accountId, cred.uid)
    if (
      !options.force &&
      existing !== undefined &&
      !existing.stale &&
      (existing.source === 'runtime_rejection' || Date.now() - existing.checkedAt < CACHE_TTL_MS)
    ) {
      return existing
    }

    const pending = this.inFlight.get(accountId)
    if (pending !== undefined && !options.force) {
      return await pending
    }

    const work = this.fetchNow(accountId, cred, existing, options.subscriptionPacks).finally(() => {
      if (this.inFlight.get(accountId) === work) this.inFlight.delete(accountId)
    })
    this.inFlight.set(accountId, work)
    return await work
  }

  private async fetchNow(
    accountId: string,
    cred: Pick<StoredTraeCredential, 'accessToken' | 'uid' | 'deviceId' | 'machineId' | 'enterpriseId'>,
    previous: TraeAccountEntitlement | undefined,
    subscriptionPacks?: readonly TraeSubscriptionPack[],
  ): Promise<TraeAccountEntitlement> {
    const nowMs = Date.now()

    if (cred.enterpriseId.trim() !== '') {
      const ent: TraeAccountEntitlement = {
        accountId,
        uid: cred.uid,
        plan: 'enterprise',
        planLabel: 'Enterprise',
        status: 'active',
        acpEligibility: 'allowed',
        acpAllowed: true,
        source: 'enterprise',
        checkedAt: nowMs,
        stale: false,
      }
      this.cache.set(accountId, ent)
      return ent
    }

    let primaryError: string | undefined
    try {
      const res = await this.fetchImpl(`${this.ugHost}${EP_PAY_STATUS}`, {
        method: 'GET',
        headers: ugHeaders(cred),
      })
      const text = await res.text()
      if (!res.ok) {
        throw new Error(`HTTP ${String(res.status)}: ${text.slice(0, 140)}`)
      }
      const parsed = parsePayStatusPayload(accountId, cred.uid, JSON.parse(text) as unknown, {
        ...(subscriptionPacks === undefined ? {} : { subscriptionPacks }),
        nowMs,
      })
      this.cache.set(accountId, parsed)
      return parsed
    } catch (error) {
      primaryError = error instanceof Error ? error.message : String(error)
    }

    // Secondary fallback: inspect subscription packs (either passed in from credits fetch or queried directly).
    try {
      const packs = subscriptionPacks ?? await this.fetchSubscriptionPacks(cred)
      if (packs.length > 0) {
        const summary = parseEntitlementFromSubscriptionPacks(packs, nowMs)
        if (summary.plan !== 'unknown') {
          const allowed = isPaidAcpTier(summary.plan) && summary.status === 'active'
          const reason = allowed
            ? undefined
            : (summary.status === 'expired'
              ? '订阅套餐已到期，TRAE CLI (ACP) 已自动关闭'
              : `当前账号为 ${planLabelForTier(summary.plan)}，TRAE CLI (ACP) 需 Lite 及以上会员或企业版`)
          const fallback: TraeAccountEntitlement = {
            accountId,
            uid: cred.uid,
            plan: summary.plan,
            planLabel: planLabelForTier(summary.plan),
            status: summary.status,
            ...(summary.validUntil === undefined ? {} : { validUntil: summary.validUntil }),
            acpEligibility: allowed ? 'allowed' : 'denied',
            acpAllowed: allowed,
            source: 'ent_usage',
            checkedAt: nowMs,
            stale: false,
            ...(reason === undefined ? {} : { reason }),
          }
          this.cache.set(accountId, fallback)
          return fallback
        }
      }
    } catch {
      // Keep primaryError below.
    }

    if (previous !== undefined && previous.plan !== 'unknown') {
      const staleSnapshot: TraeAccountEntitlement = {
        ...previous,
        stale: true,
        ...(primaryError === undefined ? {} : { reason: previous.reason ?? `套餐刷新失败（保留上次结果）：${primaryError}` }),
      }
      this.cache.set(accountId, staleSnapshot)
      return staleSnapshot
    }

    const unknownSnapshot: TraeAccountEntitlement = {
      accountId,
      uid: cred.uid,
      plan: 'unknown',
      planLabel: '未知',
      status: 'unknown',
      acpEligibility: 'unknown',
      acpAllowed: false,
      source: 'none',
      checkedAt: nowMs,
      stale: false,
      reason: primaryError === undefined
        ? '无法确认账号套餐，ACP 已保守关闭'
        : `套餐检测失败（${primaryError}），ACP 已保守关闭`,
    }
    this.cache.set(accountId, unknownSnapshot)
    return unknownSnapshot
  }

  private async fetchSubscriptionPacks(
    cred: Pick<StoredTraeCredential, 'accessToken' | 'uid' | 'deviceId' | 'machineId'>,
  ): Promise<TraeSubscriptionPack[]> {
    const res = await this.fetchImpl(`${this.ugHost}${EP_ENT_USAGE}`, {
      method: 'POST',
      headers: ugHeaders(cred),
      body: JSON.stringify({ require_usage: true }),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
    const data = JSON.parse(text) as { user_entitlement_pack_list?: unknown }
    const rawList = Array.isArray(data.user_entitlement_pack_list) ? data.user_entitlement_pack_list : []
    const packs: TraeSubscriptionPack[] = []
    for (const item of rawList) {
      const parsed = parseSubscriptionPack(item)
      if (parsed !== undefined) packs.push(parsed)
    }
    return packs
  }
}
