/**
 * Startup preparation: locate the local Qoder CLI (`qodercn`/`qoderclicn` on
 * China, `qoder`/`qodercli` on international), lay out the DSH workspace root
 * used by ACP sessions, and build a leak-free child environment.
 *
 * Qoder multi-account isolation relies on two native mechanisms:
 * - per-account config root (`QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR`) holding
 *   `qoder_oauth_creds.json` (keyed by region `cn`/`global`);
 * - plain-file credential storage (`QODERCN_FORCE_FILE_STORAGE` /
 *   `QODER_FORCE_FILE_STORAGE` = `true`) so headless workers never touch a
 *   locked OS keychain.
 *
 * Ambient credentials (PAT, Service Account key, job tokens, OAuth/config
 * overrides) and lazy-MCP flags (`QODER_MCP_LAZY`) are tombstoned so the host
 * process never leaks another login into an account sandbox. Users may still
 * set PAT/SAK explicitly through `extraEnv` or an account's `env`.
 * @module dsh-llm-qoder-acp/preflight
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, win32 } from 'node:path'
import { siteProfile, type QoderSite } from './site.ts'

/** Output of one finished helper command. */
export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs one helper command to completion, optionally with an environment overlay. */
export type CommandRunner = (argv: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<CommandOutput>

/** Platform and environment overrides for deterministic binary and argv resolution. */
export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform | undefined
  env?: Readonly<NodeJS.ProcessEnv> | undefined
  home?: string | undefined
  exists?: ((path: string) => boolean) | undefined
  execPath?: string | undefined
  readFile?: ((path: string) => string) | undefined
}

/** Proxy environment variables inspected by `validateAccountEnv`. */
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'] as const

/** Loopback hosts that must bypass any HTTP/SOCKS proxy for the local MCP bridge. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const

/** Credential and lazy-loading keys that ambient parent processes must never leak. */
const CHILD_ENV_FORBIDDEN_AMBIENT = [
  'QODER_PERSONAL_ACCESS_TOKEN',
  'QODERCN_PERSONAL_ACCESS_TOKEN',
  'QODER_SERVICE_ACCOUNT_KEY',
  'QODERCN_SERVICE_ACCOUNT_KEY',
  'QODER_PAT',
  'QODERCN_PAT',
  'QODER_JOB_TOKEN',
  'QODERCN_JOB_TOKEN',
  'QODER_MCP_LAZY',
  'QODERCN_MCP_LAZY',
] as const

/**
 * Expand one binary basename into the candidate filenames checked in a
 * directory. The bare name always comes first (contract order); Windows also
 * checks `.cmd` npm/entry shims and `.exe` executables.
 */
function binaryFilenames(bin: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [bin]
  const lower = bin.toLowerCase()
  if (lower.endsWith('.cmd') || lower.endsWith('.exe') || lower.endsWith('.bat')) return [bin]
  return [bin, `${bin}.exe`, `${bin}.bat`, `${bin}.cmd`]
}

/**
 * Locate the Qoder CLI executable for `site`.
 *
 * Scan order:
 * 1. Explicit `configured` path (must be absolute and exist).
 * 2. `<home>/<entrySubdir>/<bin>` (official installer entry shims).
 * 3. Every directory on `PATH`.
 * 4. POSIX extras (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.npm-global/bin`),
 *    or on Windows `execDir`, `%APPDATA%\npm`, and `%LOCALAPPDATA%\Programs\...`.
 * @param site - Qoder site (`cn` or `intl`).
 * @param configured - configured absolute path, or empty.
 * @param options - optional platform, env, home, and existence check overrides.
 * @returns the resolved executable path.
 */
