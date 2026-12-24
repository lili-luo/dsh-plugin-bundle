/**
 * Provider-neutral ACP account pool.
 *
 * CodeBuddy and Cursor both ship a single-account CLI, and both keep the login
 * inside `$HOME` plus the OS keychain. Serving several logins side by side
 * therefore needs the same three things the Antigravity provider already
 * proves out:
 *
 * 1. an isolated `$HOME` per account, so `~/.<cli>` (local storage, session
 *    transcripts, credentials files) belongs to exactly one login;
 * 2. an empty-password login keychain inside that `$HOME`, because the macOS
 *    security framework resolves its default keychain from
 *    `$HOME/Library/Keychains` — without the file every keychain call fails or
 *    raises a system prompt;
 * 3. a provider-specific config root (Cursor reads `CURSOR_CONFIG_DIR`) so the
 *    CLI's own state stays inside the account directory.
 *
 * This module owns the parts that are identical between the two providers:
 * the layout, the directory keys, the keychain bootstrap, and the scheduling
 * pool. Each plugin keeps its own `accountOverlay()` because the environment
 * allowlists differ.
 *
 * The file is copied verbatim into every ACP provider that needs a pool; keep
 * the two copies byte-identical (their builds compile it independently).
 * @module acp-account-pool
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Output of one finished helper command. */
export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs one helper command to completion, optionally with an environment overlay. */
export type CommandRunner = (argv: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<CommandOutput>

/** Directory under the plugin home that holds one root per declared account. */
export const POOL_DIR = 'accounts'
/** Prefix of an automatically assigned directory key. */
export const AUTO_ACCOUNT_PREFIX = 'acc'
/** Key of the implicit account that reuses this machine's login. */
export const SYSTEM_ACCOUNT_ID = 'default'
/** Loopback hosts kept off an account proxy so the local MCP tool bridge stays direct. */
export const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1'
/** Directory keys must stay safe on every filesystem and inside YAML. */
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** Longest accepted remark. */
const MAX_REMARK = 64

/** Proxy environment variable names read/written on an account profile. */
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'] as const

/** One declared account of the pool, as configured. */
export interface PoolAccountProfile {
  /** Directory key under the pool root. Empty asks the pool to assign one. */
  id: string
  /** User-visible remark; empty shows as untitled. */
  displayName: string
  /** Absolute account root; empty uses `<plugin home>/accounts/<id>`. */
  home: string
  /** Disabled accounts keep their files and login but receive no traffic. */
  enabled: boolean
  /** Extra environment for this account's CLI processes, such as a dedicated `HTTPS_PROXY`. */
  env: Record<string, string>
  /** Context-window override in tokens; `0` follows the provider default. */
  contextWindow: number
  /**
   * Model ids this account may serve. Empty inherits the provider allowlist;
   * the effective set is always `provider ∩ account`.
   */
  visibleModels: string[]
  /** Scheduling priority (`1..999`, default `1`); smaller values take precedence (`1` beats `2`). */
  priority?: number
  /** Scheduling weight (`1..100`, default `1`); distributes load proportionally within the same priority tier. */
  weight?: number
}

/** Overrides stored for the implicit machine account (`default`). */
export interface PoolSystemProfile {
  env?: Record<string, string>
  contextWindow?: number
  visibleModels?: readonly string[]
  priority?: number
  weight?: number
}

/** One resolved account directory. */
export interface PoolAccountLayout {
  /** Stable internal key and default directory name. */
  id: string
  /** User-visible remark; empty when the account was never named. */
  label: string
  /** Directory that owns this account's private `$HOME`; undefined for the system account. */
  root: string | undefined
  /** `home` exactly as the profile declared it, so an edit round-trip never pins a derived path. */
  declaredHome: string
  /** `$HOME` handed to this account's CLI processes. */
  homeDir: string
  /** Provider config root handed to the CLI (`CURSOR_CONFIG_DIR` and friends). */
  configDir: string
  /** Session working directory, kept empty so writes only happen through tools. */
  workspace: string
  /** Extra environment merged after the isolation variables. */
  env: Record<string, string>
  /** Context-window override in tokens. */
  contextWindow: number
  /** Model ids this account narrows out of the provider list; empty inherits it. */
  visibleModels: readonly string[]
  /** Scheduling priority (`1..999`, smaller = higher priority). */
  priority: number
  /** Scheduling weight (`1..100`, proportional load share within same priority). */
  weight: number
  /** Whether the scheduler may route to this account. */
  enabled: boolean
  /** True for the implicit account that reuses the real `$HOME` and its login. */
  system: boolean
}

/** Inputs of {@link buildLayouts}. */
export interface LayoutOptions {
  /** Plugin home (`$DSH_HOME/cache/<plugin>`); the pool root lives under it. */
  home: string
  /** Declared accounts in configured order. */
  accounts: readonly PoolAccountProfile[]
  /** Keep the implicit account that reuses this machine's login. */
  useSystemAccount: boolean
  /** Machine login home; defaults to `os.homedir()`, injectable for tests. */
  systemHome?: string
  /** Proxy, context window, and model subset of the implicit machine account. */
  systemProfile?: PoolSystemProfile
  /** Provider config subdirectory name under each account root, such as `cursor`. */
  configSubdir: string
  /** Host platform (`'darwin'` -> `'This Mac'`, otherwise `'This PC'`); defaults to `process.platform`. */
  platform?: NodeJS.Platform
}

/**
 * Default display label of the implicit machine account for the host platform.
 * @param platform - host platform, injectable for tests.
 * @returns `'This Mac'` on macOS (`darwin`), `'This PC'` elsewhere.
 */
export function systemAccountLabel(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? 'This Mac' : 'This PC'
}

/**
 * Trim a remark to the configured bound; an empty remark stays empty.
 * @param value - declared remark.
 * @returns the normalized remark.
 */
export function accountRemark(value: string): string {
  return value.trim().slice(0, MAX_REMARK)
}

/**
 * Keep only well-formed model ids, in declared order, without duplicates.
 * @param value - declared ids, possibly empty, blank, or repeated.
 * @returns the ids an account may serve; empty means "inherit".
 */
export function accountVisibleModels(value: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const raw of value ?? []) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id.length === 0 || out.includes(id)) continue
    out.push(id)
  }
  return out
}

