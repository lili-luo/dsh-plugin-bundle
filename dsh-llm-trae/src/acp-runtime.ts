/**
 * `TraeAcpRuntime`: TRAE CLI (`traecli` / `traex`) ACP v1 runtime supporting
 * `acp_native` (TRAE native file/command tools + optional DSH MCP tools) and
 * `acp_bridge` (DSH-only tools over loopback MCP with fail-closed permissions).
 * @module dsh-llm-trae/acp-runtime
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, RequestMessage, StreamChunk, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AcpPermissionMode, AcpPermissionPolicy, Effort, McpTransport } from './config.ts'
import { EFFORTS } from './config.ts'
import { TraeError, classifyAcpError } from './failure.ts'
import { syncTraeCliAuth } from './acp-auth-sync.ts'
import type { StoredTraeCredential } from './auth.ts'
import type { TraeBinaryProbe } from './preflight.ts'
import {
  AcpProcess,
  buildTraeAcpArgs,
  buildTraeChildEnv,
  extractDshPolicy,
  nodeSubprocess,
  resolveNativeWireMode,
} from './acp-process.ts'
import type {
  AcpConfigOption,
  AcpMcpServer,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpPromptBlock,
  AcpPromptResult,
  AcpSessionUpdate,
  DshSessionPolicy,
  SubprocessHandle,
  SubprocessSpawner,
} from './acp-process.ts'
import { JsonRpcRemoteError } from './jsonrpc.ts'
import { McpBridge } from './mcp-bridge.ts'
import type { BridgeCallRequest, BridgeContent, BridgeTool, BridgeToolResult } from './mcp-bridge.ts'

/** One model entry advertised by TRAE CLI. */
export interface AcpModelInfo {
  id: string
  configName: string
  name: string
  description: string
  contextWindow: number
  maxContextWindow: number
  supportsMaxMode: boolean
  supportsImages: boolean
  consumptionRate?: number
  efforts: readonly Effort[]
  defaultEffort?: Effort
  allowedIdentities?: number[]
}

/** Subprocess spawner contract. */
export interface SubprocessLike {
  spawn(spec: {
    command: string
    args?: readonly string[]
    cwd?: string
    env?: Record<string, string | undefined>
    stdin?: 'pipe' | 'ignore'
    stdout?: 'pipe' | 'ignore'
    stderr?: 'pipe' | 'ignore'
  }): {
    stdin: NodeJS.WritableStream | null
    stdout: NodeJS.ReadableStream | null
    stderr: NodeJS.ReadableStream | null
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
    terminate(signal?: NodeJS.Signals): Promise<void> | void
  }
}

export interface ResolvedImage { data: string; mimeType: string }

/** Resolves a DSH image attachment block to inline base64 bytes. */
export type ImageResolver = (block: Extract<ContentBlock, { type: 'image' }>) => Promise<ResolvedImage | undefined>

export interface TraeAcpRuntimeOptions {
  configDir: string
  binaryProbe: () => TraeBinaryProbe
  acpEnv: () => Record<string, string>
  permissionMode: () => AcpPermissionMode
  permissionPolicy: () => AcpPermissionPolicy
  mcpTransport: () => McpTransport
  maxLiveSessions: number
  maxConcurrentPerAccount: number
  idleSessionTtlMs: number
  subagentSessionTtlMs: number
  acpMaxIdleMs: number
  subprocess?: SubprocessLike
  readImage?: ImageResolver
  log?: { info(msg: string): void; warn(msg: string): void }
}

const MODEL_CONFIG_ID = 'model'
const EFFORT_CONFIG_ID = 'reasoning_effort'
const CONTEXT_WINDOW_CONFIG_ID = 'context_window'
const COLLABORATION_CONFIG_ID = 'collaboration_mode'
const BUILTIN_WARNING_PREFIX = 'Warning: Automatic continuation of background results is paused'
const NATIVE_KIND_PATTERN = /^(bash|execute|exec|shell|read|write|edit|delete|move|rename|glob|grep|search|fetch)$/i
const READ_ONLY_KIND = /^(read|search|list|fetch|think|glob|grep)$/i
const WRITE_OR_EXEC_KIND = /^(edit|write|create|delete|move|rename|apply|execute|bash|shell|command)$/i

function isAbortedSignal(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function configOptionId(option: AcpConfigOption): string {
  return option.id ?? option.configId ?? ''
}

function configOptionOf(options: readonly AcpConfigOption[] | undefined, id: string): AcpConfigOption | undefined {
  return options?.find(option => configOptionId(option) === id)
}

function optionStringValues(option: AcpConfigOption | undefined): string[] {
  if (option?.options === undefined) return []
  const values: string[] = []
  for (const entry of option.options) {
    if (isRecord(entry) && typeof entry.value === 'string') values.push(entry.value)
    else if (isRecord(entry) && Array.isArray(entry.options)) {
      for (const sub of entry.options) if (isRecord(sub) && typeof sub.value === 'string') values.push(sub.value)
    }
  }
  return values
}

const EFFORT_RANK: Readonly<Record<string, number>> = { minimal: 0, none: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 }

function effortRank(value: string): number {
  return EFFORT_RANK[value.toLowerCase()] ?? -1
}

function highestWireEffort(values: readonly string[]): string {
  const pool = values.filter(v => v.toLowerCase() !== 'max')
  const candidates = pool.length > 0 ? pool : [...values]
  let best: string | undefined
  let bestRank = -1
  for (const value of candidates) {
    const rank = effortRank(value)
    if (rank >= bestRank) { best = value; bestRank = rank }
  }
  return best ?? 'high'
}

function targetWireEffort(effort: Effort, option: AcpConfigOption | undefined): string {
  const values = optionStringValues(option)
  if (effort === 'max') return values.length > 0 ? highestWireEffort(values) : 'xhigh'
  if (values.length === 0) return effort === 'minimal' ? 'low' : effort
  if (values.includes(effort)) return effort
  if (effort === 'minimal' && values.includes('low')) return 'low'
  const targetRank = effortRank(effort)
  let best = values[0] as string
  let bestDistance = Number.POSITIVE_INFINITY
  for (const value of values) {
    const rank = effortRank(value)
    const distance = rank >= 0 ? Math.abs(rank - targetRank) : 100
    if (distance < bestDistance) { best = value; bestDistance = distance }
  }
  return best
}

function asEffortValue(value: unknown): Effort | undefined {
  return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value) ? value as Effort : undefined
}

function resolveStdioShimPath(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const candidates = [join(here, 'mcp-stdio.js'), resolve(here, '../src/mcp-stdio.js')]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return candidates[0] as string
}

// ---------------------------------------------------------------------------
// MCP identity extraction and permission outcomes
// ---------------------------------------------------------------------------

export interface ToolIdentity {
  serverName?: string
  toolName?: string
  kind?: string
  conflict?: boolean
}

function parseToolReference(raw: string | undefined): { serverName?: string; toolName?: string } {
  if (raw === undefined) return {}
  const trimmed = raw.trim()
  const mcpDouble = /^mcp__(.+?)__(.+)$/u.exec(trimmed)
  if (mcpDouble?.[1] !== undefined && mcpDouble[2] !== undefined) return { serverName: mcpDouble[1], toolName: mcpDouble[2] }
  const slash = /^([A-Za-z0-9_.-]+)\s*\/\s*([A-Za-z0-9_.:-]+)$/u.exec(trimmed)
  if (slash?.[1] !== undefined && slash[2] !== undefined) return { serverName: slash[1], toolName: slash[2] }
  const double = /^([A-Za-z0-9_.-]+)__(.+)$/u.exec(trimmed)
  if (double?.[1] !== undefined && double[2] !== undefined) return { serverName: double[1], toolName: double[2] }
  return {}
}

