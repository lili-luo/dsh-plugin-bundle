/**
 * Account-level Qoder credits and plan quota reader.
 *
 * Qoder CLI 1.2.4 exposes account quota (plan tier, expiration, plan credits,
 * add-on credits, and org resource packages) through its official interactive
 * `/usage` command, while encrypting local auth and HTTP quota payloads with
 * its internal runtime. This module invokes the user's installed `qoder` /
 * `qodercn` CLI in an isolated scratch workspace inside a POSIX PTY, sends
 * `/usage`, parses the structured table printed by Qoder CLI, and terminates
 * the process cleanly.
 *
 * Caching and anti-spam guardrails:
 * - 120-second in-memory TTL cache per account;
 * - atomic disk persistence (`credits-cache.json`) keyed by `localCredsSignature`
 *   so restarts show the last known balance immediately without blocking;
 * - single-flight deduplication per account so concurrent pill/settings reads
 *   never spawn duplicate CLI processes;
 * - all errors carry fixed diagnostic messages and never leak credentials.
 * @module dsh-llm-qoder-acp/credits
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountAuthSignature, childEnvironment } from './preflight.ts'
import { withSiteEnvironment, type QoderSite } from './site.ts'
import { removeProjectTranscriptDir, resolveProjectTranscriptDir } from './usage.ts'

/** Successful quota reads stay fresh for 2 minutes unless `force: true` is requested. */
export const CREDITS_CACHE_MS = 120_000
/** Minimum interval before post-turn spending invalidates a fresh credits snapshot. */
export const CREDITS_MIN_REFRESH_AFTER_SPEND_MS = 30_000
/** Hard ceiling for one PTY `/usage` probe before force termination. */
export const CREDITS_TIMEOUT_MS = 22_000

/** One credit pool reported by Qoder `/usage`. */
export interface QoderCreditGroup {
  kind: 'plan' | 'addon' | 'org'
  name: string
  used: number
  total: number
  remaining: number
  unit: string
}

/** Parsed summary from Qoder CLI `/usage`. */
export interface QoderCreditsSummary {
  planName: string
  expiresAt?: string
  remaining: number
  total: number
  used: number
  groups: QoderCreditGroup[]
}

/** Successful `QoderCreditsReader.read()` snapshot. */
export interface QoderCreditsSnapshotOk {
  status: 'ok'
  updatedAt: string
  accountId: string
  accountLabel: string
  planName: string
  expiresAt?: string
  remaining: number
  total: number
  used: number
  groups: QoderCreditGroup[]
  cached?: boolean
}

/** Failed `QoderCreditsReader.read()` snapshot; preserves previous numbers when known. */
export interface QoderCreditsSnapshotError {
  status: 'error'
  updatedAt: string
  accountId: string
  accountLabel: string
  error: string
  planName?: string
  expiresAt?: string
  remaining?: number
  total?: number
  used?: number
  groups: QoderCreditGroup[]
}

/** Snapshot returned by `QoderCreditsReader.read()`; never rejects. */
export type QoderCreditsSnapshot = QoderCreditsSnapshotOk | QoderCreditsSnapshotError

/** Account descriptor handed to {@link QoderCreditsReader.read}. */
export interface CreditsReadTarget {
  accountId: string
  accountLabel: string
  site: QoderSite
  binary: string
  qoderConfigDir: string
  envOverlay?: NodeJS.ProcessEnv | undefined
  /** Reusable empty scratch workspace directory (avoids churning `/tmp` slugs). */
  probeDir?: string | undefined
}

/** Injectable probe function returning the raw text printed by Qoder CLI `/usage`. */
export type CreditsProbe = (target: CreditsReadTarget, timeoutMs: number, signal?: AbortSignal) => Promise<string>

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]/g

/**
 * Strip ANSI escape sequences and normalize line endings.
 * @param text - raw terminal stream.
 * @returns plain UTF-8 lines.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function parseFormattedNumber(raw: string): number | undefined {
  const cleaned = raw.replace(/,/g, '').trim()
  if (cleaned.length === 0) return undefined
  const value = Number(cleaned)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function parseUsedTotal(raw: string): { used: number; total: number; remaining: number } | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /^N\/A$/i.test(trimmed)) return undefined
  const match = /^([\d,.]+)\s*\/\s*([\d,.]+)/.exec(trimmed)
  if (match === null) return undefined
  const used = parseFormattedNumber(match[1] as string)
  const total = parseFormattedNumber(match[2] as string)
  if (used === undefined || total === undefined) return undefined
  return { used, total, remaining: Math.max(0, total - used) }
}

function normalizeExpiryText(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /^N\/A$/i.test(trimmed)) return undefined
  const parsed = Date.parse(trimmed)
  if (Number.isFinite(parsed)) {
    try { return new Date(parsed).toISOString() } catch { /* fall through */ }
  }
  return trimmed
}

