/**
 * Per-step token usage extraction and incremental Qoder transcript reader.
 *
 * Qoder's ACP server reports per-turn token totals and per-model breakdowns on
 * `session/prompt` results in two parallel shapes:
 * - `result.usage`: `{ inputTokens, outputTokens, totalTokens, cachedReadTokens, cachedWriteTokens }`
 * - `result._meta.quota`:
 *   - `token_count`: `{ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`
 *   - `model_usage`: `[{ model, token_count: {...} }]`
 *   - `total_credits` (merged by the ACP prompt wrapper via `readSessionQuota`)
 *
 * Both `inputTokens` and `input_tokens` in Qoder CLI 1.2.4 originate from
 * Qoder's unified `inputTokens` normalizer (`Osc`/`Csi`/`Aac`/`dac`/`jCr` →
 * `h3`/`W0n`), which always reports **inclusive** total prompt tokens
 * (`uncached + cacheRead + cacheWrite`, matching `context_usage_ratio =
 * input_tokens / contextWindow`). Cache read/write counts are therefore
 * subtracted to obtain DSH's mutually exclusive `inputTokens` bucket.
 * Qoder CLI 1.2.4 zeroes all token buckets unless `QODER*_EXPOSE_TOKEN_USAGE=1`
 * is present in the child environment.
 *
 * Qoder also persists Anthropic-shaped assistant records synchronously to
 * `<qoderConfigDir>/projects/<slug>/<sessionId>.jsonl` where `message.id` is the
 * model message id and `message.usage` uses snake_case `input_tokens`,
 * `cache_read_input_tokens`, and `cache_creation_input_tokens`.
 * {@link TranscriptUsageTracker} combines incremental JSONL reads with wire
 * `_meta` frames and prompt-result summaries without double counting.
 * @module dsh-llm-qoder-acp/usage
 */

import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { AcpPromptResult } from './acp-process.ts'

/** Qoder `PathUtils` project directory slug byte/length ceiling (`Dg` in CLI 1.2.4). */
const MAX_PROJECT_SLUG_LENGTH = 200

/** Disjoint per-call token sample extracted from Qoder telemetry. */
export interface StepUsageSample {
  /** Unique LLM generation message id when present. */
  messageId?: string
  /** Backend model id reported by Qoder when present. */
  responseModelId?: string
  /** Uncached prompt input tokens (disjoint from cache read/write). */
  inputTokens: number
  /** Completion tokens (includes `reasoningTokens`). */
  outputTokens: number
  /** Prompt cache hit / read tokens. */
  cacheReadTokens: number
  /** Prompt cache creation / write tokens. */
  cacheWriteTokens: number
  /** Reasoning / thinking tokens inside `outputTokens`. */
  reasoningTokens: number
  /** Whether the upstream payload explicitly reported prompt-cache telemetry (including 0). */
  cacheReported?: boolean
  /** Session cumulative credits observed (`_meta.quota.total_credits`) when present. */
  totalCredits?: number
  /** Context occupancy ratio in (0, 1] reported by Qoder 1.2.4 (`context_usage_ratio`). */
  contextUsageRatio?: number
}