/** Extract MCP server/tool identity, flagging contradictory fields. */
export function extractToolIdentity(carrier: Record<string, unknown> | undefined): ToolIdentity {
  if (carrier === undefined) return {}
  const meta = isRecord(carrier._meta) ? carrier._meta : undefined
  const raw = isRecord(carrier.rawInput) ? carrier.rawInput : undefined
  const serverCandidates = [
    carrier.serverName, carrier.mcpServerName, carrier.mcp_server_name,
    meta?.serverName, meta?.mcpServerName, meta?.server, meta?.mcp_server_name,
    raw?.server_name, raw?.mcp_server_name,
  ].map(nonEmpty).filter((v): v is string => v !== undefined)
  const toolCandidates = [
    carrier.toolName, carrier.mcpToolName, carrier.mcp_tool_name,
    meta?.toolName, meta?.mcpToolName, meta?.tool, meta?.mcp_tool_name,
    raw?.tool_name, raw?.mcp_tool_name,
  ].map(nonEmpty).filter((v): v is string => v !== undefined)
  const explicitServer = serverCandidates[0]
  const explicitTool = toolCandidates[0]
  let conflict = new Set(serverCandidates).size > 1 || new Set(toolCandidates).size > 1
  const parsedName = parseToolReference(nonEmpty(carrier.name))
  const parsedTitle = parseToolReference(nonEmpty(carrier.title))
  const parsed = parsedName.serverName !== undefined ? parsedName : parsedTitle
  if (parsed.serverName !== undefined && explicitServer !== undefined && parsed.serverName !== explicitServer) conflict = true
  if (parsed.toolName !== undefined && explicitTool !== undefined && parsed.toolName !== explicitTool) conflict = true
  const serverName = explicitServer ?? parsed.serverName
  const toolName = explicitTool ?? parsed.toolName
  const kind = nonEmpty(carrier.kind)
  return {
    ...(serverName !== undefined ? { serverName } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(conflict ? { conflict: true } : {}),
  }
}

function mergeIdentities(reported: ToolIdentity | undefined, claimed: ToolIdentity): ToolIdentity {
  if (reported === undefined) return claimed
  let conflict = reported.conflict === true || claimed.conflict === true
  if (reported.serverName !== undefined && claimed.serverName !== undefined && reported.serverName !== claimed.serverName) conflict = true
  if (reported.toolName !== undefined && claimed.toolName !== undefined && reported.toolName !== claimed.toolName) conflict = true
  const serverName = reported.serverName ?? claimed.serverName
  const toolName = reported.toolName ?? claimed.toolName
  const kind = reported.kind ?? claimed.kind
  return {
    ...(serverName !== undefined ? { serverName } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(conflict ? { conflict: true } : {}),
  }
}

function selectAllow(request: AcpPermissionRequest): AcpPermissionOutcome {
  const allow = request.options.find(o => o.kind === 'allow_once') ?? request.options.find(o => o.kind === 'allow_always')
  return allow !== undefined ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
}

function selectDeny(request: AcpPermissionRequest): AcpPermissionOutcome {
  const deny = request.options.find(o => o.kind === 'reject_once') ?? request.options.find(o => o.kind === 'reject_always')
  return deny !== undefined ? { outcome: 'selected', optionId: deny.optionId } : { outcome: 'cancelled' }
}

// ---------------------------------------------------------------------------
// Prompt rendering and tool result conversion
// ---------------------------------------------------------------------------

function renderBlocksText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text': parts.push(block.text); break
      case 'reasoning': break
      case 'image': parts.push('[image]'); break
      case 'file': parts.push(`[file ${String(block.attachment.attachmentId)}]`); break
      case 'tool-call': parts.push(`[tool call ${block.name} (${String(block.id)})] ${block.arguments}`); break
      case 'tool-addition': parts.push(`[tool added: ${block.toolName}]`); break
      case 'tool-removal': parts.push(`[tool removed: ${block.toolName}]`); break
      default: {
        const fallback = (block as { text?: unknown }).text
        if (typeof fallback === 'string' && fallback.length > 0) parts.push(fallback)
      }
    }
  }
  return parts.join('\n')
}

function renderTranscript(messages: readonly RequestMessage[], serverName: string): string {
  const lines: string[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'user') lines.push(`<user>\n${renderBlocksText(message.content)}\n</user>`)
    else if (message.role === 'assistant') {
      const text = renderBlocksText(message.content.filter(b => b.type !== 'tool-call'))
      if (text.length > 0) lines.push(`<assistant>\n${text}\n</assistant>`)
      for (const block of message.content) {
        if (block.type === 'tool-call') lines.push(`<tool_call id="${String(block.id)}" name="mcp__${serverName}__${block.name}">${block.arguments}</tool_call>`)
      }
    }
    else if (message.role === 'tool') {
      const isError = (message as { isError?: boolean }).isError === true
      lines.push(`<tool_result id="${String(message.toolCallId)}"${isError ? ' error="true"' : ''}>\n${renderBlocksText(message.content)}\n</tool_result>`)
    }
    else lines.push(`<harness_notice>\n${renderBlocksText(message.content)}\n</harness_notice>`)
  }
  return lines.join('\n\n')
}

function splitSystem(options: GenerateOptions): { system: string; rest: RequestMessage[] } {
  const parts: string[] = []
  if (options.system !== undefined && options.system.trim() !== '') parts.push(options.system)
  const rest: RequestMessage[] = []
  let leading = true
  for (const message of options.messages) {
    if (leading && message.role === 'system') {
      const sourceKind = (message as { source?: { kind?: string } }).source?.kind
      if (sourceKind !== 'runtime-context') {
        const text = renderBlocksText(message.content).trim()
        if (text.length > 0) parts.push(text)
      }
      continue
    }
    leading = false
    if (message.role === 'system' && (message as { source?: { kind?: string } }).source?.kind === 'runtime-context') continue
    rest.push(message)
  }
  return { system: parts.join('\n\n'), rest }
}

async function buildPromptBlocks(
  rest: readonly RequestMessage[],
  mode: 'acp_native' | 'acp_bridge',
  serverName: string,
  readImage: ImageResolver | undefined,
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  const instructions = mode === 'acp_bridge'
    ? `You are running inside DeepSeek Harness through TRAE CLI ACP. All tools available to you are MCP tools on the "${serverName}" MCP server (referenced as mcp__${serverName}__<tool>). Call them directly by their tool name or MCP name; do not attempt built-in shell/file tools (they are disabled).`
    : `DeepSeek Harness session via TRAE CLI. Additional harness tools (if any) are available on MCP server "${serverName}".`
  const transcript = renderTranscript(rest, serverName)
  const textParts = [`<dsh_context>\n${instructions}\n</dsh_context>`]
  if (transcript.length > 0) textParts.push(transcript)
  blocks.push({ type: 'text', text: textParts.join('\n\n') })
  if (readImage !== undefined) {
    let imageCount = 0
    for (const message of [...rest].reverse()) {
      if (message.role !== 'user') continue
      for (const block of message.content) {
        if (block.type === 'image' && imageCount < 16) {
          try {
            const resolved = await readImage(block)
            if (resolved !== undefined && resolved.data !== '') {
              blocks.push({ type: 'image', data: resolved.data, mimeType: resolved.mimeType })
              imageCount++
            }
          } catch { /* unreadable image stays as text placeholder */ }
        }
      }
      if (imageCount > 0) break
    }
  }
  return blocks
}