/**
 * Normalize a context-window override.
 * @param value - declared tokens.
 * @param max - provider ceiling.
 * @returns the tokens, or 0 for "follow the provider default".
 */
export function positiveWindow(value: number | undefined, max = 1_048_576): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max ? value : 0
}

/**
 * Normalize an account scheduling priority (`1..999`, smaller = higher priority).
 * @param value - declared priority.
 * @returns integer in `1..999`, defaulting to `1`.
 */
export function accountPriority(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 999 ? value : 1
}

/**
 * Normalize an account scheduling weight (`1..100`, proportional share within a priority tier).
 * @param value - declared weight.
 * @returns integer in `1..100`, defaulting to `1`.
 */
export function accountWeight(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100 ? value : 1
}

/**
 * Quote one shell word for a copy-pasteable POSIX terminal command.
 * @param value - raw argument or variable value.
 * @returns a single shell token.
 */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@=-]+$/.test(value) && value.length > 0 ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Format `KEY=VALUE` prefixes for an interactive terminal login command,
 * carrying any proxy configured on the account alongside isolation variables.
 * @param vars - explicit isolation variables (`HOME`, `CURSOR_CONFIG_DIR`, …).
 * @param accountEnv - extra environment declared on the account.
 * @returns space-terminated assignment prefix, or empty when nothing is set.
 */
export function formatLoginEnvPrefix(vars: Readonly<Record<string, string>>, accountEnv: Readonly<Record<string, string>> = {}): string {
  const entries: string[] = []
  for (const [key, value] of Object.entries(vars)) {
    entries.push(`${key}=${value.length === 0 ? '' : shellQuote(value)}`)
  }
  for (const key of PROXY_KEYS) {
    const value = accountEnv[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      entries.push(`${key}=${shellQuote(value.trim())}`)
    }
  }
  return entries.length === 0 ? '' : `${entries.join(' ')} `
}

