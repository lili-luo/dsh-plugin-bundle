/**
 * Typert Remote service `traeProvider`: status, credits, OAuth login, manual
 * callback/token import, daily check-in, model test, and live configuration.
 * @module dsh-llm-trae/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor, TypertCodec } from '@deepseek-ai/dsh-typert-protocol'
import type { BeginLoginResult, PollLoginResult } from './auth.ts'
import type { CheckinRunSummary, CheckinStatusSnapshot } from './checkin.ts'
import {
  asAcpPermissionMode,
  asAcpPermissionPolicy,
  asEffort,
  asEngineMode,
  asMcpTransport,
  normalizeCreditPolicy,
  parseClock,
  type CheckinConfig,
  type TraeAccountProfile,
} from './config.ts'
import type { TraeAccountCredits } from './credits.ts'
import type { CreditExpirySnapshot, LiveOverrides, RuntimeStatus, SessionUsageSnapshot, TraeRuntime } from './runtime.ts'

export const PACKAGE_NAME = 'dsh-llm-trae'
export const SERVICE_NAME = 'traeProvider'

declare module '@deepseek-ai/cordis' {
  interface Context {
    traeProvider: TraeRemote
  }
}

interface AccountRequest {
  accountId: string
}

interface OptionalAccountRequest {
  accountId?: string
}

interface SubmitCallbackRequest {
  accountId: string
  callbackUrl: string
}

interface ImportTokenRequest {
  accountId?: string
  token: string
}

interface TestModelRequest {
  accountId: string
  modelId: string
}

interface CreditsRequest {
  force?: boolean
  accountId?: string
  sessionId?: string
}

interface UsageRequest {
  sessionId: string
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value as Record<string, unknown>
}

function parseAccountRequest(value: unknown): AccountRequest {
  const rec = asRecord(value, 'trae account request')
  if (typeof rec.accountId !== 'string' || rec.accountId.trim() === '') {
    throw new TypeError('Invalid trae account request.accountId')
  }
  return { accountId: rec.accountId.trim() }
}

function parseOptionalAccountRequest(value: unknown): OptionalAccountRequest {
  if (value === undefined || value === null) return {}
  const rec = asRecord(value, 'trae optional account request')
  if (rec.accountId === undefined || rec.accountId === '') return {}
  if (typeof rec.accountId !== 'string' || rec.accountId.length > 200) {
    throw new TypeError('Invalid trae optional account request.accountId')
  }
  return { accountId: rec.accountId.trim() }
}

function parseSubmitCallbackRequest(value: unknown): SubmitCallbackRequest {
  const rec = asRecord(value, 'trae callback request')
  if (typeof rec.accountId !== 'string' || rec.accountId.trim() === '') {
    throw new TypeError('Invalid trae callback request.accountId')
  }
  if (typeof rec.callbackUrl !== 'string' || rec.callbackUrl.trim() === '') {
    throw new TypeError('Invalid trae callback request.callbackUrl')
  }
  return { accountId: rec.accountId.trim(), callbackUrl: rec.callbackUrl.trim() }
}

function parseImportTokenRequest(value: unknown): ImportTokenRequest {
  const rec = asRecord(value, 'trae import token request')
  if (typeof rec.token !== 'string' || rec.token.trim() === '') {
    throw new TypeError('Invalid trae import token request.token')
  }
  const accountId = typeof rec.accountId === 'string' && rec.accountId.trim() !== ''
    ? rec.accountId.trim()
    : undefined
  return { ...(accountId === undefined ? {} : { accountId }), token: rec.token.trim() }
}

function parseTestModelRequest(value: unknown): TestModelRequest {
  const rec = asRecord(value, 'trae test model request')
  if (typeof rec.accountId !== 'string' || rec.accountId.trim() === '') {
    throw new TypeError('Invalid trae test model request.accountId')
  }
  if (typeof rec.modelId !== 'string' || rec.modelId.trim() === '') {
    throw new TypeError('Invalid trae test model request.modelId')
  }
  return { accountId: rec.accountId.trim(), modelId: rec.modelId.trim() }
}

function parseUsageRequest(value: unknown): UsageRequest {
  const rec = asRecord(value, 'trae usage request')
  if (typeof rec.sessionId !== 'string' || rec.sessionId.trim() === '') {
    throw new TypeError('Invalid trae usage request.sessionId')
  }
  return { sessionId: rec.sessionId.trim() }
}

function parseCreditsRequest(value: unknown): CreditsRequest {
  if (value === undefined || value === null) return {}
  const rec = asRecord(value, 'trae credits request')
  if (rec.force !== undefined && typeof rec.force !== 'boolean') {
    throw new TypeError('Invalid trae credits request.force')
  }
  if (rec.accountId !== undefined && typeof rec.accountId !== 'string') {
    throw new TypeError('Invalid trae credits request.accountId')
  }
  if (rec.sessionId !== undefined && typeof rec.sessionId !== 'string') {
    throw new TypeError('Invalid trae credits request.sessionId')
  }
  return {
    ...(rec.force === undefined ? {} : { force: rec.force }),
    ...(typeof rec.accountId === 'string' && rec.accountId.trim() !== '' ? { accountId: rec.accountId.trim() } : {}),
    ...(typeof rec.sessionId === 'string' && rec.sessionId.trim() !== '' ? { sessionId: rec.sessionId.trim() } : {}),
  }
}

function parseVisibleModels(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 500) throw new TypeError(label)
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) throw new TypeError(label)
    const id = item.trim()
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function parseAccountProfile(value: unknown, index: number): TraeAccountProfile {
  const label = `Invalid trae configure.accounts[${String(index)}]`
  const rec = asRecord(value, label)
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (id !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new TypeError(`${label}.id`)
  const displayName = rec.displayName === undefined ? '' : rec.displayName
  if (typeof displayName !== 'string') throw new TypeError(`${label}.displayName`)
  const enabled = rec.enabled === undefined ? true : rec.enabled
  if (typeof enabled !== 'boolean') throw new TypeError(`${label}.enabled`)
  const contextWindow = rec.contextWindow === undefined ? 0 : rec.contextWindow
  if (typeof contextWindow !== 'number' || !Number.isInteger(contextWindow) || contextWindow < 0 || contextWindow > 2_097_152) {
    throw new TypeError(`${label}.contextWindow`)
  }
  const visibleModels = rec.visibleModels === undefined ? [] : parseVisibleModels(rec.visibleModels, `${label}.visibleModels`)
  const priority = rec.priority === undefined ? 1 : rec.priority
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 999) {
    throw new TypeError(`${label}.priority`)
  }
  const weight = rec.weight === undefined ? 1 : rec.weight
  if (typeof weight !== 'number' || !Number.isInteger(weight) || weight < 1 || weight > 100) {
    throw new TypeError(`${label}.weight`)
  }
  return { id, displayName, enabled, contextWindow, visibleModels, priority, weight }
}

function parseConfigureRequest(value: unknown): LiveOverrides {
  const rec = asRecord(value, 'trae configure request')
  const out: LiveOverrides = {}
  if (rec.contextWindow !== undefined) {
    if (typeof rec.contextWindow !== 'number' || !Number.isInteger(rec.contextWindow) || rec.contextWindow < 0 || rec.contextWindow > 2_097_152) {
      throw new TypeError('Invalid trae contextWindow')
    }
    out.contextWindow = rec.contextWindow
  }
  if (rec.defaultEffort !== undefined) {
    const effort = typeof rec.defaultEffort === 'string' ? asEffort(rec.defaultEffort) : undefined
    if (effort === undefined) throw new TypeError('Invalid trae defaultEffort')
    out.defaultEffort = effort
  }
  if (rec.visibleModels !== undefined) {
    out.visibleModels = parseVisibleModels(rec.visibleModels, 'Invalid trae visibleModels')
  }
  if (rec.accounts !== undefined) {
    if (!Array.isArray(rec.accounts) || rec.accounts.length > 64) throw new TypeError('Invalid trae accounts')
    out.accounts = rec.accounts.map((item, idx) => parseAccountProfile(item, idx))
  }
  if (rec.creditPolicy !== undefined) {
    const cp = asRecord(rec.creditPolicy, 'trae creditPolicy')
    if (cp.enabled !== undefined && typeof cp.enabled !== 'boolean') throw new TypeError('Invalid trae creditPolicy.enabled')
    if (cp.horizonDays !== undefined && (typeof cp.horizonDays !== 'number' || !Number.isInteger(cp.horizonDays) || cp.horizonDays < 1 || cp.horizonDays > 365)) {
      throw new TypeError('Invalid trae creditPolicy.horizonDays')
    }
    out.creditPolicy = normalizeCreditPolicy(cp)
  }
  if (rec.rotateOnRateLimit !== undefined) {
    if (typeof rec.rotateOnRateLimit !== 'boolean') throw new TypeError('Invalid trae rotateOnRateLimit')
    out.rotateOnRateLimit = rec.rotateOnRateLimit
  }
  if (rec.engineMode !== undefined) {
    const mode = asEngineMode(rec.engineMode)
    if (mode === undefined) throw new TypeError('Invalid trae engineMode')
    out.engineMode = mode
  }
  if (rec.acpPermissionMode !== undefined) {
    const permissionMode = asAcpPermissionMode(rec.acpPermissionMode)
    if (permissionMode === undefined) throw new TypeError('Invalid trae acpPermissionMode')
    out.acpPermissionMode = permissionMode
  }
  if (rec.acpPermissionPolicy !== undefined) {
    const permissionPolicy = asAcpPermissionPolicy(rec.acpPermissionPolicy)
    if (permissionPolicy === undefined) throw new TypeError('Invalid trae acpPermissionPolicy')
    out.acpPermissionPolicy = permissionPolicy
  }
  if (rec.mcpTransport !== undefined) {
    const mcpTransport = asMcpTransport(rec.mcpTransport)
    if (mcpTransport === undefined) throw new TypeError('Invalid trae mcpTransport')
    out.mcpTransport = mcpTransport
  }
  return out
}

function parseCheckinConfigure(value: unknown): Partial<CheckinConfig> {
  const rec = asRecord(value, 'trae check-in config')
  const out: Partial<CheckinConfig> = {}
  if (rec.enabled !== undefined) {
    if (typeof rec.enabled !== 'boolean') throw new TypeError('Invalid trae check-in.enabled')
    out.enabled = rec.enabled
  }
  if (rec.time !== undefined) {
    if (typeof rec.time !== 'string' || parseClock(rec.time) === undefined) {
      throw new TypeError('Invalid trae check-in.time (HH:MM)')
    }
    const clock = parseClock(rec.time)!
    out.time = `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`
  }
  return out
}

function codec<T>(symbol: string, parse: (value: unknown) => T): TypertCodec<T> {
  return { mode: 'strict', typeSymbol: symbol, create: () => ({ parse }) }
}

const parseAnyObject = (label: string) => (value: unknown): Record<string, unknown> => asRecord(value, label)

const statusCodec = codec(`${PACKAGE_NAME}#Status`, parseAnyObject('trae status'))
const creditsCodec = codec(`${PACKAGE_NAME}#Credits`, parseAnyObject('trae credits'))
const creditExpiryCodec = codec(`${PACKAGE_NAME}#CreditExpiry`, parseAnyObject('trae creditExpiry'))
const usageCodec = codec(`${PACKAGE_NAME}#Usage`, parseAnyObject('trae usage'))
const beginLoginCodec = codec(`${PACKAGE_NAME}#BeginLogin`, parseAnyObject('trae beginLogin'))
const pollLoginCodec = codec(`${PACKAGE_NAME}#PollLogin`, parseAnyObject('trae pollLogin'))
const checkinStatusCodec = codec(`${PACKAGE_NAME}#CheckinStatus`, parseAnyObject('trae checkinStatus'))
const checkinRunCodec = codec(`${PACKAGE_NAME}#CheckinRun`, parseAnyObject('trae checkinRun'))
const testModelResultCodec = codec(`${PACKAGE_NAME}#TestModelResult`, parseAnyObject('trae testModel'))

const INVOCATIONS: readonly InvocationDescriptor[] = [
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/status`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'status', invocation: { kind: 'direct' }, parameters: [], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/warmup`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'warmup', invocation: { kind: 'direct' }, parameters: [], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/credits`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'credits', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec(`${PACKAGE_NAME}#CreditsRequest`, parseCreditsRequest) }], result: creditsCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/creditExpiry`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'creditExpiry', invocation: { kind: 'direct' }, parameters: [], result: creditExpiryCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/usage`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'usage', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#UsageRequest`, parseUsageRequest) }], result: usageCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/configure`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'configure', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#ConfigureRequest`, parseConfigureRequest) }], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/configureCreditPolicy`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'configureCreditPolicy', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#CreditPolicyRequest`, parseAnyObject('trae creditPolicy')) }], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/beginLogin`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'beginLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec(`${PACKAGE_NAME}#OptionalAccountRequest`, parseOptionalAccountRequest) }], result: beginLoginCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/submitCallback`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'submitCallback', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#SubmitCallbackRequest`, parseSubmitCallbackRequest) }], result: pollLoginCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/pollLogin`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'pollLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#AccountRequest`, parseAccountRequest) }], result: pollLoginCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/cancelLogin`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'cancelLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#AccountRequest`, parseAccountRequest) }], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/importToken`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'importToken', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#ImportTokenRequest`, parseImportTokenRequest) }], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/deleteAccount`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'deleteAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#AccountRequest`, parseAccountRequest) }], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/refreshAccount`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'refreshAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#AccountRequest`, parseAccountRequest) }], result: statusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/checkinStatus`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'checkinStatus', invocation: { kind: 'direct' }, parameters: [], result: checkinStatusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/checkin`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'checkin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec(`${PACKAGE_NAME}#CheckinRequest`, parseOptionalAccountRequest) }], result: checkinRunCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/configureCheckin`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'configureCheckin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#CheckinConfigRequest`, parseCheckinConfigure) }], result: checkinStatusCodec },
  { id: `${PACKAGE_NAME}#${SERVICE_NAME}/testModel`, service: SERVICE_NAME, namespace: SERVICE_NAME, method: 'testModel', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${PACKAGE_NAME}#TestModelRequest`, parseTestModelRequest) }], result: testModelResultCodec },
]

interface SettingsWriter {
  writable?: boolean
  update?(ns: string, patch: Record<string, unknown>): Promise<void>
}

export interface TraeRemoteConfig {
  runtime: TraeRuntime
  settingsNs: string
}

/** Remote RPC surface for `dsh-llm-trae`. */
export class TraeRemote extends TypertRemoteService {
  private readonly options: TraeRemoteConfig

