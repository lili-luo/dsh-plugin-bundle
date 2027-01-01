/**
 * Plugin configuration. Fields marked volatile are live settings: the Web
 * settings surface edits them through the profile patch and the next request
 * reads the new value without restarting the plugin.
 * @module dsh-llm-qoder-acp/config
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { PoolAccountProfile } from './acp-account-pool.ts'
import type { CheckinConfig } from './checkin.ts'
import { SITES, type QoderSite } from './site.ts'

export type { CheckinConfig }

/** Reasoning effort ids DSH exposes; Qoder raw values map onto them. */
export const EFFORTS = ['low', 'medium', 'high', 'max'] as const
/** One DSH reasoning effort. */
export type Effort = typeof EFFORTS[number]

/** MCP attachment mode for the DSH loopback tool bridge. */
export const MCP_TRANSPORTS = ['auto', 'http', 'stdio'] as const
/** MCP attachment mode selected by `mcpTransport`. */
export type McpTransportMode = typeof MCP_TRANSPORTS[number]

/**
 * Live profile of the implicit machine account, the one that reuses this
 * machine's own Qoder login. Declared accounts carry the same fields in
 * {@link PoolAccountProfile}.
 */
export interface SystemProfile {
  /** Extra environment for the machine account's processes. */
  env: Record<string, string>
  /** Context-window override in tokens; `0` follows the provider default. */
  contextWindow: number
  /** Model ids this account narrows out of the provider list; empty inherits it. */
  visibleModels: string[]
  /** Scheduling priority (`1..999`, smaller = higher priority). */
  priority?: number
  /** Scheduling weight (`1..100`, proportional load share within same priority). */
  weight?: number
}

/** Validated plugin configuration. */
export interface Config {
  /** Login realm. `cn` drives `qodercn --acp`; `intl` drives `qoder --acp`. */
  site: QoderSite
  /** Provider route id shown in the model picker. */
  provider: string
  /** Display name of the provider group. */
  displayName: string
  /** Absolute path of the Qoder executable; empty resolves `qodercn`/`qoder` on PATH. */
  command: string
  /** Root for DSH session workspaces and caches; empty uses `$DSH_HOME/storages/<cacheDirName>`. */
  configDir: string
  /** Extra environment entries merged into every ACP child process. */
  extraEnv: Record<string, string>
  /** Declared context window in tokens overriding every model; 0 uses catalog windows. */
  contextWindow: Volatile<number>
  /** Effort applied when a request carries none. */
  defaultEffort: Volatile<Effort>
  /** MCP transport used to attach DSH tools (`auto` prefers HTTP MCP when advertised). */
  mcpTransport: Volatile<McpTransportMode>
  /** Maximum ACP processes kept alive across conversations and subagents. */
  maxLiveSessions: number
  /** Maximum concurrent model requests per provider instance. */
  maxConcurrentRequests: number
  /** Per-account concurrent request ceiling; 0 disables the per-account limit. Conservative default against Qoder 10605 queue risk control. */
  maxConcurrentPerAccount: Volatile<number>
  /** No-progress deadline for one prompt turn; any streamed update refreshes it. */
  maxIdleMs: number
  /** Delay before a queued/parked request emits a queue notice. */
  queueNoticeMs: number
  /** Idle time after which an inactive ACP session (and its process) is closed. */
  idleSessionTtlMs: number
  /** Idle time after which an inactive subagent ACP session (and its process) is closed. */
  subagentSessionTtlMs: number
  /** Window that groups parallel tool calls into one DSH step. */
  parkSettleMs: number
  /** Start the ACP process and read the model catalog at plugin load. */
  warmup: boolean
  /** Model ids pruned out of the picker: exact id, or `*`-suffix series prefix. */
  hiddenModels: string[]
  /** Allowlist of model ids offered in the picker; empty offers every advertised model. */
  visibleModels: Volatile<string[]>
  /** Declared isolated accounts of the pool. */
  accounts: Volatile<PoolAccountProfile[]>
  /** Keep the implicit account that reuses this machine's own Qoder login. */
  useSystemAccount: boolean
  /** Proxy, context window, and model subset of the machine account. */
  systemProfile: Volatile<SystemProfile>
  /**
   * Rotate to another pool account on rate limit. Defaults to false because
   * Qoder's `10605`/p4 queue risk control is device/IP-linked: rapid cross-account
   * rotation can cascade the limit onto healthy accounts.
   */
  rotateOnRateLimit: Volatile<boolean>
  /**
   * Daily Qoder credit check-in. Disabled by default: check-in uses an
   * undocumented community API and only runs after explicit opt-in.
   */
  checkin: Volatile<CheckinConfig>
}

