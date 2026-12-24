/**
 * Process, session, and conversation orchestration for the Qoder ACP provider
 * (`qodercn --acp` on China, `qoder --acp` on international).
 *
 * Each DSH session (and auxiliary purpose) owns one ACP process bound to one
 * ACP session, with DSH tools injected through a loopback MCP bridge (Streamable
 * HTTP when advertised, otherwise a stdio shim). Multi-account isolation uses
 * Qoder's native `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR` plus plain-file
 * credential storage (`QODER*_FORCE_FILE_STORAGE=true`), never `$HOME` changes
 * and never macOS keychain creation.
 *
 * Anti-risk guardrails for Qoder's shared-hardware `machine_id` model:
 * - bounded per-account concurrent requests (`maxConcurrentPerAccount`, default 2; 0 disables the per-account limit);
 * - `10605` / `queue_failed` marks a 10-minute cooldown on that account, resets
 *   the session, and NEVER triggers cross-account rotation (even when
 *   `rotateOnRateLimit` is enabled);
 * - a `queueNoticeMs` (default 45s) no-progress timer flags
 *   `sessionUsage.queueSuspected` unless we are parked on DSH tools.
 * @module dsh-llm-qoder-acp/runtime
 */

import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmFailure, RequestMessage, StreamChunk, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  AcpProcess, type AcpChild, type AcpConfigOption, type AcpHttpMcpServer, type AcpMcpServer, type AcpPermissionOutcome,
  type AcpPermissionRequest, type AcpPromptBlock, type AcpPromptResult, type AcpSessionListener,
  type AcpSpawner, type AcpStdioMcpServer, type AcpUsageUpdate,
} from './acp-process.ts'
import {
  DEFAULT_CONTEXT_WINDOW, ModelCatalog, effortValueFor, effortsFromValues, extractEffortsFromConfigOptions, nearestEffort,
} from './catalog.ts'
import {
  AccountPool, accountVisibleModels, buildLayouts, ensureLayout,
  type PoolAccountLayout, type PoolAccountProfile,
} from './acp-account-pool.ts'
import {
  EFFORTS, asEffort, asMcpTransport, current,
  type Config, type Effort, type McpTransportMode, type SystemProfile,
} from './config.ts'
import { AcpTurn, pumpStep, type ParkedCall } from './conversation.ts'
import {
  QoderCreditsReader, type CreditsProbe, type QoderCreditsSnapshot,
} from './credits.ts'
import {
  QUEUE_LIMIT_RETRY_AFTER_MS, classifyAcpResult, classifyQoderError, labeled, type ClassifiedFailure,
} from './failure.ts'
import {
  bridgeSystemPrompt, inputPrompt, MAX_REPLAY_BYTES, REPLAY_BUDGET_BYTES, renderTranscript, replayPrompt, splitSystem, toolPrefix, type ImageResolver,
} from './history.ts'
import { McpBridge, type BridgeCallRequest, type BridgeContent, type BridgeTool, type BridgeToolResult } from './mcp-bridge.ts'
import {
  accountAuthSignature, binarySignature, createWorkspace, localCredsSignature, prepareConfigDir, prepareWorkspacesRoot,
  readCliAccountIdentity, readLocalAccountIdentity, readVersion, removeWorkspace, resolveQoderBinary,
  resolveConfigDir, validateAccountEnv, type CommandRunner, type LocalAccountIdentity,
} from './preflight.ts'
import { rebalanceGlobalResidents, registerResidentProvider } from './acp-resident-budget.ts'
import {
  promptContextTokens, removeWorkspaceTranscriptDirs, resolveSessionTranscriptPath,
  toTokenUsage, TranscriptUsageTracker,
} from './usage.ts'
import { delay, digest, KeyedMutex, Semaphore } from './util.ts'
import type { QoderSite, SiteProfile } from './site.ts'
import { siteProfile } from './site.ts'

const MAIN_PURPOSE = 'main'
/** SSE keepalive cadence for parked MCP calls. */
const BRIDGE_KEEPALIVE_MS = 15_000
const CLIENT_VERSION = '0.1.0'
/** Bounded wait for an admission slot (request, resident, or per-account). */
const DEFAULT_ADMISSION_TIMEOUT_MS = 30_000
/** Bounded wait for the agent to acknowledge `session/cancel`. */
const DEFAULT_CANCEL_SETTLE_MS = 5_000
/** Graceful termination window before a forced kill. */
const DEFAULT_RETIRE_GRACE_MS = 2_000
/** Bound after the forced kill. */
const DEFAULT_RETIRE_FINAL_WAIT_MS = 2_000
/** Recorded host tool calls kept per session for permission correlation. */
const MAX_RECORDED_TOOL_CALLS = 256
const SWEEP_INTERVAL_MS = 15_000
const DEFAULT_SUBAGENT_SESSION_TTL_MS = 45_000
/** Default per-account concurrency ceiling and queue-suspicion window. */
const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 2
/** Max wait for headless `qoder login` to emit its authorization URL. */
const LOGIN_URL_TIMEOUT_MS = 15_000
/** Max lifetime of one background `qoder login` process before auto-expiry. */
const LOGIN_SESSION_TTL_MS = 10 * 60_000

/** Result of initiating a headless browser-link login for one account. */
export interface BrowserLoginStart {
  accountId: string
  url: string
  expiresAt: string
}

/** Result of polling one account's pending browser-link login. */
export interface BrowserLoginPoll {
  accountId: string
  state: 'idle' | 'pending' | 'expired' | 'error' | 'ok'
  email: string
  error?: string
  status: RuntimeStatus
}

interface ActiveLoginSession {
  accountId: string
  url: string
  expiresAt: number
  child: AcpChild
  done: boolean
  exitCode: number | null
  error?: string
  initialEmail: string
  initialCredsSignature: string
  timer: ReturnType<typeof setTimeout>
}

function extractLoginUrl(text: string): string | undefined {
  const device = /https?:\/\/[^\s"'<>]+\/device\/selectAccounts\?[^\s"'<>]+/i.exec(text)
  if (device !== null) return device[0].replace(/[),.;]+$/, '')
  const fallback = /https?:\/\/(?:[\w-]+\.)?qoder\.(?:com|cn)\/[^\s"'<>]+/i.exec(text)
  if (fallback !== null) return fallback[0].replace(/[),.;]+$/, '')
  const generic = /https?:\/\/[^\s"'<>]+/i.exec(text)
  return generic !== null ? generic[0].replace(/[),.;]+$/, '') : undefined
}
const DEFAULT_QUEUE_NOTICE_MS = 45_000
/** Cooldown fallback for non-10605 rate limits when the provider omits a reset. */
const RATE_LIMIT_COOLDOWN_FALLBACK_MS = 60_000
const RATE_LIMIT_COOLDOWN_MAX_MS = 24 * 60 * 60_000

/** Per-image ceiling for one inline ACP image block (base64 bytes). */
export const MAX_PROMPT_IMAGE_BYTES = 7 * 1024 * 1024

/**
 * Mirror Qoder CLI's `ozA()` MCP name normalizer: characters outside
 * `[a-zA-Z0-9_-]` become `_`, runs of `_` collapse to one, and leading/trailing
 * `_` are stripped.
 * @param name - raw MCP server or tool name.
 * @returns the normalized model-facing name fragment.
 */
