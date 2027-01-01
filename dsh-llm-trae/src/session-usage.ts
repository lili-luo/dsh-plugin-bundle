/**
 * Commercial settled session-usage lookup (`get_session_usage`) for TRAE CN SOLO.
 *
 * TRAE's `llm_utils_chat` SSE `token_usage` event frequently reports `0` for
 * `cache_read_input_tokens` even when prefix caching is active and billed at
 * cached rates. Supplying a per-step UUID `session_id` allows querying the
 * commercial settlement endpoint immediately after `event: done` to backfill
 * exact `cacheReadTokens` / `cacheWriteTokens`.
 * @module dsh-llm-trae/session-usage
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { EP_SESSION_USAGE, soloHeaders, type TraeHeaderCredential } from './protocol.ts'

/** Settled token counts and optional credits parsed from `get_session_usage`. */
export interface TraeSettledUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  credits?: number
}

/** Polling and timeout controls for commercial session-usage lookups. */
export interface SessionUsageFetchOptions {
  /** Delay in ms before each attempt (default `[150, 250, 450]`). */
  attemptDelaysMs?: readonly number[]
  /** Overall wall-clock budget in ms across all attempts (default `1500`). */
  totalBudgetMs?: number
  /** Per-attempt HTTP timeout ceiling in ms (default `1000`). */
  requestTimeoutMs?: number
}

const DEFAULT_ATTEMPT_DELAYS_MS: readonly number[] = [150, 250, 450]
const DEFAULT_TOTAL_BUDGET_MS = 1_500
const DEFAULT_REQUEST_TIMEOUT_MS = 1_000

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '') {
      const n = Number(trimmed)
      if (Number.isFinite(n) && n >= 0) return Math.trunc(n)
    }
  }
  return undefined
}

function nonNegNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '') {
      const n = Number(trimmed)
      if (Number.isFinite(n) && n >= 0) return n
    }
  }
  return undefined
}

function readExtraCounts(extra: Record<string, unknown> | undefined): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
} {
  return {
    inputTokens: nonNegInt(extra?.input_token ?? extra?.inputToken) ?? 0,
    outputTokens: nonNegInt(extra?.output_token ?? extra?.outputToken) ?? 0,
    cacheReadTokens: nonNegInt(extra?.cache_read_token ?? extra?.cacheReadToken) ?? 0,
    cacheWriteTokens: nonNegInt(extra?.cache_write_token ?? extra?.cacheWriteToken) ?? 0,
  }
}

function parseCredits(bill: Record<string, unknown>): number | undefined {
  const bySource = asRecord(bill.credits_by_source ?? bill.creditsBySource)
  if (bySource !== undefined) {
    let sum = 0
    let found = false
    for (const val of Object.values(bySource)) {
      const n = nonNegNum(val)
      if (n !== undefined) {
        sum += n
        found = true
      }
    }
    if (found) return sum
  }
  return nonNegNum(bill.credits_float ?? bill.amount_float)
}

/**
 * Whether an SSE `TokenUsage` sample has uncached prompt input with zero
 * reported cache hits/writes and should attempt commercial backfill.
 * @param usage - normalized SSE token usage.
 * @returns true when commercial backfill should be attempted.
 */
export function shouldBackfillSessionCache(usage: TokenUsage): boolean {
  return usage.inputTokens > 0 && (usage.cacheReadTokens ?? 0) === 0 && (usage.cacheWriteTokens ?? 0) === 0
}

/**
 * Parse a `POST /api/v1/commercial/get_session_usage` JSON payload.
 * @param raw - decoded JSON body.
 * @returns settled usage, `null` when the envelope is still empty/invalid, or `'rejected'` on non-zero business error code.
 */
