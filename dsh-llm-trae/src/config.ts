/**
 * Plugin configuration and live settings helpers for `dsh-llm-trae`.
 * @module dsh-llm-trae/config
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Supported TRAE reasoning efforts in ascending order. */
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
/** One DSH reasoning effort id. */
export type Effort = typeof EFFORTS[number]

/**
 * Supported TRAE runtime execution modes:
 * - `solo`: direct TRAE CN SOLO HTTP/SSE channel (works for all accounts including Free).
 * - `acp_native`: local official `traecli acp serve` with native CLI tools + optional DSH MCP tools (requires Lite+ or Enterprise).
 * - `acp_bridge`: local official `traecli acp serve` with DSH owning all tools via loopback MCP (requires Lite+ or Enterprise).
 */
export const ENGINE_MODES = ['solo', 'acp_native', 'acp_bridge'] as const
/** One TRAE runtime execution mode. */
export type EngineMode = typeof ENGINE_MODES[number]

/**
 * Whether an engine mode drives the local official TRAE CLI over ACP v1.
 * @param mode - runtime execution mode.
 * @returns true for `acp_native` and `acp_bridge`.
 */
export function isAcpEngine(mode: EngineMode): mode is 'acp_native' | 'acp_bridge' {
  return mode === 'acp_native' || mode === 'acp_bridge'
}

/** Narrow a candidate value to a supported TRAE engine mode. */
export function asEngineMode(value: unknown): EngineMode | undefined {
  return typeof value === 'string' && (ENGINE_MODES as readonly string[]).includes(value)
    ? value as EngineMode
    : undefined
}

/** ACP native permission mode selectors (`auto` follows DSH request sandbox/approval). */
export const ACP_PERMISSION_MODES = ['auto', 'default', 'ask_risky', 'plan', 'bypass_permissions'] as const
/** One ACP permission mode selector. */
export type AcpPermissionMode = typeof ACP_PERMISSION_MODES[number]

/** Narrow a candidate value to a supported ACP permission mode. */
export function asAcpPermissionMode(value: unknown): AcpPermissionMode | undefined {
  return typeof value === 'string' && (ACP_PERMISSION_MODES as readonly string[]).includes(value)
    ? value as AcpPermissionMode
    : undefined
}

/** Fallback policy for answering `session/request_permission` in ACP native mode. */
export const ACP_PERMISSION_POLICIES = ['ask-dsh', 'auto-allow', 'auto-deny'] as const
/** One ACP permission policy. */
export type AcpPermissionPolicy = typeof ACP_PERMISSION_POLICIES[number]

/** Narrow a candidate value to a supported ACP permission policy. */
export function asAcpPermissionPolicy(value: unknown): AcpPermissionPolicy | undefined {
  return typeof value === 'string' && (ACP_PERMISSION_POLICIES as readonly string[]).includes(value)
    ? value as AcpPermissionPolicy
    : undefined
}

/** Loopback MCP bridge transport mode for ACP sessions. */
export const MCP_TRANSPORTS = ['auto', 'http', 'stdio'] as const
/** One MCP bridge transport mode. */
export type McpTransport = typeof MCP_TRANSPORTS[number]

/** Narrow a candidate value to a supported MCP transport mode. */
export function asMcpTransport(value: unknown): McpTransport | undefined {
  return typeof value === 'string' && (MCP_TRANSPORTS as readonly string[]).includes(value)
    ? value as McpTransport
    : undefined
}

/** One declared account in the TRAE pool. */
export interface TraeAccountProfile {
  /** Stable account key (e.g. `acc-1` or uid-derived id). */
  id: string
  /** Optional display label in Settings and usage pills. */
  displayName: string
  /** Whether this account participates in routing and check-in. */
  enabled: boolean
  /** Per-account context window override in tokens; `0` follows provider/model default. */
  contextWindow: number
  /** Optional model id allowlist for this account; empty inherits provider list. */
  visibleModels: string[]
  /** Scheduling priority (`1..999`, smaller = higher priority). */
  priority: number
  /** Scheduling weight (`1..100`, proportional load share within same tier). */
  weight: number
}

/** Daily check-in schedule. */
export interface CheckinConfig {
  /** Whether automatic scheduled daily check-in is enabled. */
  enabled: boolean
  /** Beijing wall clock (`HH:MM`) for the daily check-in window. */
  time: string
}

/** Credit-expiry-aware scheduling policy. */
export interface CreditPolicy {
  /** Prefer accounts with credits expiring within `horizonDays`. */
  enabled: boolean
  /** Horizon in days (`1..365`). */
  horizonDays: number
}