/** Aggregated usage across the model call(s) of a single DSH step. */
export interface StepUsageBatch {
  /** Number of distinct model calls aggregated into `sample` (>= 1). */
  calls: number
  /** Summed disjoint token buckets across `calls`. */
  sample: StepUsageSample
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function finiteUnitRatio(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : undefined
}

function firstPositive(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return 0
}

function firstNonNegative(...values: unknown[]): number | undefined {
  for (const value of values) {
    const num = finiteNonNegative(value)
    if (num !== undefined) return num
  }
  return undefined
}

function sumTokenDetails(details: unknown, keys: readonly string[]): number {
  const list = Array.isArray(details) ? details : [details]
  let sum = 0
  for (const entry of list) {
    if (!isRecord(entry)) continue
    for (const key of keys) {
      const value = finiteNonNegative(entry[key])
      if (value !== undefined) {
        sum += value
        break
      }
    }
  }
  return sum
}

function hasTokenDetailField(details: unknown, keys: readonly string[]): boolean {
  const list = Array.isArray(details) ? details : [details]
  for (const entry of list) {
    if (!isRecord(entry)) continue
    for (const key of keys) {
      if (finiteNonNegative(entry[key]) !== undefined) return true
    }
  }
  return false
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Compress a canonical workspace path into Qoder's `<configDir>/projects`
 * directory slug (`Dg` in `@qoder-ai/qodercli` 1.2.4):
 * every non-alphanumeric character becomes `-`; strings of 200 JS code units
 * or fewer pass through unchanged, and longer slugs truncate to 200 code
 * units and append `-<djb2 hash base36>`.
 * @param canonicalWorkspacePath - resolved workspace path.
 * @returns directory slug.
 */
export function compressWorkspacePathName(canonicalWorkspacePath: string): string {
  const slug = canonicalWorkspacePath.replace(/[^a-zA-Z0-9]/g, '-')
  if (slug.length <= MAX_PROJECT_SLUG_LENGTH) return slug
  let hash = 5381
  for (let i = 0; i < canonicalWorkspacePath.length; i++) {
    hash = (33 * hash) ^ canonicalWorkspacePath.charCodeAt(i)
  }
  return `${slug.slice(0, MAX_PROJECT_SLUG_LENGTH)}-${Math.abs(hash).toString(36)}`
}

/**
 * Resolve `<qoderConfigDir>/projects/<slug>` for a session workspace.
 * @param qoderConfigDir - Qoder global config directory (`~/.qoder-cn` or `~/.qoder` or `QODER*_CONFIG_DIR`).
 * @param workspacePath - session scratch workspace path.
 * @returns project transcript directory path.
 */
export function resolveProjectTranscriptDir(qoderConfigDir: string, workspacePath: string): string {
  return join(qoderConfigDir, 'projects', compressWorkspacePathName(workspacePath))
}

/**
 * Resolve `<qoderConfigDir>/projects/<slug>/<acpSessionId>.jsonl`.
 * @param qoderConfigDir - Qoder global config directory.
 * @param workspacePath - session scratch workspace path.
 * @param acpSessionId - Qoder ACP session id.
 * @returns transcript JSONL file path.
 */
export function resolveSessionTranscriptPath(qoderConfigDir: string, workspacePath: string, acpSessionId: string): string {
  return join(resolveProjectTranscriptDir(qoderConfigDir, workspacePath), `${acpSessionId}.jsonl`)
}

/**
 * Remove a scratch workspace's `projects/<slug>` transcript directory after
 * its ACP process has exited.
 * @param projectTranscriptDir - directory returned by {@link resolveProjectTranscriptDir}.
 */
export function removeProjectTranscriptDir(projectTranscriptDir: string | undefined): void {
  if (projectTranscriptDir === undefined || projectTranscriptDir.trim().length === 0) return
  rmSync(projectTranscriptDir, { recursive: true, force: true })
}

/**
 * Remove Qoder's `projects/<slug>` transcript directories for both the logical
 * workspace path and its symlink-resolved `realpathSync` path (on macOS,
 * `/var/folders/...` vs `/private/var/folders/...` produce distinct slugs
 * depending on whether Qoder runs via ACP or interactive TUI).
 * @param qoderConfigDir - Qoder global config directory.
 * @param workspacePath - workspace directory path.
 */
export function removeWorkspaceTranscriptDirs(qoderConfigDir: string, workspacePath: string | undefined): void {
  if (workspacePath === undefined || workspacePath.trim().length === 0) return
  const logical = resolveProjectTranscriptDir(qoderConfigDir, workspacePath)
  removeProjectTranscriptDir(logical)
  try {
    const resolved = realpathSync(workspacePath)
    if (resolved !== workspacePath) {
      const canonical = resolveProjectTranscriptDir(qoderConfigDir, resolved)
      if (canonical !== logical) removeProjectTranscriptDir(canonical)
    }
  } catch {
    // Workspace may already have been removed; logical path was cleaned above.
  }
}

/**
 * Extract one disjoint {@link StepUsageSample} from Qoder's raw and/or
 * normalized usage objects.
 *
 * OpenAI-style payloads (`prompt_tokens`, `inputTokensDetails`,
 * `prompt_cache_*`) report inclusive input and have `cacheRead + cacheWrite`
 * subtracted. Anthropic-style payloads (`input_tokens` / camelCase `inputTokens`
 * from Qoder's Anthropic-normalized pipeline without OpenAI markers) already
 * report uncached input and are kept as-is.
 * @param rawUsage - raw or primary usage object.
 * @param normalizedUsage - optional secondary normalized usage object.
 * @param meta - optional message id, backend model id, and cumulative credits.
 * @returns normalized sample, or undefined when no non-zero token counts exist.
 */
export function extractUsageSample(
  rawUsage: unknown,
  normalizedUsage?: unknown,
  meta?: {
    messageId?: string | undefined
    responseModelId?: string | undefined
    totalCredits?: number | undefined
  },
): StepUsageSample | undefined {
  const raw = isRecord(rawUsage) ? rawUsage : (isRecord(normalizedUsage) ? normalizedUsage : undefined)
  const norm = isRecord(normalizedUsage) ? normalizedUsage : raw
  if (raw === undefined || norm === undefined) return undefined

  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const completionDetails = isRecord(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : (isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined)
  const normCompletionDetails = isRecord(norm.completion_tokens_details)
    ? norm.completion_tokens_details
    : (isRecord(norm.output_tokens_details) ? norm.output_tokens_details : undefined)

  const cacheRead = Math.round(firstPositive(
    raw.cache_read_input_tokens,
    raw.cacheReadInputTokens,
    raw.cachedReadTokens,
    norm.cache_read_input_tokens,
    norm.cacheReadInputTokens,
    norm.cachedReadTokens,
    sumTokenDetails(raw.inputTokensDetails, ['cached_tokens', 'cachedTokens', 'cache_read_tokens']),
    sumTokenDetails(norm.inputTokensDetails, ['cached_tokens', 'cachedTokens', 'cache_read_tokens']),
    promptDetails?.cached_tokens,
    raw.prompt_cache_hit_tokens,
    raw.cached_tokens,
  ))

  const cacheWrite = Math.round(firstPositive(
    raw.cache_creation_input_tokens,
    raw.cacheCreationInputTokens,
    raw.cachedWriteTokens,
    norm.cache_creation_input_tokens,
    norm.cacheCreationInputTokens,
    norm.cachedWriteTokens,
    raw.prompt_cache_write_tokens,
    raw.prompt_cache_write_tokens,
  ))

  const grossInput = firstNonNegative(
    raw.inputTokens,
    norm.inputTokens,
    raw.prompt_tokens,
    norm.prompt_tokens,
    raw.input_tokens,
    norm.input_tokens,
    raw.promptTokens,
    norm.promptTokens,
  )
  const rawOutput = firstNonNegative(
    raw.outputTokens,
    norm.outputTokens,
    raw.completion_tokens,
    norm.completion_tokens,
    raw.output_tokens,
    norm.output_tokens,
  )
  if (grossInput === undefined && rawOutput === undefined) return undefined

  const cacheReadFieldPresent = firstNonNegative(
    raw.cache_read_input_tokens,
    raw.cacheReadInputTokens,
    raw.cachedReadTokens,
    norm.cache_read_input_tokens,
    norm.cacheReadInputTokens,
    norm.cachedReadTokens,
    promptDetails?.cached_tokens,
    raw.prompt_cache_hit_tokens,
    raw.cached_tokens,
  ) !== undefined
    || hasTokenDetailField(raw.inputTokensDetails, ['cached_tokens', 'cachedTokens', 'cache_read_tokens'])
    || hasTokenDetailField(norm.inputTokensDetails, ['cached_tokens', 'cachedTokens', 'cache_read_tokens'])

  const cacheReported = cacheReadFieldPresent || cacheRead > 0 || cacheWrite > 0
  const cacheTotal = cacheRead + cacheWrite

  const inclusiveInput = 'prompt_tokens' in raw
    || 'prompt_tokens' in norm
    || 'promptTokens' in raw
    || 'promptTokens' in norm
    || 'prompt_tokens_details' in raw
    || 'prompt_cache_hit_tokens' in raw
    || 'prompt_cache_miss_tokens' in raw
    || 'inputTokensDetails' in raw
    || 'inputTokensDetails' in norm
    || (grossInput !== undefined && grossInput >= cacheTotal)

  const inputTokens = Math.max(
    0,
    Math.round((grossInput ?? 0) - (inclusiveInput ? cacheTotal : 0)),
  )
  const outputTokens = Math.max(0, Math.round(rawOutput ?? 0))

  if (inputTokens === 0 && outputTokens === 0 && cacheRead === 0 && cacheWrite === 0) {
    return undefined
  }

  const rawReasoning = Math.round(firstPositive(
    sumTokenDetails(normCompletionDetails, ['reasoning_tokens', 'reasoningTokens', 'thought_tokens', 'thoughtTokens']),
    sumTokenDetails(norm.outputTokensDetails, ['reasoning_tokens', 'reasoningTokens', 'thought_tokens', 'thoughtTokens']),
    sumTokenDetails(raw.outputTokensDetails, ['reasoning_tokens', 'reasoningTokens', 'thought_tokens', 'thoughtTokens']),
    completionDetails?.reasoning_tokens,
    completionDetails?.reasoningTokens,
    completionDetails?.thought_tokens,
    raw.completion_thinking_tokens,
    raw.reasoning_tokens,
    raw.reasoningTokens,
    raw.thoughtTokens,
  ))
  const reasoningTokens = rawReasoning > 0 ? Math.min(outputTokens, rawReasoning) : 0

  const messageId = nonEmptyString(meta?.messageId)
  const responseModelId = nonEmptyString(meta?.responseModelId)
  const totalCredits = finiteNonNegative(meta?.totalCredits) ?? finiteNonNegative(raw.total_credits) ?? finiteNonNegative(norm.total_credits)
  const contextUsageRatio = finiteUnitRatio(raw.context_usage_ratio)
    ?? finiteUnitRatio(raw.contextUsageRatio)
    ?? finiteUnitRatio(norm.context_usage_ratio)
    ?? finiteUnitRatio(norm.contextUsageRatio)
  return {
    ...messageId !== undefined ? { messageId } : {},
    ...responseModelId !== undefined ? { responseModelId } : {},
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens,
    ...cacheReported ? { cacheReported: true } : {},
    ...totalCredits !== undefined ? { totalCredits } : {},
    ...contextUsageRatio !== undefined ? { contextUsageRatio } : {},
  }
}

/**
 * Extract per-step usage from a Qoder `session/prompt` result.
 *
 * Reads `result.usage` (`inputTokens`/`outputTokens`/`cachedReadTokens`/`cachedWriteTokens`)
 * alongside `result._meta.quota` (`token_count`, `model_usage`, `total_credits`)
 * into DSH's mutually exclusive token buckets and attaches `totalCredits` when
 * finite and non-negative.
 * @param result - the `session/prompt` result.
 * @returns normalized sample, or undefined when no usage is present.
 */
export function extractUsageFromPromptResult(result: AcpPromptResult): StepUsageSample | undefined {
  const usage = isRecord(result.usage) ? result.usage : undefined
  const metaRecord = isRecord(result._meta) ? result._meta : undefined
  const quota = metaRecord !== undefined && isRecord(metaRecord.quota) ? metaRecord.quota : undefined
  // `token_count` may be an object `{input_tokens,...}` or a scalar total token count.
  const tokenCount = quota !== undefined && isRecord(quota.token_count) ? quota.token_count : undefined

  // `model_usage` arrives either as `[{model, token_count}]` or as a record
  // `{[modelId]: {input_tokens, cache_read_tokens, ...}}` depending on the build.
  const modelEntries: { model?: string; tc: Record<string, unknown> }[] = []
  const rawModelUsage = quota?.model_usage
  if (Array.isArray(rawModelUsage)) {
    for (const entry of rawModelUsage) {
      if (!isRecord(entry)) continue
      const tc = isRecord(entry.token_count) ? entry.token_count : entry
      modelEntries.push({ ...typeof entry.model === 'string' ? { model: entry.model } : {}, tc })
    }
  } else if (isRecord(rawModelUsage)) {
    for (const [model, entry] of Object.entries(rawModelUsage)) {
      if (!isRecord(entry)) continue
      const tc = isRecord(entry.token_count) ? entry.token_count : entry
      modelEntries.push({ model, tc })
    }
  }

  let modelSumInput = 0
  let modelSumOutput = 0
  let modelSumRead = 0
  let modelSumWrite = 0
  let modelUsageHasTokens = false
  let modelUsageHasCacheRead = false
  let modelUsageHasCacheWrite = false
  let responseModelId: string | undefined
  for (const { model: rawModel, tc } of modelEntries) {
    const model = nonEmptyString(rawModel)
    if (model !== undefined) responseModelId = model
    const input = finiteNonNegative(tc.input_tokens) ?? finiteNonNegative(tc.inputTokens) ?? 0
    const output = finiteNonNegative(tc.output_tokens) ?? finiteNonNegative(tc.outputTokens) ?? 0
    const readVal = finiteNonNegative(tc.cache_read_input_tokens) ?? finiteNonNegative(tc.cache_read_tokens)
    const writeVal = finiteNonNegative(tc.cache_creation_input_tokens) ?? finiteNonNegative(tc.cache_write_tokens)
    if (readVal !== undefined) modelUsageHasCacheRead = true
    if (writeVal !== undefined) modelUsageHasCacheWrite = true
    const read = readVal ?? 0
    const write = writeVal ?? 0
    if (input > 0 || output > 0 || read > 0 || write > 0) modelUsageHasTokens = true
    modelSumInput += input
    modelSumOutput += output
    modelSumRead += read
    modelSumWrite += write
  }

  const rawUsage: Record<string, unknown> = {
    inputTokens: firstNonNegative(
      usage?.inputTokens,
      tokenCount?.input_tokens,
      usage?.input_tokens,
      tokenCount?.inputTokens,
      modelUsageHasTokens ? modelSumInput : undefined,
    ),
    outputTokens: firstNonNegative(
      usage?.outputTokens,
      tokenCount?.output_tokens,
      usage?.output_tokens,
      tokenCount?.outputTokens,
      modelUsageHasTokens ? modelSumOutput : undefined,
    ),
    cachedReadTokens: firstNonNegative(
      usage?.cachedReadTokens,
      usage?.cacheReadTokens,
      tokenCount?.cache_read_input_tokens,
      tokenCount?.cache_read_tokens,
      usage?.cache_read_input_tokens,
      modelUsageHasCacheRead ? modelSumRead : undefined,
    ),
    cachedWriteTokens: firstNonNegative(
      usage?.cachedWriteTokens,
      usage?.cacheWriteTokens,
      tokenCount?.cache_creation_input_tokens,
      tokenCount?.cache_write_tokens,
      usage?.cache_creation_input_tokens,
      modelUsageHasCacheWrite ? modelSumWrite : undefined,
    ),
    context_usage_ratio: finiteUnitRatio(usage?.context_usage_ratio)
      ?? finiteUnitRatio(usage?.contextUsageRatio)
      ?? finiteUnitRatio(quota?.context_usage_ratio)
      ?? finiteUnitRatio(quota?.contextUsageRatio)
      ?? finiteUnitRatio(metaRecord?.context_usage_ratio)
      ?? finiteUnitRatio(metaRecord?.contextUsageRatio),
  }
  // Strip undefined numeric keys so `extractUsageSample` treats them as absent.
  for (const key of Object.keys(rawUsage)) {
    if (rawUsage[key] === undefined) delete rawUsage[key]
  }

  const totalCredits = finiteNonNegative(quota?.total_credits)
    ?? finiteNonNegative(quota?.totalCredits)
    ?? finiteNonNegative(metaRecord?.total_credits)
  const messageId = nonEmptyString(metaRecord?.messageId)
  return extractUsageSample(rawUsage, undefined, {
    messageId,
    responseModelId: nonEmptyString(metaRecord?.responseModelId) ?? responseModelId,
    totalCredits,
  })
}

/**
 * Convert an aggregated {@link StepUsageBatch} into DSH's {@link TokenUsage}.
 * When `calls > 1`, buckets are scaled per call so DSH's context meter and
 * decode-speed statistics reflect a single model call's window.
 * @param batch - aggregated step usage batch.
 * @returns DSH `TokenUsage` payload.
 */
export function toTokenUsage(batch: StepUsageBatch): TokenUsage {
  const scale = Math.max(1, batch.calls)
  const { sample } = batch
  const inputTokens = Math.max(0, Math.round(sample.inputTokens / scale))
  const cacheReadTokens = Math.max(0, Math.round(sample.cacheReadTokens / scale))
  const cacheWriteTokens = Math.max(0, Math.round(sample.cacheWriteTokens / scale))
  const outputTokens = Math.max(0, Math.round(sample.outputTokens / scale))
  const reasoningTokens = sample.reasoningTokens > 0
    ? Math.min(outputTokens, Math.round(sample.reasoningTokens / scale))
    : 0
  const reportCacheRead = sample.cacheReported === true || cacheReadTokens > 0
  return {
    inputTokens,
    outputTokens,
    ...reportCacheRead ? { cacheReadTokens } : {},
    ...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
    ...reasoningTokens > 0 ? { reasoningTokens } : {},
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
  }
}

/** Total prompt context pressure (`uncachedInput + cacheRead + cacheWrite`) of one `TokenUsage`. */
export function promptContextTokens(usage: TokenUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

interface TranscriptTelemetry {
  sample?: StepUsageSample
  messageId?: string
  responseModelId?: string
  totalCredits?: number
  stepCredits?: number
  contextUsageRatio?: number
}

function parseTranscriptLine(line: string): TranscriptTelemetry | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.isApiErrorMessage === true) return undefined
  const providerData = isRecord(parsed.providerData) ? parsed.providerData : undefined
  if (providerData?.agent === 'compact') return undefined

  const message = isRecord(parsed.message) ? parsed.message : undefined
  const type = nonEmptyString(parsed.type)
  const role = nonEmptyString(message?.role)
  if (type !== undefined && type !== 'assistant' && role !== 'assistant' && providerData === undefined) return undefined
  if (type === undefined && role !== 'assistant' && providerData === undefined) return undefined

  const messageUsage = message !== undefined && isRecord(message.usage) ? message.usage : undefined
  const topUsage = isRecord(parsed.usage) ? parsed.usage : undefined
  const rawUsage = providerData?.rawUsage ?? messageUsage ?? topUsage
  const normUsage = providerData?.usage ?? messageUsage ?? topUsage
  if (rawUsage === undefined && normUsage === undefined) return undefined

  // Multiple content-block transcript lines of one model response share message.id;
  // deduplicating by messageId prevents counting the same generation more than once.
  const messageId = nonEmptyString(message?.id)
    ?? nonEmptyString(providerData?.messageId)
    ?? nonEmptyString(parsed.messageId)
    ?? nonEmptyString(parsed.uuid)
  const responseModelId = nonEmptyString(message?.model) ?? nonEmptyString(providerData?.model) ?? nonEmptyString(parsed.model)
  const totalCredits = finiteNonNegative(parsed.total_credits) ?? finiteNonNegative(messageUsage?.total_credits)
  const stepCredits = finiteNonNegative(messageUsage?.credits) ?? finiteNonNegative(topUsage?.credits)
  const contextUsageRatio = finiteUnitRatio(messageUsage?.context_usage_ratio)
    ?? finiteUnitRatio(messageUsage?.contextUsageRatio)
    ?? finiteUnitRatio(topUsage?.context_usage_ratio)
    ?? finiteUnitRatio(topUsage?.contextUsageRatio)
  const sample = extractUsageSample(rawUsage, normUsage, { messageId, responseModelId, totalCredits })
  if (sample === undefined && totalCredits === undefined && stepCredits === undefined && contextUsageRatio === undefined) {
    return undefined
  }
  return {
    ...sample !== undefined ? { sample } : {},
    ...messageId !== undefined ? { messageId } : {},
    ...responseModelId !== undefined ? { responseModelId } : {},
    ...totalCredits !== undefined ? { totalCredits } : {},
    ...stepCredits !== undefined ? { stepCredits } : {},
    ...contextUsageRatio !== undefined ? { contextUsageRatio } : {},
  }
}

/**
 * Per-session usage tracker combining incremental reads of
 * `<acpSessionId>.jsonl` with wire `usage_update._meta` samples and
 * `session/prompt` result summaries, deduplicated by `messageId` and tracking
 * the most recently observed cumulative session credits (`latestCredits()`)
 * and context occupancy ratio (`latestContextUsageRatio()`).
 */
export class TranscriptUsageTracker {
  readonly transcriptPath: string
  private byteOffset = 0
  private readonly seenMessageIds = new Set<string>()
  private readonly seenCreditIds = new Set<string>()
  private wireQueue: StepUsageSample[] = []
  private promptQueue: StepUsageSample[] = []
  private lastCredits: number | undefined
  private accumulatedStepCredits = 0
  private hasStepCredits = false
  private lastContextUsageRatio: number | undefined
  private lastResponseModelId: string | undefined
  private turnConsumed = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    samples: 0,
  }

  private resetTurnConsumed(): void {
    this.turnConsumed = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      samples: 0,
    }
  }