/** Provider-neutral account profile fields, for config schemas. */
export const POOL_ACCOUNT_DEFAULTS: Readonly<PoolAccountProfile> = {
  id: '',
  displayName: '',
  home: '',
  enabled: true,
  env: {},
  contextWindow: 0,
  visibleModels: [],
  priority: 1,
  weight: 1,
}

/**
 * Build the isolation layout of every configured account. The id is the
 * on-disk key; the remark is the only name a person chooses. An entry may
 * leave the id empty and the pool then assigns `acc-1`, `acc-2`, …, skipping
 * keys already declared and keys that already have a directory under the pool
 * root, so a removed account keeps its login directory.
 * @param options - plugin home, declared profiles, and the provider config subdirectory.
 * @returns the system account first, then declared accounts in configured order.
 * @throws when a declared id is malformed, two declared ids collide, or a remark is too long.
 */
export function buildLayouts(options: LayoutOptions): PoolAccountLayout[] {
  const base = options.home.length > 0 ? options.home : defaultHome()
  const layouts: PoolAccountLayout[] = []
  const seen = new Set<string>()
  if (options.useSystemAccount) {
    layouts.push(systemLayout(base, options.systemHome ?? homedir(), options.configSubdir, options.systemProfile, options.platform))
    seen.add(SYSTEM_ACCOUNT_ID)
  }
  // Declared keys are reserved before any key is assigned, so an automatic key
  // can never collide with one a later entry spells out.
  const declared = options.accounts.map(profile => profile.id.trim())
  for (const id of declared) {
    if (id.length === 0) continue
    if (!ACCOUNT_ID_PATTERN.test(id)) throw new Error(`acp-account-pool: account id "${id}" must be 1-64 characters of A-Z a-z 0-9 . _ -`)
    if (seen.has(id)) throw new Error(`acp-account-pool: duplicate account id "${id}"`)
    seen.add(id)
  }
  const poolRoot = join(base, POOL_DIR)
  let nextAuto = 0
  for (const [index, profile] of options.accounts.entries()) {
    const declaredId = declared[index] ?? ''
    const named = { ...profile, displayName: accountRemark(profile.displayName) }
    if (declaredId.length > 0) {
      layouts.push(profileLayout(declaredId, named, poolRoot, options.configSubdir))
      continue
    }
    let assigned: string
    do {
      nextAuto += 1
      if (nextAuto > 10_000) throw new Error('acp-account-pool: no free account directory key')
      assigned = `${AUTO_ACCOUNT_PREFIX}-${nextAuto}`
    } while (seen.has(assigned) || existsSync(join(poolRoot, assigned)))
    seen.add(assigned)
    layouts.push(profileLayout(assigned, named, poolRoot, options.configSubdir))
  }
  return layouts
}

function defaultHome(): string {
  const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(dshHome, 'storages', 'acp-accounts')
}

function systemLayout(
  base: string,
  systemHome: string,
  configSubdir: string,
  profile?: PoolSystemProfile,
  platform: NodeJS.Platform = process.platform,
): PoolAccountLayout {
  const configDir = join(base, configSubdir)
  return {
    id: SYSTEM_ACCOUNT_ID,
    label: systemAccountLabel(platform),
    root: undefined,
    declaredHome: '',
    homeDir: systemHome,
    configDir,
    workspace: join(configDir, 'workspace'),
    env: { ...(profile?.env ?? {}) },
    contextWindow: positiveWindow(profile?.contextWindow),
    visibleModels: accountVisibleModels(profile?.visibleModels),
    priority: accountPriority(profile?.priority),
    weight: accountWeight(profile?.weight),
    enabled: true,
    system: true,
  }
}

function profileLayout(id: string, profile: PoolAccountProfile, poolRoot: string, configSubdir: string): PoolAccountLayout {
  const declared = profile.home.trim()
  const root = declared.length > 0 ? declared : join(poolRoot, id)
  const configDir = join(root, configSubdir)
  return {
    id,
    label: profile.displayName,
    root,
    declaredHome: declared,
    homeDir: join(root, 'home'),
    configDir,
    workspace: join(configDir, 'workspace'),
    env: { ...profile.env },
    contextWindow: positiveWindow(profile.contextWindow),
    visibleModels: accountVisibleModels(profile.visibleModels),
    priority: accountPriority(profile.priority),
    weight: accountWeight(profile.weight),
    enabled: profile.enabled,
    system: false,
  }
}