async function toolResultContent(content: readonly ContentBlock[], readImage: ImageResolver | undefined): Promise<BridgeToolResult> {
  const out: BridgeContent[] = []
  for (const block of content) {
    if (block.type === 'text') out.push({ type: 'text', text: block.text })
    else if (block.type === 'image' && readImage !== undefined) {
      try {
        const resolved = await readImage(block)
        if (resolved !== undefined) out.push({ type: 'image', data: resolved.data, mimeType: resolved.mimeType })
        else out.push({ type: 'text', text: '[image]' })
      } catch { out.push({ type: 'text', text: '[image]' }) }
    }
    else out.push({ type: 'text', text: renderBlocksText([block]) })
  }
  return { content: out.length > 0 ? out : [{ type: 'text', text: '' }] }
}

function stripServerPrefix(raw: string, serverName: string): string {
  const trimmed = raw.trim()
  const mcpDouble = `mcp__${serverName}__`
  if (trimmed.startsWith(mcpDouble)) return trimmed.slice(mcpDouble.length)
  const double = `${serverName}__`
  if (trimmed.startsWith(double)) return trimmed.slice(double.length)
  const slash = `${serverName}/`
  if (trimmed.startsWith(slash)) return trimmed.slice(slash.length)
  return trimmed
}

// ---------------------------------------------------------------------------
// Parked turns and async queue
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => { resolveFn = resolvePromise })
  let settled = false
  return {
    promise,
    resolve(value: T) { if (!settled) { settled = true; resolveFn(value) } },
  }
}

class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiter: (() => void) | undefined
  push(item: T): void {
    this.items.push(item)
    const wake = this.waiter
    this.waiter = undefined
    wake?.()
  }
  peek(): T | undefined { return this.items[0] }
  shift(): T | undefined { return this.items.shift() }
  wait(signal?: AbortSignal, timeoutMs?: number): Promise<boolean> {
    if (this.items.length > 0) return Promise.resolve(true)
    if (isAbortedSignal(signal)) return Promise.resolve(false)
    return new Promise<boolean>((resolvePromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: boolean): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (this.waiter === wake) this.waiter = undefined
        resolvePromise(value)
      }
      const wake = (): void => finish(true)
      const onAbort = (): void => finish(false)
      this.waiter = wake
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) timer = setTimeout(() => finish(this.items.length > 0), timeoutMs)
    })
  }
}

interface ParkedCall {
  readonly id: ToolCallId
  readonly name: string
  readonly argumentsJson: string
  readonly result: Deferred<BridgeToolResult>
}

type TurnEvent =
  | { kind: 'thought'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'usage'; usage: TokenUsage }
  | { kind: 'park'; call: ParkedCall }
  | { kind: 'done'; result: AcpPromptResult }
  | { kind: 'error'; error: Error }

class ActiveTurn {
  readonly events = new AsyncQueue<TurnEvent>()
  readonly pendingCalls = new Map<string, ParkedCall>()
  readonly calls = new Map<string, ParkedCall>()
  produced = false
  promptSettled = false
  finished = false
  prefixDone = false
  prefixBuffer = ''
  parkedBetweenSteps = false
  usage: TokenUsage | undefined
  private nextCall = 0

  private readonly callTag: string
  constructor(callTag: string) {
    this.callTag = callTag
  }

  park(name: string, args: Record<string, unknown>): ParkedCall {
    const call: ParkedCall = {
      id: ToolCallId(`trae_${this.callTag}_${++this.nextCall}_${randomBytes(4).toString('hex')}`),
      name,
      argumentsJson: JSON.stringify(args),
      result: deferred<BridgeToolResult>(),
    }
    this.calls.set(String(call.id), call)
    return call
  }

  onMessageChunk(text: string): void {
    if (text.length === 0) return
    if (this.prefixDone) {
      this.events.push({ kind: 'text', text })
      return
    }
    this.prefixBuffer += text
    const trimmed = this.prefixBuffer.replace(/^\s+/, '')
    if (trimmed.length === 0) return
    if (BUILTIN_WARNING_PREFIX.startsWith(trimmed)) {
      return
    }
    if (trimmed.startsWith(BUILTIN_WARNING_PREFIX)) {
      const newline = this.prefixBuffer.indexOf('\n')
      if (newline < 0) {
        this.prefixDone = true
        this.prefixBuffer = ''
        return
      }
      const rest = this.prefixBuffer.slice(newline + 1)
      this.prefixDone = true
      this.prefixBuffer = ''
      if (rest.trim() !== '') this.events.push({ kind: 'text', text: rest })
      return
    }
    const buffered = this.prefixBuffer
    this.prefixDone = true
    this.prefixBuffer = ''
    if (buffered.trim() !== '') this.events.push({ kind: 'text', text: buffered })
  }

  abandon(reason: string): void {
    for (const call of this.calls.values()) {
      call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true })
    }
    this.pendingCalls.clear()
  }
}

interface SessionSlot {
  readonly key: string
  readonly accountId: string
  readonly mode: 'acp_native' | 'acp_bridge'
  readonly serverName: string
  readonly tenantKey: string
  readonly cwd: string
  readonly workspaceDir?: string
  readonly subagent: boolean
  readonly reportedTools: Map<string, ToolIdentity>
  proc: AcpProcess | undefined
  sessionId: string
  declaredTools: Map<string, ToolSchema>
  allowedMcpToolNames: Set<string>
  configOptions: AcpConfigOption[]
  dshPolicy: DshSessionPolicy
  wireMode: 'default' | 'auto' | 'bypass_permissions'
  turn: ActiveTurn | undefined
  lastUsed: number
  streamActive: boolean
  closing: Promise<void> | undefined
}

interface SemaphoreState {
  active: number
  waiters: (() => void)[]
}

function extractUsage(result: AcpPromptResult): TokenUsage | undefined {
  const raw = isRecord(result.usage) ? result.usage : (isRecord(result._meta) && isRecord(result._meta.usage) ? result._meta.usage : undefined)
  if (raw === undefined) return undefined
  const input = Number(raw.inputTokens ?? raw.input_tokens)
  const output = Number(raw.outputTokens ?? raw.output_tokens)
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined
  const total = Number(raw.totalTokens ?? raw.total_tokens)
  return {
    inputTokens: input,
    outputTokens: output,
    ...(Number.isFinite(total) && total > 0 ? { totalTokens: total } : {}),
  }
}