  /** @param transcriptPath - path to `<acpSessionId>.jsonl` (optional when only prompt results are used). */
  constructor(transcriptPath = '') {
    this.transcriptPath = transcriptPath
  }

  /** Whether the session JSONL file currently exists on disk. */
  hasTranscriptFile(): boolean {
    return this.transcriptPath.length > 0 && existsSync(this.transcriptPath)
  }

  /** Most recently observed session cumulative credits (`total_credits`), if any. */
  latestCredits(): number | undefined {
    return this.lastCredits ?? (this.hasStepCredits ? this.accumulatedStepCredits : undefined)
  }

  /** Most recently observed context occupancy ratio in (0, 1] (`context_usage_ratio`). */
  latestContextUsageRatio(): number | undefined {
    return this.lastContextUsageRatio
  }

  /** Most recently observed backend response model id, if any. */
  latestResponseModelId(): string | undefined {
    return this.lastResponseModelId
  }

  /**
   * Record a wire `usage_update._meta` object when it carries per-call `usage`
   * or `quota` telemetry.
   * @param meta - `update._meta` from a `usage_update` notification.
   */
  pushWireMeta(meta: Record<string, unknown> | undefined): void {
    if (!isRecord(meta)) return
    const quota = isRecord(meta.quota) ? meta.quota : undefined
    const quotaCredits = quota !== undefined
      ? (finiteNonNegative(quota.total_credits) ?? finiteNonNegative(quota.totalCredits))
      : undefined
    if (quotaCredits !== undefined) this.lastCredits = quotaCredits

    if (isRecord(meta.usage)) {
      const messageId = nonEmptyString(meta['qoder/messageId'])
        ?? nonEmptyString(meta['qodercn/messageId'])
        ?? nonEmptyString(meta.messageId)
      const responseModelId = nonEmptyString(meta['qoder/responseModelId'])
        ?? nonEmptyString(meta['qodercn/responseModelId'])
        ?? nonEmptyString(meta.responseModelId)
      const sample = extractUsageSample(meta.usage, undefined, { messageId, responseModelId, totalCredits: quotaCredits })
      if (sample !== undefined) this.wireQueue.push(sample)
      return
    }

    if (quota !== undefined) {
      const sample = extractUsageFromPromptResult({ stopReason: 'end_turn', _meta: meta })
      if (sample !== undefined) this.wireQueue.push(sample)
    }
  }

