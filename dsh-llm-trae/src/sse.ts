/**
 * Incremental SSE decoder, TRAE SOLO event parser, and disjoint DSH TokenUsage normalizer.
 * @module dsh-llm-trae/sse
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { KNOWN_FAILURE_CODES } from './failure.ts'

/** Raw decoded SSE frame. */
export interface SseEvent {
  event?: string
  data: string
  id?: string
}

/** Incremental SSE decoder supporting CRLF, split chunks, and multi-line data. */
export class SseDecoder {
  private buffer = ''
  private event: string | undefined
  private id: string | undefined
  private data: string[] = []

  push(chunk: string): SseEvent[] {
    this.buffer += chunk
    const out: SseEvent[] = []
    for (;;) {
      const match = /\r?\n/.exec(this.buffer)
      if (match === null || match.index === undefined) break
      const line = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      const frame = this.consumeLine(line)
      if (frame !== undefined) out.push(frame)
    }
    return out
  }

  finish(): SseEvent[] {
    const out: SseEvent[] = []
    if (this.buffer.length > 0) {
      const frame = this.consumeLine(this.buffer)
      this.buffer = ''
      if (frame !== undefined) out.push(frame)
    }
    const trailing = this.dispatch()
    if (trailing !== undefined) out.push(trailing)
    return out
  }

  private consumeLine(line: string): SseEvent | undefined {
    if (line === '') return this.dispatch()
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.event = value
    else if (field === 'data') this.data.push(value)
    else if (field === 'id' && !value.includes('\0')) this.id = value
    return undefined
  }

  private dispatch(): SseEvent | undefined {
    if (this.data.length === 0) {
      this.event = undefined
      return undefined
    }
    const eventName = this.event
    const id = this.id
    const frame: SseEvent = {
      ...(eventName !== undefined && eventName !== '' ? { event: eventName } : {}),
      data: this.data.join('\n'),
      ...(id !== undefined ? { id } : {}),
    }
    this.event = undefined
    this.data = []
    return frame
  }
}

/** Normalized tool-call delta inside a TRAE `output` event. */
export interface TraeToolCallDelta {
  index: number
  id?: string
  name?: string
  argumentsDelta?: string
}

/** Decoded TRAE SOLO stream event. */
export type DecodedTraeEvent =
  | { type: 'queue'; position?: number }
  | { type: 'progress' }
  | { type: 'diagnostic' }
  | { type: 'delta'; text: string; reasoning: string; toolCalls: TraeToolCallDelta[] }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; finishReason?: string }
  | { type: 'error'; code?: number; message: string; extra?: unknown }
  | { type: 'ignore' }

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

function firstNonNeg(...values: unknown[]): number | undefined {
  for (const val of values) {
    const n = nonNegInt(val)
    if (n !== undefined) return n
  }
  return undefined
}

/**
 * Normalize a TRAE `token_usage` payload into DSH's disjoint {@link TokenUsage}.
 * TRAE follows OpenAI's convention where `prompt_tokens` INCLUDES cached tokens,
 * whereas DSH expects `inputTokens` to be strictly uncached input tokens.
 * @param raw - decoded JSON from `event: token_usage`.
 * @returns disjoint DSH usage or undefined when payload is invalid.
 */