export function resolveQoderBinary(site: QoderSite, configured: string, options: ResolveBinaryOptions = {}): string {
  const profile = siteProfile(site)
  const exists = options.exists ?? existsSync
  const platform = options.platform ?? process.platform
  if (configured.trim().length > 0) {
    const absolute = platform === 'win32' ? (isAbsolute(configured) || win32.isAbsolute(configured)) : isAbsolute(configured)
    if (!absolute) throw new Error(`qoder-acp: command must be an absolute path, got ${configured}`)
    if (!exists(configured)) throw new Error(`qoder-acp: configured Qoder binary not found at ${configured} (配置的 Qoder 路径不存在)`)
    return configured
  }

  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const candidates: string[] = []
  const addFromDir = (dir: string): void => {
    for (const bin of profile.binaryNames) {
      for (const file of binaryFilenames(bin, platform)) candidates.push(join(dir, file))
    }
  }

  addFromDir(join(home, profile.entrySubdir))

  const pathValue = env.PATH ?? (platform === 'win32' ? env.Path : undefined) ?? ''
  const pathDelimiter = platform === 'win32' ? ';' : delimiter
  for (const rawDir of pathValue.split(pathDelimiter)) {
    const dir = rawDir.trim()
    if (dir.length > 0) addFromDir(dir)
  }

  if (platform === 'win32') {
    const execDir = dirname(options.execPath ?? process.execPath)
    addFromDir(execDir)
    const appData = env.APPDATA && env.APPDATA.length > 0 ? env.APPDATA : join(home, 'AppData', 'Roaming')
    addFromDir(join(appData, 'npm'))
    const localAppData = env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
      ? env.LOCALAPPDATA
      : join(home, 'AppData', 'Local')
    const programRoots = site === 'intl'
      ? ['Qoder', 'qoder', 'Qoder CLI', 'Programs']
      : ['Qoder CN', 'QoderCN', 'qoder-cn', 'Qoder', 'Programs']
    for (const label of programRoots) {
      const base = label === 'Programs'
        ? join(localAppData, 'Programs')
        : join(localAppData, 'Programs', label)
      for (const bin of profile.binaryNames) {
        for (const file of binaryFilenames(bin, platform)) {
          candidates.push(join(base, file))
          candidates.push(join(base, 'bin', file))
        }
      }
    }
  } else {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.npm-global', 'bin')]) {
      addFromDir(dir)
    }
  }

  const found = candidates.find(candidate => exists(candidate))
  if (found === undefined) {
    throw new Error(
      `qoder-acp: Qoder CLI (${profile.binaryNames.join(' / ')}) was not found for ${profile.displayName} — 未找到 Qoder 命令行程序。${profile.installHint}`,
    )
  }
  return found
}

/**
 * Unwrap Windows `.cmd` / `.bat` npm shims so Node spawns `node.exe` directly
 * without `shell: true` (`EINVAL` on Node 24+).
 * @param argv - command and arguments starting with the resolved Qoder path.
 * @param options - optional platform, environment, and filesystem hooks for tests.
 * @returns an executable argv safe to pass to `subprocess.spawn`.
 */
export function resolveWindowsQoderArgv(argv: readonly string[], options: ResolveBinaryOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const program = argv[0]
  if (platform !== 'win32' || program === undefined) return [...argv]
  const rest = argv.slice(1)
  const lower = program.toLowerCase()
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) return [...argv]
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const read = options.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
  const dir = win32.dirname(program)
  try {
    const script = read(program)
    // Real npm cmd shims use `"%~dp0\node_modules\..."` (no trailing `%` after `dp0`);
    // tolerate `%~dp0%` spellings as well.
    const npmTarget = /"%~?dp0%?[\\/](node_modules[\\/][^"]+)"/i.exec(script)
      ?? /"%~?dp0%?[\\/]?(dist[\\/][^"]+\.(?:m?js|cjs))"/i.exec(script)
    const relativeScript = npmTarget?.[1]
    if (relativeScript !== undefined) {
      const resolvedScript = win32.join(dir, win32.normalize(relativeScript))
      if (exists(resolvedScript)) {
        const siblingNode = win32.join(dir, 'node.exe')
        const nodeExe = exists(siblingNode) ? siblingNode : (options.execPath ?? process.execPath)
        return [nodeExe, resolvedScript, ...rest]
      }
    }
  } catch { /* fall through to cmd.exe */ }
  const comspec = env.ComSpec && env.ComSpec.length > 0 ? env.ComSpec : 'cmd.exe'
  return [comspec, '/d', '/s', '/c', program, ...rest]
}

function resolveDshHome(): string {
  return process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
}

/**
 * Resolve the DSH root for Qoder ACP session workspaces and caches.
 * @param configured - configured absolute directory, or empty.
 * @param cacheDirName - site-scoped directory name (`qoder-acp` or `qoder-intl-acp`).
 * @returns the absolute root directory.
 */
