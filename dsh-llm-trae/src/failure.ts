/**
 * TRAE HTTP and in-stream error classification into canonical DSH failure codes.
 * @module dsh-llm-trae/failure
 */

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  HarnessError,
  QUOTA_EXCEEDED_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
} from '@deepseek-ai/dsh-llm'

/** Canonical failure code emitted when TRAE CLI ACP requires a paid or enterprise plan. */
export const ACP_PLAN_REQUIRED_CODE = 'ACP_PLAN_REQUIRED'

/** Provider-internal failure categories used for account-pool failover and cooldowns. */
export type TraeFailureKind = 'auth' | 'hard_credit' | 'soft_rate' | 'context' | 'client' | 'server' | 'plan_required'

/** Structured TRAE failure carrying machine-routable DSH code and failover policy. */
export class TraeError extends HarnessError {
  readonly kind: TraeFailureKind
  readonly status?: number
  readonly traeCode?: number
  readonly retryAfterMs?: number
  readonly accountFailover: boolean

  constructor(
    message: string,
    code: string,
    kind: TraeFailureKind,
    options: {
      status?: number
      traeCode?: number
      retryAfterMs?: number
      cause?: unknown
    } = {},
  ) {
    super(message, code, options.cause === undefined ? undefined : { cause: options.cause })
    this.kind = kind
    if (options.status !== undefined) this.status = options.status
    if (options.traeCode !== undefined) this.traeCode = options.traeCode
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
    this.accountFailover = kind === 'auth' || kind === 'hard_credit' || kind === 'soft_rate' || kind === 'plan_required'
  }
}

/** Human-readable meanings of measured TRAE SOLO SSE error codes. */
export const TRAE_ERROR_HINTS: Readonly<Record<number, string>> = {
  1005: 'TRAE requires a higher plan for this model; current account plan does not cover it',
  2001: 'TRAE server has not published a function config for this route',
  3004: 'TRAE throttled the shared request queue for this account',
  4001: 'TRAE rejected this model or function configuration on the SOLO channel',
  4008: 'TRAE account SOLO quota is exhausted',
  4011: 'TRAE throttled the SOLO channel for this account',
  4017: 'TRAE temporarily restricted this account through risk control',
  4023: 'TRAE does not recognize this model name on the SOLO route',
  4026: 'Request context length exceeded TRAE model limit',
  4027: 'TRAE rejected the request schema or tool definition',
  4222: 'TRAE enterprise tenant allowance is exhausted',
}

/** Known failure codes recognized even when emitted on an unnamed SSE event. */
export const KNOWN_FAILURE_CODES: ReadonlySet<number> = new Set(Object.keys(TRAE_ERROR_HINTS).map(Number))

function extractPlan(extra: unknown): number | undefined {
  let value = extra
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown } catch { return undefined }
  }
  if (typeof value !== 'object' || value === null) return undefined
  const plan = (value as Record<string, unknown>).plan
  return typeof plan === 'number' && Number.isFinite(plan) ? plan : undefined
}

/**
 * Format an upstream TRAE error payload into a readable message preserving code and upstream detail.
 * @param code - numeric TRAE code if present.
 * @param message - upstream error message string.
 * @param extra - optional upstream `extra` field.
 * @returns formatted error description.
 */
export function describeTraeFailure(code: number | undefined, message: string, extra?: unknown): string {
  const plan = extractPlan(extra)
  const parts = [
    code === undefined ? 'TRAE refused the request' : (TRAE_ERROR_HINTS[code] ?? 'TRAE refused the request'),
    ...(plan === undefined ? [] : [`plan ${plan}`]),
    ...(code === undefined ? [] : [`TRAE code ${code}`]),
  ]
  const detail = message.trim()
  return detail === '' ? parts.join(' · ') : `${parts.join(' · ')} · upstream: ${detail}`
}

/**
 * Classify an in-stream `event: error` (or unnamed error-band payload) from TRAE SOLO.
 * @param code - numeric TRAE error code if present.
 * @param message - upstream error text.
 * @param extra - optional upstream `extra` payload.
 * @returns structured {@link TraeError}.
 */