  constructor(ctx: Context, options: TraeRemoteConfig) {
    super(ctx, SERVICE_NAME)
    this.options = options
  }

  status(): RuntimeStatus {
    return this.options.runtime.status()
  }

  async warmup(): Promise<RuntimeStatus> {
    return await this.options.runtime.warmupOnBoot()
  }

  async credits(request?: CreditsRequest): Promise<TraeAccountCredits> {
    return await this.options.runtime.creditsFor(parseCreditsRequest(request))
  }

  creditExpiry(): CreditExpirySnapshot {
    return this.options.runtime.creditExpiry()
  }

  usage(request: UsageRequest): { session: SessionUsageSnapshot | null } {
    const { sessionId } = parseUsageRequest(request)
    return { session: this.options.runtime.usageFor(sessionId) }
  }

  async configure(request: LiveOverrides): Promise<RuntimeStatus> {
    const patch = parseConfigureRequest(request)
    // Plan-gate validation inside runtime.configure throws before any state or settings change.
    const status = this.options.runtime.configure(patch)
    await this.persistSettings({ ...patch })
    return status
  }

  async configureCreditPolicy(request: unknown): Promise<RuntimeStatus> {
    const rec = asRecord(request, 'trae creditPolicy')
    const patch = { creditPolicy: normalizeCreditPolicy(rec) }
    const status = this.options.runtime.configure(patch)
    await this.persistSettings(patch)
    return status
  }