export function resolveConfigDir(configured: string, cacheDirName = 'qoder-acp'): string {
  if (configured.trim().length > 0) {
    if (!isAbsolute(configured)) throw new Error(`qoder-acp: configDir must be an absolute path, got ${configured}`)
    return configured
  }
  return join(resolveDshHome(), 'storages', cacheDirName ?? 'qoder-acp')
}

/**
 * Create the root directory.
 * @param directory - absolute root directory.
 * @returns the same directory.
 */
export function prepareConfigDir(directory: string): string {
  mkdirSync(directory, { recursive: true })
  return directory
}

/**
 * Create the root that holds one temporary working directory per ACP session.
 * @param configDir - absolute root directory.
 * @returns the workspaces root.
 */
export function prepareWorkspacesRoot(configDir: string): string {
  const root = join(configDir, 'workspaces')
  mkdirSync(root, { recursive: true })
  return root
}

/**
 * Create one session's temporary working directory. Built-in Qoder file tools
 * only see this directory; it is deleted when the session closes.
 * @param root - workspaces root.
 * @param tag - conversation tag.
 * @returns the workspace directory.
 */
export function createWorkspace(root: string, tag: string): string {
  const directory = join(root, tag)
  mkdirSync(directory, { recursive: true })
  return directory
}

/**
 * Delete one session's temporary working directory.
 * @param directory - workspace directory.
 */
export function removeWorkspace(directory: string): void {
  rmSync(directory, { recursive: true, force: true })
}

/**
 * Environment entries an ACP process (and the version probe) inherits from the
 * host. Proxy variables and TLS trust anchors are network configuration, not
 * credentials; Qoder credential variables are deliberately absent so they
 * never leak from the host shell into an unrelated account.
 */
export const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'USER',
  'LOGNAME',
  'SHELL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'SYSTEMDRIVE',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'HOMEDRIVE',
  'HOMEPATH',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const

/**
 * Validate an account environment before spawning Qoder.
 * @param env - account `env` or merged extra environment.
 * @param site - Qoder site whose PAT/SAK variable names apply.
 * @returns an actionable error message when invalid, or undefined when valid.
 */
export function validateAccountEnv(env: Readonly<Record<string, string>>, site: QoderSite): string | undefined {
  const profile = siteProfile(site)
  const rawPat = env[profile.patEnv]
  const rawSak = env[profile.sakEnv]
  const pat = typeof rawPat === 'string' ? rawPat.trim() : ''
  const sak = typeof rawSak === 'string' ? rawSak.trim() : ''
  if (pat.length > 0 && sak.length > 0) {
    return `qoder-acp: ${profile.patEnv} 与 ${profile.sakEnv} 互斥，不能同时设置；请只保留其中一种认证方式（Personal Access Token and Service Account Key are mutually exclusive）`
  }
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]
    if (typeof raw !== 'string') continue
    if (raw.trim().toLowerCase().startsWith('socks5h://')) {
      return `qoder-acp: ${key}=${raw.trim()} 无效 — Qoder CLI 不支持 socks5h:// 代理（会抛出 Invalid URL protocol 崩溃），请改用 http:// 代理（Zed #60343）。${PROXY_EXPLAIN_SUFFIX}`
    }
  }
  return undefined
}

const PROXY_EXPLAIN_SUFFIX = 'Qoder CLI does not support socks5h:// proxies; use an http:// proxy URL instead.'

/**
 * Merge `127.0.0.1,localhost,::1` into both `NO_PROXY` and `no_proxy` so the
 * loopback MCP bridge is never routed through an account's proxy. Mutates and
 * returns `env`.
 * @param env - environment map to update.
 * @returns the same map with loopback exclusions merged.
 */
export function ensureLoopbackNoProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const tokens: string[] = []
  const seenLower = new Set<string>()
  for (const raw of [env.NO_PROXY, env.no_proxy]) {
    if (typeof raw !== 'string') continue
    for (const part of raw.split(',')) {
      const item = part.trim()
      if (item.length === 0) continue
      const lower = item.toLowerCase()
      if (seenLower.has(lower)) continue
      seenLower.add(lower)
      tokens.push(item)
    }
  }
  for (const host of LOOPBACK_HOSTS) {
    if (seenLower.has(host.toLowerCase())) continue
    seenLower.add(host.toLowerCase())
    tokens.push(host)
  }
  const merged = tokens.join(',')
  env.NO_PROXY = merged
  env.no_proxy = merged
  return env
}