export function sanitizeQoderMcpName(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * Build the `qodercn --acp` / `qoder --acp` launch argv, verified on Qoder CLI
 * 1.2.4. `--context-window` defaults silently to 1,000,000 (1M) so every
 * 1M-capable model uses full 1M context while 200K-only models (`efficient`)
 * fall back cleanly inside Qoder CLI; `--tools ""` MUST stay at the very end so
 * built-in tools are stripped while injected `mcp__<serverName>__*` tools
 * survive as first-class tools.
 * @param binary - resolved Qoder CLI executable.
 * @param serverName - this session's MCP server name (`dsh_<16 hex>`).
 * @param contextWindow - requested CLI context window in tokens (default 1,000,000).
 * @returns the complete child argv.
 */
export function buildAcpArgv(
  binary: string,
  serverName: string,
  contextWindow: number = DEFAULT_CONTEXT_WINDOW,
): string[] {
  const windowArg = Number.isInteger(contextWindow) && contextWindow > 0
    ? ['--context-window', String(contextWindow)]
    : []
  return [
    binary,
    '--acp',
    '--strict-mcp-config',
    '--allowed-mcp-server-names', serverName,
    '--setting-sources', 'local',
    '--disable-builtin-skills',
    '--settings', JSON.stringify({ autoMemoryEnabled: false, autoMemoryUserScopeEnabled: false, mcp: { lazyLoad: false } }),
    '--allowed-tools', `mcp__${serverName}__*`,
    '--system-prompt', bridgeSystemPrompt(toolPrefix(serverName)),
    ...windowArg,
    '--tools', '',
  ]
}

/** One tool call the host reported through `session/update`. */
export interface HostToolCall {
  toolCallId: string
  title?: string
  kind?: string
  rawInput?: unknown
  meta?: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * Extract Qoder's real tool name from `_meta`, preferring the site's namespace
 * and also accepting the sibling Qoder namespace (`qoder` vs `qodercn`).
 * @param meta - `_meta` carried by `tool_call` or permission `toolCall`.
 * @param metaNamespace - preferred namespace (`qodercn` or `qoder`).
 * @returns the reported tool name, or undefined.
 */
export function extractQoderToolName(
  meta: Record<string, unknown> | undefined,
  metaNamespace?: 'qodercn' | 'qoder',
): string | undefined {
  if (meta === undefined) return undefined
  const primary = metaNamespace ?? 'qodercn'
  const secondary: 'qodercn' | 'qoder' = primary === 'qodercn' ? 'qoder' : 'qodercn'
  for (const ns of [primary, secondary]) {
    const nested = asRecord(meta[ns])?.toolName
    if (typeof nested === 'string' && nested.length > 0) return nested
    const flat = meta[`${ns}/toolName`]
    if (typeof flat === 'string' && flat.length > 0) return flat
  }
  return undefined
}

/**
 * Match a model-facing tool suffix against declared DSH tool names: exact match
 * first, otherwise a unique `sanitizeQoderMcpName` match (fail closed on ties).
 */
function hasDeclaredTool(toolNames: ReadonlySet<string>, candidate: string): boolean {
  if (toolNames.has(candidate)) return true
  if (candidate.length === 0 || sanitizeQoderMcpName(candidate) !== candidate) return false
  let matches = 0
  for (const declared of toolNames) {
    if (sanitizeQoderMcpName(declared) === candidate) {
      matches++
      if (matches > 1) return false
    }
  }
  if (matches === 1) return true
  if (matches > 1) return false
  // Also accept unambiguous underscore-normalized aliases (e.g. `my-tool` -> `my_tool`).
  const normalizedCandidate = candidate.replace(/[^a-zA-Z0-9]/g, '_')
  if (normalizedCandidate !== candidate) return false
  let aliasMatches = 0
  for (const declared of toolNames) {
    if (declared.replace(/[^a-zA-Z0-9]/g, '_') === candidate) {
      aliasMatches++
      if (aliasMatches > 1) return false
    }
  }
  return aliasMatches === 1
}

/**
 * Fail-closed permission classifier: allow ONLY this session's
 * `mcp__<serverName>__<declaredTool>` identity from `_meta`, with `rawInput`
 * either `undefined` or a plain object. Titles and `kind` are never consulted.
 * @param toolCall - identity-merged host tool call.
 * @param serverName - this session's generated MCP server name.
 * @param toolNames - plain DSH tool names advertised to this session.
 * @param metaNamespace - preferred `_meta` namespace of this site.
 * @returns `'tool-call'` to allow once, or `undefined` to reject.
 */
export function permissionTarget(
  toolCall: HostToolCall,
  serverName: string | undefined,
  toolNames: ReadonlySet<string>,
  metaNamespace?: 'qodercn' | 'qoder',
): 'tool-call' | undefined {
  if (serverName === undefined || serverName.length === 0) return undefined
  const hostTool = extractQoderToolName(toolCall.meta, metaNamespace)
  if (hostTool === undefined) return undefined
  const prefixes = new Set([`mcp__${serverName}__`, `mcp__${sanitizeQoderMcpName(serverName)}__`])
  let suffix: string | undefined
  for (const prefix of prefixes) {
    if (hostTool.startsWith(prefix)) {
      suffix = hostTool.slice(prefix.length)
      break
    }
  }
  if (suffix === undefined || suffix.length === 0) return undefined
  if (!hasDeclaredTool(toolNames, suffix)) return undefined
  if (toolCall.rawInput !== undefined && asRecord(toolCall.rawInput) === undefined) return undefined
  return 'tool-call'
}

/** Host services the runtime uses. */
export interface RuntimeHost {
  config: Config
  spawnAcp: AcpSpawner
  runCommand: CommandRunner
  readImage: ImageResolver
  canReadImages(): boolean
  /** Absolute path of the compiled stdio MCP shim injected into `session/new`. */
  stdioBridgePath: string
  log: { info(message: string): void; warn(message: string): void }
  /** Notify catalog consumers that the model list changed. */
  onModelsChanged(): void
  /** Machine `$HOME` for the implicit `default` account; defaults to `os.homedir()`. */
  systemHome?: string
  /** Host platform; defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Admission wait before `MAX_SESSIONS`; overrides the 30-second default. */
  admissionTimeoutMs?: number
  /** Wait for a cancelled turn to settle; overrides the 5-second default. */
  cancelSettleMs?: number
  /** Graceful termination window before a forced kill. */
  retireGraceMs?: number
  /** Bound after the forced kill. */
  retireFinalWaitMs?: number
  /** Whether a DSH session id belongs to a subagent rather than a top-level conversation. */
  isSubagentSession?: ((sessionId: string) => boolean) | undefined
  /** Optional injectable `/usage` probe for deterministic credits tests. */
  creditsProbe?: CreditsProbe | undefined
}

/** Optional selector for reading one account's credits snapshot. */
export interface CreditsQuery {
  accountId?: string
  sessionId?: string
  force?: boolean
}

/** Live configuration overrides applied through the Web settings card. */
export interface LiveOverrides {
  contextWindow?: number
  defaultEffort?: Effort
  mcpTransport?: McpTransportMode
  maxConcurrentPerAccount?: number
  rotateOnRateLimit?: boolean
  /** Empty = all advertised models visible; non-empty = allowlist only. */
  visibleModels?: string[]
  /** Replace the declared account list; the machine account is controlled by `systemProfile`. */
  accounts?: PoolAccountProfile[]
  useSystemAccount?: boolean
  /** Proxy, context window, and model subset of the machine account. */
  systemProfile?: SystemProfile
}

/** One account of the pool, as the settings surface and account panel see it. */
export interface AccountStatus {
  id: string
  label: string
  system: boolean
  enabled: boolean
  root: string | undefined
  /** Declared `home` of the profile; empty when the account uses the pool default. */
  home: string
  env: Record<string, string>
  homeDir: string
  /** Qoder global config directory of this account (`~/.qoder-cn` or isolated `QODER*_CONFIG_DIR`). */
  configDir: string
  state: 'idle' | 'ready' | 'error'
  error: string | undefined
  /** ACP sessions currently bound to this account. */
  sessions: number
  /** Signed-in handle (`''` when signed out). */
  email: string
  authMode: 'oauth' | 'pat' | 'sak' | 'none'
  contextWindow: number
  visibleModels: string[]
  availableModels: { id: string; name: string; enabled: boolean }[]
  priority: number
  weight: number
  proxyUrl: string
}

/** Per-session usage and queue indicator surfaced by the composer pill. */
export interface SessionUsage {
  sessionId: string
  model: string
  /** Human-friendly display name for `model` (e.g. `Cantus` instead of `cmodel`). */
  modelName?: string
  contextTokens?: number
  contextWindow?: number
  contextUsageRatio?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  responseModelId?: string
  totalCredits?: number
  accountId?: string
  accountLabel?: string
  queueSuspected?: boolean
  updatedAt: string
}

/** Snapshot reported to the settings page and usage pill. */
export interface RuntimeStatus {
  site: QoderSite
  provider: string
  displayName: string
  state: 'idle' | 'starting' | 'ready' | 'error'
  error?: string
  binary?: string
  version?: string
  configDir: string
  contextWindow: number
  configuredContextWindow: number
  contextWindows: Record<string, number>
  defaultEffort: Effort
  mcpTransport: McpTransportMode
  maxConcurrentPerAccount: number
  rotateOnRateLimit: boolean
  models: { id: string; name: string; credits: string }[]
  availableModels: { id: string; name: string; enabled: boolean }[]
  visibleModels: string[]
  accounts: AccountStatus[]
  efforts: string[]
  liveSessions: number
  activeTurns: number
  cleanupFailures: number
  lastTurn?: {
    model: string
    effort: string
    contextTokens?: number
    contextWindow?: number
    totalCredits?: number
    queueSuspected?: boolean
    at: string
  }
}

interface PromptPlan {
  rebuild: boolean
  history: readonly RequestMessage[]
  input: readonly RequestMessage[]
}

/** One spawned process with the resources it owns until the OS confirms exit. */
interface Runner {
  readonly proc: AcpProcess
  readonly workspace: string
  readonly qoderConfigDir: string
  released: boolean
  retiring: boolean
  retirement: Promise<void> | undefined
}

/** Per-turn account-concurrency permit gate. */
interface AccountGate {
  readonly turn: AcpTurn
  readonly accountId: string | undefined
  current: (() => void) | undefined
  closed: boolean
}

interface Conversation {
  readonly key: string
  readonly purpose: string
  readonly dshSessionId: string | undefined
  readonly isSubagent: boolean
  readonly tag: string
  opening: boolean
  process: AcpProcess | undefined
  runner: Runner | undefined
  sessionId: string | undefined
  tenantKey: string | undefined
  /** Random MCP server name injected for this session (`dsh_<16 hex>`). */
  serverName: string | undefined
  configOptions: AcpConfigOption[]
  advertisedIds: string[]
  fingerprint: string | undefined
  system: string
  advertisedTools: BridgeTool[]
  activeTools: BridgeTool[]
  toolNames: Set<string>
  knownIds: string[] | undefined
  knownDigests: string[] | undefined
  issuedIds: Set<string>
  toolCalls: Map<string, HostToolCall>
  turn: AcpTurn | undefined
  turnGeneration: number
  dirty: boolean
  lastUsed: number
  model: string | undefined
  effort: Effort | undefined
  responseModelId: string | undefined
  workspace: string | undefined
  accountId: string | undefined
  /** Account-concurrency permit gate for the active turn; released while parked on DSH tools. */
  accountGate: AccountGate | undefined
  retiring: boolean
  retirement: Promise<void> | undefined
  usageTracker: TranscriptUsageTracker | undefined
  /** Highest raw cumulative credits already booked into the DSH ledger for this ACP session. */
  creditsHighwater: number
  hasExactStepUsage: boolean
  observedContextWindow: number | undefined
  stderrMark: number
  lastPromptProgressAt: number
  queueSuspected: boolean
  queueTimer: ReturnType<typeof setInterval> | undefined
}

/** Proxy URL declared in one account's environment, or empty when inherited. */
function proxyUrlFromEnv(env: Record<string, string>): string {
  return env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || ''
}

const queueLimitErrors = new WeakSet<object>()

/**
 * Whether a mapped error originated from Qoder's 10605 / p4 queue risk control.
 * @param error - thrown value.
 * @returns true when cross-account rotation must be skipped.
 */
export function isQueueLimitError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && queueLimitErrors.has(error)
}

/** Owner of the ACP processes, the MCP bridge, and every conversation. */
export class QoderRuntime {
  readonly bridge: McpBridge
  readonly catalog: ModelCatalog
  readonly site: SiteProfile
  private readonly configDir: string
  private readonly workspacesRoot: string
  private readonly systemHome: string
  private readonly requestSlots: Semaphore
  private readonly residentSlots: Semaphore
  private pool = new AccountPool([])
  private readonly accountErrors = new Map<string, string>()
  /** Per-(account, model) cooldown for ordinary non-10605 rate limits. */
  private readonly rateLimitCooldowns = new Map<string, number>()
  /** Account-level cooldown end times for 10605 / queue_failed risk control. */
  private readonly queueCooldowns = new Map<string, number>()
  private readonly activeRequestsByAccount = new Map<string, number>()
  private binary: string | undefined
  private version: string | undefined
  private starting: Promise<void> | undefined
  private warming: Promise<void> | undefined
  private preparingAccounts: Promise<void> | undefined
  private state: RuntimeStatus['state'] = 'idle'
  private lastError: string | undefined
  private readonly conversations = new Map<string, Conversation>()
  private readonly tenants = new Map<string, Conversation>()
  private readonly mutex = new KeyedMutex()
  private readonly sessionUsage = new Map<string, SessionUsage>()
  /** Cumulative main-purpose credits per DSH session across ACP rebuilds. */
  private readonly sessionCreditsLedger = new Map<string, number>()
  private readonly retirements = new Set<Promise<void>>()
  private readonly activeLogins = new Map<string, ActiveLoginSession>()
  private readonly cachedIdentities = new Map<string, { sig: string; email: string }>()
  private readonly probingIdentities = new Map<string, Promise<LocalAccountIdentity>>()
  private readonly creditsReader: QoderCreditsReader
  private cleanupFailures = 0
  private readonly sweeper: ReturnType<typeof setInterval>
  private readonly unregisterBudget: () => void
  private lastTurn: RuntimeStatus['lastTurn']
  private overrides: LiveOverrides = {}
  private disposed = false

  /** @param host - host services. */
  constructor(private readonly host: RuntimeHost) {
    this.site = siteProfile(host.config.site)
    this.configDir = prepareConfigDir(resolveConfigDir(host.config.configDir, this.site.cacheDirName))
    this.workspacesRoot = prepareWorkspacesRoot(this.configDir)
    this.systemHome = host.systemHome ?? homedir()
    this.requestSlots = new Semaphore(host.config.maxConcurrentRequests)
    this.residentSlots = new Semaphore(host.config.maxLiveSessions)
    this.catalog = new ModelCatalog(
      join(this.configDir, 'catalog.json'),
      host.config.hiddenModels,
      this.effectiveVisibleModels(),
    )
    this.bridge = new McpBridge({
      listTools: tenantKey => this.listTools(tenantKey),
      callTool: request => this.callTool(request),
    }, { keepAliveMs: BRIDGE_KEEPALIVE_MS, log: message => host.log.info(message) })
    this.pool = new AccountPool(this.resolveLayouts())
    this.creditsReader = new QoderCreditsReader(
      join(this.configDir, 'credits-cache.json'),
      host.creditsProbe,
    )
    this.loadIdentityCache()
    void this.prepareAccounts()
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS)
    this.sweeper.unref?.()
    this.unregisterBudget = registerResidentProvider(
      `${host.config.provider}-${randomBytes(4).toString('hex')}`,
      {
        countLive: () => [...this.conversations.values()].filter(conv => conv.runner !== undefined && !conv.runner.retiring).length,
        oldestIdleAt: () => this.oldestIdleConversation()?.lastUsed,
        evictOldestIdle: () => {
          const victim = this.oldestIdleConversation()
          if (victim === undefined) return false
          this.resetSession(victim)
          this.conversations.delete(victim.key)
          return true
        },
      },
    )
  }

  /** Configured context window (0 = per-model window). */
  configuredContextWindow(): number {
    return this.overrides.contextWindow ?? current(this.host.config.contextWindow) ?? 0
  }

  /** Declared provider context window (capped at the largest advertised model window). */
  contextWindow(): number {
    const maxWindow = this.catalog.maxAdvertisedContextWindow()
    const configured = this.configuredContextWindow()
    return configured > 0 ? Math.min(configured, maxWindow) : maxWindow
  }

  /** Declared context window of one model, capped at the model's real window. */
  contextWindowFor(model: string, accountId?: string): number {
    const modelMax = this.catalog.contextWindowFor(model)
    const layout = accountId === undefined ? undefined : this.pool.get(accountId)
    const configured = layout === undefined ? this.configuredContextWindow() : this.accountContextWindow(layout)
    return configured > 0 ? Math.min(configured, modelMax) : modelMax
  }

  /** Effort one model will actually run at. */
  effectiveEffort(model: string, requested: Effort): Effort {
    const offered = this.catalog.effortsFor(model)
    return offered.length > 0 ? nearestEffort(requested, offered) : requested
  }

  /** Default effort. */
  defaultEffort(): Effort {
    return this.overrides.defaultEffort ?? current(this.host.config.defaultEffort) ?? 'high'
  }

  /** Effective MCP transport mode. */
  mcpTransport(): McpTransportMode {
    return this.overrides.mcpTransport ?? asMcpTransport(current(this.host.config.mcpTransport)) ?? 'auto'
  }

  /** Effective per-account concurrency ceiling. */
  maxConcurrentPerAccount(): number {
    const value = this.overrides.maxConcurrentPerAccount ?? current(this.host.config.maxConcurrentPerAccount)
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_CONCURRENT_PER_ACCOUNT
  }

  /** Whether non-10605 rate limits may rotate to another pool account. */
  rotateOnRateLimit(): boolean {
    return (this.overrides.rotateOnRateLimit ?? current(this.host.config.rotateOnRateLimit)) === true
  }

  private effectiveVisibleModels(): readonly string[] {
    return this.overrides.visibleModels ?? current(this.host.config.visibleModels) ?? []
  }

  /** Provider-level model allowlist, normalized; empty offers every advertised model. */
  providerVisible(): string[] {
    return accountVisibleModels([...(this.effectiveVisibleModels() ?? [])])
  }

  /** Live profile of the implicit machine account. */
  systemProfile(overrides: LiveOverrides = this.overrides): SystemProfile {
    const profile = overrides.systemProfile ?? current(this.host.config.systemProfile)
    if (profile === undefined || profile === null) return { env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }
    return {
      env: { ...(profile.env ?? {}) },
      contextWindow: Number(profile.contextWindow) || 0,
      visibleModels: accountVisibleModels(profile.visibleModels),
      priority: typeof profile.priority === 'number' && Number.isInteger(profile.priority) && profile.priority >= 1 ? profile.priority : 1,
      weight: typeof profile.weight === 'number' && Number.isInteger(profile.weight) && profile.weight >= 1 ? profile.weight : 1,
    }
  }

  private resolveLayouts(overrides: LiveOverrides = this.overrides): PoolAccountLayout[] {
    return buildLayouts({
      home: this.configDir,
      accounts: overrides.accounts ?? current(this.host.config.accounts) ?? [],
      useSystemAccount: (overrides.useSystemAccount ?? current(this.host.config.useSystemAccount)) !== false,
      systemHome: this.systemHome,
      systemProfile: this.systemProfile(overrides),
      configSubdir: 'qoder',
      platform: this.host.platform ?? process.platform,
    })
  }

  /** Validate the effective account layout without committing overrides or changing the pool. */
  validateConfiguration(patch: LiveOverrides): void {
    this.resolveLayouts({ ...this.overrides, ...patch })
  }

  /** Qoder global config directory (`qoder_oauth_creds.json` root) of one account. */
  private qoderConfigDir(layout: PoolAccountLayout): string {
    if (layout.system) {
      return layout.env[this.site.configDirEnv] ?? join(this.systemHome, this.site.defaultConfigSubdir)
    }
    return layout.configDir
  }

  private identityCachePath(): string {
    return join(this.configDir, 'account-identities.json')
  }

  private loadIdentityCache(): void {
    try {
      const raw = JSON.parse(readFileSync(this.identityCachePath(), 'utf8')) as unknown
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
      for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const sig = (entry as { sig?: unknown }).sig
        const email = (entry as { email?: unknown }).email
        if (typeof sig === 'string' && sig.length > 0 && typeof email === 'string' && email.length > 0) {
          this.cachedIdentities.set(id, { sig, email })
        }
      }
    } catch {
      // Cache is optional and rebuilt on demand.
    }
  }

  private saveIdentityCache(): void {
    try {
      const payload: Record<string, { sig: string; email: string }> = {}
      for (const [id, entry] of this.cachedIdentities.entries()) payload[id] = entry
      const target = this.identityCachePath()
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(tmp, target)
    } catch {
      // Non-fatal: cache only accelerates repeated status() calls.
    }
  }

  /**
   * Synchronous non-blocking identity view for `accounts()` / `status()`.
   * When Qoder 1.2.4's encrypted `.auth/user` exists without a cached CLI
   * status lookup yet, triggers a deduplicated background `qoder status` probe.
   */
  private resolveIdentitySync(layout: PoolAccountLayout): LocalAccountIdentity {
    const configDir = this.qoderConfigDir(layout)
    const mergedEnv = { ...this.host.config.extraEnv, ...layout.env }
    const direct = readLocalAccountIdentity(configDir, this.site.id, mergedEnv)
    if (direct.authMode === 'pat' || direct.authMode === 'sak' || direct.email.length > 0) return direct

    const sig = localCredsSignature(configDir)
    if (sig.length === 0) {
      if (this.cachedIdentities.delete(layout.id)) this.saveIdentityCache()
      return { email: '', authMode: 'none' }
    }
    const cached = this.cachedIdentities.get(layout.id)
    if (cached !== undefined && cached.sig === sig && cached.email.length > 0) {
      return { email: cached.email, authMode: 'oauth' }
    }
    if (direct.authMode === 'oauth') {
      if (!this.disposed && !this.probingIdentities.has(layout.id)) {
        void this.probeCliIdentity(layout, false).catch(() => {})
      }
      return { email: '已登录', authMode: 'oauth' }
    }
    return { email: '', authMode: 'none' }
  }

  /**
   * Resolve an account's real email via `<binary> status` when credentials live
   * in Qoder 1.2.4's encrypted `.auth/user` store, caching by file signature.
   */
  private async probeCliIdentity(layout: PoolAccountLayout, force = false): Promise<LocalAccountIdentity> {
    const configDir = this.qoderConfigDir(layout)
    const mergedEnv = { ...this.host.config.extraEnv, ...layout.env }
    const direct = readLocalAccountIdentity(configDir, this.site.id, mergedEnv)
    if (direct.authMode === 'pat' || direct.authMode === 'sak' || direct.email.length > 0) return direct

    const sig = localCredsSignature(configDir)
    if (sig.length === 0) {
      if (this.cachedIdentities.delete(layout.id)) this.saveIdentityCache()
      return { email: '', authMode: 'none' }
    }
    if (!force) {
      const cached = this.cachedIdentities.get(layout.id)
      if (cached !== undefined && cached.sig === sig && cached.email.length > 0) {
        return { email: cached.email, authMode: 'oauth' }
      }
    }
    const existing = this.probingIdentities.get(layout.id)
    if (existing !== undefined && !force) return existing

    const task = (async (): Promise<LocalAccountIdentity> => {
      let binary = this.binary
      if (binary === undefined) {
        try {
          binary = resolveQoderBinary(this.site.id, this.host.config.command)
        } catch {
          return direct.authMode === 'oauth' ? { email: '已登录', authMode: 'oauth' } : { email: '', authMode: 'none' }
        }
      }
      const probed = await readCliAccountIdentity(binary, this.host.runCommand, this.accountOverlay(layout))
      if (probed.ok && probed.identity.email.length > 0) {
        const latestSig = localCredsSignature(configDir) || sig
        this.cachedIdentities.set(layout.id, { sig: latestSig, email: probed.identity.email })
        this.saveIdentityCache()
        return probed.identity
      }
      if (probed.ok) {
        if (this.cachedIdentities.delete(layout.id)) this.saveIdentityCache()
        return { email: '', authMode: 'none' }
      }
      return direct.authMode === 'oauth' ? { email: '已登录', authMode: 'oauth' } : { email: '', authMode: 'none' }
    })()
    this.probingIdentities.set(layout.id, task)
    try {
      return await task
    } finally {
      if (this.probingIdentities.get(layout.id) === task) this.probingIdentities.delete(layout.id)
    }
  }

  private async prepareAccount(layout: PoolAccountLayout): Promise<void> {
    try {
      ensureLayout(layout)
      const mergedEnv: Record<string, string> = { ...this.host.config.extraEnv, ...layout.env }
      const envError = validateAccountEnv(mergedEnv, this.site.id) ?? validateAccountEnv(layout.env, this.site.id)
      if (envError !== undefined) throw new Error(envError)
      this.accountErrors.delete(layout.id)
      // Warm cached email in background when `.auth/user` exists so Settings shows the exact address.
      const configDir = this.qoderConfigDir(layout)
      const direct = readLocalAccountIdentity(configDir, this.site.id, mergedEnv)
      if (direct.authMode === 'oauth' && direct.email.length === 0 && !this.disposed) {
        void this.probeCliIdentity(layout, false).catch(() => {})
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.accountErrors.set(layout.id, message)
      this.host.log.warn(`qoder-acp: account "${layout.id}" is not ready: ${message}`)
    }
  }

  /** Prepare directories of all configured accounts (never touches OS keychains). */
  async prepareAccounts(): Promise<void> {
    const run = async (): Promise<void> => {
      const layouts = this.pool.list()
      const liveIds = new Set(layouts.map(layout => layout.id))
      for (const id of [...this.accountErrors.keys()]) if (!liveIds.has(id)) this.accountErrors.delete(id)
      for (const layout of layouts) await this.prepareAccount(layout)
    }
    const task = (this.preparingAccounts ?? Promise.resolve()).then(run, run)
    this.preparingAccounts = task.finally(() => {
      if (this.preparingAccounts === task) this.preparingAccounts = undefined
    })
    return task
  }

  /**
   * Ensure one account's directory and environment are valid before use.
   * @param accountId - account key.
   * @param _options - accepted for interface parity (`unlock` is a no-op: Qoder uses file storage).
   * @returns the resolved layout.
   * @throws when the account is unknown or its environment fails validation.
   */
  async ensureAccountReady(accountId: string, _options?: { unlock?: boolean }): Promise<PoolAccountLayout> {
    if (this.preparingAccounts !== undefined) await this.preparingAccounts
    const layout = this.pool.get(accountId)
    if (layout === undefined) throw new TypeError(`Unknown qoder account "${accountId}"`)
    await this.prepareAccount(layout)
    const error = this.accountErrors.get(accountId)
    if (error !== undefined) throw new Error(`Qoder account "${accountId}" is not ready: ${error}`)
    return layout
  }

  /** Re-verify one account's directory and environment and refresh its status. */
  async refreshAccount(accountId: string): Promise<RuntimeStatus> {
    const layout = await this.ensureAccountReady(accountId)
    this.creditsReader.invalidate(accountId)
    await this.probeCliIdentity(layout, true)
    return this.status()
  }

  /**
   * Start a headless device-authorization login (`<binary> login` with
   * `CI=1`, `SSH_CONNECTION`, `BROWSER=false`, `DISPLAY=""`) so Qoder CLI
   * prints its `https://qoder.(com|cn)/device/selectAccounts?...` URL without
   * opening a local browser window. Works identically on macOS and headless
   * Linux VPS hosts: the user opens the link in any browser on any device while
   * the host CLI process polls the Qoder backend and saves `qoder_oauth_creds.json`.
   */
  async beginLogin(accountId: string): Promise<BrowserLoginStart> {
    if (this.disposed) throw new LlmError('Qoder provider was disposed', 'TRANSPORT')
    const layout = await this.ensureAccountReady(accountId)
    await this.ensureReady()
    const binary = this.binary as string
    this.cancelLogin(accountId)

    const configDir = this.qoderConfigDir(layout)
    const initialCredsSignature = localCredsSignature(configDir)
    const initialIdentity = initialCredsSignature.length > 0
      ? this.resolveIdentitySync(layout)
      : { email: '', authMode: 'none' as const }

    const baseOverlay = this.accountOverlay(layout) ?? {}
    const loginEnv: NodeJS.ProcessEnv = {
      ...baseOverlay,
      CI: '1',
      SSH_CONNECTION: '1 2 3 4',
      BROWSER: 'false',
      DISPLAY: '',
    }
    const child = this.host.spawnAcp([binary, 'login'], this.workspacesRoot, loginEnv)
    let stdoutText = ''
    const url = await new Promise<string>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.stdout.off('data', onData)
        fn()
      }
      const inspect = (): void => {
        const found = extractLoginUrl(`${stdoutText}\n${child.stderrTail()}`)
        if (found !== undefined) finish(() => resolve(found))
      }
      const onData = (chunk: Buffer | string): void => {
        stdoutText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        inspect()
      }
      const timer = setTimeout(() => {
        finish(() => {
          child.terminate()
          const tail = `${stdoutText}\n${child.stderrTail()}`.trim().slice(-300)
          reject(new Error(`qoder-acp: timed out waiting for login URL${tail ? `: ${tail}` : ''}`))
        })
      }, LOGIN_URL_TIMEOUT_MS)
      timer.unref?.()
      child.stdout.on('data', onData)
      void child.exited.then(({ code, signal }) => {
        inspect()
        finish(() => {
          const tail = `${stdoutText}\n${child.stderrTail()}`.trim().slice(-300)
          reject(new Error(`qoder-acp: login exited before emitting URL (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`))
        })
      })
    })

    const expiresAt = Date.now() + LOGIN_SESSION_TTL_MS
    const session: ActiveLoginSession = {
      accountId,
      url,
      expiresAt,
      child,
      done: false,
      exitCode: null,
      initialEmail: initialIdentity.email,
      initialCredsSignature,
      timer: setTimeout(() => {
        if (this.activeLogins.get(accountId) === session) this.cancelLogin(accountId)
      }, LOGIN_SESSION_TTL_MS),
    }
    session.timer.unref?.()
    this.activeLogins.set(accountId, session)
    void child.exited.then(({ code, signal }) => {
      session.done = true
      session.exitCode = code
      clearTimeout(session.timer)
      if (code !== 0) {
        const tail = child.stderrTail().trim().split('\n').slice(-3).join(' | ')
        session.error = tail.length > 0
          ? tail
          : `login exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`
      }
    })
    return {
      accountId,
      url,
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }

  /**
   * Poll one account's pending headless login. Detects both Qoder 1.2.4's
   * encrypted `.auth/user` credential store (resolving its email via
   * `<binary> status`) and legacy `qoder_oauth_creds.json`, then triggers
   * background catalog warmup when no models are cached yet.
   */
  async pollLogin(accountId: string): Promise<BrowserLoginPoll> {
    if (this.preparingAccounts !== undefined) await this.preparingAccounts
    const layout = this.pool.get(accountId)
    if (layout === undefined) throw new TypeError(`Unknown qoder account "${accountId}"`)
    const session = this.activeLogins.get(accountId)
    const configDir = this.qoderConfigDir(layout)
    const currentSig = localCredsSignature(configDir)
    const completeLogin = async (email: string): Promise<BrowserLoginPoll> => {
      if (session !== undefined) this.cancelLogin(accountId)
      this.creditsReader.invalidate(accountId)
      await this.prepareAccount(layout)
      if (!this.catalog.observed || this.catalog.list().length === 0) {
        await this.warmup().catch((error: unknown) => {
          this.host.log.warn(`qoder-acp: post-login warmup failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
      return { accountId, state: 'ok', email, status: this.status() }
    }
    if (session === undefined) {
      const resolved = await this.probeCliIdentity(layout, false)
      if (resolved.email.length > 0) return completeLogin(resolved.email)
      return { accountId, state: 'idle', email: '', status: this.status() }
    }
    const credsChanged = currentSig.length > 0 && currentSig !== session.initialCredsSignature
    if (credsChanged) {
      const probed = await this.probeCliIdentity(layout, true)
      if (probed.email.length > 0) return completeLogin(probed.email)
    }
    if (Date.now() > session.expiresAt) {
      this.cancelLogin(accountId)
      return { accountId, state: 'expired', email: '', error: '登录授权链接已过期，请重新点击「登录」生成新链接', status: this.status() }
    }
    if (session.done) {
      this.activeLogins.delete(accountId)
      clearTimeout(session.timer)
      const recheck = await this.probeCliIdentity(layout, true)
      if (session.exitCode === 0 && recheck.email.length > 0) {
        return completeLogin(recheck.email)
      }
      return {
        accountId,
        state: 'error',
        email: '',
        error: session.error ?? '登录进程已退出但未检测到登录凭据',
        status: this.status(),
      }
    }
    return { accountId, state: 'pending', email: '', status: this.status() }
  }

  /** Cancel and terminate one account's pending headless login process. */
  cancelLogin(accountId: string): void {
    const session = this.activeLogins.get(accountId)
    if (session === undefined) return
    this.activeLogins.delete(accountId)
    clearTimeout(session.timer)
    if (!session.done) {
      try { session.child.terminate() } catch { /* already exited */ }
    }
  }

  /** Pool account a DSH session's main conversation runs on. */
  accountForSession(sessionId: string): string | undefined {
    if (sessionId.length === 0) return undefined
    return this.conversations.get(`${sessionId}|${MAIN_PURPOSE}`)?.accountId
  }

  /**
   * Environment overlay for one account: sandbox accounts pin
   * `QODERCN_CONFIG_DIR`/`QODER_CONFIG_DIR` to `layout.configDir` plus file
   * credential storage and never override `HOME`; the system account uses the
   * default `~/.qoder-cn` / `~/.qoder` root.
   */
  private accountOverlay(layout: PoolAccountLayout): NodeJS.ProcessEnv | undefined {
    const overlay: NodeJS.ProcessEnv = { ...layout.env }
    delete overlay.HOME
    delete overlay.USERPROFILE
    if (!layout.system) {
      overlay[this.site.configDirEnv] = layout.configDir
      overlay[this.site.forceFileStorageEnv] = 'true'
    } else {
      delete overlay[this.site.configDirEnv]
    }
    return Object.keys(overlay).length === 0 ? undefined : overlay
  }

  /** Environment overlay of one configured account (for diagnostics/tests). */
  accountEnvironment(accountId: string): NodeJS.ProcessEnv | undefined {
    const layout = this.pool.get(accountId)
    if (layout === undefined) throw new Error(`qoder-acp: unknown account "${accountId}"`)
    return this.accountOverlay(layout)
  }

  private accountContextWindow(layout: PoolAccountLayout): number {
    return layout.contextWindow > 0 ? layout.contextWindow : this.configuredContextWindow()
  }

  /** Whether one account may serve a model (provider ∩ account allowlists). */
  servesModel(accountId: string | undefined, model: string): boolean {
    const provider = this.providerVisible()
    if (provider.length > 0 && !provider.some(entry => entry === model || entry === '*' || (entry.endsWith('*') && model.startsWith(entry.slice(0, -1))))) return false
    if (accountId === undefined) return true
    const layout = this.pool.get(accountId)
    if (layout === undefined) return true
    return layout.visibleModels.length === 0 || layout.visibleModels.includes(model)
  }

  private isRateLimited(accountId: string, model: string): boolean {
    const key = `${accountId}\u0000${model}`
    const until = this.rateLimitCooldowns.get(key)
    if (until === undefined) return false
    if (until <= Date.now()) {
      this.rateLimitCooldowns.delete(key)
      return false
    }
    return true
  }

  private isQueueCooling(accountId: string): number | undefined {
    const until = this.queueCooldowns.get(accountId)
    if (until === undefined) return undefined
    if (until <= Date.now()) {
      this.queueCooldowns.delete(accountId)
      return undefined
    }
    return until
  }

  /** Cool one account for 10605 queue risk control, drop its session, never rotate. */
  private suspendForQueueLimit(conv: Conversation, model: string): void {
    const accountId = conv.accountId
    if (accountId === undefined) return
    const until = Date.now() + QUEUE_LIMIT_RETRY_AFTER_MS
    this.queueCooldowns.set(accountId, until)
    conv.queueSuspected = true
    this.resetSession(conv)
    // Publish a queue-flagged pill snapshot for the cooldown while retaining the
    // cross-ACP session credits ledger.
    if (conv.purpose === MAIN_PURPOSE && conv.dshSessionId !== undefined) {
      const modelName = this.modelDisplayName(model)
      const totalCredits = this.sessionCreditsLedger.get(conv.dshSessionId)
      this.sessionUsage.set(conv.dshSessionId, {
        sessionId: conv.dshSessionId,
        model,
        ...modelName !== undefined ? { modelName } : {},
        contextWindow: this.contextWindowFor(model, accountId),
        ...totalCredits !== undefined ? { totalCredits } : {},
        queueSuspected: true,
        updatedAt: new Date().toISOString(),
      })
    }
    this.host.log.warn(`qoder-acp: 10605/queue risk control on account "${accountId}"; cooling until ${new Date(until).toLocaleString('en-GB', { hour12: false })} without account rotation`)
  }

  private suspendForRateLimit(conv: Conversation, model: string, retryAfterMs: number | undefined): void {
    const accountId = conv.accountId
    if (accountId === undefined) return
    const window = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : RATE_LIMIT_COOLDOWN_FALLBACK_MS
    const resetsAt = Date.now() + Math.min(window, RATE_LIMIT_COOLDOWN_MAX_MS)
    this.rateLimitCooldowns.set(`${accountId}\u0000${model}`, resetsAt)
    this.resetSession(conv)
    conv.accountId = undefined
  }

  private hasRotationCandidate(model: string): boolean {
    const broken = new Set(this.accountErrors.keys())
    return this.pool.enabled().some(entry =>
      !broken.has(entry.id)
      && this.isQueueCooling(entry.id) === undefined
      && !this.isRateLimited(entry.id, model)
      && this.servesModel(entry.id, model))
  }

  private accountFor(conv: Conversation, model?: string): PoolAccountLayout {
    const broken = new Set(this.accountErrors.keys())
    const cooling = (id: string): boolean =>
      this.isQueueCooling(id) !== undefined || (model !== undefined && this.isRateLimited(id, model))
    const bound = conv.accountId === undefined ? undefined : this.pool.get(conv.accountId)
    if (bound !== undefined && bound.enabled && !broken.has(bound.id) && !cooling(bound.id)
      && (model === undefined || this.servesModel(bound.id, model))) return bound

    const liveByAccount = new Map<string, number>()
    for (const c of this.conversations.values()) {
      if (c.sessionId !== undefined && c.accountId !== undefined) {
        liveByAccount.set(c.accountId, (liveByAccount.get(c.accountId) ?? 0) + 1)
      }
    }
    const excluded = new Set(broken)
    for (const layout of this.pool.enabled()) {
      if (cooling(layout.id) || (model !== undefined && !this.servesModel(layout.id, model))) excluded.add(layout.id)
    }
    const pick = this.pool.pick(
      excluded,
      id => liveByAccount.get(id) ?? 0,
      id => {
        const active = this.activeRequestsByAccount.get(id) ?? 0
        const limit = this.maxConcurrentPerAccount()
        // 0 disables the ceiling; keep raw active count as the load score so pick still spreads work.
        return limit > 0 ? active / limit : active
      },
    )
    if (pick === undefined) {
      const cooled = this.pool.enabled().filter(entry => !broken.has(entry.id) && this.isQueueCooling(entry.id) !== undefined)
      if (cooled.length > 0 && cooled.length === this.pool.enabled().length) {
        const until = Math.min(...cooled.map(entry => this.isQueueCooling(entry.id) ?? Date.now()))
        throw queueLimitFailure(
          labeled('RATE_LIMIT', `Qoder 所有账号均处于 10605 排队风控冷却中，最早 ${new Date(until).toLocaleString('en-GB', { hour12: false })} 恢复；请勿频繁换号`),
          Math.max(1, until - Date.now()),
        )
      }
      if (model !== undefined) {
        const rateCooled = this.pool.enabled().filter(entry => !broken.has(entry.id) && this.isRateLimited(entry.id, model))
        if (rateCooled.length > 0) {
          const resetsAt = Math.min(...rateCooled.map(entry => this.rateLimitCooldowns.get(`${entry.id}\u0000${model}`) ?? 0))
          throw llmFailure({
            message: labeled('RATE_LIMIT', `Qoder 模型 "${model}" 的可用账号均在限流冷却中，最早 ${new Date(resetsAt).toLocaleString('en-GB', { hour12: false })} 恢复`),
            code: 'RATE_LIMIT',
            providerRetryAfterMs: Math.max(1, resetsAt - Date.now()),
          })
        }
      }
      const firstBroken = this.pool.enabled().find(entry => broken.has(entry.id))
      if (firstBroken !== undefined) {
        throw new Error(`qoder-acp: account "${firstBroken.id}" is not ready: ${this.accountErrors.get(firstBroken.id)}`)
      }
      throw new Error('qoder-acp: every account is disabled; enable one in Settings → Qoder')
    }
    conv.accountId = pick.layout.id
    this.pool.markUsed(pick.layout.id)
    return pick.layout
  }

  /** Every configured account with live session counts and local sign-in identity. */
  accounts(): AccountStatus[] {
    const sessions = new Map<string, number>()
    for (const conv of this.conversations.values()) {
      if (conv.sessionId === undefined || conv.accountId === undefined) continue
      sessions.set(conv.accountId, (sessions.get(conv.accountId) ?? 0) + 1)
    }
    const available = this.catalog.available().map(model => ({ id: model.id, name: model.name, enabled: model.enabled }))
    return this.pool.list().map((layout) => {
      const live = sessions.get(layout.id) ?? 0
      const error = this.accountErrors.get(layout.id)
      const identity = this.resolveIdentitySync(layout)
      const row: AccountStatus = {
        id: layout.id,
        label: layout.label,
        system: layout.system,
        enabled: layout.enabled,
        root: layout.root,
        home: layout.declaredHome,
        env: { ...layout.env },
        homeDir: layout.homeDir,
        configDir: this.qoderConfigDir(layout),
        state: error !== undefined ? 'error' : live > 0 ? 'ready' : 'idle',
        error,
        sessions: live,
        email: identity.email,
        authMode: identity.authMode,
        contextWindow: layout.contextWindow,
        visibleModels: [...layout.visibleModels],
        availableModels: available,
        priority: layout.priority,
        weight: layout.weight,
        proxyUrl: proxyUrlFromEnv(layout.env),
      }
      return row
    })
  }

  /** Apply live runtime settings immediately and notify catalog observers. */
  configure(patch: LiveOverrides): RuntimeStatus {
    const next: LiveOverrides = { ...patch }
    if (next.visibleModels !== undefined) next.visibleModels = accountVisibleModels(next.visibleModels)
    if (next.systemProfile !== undefined) {
      next.systemProfile = {
        env: { ...next.systemProfile.env },
        contextWindow: Number(next.systemProfile.contextWindow) || 0,
        visibleModels: accountVisibleModels(next.systemProfile.visibleModels),
        priority: Number(next.systemProfile.priority) || 1,
        weight: Number(next.systemProfile.weight) || 1,
      }
    }
    if (next.maxConcurrentPerAccount !== undefined) {
      const rounded = Math.round(next.maxConcurrentPerAccount)
      next.maxConcurrentPerAccount = next.maxConcurrentPerAccount === 0
        ? 0
        : (Number.isFinite(rounded) ? Math.max(1, Math.min(16, rounded)) : 1)
    }
    if (next.accounts !== undefined) next.accounts = next.accounts.map(profile => ({ ...profile }))
    const overrides = { ...this.overrides, ...next }
    const layouts = next.accounts !== undefined || next.useSystemAccount !== undefined || next.systemProfile !== undefined
      ? this.resolveLayouts(overrides)
      : undefined
    this.overrides = overrides
    if (layouts !== undefined) {
      this.pool.sync(layouts)
      for (const layout of this.pool.list()) this.creditsReader.invalidate(layout.id)
      void this.prepareAccounts()
    }
    const cached = this.catalog.lastObservedModels()
    if (cached !== undefined) {
      this.catalog.observe(cached, this.host.config.hiddenModels, this.effectiveVisibleModels())
    }
    if (next.contextWindow !== undefined || next.accounts !== undefined || next.systemProfile !== undefined) {
      for (const [sid, entry] of this.sessionUsage) {
        const nextWindow = this.contextWindowFor(entry.model, entry.accountId)
        this.sessionUsage.set(sid, {
          ...entry,
          contextWindow: nextWindow,
          ...entry.contextTokens !== undefined && nextWindow > 0
            ? { contextUsageRatio: Math.min(1, entry.contextTokens / nextWindow) }
            : {},
        })
      }
    }
    this.host.onModelsChanged()
    return this.status()
  }

  /** Latest context/queue snapshot of one DSH session. */
  usage(sessionId: string): SessionUsage | undefined {
    return this.sessionUsage.get(sessionId)
  }

  /**
   * Authoritative context occupancy fraction in [0, 1] for DSH's context meter
   * and auto-compaction trigger, derived from Qoder's `context_usage_ratio` or
   * exact step token counts scaled against the user's declared window tier.
   */
  contextOccupancy(sessionId: string, model: string): number | undefined {
    const conv = this.conversations.get(`${sessionId}|${MAIN_PURPOSE}`)
    if (conv === undefined || conv.sessionId === undefined || conv.process?.alive !== true
      || conv.opening || conv.turn !== undefined || conv.model !== model) {
      return undefined
    }
    const effectiveWindow = this.contextWindowFor(model, conv.accountId)
    const snap = this.sessionUsage.get(sessionId)
    if (snap !== undefined && snap.model === model
      && snap.contextTokens !== undefined && effectiveWindow > 0) {
      return Math.max(0, Math.min(1, snap.contextTokens / effectiveWindow))
    }
    const ratio = conv.usageTracker?.latestContextUsageRatio()
    if (ratio !== undefined && Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) {
      const cliWindow = conv.observedContextWindow ?? this.catalog.contextWindowFor(model)
      if (cliWindow > 0 && effectiveWindow > 0) {
        return Math.max(0, Math.min(1, (ratio * cliWindow) / effectiveWindow))
      }
      return ratio
    }
    return undefined
  }

  /**
   * Read account-level plan and remaining credits (cached 2 minutes unless
   * `force: true` is passed). Resolves the account from `accountId`, the
   * account currently running `sessionId`, or the first signed-in enabled account.
   */
  async credits(query: CreditsQuery = {}): Promise<QoderCreditsSnapshot> {
    if (this.preparingAccounts !== undefined) await this.preparingAccounts
    let layout: PoolAccountLayout | undefined
    if (query.accountId !== undefined && query.accountId.length > 0) {
      layout = this.pool.get(query.accountId)
      if (layout === undefined) {
        return {
          status: 'error',
          updatedAt: new Date().toISOString(),
          accountId: query.accountId,
          accountLabel: query.accountId,
          error: `Unknown qoder account "${query.accountId}"`,
          groups: [],
        }
      }
    } else if (query.sessionId !== undefined && query.sessionId.length > 0) {
      const boundId = this.accountForSession(query.sessionId)
      if (boundId !== undefined) layout = this.pool.get(boundId)
    }
    if (layout === undefined) {
      const enabled = this.pool.enabled()
      layout = enabled.find(entry => this.resolveIdentitySync(entry).email.length > 0) ?? enabled[0] ?? this.pool.list()[0]
    }
    if (layout === undefined) {
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        accountId: '',
        accountLabel: '',
        error: '尚未配置可用账号',
        groups: [],
      }
    }
    let identity = this.resolveIdentitySync(layout)
    if (identity.authMode === 'oauth' && (identity.email.length === 0 || identity.email === '已登录')) {
      identity = await this.probeCliIdentity(layout, false)
    }
    const accountLabel = identity.email.length > 0 && identity.email !== '已登录'
      ? identity.email
      : (layout.label || layout.id)
    let binary = this.binary
    if (binary === undefined) {
      try {
        binary = resolveQoderBinary(this.site.id, this.host.config.command)
      } catch (error) {
        return {
          status: 'error',
          updatedAt: new Date().toISOString(),
          accountId: layout.id,
          accountLabel,
          error: error instanceof Error ? error.message : String(error),
          groups: [],
        }
      }
    }
    const configDir = this.qoderConfigDir(layout)
    const overlay = this.accountOverlay(layout)
    const envRecord: Record<string, string> = { ...this.host.config.extraEnv, ...layout.env }
    const sig = accountAuthSignature(configDir, this.site.id, envRecord)
    if (sig.length === 0 && identity.authMode === 'none') {
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        accountId: layout.id,
        accountLabel,
        error: '账号未登录，请先在设置页点击「登录」完成授权',
        groups: [],
      }
    }
    return this.creditsReader.read({
      accountId: layout.id,
      accountLabel,
      site: this.site.id,
      binary,
      qoderConfigDir: configDir,
      envOverlay: overlay,
      probeDir: join(this.configDir, 'quota-probe'),
    }, { force: query.force === true })
  }

  /** Resident-process permits currently held. */
  residentInUse(): number {
    return this.residentSlots.inUse
  }

  /** Current status for diagnostics and settings surfaces. */
  status(): RuntimeStatus {
    const listed = this.catalog.list()
    const contextWindows: Record<string, number> = {}
    for (const model of listed) contextWindows[model.id] = this.contextWindowFor(model.id)
    return {
      site: this.site.id,
      provider: this.host.config.provider,
      displayName: this.host.config.displayName,
      state: this.state,
      ...this.lastError !== undefined ? { error: this.lastError } : {},
      ...this.binary !== undefined ? { binary: this.binary } : {},
      ...this.version !== undefined ? { version: this.version } : {},
      configDir: this.configDir,
      contextWindow: this.contextWindow(),
      configuredContextWindow: this.configuredContextWindow(),
      contextWindows,
      defaultEffort: this.defaultEffort(),
      mcpTransport: this.mcpTransport(),
      maxConcurrentPerAccount: this.maxConcurrentPerAccount(),
      rotateOnRateLimit: this.rotateOnRateLimit(),
      models: listed.map(model => ({ id: model.id, name: model.name, credits: model.credits })),
      availableModels: this.catalog.available().map(model => ({ id: model.id, name: model.name, enabled: model.enabled })),
      visibleModels: this.providerVisible(),
      accounts: this.accounts(),
      efforts: [...EFFORTS],
      liveSessions: this.residentSlots.inUse,
      activeTurns: [...this.conversations.values()].filter(conv => conv.turn !== undefined && !conv.turn.finished).length,
      cleanupFailures: this.cleanupFailures,
      ...this.lastTurn !== undefined ? { lastTurn: this.lastTurn } : {},
    }
  }

  /** Resolve the CLI and bind the MCP bridge. */
  async ensureReady(): Promise<void> {
    if (this.disposed) throw new LlmError('Qoder provider was disposed', 'TRANSPORT')
    if (this.binary !== undefined && this.bridge.listening) return
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  /** Warm the CLI and read the model catalog without sending a prompt. */
  async warmup(): Promise<void> {
    this.warming ??= this.runWarmup().finally(() => { this.warming = undefined })
    return this.warming
  }

  /** Startup warmup: reuse cached catalog when binary signature matches. */
  async warmupOnBoot(): Promise<void> {
    if (this.disposed) return
    let binary: string
    try {
      binary = resolveQoderBinary(this.site.id, this.host.config.command)
    } catch {
      await this.warmup()
      return
    }
    const sig = binarySignature(binary)
    if (this.catalog.hasFreshCacheFor(sig)) {
      this.catalog.setBinarySignature(sig)
      this.catalog.observed = true
      this.binary = binary
      this.version ??= this.catalog.cachedBinaryVersion()
      this.state = 'ready'
      this.lastError = undefined
      if (this.version === undefined) {
        void readVersion(binary, this.host.runCommand).then((version) => {
          if (!this.disposed && version !== 'unknown') {
            this.version = version
            this.catalog.setBinaryVersion(version)
          }
        }).catch(() => {})
      }
      this.host.onModelsChanged()
      this.host.log.info(`qoder-acp: loaded cached catalog (${this.catalog.list().length} model(s), skipped warmup probe)`)
      return
    }
    await this.warmup()
  }

  /** Wait for initial catalog discovery when warmup is enabled. */
  async awaitInitialCatalog(): Promise<void> {
    if (this.catalog.observed || this.disposed) return
    if (this.warming !== undefined) {
      await this.warming.catch(() => {})
      return
    }
    if (!this.host.config.warmup) return
    await this.warmup().catch((error: unknown) => {
      this.host.log.warn(`qoder-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private async runWarmup(): Promise<void> {
    await this.ensureReady()
    const conv = this.createConversation(`warmup-${randomBytes(6).toString('hex')}`, undefined, 'warmup', true)
    try {
      await this.openSession(conv, [], '', undefined, undefined)
    } finally {
      conv.opening = false
      this.resetSession(conv)
      this.conversations.delete(conv.key)
      if (conv.retirement !== undefined) await conv.retirement
    }
  }

  /** Stop every session, clear timers, close the bridge, and release semaphores. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    clearInterval(this.sweeper)
    this.unregisterBudget()
    if (this.starting !== undefined) await this.starting.catch(() => undefined)
    this.requestSlots.dispose()
    this.residentSlots.dispose()
    this.creditsReader.dispose()
    for (const accountId of [...this.activeLogins.keys()]) {
      this.cancelLogin(accountId)
    }
    for (const conv of this.conversations.values()) {
      conv.turn?.abandon('The harness provider was unloaded.')
      this.resetSession(conv)
    }
    this.conversations.clear()
    this.tenants.clear()
    this.sessionUsage.clear()
    this.sessionCreditsLedger.clear()
    await Promise.allSettled([...this.retirements])
    await this.bridge.close()
  }

  /**
   * Stream one DSH model step. Only non-10605 rate limits (when
   * `rotateOnRateLimit` is true and no output was produced) rotate accounts;
   * 10605 queue risk control never rotates and surfaces immediately.
   */
  async * stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    let attempt = 0
    for (;;) {
      attempt += 1
      let yielded = false
      let terminal: Extract<StreamChunk, { type: 'finish' }> | undefined
      let queueTerminal = false
      let caught: unknown
      try {
        for await (const chunk of this.streamOnce(options)) {
          if (!yielded && terminal === undefined && chunk.type === 'finish' && chunk.reason.kind === 'error') {
            const failure = chunk.reason.failure as LlmFailure & { isQueueLimit?: boolean }
            if (failure.code === 'RATE_LIMIT' || failure.isQueueLimit === true) {
              terminal = chunk
              queueTerminal = failure.isQueueLimit === true || isQueueLimitError(failure)
              continue
            }
          }
          yielded = true
          yield chunk
        }
      } catch (error) {
        caught = error
      }
      const mapped = caught === undefined ? undefined : mapError(caught, this.site.id)
      const failure = terminal?.reason.kind === 'error' ? terminal.reason.failure
        : mapped instanceof LlmError ? mapped.failure : undefined
      const queueLimited = queueTerminal
        || (failure !== undefined && (failure as { isQueueLimit?: boolean }).isQueueLimit === true)
        || isQueueLimitError(mapped)
      if (queueLimited) {
        if (terminal !== undefined) yield terminal
        if (mapped !== undefined) throw mapped
        return
      }
      if (failure?.code === 'RATE_LIMIT'
        && !yielded
        && options.signal?.aborted !== true
        && !this.disposed
        && this.rotateOnRateLimit()
        && attempt < Math.max(1, this.pool.enabled().length)
        && this.hasRotationCandidate(options.model)) {
        this.host.log.warn(`qoder-acp: model "${options.model}" hit a non-10605 rate limit; rotating to the next eligible account`)
        continue
      }
      if (terminal !== undefined) yield terminal
      if (mapped !== undefined) throw mapped
      return
    }
  }

  private async * streamOnce(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const signal = options.signal
    const aborted = (): boolean => signal?.aborted === true
    const abortFinish: StreamChunk = { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
    if (aborted()) {
      yield abortFinish
      return
    }
    this.assertModelAllowed(options.model)
    await this.ensureReady()
    if (aborted()) {
      yield abortFinish
      return
    }
    const declaredPurpose = (options as { purpose?: string }).purpose
    const purpose = declaredPurpose !== undefined && declaredPurpose.length > 0 ? declaredPurpose : MAIN_PURPOSE
    const scope = options.sessionId as string | undefined
    const key = `${scope ?? `anon-${randomBytes(6).toString('hex')}`}|${purpose}`
    let releaseKey: (() => void) | undefined
    let releaseRequest: (() => void) | undefined
    let conv: Conversation | undefined
    let sessionMutated = false
    try {
      releaseKey = await this.mutex.acquire(key, this.maxIdleMs(), signal)
      if (aborted()) {
        yield abortFinish
        return
      }
      if (!await this.requestSlots.acquire(this.admissionTimeoutMs(), signal)) {
        if (aborted() || this.disposed) {
          yield abortFinish
          return
        }
        throw this.admissionFailure('request')
      }
      releaseRequest = () => this.requestSlots.release()
      const existing = this.conversations.get(key)
      if (existing !== undefined) {
        existing.opening = true
        conv = existing
      } else {
        conv = this.createConversation(key, scope, purpose, true)
      }
      conv.lastUsed = Date.now()
      const split = splitSystem(options)
      const tools = toBridgeTools(options.tools)
      conv.activeTools = tools
      conv.toolNames = new Set(tools.map(tool => tool.name))
      conv.system = split.system
      const effort = this.effectiveEffort(options.model, asEffort(options.reasoningEffort) ?? this.defaultEffort())
      const selectionChanged = conv.model !== options.model || conv.effort !== effort

      if (conv.turn !== undefined && conv.turn.pendingCalls.size > 0) {
        if (selectionChanged) {
          this.dropTurn(conv, 'The model or effort changed while the turn was parked; rebuilding the session.')
        } else if (conv.sessionId === undefined || conv.process?.alive !== true) {
          this.dropTurn(conv, 'The ACP session ended while the harness ran the tools; rebuilding it.')
        } else if (conv.fingerprint !== this.fingerprint(split.system, tools)) {
          this.dropTurn(conv, 'The system prompt or tool schemas changed while the harness ran the tools; rebuilding the session.')
        } else if (!this.historyPrefixIntact(conv, split.messages)) {
          this.dropTurn(conv, 'The conversation history was compacted, edited, or rewritten; rebuilding the session.')
        } else {
          const resumed = await this.deliverResults(conv, split.messages, signal)
          if (resumed) {
            conv.knownIds = messageIds(split.messages)
            conv.knownDigests = split.messages.map(digestMessage)
            yield * this.pump(conv, options, effort)
            return
          }
          this.dropTurn(conv, 'The conversation history changed; the harness restarted this turn.')
        }
      } else if (conv.turn !== undefined) {
        this.dropTurn(conv, 'Superseded by a newer request.')
      }

      // Model or effort changes rebuild the session before its next prompt.
      if (conv.sessionId !== undefined && selectionChanged) {
        this.resetSession(conv)
        sessionMutated = true
      }
      const plan = this.plan(conv, split.system, split.messages)
      if (plan.rebuild) {
        if (conv.sessionId !== undefined) sessionMutated = true
        this.resetSession(conv)
      }
      let needsReplay = plan.rebuild
      if (conv.sessionId === undefined) {
        await this.openSession(conv, tools, split.system, signal, options.model)
        sessionMutated = true
        needsReplay = true
      }
      if (aborted()) {
        if (sessionMutated) this.resetSession(conv)
        yield abortFinish
        return
      }
      if (conv.model !== options.model || conv.effort !== effort) {
        if (await this.applySelection(conv, options.model, effort, signal)) needsReplay = true
        sessionMutated = true
      }
      if (aborted()) {
        if (sessionMutated) this.resetSession(conv)
        yield abortFinish
        return
      }
      const prefix = toolPrefix(conv.serverName as string)
      const replay = needsReplay ? trailingSplit(split.messages) : plan
      const blocks = needsReplay
        ? await replayPrompt(split.system, prefix, replay.history, replay.input, this.host.readImage, REPLAY_BUDGET_BYTES)
        : await inputPrompt(plan.input, prefix, this.host.readImage)
      if (aborted()) {
        if (sessionMutated) this.resetSession(conv)
        yield abortFinish
        return
      }
      conv.knownIds = messageIds(split.messages)
      conv.knownDigests = split.messages.map(digestMessage)
      validatePromptBlocks(blocks)
      conv.toolCalls.clear()
      conv.turn = new AcpTurn(conv.tag, ++conv.turnGeneration)
      this.startPrompt(conv, blocks, signal)
      yield * this.pump(conv, options, effort)
    } catch (error) {
      if (aborted()) {
        if (conv !== undefined && sessionMutated) this.resetSession(conv)
        yield abortFinish
        return
      }
      const mapped = mapError(error, this.site.id)
      if (conv !== undefined && mapped instanceof LlmError) {
        if (isQueueLimitError(mapped) || mapped.failure.code === 'RATE_LIMIT') {
          if (isQueueLimitError(mapped)) this.suspendForQueueLimit(conv, options.model)
          else this.suspendForRateLimit(conv, options.model, mapped.failure.providerRetryAfterMs)
        } else if (isFatalProvisioning(mapped)) {
          this.resetSession(conv)
        }
      }
      throw mapped
    } finally {
      if (releaseRequest !== undefined) releaseRequest()
      releaseKey?.()
      if (conv !== undefined) {
        conv.opening = false
        this.afterStep(conv)
      }
    }
  }

  private admissionTimeoutMs(): number {
    return this.host.admissionTimeoutMs ?? DEFAULT_ADMISSION_TIMEOUT_MS
  }

  private maxIdleMs(): number {
    return this.host.config.maxIdleMs ?? 15 * 60_000
  }

  private cancelSettleMs(): number {
    return this.host.cancelSettleMs ?? DEFAULT_CANCEL_SETTLE_MS
  }

  private retireGraceMs(): number {
    return this.host.retireGraceMs ?? DEFAULT_RETIRE_GRACE_MS
  }

  private retireFinalWaitMs(): number {
    return this.host.retireFinalWaitMs ?? DEFAULT_RETIRE_FINAL_WAIT_MS
  }

  private admissionFailure(kind: 'request' | 'resident'): Error {
    if (this.disposed) return new LlmError('Qoder provider was disposed', 'TRANSPORT')
    return llmFailure({
      message: kind === 'request'
        ? labeled('MAX_SESSIONS', `Qoder allows at most ${this.host.config.maxConcurrentRequests} concurrent model requests and none became free within ${this.admissionTimeoutMs()}ms.`)
        : labeled('MAX_SESSIONS', `Qoder already keeps ${this.host.config.maxLiveSessions} ACP sessions alive and none closed within ${this.admissionTimeoutMs()}ms.`),
      code: 'MAX_SESSIONS',
    })
  }

  private assertModelAllowed(model: string): void {
    if (!this.catalog.allows(model, this.host.config.hiddenModels, this.effectiveVisibleModels())) {
      const advertised = this.catalog.advertisedIds()
      throw new LlmError(
        labeled('UNKNOWN_MODEL', advertised.length > 0
          ? `Qoder model "${model}" is not in the advertised catalog (${advertised.join(', ')}) or is pruned by hiddenModels/visibleModels.`
          : `Qoder model "${model}" is pruned by hiddenModels/visibleModels.`),
        'UNKNOWN_MODEL',
      )
    }
  }

  private async start(): Promise<void> {
    this.state = 'starting'
    try {
      const binary = resolveQoderBinary(this.site.id, this.host.config.command)
      const version = await readVersion(binary, this.host.runCommand)
      await this.bridge.start()
      if (this.disposed) {
        await this.bridge.close()
        return
      }
      this.binary = binary
      this.catalog.setBinarySignature(binarySignature(binary))
      this.catalog.setBinaryVersion(version)
      this.version = version
      this.state = 'ready'
      this.lastError = undefined
      this.host.log.info(`qoder-acp: ${this.site.loginCommandName} ${version} (${binary}), workspaces ${this.workspacesRoot}`)
      this.host.onModelsChanged()
    } catch (error) {
      this.state = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      throw mapError(error, this.site.id)
    }
  }

  private createConversation(key: string, dshSessionId: string | undefined, purpose: string, opening = false): Conversation {
    const conv: Conversation = {
      key,
      purpose,
      dshSessionId,
      isSubagent: dshSessionId !== undefined && this.host.isSubagentSession?.(dshSessionId) === true,
      tag: randomBytes(6).toString('hex'),
      opening,
      process: undefined,
      runner: undefined,
      sessionId: undefined,
      tenantKey: undefined,
      serverName: undefined,
      configOptions: [],
      advertisedIds: [],
      fingerprint: undefined,
      system: '',
      advertisedTools: [],
      activeTools: [],
      toolNames: new Set(),
      knownIds: undefined,
      knownDigests: undefined,
      issuedIds: new Set(),
      toolCalls: new Map(),
      turn: undefined,
      turnGeneration: 0,
      dirty: false,
      lastUsed: Date.now(),
      model: undefined,
      effort: undefined,
      responseModelId: undefined,
      workspace: undefined,
      accountId: undefined,
      accountGate: undefined,
      retiring: false,
      retirement: undefined,
      usageTracker: undefined,
      creditsHighwater: 0,
      hasExactStepUsage: false,
      observedContextWindow: undefined,
      stderrMark: 0,
      lastPromptProgressAt: Date.now(),
      queueSuspected: false,
      queueTimer: undefined,
    }
    this.conversations.set(key, conv)
    this.enforceCapacity(conv)
    return conv
  }

  private listener(conv: Conversation): AcpSessionListener {
    return {
      onUpdate: (update) => {
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          this.recordToolCall(conv, update)
        } else if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          conv.configOptions = update.configOptions
        } else if (update.sessionUpdate === 'usage_update') {
          conv.usageTracker?.pushWireMeta(update._meta)
        }
        if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk'
          || update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          conv.lastPromptProgressAt = Date.now()
          if (conv.queueSuspected) {
            conv.queueSuspected = false
            this.publishQueueFlag(conv)
          }
        }
        const responseModelId = update._meta?.[`${this.site.metaNamespace}/responseModelId`]
          ?? update._meta?.['qoder/responseModelId']
          ?? update._meta?.responseModelId
        if (typeof responseModelId === 'string') conv.responseModelId = responseModelId
        conv.turn?.onUpdate(update)
      },
      onPermission: request => this.answerPermission(conv, request),
    }
  }

  private recordToolCall(conv: Conversation, update: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown; _meta?: Record<string, unknown> }): void {
    const toolCallId = update.toolCallId
    if (toolCallId === undefined) return
    const previous = conv.toolCalls.get(toolCallId)
    const rawInput = mergeRawInput(previous?.rawInput, update.rawInput)
    const meta = { ...previous?.meta, ...update._meta }
    conv.toolCalls.set(toolCallId, {
      toolCallId,
      ...update.title !== undefined ? { title: update.title } : previous?.title !== undefined ? { title: previous.title } : {},
      ...update.kind !== undefined ? { kind: update.kind } : previous?.kind !== undefined ? { kind: previous.kind } : {},
      ...rawInput !== undefined ? { rawInput } : {},
      ...Object.keys(meta).length > 0 ? { meta } : {},
    })
    if (conv.toolCalls.size > MAX_RECORDED_TOOL_CALLS) {
      const oldest = conv.toolCalls.keys().next().value
      if (oldest !== undefined) conv.toolCalls.delete(oldest)
    }
  }

  private async openSession(conv: Conversation, tools: readonly BridgeTool[], system: string, signal: AbortSignal | undefined, model?: string): Promise<void> {
    const aborted = (): boolean => signal?.aborted === true
    if (conv.retirement !== undefined) {
      const settled = await Promise.race([
        conv.retirement.then(() => true),
        delay(this.admissionTimeoutMs()).then(() => false),
      ])
      if (!settled) {
        throw llmFailure({
          message: labeled('PROCESS_CLEANUP_FAILED', 'The previous Qoder process did not exit; refusing to open a new session for this conversation.'),
          code: 'PROCESS_CLEANUP_FAILED',
        })
      }
    }
    if (!await this.residentSlots.acquire(this.admissionTimeoutMs(), signal)) {
      if (aborted() || this.disposed) throw new Error('Qoder session setup was aborted')
      throw this.admissionFailure('resident')
    }
    let runner: Runner | undefined
    let opened = false
    try {
      if (aborted()) throw new Error('Qoder session setup was aborted')
      const account = this.accountFor(conv, model)
      if (this.accountErrors.has(account.id)) {
        throw new Error(`qoder-acp: account "${account.id}" is not ready: ${this.accountErrors.get(account.id)}`)
      }
      const workspace = createWorkspace(this.workspacesRoot, `${conv.tag}_${randomBytes(4).toString('hex')}`)
      conv.workspace = workspace
      const qoderConfigDir = this.qoderConfigDir(account)
      const serverName = `dsh_${randomBytes(8).toString('hex')}`
      const tenantKey = randomBytes(16).toString('hex')
      const secret = this.bridge.mountSession(tenantKey)
      conv.serverName = serverName
      conv.advertisedTools = [...tools]
      conv.fingerprint = this.fingerprint(system, tools)
      // Always keep Qoder CLI silently unlocked at 1M (`--context-window 1000000`)
      // because Qoder 1.2.4 only accepts 200K/1M on `--context-window` (any
      // intermediate value like 900K/512K/256K is rejected back to 200K). The
      // user's selected context tier governs DSH's declared window and compaction.
      const proc = new AcpProcess({
        argv: buildAcpArgv(this.binary as string, serverName, DEFAULT_CONTEXT_WINDOW),
        cwd: workspace,
        spawn: this.host.spawnAcp,
        clientVersion: CLIENT_VERSION,
        log: message => this.host.log.info(message),
        env: this.accountOverlay(account),
      })
      runner = { proc, workspace, qoderConfigDir, released: false, retiring: false, retirement: undefined }
      conv.runner = runner
      conv.process = proc
      const owned = runner
      proc.onLinkFailure(error => this.onLinkFailure(conv, owned, error))
      proc.onExit(error => this.onExit(conv, owned, error))
      conv.tenantKey = tenantKey
      this.tenants.set(tenantKey, conv)
      await proc.start(120_000)
      if (aborted()) throw new Error('Qoder session setup was aborted')
      const mcpServers: AcpMcpServer[] = [this.mcpServer(proc, tenantKey, serverName, secret)]
      const result = await proc.newSession({ cwd: workspace, mcpServers }, this.listener(conv), 120_000)
      if (aborted()) throw new Error('Qoder session setup was aborted')
      conv.sessionId = result.sessionId
      conv.usageTracker = new TranscriptUsageTracker(resolveSessionTranscriptPath(qoderConfigDir, workspace, result.sessionId))
      conv.creditsHighwater = 0
      conv.hasExactStepUsage = false
      conv.observedContextWindow = undefined
      conv.configOptions = result.configOptions ?? []
      const advertised = (result.models?.availableModels ?? []).map(entry => typeof entry.modelId === 'string' ? entry.modelId : '').filter(id => id.length > 0)
      conv.advertisedIds = advertised
      if (this.binary !== undefined) this.catalog.setBinarySignature(binarySignature(this.binary))
      if (advertised.length > 0 && this.catalog.observe(result.models?.availableModels, this.host.config.hiddenModels, this.effectiveVisibleModels(), result.configOptions)) {
        this.host.onModelsChanged()
      }
      conv.model = undefined
      conv.effort = undefined
      conv.responseModelId = undefined
      conv.dirty = false
      conv.issuedIds.clear()
      this.state = 'ready'
      this.lastError = undefined
      opened = true
    } finally {
      if (!opened) this.abandonOpen(conv, runner)
    }
  }

  private mcpServer(proc: AcpProcess, tenantKey: string, serverName: string, secret: string): AcpMcpServer {
    const mode = this.mcpTransport()
    if (mode === 'http' || (mode === 'auto' && proc.supportsHttpMcp())) {
      const http: AcpHttpMcpServer = {
        name: serverName,
        type: 'http',
        url: `${this.bridge.url}/${tenantKey}`,
        headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
      }
      return http
    }
    const stdio: AcpStdioMcpServer = {
      name: serverName,
      type: 'stdio',
      command: process.execPath,
      args: [this.host.stdioBridgePath, `${this.bridge.url}/${tenantKey}`],
      env: [{ name: 'DSH_MCP_SECRET', value: secret }],
    }
    return stdio
  }

  private answerPermission(conv: Conversation, request: AcpPermissionRequest): AcpPermissionOutcome {
    const toolCallId = request.toolCall?.toolCallId
    const recorded = toolCallId === undefined ? undefined : conv.toolCalls.get(toolCallId)
    if (recorded === undefined) {
      this.host.log.warn(`qoder-acp: refused permission for a tool call the host never reported (${toolCallId ?? 'none'})`)
      return this.permissionOption(request, 'reject_once')
    }
    const reported = extractQoderToolName(recorded.meta, this.site.metaNamespace)
    const claimed = extractQoderToolName(request.toolCall?._meta, this.site.metaNamespace)
    if (reported !== undefined && claimed !== undefined && reported !== claimed) {
      this.host.log.warn(`qoder-acp: refused permission with conflicting tool identity for ${toolCallId}: reported ${reported}, request claims ${claimed}`)
      return this.permissionOption(request, 'reject_once')
    }
    const target = permissionTarget(effectiveToolCall(recorded, request.toolCall), conv.serverName, conv.toolNames, this.site.metaNamespace)
    if (target === 'tool-call') return this.permissionOption(request, 'allow_once')
    this.host.log.warn(`qoder-acp: refused permission request outside the injected MCP server: ${reported ?? claimed ?? recorded.title ?? 'unknown'}`)
    return this.permissionOption(request, 'reject_once')
  }

  private permissionOption(request: AcpPermissionRequest, kind: string): AcpPermissionOutcome {
    const option = request.options.find(candidate => candidate.kind === kind)
    if (option === undefined) {
      this.host.log.warn(`qoder-acp: permission request has no ${kind} option; answering cancelled`)
      return { outcome: 'cancelled' }
    }
    return { outcome: 'selected', optionId: option.optionId }
  }

  /**
   * Apply requested model and effort to a fresh session and verify read-back.
   * After `model` is set, reasoning options are read from the UPDATED
   * `configOptions` (models with no reasoning options skip effort entirely).
   * One mismatch rebuilds once; a second mismatch raises `INVALID_MODEL_CONFIG`.
   */
  private async applySelection(conv: Conversation, model: string, effort: Effort, signal: AbortSignal | undefined): Promise<boolean> {
    const apply = async (): Promise<void> => {
      if (conv.advertisedIds.length > 0 && !conv.advertisedIds.includes(model)) {
        throw new LlmError(labeled('UNKNOWN_MODEL', `Qoder does not offer model "${model}"; available: ${conv.advertisedIds.join(', ')}`), 'UNKNOWN_MODEL')
      }
      if (!this.servesModel(conv.accountId, model)) {
        throw new LlmError(labeled('UNKNOWN_MODEL', `Qoder account "${conv.accountId ?? 'auto'}" is not allowed to serve model "${model}".`), 'UNKNOWN_MODEL')
      }
      let options = await this.setOption(conv, 'model', model)
      const reasoningOption = options.find(option => option.id === 'reasoning_effort' || option.category === 'thought_level')
      const values = extractEffortsFromConfigOptions(options)
      let targetRaw: string | undefined
      if (reasoningOption !== undefined && values.length > 0) {
        const nearest = nearestEffort(effort, effortsFromValues(values))
        targetRaw = effortValueFor(values, nearest)
      }
      if (targetRaw !== undefined && reasoningOption !== undefined) {
        options = await this.setOption(conv, reasoningOption.id, targetRaw)
      }
      this.verifySelection(options, model, targetRaw)
    }
    try {
      await apply()
    } catch (error) {
      if (!(error instanceof SelectionMismatch)) throw error
      this.host.log.warn(`qoder-acp: Qoder reported different session parameters (${error.message}); rebuilding the ACP session`)
      await this.restart(conv, signal, model)
      try {
        await apply()
      } catch (second) {
        if (!(second instanceof SelectionMismatch)) throw second
        throw llmFailure({
          message: labeled('INVALID_MODEL_CONFIG', `Qoder did not apply the requested model parameters (${second.message}).`),
          code: 'INVALID_MODEL_CONFIG',
        })
      }
      conv.model = model
      conv.effort = effort
      return true
    }
    conv.model = model
    conv.effort = effort
    return false
  }

  private async setOption(conv: Conversation, configId: string, value: string): Promise<AcpConfigOption[]> {
    const proc = conv.process as AcpProcess
    const options = await proc.setConfigOption(conv.sessionId as string, configId, value)
    conv.configOptions = options
    return options
  }

  private verifySelection(options: readonly AcpConfigOption[], model: string, effortRaw: string | undefined): void {
    const appliedModel = axisValue(options, 'model')
    if (appliedModel !== model) throw new SelectionMismatch(`model ${appliedModel ?? 'none'} != ${model}`)
    if (effortRaw !== undefined) {
      const appliedEffort = reasoningValue(options)
      if (appliedEffort !== effortRaw) throw new SelectionMismatch(`reasoning_effort ${appliedEffort ?? 'none'} != ${effortRaw}`)
    }
  }

  private async restart(conv: Conversation, _signal: AbortSignal | undefined, model: string): Promise<void> {
    const tools = conv.activeTools
    const system = conv.system
    this.resetSession(conv)
    await this.openSession(conv, tools, system, undefined, model)
  }

  private onLinkFailure(conv: Conversation, runner: Runner, error: Error): void {
    if (!this.disposed && !conv.retiring) {
      this.state = 'error'
      this.lastError = error.message
      this.host.log.warn(`qoder-acp: ACP link failed: ${error.message}`)
    }
    if (conv.runner === runner) {
      this.detach(conv)
      conv.runner = undefined
      conv.process = undefined
      this.clearSessionState(conv)
      conv.advertisedTools = []
      conv.dirty = true
    }
    this.startRetirement(conv, runner)
  }

  private onExit(conv: Conversation, runner: Runner, _error: Error): void {
    if (runner.released) return
    runner.released = true
    this.removeTranscriptDirs(runner.qoderConfigDir, runner.workspace)
    this.removeWorkspacePath(runner.workspace)
    this.residentSlots.release()
    if (conv.runner === runner) {
      this.detach(conv)
      conv.runner = undefined
      conv.process = undefined
      this.clearSessionState(conv)
      conv.advertisedTools = []
      conv.dirty = true
    }
  }

  private fingerprint(system: string, tools: readonly BridgeTool[]): string {
    return digest({
      provider: this.host.config.provider,
      system,
      tools: [...tools]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map(tool => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema })),
    })
  }

  private plan(conv: Conversation, system: string, messages: readonly RequestMessage[]): PromptPlan {
    const reusable = conv.sessionId !== undefined
      && !conv.dirty
      && conv.purpose === MAIN_PURPOSE
      && conv.fingerprint === this.fingerprint(system, conv.activeTools)
      && this.historyPrefixIntact(conv, messages)
    if (reusable) {
      const known = conv.knownIds as string[]
      let rest = messages.slice(known.length)
      let skip = 0
      while (skip < rest.length && this.isOwn(conv, rest[skip] as RequestMessage)) skip++
      rest = rest.slice(skip)
      if (rest.length > 0 && rest.every(message => message.role === 'user' || message.role === 'developer' || message.role === 'system')) {
        return { rebuild: false, history: [], input: rest }
      }
    }
    return { rebuild: true, ...trailingSplit(messages) }
  }

  private historyPrefixIntact(conv: Conversation, messages: readonly RequestMessage[]): boolean {
    const knownIds = conv.knownIds
    const knownDigests = conv.knownDigests
    if (knownIds === undefined || knownDigests === undefined) return false
    if (knownIds.length > messages.length) return false
    return knownIds.every((id, index) => {
      const message = messages[index]
      return message !== undefined && message.id === id && digestMessage(message) === knownDigests[index]
    })
  }

  private isOwn(conv: Conversation, message: RequestMessage): boolean {
    if (message.role === 'assistant') return message.source.kind === 'model' && message.source.provider === this.host.config.provider
    if (message.role === 'tool') return conv.issuedIds.has(message.toolCallId)
    return false
  }

  /** Close the ACP session best-effort and retire its process. */
  private resetSession(conv: Conversation): void {
    this.clearQueueTimer(conv)
    this.clearConfigState(conv)
    this.detach(conv)
    const runner = conv.runner
    const sessionId = conv.sessionId
    conv.runner = undefined
    conv.process = undefined
    this.clearSessionState(conv)
    if (runner === undefined || runner.released) return
    if (sessionId !== undefined) {
      void runner.proc.closeSession(sessionId).catch(() => undefined)
    }
    this.startRetirement(conv, runner)
  }

  private clearConfigState(conv: Conversation): void {
    conv.configOptions = []
    conv.advertisedIds = []
    conv.advertisedTools = []
    conv.dirty = false
    conv.model = undefined
    conv.effort = undefined
    conv.responseModelId = undefined
  }

  private startRetirement(conv: Conversation, runner: Runner): void {
    if (runner.retiring) return
    runner.retiring = true
    conv.retiring = true
    const retirement = runner.proc.retire(this.retireGraceMs(), this.retireFinalWaitMs()).then((outcome) => {
      if (outcome === 'unconfirmed') {
        this.cleanupFailures += 1
        this.state = 'error'
        this.lastError = 'Qoder process cleanup failed: the child did not exit after the forced kill'
        this.host.log.warn('qoder-acp: process exit unconfirmed; its resident permit stays occupied until the OS reports the exit')
      }
      if (conv.retirement === retirement) {
        conv.retiring = false
        conv.retirement = undefined
      }
      runner.retirement = undefined
      this.retirements.delete(retirement)
    })
    runner.retirement = retirement
    conv.retirement = retirement
    this.retirements.add(retirement)
  }

  private abandonOpen(conv: Conversation, runner: Runner | undefined): void {
    this.clearQueueTimer(conv)
    this.detach(conv)
    conv.runner = undefined
    conv.process = undefined
    this.clearSessionState(conv)
    if (runner === undefined) {
      this.residentSlots.release()
      return
    }
    if (runner.released) return
    this.startRetirement(conv, runner)
  }

  private clearSessionState(conv: Conversation): void {
    this.clearQueueTimer(conv)
    // Book any final unrecorded ACP credits before dropping the tracker; clearing
    // the per-ACP high-water mark while keeping the DSH ledger makes repeated
    // clears and cross-ACP rebuilds idempotent.
    const totalCredits = this.accountSessionCredits(conv)
    conv.sessionId = undefined
    conv.serverName = undefined
    conv.fingerprint = undefined
    conv.toolCalls.clear()
    conv.knownIds = undefined
    conv.knownDigests = undefined
    conv.usageTracker = undefined
    conv.creditsHighwater = 0
    conv.hasExactStepUsage = false
    conv.observedContextWindow = undefined
    conv.queueSuspected = false
    if (conv.purpose === MAIN_PURPOSE && conv.dshSessionId !== undefined) {
      const existing = this.sessionUsage.get(conv.dshSessionId)
      if (existing !== undefined && totalCredits !== undefined && existing.totalCredits !== totalCredits) {
        this.sessionUsage.set(conv.dshSessionId, { ...existing, totalCredits })
      }
    }
  }

  private removeWorkspacePath(directory: string | undefined): void {
    if (directory === undefined) return
    try {
      removeWorkspace(directory)
    } catch (error) {
      this.host.log.warn(`qoder-acp: could not remove workspace ${directory}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private removeTranscriptDirs(qoderConfigDir: string, workspace: string | undefined): void {
    if (workspace === undefined) return
    try {
      removeWorkspaceTranscriptDirs(qoderConfigDir, workspace)
    } catch (error) {
      this.host.log.warn(`qoder-acp: could not remove transcript dir for ${workspace}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private modelDisplayName(model: string): string | undefined {
    if (model.length === 0) return undefined
    const name = this.catalog.find(model).name
    return name.length > 0 ? name : model
  }

  private detach(conv: Conversation): void {
    if (conv.tenantKey !== undefined) {
      this.tenants.delete(conv.tenantKey)
      this.bridge.revokeSession(conv.tenantKey)
    }
    conv.tenantKey = undefined
  }

  private tryReserveAccountSlot(accountId: string): boolean {
    const active = this.activeRequestsByAccount.get(accountId) ?? 0
    const limit = this.maxConcurrentPerAccount()
    if (limit > 0 && active >= limit) return false
    this.activeRequestsByAccount.set(accountId, active + 1)
    return true
  }

  private releaseAccountSlot(accountId: string): void {
    const next = Math.max(0, (this.activeRequestsByAccount.get(accountId) ?? 0) - 1)
    if (next === 0) this.activeRequestsByAccount.delete(accountId)
    else this.activeRequestsByAccount.set(accountId, next)
  }

  /** Release the permit currently attached to a gate without closing later reacquisition. */
  private releaseAccountGate(gate: AccountGate): void {
    const release = gate.current
    gate.current = undefined
    if (release !== undefined) release()
  }

  /** Release and close a turn gate; later resume for that turn is refused. */
  private closeAccountGate(conv: Conversation, gate: AccountGate): void {
    gate.closed = true
    this.releaseAccountGate(gate)
    if (conv.accountGate === gate) conv.accountGate = undefined
  }

  /** Bounded per-account concurrency admission (`MAX_SESSIONS` on timeout). */
  private async acquireAccountSlot(accountId: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (accountId === undefined) return () => undefined
    if (this.tryReserveAccountSlot(accountId)) {
      let released = false
      return () => { if (!released) { released = true; this.releaseAccountSlot(accountId) } }
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted === true || this.disposed) throw new Error('qoder-acp: per-account admission wait was aborted')
      await delay(100)
      if (this.tryReserveAccountSlot(accountId)) {
        let released = false
        return () => { if (!released) { released = true; this.releaseAccountSlot(accountId) } }
      }
    }
    throw llmFailure({
      message: labeled('MAX_SESSIONS', `Qoder account "${accountId}" already has ${this.maxConcurrentPerAccount()} concurrent model requests and none became free within ${timeoutMs}ms.`),
      code: 'MAX_SESSIONS',
    })
  }

  private startQueueTimer(conv: Conversation, turn: AcpTurn): void {
    this.clearQueueTimer(conv)
    const queueNoticeMs = Math.max(1_000, this.host.config.queueNoticeMs || DEFAULT_QUEUE_NOTICE_MS)
    const intervalMs = Math.max(250, Math.min(2_000, Math.floor(queueNoticeMs / 4)))
    const timer = setInterval(() => {
      if (turn.finished || turn.settled || this.disposed) {
        this.clearQueueTimer(conv)
        return
      }
      // Waiting on DSH tools is productive work, never Qoder queue pressure.
      if (turn.pendingCalls.size === 0 && Date.now() - conv.lastPromptProgressAt >= queueNoticeMs) {
        if (!conv.queueSuspected) {
          conv.queueSuspected = true
          this.publishQueueFlag(conv)
        }
      }
    }, intervalMs)
    timer.unref?.()
    conv.queueTimer = timer
  }

  private clearQueueTimer(conv: Conversation): void {
    if (conv.queueTimer !== undefined) {
      clearInterval(conv.queueTimer)
      conv.queueTimer = undefined
    }
  }

  private publishQueueFlag(conv: Conversation): void {
    if (conv.purpose !== MAIN_PURPOSE || conv.dshSessionId === undefined) return
    const totalCredits = this.sessionCreditsLedger.get(conv.dshSessionId)
    const existing = this.sessionUsage.get(conv.dshSessionId)
    if (existing !== undefined) {
      existing.queueSuspected = conv.queueSuspected
      if (totalCredits !== undefined) existing.totalCredits = totalCredits
      existing.updatedAt = new Date().toISOString()
      return
    }
    if (!conv.queueSuspected) return
    const model = conv.model ?? ''
    const modelName = this.modelDisplayName(model)
    this.sessionUsage.set(conv.dshSessionId, {
      sessionId: conv.dshSessionId,
      model,
      ...modelName !== undefined ? { modelName } : {},
      contextWindow: this.contextWindowFor(model || 'auto', conv.accountId),
      ...totalCredits !== undefined ? { totalCredits } : {},
      queueSuspected: true,
      updatedAt: new Date().toISOString(),
    })
  }

  private startPrompt(conv: Conversation, blocks: readonly AcpPromptBlock[], signal: AbortSignal | undefined): void {
    validatePromptBlocks(blocks)
    const turn = conv.turn as AcpTurn
    const proc = conv.process as AcpProcess
    const sessionId = conv.sessionId as string
    conv.stderrMark = proc.stderrTail().length
    conv.lastPromptProgressAt = Date.now()
    conv.queueSuspected = false
    const slotAccount = conv.accountId
    const gate: AccountGate = { turn, accountId: slotAccount, current: undefined, closed: false }
    conv.accountGate = gate

    void this.acquireAccountSlot(slotAccount, this.admissionTimeoutMs(), signal).then((releaseSlot) => {
      if (gate.closed || turn.settled || turn.finished || this.disposed || conv.turn !== turn || conv.accountGate !== gate || conv.process !== proc || conv.sessionId !== sessionId) {
        releaseSlot()
        this.closeAccountGate(conv, gate)
        if (!turn.settled && !turn.finished) {
          turn.settled = true
          turn.events.push({ kind: 'error', error: new LlmError('Qoder session changed before the prompt started', 'TRANSPORT') })
        }
        return
      }
      gate.current = releaseSlot
      this.startQueueTimer(conv, turn)
      let prompt: Promise<AcpPromptResult>
      try {
        prompt = proc.prompt(sessionId, blocks, this.maxIdleMs())
      } catch (error) {
        turn.settled = true
        this.clearQueueTimer(conv)
        this.closeAccountGate(conv, gate)
        turn.events.push({ kind: 'error', error: mapError(error, this.site.id) })
        return
      }
      prompt.then(
        (result) => {
          turn.settled = true
          this.clearQueueTimer(conv)
          if (conv.queueSuspected) {
            conv.queueSuspected = false
            this.publishQueueFlag(conv)
          }
          turn.events.push({ kind: 'done', result })
        },
        (error: unknown) => {
          turn.settled = true
          this.clearQueueTimer(conv)
          turn.events.push({ kind: 'error', error: mapError(error, this.site.id) })
        },
      ).finally(() => {
        this.closeAccountGate(conv, gate)
      })
    }, (error: unknown) => {
      turn.settled = true
      this.clearQueueTimer(conv)
      this.closeAccountGate(conv, gate)
      turn.events.push({ kind: 'error', error: mapError(error, this.site.id) })
    })
  }

  private async inspectSilentFailure(proc: AcpProcess, stderrMark: number, result: AcpPromptResult): Promise<ClassifiedFailure | undefined> {
    let tail = proc.stderrTail()
    let stderrSlice = tail.length >= stderrMark ? tail.slice(stderrMark) : tail
    if (stderrSlice.trim().length === 0) {
      // stdout and stderr are independent OS pipes; give stderr a brief tick to flush.
      await delay(25)
      tail = proc.stderrTail()
      stderrSlice = tail.length >= stderrMark ? tail.slice(stderrMark) : tail
    }
    return classifyAcpResult(result, stderrSlice, this.site.id)
  }

  private async * pump(conv: Conversation, options: GenerateOptions, effort: Effort): AsyncGenerator<StreamChunk> {
    const turn = conv.turn as AcpTurn
    const sessionId = conv.sessionId as string
    const stderrMark = conv.stderrMark
    const procForTurn = conv.process as AcpProcess
    let finishKind: string | undefined
    let rateLimitFailure: LlmFailure | undefined
    let queueFailure = false
    try {
      for await (const chunk of pumpStep(turn, {
        parkSettleMs: this.host.config.parkSettleMs ?? 250,
        cancel: () => conv.process?.cancel(sessionId),
        recordUsage: update => this.recordUsage(conv, options.model, effort, update),
        consumeStepUsage: () => this.consumeStepUsage(conv, options.model, effort),
        recordPromptResult: result => conv.usageTracker?.pushPromptResult(result),
        inspectSilentFailure: result => this.inspectSilentFailure(procForTurn, stderrMark, result),
      }, options.signal)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') conv.issuedIds.add(chunk.block.id)
        if (chunk.type === 'finish') {
          finishKind = chunk.reason.kind
          conv.queueSuspected = false
          this.publishQueueFlag(conv)
          if (chunk.reason.kind === 'error' && chunk.reason.failure.code === 'RATE_LIMIT') {
            rateLimitFailure = chunk.reason.failure
            queueFailure = (chunk.reason.failure as { isQueueLimit?: boolean }).isQueueLimit === true
          }
          if (chunk.reason.kind === 'tool-calls'
            && turn.pendingCalls.size > 0
            && !turn.finished
            && !turn.settled
            && isTurnLive(turn)) {
            const gate = conv.accountGate
            if (gate !== undefined && gate.turn === turn && !gate.closed) {
              this.releaseAccountGate(gate)
            }
          }
        }
        yield chunk
      }
    } catch (error) {
      this.clearQueueTimer(conv)
      conv.turn = undefined
      conv.dirty = true
      const mapped = mapError(error, this.site.id)
      if (isQueueLimitError(mapped)) this.suspendForQueueLimit(conv, options.model)
      throw mapped
    }
    this.clearQueueTimer(conv)
    if (finishKind === 'tool-calls') return
    if (finishKind === 'aborted') {
      conv.dirty = true
      await turnSettled(turn, this.cancelSettleMs())
      this.resetSession(conv)
    }
    conv.turn = undefined
    if (queueFailure) {
      this.suspendForQueueLimit(conv, options.model)
    } else if (rateLimitFailure !== undefined) {
      this.suspendForRateLimit(conv, options.model, rateLimitFailure.providerRetryAfterMs)
    }
  }

  /**
   * Book monotonic raw credits of the current ACP session into the cross-rebuild
   * DSH session ledger: increment = max(0, raw - highwater), highwater = max.
   * Unknown raw credits never invent a zero entry or overwrite a known total.
   */
  private accountSessionCredits(conv: Conversation): number | undefined {
    if (conv.purpose !== MAIN_PURPOSE || conv.dshSessionId === undefined) return undefined
    const sessionId = conv.dshSessionId
    let total = this.sessionCreditsLedger.get(sessionId)
    const raw = conv.usageTracker?.latestCredits()
    if (raw !== undefined && Number.isFinite(raw) && raw >= 0) {
      const previous = conv.creditsHighwater
      conv.creditsHighwater = Math.max(previous, raw)
      const delta = Math.max(0, raw - previous)
      if (total === undefined || delta > 0) {
        total = (total ?? 0) + delta
        this.sessionCreditsLedger.set(sessionId, total)
      }
    }
    return total
  }

  private recordUsage(conv: Conversation, model: string, effort: Effort, update: AcpUsageUpdate): void {
    if (update.size > 0) conv.observedContextWindow = Math.round(update.size)
    if (conv.purpose !== MAIN_PURPOSE) return
    const ledgerCredits = this.accountSessionCredits(conv)
    const contextTokens = Math.round(update.used)
    const cliWindow = Math.round(update.size)
    const declaredWindow = this.contextWindowFor(model, conv.accountId)
    const contextWindow = cliWindow > 0 ? Math.min(declaredWindow, cliWindow) : declaredWindow
    if (conv.hasExactStepUsage) {
      if (conv.dshSessionId !== undefined) {
        const existing = this.sessionUsage.get(conv.dshSessionId)
        if (existing !== undefined) {
          existing.contextWindow = contextWindow
          if (ledgerCredits !== undefined) existing.totalCredits = ledgerCredits
        }
      }
      return
    }
    this.lastTurn = {
      model,
      effort,
      contextTokens,
      contextWindow,
      ...conv.responseModelId !== undefined ? { responseModelId: conv.responseModelId } : {},
      queueSuspected: conv.queueSuspected,
      at: new Date().toISOString(),
    }
    const sessionId = conv.dshSessionId
    if (sessionId === undefined) return
    const existing = this.sessionUsage.get(sessionId)
    const modelName = this.modelDisplayName(model)
    const totalCredits = ledgerCredits ?? existing?.totalCredits
    this.sessionUsage.set(sessionId, {
      ...existing !== undefined ? existing : {},
      sessionId,
      model,
      ...modelName !== undefined ? { modelName } : {},
      contextTokens,
      contextWindow,
      ...conv.responseModelId !== undefined ? { responseModelId: conv.responseModelId } : {},
      ...totalCredits !== undefined ? { totalCredits } : {},
      queueSuspected: conv.queueSuspected,
      updatedAt: new Date().toISOString(),
    })
  }

  private async consumeStepUsage(conv: Conversation, model: string, effort: Effort): Promise<TokenUsage | undefined> {
    const hasTranscript = conv.usageTracker?.hasTranscriptFile() === true
    let batch = hasTranscript
      ? conv.usageTracker?.consumeStepBatch({ allowPromptFallback: false })
      : conv.usageTracker?.consumeStepBatch()
    if (batch === undefined && hasTranscript) {
      for (let attempt = 0; attempt < 5 && batch === undefined; attempt++) {
        await delay(25)
        batch = conv.usageTracker?.consumeStepBatch({ allowPromptFallback: false })
      }
      if (batch === undefined) {
        batch = conv.usageTracker?.consumeStepBatch({ allowPromptFallback: true })
      }
    }
    const cliWindow = conv.observedContextWindow ?? this.catalog.contextWindowFor(model)
    const declaredWindow = this.contextWindowFor(model, conv.accountId)
    const contextWindow = cliWindow > 0 ? Math.min(declaredWindow, cliWindow) : declaredWindow
    const trackerRatio = conv.usageTracker?.latestContextUsageRatio()
    const ledgerCredits = this.accountSessionCredits(conv)
    const trackerModel = conv.usageTracker?.latestResponseModelId()
    if (trackerModel !== undefined) conv.responseModelId = trackerModel
    const accountLayout = conv.accountId !== undefined ? this.pool.get(conv.accountId) : undefined
    const accountIdentity = accountLayout !== undefined ? this.resolveIdentitySync(accountLayout) : undefined
    const accountLabel = accountIdentity !== undefined && accountIdentity.email.length > 0 && accountIdentity.email !== '已登录'
      ? accountIdentity.email
      : accountLayout?.label

    if (batch === undefined) {
      // Qoder 1.2.4 often zeroes wire input/output token counts while still
      // reporting `total_credits` and `context_usage_ratio`; surface both in
      // `sessionUsage` so the composer pill and popover stay live.
      if (conv.purpose === MAIN_PURPOSE && (ledgerCredits !== undefined || trackerRatio !== undefined)) {
        const existing = conv.dshSessionId !== undefined ? this.sessionUsage.get(conv.dshSessionId) : undefined
        const totalCredits = ledgerCredits ?? existing?.totalCredits
        const contextTokens = trackerRatio !== undefined
          ? Math.round(trackerRatio * cliWindow)
          : existing?.contextTokens
        const effectiveRatio = contextTokens !== undefined && contextWindow > 0
          ? Math.min(1, contextTokens / contextWindow)
          : trackerRatio
        if (totalCredits !== undefined && totalCredits > 0 && conv.accountId !== undefined) {
          this.creditsReader.markStaleAfterSpend(conv.accountId)
        }
        this.lastTurn = {
          model,
          effort,
          ...contextTokens !== undefined ? { contextTokens } : {},
          contextWindow,
          ...conv.responseModelId !== undefined ? { responseModelId: conv.responseModelId } : {},
          ...totalCredits !== undefined ? { totalCredits } : {},
          queueSuspected: conv.queueSuspected,
          at: new Date().toISOString(),
        }
        if (conv.dshSessionId !== undefined) {
          const modelName = this.modelDisplayName(model)
          this.sessionUsage.set(conv.dshSessionId, {
            sessionId: conv.dshSessionId,
            model,
            ...modelName !== undefined ? { modelName } : {},
            ...contextTokens !== undefined ? { contextTokens } : {},
            contextWindow,
            ...effectiveRatio !== undefined ? { contextUsageRatio: effectiveRatio } : {},
            ...conv.responseModelId !== undefined ? { responseModelId: conv.responseModelId } : {},
            ...totalCredits !== undefined ? { totalCredits } : {},
            ...conv.accountId !== undefined ? { accountId: conv.accountId } : {},
            ...accountLabel !== undefined ? { accountLabel } : {},
            queueSuspected: conv.queueSuspected,
            updatedAt: new Date().toISOString(),
          })
        }
      }
      return undefined
    }
    if (batch.sample.responseModelId !== undefined) {
      conv.responseModelId = batch.sample.responseModelId
    }
    const usage = toTokenUsage(batch)
    const rawContextTokens = promptContextTokens(usage)
    const ratio = batch.sample.contextUsageRatio ?? trackerRatio
    const contextTokens = rawContextTokens > 0
      ? rawContextTokens
      : (ratio !== undefined ? Math.round(ratio * cliWindow) : 0)
    const effectiveRatio = contextWindow > 0
      ? Math.min(1, contextTokens / contextWindow)
      : ratio
    conv.hasExactStepUsage = true
    const totalCredits = ledgerCredits
    if (totalCredits !== undefined && totalCredits > 0 && conv.accountId !== undefined) {
      this.creditsReader.markStaleAfterSpend(conv.accountId)
    }
    if (conv.purpose === MAIN_PURPOSE) {
      this.lastTurn = {
        model,
        effort,
        contextTokens,
        contextWindow,
        ...conv.responseModelId !== undefined ? { responseModelId: conv.responseModelId } : {},
        ...totalCredits !== undefined ? { totalCredits } : {},
        queueSuspected: conv.queueSuspected,
        at: new Date().toISOString(),
      }
      if (conv.dshSessionId !== undefined) {
        const modelName = this.modelDisplayName(model)
        this.sessionUsage.set(conv.dshSessionId, {
          sessionId: conv.dshSessionId,
          model,
          ...modelName !== undefined ? { modelName } : {},
          contextTokens,
          contextWindow,
          ...effectiveRatio !== undefined ? { contextUsageRatio: effectiveRatio } : {},
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {},
          ...usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {},
          ...conv.responseModelId !== undefined ? { responseModelId: conv.responseModelId } : {},
          ...totalCredits !== undefined ? { totalCredits } : {},
          ...conv.accountId !== undefined ? { accountId: conv.accountId } : {},
          ...accountLabel !== undefined ? { accountLabel } : {},
          queueSuspected: conv.queueSuspected,
          updatedAt: new Date().toISOString(),
        })
      }
    }
    return usage
  }

  private async deliverResults(conv: Conversation, messages: readonly RequestMessage[], signal: AbortSignal | undefined): Promise<boolean> {
    const aborted = (): boolean => signal?.aborted === true
    const turn = conv.turn as AcpTurn
    const prefix = toolPrefix(conv.serverName as string)
    const results = new Map<string, Extract<RequestMessage, { role: 'tool' }>>()
    let last = -1
    messages.forEach((message, index) => {
      if (message.role === 'tool' && turn.pendingCalls.has(message.toolCallId)) {
        results.set(message.toolCallId, message)
        last = Math.max(last, index)
      }
    })
    if (results.size !== turn.pendingCalls.size) return false
    const extras = messages.slice(last + 1)
    if (extras.some(message => message.role === 'assistant' || message.role === 'tool')) return false
    const extraText = extras.length > 0 ? renderTranscript(extras, prefix) : ''
    const pending = [...turn.pendingCalls.values()]
    if (turn.finished || turn.settled || !isTurnLive(turn)) {
      turn.pendingCalls.clear()
      for (const call of pending) {
        call.result.resolve({ content: [{ type: 'text', text: 'The harness restarted this turn; these results are delivered as new input.' }], isError: true })
      }
      const transcript = renderTranscript(pending.map(call => results.get(call.id) as RequestMessage), prefix)
      const text = `${transcript}${extraText ? `\n\n${extraText}` : ''}\n\nContinue the task with these tool results.`
      validatePromptBlocks([{ type: 'text', text }])
      conv.toolCalls.clear()
      conv.turn = new AcpTurn(conv.tag, ++conv.turnGeneration)
      this.startPrompt(conv, [{ type: 'text', text }], signal)
      return true
    }
    const gate = conv.accountGate
    if (gate === undefined || gate.turn !== turn || gate.closed) {
      if (conv.turn === turn) {
        this.dropTurn(conv, 'The Qoder account permit state was lost; rebuilding the turn.')
        if (!this.disposed) this.resetSession(conv)
      }
      throw new LlmError('Qoder account permit state is unavailable for tool results', 'TRANSPORT')
    }
    const proc = conv.process
    const sessionId = conv.sessionId
    const prepared: BridgeToolResult[] = []
    for (const [index, call] of pending.entries()) {
      const message = results.get(call.id) as Extract<RequestMessage, { role: 'tool' }>
      const result = await this.toBridgeResult(message.content, prefix, message.isError === true)
      if (index === pending.length - 1 && extraText.length > 0) result.content.push({ type: 'text', text: `\n\n${extraText}` })
      prepared.push(result)
    }
    if (aborted()) {
      if (conv.turn === turn) this.dropTurn(conv, 'The harness cancelled this request.')
      if (!this.disposed) this.resetSession(conv)
      throw new Error('Qoder tool result delivery was aborted')
    }
    if (this.disposed) throw new LlmError('Qoder provider was disposed', 'TRANSPORT')
    if (gate.closed || turn.settled || turn.finished || !isTurnLive(turn)
      || conv.accountGate !== gate || proc === undefined || conv.process !== proc || sessionId === undefined || conv.sessionId !== sessionId) {
      if (conv.turn === turn) return false
      throw new LlmError('Qoder conversation changed while resuming tool results', 'TRANSPORT')
    }
    const releaseSlot = await this.acquireAccountSlot(gate.accountId, this.admissionTimeoutMs(), signal).catch((error: unknown) => {
      if (conv.turn === turn) {
        this.dropTurn(conv, aborted() ? 'The harness cancelled this request.' : 'The turn could not be re-admitted before delivering tool results.')
      }
      if (!this.disposed) this.resetSession(conv)
      throw error
    })
    if (this.disposed) {
      releaseSlot()
      throw new LlmError('Qoder provider was disposed', 'TRANSPORT')
    }
    if (aborted()) {
      releaseSlot()
      if (conv.turn === turn) this.dropTurn(conv, 'The harness cancelled this request.')
      if (!this.disposed) this.resetSession(conv)
      throw new Error('Qoder tool result delivery was aborted')
    }
    if (gate.closed || turn.settled || turn.finished || !isTurnLive(turn)
      || conv.accountGate !== gate || proc === undefined || conv.process !== proc || sessionId === undefined || conv.sessionId !== sessionId) {
      releaseSlot()
      if (conv.turn === turn) return false
      throw new LlmError('Qoder conversation changed while resuming tool results', 'TRANSPORT')
    }
    gate.current = releaseSlot
    proc.touch(sessionId)
    turn.pendingCalls.clear()
    for (const [index, call] of pending.entries()) {
      call.result.resolve(prepared[index] as BridgeToolResult)
    }
    return true
  }

  private async toBridgeResult(content: readonly ContentBlock[], prefix: string, isError: boolean): Promise<BridgeToolResult> {
    const items: BridgeContent[] = []
    for (const block of content) {
      if (block.type === 'text') {
        if (block.text.length > 0) items.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && block.offloaded !== true && this.host.canReadImages()) {
        const image = await this.host.readImage(block)
        if (image !== undefined) items.push({ type: 'image', data: image.data, mimeType: image.mimeType })
        else items.push({ type: 'text', text: `[image ${block.attachment.attachmentId} unavailable]` })
      } else {
        const rendered = renderTranscript([{ role: 'user', content: [block] }], prefix)
        if (rendered.length > 0) items.push({ type: 'text', text: rendered })
      }
    }
    if (items.length === 0) items.push({ type: 'text', text: '(no output)' })
    return { content: items, ...isError ? { isError: true } : {} }
  }

  private dropTurn(conv: Conversation, reason: string): void {
    const turn = conv.turn
    if (turn === undefined) return
    this.clearQueueTimer(conv)
    if (!turn.finished && conv.sessionId !== undefined) conv.process?.cancel(conv.sessionId)
    turn.abandon(reason)
    conv.turn = undefined
    conv.dirty = true
  }

  private afterStep(conv: Conversation): void {
    conv.lastUsed = Date.now()
    const idle = conv.turn === undefined
    if (idle && (conv.purpose !== MAIN_PURPOSE || conv.key.startsWith('anon-'))) {
      this.resetSession(conv)
      this.conversations.delete(conv.key)
    }
  }

  private listTools(tenantKey: string): BridgeTool[] {
    const conv = this.tenants.get(tenantKey)
    return conv === undefined ? [] : conv.advertisedTools
  }

  private async callTool(request: BridgeCallRequest): Promise<BridgeToolResult> {
    const conv = this.tenants.get(request.tenantKey)
    const turn = conv?.turn
    if (conv === undefined || turn === undefined || turn.finished) {
      return { content: [{ type: 'text', text: 'No harness turn is waiting for this tool call.' }], isError: true }
    }
    if (!conv.toolNames.has(request.name)) {
      return { content: [{ type: 'text', text: `The harness has no tool named ${request.name}.` }], isError: true }
    }
    conv.lastPromptProgressAt = Date.now()
    if (conv.queueSuspected) {
      conv.queueSuspected = false
      this.publishQueueFlag(conv)
    }
    conv.process?.touch(conv.sessionId as string)
    const call = turn.park(request.name, request.arguments)
    return this.awaitCall(conv, turn, call, request.signal)
  }

  private async awaitCall(conv: Conversation, turn: AcpTurn, call: ParkedCall, signal: AbortSignal): Promise<BridgeToolResult> {
    let onAbort: (() => void) | undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      if (signal.aborted) return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true }
      const outcome = await Promise.race([call.result.promise, aborted])
      if (outcome === 'aborted') return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true }
      if (conv.turn !== turn || conv.turn.generation !== call.turn.generation) {
        return { content: [{ type: 'text', text: 'This tool call was discarded because the conversation moved on.' }], isError: true }
      }
      return outcome
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      conv.lastPromptProgressAt = Date.now()
    }
  }

  private oldestIdleConversation(except?: Conversation): Conversation | undefined {
    let oldest: Conversation | undefined
    for (const conv of this.conversations.values()) {
      if (conv === except || conv.opening || conv.turn !== undefined || conv.runner === undefined || conv.runner.retiring) continue
      if (oldest === undefined || conv.lastUsed < oldest.lastUsed) oldest = conv
    }
    return oldest
  }

  private sweep(): void {
    const mainTtl = this.host.config.idleSessionTtlMs ?? 8 * 60_000
    const subTtl = this.host.config.subagentSessionTtlMs ?? DEFAULT_SUBAGENT_SESSION_TTL_MS
    const now = Date.now()
    for (const conv of [...this.conversations.values()]) {
      const ttl = conv.isSubagent ? Math.min(mainTtl, subTtl) : mainTtl
      if (!conv.opening && conv.turn === undefined && now - conv.lastUsed > ttl) {
        this.resetSession(conv)
        this.conversations.delete(conv.key)
      }
    }
    rebalanceGlobalResidents()
  }

  private enforceCapacity(except: Conversation): void {
    const max = this.host.config.maxLiveSessions
    const idle = [...this.conversations.values()]
      .filter(conv => conv !== except && !conv.opening && conv.turn === undefined)
      .sort((a, b) => a.lastUsed - b.lastUsed)
    while (this.conversations.size > max && idle.length > 0) {
      const victim = idle.shift() as Conversation
      this.resetSession(victim)
      this.conversations.delete(victim.key)
    }
    rebalanceGlobalResidents()
  }
}