  async beginLogin(request?: OptionalAccountRequest): Promise<BeginLoginResult> {
    const { accountId } = parseOptionalAccountRequest(request)
    return await this.options.runtime.beginLogin(accountId)
  }

  async submitCallback(request: SubmitCallbackRequest): Promise<PollLoginResult> {
    const { accountId, callbackUrl } = parseSubmitCallbackRequest(request)
    const res = await this.options.runtime.submitCallback(accountId, callbackUrl)
    if (res.state === 'ok') await this.persistAccounts()
    return res
  }

  async pollLogin(request: AccountRequest): Promise<PollLoginResult> {
    const { accountId } = parseAccountRequest(request)
    const res = await this.options.runtime.pollLogin(accountId)
    if (res.state === 'ok') await this.persistAccounts()
    return res
  }

  cancelLogin(request: AccountRequest): RuntimeStatus {
    const { accountId } = parseAccountRequest(request)
    this.options.runtime.cancelLogin(accountId)
    return this.options.runtime.status()
  }

  async importToken(request: ImportTokenRequest): Promise<RuntimeStatus> {
    const { accountId, token } = parseImportTokenRequest(request)
    const status = await this.options.runtime.importToken(accountId, token)
    await this.persistAccounts()
    return status
  }

  async deleteAccount(request: AccountRequest): Promise<RuntimeStatus> {
    const { accountId } = parseAccountRequest(request)
    const status = this.options.runtime.deleteAccount(accountId)
    await this.persistAccounts()
    return status
  }