/**
 * Parse the official Qoder CLI `/usage` dialog screen into structured credits
 * and plan fields. Handles both `Qoder Plan` (Intl) and `QoderCN Plan` (CN),
 * comma-formatted numbers, and optional add-on / org resource packages.
 * @param raw - raw terminal output captured from `/usage`.
 * @returns structured quota summary.
 * @throws when the account is signed out, enterprise-only, or unreadable.
 */
export function parseUsageScreen(raw: string): QoderCreditsSummary {
  const clean = stripAnsi(raw)

  if (/Account:\s*Not logged in|Please sign in|Authentication required|未登录/i.test(clean)
    && !/Plan Credits Used\s*:/i.test(clean)) {
    throw new Error('Qoder 账号未登录，请先在设置页点击「登录」完成授权')
  }
  if (/企业用量|enterprise usage/i.test(clean) && !/Plan Credits Used\s*:/i.test(clean)) {
    throw new Error('企业版账号暂不支持 CLI 额度查询，请前往企业控制台查看')
  }
  if (/用量信息暂时不可用|Usage information is temporarily unavailable/i.test(clean)) {
    throw new Error('Qoder 服务端暂时未返回用量信息，请稍后重试')
  }

  let planName: string | undefined
  let expiresAt: string | undefined
  let planPair: { used: number; total: number; remaining: number } | undefined
  let addonPair: { used: number; total: number; remaining: number } | undefined
  let orgPair: { used: number; total: number; remaining: number } | undefined
  let availableFallback: number | undefined

  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue

    const planMatch = /(?:Qoder(?:CN)?)\s+Plan\s*:\s*(.+)$/i.exec(line)
    if (planMatch?.[1]) {
      const candidate = planMatch[1].trim()
      if (candidate.length > 0 && !/^N\/A$/i.test(candidate)) planName = candidate
      continue
    }

    const expMatch = /Plan\s+Expires\s+At\s*:\s*(.+)$/i.exec(line)
    if (expMatch?.[1]) {
      expiresAt = normalizeExpiryText(expMatch[1])
      continue
    }

    const planCreditsMatch = /Plan\s+Credits\s+Used\s*:\s*(.+)$/i.exec(line)
    if (planCreditsMatch?.[1]) {
      planPair = parseUsedTotal(planCreditsMatch[1])
      continue
    }

    const addonMatch = /Add-?on\s+Credits\s+Used\s*:\s*(.+)$/i.exec(line)
    if (addonMatch?.[1]) {
      addonPair = parseUsedTotal(addonMatch[1])
      continue
    }

    const orgMatch = /Org\s+Resource\s+Package\s*:\s*(.+)$/i.exec(line)
    if (orgMatch?.[1]) {
      orgPair = parseUsedTotal(orgMatch[1])
      continue
    }

    const availMatch = /Available\s+Credits\s*:\s*([\d,.]+)/i.exec(line)
    if (availMatch?.[1]) {
      availableFallback = parseFormattedNumber(availMatch[1])
    }
  }

  const groups: QoderCreditGroup[] = []
  if (planPair !== undefined) {
    groups.push({ kind: 'plan', name: '套餐积分', ...planPair, unit: 'credits' })
  }
  if (addonPair !== undefined) {
    groups.push({ kind: 'addon', name: '附加包积分', ...addonPair, unit: 'credits' })
  }
  if (orgPair !== undefined) {
    groups.push({ kind: 'org', name: '团队资源包', ...orgPair, unit: 'credits' })
  }

  if (groups.length === 0 && availableFallback === undefined) {
    const errorLine = clean.split('\n').map(l => l.trim()).find(l => /^Error\s*:/i.test(l))
    throw new Error(errorLine ?? '未能从 Qoder CLI `/usage` 解析到积分额度，请稍后点击刷新重试')
  }

  const remaining = groups.length > 0
    ? groups.reduce((sum, group) => sum + group.remaining, 0)
    : (availableFallback ?? 0)
  const total = groups.length > 0
    ? groups.reduce((sum, group) => sum + group.total, 0)
    : remaining
  const used = groups.length > 0
    ? groups.reduce((sum, group) => sum + group.used, 0)
    : 0

  return {
    planName: planName ?? 'Free',
    ...expiresAt !== undefined ? { expiresAt } : {},
    remaining,
    total,
    used,
    groups,
  }
}

