/**
 * Classify Qoder CLI / ACP failures into DSH's stable failure taxonomy.
 *
 * Qoder's ACP server surfaces upstream model failures in three shapes:
 * 1. `session/prompt` rejects with a JSON-RPC error (`JsonRpcRemoteError`):
 *    auth uses `code: -32000` ("Authentication required..."), rate/budget
 *    errors use `code: 429` or `500` with `"Rate limit exceeded..."` or
 *    `"Maximum budget exceeded."`, and gateway errors carry business codes
 *    (`10605`, `110..122`, `80411`/`80412`, `406`, `10408`) in `message` or `data`.
 * 2. A refused or silent turn returns `stopReason: "refusal"` (or an empty
 *    `end_turn`) with details in `_meta` and/or stderr.
 * 3. Transport closure (`JsonRpcClosedError`) terminates the link.
 *
 * Qoder's `10605` / p4 queue limit is a risk-control signal tied to device/IP
 * pressure rather than ordinary per-model token throughput, so it is marked
 * `isQueueLimit` with a 10-minute cooldown and anti-rotation guidance.
 * @module dsh-llm-qoder-acp/failure
 */

import { JsonRpcClosedError, JsonRpcRemoteError } from './jsonrpc.ts'
import { siteProfile, type QoderSite } from './site.ts'

/** Short Chinese label per stable failure code, prefixed onto transcript messages. */
const FAILURE_LABELS: Readonly<Record<string, string>> = {
  RATE_LIMIT: '频率限制',
  QUOTA: '额度用尽',
  AUTH: '未登录',
  CONTEXT_WINDOW_EXCEEDED: '上下文超限',
  TIMEOUT: '超时',
  TRANSPORT: '连接中断',
  SERVER: '服务端错误',
  PROVIDER_ERROR: '模型请求失败',
  REFUSAL: '请求被拒绝',
  MAX_SESSIONS: '并发已满',
  UNKNOWN_MODEL: '模型不可用',
  INVALID_MODEL_CONFIG: '模型参数未生效',
  IMAGE_TOO_LARGE: '图片过大',
  EMPTY_RESPONSE: '空响应',
  PROCESS_CLEANUP_FAILED: '进程未退出',
}

/** Default cooldown for Qoder 10605 / p4 queue risk control (10 minutes). */
export const QUEUE_LIMIT_RETRY_AFTER_MS = 10 * 60_000

/**
 * Prefix a failure message with its code's short Chinese label.
 * @param code - stable failure code.
 * @param message - provider or plugin message.
 * @returns `[频率限制] …`, or the message unchanged for unlabelled codes.
 */
export function labeled(code: string, message: string): string {
  const label = FAILURE_LABELS[code]
  return label === undefined || message.startsWith(`[${label}]`) ? message : `[${label}] ${message}`
}

/** One provider failure, ready to become a `finish(error)` reason. */
export interface ClassifiedFailure {
  /** Human-readable explanation for the transcript. */
  message: string
  /** Stable provider-neutral failure class (`RATE_LIMIT`, `AUTH`, `QUOTA`, …). */
  code: string
  /** HTTP status the upstream returned, when known. */
  status?: number
  /** Provider-stated or policy-derived delay until the request may succeed again. */
  providerRetryAfterMs?: number
  /** True for Qoder 10605 / p4 queue risk control (do not rotate accounts rapidly). */
  isQueueLimit?: boolean
}

/** Proxy variables that must never carry a `socks5h://` URL for Qoder. */
const PROXY_URL_PROTOCOL_HINT = 'Qoder CLI 不支持 socks5h:// 代理协议（会报 Invalid URL protocol 崩溃），请将代理改为 http://（参考 Zed #60343）。Use an http:// proxy URL instead of socks5h://.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Extract nested `error.message` / `message` strings from JSON-shaped provider payloads. */
function unwrapJsonMessage(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      const first = parsed[0]
      if (isRecord(first)) {
        const err = isRecord(first.error) ? first.error : undefined
        const msg = err?.message ?? first.message
        if (typeof msg === 'string' && msg.trim().length > 0) return unwrapJsonMessage(msg)
      }
      return text
    }
    if (isRecord(parsed)) {
      const err = isRecord(parsed.error) ? parsed.error : undefined
      const msg = err?.message ?? parsed.message
      if (typeof msg === 'string' && msg.trim().length > 0 && msg.trim() !== trimmed) return unwrapJsonMessage(msg)
    }
  } catch {
    // Plain text rather than JSON.
  }
  return text
}

