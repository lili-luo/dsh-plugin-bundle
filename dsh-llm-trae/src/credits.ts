/**
 * TRAE CN credits balance and package expiry reader (`web_user_ent_usage`).
 * @module dsh-llm-trae/credits
 */

import { EP_ENT_USAGE, TRAE_UG_HOST, ugHeaders, type TraeHeaderCredential } from './protocol.ts'

/** One TRAE entitlement credit package. */
export interface TraeCreditPackage {
  key: string
  name: string
  total: number
  used: number
  remain: number
  usable: boolean
  /** ISO-8601 timestamp in UTC+8 (`+08:00`) when expiring, or empty if perpetual. */
  expireAt: string
  expireMs: number
  /**
   * How many upstream packages this row stands for. TRAE issues a fresh
   * `每日签到` pack per check-in, so one display row can cover several packs.
   */
  count?: number
  /** Whether the underlying packs expire on different days (shown as a range). */
  expiresSpan?: boolean
  /** Earliest expiry among the merged packs, when `expiresSpan` is set. */
  earliestExpireAt?: string
  /** Latest expiry among the merged packs, when `expiresSpan` is set. */
  latestExpireAt?: string
}

/** Raw subscription entitlement entry parsed from `web_user_ent_usage`. */
export interface TraeSubscriptionPack {
  entitlementId: string
  productId: number
  productType: number
  displayDesc: string
  status: number
  chargeAmount: number
  startTimeSec: number
  endTimeSec: number
  expireTimeSec: number
  yearlyExpireTimeSec: number
  nextBillingTimeSec: number
  periodType?: number
}

/** Cached credits snapshot for one TRAE account. */
export interface TraeAccountCredits {
  accountId: string
  accountLabel: string
  status: 'ok' | 'error'
  usable: number
  unusable: number
  packages: TraeCreditPackage[]
  /** Subscription-tier rows retained before zero-credit filtering, used for plan detection. */
  subscriptionPacks?: TraeSubscriptionPack[]
  soonestExpireAt?: string
  expiringCredits: number
  fetchedAt: number
  stale: boolean
  error?: string
}

/**
 * Parse a raw `user_entitlement_pack_list` entry into a {@link TraeSubscriptionPack}
 * when it carries subscription metadata (`product_extra.subscription_extra`) or a
 * non-package subscription `product_type`.
 * @param raw - raw entitlement list item from `web_user_ent_usage` or `ide_user_ent_usage`.
 * @returns parsed subscription pack or undefined for ordinary credit packs.
 */
export function parseSubscriptionPack(raw: unknown): TraeSubscriptionPack | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  const base = typeof rec.entitlement_base_info === 'object' && rec.entitlement_base_info !== null
    ? rec.entitlement_base_info as Record<string, unknown>
    : {}
  const productExtra = typeof base.product_extra === 'object' && base.product_extra !== null
    ? base.product_extra as Record<string, unknown>
    : {}
  const subExtra = typeof productExtra.subscription_extra === 'object' && productExtra.subscription_extra !== null
    ? productExtra.subscription_extra as Record<string, unknown>
    : undefined
  const productType = typeof base.product_type === 'number' && Number.isFinite(base.product_type)
    ? Math.trunc(base.product_type)
    : -1
  // Credit packs (monthly bonus, daily check-in, top-up) carry `package_extra` and `product_type === 2`.
  if (subExtra === undefined && (productType < 0 || productType === 2)) return undefined

  const entitlementId = typeof base.entitlement_id === 'string' ? base.entitlement_id : ''
  const productId = typeof base.product_id === 'number' && Number.isFinite(base.product_id) ? Math.trunc(base.product_id) : 0
  const displayDesc = typeof rec.display_desc === 'string'
    ? rec.display_desc.trim()
    : (typeof rec.group_name === 'string' ? rec.group_name.trim() : '')
  const status = typeof rec.status === 'number' && Number.isFinite(rec.status) ? Math.trunc(rec.status) : 0
  const chargeAmount = typeof base.charge_amount === 'number' && Number.isFinite(base.charge_amount) ? base.charge_amount : 0
  const startTimeSec = typeof base.start_time === 'number' && Number.isFinite(base.start_time) ? Math.trunc(base.start_time) : 0
  const endTimeSec = typeof base.end_time === 'number' && Number.isFinite(base.end_time) ? Math.trunc(base.end_time) : 0
  const expireTimeSec = typeof rec.expire_time === 'number' && Number.isFinite(rec.expire_time) ? Math.trunc(rec.expire_time) : 0
  const yearlyExpireTimeSec = typeof rec.yearly_expire_time === 'number' && Number.isFinite(rec.yearly_expire_time) ? Math.trunc(rec.yearly_expire_time) : 0
  const nextBillingTimeSec = typeof rec.next_billing_time === 'number' && Number.isFinite(rec.next_billing_time) ? Math.trunc(rec.next_billing_time) : 0
  const periodType = subExtra !== undefined && typeof subExtra.period_type === 'number' && Number.isFinite(subExtra.period_type)
    ? Math.trunc(subExtra.period_type)
    : undefined

  return {
    entitlementId,
    productId,
    productType: productType >= 0 ? productType : 0,
    displayDesc,
    status,
    chargeAmount,
    startTimeSec,
    endTimeSec,
    expireTimeSec,
    yearlyExpireTimeSec,
    nextBillingTimeSec,
    ...(periodType === undefined ? {} : { periodType }),
  }
}