  /**
   * Record a `session/prompt` result summary (`usage` and `_meta.quota`).
   * Prompt results summarize the whole ACP turn; {@link consumeStepBatch}
   * prefers fresh per-call transcript/wire samples when available and falls
   * back to these summaries so the same tokens are never counted twice.
   * @param result - the `session/prompt` result.
   */
  pushPromptResult(result: AcpPromptResult): void {
    const sample = extractUsageFromPromptResult(result)
    if (sample !== undefined) {
      if (sample.totalCredits !== undefined) this.lastCredits = sample.totalCredits
      if (sample.contextUsageRatio !== undefined) this.lastContextUsageRatio = sample.contextUsageRatio
      this.promptQueue.push(sample)
    } else {
      const usageRecord = isRecord(result.usage) ? result.usage : undefined
      const metaRecord = isRecord(result._meta) ? result._meta : undefined
      const quota = metaRecord !== undefined && isRecord(metaRecord.quota) ? metaRecord.quota : undefined
      const credits = quota !== undefined ? finiteNonNegative(quota.total_credits) : undefined
      if (credits !== undefined) this.lastCredits = credits
      const ratio = finiteUnitRatio(usageRecord?.context_usage_ratio)
        ?? finiteUnitRatio(usageRecord?.contextUsageRatio)
        ?? finiteUnitRatio(quota?.context_usage_ratio)
        ?? finiteUnitRatio(quota?.contextUsageRatio)
        ?? finiteUnitRatio(metaRecord?.context_usage_ratio)
        ?? finiteUnitRatio(metaRecord?.contextUsageRatio)
      if (ratio !== undefined) this.lastContextUsageRatio = ratio
    }
  }