/**
 * Reduce a provider message to a compact single-line human sentence.
 * @param message - decoded provider message.
 * @param limit - maximum characters kept.
 * @returns the cleaned message, or undefined when nothing remains.
 */
export function cleanProviderMessage(message: string | undefined, limit = 300): string | undefined {
  if (message === undefined) return undefined
  const cap = Number.isFinite(limit) && limit > 1 ? Math.floor(limit) : 300
  const unwrapped = unwrapJsonMessage(message)
  const oneLine = unwrapped
    .replace(/\s+/gu, ' ')
    .replace(/^(?:session\/prompt|Internal error|Error):\s*/iu, '')
    .replace(/\s*\([0-9a-f]{8,}(?:[-/][0-9a-f-]{8,})*\)\s*$/iu, '')
    .trim()
  if (oneLine.length === 0) return undefined
  return oneLine.length <= cap ? oneLine : `${oneLine.slice(0, cap - 1)}…`
}

/** One parsed reset instant. */
export interface ResetTime {
  /** Epoch milliseconds of the stated reset. */
  at: number
  /** Wall-clock `HH:MM:SS` in the machine's local zone. */
  clock: string
  /** Whole minutes from now until the reset (never negative). */
  minutes: number
}

/**
 * Parse a provider reset timestamp ("将在 2026-11-08 11:46:59 UTC+8 重置",
 * ISO `2026-11-08T11:46:59+08:00`, or `...Z`). Without an explicit offset the
 * timestamp is read as the machine's local zone.
 * @param message - provider message containing the timestamp.
 * @param now - clock used for the countdown (milliseconds).
 * @returns the reset instant, or undefined when no timestamp is present.
 */
export function parseResetTime(message: string | undefined, now: number = Date.now()): ResetTime | undefined {
  if (message === undefined) return undefined
  const match = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*(?:UTC\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?|([+-])(\d{2}):?(\d{2})|(Z))?/iu.exec(message)
  if (match === null) return undefined
  const [, y, mo, d, h, mi, s, utcSign, utcH, utcM, isoSign, isoH, isoM, zFlag] = match
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(h)
  const minute = Number(mi)
  const second = Number(s)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined

  let offsetMs: number | undefined
  if (utcSign !== undefined) {
    offsetMs = (utcSign === '-' ? -1 : 1) * (Number(utcH) * 60 + Number(utcM ?? 0)) * 60_000
  } else if (isoSign !== undefined) {
    offsetMs = (isoSign === '-' ? -1 : 1) * (Number(isoH) * 60 + Number(isoM ?? 0)) * 60_000
  }

  let at: number
  if (offsetMs !== undefined) {
    at = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs
  } else if (zFlag === 'Z') {
    at = Date.UTC(year, month - 1, day, hour, minute, second)
  } else {
    at = new Date(year, month - 1, day, hour, minute, second).getTime()
  }
  if (!Number.isFinite(at)) return undefined
  const remaining = Math.max(0, at - now)
  const clock = new Date(at).toLocaleTimeString('en-GB', { hour12: false })
  return { at, clock, minutes: Math.floor(remaining / 60_000) }
}

/** Collect diagnostic strings from an unknown error object without throwing. */
function collectDataText(value: unknown, depth = 0, out: string[] = []): string[] {
  if (out.length >= 24 || depth > 4 || value === undefined) return out
  if (typeof value === 'string') {
    if (value.trim().length > 0) out.push(value)
    return out
  }
  if (typeof value === 'number') return out
  if (Array.isArray(value)) {
    for (const item of value) collectDataText(item, depth + 1, out)
    return out
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      if (key === 'accessToken' || key === 'refreshToken' || key === 'token' || key === 'authorization') continue
      collectDataText(value[key], depth + 1, out)
    }
  }
  return out
}

interface ErrorContext {
  text: string
  rpcCode?: number
  status?: number
  isClosed: boolean
}