/**
 * Build the explicit child environment override for `ctx.subprocess`.
 *
 * Ambient keys outside {@link CHILD_ENV_ALLOWLIST} are tombstoned (`undefined`),
 * explicit credential/lazy-MCP keys are always tombstoned first, then
 * `extraEnv` is merged so callers may intentionally set PAT, SAK, proxies, or
 * an account config dir. File credential storage is forced on, lazy MCP
 * loading is forced off, and loopback `NO_PROXY` entries are ensured last.
 * @param site - Qoder site (`cn` or `intl`).
 * @param extraEnv - configured or per-account extra entries.
 * @param base - ambient environment; defaults to `process.env`.
 * @param platform - host platform; defaults to `process.platform`.
 * @returns the merge override.
 */
export function childEnvironment(
  site: QoderSite,
  extraEnv: Readonly<Record<string, string>> = {},
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const profile = siteProfile(site)
  const keep = new Set<string>(CHILD_ENV_ALLOWLIST)
  const keepUpper = new Set<string>(CHILD_ENV_ALLOWLIST.map(key => key.toUpperCase()))
  const override: NodeJS.ProcessEnv = {}

  for (const key of Object.keys(base)) {
    const allowed = platform === 'win32' ? keepUpper.has(key.toUpperCase()) : keep.has(key)
    if (!allowed) override[key] = undefined
  }

  const baseUpper = platform === 'win32'
    ? new Map(Object.entries(base).map(([k, v]) => [k.toUpperCase(), v] as const))
    : undefined
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = base[key] ?? baseUpper?.get(key.toUpperCase())
    if (value !== undefined) override[key] = value
  }

  override.HOME = homedir()
  if (platform === 'win32') override.USERPROFILE = homedir()

  for (const key of CHILD_ENV_FORBIDDEN_AMBIENT) override[key] = undefined

  for (const [key, value] of Object.entries(extraEnv)) {
    override[key] = value
  }

  // Non-negotiable invariants after overlays: file storage on, lazy MCP off,
  // and token-usage telemetry enabled by default (honoring explicit overrides).
  override[profile.forceFileStorageEnv] = 'true'
  if (override[profile.exposeTokenUsageEnv] === undefined) {
    override[profile.exposeTokenUsageEnv] = '1'
  }
  override.QODER_MCP_LAZY = undefined
  override.QODERCN_MCP_LAZY = undefined

  return ensureLoopbackNoProxy(override)
}

/** Non-sensitive local login summary. Never carries access or refresh tokens. */
export interface LocalAccountIdentity {
  email: string
  authMode: 'oauth' | 'pat' | 'sak' | 'none'
  expiresAt?: string
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function normalizeExpiresAt(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : value
    try { return new Date(ms).toISOString() } catch { return undefined }
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim()
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric) && numeric > 1e9) {
      const ms = numeric > 1e12 ? numeric : numeric * 1000
      try { return new Date(ms).toISOString() } catch { return trimmed }
    }
    return trimmed
  }
  return undefined
}

/**
 * Stable signature covering both Qoder 1.2.4's encrypted `.auth/user` store
 * and legacy `qoder_oauth_creds.json`. Returns empty string when neither exists.
 * @param configDir - Qoder global config directory for one account.
 * @returns deterministic `file:mtimeMs:size` signature, or `''`.
 */
export function localCredsSignature(configDir: string): string {
  const parts: string[] = []
  for (const [label, rel] of [['auth', join('.auth', 'user')], ['oauth', 'qoder_oauth_creds.json']] as const) {
    try {
      const st = statSync(join(configDir, rel))
      if (st.isFile() && st.size > 0) parts.push(`${label}:${Math.trunc(st.mtimeMs)}:${st.size}`)
    } catch {
      // Missing credential file.
    }
  }
  return parts.join('|')
}

