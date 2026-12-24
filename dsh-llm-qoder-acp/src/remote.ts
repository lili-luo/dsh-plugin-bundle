/**
 * Typert Remote service `qoderAcp` / `qoderIntlAcp`: provider status, per-session
 * usage and queue indicator, warmup, live configuration, and headless OAuth
 * device-authorization login for isolated multi-account Qoder sandboxes.
 * @module dsh-llm-qoder-acp/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor, TypertCodec } from '@deepseek-ai/dsh-typert-protocol'
import { asEffort, asMcpTransport, type SystemProfile } from './config.ts'
import { normalizeCheckinConfig, type CheckinConfig, type CheckinCredential, type QoderCheckinService } from './checkin.ts'
import { buildLayouts, type PoolAccountProfile } from './acp-account-pool.ts'
import type { QoderCreditsSnapshot } from './credits.ts'
import type { BrowserLoginPoll, BrowserLoginStart, CreditsQuery, LiveOverrides, QoderRuntime, RuntimeStatus, SessionUsage } from './runtime.ts'

/** Package name used for Typert descriptor identities. */
export const PACKAGE_NAME = 'dsh-llm-qoder-acp'
/** Cordis service key and wire namespace. */
export const SERVICE_NAME = 'qoderAcp'

declare module '@deepseek-ai/cordis' {
  interface Context {
    qoderAcp: QoderRemote
    qoderIntlAcp: QoderRemote
  }
}

/** Request of `usage`. */
export interface UsageRequest {
  sessionId: string
}

/** Reply of `usage`. */
export interface UsageResponse {
  session: SessionUsage | null
}

/** Request targeting one account (`refreshAccount`, `beginLogin`, `pollLogin`, `cancelLogin`). */
export interface AccountRequest {
  accountId: string
}

/** Request of `checkin`: one account, or every enabled account when omitted. */
export interface CheckinRequest {
  accountId?: string
}

/** Request of `checkinCredential`: store or clear one account's private browser credential. */
export interface CheckinCredentialRequest {
  accountId: string
  credential: CheckinCredential | null
}

type QoderCheckinStatus = ReturnType<QoderCheckinService['status']>
type QoderCheckinRun = Awaited<ReturnType<QoderCheckinService['run']>>

/** Optional request of `credits` (`accountId` or `sessionId`, plus `force` cache bypass). */
export type CreditsRequest = CreditsQuery

function parseCreditsRequest(value: unknown): CreditsRequest {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder credits request')
  const record = value as Record<string, unknown>
  const out: CreditsRequest = {}
  if (record.accountId !== undefined) {
    if (typeof record.accountId !== 'string' || record.accountId.length === 0) throw new TypeError('Invalid qoder credits request.accountId')
    out.accountId = record.accountId
  }
  if (record.sessionId !== undefined) {
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) throw new TypeError('Invalid qoder credits request.sessionId')
    out.sessionId = record.sessionId
  }
  if (record.force !== undefined) {
    if (typeof record.force !== 'boolean') throw new TypeError('Invalid qoder credits request.force')
    out.force = record.force
  }
  return out
}

function parseUsageRequest(value: unknown): UsageRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder usage request')
  const sessionId = (value as Record<string, unknown>).sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('Invalid qoder usage request.sessionId')
  return { sessionId }
}

function parseAccountRequest(value: unknown): AccountRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder account request')
  const accountId = (value as Record<string, unknown>).accountId
  if (typeof accountId !== 'string' || accountId.length === 0) throw new TypeError('Invalid qoder account request.accountId')
  return { accountId }
}

const CHECKIN_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_CHECKIN_TOKEN_LENGTH = 8192
const MAX_CHECKIN_HEADER_VALUE_LENGTH = 2048
const MAX_CHECKIN_HEADERS = 64
const CHECKIN_HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const CHECKIN_CONTROL_PATTERN = /[\x00-\x1f\x7f]/

function parseCheckinRequest(value: unknown): CheckinRequest {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder check-in request')
  const accountId = (value as Record<string, unknown>).accountId
  if (accountId === undefined || accountId === '') return {}
  if (typeof accountId !== 'string' || accountId.length > 200) throw new TypeError('Invalid qoder check-in request.accountId')
  return { accountId }
}