function buildErrorContext(error: unknown): ErrorContext {
  const parts: string[] = []
  const addPart = (value: string): void => {
    const trimmed = value.trim()
    if (trimmed.length === 0 || parts.some(existing => existing === trimmed || existing.includes(trimmed))) return
    parts.push(trimmed)
  }
  const addParts = (values: readonly string[]): void => {
    for (const value of values) addPart(value)
  }
  let rpcCode: number | undefined
  let status: number | undefined
  const isClosed = error instanceof JsonRpcClosedError || (error instanceof Error && error.name === 'JsonRpcClosedError')

  const pushRecord = (record: object): void => {
    const rec = record as Record<string, unknown>
    if (typeof rec.message === 'string') addPart(rec.message)
    if (typeof rec.code === 'string') addPart(`code ${rec.code}`)
    if (typeof rec.errorCode === 'string' || typeof rec.errorCode === 'number') addPart(`code ${String(rec.errorCode)}`)
    if (typeof rec.error_code === 'string' || typeof rec.error_code === 'number') addPart(`code ${String(rec.error_code)}`)
    const recStatus = finiteNumber(rec.status) ?? finiteNumber(rec.statusCode)
    if (recStatus !== undefined && recStatus >= 100 && recStatus <= 599) status ??= recStatus
  }

  if (error instanceof JsonRpcRemoteError) {
    rpcCode = error.rpc.code
    // `error.message` is `${method}: ${rpc.message}`; push once to avoid repetition.
    addPart(error.message)
    pushRecord(error.rpc)
    addParts(collectDataText(error.rpc.data))
    if (isRecord(error.rpc.data)) {
      pushRecord(error.rpc.data)
      const dataCode = finiteNumber(error.rpc.data.code)
      if (dataCode !== undefined && (dataCode === 10605 || (dataCode >= 100 && dataCode <= 99999) && !(dataCode >= 1000 && dataCode <= 599))) {
        addPart(`code ${dataCode}`)
      }
    }
  } else if (error instanceof Error) {
    addPart(error.message)
    pushRecord(error as unknown as Record<string, unknown>)
    const cause = (error as { cause?: unknown }).cause
    if (cause !== undefined) addParts(collectDataText(cause))
  } else if (typeof error === 'string') {
    addPart(error)
  } else if (isRecord(error)) {
    pushRecord(error)
    const rpc = isRecord(error.rpc) ? error.rpc : undefined
    const inner = isRecord(error.error) ? error.error : undefined
    if (rpc !== undefined) {
      const c = finiteNumber(rpc.code)
      if (c !== undefined) rpcCode ??= c
      if (typeof rpc.message === 'string') addPart(rpc.message)
      addParts(collectDataText(rpc.data))
    }
    if (inner !== undefined) {
      const c = finiteNumber(inner.code)
      if (c !== undefined && rpcCode === undefined) rpcCode = c
      if (typeof inner.message === 'string') addPart(inner.message)
      addParts(collectDataText(inner.data))
    }
    const plainCode = finiteNumber(error.code)
    if (plainCode !== undefined && rpcCode === undefined) rpcCode = plainCode
    addParts(collectDataText(error.data))
    if (parts.length === 0) {
      try { addPart(JSON.stringify(error).slice(0, 800)) } catch { /* circular */ }
    }
  } else if (error !== undefined && error !== null) {
    addPart(String(error))
  }

  const text = parts.join('\n')
  if (status === undefined) {
    const httpMatch = /\bHTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(text)
      ?? /\bHTTP\s+(\d{3})\b/i.exec(text)
      ?? /\bstatus(?:\s*code)?\s*[=:]\s*(\d{3})\b/i.exec(text)
      ?? /"statusCode"\s*:\s*(\d{3})/i.exec(text)
    if (httpMatch !== null) {
      const parsed = Number(httpMatch[1])
      if (parsed >= 100 && parsed <= 599) status = parsed
    }
  }
  return { text, ...rpcCode !== undefined ? { rpcCode } : {}, ...status !== undefined ? { status } : {}, isClosed }
}