/**
 * Self-contained Python 3 POSIX PTY driver that runs Qoder CLI's official
 * `/usage` command, exits immediately once the quota table settles, and cleans
 * up its child process on timeout.
 */
const PYTHON_PTY_USAGE_SCRIPT = `
# dsh-qoder-quota-probe
import os, pty, re, select, signal, subprocess, sys, time

binary = sys.argv[1]
timeout_s = float(sys.argv[2])
master, slave = pty.openpty()
env = dict(os.environ)
env["TERM"] = "xterm-256color"
env["COLUMNS"] = "120"
env["LINES"] = "40"

proc = subprocess.Popen(
    [binary, "--setting-sources", "local"],
    stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True,
    start_new_session=True,
)
os.close(slave)

ansi = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b[()][A-Z0-9]|\\x1b[=>]")
buf = bytearray()
t0 = time.monotonic()
stage = 0
stage_t = t0
done_t = None

def clean_text():
    return ansi.sub("", buf.decode("utf-8", "ignore")).replace("\\r", "\\n")

try:
    while time.monotonic() - t0 < timeout_s:
        r, _, _ = select.select([master], [], [], 0.15)
        if r:
            try:
                chunk = os.read(master, 65536)
                if not chunk:
                    break
                buf.extend(chunk)
            except OSError:
                break
        if proc.poll() is not None:
            break
        text = clean_text()
        now = time.monotonic()
        if stage == 0 and "Trust folder" in text:
            os.write(master, b"\\r")
            stage = 1
            stage_t = now
        elif stage in (0, 1) and ("Type your message" in text or "Ask anything" in text) and (now - stage_t > 0.35 or now - t0 > 5.0):
            os.write(master, b"/usage\\r")
            stage = 2
            stage_t = now
        elif stage == 2:
            settled = (
                "Total Code Changes:" in text
                or "Org Resource Package:" in text
                or "用量信息暂时不可用" in text
                or "企业用量" in text
                or ("Error:" in text and now - stage_t > 1.0)
            )
            if settled:
                if done_t is None:
                    done_t = now
                elif now - done_t >= 0.25:
                    os.write(master, b"\\x1b\\x03\\x03")
                    break
            elif now - stage_t > max(6.0, timeout_s - 6.0):
                os.write(master, b"\\x1b\\x03\\x03")
                break
finally:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    try:
        proc.wait(timeout=1.5)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            pass
    try:
        os.close(master)
    except Exception:
        pass

sys.stdout.write(clean_text())
`

/**
 * Default POSIX PTY probe running `<binary> --setting-sources local` + `/usage`.
 * Reuses `target.probeDir` when provided so Qoder does not accumulate transient
 * trusted-folder entries, and cleans both logical and `realpathSync` project
 * transcript directories on exit.
 * @param target - account binary, config dir, and environment overlay.
 * @param timeoutMs - hard timeout in milliseconds.
 * @param signal - optional abort signal terminating the child immediately.
 * @returns captured plain text of the `/usage` screen.
 */