/**
 * Enforce prompt text budget and per-image byte ceiling on every outgoing prompt.
 * @param blocks - outgoing prompt content blocks.
 */
export function validatePromptBlocks(blocks: readonly AcpPromptBlock[]): void {
  let textBytes = 0
  for (const block of blocks) {
    if (block.type === 'text') {
      textBytes += Buffer.byteLength(block.text, 'utf8')
      continue
    }
    const imageBytes = Buffer.byteLength(block.data, 'utf8')
    if (imageBytes > MAX_PROMPT_IMAGE_BYTES) {
      throw llmFailure({
        message: labeled('IMAGE_TOO_LARGE', `Prompt image is ${imageBytes} bytes (base64), above the ${MAX_PROMPT_IMAGE_BYTES}-byte Qoder per-image limit.`),
        code: 'IMAGE_TOO_LARGE',
      })
    }
  }
  if (textBytes > MAX_REPLAY_BYTES) {
    throw new LlmError(
      labeled('CONTEXT_WINDOW_EXCEEDED', `The outgoing prompt text is ${textBytes} bytes, above the ${MAX_REPLAY_BYTES}-byte Qoder transport ceiling.`),
      'CONTEXT_WINDOW_EXCEEDED',
    )
  }
}

/** Early DSH 0.2 releases lack `LlmError.fromFailure`; fall back to the constructor. */
function llmFailure(failure: LlmFailure, options?: ErrorOptions): LlmError {
  if (typeof LlmError.fromFailure === 'function') return LlmError.fromFailure(failure, options)
  return new LlmError(failure.message, failure.code as ConstructorParameters<typeof LlmError>[1], { ...failure, ...options })
}