  /**
   * Consume all new model-step usage samples committed since the previous step.
   * @param options - pass `{ allowPromptFallback: false }` to poll only per-call
   *   transcript/wire telemetry without prematurely draining the whole-turn
   *   `session/prompt` summary.
   * @returns aggregated step batch, or undefined when no new samples exist.
   */
  consumeStepBatch(options?: { allowPromptFallback?: boolean }): StepUsageBatch | undefined {
    const allowPromptFallback = options?.allowPromptFallback !== false
    const transcriptSamples: StepUsageSample[] = []
    this.readNewTranscriptSamples(transcriptSamples)

    const wireSamples: StepUsageSample[] = []
    if (this.wireQueue.length > 0) {
      const pending = this.wireQueue.splice(0)
      for (const sample of pending) {
        if (sample.messageId !== undefined && this.seenMessageIds.has(sample.messageId)) continue
        if (sample.messageId !== undefined) this.seenMessageIds.add(sample.messageId)
        wireSamples.push(sample)
      }
    }

    let collected: StepUsageSample[]
    if (transcriptSamples.length > 0 || wireSamples.length > 0) {
      // Per-call samples already account for the model calls of this step; drop
      // whole-turn prompt summaries queued so far so they are not double-counted.
      const turnEnded = this.promptQueue.length > 0
      this.promptQueue = []
      collected = [...transcriptSamples, ...wireSamples]
      if (turnEnded) {
        this.resetTurnConsumed()
      } else {
        for (const sample of collected) {
          this.turnConsumed.inputTokens += sample.inputTokens
          this.turnConsumed.outputTokens += sample.outputTokens
          this.turnConsumed.cacheReadTokens += sample.cacheReadTokens
          this.turnConsumed.cacheWriteTokens += sample.cacheWriteTokens
          this.turnConsumed.reasoningTokens += sample.reasoningTokens
          this.turnConsumed.samples += 1
        }
      }
    } else if (allowPromptFallback) {
      const summaries = this.promptQueue.splice(0)
      if (summaries.length === 0) return undefined
      if (this.turnConsumed.samples > 0) {
        const last = summaries[summaries.length - 1] as StepUsageSample
        const deltaInput = Math.max(0, last.inputTokens - this.turnConsumed.inputTokens)
        const deltaOutput = Math.max(0, last.outputTokens - this.turnConsumed.outputTokens)
        const deltaRead = Math.max(0, last.cacheReadTokens - this.turnConsumed.cacheReadTokens)
        const deltaWrite = Math.max(0, last.cacheWriteTokens - this.turnConsumed.cacheWriteTokens)
        const deltaReasoning = Math.max(0, last.reasoningTokens - this.turnConsumed.reasoningTokens)
        this.resetTurnConsumed()
        if (deltaInput === 0 && deltaOutput === 0 && deltaRead === 0 && deltaWrite === 0) {
          return undefined
        }
        collected = [{
          ...last,
          inputTokens: deltaInput,
          outputTokens: deltaOutput,
          cacheReadTokens: deltaRead,
          cacheWriteTokens: deltaWrite,
          reasoningTokens: deltaReasoning,
        }]
      } else {
        this.resetTurnConsumed()
        collected = summaries
      }
    } else {
      return undefined
    }

    if (collected.length === 0) return undefined

    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let reasoningTokens = 0
    let allCacheReported = true
    let messageId: string | undefined
    let responseModelId: string | undefined
    let totalCredits = this.lastCredits
    let contextUsageRatio: number | undefined
    for (const sample of collected) {
      inputTokens += sample.inputTokens
      outputTokens += sample.outputTokens
      cacheReadTokens += sample.cacheReadTokens
      cacheWriteTokens += sample.cacheWriteTokens
      reasoningTokens += sample.reasoningTokens
      if (sample.cacheReported !== true && sample.cacheReadTokens === 0 && sample.cacheWriteTokens === 0) {
        allCacheReported = false
      }
      if (sample.messageId !== undefined) messageId = sample.messageId
      if (sample.responseModelId !== undefined) responseModelId = sample.responseModelId
      if (sample.totalCredits !== undefined) totalCredits = sample.totalCredits
      if (sample.contextUsageRatio !== undefined) contextUsageRatio = sample.contextUsageRatio
    }
    if (totalCredits !== undefined) this.lastCredits = totalCredits

    return {
      calls: collected.length,
      sample: {
        ...messageId !== undefined ? { messageId } : {},
        ...responseModelId !== undefined ? { responseModelId } : {},
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        ...allCacheReported ? { cacheReported: true } : {},
        ...totalCredits !== undefined ? { totalCredits } : {},
        ...contextUsageRatio !== undefined ? { contextUsageRatio } : {},
      },
    }
  }