/** Validated plugin configuration. */
export interface Config {
  /** Provider route id registered with DSH LLM service. */
  provider: string
  /** Human-readable provider group name. */
  displayName: string
  /** Directory storing credentials, catalog cache, and check-in state. */
  configDir: string
  /** Context window override in tokens (`0` uses model metadata). */
  contextWindow: Volatile<number>
  /** Default reasoning effort when a request omits one. */
  defaultEffort: Volatile<Effort>
  /** Maximum concurrent upstream requests. */
  maxConcurrentRequests: number
  /** Idle deadline per SSE read in milliseconds. */
  maxIdleMs: number
  /** Refresh catalog and credits on startup. */
  warmup: boolean
  /** Model ids pruned out of the picker (`*` suffix supported). */
  hiddenModels: string[]
  /** Model ids allowed in the picker (`*` suffix supported; empty = all). */
  visibleModels: Volatile<string[]>
  /** Declared accounts in the pool. */
  accounts: Volatile<TraeAccountProfile[]>
  /** Daily check-in schedule (defaults to disabled so user opts in). */
  checkin: Volatile<CheckinConfig>
  /** Credit-expiry scheduling policy. */
  creditPolicy: Volatile<CreditPolicy>
  /** Fail over to another account on pre-output auth/quota/rate-limit errors. */
  rotateOnRateLimit: Volatile<boolean>
  /** Active runtime engine mode (`solo`, `acp_native`, or `acp_bridge`). */
  engineMode: Volatile<EngineMode>
  /** Optional explicit path to the local `traecli` / `traex` binary; empty auto-discovers. */
  acpCommand: string
  /** Extra environment variables merged into `traecli` ACP subprocesses. */
  acpEnv: Record<string, string>
  /** Fallback permission mode selector for `acp_native` sessions. */
  acpPermissionMode: Volatile<AcpPermissionMode>
  /** Fallback permission approval policy for native TRAE CLI tools in `acp_native`. */
  acpPermissionPolicy: Volatile<AcpPermissionPolicy>
  /** Transport used to connect TRAE CLI to DSH's loopback MCP bridge (`auto` prefers HTTP). */
  mcpTransport: Volatile<McpTransport>
  /** Maximum resident live ACP subprocesses across sessions. */
  maxLiveSessions: number
  /** Maximum concurrent in-flight ACP turns per account. */
  maxConcurrentPerAccount: number
  /** Idle TTL for primary-conversation ACP sessions in milliseconds. */
  idleSessionTtlMs: number
  /** Idle TTL for subagent/auxiliary ACP sessions in milliseconds. */
  subagentSessionTtlMs: number
  /** Idle progress timeout for one ACP `session/prompt` turn in milliseconds. */
  acpMaxIdleMs: number
}

/** Default credit-expiry policy. */
export const DEFAULT_CREDIT_POLICY: CreditPolicy = Object.freeze({ enabled: true, horizonDays: 30 })

/**
 * Normalize an arbitrary credit-policy payload.
 * @param value - partial or untrusted policy input.
 * @returns normalized policy with bounded horizon.
 */
export function normalizeCreditPolicy(value: unknown): CreditPolicy {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const enabled = record.enabled === undefined ? DEFAULT_CREDIT_POLICY.enabled : record.enabled !== false
  const raw = Number(record.horizonDays)
  const horizonDays = Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_CREDIT_POLICY.horizonDays
  return { enabled, horizonDays: Math.min(365, Math.max(1, horizonDays)) }
}

/**
 * Parse a `HH:MM` 24-hour clock string.
 * @param text - candidate clock string.
 * @returns parsed hour and minute, or undefined when invalid.
 */
export function parseClock(text: string): { hour: number; minute: number } | undefined {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim())
  if (match === null) return undefined
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

/** Configuration schema. */
export const Config: z<Config> = z.object({
  provider: z.string().default('trae'),
  displayName: z.string().default('TRAE CN'),
  configDir: z.string().default(''),
  contextWindow: z.number().step(1).min(0).max(2_097_152).default(0).volatile(),
  defaultEffort: z.union(EFFORTS).default('high').volatile(),
  maxConcurrentRequests: z.number().step(1).min(1).max(128).default(16),
  maxIdleMs: z.number().step(1).min(5_000).default(180_000),
  warmup: z.boolean().default(true),
  hiddenModels: z.array(z.string()).default([]),
  visibleModels: z.array(z.string()).default([]).volatile(),
  accounts: z.array(z.object({
    id: z.string().default(''),
    displayName: z.string().default(''),
    enabled: z.boolean().default(true),
    contextWindow: z.number().step(1).min(0).max(2_097_152).default(0),
    visibleModels: z.array(z.string()).default([]),
    priority: z.number().step(1).min(1).max(999).default(1),
    weight: z.number().step(1).min(1).max(100).default(1),
  })).default([]).volatile(),
  checkin: z.object({
    enabled: z.boolean().default(false),
    time: z.string().pattern(/^([01]?\d|2[0-3]):[0-5]\d$/).default('09:00'),
  }).default({}).volatile(),
  creditPolicy: z.object({
    enabled: z.boolean().default(DEFAULT_CREDIT_POLICY.enabled),
    horizonDays: z.number().step(1).min(1).max(365).default(DEFAULT_CREDIT_POLICY.horizonDays),
  }).default({}).volatile(),
  rotateOnRateLimit: z.boolean().default(true).volatile(),
  engineMode: z.union(ENGINE_MODES).default('solo').volatile(),
  acpCommand: z.string().default(''),
  acpEnv: z.dict(z.string()).default({}),
  acpPermissionMode: z.union(ACP_PERMISSION_MODES).default('auto').volatile(),
  acpPermissionPolicy: z.union(ACP_PERMISSION_POLICIES).default('ask-dsh').volatile(),
  mcpTransport: z.union(MCP_TRANSPORTS).default('auto').volatile(),
  maxLiveSessions: z.number().step(1).min(1).max(64).default(8),
  maxConcurrentPerAccount: z.number().step(1).min(1).max(16).default(2),
  idleSessionTtlMs: z.number().step(1).min(10_000).default(480_000),
  subagentSessionTtlMs: z.number().step(1).min(5_000).default(45_000),
  acpMaxIdleMs: z.number().step(1).min(10_000).default(900_000),
}) as unknown as z<Config>