export function classifyStreamError(code: number | undefined, message: string, extra?: unknown): TraeError {
  const text = describeTraeFailure(code, message, extra)
  if (code === 1005 || code === 4008 || code === 4222) {
    return new TraeError(text, QUOTA_EXCEEDED_CODE, 'hard_credit', {
      status: 402,
      ...(code === undefined ? {} : { traeCode: code }),
    })
  }
  if (code === 3004 || code === 4011 || code === 4017) {
    return new TraeError(text, 'RATE_LIMIT', 'soft_rate', {
      status: 429,
      ...(code === undefined ? {} : { traeCode: code }),
    })
  }
  if (code === 4026 || isContextWindowExceededError(message)) {
    return new TraeError(text, CONTEXT_WINDOW_EXCEEDED_CODE, 'context', {
      status: 400,
      ...(code === undefined ? {} : { traeCode: code }),
    })
  }
  if (code === 2001) {
    return new TraeError(text, 'PROVIDER_ERROR', 'server', { status: 503, traeCode: code })
  }
  if (isQuotaExceededError(message)) {
    return new TraeError(text, QUOTA_EXCEEDED_CODE, 'hard_credit', {
      status: 402,
      ...(code === undefined ? {} : { traeCode: code }),
    })
  }
  return new TraeError(text, 'INVALID_REQUEST', 'client', {
    status: 400,
    ...(code === undefined ? {} : { traeCode: code }),
  })
}

/**
 * Classify an HTTP error response from TRAE SOLO.
 * HTTP status takes precedence over body markers so 401/429 are never misfiled as 1005.
 * @param status - HTTP status code.
 * @param body - raw response body text.
 * @param retryAfterHeader - optional `Retry-After` header value.
 * @returns structured {@link TraeError}.
 */
export function classifyHttpError(status: number, body: string, retryAfterHeader?: string | null): TraeError {
  const snippet = body.trim().slice(0, 300)
  const detail = snippet.length > 0 ? `TRAE upstream HTTP ${status}: ${snippet}` : `TRAE upstream HTTP ${status}`

  if (status === 401 || status === 403) {
    return new TraeError(detail, 'AUTH', 'auth', { status })
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader)
    return new TraeError(detail, 'RATE_LIMIT', 'soft_rate', {
      status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    })
  }
  if (status === 402 || /"code"\s*:\s*1005\b/.test(body) || /"code"\s*:\s*4008\b/.test(body)) {
    return new TraeError(detail, QUOTA_EXCEEDED_CODE, 'hard_credit', { status: status === 402 ? 402 : status })
  }
  if (isContextWindowExceededError(body) || /"code"\s*:\s*4026\b/.test(body)) {
    return new TraeError(detail, CONTEXT_WINDOW_EXCEEDED_CODE, 'context', { status })
  }
  if (status >= 500) {
    return new TraeError(detail, 'PROVIDER_ERROR', 'server', { status })
  }
  if (isQuotaExceededError(body)) {
    return new TraeError(detail, QUOTA_EXCEEDED_CODE, 'hard_credit', { status })
  }
  return new TraeError(detail, 'INVALID_REQUEST', 'client', { status })
}

function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now()
    return delta > 0 ? delta : undefined
  }
  return undefined
}

function pushDataDetails(parts: string[], data: unknown): void {
  if (typeof data === 'string' && data.trim() !== '') {
    parts.push(data.trim())
    return
  }
  if (typeof data !== 'object' || data === null) return
  const dataRec = data as Record<string, unknown>
  for (const key of ['message', 'detail', 'details', 'additional_details', 'error']) {
    const val = dataRec[key]
    if (typeof val === 'string' && val.trim() !== '') {
      parts.push(val.trim())
    }
  }
}

function extractAcpErrorText(error: unknown): { text: string; rpcCode?: number } {
  if (error instanceof TraeError) {
    return { text: error.message }
  }
  if (typeof error === 'string') {
    return { text: error }
  }
  if (typeof error === 'object' && error !== null) {
    const rec = error as Record<string, unknown>
    const nestedRpc = typeof rec.rpc === 'object' && rec.rpc !== null
      ? rec.rpc as Record<string, unknown>
      : undefined
    const rpcCode = typeof nestedRpc?.code === 'number'
      ? nestedRpc.code
      : (typeof rec.rpcCode === 'number'
        ? rec.rpcCode
        : (typeof rec.code === 'number' ? rec.code : undefined))
    const parts: string[] = []
    if (typeof rec.message === 'string' && rec.message.trim() !== '') parts.push(rec.message.trim())
    if (typeof nestedRpc?.message === 'string' && nestedRpc.message.trim() !== '' && !parts.some(p => p.includes(nestedRpc.message as string))) {
      parts.push(nestedRpc.message.trim())
    }
    pushDataDetails(parts, rec.data)
    if (nestedRpc !== undefined) pushDataDetails(parts, nestedRpc.data)
    if (parts.length > 0) {
      return { text: parts.join(' · '), ...(rpcCode === undefined ? {} : { rpcCode }) }
    }
  }
  if (error instanceof Error) {
    return { text: error.message }
  }
  return { text: String(error) }
}