  async refreshAccount(request: AccountRequest): Promise<RuntimeStatus> {
    const { accountId } = parseAccountRequest(request)
    return await this.options.runtime.refreshAccount(accountId)
  }

  checkinStatus(): CheckinStatusSnapshot {
    return this.options.runtime.checkin.status()
  }

  async checkin(request?: OptionalAccountRequest): Promise<CheckinRunSummary> {
    const { accountId } = parseOptionalAccountRequest(request)
    return await this.options.runtime.checkin.run({
      ...(accountId === undefined ? {} : { accountId }),
      trigger: 'manual',
    })
  }

  async configureCheckin(request: unknown): Promise<CheckinStatusSnapshot> {
    const patch = parseCheckinConfigure(request)
    const next = this.options.runtime.setCheckinConfig(patch)
    await this.persistSettings({ checkin: next })
    return this.options.runtime.checkin.status()
  }

  async testModel(request: TestModelRequest): Promise<{ ok: boolean; model: string; message: string }> {
    const { accountId, modelId } = parseTestModelRequest(request)
    return await this.options.runtime.testModel(accountId, modelId)
  }

  private async persistAccounts(): Promise<void> {
    await this.persistSettings({ accounts: this.options.runtime.accountProfiles() })
  }

  private async persistSettings(patch: Record<string, unknown>): Promise<void> {
    const settings = this.ctx.get('settings') as SettingsWriter | undefined
    if (settings?.writable === true && typeof settings.update === 'function') {
      await settings.update(this.options.settingsNs, { ...patch })
    }
  }
}

interface TypertRegistrar {
  register(contribution: unknown): () => void | Promise<void>
}

/** Register Typert descriptors with Host Gateway when available. */
export function registerRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const registrar = scope.get('typert') as unknown as TypertRegistrar | undefined
      if (registrar === undefined || typeof registrar.register !== 'function') return () => undefined
      return registrar.register({
        package: PACKAGE_NAME,
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: INVOCATIONS,
      })
    }, 'dsh-llm-trae: remote descriptors')
  })
}