function parseCheckinConfigureRequest(value: unknown): CheckinConfig {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid qoder check-in settings')
  }
  const record = value as Record<string, unknown>
  if (record.enabled !== undefined && typeof record.enabled !== 'boolean') {
    throw new TypeError('Invalid qoder check-in settings.enabled')
  }
  if (record.time !== undefined && (typeof record.time !== 'string' || !CHECKIN_TIME_PATTERN.test(record.time))) {
    throw new TypeError('Invalid qoder check-in settings.time (HH:MM)')
  }
  try {
    return normalizeCheckinConfig(record)
  } catch (error) {
    throw new TypeError(`Invalid qoder check-in settings: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function parseCheckinCredential(value: unknown): CheckinCredential | null {
  if (value === null) return null
  if (value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid qoder check-in credential')
  }
  const record = value as Record<string, unknown>
  const headers: Record<string, string> = {}
  if (record.headers !== undefined) {
    if (record.headers === null || typeof record.headers !== 'object' || Array.isArray(record.headers)) {
      throw new TypeError('Invalid qoder check-in credential.headers')
    }
    const entries = Object.entries(record.headers as Record<string, unknown>)
    if (entries.length > MAX_CHECKIN_HEADERS) throw new TypeError('Invalid qoder check-in credential.headers')
    for (const [name, entry] of entries) {
      if (!CHECKIN_HEADER_NAME_PATTERN.test(name)) {
        throw new TypeError('Invalid qoder check-in credential.headers')
      }
      if (typeof entry !== 'string' || entry.length > MAX_CHECKIN_HEADER_VALUE_LENGTH || CHECKIN_CONTROL_PATTERN.test(entry)) {
        throw new TypeError(`Invalid qoder check-in credential.headers.${name}`)
      }
      headers[name] = entry
    }
  }
  const credential: CheckinCredential = { headers }
  if (record.accessToken !== undefined) {
    if (!validCheckinToken(record.accessToken)) {
      throw new TypeError('Invalid qoder check-in credential.accessToken')
    }
    credential.accessToken = record.accessToken as string
  }
  if (record.personalToken !== undefined) {
    if (!validCheckinToken(record.personalToken)) {
      throw new TypeError('Invalid qoder check-in credential.personalToken')
    }
    credential.personalToken = record.personalToken as string
  }
  return credential
}

function validCheckinToken(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed.length > 0
    && trimmed.length <= MAX_CHECKIN_TOKEN_LENGTH
    && !/[\x00-\x20\x7f]/.test(trimmed)
}

function parseCheckinCredentialRequest(value: unknown): CheckinCredentialRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid qoder check-in credential request')
  }
  const record = value as Record<string, unknown>
  if (typeof record.accountId !== 'string' || record.accountId.length === 0 || record.accountId.length > 200) {
    throw new TypeError('Invalid qoder check-in credential request.accountId')
  }
  if (!Object.prototype.hasOwnProperty.call(record, 'credential')) {
    throw new TypeError('Invalid qoder check-in credential request.credential')
  }
  return { accountId: record.accountId, credential: parseCheckinCredential(record.credential) }
}

function parseVisibleModels(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 500) throw new TypeError(label)
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 200) throw new TypeError(label)
    const id = entry.trim()
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

function parseAccountProfile(value: unknown, index: number): PoolAccountProfile {
  const label = `Invalid qoder configure request.accounts[${String(index)}]`
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(label)
  const record = value as Record<string, unknown>
  const id = record.id === undefined ? '' : record.id
  if (typeof id !== 'string') throw new TypeError(`${label}.id`)
  const key = id.trim()
  if (key.length > 0 && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key)) throw new TypeError(`${label}.id`)
  const displayName = record.displayName === undefined ? '' : record.displayName
  if (typeof displayName !== 'string') throw new TypeError(`${label}.displayName`)
  const home = record.home === undefined ? '' : record.home
  if (typeof home !== 'string') throw new TypeError(`${label}.home`)
  const enabled = record.enabled === undefined ? true : record.enabled
  if (typeof enabled !== 'boolean') throw new TypeError(`${label}.enabled`)
  const contextWindow = record.contextWindow === undefined ? 0 : record.contextWindow
  if (typeof contextWindow !== 'number' || !Number.isInteger(contextWindow) || contextWindow < 0 || contextWindow > 1_048_576) {
    throw new TypeError(`${label}.contextWindow`)
  }
  const env = record.env === undefined ? {} : record.env
  if (env === null || typeof env !== 'object' || Array.isArray(env)) throw new TypeError(`${label}.env`)
  const vars: Record<string, string> = {}
  for (const [name, entry] of Object.entries(env as Record<string, unknown>)) {
    if (typeof entry !== 'string') throw new TypeError(`${label}.env.${name}`)
    vars[name] = entry
  }
  const visibleModels = record.visibleModels === undefined ? [] : parseVisibleModels(record.visibleModels, `${label}.visibleModels`)
  const priority = record.priority === undefined ? 1 : record.priority
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 999) {
    throw new TypeError(`${label}.priority`)
  }
  const weight = record.weight === undefined ? 1 : record.weight
  if (typeof weight !== 'number' || !Number.isInteger(weight) || weight < 1 || weight > 100) {
    throw new TypeError(`${label}.weight`)
  }
  return { id: key, displayName, home, enabled, env: vars, contextWindow, visibleModels, priority, weight }
}

function parseSystemProfile(value: unknown): SystemProfile {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder configure request.systemProfile')
  const profile = parseAccountProfile({ ...(value as Record<string, unknown>), id: 'default' }, 0)
  return {
    env: profile.env,
    contextWindow: profile.contextWindow,
    visibleModels: profile.visibleModels,
    ...(profile.priority !== undefined ? { priority: profile.priority } : {}),
    ...(profile.weight !== undefined ? { weight: profile.weight } : {}),
  }
}

function parseConfigureRequest(value: unknown): LiveOverrides {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder configure request')
  const record = value as Record<string, unknown>
  const out: LiveOverrides = {}
  if (record.accounts !== undefined) {
    if (!Array.isArray(record.accounts) || record.accounts.length > 64) throw new TypeError('Invalid qoder configure request.accounts')
    out.accounts = record.accounts.map((entry: unknown, index: number) => parseAccountProfile(entry, index))
  }
  if (record.useSystemAccount !== undefined) {
    if (typeof record.useSystemAccount !== 'boolean') throw new TypeError('Invalid qoder configure request.useSystemAccount')
    out.useSystemAccount = record.useSystemAccount
  }
  if (record.systemProfile !== undefined) {
    out.systemProfile = parseSystemProfile(record.systemProfile)
  }
  if (record.contextWindow !== undefined) {
    if (typeof record.contextWindow !== 'number' || !Number.isInteger(record.contextWindow) || record.contextWindow < 0 || record.contextWindow > 4_194_304) {
      throw new TypeError('Invalid qoder contextWindow')
    }
    out.contextWindow = record.contextWindow
  }
  if (record.defaultEffort !== undefined) {
    const effort = typeof record.defaultEffort === 'string' ? asEffort(record.defaultEffort) : undefined
    if (effort === undefined) throw new TypeError('Invalid qoder defaultEffort')
    out.defaultEffort = effort
  }
  if (record.mcpTransport !== undefined) {
    const transport = typeof record.mcpTransport === 'string' ? asMcpTransport(record.mcpTransport) : undefined
    if (transport === undefined) throw new TypeError('Invalid qoder mcpTransport')
    out.mcpTransport = transport
  }
  if (record.maxConcurrentPerAccount !== undefined) {
    if (typeof record.maxConcurrentPerAccount !== 'number' || !Number.isInteger(record.maxConcurrentPerAccount)
      || record.maxConcurrentPerAccount < 0 || record.maxConcurrentPerAccount > 16) {
      throw new TypeError('Invalid qoder maxConcurrentPerAccount')
    }
    out.maxConcurrentPerAccount = record.maxConcurrentPerAccount
  }
  if (record.rotateOnRateLimit !== undefined) {
    if (typeof record.rotateOnRateLimit !== 'boolean') throw new TypeError('Invalid qoder rotateOnRateLimit')
    out.rotateOnRateLimit = record.rotateOnRateLimit
  }
  if (record.visibleModels !== undefined) {
    out.visibleModels = parseVisibleModels(record.visibleModels, 'Invalid qoder visibleModels')
  }
  return out
}

function parseObject(label: string) {
  return (value: unknown): unknown => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`Invalid ${label}`)
    return value
  }
}

function codec(typeSymbol: string, parse: (value: unknown) => unknown): TypertCodec {
  return { mode: 'strict', typeSymbol, create: () => ({ parse }) } as TypertCodec
}

const statusCodec = codec(`${PACKAGE_NAME}#Status`, parseObject('qoder status'))
const usageCodec = codec(`${PACKAGE_NAME}#Usage`, parseObject('qoder usage'))
const usageRequestCodec = codec(`${PACKAGE_NAME}#UsageRequest`, parseUsageRequest)
const configureCodec = codec(`${PACKAGE_NAME}#ConfigureRequest`, parseConfigureRequest)
const accountsCodec = codec(`${PACKAGE_NAME}#Accounts`, (value: unknown) => value as unknown)
const accountRequestCodec = codec(`${PACKAGE_NAME}#AccountRequest`, parseAccountRequest)
const creditsRequestCodec = codec(`${PACKAGE_NAME}#CreditsRequest`, parseCreditsRequest)
const creditsCodec = codec(`${PACKAGE_NAME}#Credits`, parseObject('qoder credits'))
const browserLoginCodec = codec(`${PACKAGE_NAME}#BrowserLogin`, parseObject('qoder browser login'))
const checkinRequestCodec = codec(`${PACKAGE_NAME}#CheckinRequest`, parseCheckinRequest)
const checkinConfigureCodec = codec(`${PACKAGE_NAME}#CheckinConfigureRequest`, parseCheckinConfigureRequest)
const checkinCredentialRequestCodec = codec(`${PACKAGE_NAME}#CheckinCredentialRequest`, parseCheckinCredentialRequest)
const checkinStatusCodec = codec(`${PACKAGE_NAME}#CheckinStatus`, parseObject('qoder check-in status'))
const checkinRunCodec = codec(`${PACKAGE_NAME}#CheckinRun`, parseObject('qoder check-in run'))

/** Invocation descriptors registered with the Host Gateway (must match `client.js`). */
export const INVOCATIONS: InvocationDescriptor[] = [
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/status`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'status',
    invocation: { kind: 'direct' },
    parameters: [],
    result: statusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/usage`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'usage',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: usageRequestCodec }],
    result: usageCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/credits`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'credits',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: creditsRequestCodec }],
    result: creditsCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/warmup`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'warmup',
    invocation: { kind: 'direct' },
    parameters: [],
    result: statusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/configure`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'configure',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: configureCodec }],
    result: statusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/accounts`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'accounts',
    invocation: { kind: 'direct' },
    parameters: [],
    result: accountsCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/refreshAccount`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'refreshAccount',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: accountRequestCodec }],
    result: statusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/beginLogin`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'beginLogin',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: accountRequestCodec }],
    result: browserLoginCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/pollLogin`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'pollLogin',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: accountRequestCodec }],
    result: browserLoginCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/cancelLogin`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'cancelLogin',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: accountRequestCodec }],
    result: statusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/checkinStatus`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'checkinStatus',
    invocation: { kind: 'direct' },
    parameters: [],
    result: checkinStatusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/checkin`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'checkin',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: checkinRequestCodec }],
    result: checkinRunCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/configureCheckin`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'configureCheckin',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: checkinConfigureCodec }],
    result: checkinStatusCodec,
  },
  {
    id: `${PACKAGE_NAME}#${SERVICE_NAME}/checkinCredential`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: 'checkinCredential',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: checkinCredentialRequestCodec }],
    result: checkinStatusCodec,
  },
]