export function normalizeUsageToDsh(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const src = raw as Record<string, unknown>
  const promptDetails = typeof src.prompt_tokens_details === 'object' && src.prompt_tokens_details !== null && !Array.isArray(src.prompt_tokens_details)
    ? src.prompt_tokens_details as Record<string, unknown>
    : {}
  const inputDetails = typeof src.input_tokens_details === 'object' && src.input_tokens_details !== null && !Array.isArray(src.input_tokens_details)
    ? src.input_tokens_details as Record<string, unknown>
    : {}

  const promptTokens = firstNonNeg(src.prompt_tokens, src.input_tokens)
  const outputTokens = firstNonNeg(src.completion_tokens, src.output_tokens)
  if (promptTokens === undefined && outputTokens === undefined) return undefined

  const cacheReadTokens = firstNonNeg(
    promptDetails.cached_tokens,
    src.prompt_cache_hit_tokens,
    src.cache_read_input_tokens,
    inputDetails.cached_tokens,
    src.cached_tokens,
  )
  const cacheWriteTokens = firstNonNeg(
    promptDetails.cache_write_tokens,
    src.cache_creation_input_tokens,
    inputDetails.cache_write_tokens,
  )
  const reasoningTokens = firstNonNeg(
    src.reasoning_tokens,
    (typeof src.completion_tokens_details === 'object' && src.completion_tokens_details !== null
      ? (src.completion_tokens_details as Record<string, unknown>).reasoning_tokens
      : undefined),
  )

  const rawPrompt = promptTokens ?? 0
  const uncachedInput = Math.max(0, rawPrompt - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0))
  const out = outputTokens ?? 0
  const totalTokens = firstNonNeg(src.total_tokens) ?? (rawPrompt + out)

  return {
    inputTokens: uncachedInput,
    outputTokens: out,
    totalTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

function parseToolCalls(raw: unknown): TraeToolCallDelta[] {
  if (raw === null || raw === undefined) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const out: TraeToolCallDelta[] = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const fnObj = typeof rec.function_call === 'object' && rec.function_call !== null
      ? rec.function_call as Record<string, unknown>
      : (typeof rec.function === 'object' && rec.function !== null ? rec.function as Record<string, unknown> : undefined)
    const index = typeof rec.index === 'number' && Number.isInteger(rec.index) && rec.index >= 0 ? rec.index : out.length
    const id = typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : undefined
    const name = typeof fnObj?.name === 'string' && fnObj.name.length > 0 ? fnObj.name : undefined
    const argumentsDelta = typeof fnObj?.arguments === 'string' ? fnObj.arguments : undefined
    out.push({
      index,
      ...(id === undefined ? {} : { id }),
      ...(name === undefined ? {} : { name }),
      ...(argumentsDelta === undefined ? {} : { argumentsDelta }),
    })
  }
  return out
}

function parseNumericCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return undefined
}

/**
 * Decode one SSE frame emitted by TRAE SOLO `llm_utils_chat`.
 * @param frame - raw SSE event.
 * @returns typed {@link DecodedTraeEvent}.
 */
export function decodeTraeEvent(frame: SseEvent): DecodedTraeEvent {
  const eventName = (frame.event ?? '').trim()
  const rawText = frame.data.trim()
  if (rawText === '' || rawText === '[DONE]') {
    return rawText === '[DONE]' ? { type: 'done' } : { type: 'ignore' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    if (eventName === 'error') return { type: 'error', message: rawText }
    return { type: 'ignore' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { type: 'ignore' }
  }
  const obj = parsed as Record<string, unknown>

  if (eventName === 'error') {
    const code = parseNumericCode(obj.code)
    const message = typeof obj.message === 'string' ? obj.message : (typeof obj.msg === 'string' ? obj.msg : '')
    return {
      type: 'error',
      ...(code === undefined ? {} : { code }),
      message,
      ...(obj.extra === undefined ? {} : { extra: obj.extra }),
    }
  }

  // Detect error-band code even on unnamed events.
  const embeddedCode = parseNumericCode(obj.code)
  if (embeddedCode !== undefined && (embeddedCode >= 4000 || KNOWN_FAILURE_CODES.has(embeddedCode))) {
    const message = typeof obj.message === 'string' ? obj.message : (typeof obj.msg === 'string' ? obj.msg : '')
    return {
      type: 'error',
      code: embeddedCode,
      message,
      ...(obj.extra === undefined ? {} : { extra: obj.extra }),
    }
  }

  switch (eventName) {
    case 'output': {
      const text = typeof obj.response === 'string' ? obj.response : ''
      const reasoning = typeof obj.reasoning_content === 'string' ? obj.reasoning_content : ''
      const toolCalls = parseToolCalls(obj.tool_calls)
      return { type: 'delta', text, reasoning, toolCalls }
    }
    case 'token_usage': {
      const usage = normalizeUsageToDsh(obj)
      return usage === undefined ? { type: 'ignore' } : { type: 'usage', usage }
    }
    case 'done': {
      const finishReason = typeof obj.finish_reason === 'string' && obj.finish_reason.length > 0
        ? obj.finish_reason
        : undefined
      return { type: 'done', ...(finishReason === undefined ? {} : { finishReason }) }
    }
    case 'queue_begin':
    case 'request_wait_in_queue': {
      const pos = nonNegInt(obj.position)
      return { type: 'queue', ...(pos === undefined ? {} : { position: pos }) }
    }
    case 'progress_notice':
      return { type: 'progress' }
    case 'metadata':
    case 'timing_cost':
    case 'extra_info':
      return { type: 'diagnostic' }
    default:
      return { type: 'ignore' }
  }
}