export async function probeCliUsageScreen(
  target: CreditsReadTarget,
  timeoutMs = CREDITS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  if (process.platform === 'win32') {
    throw new Error('Windows 暂不支持自动读取 Qoder 交互式 `/usage` 额度（仍可正常查看本会话消耗）')
  }
  if (signal?.aborted === true) {
    throw new Error('Qoder 额度查询已取消')
  }
  const ephemeral = target.probeDir === undefined || target.probeDir.trim().length === 0
  const workspace = ephemeral
    ? mkdtempSync(join(tmpdir(), 'dsh-qoder-quota-'))
    : target.probeDir as string
  if (!ephemeral) mkdirSync(workspace, { recursive: true })
  const logicalTranscriptDir = resolveProjectTranscriptDir(target.qoderConfigDir, workspace)
  let canonicalTranscriptDir = logicalTranscriptDir
  try {
    const resolved = realpathSync(workspace)
    if (resolved !== workspace) {
      canonicalTranscriptDir = resolveProjectTranscriptDir(target.qoderConfigDir, resolved)
    }
  } catch { /* keep logicalTranscriptDir */ }
  const envOverrides = withSiteEnvironment(
    childEnvironment(target.site, toStringRecord(target.envOverlay)),
    target.site,
  )
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const timeoutSec = Math.max(8, Math.ceil(timeoutMs / 1000))
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn('python3', ['-c', PYTHON_PTY_USAGE_SCRIPT, target.binary, String(timeoutSec)], {
        cwd: workspace,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      }
      const terminateChild = (): void => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        const force = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }, 500)
        force.unref?.()
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        terminateChild()
        reject(new Error('Qoder 额度查询已取消'))
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        terminateChild()
        reject(new Error('读取 Qoder 账号额度超时，请稍后重试'))
      }, timeoutMs + 3_000)
      timer.unref?.()
      child.stdout.on('data', (chunk: Buffer | string) => {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer | string) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      })
      child.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) return
        settled = true
        cleanup()
        if (error.code === 'ENOENT') {
          reject(new Error('宿主机缺少 python3，无法自动读取 Qoder 交互式 `/usage` 额度'))
        } else {
          reject(new Error(`读取 Qoder 账号额度失败：${error.message}`))
        }
      })
      child.on('close', () => {
        if (settled) return
        settled = true
        cleanup()
        if (stdout.trim().length === 0 && stderr.trim().length > 0) {
          reject(new Error(`读取 Qoder 账号额度失败：${stderr.trim().slice(0, 200)}`))
          return
        }
        resolve(stdout)
      })
    })
  } finally {
    if (ephemeral) rmSync(workspace, { recursive: true, force: true })
    removeProjectTranscriptDir(logicalTranscriptDir)
    if (canonicalTranscriptDir !== logicalTranscriptDir) {
      removeProjectTranscriptDir(canonicalTranscriptDir)
    }
  }
}