/**
 * Invocation descriptors for one site's remote service.
 * @param serviceName - `qoderAcp` or `qoderIntlAcp`.
 * @returns descriptors whose ids do not collide across the two mounts.
 */
export function invocationsFor(serviceName: string): InvocationDescriptor[] {
  return INVOCATIONS.map(item => ({
    ...item,
    id: `${PACKAGE_NAME}#${serviceName}/${item.method}`,
    service: serviceName,
    namespace: serviceName,
  }))
}

interface SettingsWriter {
  writable?: boolean
  update?(ns: string, values: Record<string, unknown>): Promise<void>
}

/**
 * Normalize declared pool accounts and assign auto keys without touching the
 * live runtime: the same `buildLayouts` rules used by `QoderRuntime` (remark and
 * declared-home trim, positive context window, priority/weight bounds, model
 * list dedupe, auto `acc-N` keys skipping declared and on-disk directories).
 * Throws on malformed or duplicate ids before persistence or runtime changes.
 * @param accounts - parsed account profiles from the configure request.
 * @param configDir - runtime config root (`runtime.status().configDir`).
 * @returns account profiles in declared order, ready to persist and apply.
 */
export function normalizePoolAccountsForPersistence(
  accounts: readonly PoolAccountProfile[],
  configDir: string,
): PoolAccountProfile[] {
  const layouts = buildLayouts({
    home: configDir,
    accounts,
    useSystemAccount: false,
    configSubdir: 'qoder',
  })
  return layouts.map(layout => ({
    id: layout.id,
    displayName: layout.label,
    home: layout.declaredHome,
    enabled: layout.enabled,
    env: { ...layout.env },
    contextWindow: layout.contextWindow,
    visibleModels: [...layout.visibleModels],
    priority: layout.priority,
    weight: layout.weight,
  }))
}