/** Cache lifetime for a credits snapshot. */
const CACHE_TTL_MS = 120_000

/**
 * Collapse repeated upstream packs into one display row per name.
 *
 * TRAE hands out a separate `每日签到` pack for every check-in (with its own
 * expiry), so a week of check-ins arrives as five identically named packs and a
 * naive per-pack listing shows the same label five times. Merge packs that share
 * a name and the same usability into one row: credits sum, and when the expiries
 * differ the row reports the earliest one plus a count so nothing is hidden.
 * @param packages - packs as parsed from `web_user_ent_usage`.
 * @returns display rows, preserving first-seen order.
 */
export function mergeCreditPackages(packages: readonly TraeCreditPackage[]): TraeCreditPackage[] {
  const order: string[] = []
  const groups = new Map<string, TraeCreditPackage[]>()
  for (const pkg of packages) {
    const groupKey = `${pkg.name}\u0000${pkg.usable ? '1' : '0'}`
    const bucket = groups.get(groupKey)
    if (bucket === undefined) {
      groups.set(groupKey, [pkg])
      order.push(groupKey)
    } else {
      bucket.push(pkg)
    }
  }
  const out: TraeCreditPackage[] = []
  for (const groupKey of order) {
    const bucket = groups.get(groupKey)!
    if (bucket.length === 1) {
      out.push(bucket[0]!)
      continue
    }
    const head = bucket[0]!
    let total = 0
    let used = 0
    let remain = 0
    let expireMs = Number.POSITIVE_INFINITY
    let latestMs = 0
    let latestExpireAt = ''
    let earliestExpireAt = ''
    for (const pkg of bucket) {
      total += pkg.total
      used += pkg.used
      remain += pkg.remain
      if (pkg.expireMs > 0) {
        if (pkg.expireMs < expireMs) {
          expireMs = pkg.expireMs
          earliestExpireAt = pkg.expireAt
        }
        if (pkg.expireMs > latestMs) {
          latestMs = pkg.expireMs
          latestExpireAt = pkg.expireAt
        }
      }
    }
    // Distinct expiry days across the bucket, not distinct timestamps: TRAE
    // re-stamps the same day's pack with a slightly different second.
    const days = new Set(bucket.filter(p => p.expireMs > 0).map(p => p.expireAt.slice(0, 10)))
    const differingExpiry = days.size > 1
    out.push({
      key: head.key,
      name: head.name,
      total: Math.round(total * 100) / 100,
      used: Math.round(used * 100) / 100,
      remain: Math.round(remain * 100) / 100,
      usable: head.usable,
      // `expireAt` is the earliest expiry: the credits that run out first are
      // the ones the scheduling policy actually has to spend first.
      expireAt: earliestExpireAt,
      expireMs: Number.isFinite(expireMs) ? expireMs : 0,
      count: bucket.length,
      ...(differingExpiry ? { expiresSpan: true, earliestExpireAt, latestExpireAt } : {}),
    })
  }
  return out
}