/** Parse `<bin> models --json` and `<bin> models --effort` output into merged model info. */
export function parseTraeModels(jsonText: string, effortText: string): AcpModelInfo[] {
  const effortMap = new Map<string, Effort[]>()
  for (const rawLine of effortText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const cols = rawLine.split('\t').map(c => c.trim()).filter(c => c !== '')
    let modelKey: string | undefined
    let effortSpec: string | undefined
    if (cols.length >= 3) { modelKey = cols[cols.length - 2]; effortSpec = cols[cols.length - 1] }
    else if (cols.length === 2) { modelKey = cols[0]; effortSpec = cols[1] }
    else {
      const m = /^(.+?)[:\s]+((?:minimal|low|medium|high|xhigh|max)[,\s/|]+.*)$/i.exec(line)
      if (m?.[1] !== undefined && m[2] !== undefined) { modelKey = m[1].trim(); effortSpec = m[2] }
    }
    if (modelKey === undefined || effortSpec === undefined) continue
    const efforts: Effort[] = []
    for (const token of effortSpec.split(/[,\s/|]+/)) {
      const normalized = token.toLowerCase().replace(/[()\[\]]/g, '')
      const eff = asEffortValue(normalized)
      if (eff !== undefined && !efforts.includes(eff)) efforts.push(eff)
    }
    efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b))
    const key = modelKey.includes('/') ? modelKey.split('/').pop() as string : modelKey
    if (efforts.length > 0) effortMap.set(key, efforts)
  }

  let parsed: unknown
  try { parsed = JSON.parse(jsonText) } catch { parsed = [] }
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.models) ? parsed.models
      : isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data
        : isRecord(parsed) && Array.isArray(parsed.items) ? parsed.items : []

  const result: AcpModelInfo[] = []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const id = nonEmpty(entry.id) ?? nonEmpty(entry.model_id) ?? nonEmpty(entry.modelId) ?? nonEmpty(entry.key) ?? nonEmpty(entry.model) ?? nonEmpty(entry.name)
    const configName = nonEmpty(entry.configName) ?? nonEmpty(entry.config_name) ?? nonEmpty(entry.key) ?? nonEmpty(entry.model) ?? id
    if (id === undefined && configName === undefined) continue
    const resolvedId = (id ?? configName) as string
    const resolvedConfig = (configName ?? id) as string
    const shortKey = resolvedId.includes('/') ? resolvedId.split('/').pop() as string : resolvedId
    const extra = effortMap.get(resolvedId) ?? effortMap.get(shortKey) ?? effortMap.get(resolvedConfig)
    const rawEfforts = entry.supportedReasoningEfforts ?? entry.reasoning_effort_options ?? entry.supported_reasoning_levels ?? entry.efforts
    const efforts: Effort[] = []
    if (Array.isArray(rawEfforts)) {
      for (const item of rawEfforts) {
        const rawVal = typeof item === 'string' ? item : (isRecord(item) ? (item.value ?? item.effort ?? item.name) : undefined)
        const norm = typeof rawVal === 'string' ? rawVal.toLowerCase() : ''
        const eff = asEffortValue(norm)
        if (eff !== undefined && !efforts.includes(eff)) efforts.push(eff)
      }
    }
    if (efforts.length === 0 && extra !== undefined) efforts.push(...extra)
    efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b))
    const contextWindow = Number(entry.contextWindow ?? entry.context_window ?? entry.maxInputTokens ?? entry.max_input_tokens)
    const maxContextWindowRaw = Number(entry.maxContextWindow ?? entry.max_context_window)
    const context = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.round(contextWindow) : 200_000
    const supportsMax = entry.supportsMaxMode === true || entry.supports_max_mode === true || (Number.isFinite(maxContextWindowRaw) && maxContextWindowRaw > context)
    const maxContextWindow = Number.isFinite(maxContextWindowRaw) && maxContextWindowRaw > 0 ? Math.round(maxContextWindowRaw) : context
    const modalities = Array.isArray(entry.inputModalities) ? entry.inputModalities : (Array.isArray(entry.input_modalities) ? entry.input_modalities : [])
    const supportsImages = entry.supportsImages === true || entry.supports_images === true || modalities.some(m => String(m).toLowerCase() === 'image') || (Array.isArray(entry.supported_mime_types) && entry.supported_mime_types.some(m => String(m).startsWith('image/')))
    const hasRate = entry.consumptionRate !== undefined || entry.consumption_rate !== undefined
    const rate = Number(entry.consumptionRate ?? entry.consumption_rate)
    const rawDefault = entry.defaultReasoningEffort ?? entry.default_reasoning_effort
    const defaultEffort = asEffortValue(typeof rawDefault === 'string' ? rawDefault.toLowerCase() : undefined)
    const rawIdentities = entry.allowedIdentities ?? entry.allowed_identities
    const allowedIdentities = Array.isArray(rawIdentities) ? rawIdentities.map(Number).filter(n => Number.isFinite(n)) : undefined
    result.push({
      id: resolvedId,
      configName: resolvedConfig,
      name: nonEmpty(entry.displayName) ?? nonEmpty(entry.display_name) ?? nonEmpty(entry.name) ?? resolvedId,
      description: nonEmpty(entry.description) ?? '',
      contextWindow: context,
      maxContextWindow,
      supportsMaxMode: supportsMax || maxContextWindow > context,
      supportsImages,
      ...(hasRate && Number.isFinite(rate) ? { consumptionRate: rate } : {}),
      efforts,
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(allowedIdentities !== undefined ? { allowedIdentities } : {}),
    })
  }

  for (const [key, value] of effortMap) {
    if (result.some(m => m.id === key || m.configName === key)) continue
    result.push({
      id: key,
      configName: key,
      name: key,
      description: '',
      contextWindow: 200_000,
      maxContextWindow: 200_000,
      supportsMaxMode: false,
      supportsImages: false,
      efforts: value,
    })
  }
  return result
}

function verifyReadBack(options: readonly AcpConfigOption[], configId: string, expected: string, caseInsensitive = false): void {
  const option = configOptionOf(options, configId)
  if (option === undefined || option.currentValue === undefined) return
  const actual = String(option.currentValue)
  const matches = caseInsensitive ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
  if (!matches) {
    throw new TraeError(`TRAE 配置 ${configId} 未生效（期望 ${expected}，实际 ${actual}）`, 'INVALID_MODEL_CONFIG', 'client', { status: 400 })
  }
}

interface StreamTurnParams {
  options: GenerateOptions
  mode: 'acp_native' | 'acp_bridge'
  accountId: string
  cred: StoredTraeCredential
  modelId: string
  effort?: Effort
  contextWindowMode?: 'standard' | 'max'
}

export class TraeAcpRuntime {
  private readonly slots = new Map<string, SessionSlot>()
  private readonly tenants = new Map<string, SessionSlot>()
  private readonly parkedById = new Map<string, { slot: SessionSlot; call: ParkedCall }>()
  private readonly mutexes = new Map<string, Promise<void>>()
  private readonly semaphores = new Map<string, SemaphoreState>()
  private readonly subprocess: SubprocessSpawner
  private readonly bridge: McpBridge
  private readonly log: { info(msg: string): void; warn(msg: string): void }
  private sweeper: ReturnType<typeof setInterval> | undefined
  private disposed = false

  private readonly options: TraeAcpRuntimeOptions
  constructor(options: TraeAcpRuntimeOptions) {
    this.options = options
    this.subprocess = options.subprocess ?? nodeSubprocess
    this.log = options.log ?? { info: () => undefined, warn: () => undefined }
    this.bridge = new McpBridge({
      listTools: tenantKey => this.listBridgeTools(tenantKey),
      callTool: request => this.callBridgeTool(request),
    }, {
      keepAliveMs: 15_000,
      log: msg => this.log.info(`trae-acp: ${msg}`),
    })
    const interval = Math.max(5_000, Math.min(60_000, Math.floor(Math.max(10_000, options.idleSessionTtlMs) / 2)))
    this.sweeper = setInterval(() => { void this.evictIdle() }, interval)
    this.sweeper.unref?.()
  }