  private readNewTranscriptSamples(target: StepUsageSample[]): void {
    if (!this.hasTranscriptFile()) return
    let fd: number | undefined
    try {
      fd = openSync(this.transcriptPath, 'r')
      const { size } = fstatSync(fd)
      if (size < this.byteOffset) this.byteOffset = 0
      if (size === this.byteOffset) return
      const length = size - this.byteOffset
      const buffer = Buffer.allocUnsafe(length)
      const bytesRead = readSync(fd, buffer, 0, length, this.byteOffset)
      if (bytesRead <= 0) return
      const slice = buffer.subarray(0, bytesRead)
      const lastNewline = slice.lastIndexOf(0x0a)
      if (lastNewline < 0) return
      const completeBytes = lastNewline + 1
      this.byteOffset += completeBytes
      const text = slice.subarray(0, completeBytes).toString('utf8')
      let lineIndex = 0
      for (const rawLine of text.split('\n')) {
        lineIndex += 1
        const line = rawLine.trim()
        if (line.length === 0) continue
        const telemetry = parseTranscriptLine(line)
        if (telemetry === undefined) continue
        const duplicate = telemetry.messageId !== undefined && this.seenMessageIds.has(telemetry.messageId)
        if (telemetry.responseModelId !== undefined) this.lastResponseModelId = telemetry.responseModelId
        if (telemetry.contextUsageRatio !== undefined) this.lastContextUsageRatio = telemetry.contextUsageRatio
        if (!duplicate && telemetry.totalCredits !== undefined) this.lastCredits = telemetry.totalCredits
        if (telemetry.stepCredits !== undefined) {
          const creditKey = telemetry.messageId ?? `offset:${this.byteOffset}:${lineIndex}:${telemetry.stepCredits}`
          if (!this.seenCreditIds.has(creditKey)) {
            this.seenCreditIds.add(creditKey)
            this.accumulatedStepCredits += telemetry.stepCredits
            this.hasStepCredits = true
          }
        }
        const sample = telemetry.sample
        if (sample === undefined) continue
        if (sample.messageId !== undefined) {
          if (this.seenMessageIds.has(sample.messageId)) continue
          this.seenMessageIds.add(sample.messageId)
        }
        if (sample.totalCredits !== undefined) this.lastCredits = sample.totalCredits
        target.push(sample)
      }
    } catch {
      // Best-effort local telemetry read; prompt-result/wire fallback still works.
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
  }
}