/**
 * Create one account's directories.
 * @param layout - resolved account layout.
 */
export function ensureLayout(layout: PoolAccountLayout): void {
  mkdirSync(layout.configDir, { recursive: true })
  mkdirSync(layout.workspace, { recursive: true })
  if (!layout.system) mkdirSync(layout.homeDir, { recursive: true })
}

/**
 * Create the empty-password login keychain of one sandboxed account.
 *
 * Without this file an isolated `$HOME` makes every CLI keychain call fail or
 * raise a system prompt, which is why a second login is otherwise impossible.
 * `HOME` is scoped to the sandbox for every `security` invocation so macOS
 * Security.framework never rewrites the machine user's keychain search list.
 * @param layout - resolved account layout.
 * @param run - helper command runner.
 * @param platform - target platform, injectable for tests.
 * @returns true when a new keychain had to be created.
 * @throws when the keychain could not be created.
 */
export async function ensureLoginKeychain(
  layout: PoolAccountLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (layout.system || platform !== 'darwin') return false
  const dir = join(layout.homeDir, 'Library', 'Keychains')
  const path = join(dir, 'login.keychain-db')
  if (existsSync(path)) return false
  mkdirSync(dir, { recursive: true })
  const env: NodeJS.ProcessEnv = { HOME: layout.homeDir }
  const created = await run(['security', 'create-keychain', '-p', '', path], 20_000, env)
  if (created.code !== 0) {
    throw new Error(`acp-account-pool: could not create the isolated keychain for account "${layout.id}": ${created.stderr.trim() || `exit ${created.code}`}`)
  }
  // No `-t` means the keychain never auto-locks, so a later token refresh
  // inside a long session does not start prompting.
  await run(['security', 'set-keychain-settings', path], 20_000, env)
  return true
}

/**
 * Unlock an existing empty-password sandbox keychain after a host reboot.
 * Non-login keychains start locked on a new macOS boot; unlocking with `-p ''`
 * restores non-interactive access before a login or refresh check.
 * @param layout - resolved account layout.
 * @param run - helper command runner.
 * @param platform - target platform, injectable for tests.
 */
export async function unlockLoginKeychain(
  layout: PoolAccountLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (layout.system || platform !== 'darwin') return
  const path = join(layout.homeDir, 'Library', 'Keychains', 'login.keychain-db')
  if (!existsSync(path)) return
  await run(['security', 'unlock-keychain', '-p', '', path], 10_000, { HOME: layout.homeDir })
}

/**
 * Remove one account's private root.
 * @param layout - resolved account layout.
 * @throws when the root is the system account.
 */
export function removeLayout(layout: PoolAccountLayout): void {
  if (layout.system || layout.root === undefined) throw new Error('acp-account-pool: the machine account has no directory to remove')
  rmSync(layout.root, { recursive: true, force: true })
}

/** One routing decision the pool hands out. */
export interface PoolPick {
  /** Chosen account. */
  layout: PoolAccountLayout
  /** Monotonic sequence number of the pick, for diagnostics. */
  sequence: number
}

/**
 * Priority-first, weighted load-balancing scheduler over the enabled accounts:
 * 1. Strict priority tiers (`priority`, smaller = higher priority: `1` beats `2`).
 * 2. Optional urgency (`urgency(id)`, higher wins) within the winning tier —
 *    used by providers that can tell which account is about to lose credits.
 * 3. Active session ratio (`activeLoad(id) / weight`) within the winning tier.
 * 4. Smooth weighted round-robin (`picks / weight`) with LRU tie-breaking.
 *
 * Urgency only breaks ties among *equal* scores; a score of `0` everywhere is
 * exactly the balanced behavior of step 3 and 4.
 */
export class AccountPool {
  private layouts: PoolAccountLayout[]
  private readonly lastUsed = new Map<string, number>()
  private readonly picks = new Map<string, number>()
  private sequence = 0

  /** @param layouts - initial layouts, in configured order. */
  constructor(layouts: readonly PoolAccountLayout[]) {
    this.layouts = [...layouts]
  }