function requireCheckin(service: QoderCheckinService | undefined): QoderCheckinService {
  if (service === undefined) throw new Error('qoder-acp: check-in is unsupported without a check-in service')
  return service
}

/** Remote facade over the Qoder runtime. */
export class QoderRemote extends TypertRemoteService {
  /**
   * @param ctx - owning context.
   * @param options - runtime, settings namespace, and service key.
   */
  constructor(
    ctx: Context,
    private readonly options: {
      runtime: QoderRuntime
      settingsNs: string
      serviceName?: string
      checkin?: QoderCheckinService
      checkinConfig?: () => CheckinConfig
      setCheckinConfig?: (next: CheckinConfig) => void
    },
  ) {
    super(ctx, options.serviceName ?? SERVICE_NAME)
  }

  /** Provider status. */
  status(): RuntimeStatus {
    return this.options.runtime.status()
  }

  /** Token/credit state and queue flag of one DSH session. */
  usage(request: UsageRequest): UsageResponse {
    return { session: this.options.runtime.usage(parseUsageRequest(request).sessionId) ?? null }
  }

  /** Account-level plan & remaining credits snapshot (cached 2m unless `force: true`). */
  async credits(request?: CreditsRequest): Promise<QoderCreditsSnapshot> {
    return this.options.runtime.credits(parseCreditsRequest(request))
  }