function queueLimitFailure(message: string, providerRetryAfterMs: number): LlmError {
  const failure = llmFailure({
    message,
    code: 'RATE_LIMIT',
    providerRetryAfterMs,
  })
  queueLimitErrors.add(failure)
  return failure
}

function mergeRawInput(existing: unknown, incoming: unknown): unknown {
  if (incoming === undefined) return existing
  const incomingRecord = asRecord(incoming)
  const existingRecord = asRecord(existing)
  if (incomingRecord !== undefined && Object.keys(incomingRecord).length === 0
    && existingRecord !== undefined && Object.keys(existingRecord).length > 0) return existing
  return incoming
}

function effectiveToolCall(recorded: HostToolCall, requestToolCall: AcpPermissionRequest['toolCall']): HostToolCall {
  const requestRaw = requestToolCall?.rawInput
  const rawInput = (recorded.rawInput === undefined || isEmptyRecord(recorded.rawInput)) && requestRaw !== undefined
    ? requestRaw
    : recorded.rawInput
  const title = recorded.title ?? requestToolCall?.title
  return {
    toolCallId: recorded.toolCallId,
    ...title !== undefined ? { title } : {},
    ...recorded.kind !== undefined ? { kind: recorded.kind } : requestToolCall?.kind !== undefined ? { kind: requestToolCall.kind } : {},
    ...rawInput !== undefined ? { rawInput } : {},
    meta: { ...recorded.meta, ...requestToolCall?._meta },
  }
}