/**
 * Stable non-secret signature covering explicit PAT/SAK environment entries
 * (hashed so raw secrets are never persisted) as well as local OAuth files.
 * Returns empty string when no credentials are configured.
 * @param configDir - Qoder global config directory for one account.
 * @param site - Qoder site whose PAT/SAK env vars apply.
 * @param env - optional per-account environment overlay.
 * @returns deterministic non-secret credential signature, or `''`.
 */
export function accountAuthSignature(
  configDir: string,
  site: QoderSite,
  env?: Readonly<Record<string, string>>,
): string {
  const profile = siteProfile(site)
  const pat = typeof env?.[profile.patEnv] === 'string' ? (env[profile.patEnv] as string).trim() : ''
  if (pat.length > 0) {
    return `pat:${createHash('sha256').update(pat).digest('hex').slice(0, 16)}`
  }
  const sak = typeof env?.[profile.sakEnv] === 'string' ? (env[profile.sakEnv] as string).trim() : ''
  if (sak.length > 0) {
    return `sak:${createHash('sha256').update(sak).digest('hex').slice(0, 16)}`
  }
  return localCredsSignature(configDir)
}

/**
 * Parse the non-sensitive identity lines printed by `qoder status` / `qodercn status`.
 * Never inspects or returns tokens.
 * @param stdout - stdout from `<binary> status`.
 * @returns parsed local account identity.
 */
export function parseCliStatusIdentity(stdout: string): LocalAccountIdentity {
  if (/^\s*Account\s*:\s*Not logged in\b/im.test(stdout)) {
    return { email: '', authMode: 'none' }
  }
  let email: string | undefined
  let username: string | undefined
  for (const rawLine of stdout.split(/\r?\n/)) {
    const emailMatch = /^\s*Email\s*:\s*(.+?)\s*$/i.exec(rawLine)
    if (emailMatch?.[1]) email = emailMatch[1].trim()
    const userMatch = /^\s*Username\s*:\s*(.+?)\s*$/i.exec(rawLine)
    if (userMatch?.[1]) username = userMatch[1].trim()
  }
  const handle = email ?? username
  if (handle === undefined || handle.length === 0) return { email: '', authMode: 'none' }
  return { email: handle, authMode: 'oauth' }
}

/**
 * Probe the signed-in account identity through `<binary> status`. Required on
 * Qoder CLI 1.2.4 where browser OAuth credentials are stored encrypted in
 * `<configDir>/.auth/user`.
 * @param binary - resolved Qoder executable.
 * @param run - command runner.
 * @param env - optional per-account environment overlay (`QODER*_CONFIG_DIR`, etc.).
 * @returns `{ ok, identity }`, where `ok` is false if the CLI command failed.
 */
export async function readCliAccountIdentity(
  binary: string,
  run: CommandRunner,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; identity: LocalAccountIdentity }> {
  try {
    const result = await run([binary, 'status'], 15_000, env)
    if (result.code !== 0) return { ok: false, identity: { email: '', authMode: 'none' } }
    return { ok: true, identity: parseCliStatusIdentity(result.stdout) }
  } catch {
    return { ok: false, identity: { email: '', authMode: 'none' } }
  }
}

/**
 * Read the identity of one Qoder account without ever reading or exposing
 * `accessToken` or `refreshToken`.
 *
 * Explicit PAT/SAK env entries take precedence over local OAuth files. Legacy
 * plaintext OAuth files (`qoder_oauth_creds.json`) return their profile handle
 * directly; Qoder CLI 1.2.4's encrypted `.auth/user` returns
 * `{ email: '', authMode: 'oauth' }` so callers know an OAuth credential file
 * is present and resolve its email via {@link readCliAccountIdentity}.
 * @param configDir - Qoder global config directory for this account.
 * @param site - Qoder site (`cn` or `intl`).
 * @param env - optional explicit environment overlay (account `env`).
 * @returns the local account identity summary.
 */