/**
 * Read the current value of a volatile or plain config field.
 * @param value - volatile wrapper or direct value.
 * @returns current value.
 */
export function current<T>(value: T | Volatile<T>): T {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): T }).get()
  }
  return value as T
}

/**
 * Narrow a candidate string to a supported effort id.
 * @param value - candidate effort string.
 * @returns effort id or undefined.
 */
export function asEffort(value: string | undefined): Effort | undefined {
  return (EFFORTS as readonly string[]).includes(value ?? '') ? value as Effort : undefined
}

function resolveDshHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

/**
 * Legacy plugin state directory under `$DSH_HOME/cache/dsh-llm-trae`.
 * @param env - optional environment override for tests.
 * @returns absolute legacy directory path.
 */
export function legacyConfigDir(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return join(resolveDshHome(env), 'cache', 'dsh-llm-trae')
}

/**
 * Resolve the plugin state directory.
 * @param configured - explicit `configDir` setting.
 * @param env - optional environment override for tests.
 * @returns absolute directory path.
 */
export function resolveConfigDir(configured: string, env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  const trimmed = configured.trim()
  if (trimmed.length > 0) {
    if (!isAbsolute(trimmed)) throw new Error(`dsh-llm-trae: configDir must be an absolute path, got ${trimmed}`)
    return trimmed
  }
  return join(resolveDshHome(env), 'storages', 'dsh-llm-trae')
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch (_unreadableFile) {
    // Missing or unreadable files are treated as absent.
    return false
  }
}

function hasRegularFile(dir: string): boolean {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (_unreadableDir) {
    // Unreadable directories carry no recoverable regular files.
    return false
  }
  for (const name of entries) {
    const entryPath = join(dir, name)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(entryPath)
    } catch (_unreadableEntry) {
      // Skip entries that vanish or cannot be stat'd.
      continue
    }
    if (st.isFile()) return true
    if (st.isDirectory() && hasRegularFile(entryPath)) return true
  }
  return false
}

const CROSS_OR_LOCKED_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'EBUSY'])

function movePath(src: string, dst: string): void {
  try {
    renameSync(src, dst)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (!code || !CROSS_OR_LOCKED_CODES.has(code)) throw error
  }
  try {
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EACCES') throw error
    cpSync(src, dst, {
      recursive: true,
      filter: (entryPath) => {
        try {
          return !lstatSync(entryPath).isSymbolicLink()
        } catch (_vanishedEntry) {
          // Skip entries that vanish during copy.
          return false
        }
      },
    })
  }
  try {
    rmSync(src, { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error
  }
}

/**
 * Move persistent TRAE accounts and check-in state from the legacy cache
 * directory into `targetDir`, ignoring wiped empty/symlink skeletons.
 * @param targetDir - destination persistent directory.
 * @param legacyDir - legacy cache directory.
 * @returns whether any files moved.
 */
export function migrateLegacyConfigDir(
  targetDir: string = resolveConfigDir(''),
  legacyDir: string = legacyConfigDir(),
): { moved: boolean } {
  if (resolve(targetDir) === resolve(legacyDir) || !existsSync(legacyDir) || !hasRegularFile(legacyDir)) {
    return { moved: false }
  }
  if (!existsSync(targetDir)) {
    mkdirSync(dirname(targetDir), { recursive: true })
    movePath(legacyDir, targetDir)
    return { moved: true }
  }
  let moved = false
  for (const name of ['accounts.json', 'checkin-state.json']) {
    const src = join(legacyDir, name)
    const dst = join(targetDir, name)
    if (!existsSync(dst) && isRegularFile(src)) {
      movePath(src, dst)
      moved = true
    }
  }
  return { moved }
}