  /** Start the ACP process and refresh the catalog without sending a prompt. */
  async warmup(): Promise<RuntimeStatus> {
    await this.options.runtime.warmup()
    return this.options.runtime.status()
  }

  /** Configured accounts with their live session counts. */
  accounts(): RuntimeStatus['accounts'] {
    return this.options.runtime.status().accounts
  }

  /**
   * Launch headless `<binary> login` and return its OAuth authorization URL
   * (`https://qoder.(com|cn)/device/selectAccounts?...`). Works on both local
   * desktops and headless VPS hosts with no local GUI/browser.
   */
  async beginLogin(request: AccountRequest): Promise<BrowserLoginStart> {
    return this.options.runtime.beginLogin(parseAccountRequest(request).accountId)
  }

  /** Poll one account's pending headless login; triggers warmup on completion. */
  async pollLogin(request: AccountRequest): Promise<BrowserLoginPoll> {
    return this.options.runtime.pollLogin(parseAccountRequest(request).accountId)
  }

  /** Cancel and clean up one account's pending headless login process. */
  cancelLogin(request: AccountRequest): RuntimeStatus {
    this.options.runtime.cancelLogin(parseAccountRequest(request).accountId)
    return this.options.runtime.status()
  }

  /** Re-verify one account's environment and re-read its local sign-in identity. */
  async refreshAccount(request: AccountRequest): Promise<RuntimeStatus> {
    return this.options.runtime.refreshAccount(parseAccountRequest(request).accountId)
  }