export function readLocalAccountIdentity(
  configDir: string,
  site: QoderSite,
  env?: Readonly<Record<string, string>>,
): LocalAccountIdentity {
  const profile = siteProfile(site)
  if (typeof env?.[profile.patEnv] === 'string' && (env[profile.patEnv] as string).trim().length > 0) {
    return { email: 'PAT', authMode: 'pat' }
  }
  if (typeof env?.[profile.sakEnv] === 'string' && (env[profile.sakEnv] as string).trim().length > 0) {
    return { email: 'Service Account', authMode: 'sak' }
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(configDir, 'qoder_oauth_creds.json'), 'utf8'))
  } catch {
    try {
      const st = statSync(join(configDir, '.auth', 'user'))
      if (st.isFile() && st.size > 0) return { email: '', authMode: 'oauth' }
    } catch {
      // Neither qoder_oauth_creds.json nor .auth/user exists.
    }
    return { email: '', authMode: 'none' }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { email: '', authMode: 'none' }
  const accounts = (raw as { accounts?: unknown }).accounts
  if (accounts === null || typeof accounts !== 'object' || Array.isArray(accounts)) return { email: '', authMode: 'none' }
  const entry = (accounts as Record<string, unknown>)[profile.regionKey]
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return { email: '', authMode: 'none' }

  // Read only whitelisted non-sensitive profile fields.
  const emailField = nonEmptyString((entry as Record<string, unknown>).email)
  const userNameField = nonEmptyString((entry as Record<string, unknown>).userName)
  const nickName = nonEmptyString((entry as Record<string, unknown>).nickName)
  const userId = nonEmptyString((entry as Record<string, unknown>).userId)
  const expiresAt = normalizeExpiresAt((entry as Record<string, unknown>).expiresAt)

  const email = emailField ?? userNameField
  if (email === undefined) {
    // No email/userName handle; allow nickName/userId to still name an OAuth login.
    const fallbackLabel = nickName ?? userId
    if (fallbackLabel !== undefined) {
      return { email: fallbackLabel, authMode: 'oauth', ...expiresAt !== undefined ? { expiresAt } : {} }
    }
    return { email: '', authMode: 'none' }
  }
  return { email, authMode: 'oauth', ...expiresAt !== undefined ? { expiresAt } : {} }
}

/**
 * Read the CLI version for diagnostics.
 * @param binary - Qoder executable.
 * @param run - helper command runner.
 * @returns the version text, or `unknown` when the probe exits unsuccessfully.
 */
export async function readVersion(binary: string, run: CommandRunner): Promise<string> {
  try {
    const result = await run([binary, '--version'], 30_000)
    const line = result.stdout.trim().split('\n')[0]?.trim() ?? ''
    return result.code === 0 && line.length > 0 ? line : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Stable signature of an executable path (resolved target path, byte size, and mtime)
 * so catalog caches auto-invalidate when the CLI upgrades.
 * @param binaryPath - resolved binary executable path.
 * @returns deterministic signature string.
 */
export function binarySignature(binaryPath: string): string {
  try {
    const st = statSync(binaryPath)
    return `${binaryPath}:${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return binaryPath
  }
}

/**
 * Reap orphan DSH-spawned Qoder ACP and stdio-bridge processes left with
 * `PPID == 1` (e.g. after an ungraceful host SIGKILL).
 * @param options - optional platform and process-table overrides for unit tests.
 * @returns count of signalled orphan processes.
 */
export function reapOrphanQoderProcesses(options?: {
  platform?: NodeJS.Platform
  listProcesses?: () => string
  killPid?: (pid: number) => void
}): number {
  const platform = options?.platform ?? process.platform
  if (platform === 'win32') return 0
  let output = ''
  try {
    output = options?.listProcesses
      ? options.listProcesses()
      : execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 2_000 })
  } catch {
    return 0
  }
  const killPid = options?.killPid ?? ((pid: number) => { process.kill(pid, 'SIGTERM') })
  let reaped = 0
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const cmd = match[3] ?? ''
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || ppid !== 1) continue
    const isQoderAcp = cmd.includes('--acp') && cmd.includes('mcp__dsh_')
    const isStdioBridge = /dsh-llm-qoder-acp[\\/](?:lib|src)[\\/]mcp-stdio\.m?js/.test(cmd)
    const isQuotaProbe = cmd.includes('dsh-qoder-quota-probe')
    if (!isQoderAcp && !isStdioBridge && !isQuotaProbe) continue
    try {
      killPid(pid)
      reaped += 1
    } catch {
      // Process exited between ps and kill.
    }
  }
  return reaped
}