function isEmptyRecord(value: unknown): boolean {
  const record = asRecord(value)
  return record !== undefined && Object.keys(record).length === 0
}

function digestMessage(message: RequestMessage): string {
  return digest(message)
}

function isTurnLive(turn: AcpTurn): boolean {
  const head = turn.events.peek()
  return head?.kind !== 'done' && head?.kind !== 'error'
}

function messageIds(messages: readonly RequestMessage[]): string[] {
  return messages.map(message => message.id ?? '')
}

async function turnSettled(turn: AcpTurn, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    if (turn.finished || turn.settled) return
    await delay(50)
  }
}

function trailingSplit(messages: readonly RequestMessage[]): { history: readonly RequestMessage[]; input: readonly RequestMessage[] } {
  let cut = messages.length
  while (cut > 0) {
    const role = messages[cut - 1]?.role
    if (role !== 'user' && role !== 'developer' && role !== 'system') break
    cut--
  }
  return { history: messages.slice(0, cut), input: messages.slice(cut) }
}

/** A read-back that differs from the requested parameter set. */
class SelectionMismatch extends Error {
  override readonly name = 'SelectionMismatch'
}

function axisValue(options: readonly AcpConfigOption[], id: string): string | undefined {
  const option = options.find(candidate => candidate.id === id)
  return typeof option?.currentValue === 'string' ? option.currentValue : undefined
}