export function parseSessionUsageResponse(raw: unknown): TraeSettledUsage | null | 'rejected' {
  const rec = asRecord(raw)
  if (rec === undefined) return null

  const root = asRecord(rec.data) ?? rec
  const topCode = rec.code
  const rootCode = root.code
  if ((topCode !== undefined && topCode !== null && String(topCode) !== '0')
    || (rootCode !== undefined && rootCode !== null && String(rootCode) !== '0')) {
    return 'rejected'
  }

  const bill = asRecord(root.user_usage_group_by_session)
    ?? asRecord(root.userUsageGroupBySession)
    ?? root

  const extra = asRecord(bill.extra_info) ?? asRecord(bill.extraInfo)
  let counts = readExtraCounts(extra)

  if (
    counts.inputTokens === 0
    && counts.outputTokens === 0
    && counts.cacheReadTokens === 0
    && counts.cacheWriteTokens === 0
    && Array.isArray(bill.usage_group_details)
  ) {
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    for (const item of bill.usage_group_details) {
      const detail = asRecord(item)
      if (detail === undefined) continue
      const detailCounts = readExtraCounts(asRecord(detail.extra_info) ?? asRecord(detail.extraInfo))
      inputTokens += detailCounts.inputTokens
      outputTokens += detailCounts.outputTokens
      cacheReadTokens += detailCounts.cacheReadTokens
      cacheWriteTokens += detailCounts.cacheWriteTokens
    }
    counts = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
  }

  if (
    counts.inputTokens === 0
    && counts.outputTokens === 0
    && counts.cacheReadTokens === 0
    && counts.cacheWriteTokens === 0
  ) {
    return null
  }

  const credits = parseCredits(bill)
  return {
    ...counts,
    ...(credits === undefined ? {} : { credits }),
  }
}

/**
 * Merge settled commercial cache counts into an SSE {@link TokenUsage} while
 * preserving DSH's disjoint prompt-bucket invariant anchored to SSE `rawPrompt`.
 * @param sseUsage - usage reported by the SSE `token_usage` frame.
 * @param settled - settled commercial usage from `get_session_usage`.
 * @returns merged disjoint {@link TokenUsage}.
 */
export function mergeSettledCacheIntoUsage(sseUsage: TokenUsage, settled: TraeSettledUsage): TokenUsage {
  const rawPrompt = sseUsage.inputTokens + (sseUsage.cacheReadTokens ?? 0) + (sseUsage.cacheWriteTokens ?? 0)
  if (rawPrompt <= 0 || !shouldBackfillSessionCache(sseUsage) || (settled.cacheReadTokens === 0 && settled.cacheWriteTokens === 0)) {
    return sseUsage
  }
  const cacheReadTokens = Math.min(rawPrompt, settled.cacheReadTokens)
  const cacheWriteTokens = Math.min(Math.max(0, rawPrompt - cacheReadTokens), settled.cacheWriteTokens)
  const inputTokens = Math.max(0, rawPrompt - cacheReadTokens - cacheWriteTokens)
  return {
    ...sseUsage,
    inputTokens,
    cacheReadTokens,
    ...(cacheWriteTokens > 0 || sseUsage.cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Poll `POST /api/v1/commercial/get_session_usage` within a bounded budget
 * until settled token usage is available or retries/budget are exhausted.
 * Never throws; returns `undefined` on any failure or timeout.
 */
export async function fetchSettledSessionUsage(params: {
  agentHost: string
  cred: TraeHeaderCredential
  sessionId: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  options?: SessionUsageFetchOptions
}): Promise<TraeSettledUsage | undefined> {
  const attemptDelaysMs = params.options?.attemptDelaysMs ?? DEFAULT_ATTEMPT_DELAYS_MS
  const totalBudgetMs = params.options?.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS
  const requestTimeoutMs = params.options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const fetchImpl = params.fetchImpl ?? fetch
  const url = `${params.agentHost.replace(/\/$/, '')}${EP_SESSION_USAGE}`
  const deadline = Date.now() + totalBudgetMs

  for (const delayMs of attemptDelaysMs) {
    if (params.signal?.aborted) return undefined
    if (delayMs > 0) {
      if (Date.now() + delayMs >= deadline) break
      await sleepAbortable(delayMs, params.signal)
    }
    const remaining = deadline - Date.now()
    if (remaining <= 20 || params.signal?.aborted) break

    const controller = new AbortController()
    const onAbort = () => controller.abort()
    params.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), Math.min(requestTimeoutMs, remaining))
    timer.unref?.()

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: soloHeaders(params.cred, { stream: false }),
        body: JSON.stringify({ session_id: params.sessionId }),
        signal: controller.signal,
      })

      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) continue
        return undefined
      }

      let parsed: unknown
      try {
        parsed = await response.json()
      } catch {
        return undefined
      }

      const settled = parseSessionUsageResponse(parsed)
      if (settled === 'rejected') return undefined
      if (settled !== null) return settled
    } catch {
      if (params.signal?.aborted) return undefined
    } finally {
      clearTimeout(timer)
      params.signal?.removeEventListener('abort', onAbort)
    }
  }

  return undefined
}