  /**
   * Persist live settings first and apply them to the runtime only after the
   * profile write succeeds, so a refused or failed write never mutates runtime
   * state. Pool accounts are normalized and assigned persistent auto ids before
   * persistence; invalid or duplicate ids fail before either step.
   */
  async configure(request: LiveOverrides): Promise<RuntimeStatus> {
    const patch = parseConfigureRequest(request)
    const stored: LiveOverrides = { ...patch }
    if (patch.accounts !== undefined) {
      stored.accounts = normalizePoolAccountsForPersistence(patch.accounts, this.options.runtime.status().configDir)
    }
    if (Object.keys(stored).length > 0) {
      const settings = this.ctx.get('settings') as SettingsWriter | undefined
      if (settings?.writable !== true || typeof settings.update !== 'function') {
        throw new Error(`Settings "${this.options.settingsNs}" are not writable; configuration was not applied`)
      }
      this.options.runtime.validateConfiguration(stored)
      await settings.update(this.options.settingsNs, { ...stored })
    }
    return this.options.runtime.configure(stored)
  }

  /** Daily check-in state of every pool account; never includes tokens or device headers. */
  checkinStatus(): QoderCheckinStatus {
    return requireCheckin(this.options.checkin).status()
  }

  /**
   * Run the daily check-in now for one account or every configured account.
   * Manual runs never change the automatic check-in toggle.
   */
  async checkin(request?: CheckinRequest): Promise<QoderCheckinRun> {
    const parsed = parseCheckinRequest(request)
    const checkin = requireCheckin(this.options.checkin)
    return await checkin.run({
      ...(parsed.accountId === undefined ? {} : { accountId: parsed.accountId }),
      trigger: 'manual',
    })
  }

  /**
   * Persist the check-in schedule first and apply it to memory only after the
   * profile write succeeds, so a refused or failed write leaves the live
   * schedule unchanged.
   */
  async configureCheckin(request: CheckinConfig): Promise<QoderCheckinStatus> {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new TypeError('Invalid qoder check-in settings')
    }
    const current = this.options.checkinConfig?.()
    const next = parseCheckinConfigureRequest({
      ...(current !== undefined ? { enabled: current.enabled, time: current.time } : {}),
      ...(request as unknown as Record<string, unknown>),
    })
    const checkin = requireCheckin(this.options.checkin)
    const apply = this.options.setCheckinConfig
    if (typeof apply !== 'function') {
      throw new Error('qoder-acp: check-in is unsupported without a check-in config store')
    }
    const settings = this.ctx.get('settings') as SettingsWriter | undefined
    if (settings?.writable !== true || typeof settings.update !== 'function') {
      throw new Error(`Settings "${this.options.settingsNs}" are not writable; configuration was not applied`)
    }
    await settings.update(this.options.settingsNs, { checkin: { enabled: next.enabled, time: next.time } })
    apply(next)
    return checkin.status()
  }

  /**
   * Store or clear one account's private check-in credential (access token,
   * personal token, or browser device headers). The reply is the redacted
   * check-in status; stored secrets are never read back to the client.
   */
  checkinCredential(request: CheckinCredentialRequest): QoderCheckinStatus {
    const parsed = parseCheckinCredentialRequest(request)
    return requireCheckin(this.options.checkin).setCredential(parsed.accountId, parsed.credential)
  }
}

interface TypertRegistrar {
  register(contribution: unknown): () => void | Promise<void>
}

/** Services whose descriptors are currently published as one package contribution. */
const mountedServices = new Set<string>()
let publishedDispose: (() => void) | undefined

/**
 * Register the invocation descriptors with the Host Gateway when present.
 * Both site instances share one package contribution, republished whenever a
 * site mounts or unmounts.
 * @param ctx - plugin context.
 * @param serviceName - site service key.
 */
export function registerRemote(ctx: Context, serviceName = SERVICE_NAME): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const registrar = scope.get('typert') as unknown as TypertRegistrar | undefined
      if (registrar === undefined || typeof registrar.register !== 'function') return () => undefined
      const publish = (): void => {
        if (publishedDispose !== undefined) {
          const previous = publishedDispose
          publishedDispose = undefined
          try { previous() } catch { /* replaced */ }
        }
        if (mountedServices.size === 0) return
        const dispose = registrar.register({
          package: PACKAGE_NAME,
          face: 'host',
          schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: [...mountedServices].flatMap(name => invocationsFor(name)),
        })
        publishedDispose = typeof dispose === 'function' ? dispose : undefined
      }
      mountedServices.add(serviceName)
      publish()
      return () => {
        mountedServices.delete(serviceName)
        publish()
      }
    }, `qoder-acp: remote descriptors ${serviceName}`)
  })
}