const AUTH_TEXT_RE = /authentication\s+required|authentication\s+is\s+required|auth_required|auth_expired|access_token_invalid|not\s+logged\s+in|please\s+log\s*in|please\s+log\s+in|both\s+qoder|no\s+qodercli\s+login|login\s+is\s+required|sign\s+in\s+(?:to|first|again)|log\s+in\s+with\s+qoder|your\s+session\s+has\s+expired|your\s+login\s+is\s+no\s+longer\s+valid|loginexpired|session\s+expired|please\s+sign\s+in|登录已过期|未登录|请先登录|请重新登录|重新登录/i
const QUEUE_TEXT_RE = /queue_failed|model_queued|modelQueued|RESOURCE_LIMIT|queueType|the\s+model\s+is\s+(?:busy|queued)|model\s+is\s+queued|模型排队/i
const P4_TOKEN_RE = /(?:^|[^a-z0-9])p4(?:$|[^a-z0-9])/i
const QUOTA_CODE_RE = /(?:^|[^0-9])(?:110|112|113|114|115|116|117|118|119|122|130)(?:$|[^0-9])/
const QUOTA_TEXT_RE = /quota_exhausted|quota\s+exhausted|quota\s+has\s+been\s+exhausted|maximum\s+budget\s+exceeded|insufficient|credits|usage\s+limit|daily\s+usage|free\s+plan\s+usage|free\s+trial\s+account\s+limit|billing\s+group.*limit|额度(?:已)?(?:耗尽|用尽|不足)|配额(?:已)?(?:耗尽|不足)|配额限制/i
const CONTEXT_RE = /prompt\s+is\s+too\s+long|context_length_exceeded|context\s+exceeds|maximum\s+context\s+length|too\s+many\s+media|too\s+many\s+(?:images|attachments)|input\s+(?:is\s+)?too\s+long|input\s+exceeds\s+(?:the\s+)?(?:model'?s?\s+)?context|context\s+window\s+exceeded|exceeds\s+the\s+model'?s?\s+context|输入(?:内容)?过长|上下文(?:已)?(?:超出|超限|过长)|single-request\s+fork\s+exceeds/i
const RATE_LIMIT_TEXT_RE = /rate\s*limit\s*exceeded|rate_limit|too\s+many\s+requests|频率限制|触发限流|请求过于频繁|请求太频繁/i
const REFUSAL_TEXT_RE = /sensitiveContent|MODEL_REFUSAL|session\s+blocked|content[_\s-]?(?:policy|filter)|content\s+filtered|safety\s+(?:filter|refusal)|敏感内容|安全审查/i
const TIMEOUT_TEXT_RE = /no\s+progress|\btimeout\b|\btimed\s+out\b|\bdeadline\b|lock\s+wait\s+exceeded|ETIMEDOUT|requestTimeout|请求超时|超时/i

function statusField(ctx: ErrorContext): Record<string, unknown> {
  return ctx.status !== undefined ? { status: ctx.status } : {}
}

function matchKnown(ctx: ErrorContext, site: QoderSite | undefined, now: number): ClassifiedFailure | undefined {
  const { text, rpcCode, status } = ctx
  const profile = siteProfile(site)
  const detail = cleanProviderMessage(text)

  // 1. socks5h proxy protocol crash (undici rejects socks5h:// proxy URLs).
  if (/socks5h|Invalid\s+URL\s+protocol/i.test(text)) {
    return {
      message: labeled('SERVER', `${PROXY_URL_PROTOCOL_HINT}${detail !== undefined ? ` (${detail})` : ''}`),
      code: 'SERVER',
      ...statusField(ctx),
    }
  }

  // 2. Authentication / login required (-32000 is Qoder's Eo.authRequired code).
  if (
    rpcCode === -32000
    || rpcCode === 401
    || status === 401
    || AUTH_TEXT_RE.test(text)
  ) {
    return {
      message: labeled('AUTH', `Qoder 未登录或登录已失效，请在「设置 → ${profile.displayName}」点击账号「登录」通过浏览器授权链接登录后重试${detail !== undefined ? `：${detail}` : ''}`),
      code: 'AUTH',
      ...statusField(ctx),
    }
  }

  // 3. Queue / risk-control limit (10605 / p4 / queue_failed / model_queued / RESOURCE_LIMIT / queueType).
  if (/(?<![0-9])10605(?![0-9])/.test(text) || QUEUE_TEXT_RE.test(text) || P4_TOKEN_RE.test(text)) {
    return {
      message: labeled('RATE_LIMIT', `疑似触发排队风控（10605/p4），请暂缓并发勿频繁换号${detail !== undefined ? `。${detail}` : ''}`),
      code: 'RATE_LIMIT',
      isQueueLimit: true,
      providerRetryAfterMs: QUEUE_LIMIT_RETRY_AFTER_MS,
      ...statusField(ctx),
    }
  }

  // 4. Business quota / credits exhausted codes and messages.
  if (status === 402 || QUOTA_CODE_RE.test(text) || QUOTA_TEXT_RE.test(text)) {
    return {
      message: labeled('QUOTA', detail ?? 'Qoder 额度或 Credits 已用尽，请检查套餐/配额或切换账号'),
      code: 'QUOTA',
      ...statusField(ctx),
    }
  }

  // 5. Context window / attachment count overflow (80411 / 80412).
  if (/(?<![0-9])(?:80411|80412)(?![0-9])/.test(text) || status === 413 || CONTEXT_RE.test(text)) {
    return {
      message: labeled('CONTEXT_WINDOW_EXCEEDED', detail ?? '输入超出模型上下文上限或附件过多，请压缩上下文后重试'),
      code: 'CONTEXT_WINDOW_EXCEEDED',
      ...statusField(ctx),
    }
  }

  // 6. Plain rate limit (HTTP / JSON-RPC 429, Rate limit exceeded, too many requests, 频率限制).
  if (rpcCode === 429 || status === 429 || RATE_LIMIT_TEXT_RE.test(text) || /(?:^|[^0-9])429(?:$|[^0-9])/.test(text)) {
    const reset = parseResetTime(text, now)
    const retryAfter = reset !== undefined
      ? Math.max(1, reset.at - now)
      : ((): number | undefined => {
          const rel = /(?:retry|try\s+again)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(seconds?|s|minutes?|m)\b/i.exec(text)
          if (rel === null) return undefined
          const amount = Number(rel[1])
          if (!Number.isFinite(amount) || amount < 0) return undefined
          return Math.round(amount * (/^(?:m|minute)/i.test(rel[2] ?? '') ? 60_000 : 1_000))
        })()
    const resetNote = reset !== undefined ? `（预计 ${reset.clock} 重置，约 ${reset.minutes} 分钟后）` : ''
    return {
      message: labeled('RATE_LIMIT', `${detail ?? 'Qoder 触发频率限制，请稍后重试'}${resetNote}`),
      code: 'RATE_LIMIT',
      ...statusField(ctx),
      ...retryAfter !== undefined ? { providerRetryAfterMs: retryAfter } : {},
    }
  }

  // 7. Content policy refusal (406 / sensitiveContent).
  if (rpcCode === 406 || status === 406 || REFUSAL_TEXT_RE.test(text)) {
    return {
      message: labeled('REFUSAL', detail ?? 'Qoder 拒绝了本次请求（内容安全策略）'),
      code: 'REFUSAL',
      ...statusField(ctx),
    }
  }

  // 8. Timeout / stalled turn / lock deadline (10408).
  if (/(?<![0-9])10408(?![0-9])/.test(text) || TIMEOUT_TEXT_RE.test(text)) {
    return {
      message: labeled('TIMEOUT', detail ?? 'Qoder 请求超时或无进展超时'),
      code: 'TIMEOUT',
      ...statusField(ctx),
    }
  }

  return undefined
}

/**
 * Classify an arbitrary error thrown while talking to Qoder (JSON-RPC remote
 * error, transport closure, plain `Error`, or error string) into a stable
 * {@link ClassifiedFailure}.
 * @param error - caught error or provider message.
 * @param site - Qoder site (defaults to `cn` for login hints).
 * @returns classified failure.
 */
export function classifyQoderError(error: unknown, site?: QoderSite): ClassifiedFailure {
  const ctx = buildErrorContext(error)
  const now = Date.now()
  const known = matchKnown(ctx, site, now)
  if (known !== undefined) return known

  const detail = cleanProviderMessage(ctx.text) ?? 'Qoder 请求失败'
  if (ctx.isClosed) {
    return { message: labeled('TRANSPORT', detail), code: 'TRANSPORT' }
  }
  if (error instanceof JsonRpcRemoteError || ctx.rpcCode !== undefined) {
    return { message: labeled('SERVER', detail), code: 'SERVER', ...statusField(ctx) }
  }
  if (ctx.status !== undefined && ctx.status >= 500) {
    return { message: labeled('SERVER', detail), code: 'SERVER', ...statusField(ctx) }
  }
  return { message: labeled('SERVER', detail), code: 'SERVER', ...statusField(ctx) }
}

const STDERR_ERROR_HINT_RE = /(?:^|[^0-9])10605(?![0-9])|queue_failed|model_queued|\b401\b|\b403\b|\b429\b|Unauthorized|Authentication|auth_required|Not logged in|Please log in|Both QODER|access token|invalid token|Error:|quota|credits|usage limit|80411|80412|sensitiveContent|context_length_exceeded|prompt is too long|socks5h|Invalid URL protocol|timed out|timeout|Rate limit|频率限制|额度/i

/** Extract error-ish strings from an ACP result `_meta` without touching unrelated metadata. */
function metaErrorText(meta: Record<string, unknown> | undefined, site: QoderSite | undefined): string {
  if (meta === undefined) return ''
  const namespace = siteProfile(site).metaNamespace
  const preferredKeys = [
    `${namespace}/errorMessage`,
    `${namespace}/error`,
    'errorMessage',
    'error',
    'error_message',
    'message',
    'details',
    `${namespace}/outcome`,
    'outcome',
  ]
  const parts: string[] = []
  for (const key of preferredKeys) {
    if (!(key in meta)) continue
    const value = meta[key]
    if (typeof value === 'string' && value.trim().length > 0) parts.push(value)
    else if (isRecord(value)) parts.push(...collectDataText(value))
  }
  for (const key of Object.keys(meta)) {
    if (!/error|outcome|reason|failure/i.test(key)) continue
    const value = meta[key]
    if (typeof value === 'string' && value.trim().length > 0 && !parts.includes(value)) parts.push(value)
  }
  return parts.join('\n')
}

/**
 * Classify a settled `session/prompt` result into a failure when the turn did
 * not succeed cleanly.
 *
 * - `stopReason === 'refusal'` inspects `_meta` and `stderrSlice`; upstream
 *   causes found there become `RATE_LIMIT`/`QUOTA`/`AUTH`/etc., and a true
 *   refusal defaults to `REFUSAL`.
 * - Other stop reasons only surface a failure when `stderrSlice` (or explicit
 *   `_meta` error fields) carries recognizable error signatures, so ordinary
 *   progress/log lines on stderr never turn a good turn into an error.
 * @param result - the ACP prompt result (`stopReason` and `_meta`).
 * @param stderrSlice - stderr emitted since the start of this prompt.
 * @param site - Qoder site (for `_meta` namespace and login hints).
 * @returns the failure, or undefined when there is no failure signal.
 */
export function classifyAcpResult(
  result: { stopReason: string; _meta?: Record<string, unknown> },
  stderrSlice?: string,
  site?: QoderSite,
): ClassifiedFailure | undefined {
  const metaText = metaErrorText(result._meta, site)
  const stderr = typeof stderrSlice === 'string' ? stderrSlice.trim() : ''
  const ctxOf = (text: string): ErrorContext => buildErrorContext(text)
  const now = Date.now()

  if (result.stopReason === 'refusal') {
    const combined = [metaText, stderr].filter(part => part.length > 0).join('\n')
    if (combined.length > 0) {
      const ctx = ctxOf(combined)
      const known = matchKnown(ctx, site, now)
      if (known !== undefined) return known
    }
    const detail = cleanProviderMessage(metaText || stderr)
    return {
      message: labeled('REFUSAL', detail !== undefined && detail.length <= 200 ? `模型拒绝了本次请求：${detail}` : 'Qoder 拒绝了本次请求'),
      code: 'REFUSAL',
    }
  }

  if (stderr.length > 0 && STDERR_ERROR_HINT_RE.test(stderr)) {
    return classifyQoderError(stderr, site)
  }
  if (metaText.trim().length > 0) {
    const known = matchKnown(ctxOf(metaText), site, now)
    if (known !== undefined) return known
    if (/error|fail|denied/i.test(metaText)) return classifyQoderError(metaText, site)
  }
  return undefined
}