  /**
   * Replace the layout list, keeping recency and weighted pick counts of surviving keys.
   * @param layouts - new layouts, in configured order.
   */
  sync(layouts: readonly PoolAccountLayout[]): void {
    const live = new Set(layouts.map(layout => layout.id))
    for (const id of [...this.lastUsed.keys()]) if (!live.has(id)) this.lastUsed.delete(id)
    for (const id of [...this.picks.keys()]) if (!live.has(id)) this.picks.delete(id)
    this.layouts = [...layouts]
  }

  /** Layouts in configured order. */
  list(): readonly PoolAccountLayout[] {
    return this.layouts
  }

  /**
   * Find one account.
   * @param id - directory key.
   * @returns the layout, or undefined.
   */
  get(id: string): PoolAccountLayout | undefined {
    return this.layouts.find(layout => layout.id === id)
  }

  /** Enabled accounts in configured order. */
  enabled(): PoolAccountLayout[] {
    return this.layouts.filter(layout => layout.enabled)
  }

  /**
   * Pick the next enabled account honoring priority tiers, optional urgency,
   * active load ratio, proportional weights, and LRU tie-breaking.
   * @param exclude - keys to skip, such as an account whose process just failed.
   * @param activeLoad - optional live session count per account id.
   * @param urgency - optional per-account score; the higher score wins inside
   * the winning priority tier. When omitted (or all scores are equal) the
   * balanced load logic decides.
   * @returns the pick, or undefined when every account is disabled or excluded.
   */
  pick(
    exclude: ReadonlySet<string> = new Set(),
    activeLoad?: (id: string) => number,
    urgency?: (id: string) => number,
  ): PoolPick | undefined {
    const candidates = this.enabled().filter(layout => !exclude.has(layout.id))
    if (candidates.length === 0) return undefined
    let minPriority = candidates[0]!.priority
    for (const layout of candidates) {
      if (layout.priority < minPriority) minPriority = layout.priority
    }
    const tier = candidates.filter(layout => layout.priority === minPriority)
    let best = tier[0]!
    const urgencyScore = (layout: PoolAccountLayout): number => {
      if (urgency === undefined) return 0
      const score = urgency(layout.id)
      return Number.isFinite(score) ? score : 0
    }
    const activeScore = (layout: PoolAccountLayout): number =>
      activeLoad === undefined ? 0 : activeLoad(layout.id) / layout.weight
    const pickScore = (layout: PoolAccountLayout): number =>
      (this.picks.get(layout.id) ?? 0) / layout.weight

    for (let i = 1; i < tier.length; i += 1) {
      const candidate = tier[i]!
      const candUrgency = urgencyScore(candidate)
      const bestUrgency = urgencyScore(best)
      if (Math.abs(candUrgency - bestUrgency) > 1e-9) {
        if (candUrgency > bestUrgency) best = candidate
        continue
      }
      const candActive = activeScore(candidate)
      const bestActive = activeScore(best)
      if (Math.abs(candActive - bestActive) > 1e-9) {
        if (candActive < bestActive) best = candidate
        continue
      }
      const candPick = pickScore(candidate)
      const bestPick = pickScore(best)
      if (Math.abs(candPick - bestPick) > 1e-9) {
        if (candPick < bestPick) best = candidate
        continue
      }
      if ((this.lastUsed.get(candidate.id) ?? 0) < (this.lastUsed.get(best.id) ?? 0)) {
        best = candidate
      }
    }
    this.sequence += 1
    this.picks.set(best.id, (this.picks.get(best.id) ?? 0) + 1)
    this.lastUsed.set(best.id, this.sequence)
    return { layout: best, sequence: this.sequence }
  }

  /**
   * Record that an account served a step, refreshing its recency timestamp.
   * @param id - directory key.
   */
  markUsed(id: string): void {
    this.sequence += 1
    this.lastUsed.set(id, this.sequence)
  }
}

/**
 * Directory names that already exist under the pool root, so an automatic key
 * never claims a directory that still holds a login.
 * @param home - plugin home.
 * @returns the names, or an empty list when the root does not exist yet.
 */
export function existingAccountDirs(home: string): string[] {
  const root = join(home, POOL_DIR)
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}