function toStringRecord(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  if (env === undefined) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

interface PersistedCreditEntry {
  sig: string
  fetchedAtMs: number
  snapshot: QoderCreditsSnapshotOk
}

/**
 * Per-account cached credits reader with atomic disk persistence and
 * single-flight deduplication.
 */
export class QoderCreditsReader {
  private readonly cache = new Map<string, PersistedCreditEntry>()
  private readonly staleIds = new Set<string>()
  private readonly inFlight = new Map<string, Promise<QoderCreditsSnapshot>>()
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  /**
   * @param cachePath - path to `<configDir>/credits-cache.json`.
   * @param probe - injectable PTY `/usage` reader (defaults to {@link probeCliUsageScreen}).
   * @param now - injectable clock for deterministic tests.
   * @param cacheMs - cache TTL in milliseconds.
   */
  constructor(
    private readonly cachePath: string,
    private readonly probe: CreditsProbe = probeCliUsageScreen,
    private readonly now: () => number = () => Date.now(),
    private readonly cacheMs: number = CREDITS_CACHE_MS,
  ) {
    this.loadDiskCache()
  }

  /** Abort every in-flight PTY `/usage` probe (called during runtime dispose). */
  dispose(): void {
    this.disposed = true
    for (const controller of this.activeControllers) {
      try { controller.abort() } catch { /* ignore */ }
    }
    this.activeControllers.clear()
  }

  /**
   * Mark one account's cached credits stale after spending credits so the next
   * poll refreshes it (rate-limited to avoid thrashing on rapid turns).
   * @param accountId - pool account id.
   */
  markStaleAfterSpend(accountId: string): void {
    const existing = this.cache.get(accountId)
    if (existing === undefined) return
    if (this.now() - existing.fetchedAtMs >= CREDITS_MIN_REFRESH_AFTER_SPEND_MS) {
      this.staleIds.add(accountId)
    }
  }

  /** Drop cached credits for one account (e.g. after re-login or sign-out). */
  invalidate(accountId: string): void {
    this.staleIds.delete(accountId)
    if (this.cache.delete(accountId)) this.saveDiskCache()
  }

  /**
   * Read one account's credits snapshot. Never rejects; returns a cached
   * snapshot within TTL unless `force: true` or the credential signature changed.
   * @param target - account descriptor.
   * @param options - `force: true` bypasses TTL cache.
   * @returns ok or error snapshot (preserving last known balance on error).
   */
  async read(target: CreditsReadTarget, options?: { force?: boolean }): Promise<QoderCreditsSnapshot> {
    if (this.disposed) {
      return {
        status: 'error',
        updatedAt: new Date(this.now()).toISOString(),
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        error: 'Qoder provider was disposed',
        groups: [],
      }
    }
    const force = options?.force === true
    const envRecord = toStringRecord(target.envOverlay)
    const sig = accountAuthSignature(target.qoderConfigDir, target.site, envRecord)
    const cached = this.cache.get(target.accountId)
    const sigMatches = cached !== undefined && cached.sig === sig && sig.length > 0
    if (!force && sigMatches && !this.staleIds.has(target.accountId) && (this.now() - cached.fetchedAtMs) < this.cacheMs) {
      return { ...cached.snapshot, accountLabel: target.accountLabel, cached: true }
    }
    const running = this.inFlight.get(target.accountId)
    if (running !== undefined) return running

    const task = this.fetchFresh(target, sig, envRecord, sigMatches ? cached.snapshot : undefined)
    this.inFlight.set(target.accountId, task)
    try {
      return await task
    } finally {
      if (this.inFlight.get(target.accountId) === task) this.inFlight.delete(target.accountId)
    }
  }

  private async fetchFresh(
    target: CreditsReadTarget,
    sig: string,
    envRecord: Record<string, string>,
    previous: QoderCreditsSnapshotOk | undefined,
  ): Promise<QoderCreditsSnapshot> {
    const updatedAt = new Date(this.now()).toISOString()
    const controller = new AbortController()
    this.activeControllers.add(controller)
    try {
      const raw = await this.probe(target, CREDITS_TIMEOUT_MS, controller.signal)
      const parsed = parseUsageScreen(raw)
      const snapshot: QoderCreditsSnapshotOk = {
        status: 'ok',
        updatedAt,
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        planName: parsed.planName,
        ...parsed.expiresAt !== undefined ? { expiresAt: parsed.expiresAt } : {},
        remaining: parsed.remaining,
        total: parsed.total,
        used: parsed.used,
        groups: parsed.groups,
        cached: false,
      }
      const latestSig = accountAuthSignature(target.qoderConfigDir, target.site, envRecord) || sig
      this.staleIds.delete(target.accountId)
      if (latestSig.length > 0 && !this.disposed) {
        this.cache.set(target.accountId, { sig: latestSig, fetchedAtMs: this.now(), snapshot })
        this.saveDiskCache()
      }
      return snapshot
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        status: 'error',
        updatedAt,
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        error: message,
        ...previous !== undefined ? {
          planName: previous.planName,
          ...previous.expiresAt !== undefined ? { expiresAt: previous.expiresAt } : {},
          remaining: previous.remaining,
          total: previous.total,
          used: previous.used,
        } : {},
        groups: previous?.groups ?? [],
      }
    } finally {
      this.activeControllers.delete(controller)
    }
  }

  private loadDiskCache(): void {
    if (this.cachePath.length === 0) return
    try {
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as unknown
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
      const entries = (raw as { entries?: unknown }).entries
      if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return
      for (const [accountId, value] of Object.entries(entries as Record<string, unknown>)) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
        const entry = value as Partial<PersistedCreditEntry>
        if (typeof entry.sig !== 'string' || entry.sig.length === 0) continue
        if (typeof entry.fetchedAtMs !== 'number' || !Number.isFinite(entry.fetchedAtMs)) continue
        if (entry.snapshot === undefined || entry.snapshot.status !== 'ok') continue
        this.cache.set(accountId, entry as PersistedCreditEntry)
      }
    } catch {
      // Cache is optional and rebuilt on demand.
    }
  }

  private saveDiskCache(): void {
    if (this.cachePath.length === 0) return
    try {
      const entries: Record<string, PersistedCreditEntry> = {}
      for (const [id, entry] of this.cache.entries()) entries[id] = entry
      const tmp = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
      renameSync(tmp, this.cachePath)
    } catch {
      // Non-fatal: in-memory cache still serves requests.
    }
  }
}