  /** Discover models through isolated TRAE_HOME (`models --json` + `models --effort`). */
  async discoverModels(accountId: string, cred: StoredTraeCredential): Promise<AcpModelInfo[]> {
    this.assertNotDisposed()
    const probe = this.options.binaryProbe()
    if (!probe.found || probe.path === undefined) {
      throw new TraeError(probe.error ?? `TRAE CLI binary not found. ${probe.installHint}`, 'PROVIDER_ERROR', 'server', { status: 503 })
    }
    const synced = syncTraeCliAuth(this.options.configDir, accountId, cred)
    mkdirSync(synced.traeHome, { recursive: true })
    const env = buildTraeChildEnv(process.env, synced.traeHome, this.options.acpEnv())
    const [jsonOut, effortOut] = await Promise.all([
      this.runCollect(probe.path, ['models', '--json'], env, 30_000),
      this.runCollect(probe.path, ['models', '--effort'], env, 30_000).catch(() => ''),
    ])
    return parseTraeModels(jsonOut, effortOut)
  }

  /** Stream one DSH model step over ACP, parking/resuming MCP tool calls across steps. */
  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamChunk> {
    this.assertNotDisposed()
    const options = params.options
    const signal = options.signal
    if (isAbortedSignal(signal)) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
      return
    }
    const probe = this.options.binaryProbe()
    if (!probe.found || probe.path === undefined) {
      throw new TraeError(`${probe.error ?? 'TRAE CLI binary not found'} · ${probe.installHint}`, 'PROVIDER_ERROR', 'server', { status: 503 })
    }

    const purpose = options.purpose ?? 'main'
    const subagent = purpose !== 'main'
    const scope = options.sessionId !== undefined && options.sessionId !== null && String(options.sessionId) !== ''
      ? String(options.sessionId)
      : undefined
    const conversationKey = `${params.accountId}|${params.mode}|${scope ?? 'anon'}|${purpose}`
    const releaseMutex = await this.acquireMutex(conversationKey, signal)
    let releaseAccount: (() => void) | undefined
    let slot: SessionSlot | undefined
    let keepSlotAlive = false
    try {
      if (isAbortedSignal(signal)) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
        return
      }
      releaseAccount = await this.acquireAccount(params.accountId, signal)

      const policy = extractDshPolicy(options.messages)
      const wire = resolveNativeWireMode(this.options.permissionMode(), policy)
      const nativeCwd = params.mode === 'acp_native' ? this.resolveNativeCwd(policy) : undefined
      const declared = new Map<string, ToolSchema>()
      for (const tool of options.tools ?? []) {
        if (typeof tool.name === 'string' && tool.name.trim() !== '') declared.set(tool.name, tool)
      }

      let candidate = scope !== undefined ? this.slots.get(conversationKey) : undefined
      if (candidate === undefined || candidate.closing !== undefined || candidate.mode !== params.mode) {
        candidate = this.findParkedSlotByToolIds(params.mode, params.accountId, options.messages)
      }
      const resumeTurn = candidate !== undefined ? this.matchParkedTurn(candidate, options.messages) : undefined

      if (candidate !== undefined && resumeTurn !== undefined && candidate.turn === resumeTurn) {
        if (!this.isModelCompatible(candidate, params.modelId)) {
          await this.closeSlot(candidate)
          candidate = undefined
        } else {
          slot = candidate
          const turn = resumeTurn
          const delivered = await this.deliverToolResults(turn, options.messages, this.options.readImage)
          if (delivered) {
            slot.declaredTools = declared
            slot.allowedMcpToolNames = new Set(declared.keys())
            slot.dshPolicy = policy
            slot.wireMode = wire.wireMode
            slot.lastUsed = Date.now()
            slot.streamActive = true
            turn.parkedBetweenSteps = false
            slot.proc?.touch(slot.sessionId)
            try {
              yield* this.pump(slot, turn, signal, () => { keepSlotAlive = true })
            } finally {
              slot.streamActive = false
            }
            return
          }
        }
      }