/** Configuration schema. */
export const Config: z<Config> = z.object({
  site: z.union(SITES).default('cn'),
  provider: z.string().default('qoder'),
  displayName: z.string().default('Qoder CN'),
  command: z.string().default(''),
  configDir: z.string().default(''),
  extraEnv: z.dict(z.string(), z.string()).default({}),
  contextWindow: z.number().step(1).min(0).default(0).volatile(),
  defaultEffort: z.union(EFFORTS).default('high').volatile(),
  mcpTransport: z.union(MCP_TRANSPORTS).default('auto').volatile(),
  maxLiveSessions: z.number().step(1).min(1).max(64).default(8),
  maxConcurrentRequests: z.number().step(1).min(1).max(256).default(8),
  maxConcurrentPerAccount: z.number().step(1).min(0).max(16).default(2).volatile(),
  maxIdleMs: z.number().step(1).min(1_000).default(15 * 60_000),
  queueNoticeMs: z.number().step(1).min(5_000).default(45_000),
  idleSessionTtlMs: z.number().step(1).min(10_000).default(8 * 60_000),
  subagentSessionTtlMs: z.number().step(1).min(5_000).default(45_000),
  parkSettleMs: z.number().step(1).min(0).max(5_000).default(250),
  warmup: z.boolean().default(true),
  hiddenModels: z.array(z.string()).default([]),
  visibleModels: z.array(z.string()).default([]).volatile(),
  accounts: z.array(z.object({
    id: z.string().default(''),
    displayName: z.string().default(''),
    home: z.string().default(''),
    enabled: z.boolean().default(true),
    env: z.dict(z.string(), z.string()).default({}),
    contextWindow: z.number().step(1).min(0).max(1_048_576).default(0),
    visibleModels: z.array(z.string()).default([]),
    priority: z.number().step(1).min(1).max(999).default(1),
    weight: z.number().step(1).min(1).max(100).default(1),
  })).default([]).volatile(),
  useSystemAccount: z.boolean().default(true),
  systemProfile: z.object({
    env: z.dict(z.string(), z.string()).default({}),
    contextWindow: z.number().step(1).min(0).max(1_048_576).default(0),
    visibleModels: z.array(z.string()).default([]),
    priority: z.number().step(1).min(1).max(999).default(1),
    weight: z.number().step(1).min(1).max(100).default(1),
  }).default({}).volatile(),
  rotateOnRateLimit: z.boolean().default(false).volatile(),
  checkin: z.object({
    enabled: z.boolean().default(false),
    time: z.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).default('10:05'),
  }).default({}).volatile(),
  // The published schemastery declarations type `.volatile()` fields as plain values.
}) as unknown as z<Config>

/**
 * Read the current value of one possibly-volatile field.
 * @param value - plain value or volatile reference.
 * @returns the current value.
 */
export function current<T>(value: T | Volatile<T>): T {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): T }).get()
  }
  return value as T
}

/**
 * Narrow an arbitrary effort id to a DSH effort.
 * @param value - requested effort id.
 * @returns the effort, or undefined when it is not one of {@link EFFORTS}.
 */
export function asEffort(value: string | undefined): Effort | undefined {
  return (EFFORTS as readonly string[]).includes(value ?? '') ? value as Effort : undefined
}

/**
 * Narrow an arbitrary transport id to a supported MCP transport mode.
 * @param value - configured transport id.
 * @returns the transport mode, or undefined when unknown.
 */
export function asMcpTransport(value: string | undefined): McpTransportMode | undefined {
  return (MCP_TRANSPORTS as readonly string[]).includes(value ?? '') ? value as McpTransportMode : undefined
}