function formatBeijingIso(sec: number): { iso: string; ms: number } {
  if (!Number.isFinite(sec) || sec <= 0) return { iso: '', ms: 0 }
  const ms = Math.trunc(sec) * 1000
  const bj = new Date(ms + 8 * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const iso = `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}T${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}+08:00`
  return { iso, ms }
}

/** Reads and caches per-account TRAE entitlement packages with 120s TTL and in-flight coalescing. */
export class TraeCreditsReader {
  private readonly ugHost: string
  private readonly fetchImpl: typeof fetch
  private readonly cache = new Map<string, TraeAccountCredits>()
  private readonly inFlight = new Map<string, Promise<TraeAccountCredits>>()

  constructor(options: { ugHost?: string; fetchImpl?: typeof fetch } = {}) {
    this.ugHost = (options.ugHost ?? TRAE_UG_HOST).replace(/\/$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /** Return cached snapshot if available without triggering network I/O. */
  peek(accountId: string, horizonDays = 30): TraeAccountCredits | undefined {
    const cached = this.cache.get(accountId)
    if (cached === undefined) return undefined
    return this.withHorizon(cached, horizonDays)
  }

  /** Read account credits, hitting cache unless `force` is true or TTL expired. */
  async read(
    accountId: string,
    accountLabel: string,
    cred: TraeHeaderCredential,
    options: { force?: boolean; horizonDays?: number } = {},
  ): Promise<TraeAccountCredits> {
    const horizonDays = options.horizonDays ?? 30
    const existing = this.cache.get(accountId)
    if (!options.force && existing !== undefined && Date.now() - existing.fetchedAt < CACHE_TTL_MS && !existing.stale) {
      return this.withHorizon(existing, horizonDays)
    }

    const pending = this.inFlight.get(accountId)
    if (pending !== undefined) {
      return this.withHorizon(await pending, horizonDays)
    }

    const work = this.fetchNow(accountId, accountLabel, cred, existing).finally(() => {
      this.inFlight.delete(accountId)
    })
    this.inFlight.set(accountId, work)
    return this.withHorizon(await work, horizonDays)
  }

  private withHorizon(snapshot: TraeAccountCredits, horizonDays: number): TraeAccountCredits {
    if (snapshot.status !== 'ok') return snapshot
    const cutoff = Date.now() + horizonDays * 86_400_000
    let expiringCredits = 0
    let soonestMs = Number.POSITIVE_INFINITY
    let soonestExpireAt: string | undefined
    for (const pkg of snapshot.packages) {
      if (!pkg.usable || pkg.remain <= 0 || pkg.expireMs <= 0) continue
      if (pkg.expireMs <= cutoff) expiringCredits += pkg.remain
      if (pkg.expireMs < soonestMs) {
        soonestMs = pkg.expireMs
        soonestExpireAt = pkg.expireAt
      }
    }
    return {
      ...snapshot,
      expiringCredits,
      ...(soonestExpireAt === undefined ? {} : { soonestExpireAt }),
    }
  }

  private async fetchNow(
    accountId: string,
    accountLabel: string,
    cred: TraeHeaderCredential,
    previous: TraeAccountCredits | undefined,
  ): Promise<TraeAccountCredits> {
    try {
      const response = await this.fetchImpl(`${this.ugHost}${EP_ENT_USAGE}`, {
        method: 'POST',
        headers: ugHeaders(cred),
        body: JSON.stringify({ require_usage: true }),
      })
      const text = await response.text()
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}: ${text.slice(0, 140)}`)
      }
      const data = JSON.parse(text) as { user_entitlement_pack_list?: unknown }
      const rawList = Array.isArray(data.user_entitlement_pack_list) ? data.user_entitlement_pack_list : []
      const packages: TraeCreditPackage[] = []
      const subscriptionPacks: TraeSubscriptionPack[] = []
      let usable = 0
      let unusable = 0

      for (const raw of rawList) {
        if (typeof raw !== 'object' || raw === null) continue
        const subPack = parseSubscriptionPack(raw)
        if (subPack !== undefined) subscriptionPacks.push(subPack)
        const rec = raw as Record<string, unknown>
        const base = typeof rec.entitlement_base_info === 'object' && rec.entitlement_base_info !== null
          ? rec.entitlement_base_info as Record<string, unknown>
          : {}
        const quota = typeof base.quota === 'object' && base.quota !== null
          ? base.quota as Record<string, unknown>
          : {}
        const usage = typeof rec.usage === 'object' && rec.usage !== null
          ? rec.usage as Record<string, unknown>
          : {}

        const limit = typeof quota.credits_limit === 'number' && Number.isFinite(quota.credits_limit)
          ? quota.credits_limit
          : 0
        if (limit <= 0) continue

        const used = typeof usage.credits_amount === 'number' && Number.isFinite(usage.credits_amount)
          ? usage.credits_amount
          : 0
        const remain = Math.max(0, Math.round((limit - used) * 100) / 100)
        const endpointFlag = typeof base.available_endpoint === 'number' ? base.available_endpoint : 0
        const isUsable = endpointFlag !== 1
        if (isUsable) usable += remain
        else unusable += remain

        const name = [rec.group_name, rec.display_desc, base.package_name, base.package_type]
          .find(v => typeof v === 'string' && v.trim() !== '') as string | undefined
          ?? `套餐 (${String(rec.group_type ?? 0)})`
        const key = typeof base.entitlement_id === 'string' && base.entitlement_id.length > 0
          ? base.entitlement_id
          : `${name}-${String(packages.length)}`
        const expireSec = typeof rec.expire_time === 'number' ? rec.expire_time : 0
        const { iso, ms } = formatBeijingIso(expireSec)

        packages.push({
          key,
          name,
          total: limit,
          used,
          remain,
          usable: isUsable,
          expireAt: iso,
          expireMs: ms,
        })
      }

      const fresh: TraeAccountCredits = {
        accountId,
        accountLabel,
        status: 'ok',
        usable: Math.round(usable * 100) / 100,
        unusable: Math.round(unusable * 100) / 100,
        packages: mergeCreditPackages(packages),
        subscriptionPacks,
        expiringCredits: 0,
        fetchedAt: Date.now(),
        stale: false,
      }
      this.cache.set(accountId, fresh)
      return fresh
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (previous !== undefined && previous.status === 'ok') {
        const staleSnapshot: TraeAccountCredits = {
          ...previous,
          accountLabel,
          stale: true,
          error: msg,
        }
        this.cache.set(accountId, staleSnapshot)
        return staleSnapshot
      }
      const errSnapshot: TraeAccountCredits = {
        accountId,
        accountLabel,
        status: 'error',
        usable: 0,
        unusable: 0,
        packages: [],
        expiringCredits: 0,
        fetchedAt: Date.now(),
        stale: false,
        error: msg,
      }
      return errSnapshot
    }
  }
}