      if (candidate !== undefined && candidate.closing === undefined) await this.closeSlot(candidate)
      const cwd = params.mode === 'acp_native' ? (nativeCwd as string) : undefined
      const { system: systemText, rest } = splitSystem(options)
      slot = await this.openSession(conversationKey, params, declared, policy, wire.wireMode, wire.plan, cwd, systemText, subagent)
      slot.streamActive = true
      const turn = new ActiveTurn(randomBytes(4).toString('hex'))
      slot.turn = turn
      slot.dshPolicy = policy
      const promptBlocks = await buildPromptBlocks(rest, params.mode, slot.serverName, this.options.readImage)
      if (isAbortedSignal(signal)) {
        turn.abandon('Request cancelled')
        await this.closeSlot(slot)
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
        return
      }
      this.startPrompt(slot, promptBlocks)
      try {
        yield* this.pump(slot, turn, signal, () => { keepSlotAlive = true })
      } finally {
        slot.streamActive = false
      }
    } finally {
      releaseAccount?.()
      releaseMutex()
      if (slot !== undefined && !keepSlotAlive && slot.turn !== undefined && !slot.turn.finished) {
        await this.closeSlot(slot)
      } else if (slot !== undefined && slot.turn?.finished === true) {
        slot.turn = undefined
      }
    }
  }

  async evictAccount(accountId: string): Promise<void> {
    const targets = [...this.slots.values()].filter(slot => slot.accountId === accountId)
    await Promise.all(targets.map(slot => this.closeSlot(slot)))
  }

  async evictIdle(): Promise<void> {
    const now = Date.now()
    const targets = [...this.slots.values()].filter(slot => {
      if (slot.streamActive || slot.closing !== undefined) return false
      if (slot.turn !== undefined && !slot.turn.promptSettled && !slot.turn.parkedBetweenSteps) return false
      const ttl = slot.subagent ? this.options.subagentSessionTtlMs : this.options.idleSessionTtlMs
      return now - slot.lastUsed >= Math.max(0, ttl)
    })
    await Promise.all(targets.map(slot => this.closeSlot(slot)))
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.slots.values()].map(slot => this.closeSlot(slot)))
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.sweeper !== undefined) { clearInterval(this.sweeper); this.sweeper = undefined }
    await this.closeAll()
    await this.bridge.close()
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new TraeError('TRAE ACP runtime has been disposed', 'TRANSPORT', 'server')
  }

  private resolveNativeCwd(policy: DshSessionPolicy): string {
    if (policy.cwd === undefined || policy.cwd.trim() === '') return process.cwd()
    const resolved = isAbsolute(policy.cwd.trim()) ? policy.cwd.trim() : resolve(process.cwd(), policy.cwd.trim())
    try {
      if (statSync(resolved).isDirectory()) return resolved
    } catch { /* fall through to error */ }
    throw new TraeError(`TRAE ACP 工作目录不可用：${resolved}`, 'INVALID_REQUEST', 'client', { status: 400 })
  }

  private isModelCompatible(slot: SessionSlot, modelId: string): boolean {
    if (slot.sessionId === '') return false
    const current = configOptionOf(slot.configOptions, MODEL_CONFIG_ID)?.currentValue
    return current === undefined || current === modelId
  }

  private matchParkedTurn(slot: SessionSlot, messages: readonly RequestMessage[]): ActiveTurn | undefined {
    const turn = slot.turn
    if (turn === undefined || turn.promptSettled || turn.finished || turn.pendingCalls.size === 0) return undefined
    if (slot.proc === undefined || !slot.proc.alive) return undefined
    return this.findMissingToolResults(turn, messages).length === 0 ? turn : undefined
  }

  private findMissingToolResults(turn: ActiveTurn, messages: readonly RequestMessage[]): string[] {
    const present = new Set<string>()
    for (const message of messages) {
      if (message.role === 'tool') present.add(String(message.toolCallId))
    }
    return [...turn.pendingCalls.keys()].filter(id => !present.has(id))
  }

  private findParkedSlotByToolIds(mode: 'acp_native' | 'acp_bridge', accountId: string, messages: readonly RequestMessage[]): SessionSlot | undefined {
    const candidates = new Set<SessionSlot>()
    for (const message of messages) {
      if (message.role !== 'tool') continue
      const hit = this.parkedById.get(String(message.toolCallId))
      if (hit !== undefined) candidates.add(hit.slot)
    }
    for (const slot of candidates) {
      if (slot.mode !== mode || slot.accountId !== accountId || slot.closing !== undefined) continue
      if (this.matchParkedTurn(slot, messages) !== undefined) return slot
    }
    return undefined
  }

  private async deliverToolResults(turn: ActiveTurn, messages: readonly RequestMessage[], readImage: ImageResolver | undefined): Promise<boolean> {
    const byId = new Map<string, Extract<RequestMessage, { role: 'tool' }>>()
    for (const message of messages) {
      if (message.role === 'tool' && turn.pendingCalls.has(String(message.toolCallId))) byId.set(String(message.toolCallId), message)
    }
    const pending = [...turn.pendingCalls.values()]
    if (pending.length === 0 || pending.some(call => !byId.has(String(call.id)))) return false
    for (const call of pending) {
      const message = byId.get(String(call.id)) as Extract<RequestMessage, { role: 'tool' }>
      const result = await toolResultContent(message.content, readImage)
      if ((message as { isError?: boolean }).isError === true) result.isError = true
      call.result.resolve(result)
      this.parkedById.delete(String(call.id))
    }
    turn.pendingCalls.clear()
    return true
  }

  private async openSession(
    key: string,
    params: StreamTurnParams,
    declared: Map<string, ToolSchema>,
    policy: DshSessionPolicy,
    wireMode: 'default' | 'auto' | 'bypass_permissions',
    plan: boolean,
    cwdInput: string | undefined,
    systemText: string,
    subagent: boolean,
  ): Promise<SessionSlot> {
    await this.enforceLiveLimit()
    const synced = syncTraeCliAuth(this.options.configDir, params.accountId, params.cred)
    mkdirSync(synced.traeHome, { recursive: true })
    const sessionTag = randomBytes(6).toString('hex')
    const serverName = `dsh_${randomBytes(8).toString('hex')}`
    const tenantKey = randomBytes(16).toString('hex')
    let workspaceDir: string | undefined
    let cwd = cwdInput ?? process.cwd()
    if (params.mode === 'acp_bridge') {
      workspaceDir = join(this.options.configDir, 'acp-workspaces', sessionTag)
      mkdirSync(workspaceDir, { recursive: true })
      cwd = workspaceDir
    }
    const slot: SessionSlot = {
      key,
      accountId: params.accountId,
      mode: params.mode,
      serverName,
      tenantKey,
      cwd,
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      subagent,
      reportedTools: new Map(),
      proc: undefined,
      sessionId: '',
      declaredTools: declared,
      allowedMcpToolNames: new Set(declared.keys()),
      configOptions: [],
      dshPolicy: policy,
      wireMode,
      turn: undefined,
      lastUsed: Date.now(),
      streamActive: false,
      closing: undefined,
    }

    const env = buildTraeChildEnv(process.env, synced.traeHome, this.options.acpEnv())
    const binaryPath = this.options.binaryProbe().path
    if (binaryPath === undefined) throw new TraeError('TRAE CLI binary path disappeared', 'PROVIDER_ERROR', 'server')
    const proc = new AcpProcess({
      command: binaryPath,
      args: buildTraeAcpArgs(params.mode, wireMode),
      cwd,
      env,
      subprocess: this.subprocess,
      log: msg => this.log.info(msg),
      handlers: {
        onUpdate: (sessionId, update) => this.onSessionUpdate(slot, sessionId, update),
        onPermission: request => this.decidePermission(slot, request),
      },
    })
    slot.proc = proc
    this.slots.set(key, slot)
    this.tenants.set(tenantKey, slot)

    try {
      await proc.start(30_000)
      const mcpServers: AcpMcpServer[] = []
      const mountMcp = params.mode === 'acp_bridge' || declared.size > 0
      if (mountMcp) {
        await this.bridge.start()
        const secret = this.bridge.mountSession(tenantKey)
        const transport = this.options.mcpTransport()
        if (transport === 'http' || (transport === 'auto' && proc.supportsHttpMcp())) {
          mcpServers.push({
            name: serverName,
            type: 'http',
            url: `${this.bridge.url}/${tenantKey}`,
            headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
          })
        } else {
          const envList = [{ name: 'DSH_MCP_SECRET', value: secret }]
          if (process.platform === 'win32' && process.env.SystemRoot) envList.push({ name: 'SystemRoot', value: process.env.SystemRoot })
          mcpServers.push({
            name: serverName,
            type: 'stdio',
            command: process.execPath,
            args: [resolveStdioShimPath(), `${this.bridge.url}/${tenantKey}`],
            env: envList,
          })
        }
      }
      const newParams: Record<string, unknown> = { cwd, mcpServers }
      if (proc.supportsSystemPrompt() && systemText.trim() !== '') {
        newParams.systemPrompt = { mode: 'append', content: [{ type: 'text', text: systemText }] }
      }
      const created = await proc.newSession(newParams, 60_000)
      slot.sessionId = created.sessionId
      slot.configOptions = created.configOptions ?? []
      await this.applySessionConfig(slot, params, plan)
      return slot
    } catch (error) {
      await this.closeSlot(slot)
      if (error instanceof TraeError) throw error
      const rpcCode = error instanceof JsonRpcRemoteError ? error.rpc.code : undefined
      throw classifyAcpError(error, { stderrTail: proc.stderrTail(), ...(rpcCode !== undefined ? { code: rpcCode } : {}) })
    }
  }

  private async applySessionConfig(
    slot: SessionSlot,
    params: StreamTurnParams,
    plan: boolean,
  ): Promise<void> {
    const proc = slot.proc as AcpProcess
    const sessionId = slot.sessionId
    const targetModel = params.modelId.trim()
    if (targetModel.length > 0) {
      slot.configOptions = await proc.setConfigOption(sessionId, MODEL_CONFIG_ID, targetModel)
      verifyReadBack(slot.configOptions, MODEL_CONFIG_ID, targetModel)
    }
    const effort = params.effort ?? asEffortValue(params.options.reasoningEffort)
    const reasoningOpt = configOptionOf(slot.configOptions, EFFORT_CONFIG_ID)
    if (effort !== undefined && (reasoningOpt !== undefined || slot.configOptions.length === 0)) {
      const targetEffort = targetWireEffort(effort, reasoningOpt)
      slot.configOptions = await proc.setConfigOption(sessionId, EFFORT_CONFIG_ID, targetEffort)
      verifyReadBack(slot.configOptions, EFFORT_CONFIG_ID, targetEffort, true)
    }
    const desiredContext: 'standard' | 'max' = params.contextWindowMode ?? (effort === 'max' ? 'max' : 'standard')
    if (configOptionOf(slot.configOptions, CONTEXT_WINDOW_CONFIG_ID) !== undefined || slot.configOptions.length === 0) {
      slot.configOptions = await proc.setConfigOption(sessionId, CONTEXT_WINDOW_CONFIG_ID, desiredContext)
      verifyReadBack(slot.configOptions, CONTEXT_WINDOW_CONFIG_ID, desiredContext)
    }
    if (slot.mode === 'acp_native' && plan) {
      slot.configOptions = await proc.setConfigOption(sessionId, COLLABORATION_CONFIG_ID, 'plan')
      verifyReadBack(slot.configOptions, COLLABORATION_CONFIG_ID, 'plan')
    }
  }

  private startPrompt(slot: SessionSlot, promptBlocks: AcpPromptBlock[]): void {
    const proc = slot.proc as AcpProcess
    const turn = slot.turn as ActiveTurn
    const maxIdleMs = Math.max(5_000, this.options.acpMaxIdleMs)
    void proc.prompt(slot.sessionId, promptBlocks, maxIdleMs).then(
      (result) => {
        turn.promptSettled = true
        const usage = extractUsage(result)
        if (usage !== undefined) turn.events.push({ kind: 'usage', usage })
        turn.events.push({ kind: 'done', result })
      },
      (error: unknown) => {
        turn.promptSettled = true
        turn.events.push({ kind: 'error', error: error instanceof Error ? error : new Error(String(error)) })
      },
    )
  }

  private async *pump(
    slot: SessionSlot,
    turn: ActiveTurn,
    signal: AbortSignal | undefined,
    markKeepAlive: () => void,
  ): AsyncGenerator<StreamChunk> {
    let index = 0
    let open: { index: number; type: 'text' | 'reasoning'; text: string } | undefined
    const close = function* (): Generator<StreamChunk> {
      if (open === undefined) return
      const block: ContentBlock = open.type === 'text' ? { type: 'text', text: open.text } : { type: 'reasoning', text: open.text }
      yield { type: 'block-end', index: open.index, block }
      open = undefined
    }
    const append = function* (type: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
      if (open?.type !== type) {
        yield* close()
        open = { index: index++, type, text: '' }
        yield { type: 'block-start', index: open.index, blockType: type }
      }
      open.text += text
      yield type === 'text' ? { type: 'text-delta', index: open.index, text } : { type: 'reasoning-delta', index: open.index, text }
    }

    try {
      for (;;) {
        const ready = await turn.events.wait(signal)
        if (!ready) {
          if (isAbortedSignal(signal)) {
            slot.proc?.cancel(slot.sessionId)
            turn.abandon('The harness cancelled this request.')
            yield* close()
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
            turn.finished = true
            return
          }
          continue
        }
        const event = turn.events.shift()
        if (event === undefined) continue
        switch (event.kind) {
          case 'thought':
            if (event.text !== '') yield* append('reasoning', event.text)
            break
          case 'text':
            turn.produced = true
            yield* append('text', event.text)
            break
          case 'usage':
            turn.usage = event.usage
            break
          case 'park': {
            turn.produced = true
            yield* close()
            const batch: ParkedCall[] = [event.call]
            while (await turn.events.wait(undefined, 120)) {
              const next = turn.events.peek()
              if (next?.kind !== 'park') break
              turn.events.shift()
              batch.push(next.call)
            }
            for (const call of batch) {
              turn.pendingCalls.set(String(call.id), call)
              this.parkedById.set(String(call.id), { slot, call })
              const blockIndex = index++
              yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
              yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson }
              yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson } }
            }
            if (turn.usage !== undefined) { yield { type: 'usage', usage: turn.usage }; turn.usage = undefined }
            slot.lastUsed = Date.now()
            turn.parkedBetweenSteps = true
            markKeepAlive()
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          case 'done': {
            turn.finished = true
            yield* close()
            if (turn.usage !== undefined) { yield { type: 'usage', usage: turn.usage }; turn.usage = undefined }
            const stop = event.result.stopReason
            slot.lastUsed = Date.now()
            if (stop === 'max_tokens' || stop === 'max_turn_requests') {
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
            } else if (stop === 'cancelled') {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'TRAE CLI cancelled the turn', code: 'ABORTED' } } }
            } else if (stop === 'refusal') {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: 'TRAE CLI refused the turn', code: 'PROVIDER_ERROR' } } }
            } else {
              yield { type: 'finish', reason: { kind: 'stop' } }
            }
            return
          }
          case 'error': {
            turn.finished = true
            yield* close()
            const rpcCode = event.error instanceof JsonRpcRemoteError ? event.error.rpc.code : undefined
            const mapped = classifyAcpError(event.error, {
              stderrTail: slot.proc?.stderrTail() ?? '',
              ...(rpcCode !== undefined ? { code: rpcCode } : {}),
            })
            await this.closeSlot(slot)
            throw mapped
          }
        }
      }
    } finally {
      if (!turn.parkedBetweenSteps && !turn.finished) {
        slot.proc?.cancel(slot.sessionId)
        turn.abandon('Stream consumer closed before the turn finished.')
      }
    }
  }

  private onSessionUpdate(slot: SessionSlot, sessionId: string, update: AcpSessionUpdate): void {
    if (sessionId !== slot.sessionId) return
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      slot.configOptions = update.configOptions
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const id = nonEmpty(update.toolCallId)
      if (id !== undefined) {
        const incoming = extractToolIdentity(update as unknown as Record<string, unknown>)
        const prior = slot.reportedTools.get(id)
        slot.reportedTools.set(id, mergeIdentities(prior, incoming))
        if (slot.reportedTools.size > 256) {
          const oldest = slot.reportedTools.keys().next().value
          if (oldest !== undefined) slot.reportedTools.delete(oldest)
        }
      }
    }
    const text = update.content?.type === 'text' ? (update.content.text ?? '') : ''
    const turn = slot.turn
    if (turn === undefined || turn.promptSettled) return
    if (update.sessionUpdate === 'agent_message_chunk' && text !== '') turn.onMessageChunk(text)
    else if (update.sessionUpdate === 'agent_thought_chunk' && text !== '') turn.events.push({ kind: 'thought', text })
  }

  private decidePermission(slot: SessionSlot, request: AcpPermissionRequest): AcpPermissionOutcome {
    const tc = request.toolCall
    const id = tc?.toolCallId !== undefined ? nonEmpty(tc.toolCallId) : undefined
    const reported = id !== undefined ? slot.reportedTools.get(id) : undefined
    const claimed = extractToolIdentity((tc ?? {}) as Record<string, unknown>)
    const merged = mergeIdentities(reported, claimed)

    if (slot.mode === 'acp_bridge') {
      if (merged.conflict === true) return { outcome: 'cancelled' }
      if (merged.kind !== undefined && NATIVE_KIND_PATTERN.test(merged.kind) && merged.serverName === slot.serverName) {
        return { outcome: 'cancelled' }
      }
      if (
        merged.serverName === slot.serverName
        && merged.toolName !== undefined
        && slot.allowedMcpToolNames.has(merged.toolName)
        && slot.declaredTools.has(merged.toolName)
      ) {
        const allow = request.options.find(o => o.kind === 'allow_once')
          ?? request.options.find(o => o.kind === 'allow_always')
        return allow !== undefined ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
      }
      return { outcome: 'cancelled' }
    }

    if (merged.conflict !== true && merged.serverName === slot.serverName && merged.toolName !== undefined && slot.allowedMcpToolNames.has(merged.toolName)) {
      const allow = request.options.find(o => o.kind === 'allow_once') ?? request.options.find(o => o.kind === 'allow_always')
      return allow !== undefined ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
    }
    const policy = this.options.permissionPolicy()
    if (policy === 'auto-allow') return selectAllow(request)
    if (policy === 'auto-deny') return selectDeny(request)
    const kind = (merged.kind ?? '').toLowerCase()
    if (kind !== '' && READ_ONLY_KIND.test(kind)) return selectAllow(request)
    if (slot.wireMode === 'bypass_permissions') return selectAllow(request)
    const autoWritesAllowed = (slot.dshPolicy.sandboxMode === 'workspace-write' && slot.dshPolicy.approval === 'never')
      || (slot.dshPolicy.sandboxMode === 'danger-full-access' && slot.dshPolicy.approval !== 'ask')
    if (slot.wireMode === 'auto' && autoWritesAllowed && kind !== '' && WRITE_OR_EXEC_KIND.test(kind)) return selectAllow(request)
    return selectDeny(request)
  }

  private async closeSlot(slot: SessionSlot): Promise<void> {
    if (slot.closing !== undefined) return slot.closing
    const task = (async () => {
      if (this.slots.get(slot.key) === slot) this.slots.delete(slot.key)
      this.tenants.delete(slot.tenantKey)
      this.bridge.revokeSession(slot.tenantKey)
      const turn = slot.turn
      if (turn !== undefined) {
        for (const call of turn.calls.values()) this.parkedById.delete(String(call.id))
        turn.abandon('The TRAE ACP session was closed before the tool result was delivered.')
      }
      slot.turn = undefined
      const proc = slot.proc
      slot.proc = undefined
      if (proc !== undefined) {
        if (slot.sessionId !== '' && proc.alive) await proc.closeSession(slot.sessionId, 1_000)
        await proc.retire(1_000, 1_000)
      }
      if (slot.workspaceDir !== undefined) {
        try { rmSync(slot.workspaceDir, { recursive: true, force: true }) } catch { /* best-effort temp cleanup */ }
      }
    })()
    slot.closing = task
    return task
  }

  private async enforceLiveLimit(): Promise<void> {
    const limit = Math.max(1, this.options.maxLiveSessions)
    while (this.slots.size >= limit) {
      const idle = [...this.slots.values()]
        .filter(slot => !slot.streamActive && slot.closing === undefined)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0]
      if (idle === undefined) {
        throw new TraeError('TRAE ACP reached maxLiveSessions and all sessions are busy', 'MAX_SESSIONS', 'server', { status: 429 })
      }
      await this.closeSlot(idle)
    }
  }

  private listBridgeTools(tenantKey: string): BridgeTool[] {
    const slot = this.tenants.get(tenantKey)
    if (slot === undefined || slot.closing !== undefined) return []
    slot.lastUsed = Date.now()
    return [...slot.declaredTools.values()].map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
    }))
  }

  private async callBridgeTool(request: BridgeCallRequest): Promise<BridgeToolResult> {
    const slot = this.tenants.get(request.tenantKey)
    if (slot === undefined || slot.closing !== undefined) {
      return { content: [{ type: 'text', text: 'This MCP tenant is no longer active.' }], isError: true }
    }
    const rawName = stripServerPrefix(request.name, slot.serverName)
    if (!slot.declaredTools.has(rawName) || !slot.allowedMcpToolNames.has(rawName)) {
      return { content: [{ type: 'text', text: `DSH did not advertise tool "${rawName}" on this turn.` }], isError: true }
    }
    const turn = slot.turn
    if (turn === undefined || turn.promptSettled || turn.finished) {
      return { content: [{ type: 'text', text: 'No active TRAE ACP turn is waiting for a tool call.' }], isError: true }
    }
    slot.lastUsed = Date.now()
    slot.proc?.touch(slot.sessionId)
    const call = turn.park(rawName, request.arguments ?? {})
    turn.events.push({ kind: 'park', call })
    return call.result.promise
  }

  private runCollect(command: string, args: readonly string[], env: Record<string, string>, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolvePromise, rejectPromise) => {
      const handle: SubprocessHandle = this.subprocess.spawn({ command, args, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
      let out = ''
      let err = ''
      let done = false
      const finish = (fn: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(() => {
        try { void handle.terminate('SIGKILL') } catch { /* ignore */ }
        finish(() => rejectPromise(new Error(`${command} ${args.join(' ')} timed out`)))
      }, timeoutMs)
      timer.unref?.()
      handle.stdout?.on('data', (chunk: unknown) => { out += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk) })
      handle.stderr?.on('data', (chunk: unknown) => { err += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk) })
      handle.exited.then(
        ({ code }) => finish(() => {
          if (code === 0) resolvePromise(out)
          else rejectPromise(new Error(`${command} exited with code ${String(code)}: ${err.slice(-400)}`))
        }),
        (error: unknown) => finish(() => rejectPromise(error instanceof Error ? error : new Error(String(error)))),
      )
    })
  }

  private async acquireMutex(key: string, signal: AbortSignal | undefined): Promise<() => void> {
    const prev = this.mutexes.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolvePromise) => { release = resolvePromise })
    this.mutexes.set(key, next)
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const cleanup = (): void => signal?.removeEventListener('abort', onAbort)
      const onAbort = (): void => { cleanup(); rejectPromise(new TraeError('TRAE ACP request aborted', 'ABORTED', 'client')) }
      prev.then(() => { cleanup(); resolvePromise() }, () => { cleanup(); resolvePromise() })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (isAbortedSignal(signal)) onAbort()
    }).catch(error => {
      release()
      throw error
    })
    return () => {
      release()
      if (this.mutexes.get(key) === next) this.mutexes.delete(key)
    }
  }

  private acquireAccount(accountId: string, signal: AbortSignal | undefined): Promise<() => void> {
    const limit = Math.max(1, this.options.maxConcurrentPerAccount)
    let state = this.semaphores.get(accountId)
    if (state === undefined) { state = { active: 0, waiters: [] }; this.semaphores.set(accountId, state) }
    const gate = state
    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      const drain = (): void => {
        while (gate.active < limit && gate.waiters.length > 0) {
          const next = gate.waiters.shift() as () => void
          next()
        }
      }
      const grant = (): void => {
        if (isAbortedSignal(signal)) {
          rejectPromise(new TraeError('TRAE ACP request aborted', 'ABORTED', 'client'))
          queueMicrotask(drain)
          return
        }
        gate.active++
        let released = false
        resolvePromise(() => {
          if (released) return
          released = true
          gate.active--
          drain()
        })
      }
      if (gate.active < limit) grant()
      else {
        gate.waiters.push(grant)
        signal?.addEventListener('abort', () => {
          const idx = gate.waiters.indexOf(grant)
          if (idx >= 0) gate.waiters.splice(idx, 1)
          rejectPromise(new TraeError('TRAE ACP request aborted while waiting for account slot', 'ABORTED', 'client'))
        }, { once: true })
      }
    })
  }
}