function reasoningValue(options: readonly AcpConfigOption[]): string | undefined {
  const option = options.find(candidate => candidate.id === 'reasoning_effort' || candidate.category === 'thought_level')
  return typeof option?.currentValue === 'string' ? option.currentValue : undefined
}

function toBridgeTools(tools: readonly ToolSchema[] | undefined): BridgeTool[] {
  return (tools ?? []).filter(tool => tool.deferLoading !== true).map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters.type === undefined ? { type: 'object', ...tool.parameters } : tool.parameters,
  }))
}

function isFatalProvisioning(error: Error): boolean {
  return error instanceof LlmError && (error.code === 'INVALID_MODEL_CONFIG' || error.code === 'UNKNOWN_MODEL')
}

/**
 * Map arbitrary Qoder/ACP failures onto DSH's stable `LlmError` taxonomy using
 * `classifyQoderError`, preserving `isQueueLimit` via a WeakSet so `stream()`
 * never rotates accounts on 10605 queue risk control.
 * @param error - thrown failure.
 * @param site - Qoder site for login hints and `_meta` namespace.
 * @returns mapped `LlmError` (or original `LlmError`).
 */
export function mapError(error: unknown, site?: QoderSite): Error {
  if (isQueueLimitError(error)) return error as Error
  if (error instanceof LlmError) return error
  const classified = classifyQoderError(error, site)
  const mapped = llmFailure({
    message: classified.message,
    code: classified.code,
    ...classified.status !== undefined ? { status: classified.status } : {},
    ...classified.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: classified.providerRetryAfterMs } : {},
  }, { cause: error })
  if (classified.isQueueLimit === true) queueLimitErrors.add(mapped)
  return mapped
}