const ACP_PLAN_REQUIRED_PATTERN = /会员可使用\s*CLI\s*功能|请升级权益|utm_content=login_blocked|cli_plan_required|Trae chat error:.*code=1005|code=1005.*会员|FreeAccountLimit/i
const ACP_AUTH_PATTERN = /Authentication required|No Trae auth token|session has expired|Please log out and sign in again|TraeLoginRequired|TraeAuthNotActive|refresh token has expired|HTTP 401\b/i
const ACP_QUOTA_PATTERN = /don'?t have enough credits|quota_exceeded|model_quota_exceeded|usage_limit_reached|insufficient credits|code=4008|code=4222|积分不足/i
const ACP_RATE_PATTERN = /rate_limit_exceeded|rate limit|too many requests|HTTP 429\b|queue_timeout|code=3004|code=4011|code=4017/i
const ACP_CONTEXT_PATTERN = /context_window_exceeded|context length|code=4026/i
const ACP_ABORT_PATTERN = /\bAbortError\b|aborted|cancelled|canceled/i
const ACP_TIMEOUT_PATTERN = /\bETIMEDOUT\b|timed out|timeout|idle deadline/i

/**
 * Classify a TRAE CLI ACP error (JSON-RPC error, process failure, or stderr diagnostics)
 * into a structured {@link TraeError}, isolating CLI plan-gating rejections (`ACP_PLAN_REQUIRED`)
 * from auth, quota, rate-limit, and transport failures.
 * @param error - thrown error or JSON-RPC error payload.
 * @param options - optional stderr tail and numeric RPC code.
 * @returns structured {@link TraeError}.
 */
export function classifyAcpError(
  error: unknown,
  options: { stderrTail?: string; code?: number } = {},
): TraeError {
  if (error instanceof TraeError) return error
  const extracted = extractAcpErrorText(error)
  const rpcCode = options.code ?? extracted.rpcCode
  const stderr = (options.stderrTail ?? '').trim()
  const combined = stderr === '' ? extracted.text : `${extracted.text}\n${stderr}`

  if (ACP_PLAN_REQUIRED_PATTERN.test(combined)) {
    const detail = extracted.text || '当前 TRAE 账号套餐不支持 CLI (ACP) 功能，需要 Lite 及以上会员或企业版'
    return new TraeError(detail, ACP_PLAN_REQUIRED_CODE, 'plan_required', {
      status: 403,
      traeCode: 1005,
      cause: error,
    })
  }
  if (rpcCode === -32000 || ACP_AUTH_PATTERN.test(combined)) {
    return new TraeError(
      extracted.text || 'TRAE CLI authentication required',
      'AUTH',
      'auth',
      { status: 401, cause: error },
    )
  }
  if (ACP_QUOTA_PATTERN.test(combined) || isQuotaExceededError(combined)) {
    return new TraeError(
      extracted.text || 'TRAE CLI quota or credits exhausted',
      QUOTA_EXCEEDED_CODE,
      'hard_credit',
      { status: 402, cause: error },
    )
  }
  if (ACP_RATE_PATTERN.test(combined)) {
    return new TraeError(
      extracted.text || 'TRAE CLI rate limited',
      'RATE_LIMIT',
      'soft_rate',
      { status: 429, cause: error },
    )
  }
  if (ACP_CONTEXT_PATTERN.test(combined) || isContextWindowExceededError(combined)) {
    return new TraeError(
      extracted.text || 'Request exceeded TRAE CLI context window',
      CONTEXT_WINDOW_EXCEEDED_CODE,
      'context',
      { status: 400, cause: error },
    )
  }
  if (ACP_ABORT_PATTERN.test(extracted.text)) {
    return new TraeError(
      extracted.text || 'TRAE CLI request aborted',
      'ABORTED',
      'client',
      { cause: error },
    )
  }
  if (ACP_TIMEOUT_PATTERN.test(combined)) {
    return new TraeError(
      extracted.text || 'TRAE CLI request timed out',
      'TIMEOUT',
      'server',
      { status: 504, cause: error },
    )
  }
  const suffix = stderr !== '' && !extracted.text.includes(stderr.slice(0, 60))
    ? ` (${stderr.slice(-240)})`
    : ''
  return new TraeError(
    `${extracted.text || 'TRAE CLI ACP transport error'}${suffix}`,
    'TRANSPORT',
    'server',
    { status: 503, cause: error },
  )
}
