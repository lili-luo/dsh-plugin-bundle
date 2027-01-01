/**
 * TRAE CN OAuth PKCE login, manual callback/token import, token refresh, and 0600 credential storage.
 * @module dsh-llm-trae/auth
 */

import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { classifyHttpError, TraeError } from './failure.ts'
import {
  EP_AUTHCODE_EXCHANGE,
  EP_REFRESH,
  EP_USER_INFO,
  oauthHeaders,
  TRAE_CLIENT_ID,
  TRAE_CONSOLE_HOST,
  TRAE_DEVICE_BRAND,
  TRAE_IDE_VERSION,
  TRAE_OAUTH_HOST,
  TRAE_OS_VERSION,
  TRAE_PLUGIN_VERSION,
  TRAE_UG_HOST,
} from './protocol.ts'

/** Persisted credential record for one TRAE account. */
export interface StoredTraeCredential {
  accountId: string
  uid: string
  nickname: string
  enterpriseId: string
  accessToken: string
  refreshToken: string
  /** Epoch milliseconds when access token expires, or `0` if unknown. */
  expiresAt: number
  apiHost: string
  machineId: string
  deviceId: string
  updatedAt: number
}

/** Browser login ticket returned by {@link TraeAuthManager.beginLogin}. */
export interface BeginLoginResult {
  accountId: string
  url: string
  callbackPort: number
  expiresAt: string
}

/** Browser login poll state returned by {@link TraeAuthManager.pollLogin}. */
export interface PollLoginResult {
  accountId: string
  state: 'idle' | 'pending' | 'expired' | 'ok' | 'error'
  uid?: string
  nickname?: string
  email?: string
  error?: string
}

/** Parsed fields extracted from a TRAE OAuth callback URL. */
export interface ParsedCallback {
  host: string
  refreshToken: string
  accessToken: string
  authCode: string
}

/** Generate a 64-character hex machine id. */
export function generateMachineId(): string {
  return randomBytes(32).toString('hex')
}

/** Generate a 15-digit numeric device id whose first digit is 1-9. */
export function generateDeviceId(): string {
  const first = (randomBytes(1)[0]! % 9) + 1
  let rest = ''
  const bytes = randomBytes(14)
  for (let i = 0; i < 14; i += 1) {
    rest += String(bytes[i]! % 10)
  }
  return `${first}${rest}`
}

/** Generate a PKCE S256 verifier/challenge pair. */
export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** Generate an ephemeral ECDSA P-256 SPKI public key PEM for AuthCode exchange. */
export function generateEcdsaPublicKeyPem(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return publicKey.export({ type: 'spki', format: 'pem' }).toString()
}

function normalizeExpiresAtMs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw) * 1000
}

function tryJsonObject(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* ignore malformed query JSON */ }
  return undefined
}

function firstStr(obj: Record<string, unknown> | undefined, ...keys: string[]): string {
  if (obj === undefined) return ''
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return ''
}

function firstNum(obj: Record<string, unknown> | undefined, ...keys: string[]): number {
  if (obj === undefined) return 0
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim())
  }
  return 0
}

/**
 * Parse a TRAE OAuth callback URL (`refreshToken`, `userJwt`, `authCodeInfo`, `host`).
 * @param rawUrl - full callback URL or query string.
 * @returns parsed tokens/authCode and host.
 */
export function parseCallbackUrl(rawUrl: string): ParsedCallback {
  const trimmed = rawUrl.trim()
  let params: URLSearchParams
  try {
    const url = new URL(trimmed)
    params = url.searchParams
  } catch {
    params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed)
  }
  const host = (params.get('host') ?? '').trim()
  const directRefresh = (params.get('refreshToken') ?? '').trim()
  if (directRefresh !== '') {
    return { host, refreshToken: directRefresh, accessToken: '', authCode: '' }
  }
  const userJwt = tryJsonObject(params.get('userJwt'))
  const jwtRefresh = firstStr(userJwt, 'RefreshToken', 'refreshToken', 'refresh_token')
  if (jwtRefresh !== '') {
    return { host, refreshToken: jwtRefresh, accessToken: '', authCode: '' }
  }
  const jwtAccess = firstStr(userJwt, 'Token', 'token', 'AccessToken', 'accessToken')
  if (jwtAccess !== '') {
    return { host, refreshToken: '', accessToken: jwtAccess, authCode: '' }
  }
  const authCodeInfo = tryJsonObject(params.get('authCodeInfo'))
  const authCode = firstStr(authCodeInfo, 'AuthCode', 'authCode', 'code')
  return { host, refreshToken: '', accessToken: '', authCode }
}

/** Atomic 0600 file store for TRAE credentials. */
export class TraeCredentialStore {
  private readonly filePath: string
  private readonly items = new Map<string, StoredTraeCredential>()

  constructor(configDir: string) {
    this.filePath = join(configDir, 'accounts.json')
    this.load()
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      const accounts = (parsed as { accounts?: unknown }).accounts
      if (typeof accounts !== 'object' || accounts === null || Array.isArray(accounts)) return
      for (const [id, raw] of Object.entries(accounts as Record<string, unknown>)) {
        if (typeof raw !== 'object' || raw === null) continue
        const rec = raw as Record<string, unknown>
        if (typeof rec.accessToken !== 'string' || rec.accessToken.length === 0) continue
        this.items.set(id, {
          accountId: id,
          uid: typeof rec.uid === 'string' ? rec.uid : '',
          nickname: typeof rec.nickname === 'string' ? rec.nickname : '',
          enterpriseId: typeof rec.enterpriseId === 'string' ? rec.enterpriseId : '',
          accessToken: rec.accessToken,
          refreshToken: typeof rec.refreshToken === 'string' ? rec.refreshToken : '',
          expiresAt: typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0,
          apiHost: typeof rec.apiHost === 'string' && rec.apiHost.length > 0 ? rec.apiHost : TRAE_OAUTH_HOST,
          machineId: typeof rec.machineId === 'string' && rec.machineId.length > 0 ? rec.machineId : generateMachineId(),
          deviceId: typeof rec.deviceId === 'string' && rec.deviceId.length > 0 ? rec.deviceId : generateDeviceId(),
          updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
        })
      }
    } catch { /* unreadable cache treated as empty */ }
  }

  private persist(): void {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch { /* ignore on platforms without POSIX mode */ }
    const payload = JSON.stringify({
      version: 1,
      accounts: Object.fromEntries(this.items.entries()),
    }, null, 2)
    const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmp, `${payload}\n`, { mode: 0o600 })
    renameSync(tmp, this.filePath)
    try { chmodSync(this.filePath, 0o600) } catch { /* ignore on Windows */ }
  }

  get(accountId: string): StoredTraeCredential | undefined {
    return this.items.get(accountId)
  }

  list(): StoredTraeCredential[] {
    return [...this.items.values()]
  }

  set(cred: StoredTraeCredential): void {
    this.items.set(cred.accountId, cred)
    this.persist()
  }

  delete(accountId: string): boolean {
    const removed = this.items.delete(accountId)
    if (removed) this.persist()
    return removed
  }
}

interface PendingLogin {
  accountId: string
  machineId: string
  deviceId: string
  codeVerifier: string
  callbackPort: number
  expiresAtMs: number
  server: Server
  timer: ReturnType<typeof setTimeout>
  callback?: ParsedCallback
  callbackError?: string
  inFlight?: Promise<PollLoginResult>
  settled?: PollLoginResult
}

function callbackHtml(ok: boolean, error?: string): string {
  const title = ok ? 'TRAE 授权成功' : 'TRAE 授权失败'
  const detail = ok
    ? '已收到登录凭据，可以关闭此页面并返回 DeepSeek Harness。'
    : `未获取到登录凭据：${error ?? '未知错误'}`
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:32px;line-height:1.6"><h2>${title}</h2><p>${detail}</p>${ok ? '<script>setTimeout(()=>window.close(),1200)</script>' : ''}</body></html>`
}

function deviceDisplayName(): string {
  try {
    const name = userInfo().username
    if (name) return name
  } catch { /* fallback */ }
  return hostname() || 'PC'
}

/** Options for {@link TraeAuthManager}. */
export interface TraeAuthOptions {
  store: TraeCredentialStore
  fetchImpl?: typeof fetch
  consoleHost?: string
  ugHost?: string
  oauthHost?: string
  callbackTimeoutMs?: number
  log?: { info(msg: string): void; warn(msg: string): void }
}

/** Manages browser OAuth PKCE logins, manual callbacks/tokens, and serialized token refreshes. */
export class TraeAuthManager {
  private readonly store: TraeCredentialStore
  private readonly fetchImpl: typeof fetch
  private readonly consoleHost: string
  private readonly ugHost: string
  private readonly oauthHost: string
  private readonly callbackTimeoutMs: number
  private readonly log?: { info(msg: string): void; warn(msg: string): void }
  private readonly pending = new Map<string, PendingLogin>()
  private readonly refreshLocks = new Map<string, Promise<StoredTraeCredential>>()

  constructor(options: TraeAuthOptions) {
    this.store = options.store
    this.fetchImpl = options.fetchImpl ?? fetch
    this.consoleHost = (options.consoleHost ?? TRAE_CONSOLE_HOST).replace(/\/$/, '')
    this.ugHost = (options.ugHost ?? TRAE_UG_HOST).replace(/\/$/, '')
    this.oauthHost = (options.oauthHost ?? TRAE_OAUTH_HOST).replace(/\/$/, '')
    this.callbackTimeoutMs = options.callbackTimeoutMs ?? 5 * 60_000
    if (options.log !== undefined) this.log = options.log
  }

  /**
   * Start a browser PKCE OAuth flow on an ephemeral `127.0.0.1:0` callback server.
   * @param accountId - target pool account id.
   * @returns authorization URL, callback port, and expiry timestamp.
   */
  async beginLogin(accountId: string): Promise<BeginLoginResult> {
    this.cancelLogin(accountId)

    const machineId = generateMachineId()
    const deviceId = generateDeviceId()
    const { verifier, challenge } = generatePkce()
    const expiresAtMs = Date.now() + this.callbackTimeoutMs

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total <= 64 * 1024) chunks.push(chunk)
      })
      req.on('end', () => {
        const reqUrl = new URL(req.url ?? '/authorize', `http://127.0.0.1:${String(session.callbackPort)}`)
        if (req.method === 'POST' && chunks.length > 0) {
          const rawBody = Buffer.concat(chunks).toString('utf8')
          try {
            const parsedBody = JSON.parse(rawBody) as unknown
            if (typeof parsedBody === 'object' && parsedBody !== null && !Array.isArray(parsedBody)) {
              for (const [k, v] of Object.entries(parsedBody as Record<string, unknown>)) {
                if (typeof v === 'string' && !reqUrl.searchParams.has(k)) {
                  reqUrl.searchParams.set(k, v)
                } else if (typeof v === 'object' && v !== null && !reqUrl.searchParams.has(k)) {
                  reqUrl.searchParams.set(k, JSON.stringify(v))
                }
              }
            }
          } catch {
            const form = new URLSearchParams(rawBody)
            for (const [k, v] of form.entries()) {
              if (!reqUrl.searchParams.has(k)) reqUrl.searchParams.set(k, v)
            }
          }
        }
        const parsed = parseCallbackUrl(reqUrl.toString())
        if (parsed.refreshToken === '' && parsed.accessToken === '' && parsed.authCode === '') {
          session.callbackError = 'missing credentials in TRAE OAuth callback'
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(callbackHtml(false, session.callbackError))
        } else {
          session.callback = parsed
          delete session.callbackError
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(callbackHtml(true))
        }
        this.closeCallbackServer(session)
      })
    })

    const callbackPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        const address = server.address()
        if (address === null || typeof address === 'string') {
          reject(new Error('TRAE OAuth callback server failed to bind a TCP port'))
          return
        }
        resolve(address.port)
      })
    })

    const timer = setTimeout(() => {
      const currentSession = this.pending.get(accountId)
      if (currentSession === session) {
        this.closeCallbackServer(session)
      }
    }, this.callbackTimeoutMs)
    timer.unref?.()

    const session: PendingLogin = {
      accountId,
      machineId,
      deviceId,
      codeVerifier: verifier,
      callbackPort,
      expiresAtMs,
      server,
      timer,
    }
    this.pending.set(accountId, session)

    const authUrl = new URL(`${this.consoleHost}/authorization`)
    const q = authUrl.searchParams
    q.set('login_version', '1')
    q.set('auth_from', 'solo')
    q.set('login_channel', 'native_ide')
    q.set('plugin_version', TRAE_PLUGIN_VERSION)
    q.set('auth_type', 'local')
    q.set('client_id', TRAE_CLIENT_ID)
    q.set('redirect', '0')
    q.set('login_trace_id', randomUUID())
    q.set('auth_callback_url', `http://127.0.0.1:${String(callbackPort)}/authorize`)
    q.set('machine_id', machineId)
    q.set('device_id', deviceId)
    q.set('x_device_id', deviceId)
    q.set('x_machine_id', machineId)
    q.set('x_device_brand', TRAE_DEVICE_BRAND)
    q.set('x_device_type', 'windows')
    q.set('x_os_version', TRAE_OS_VERSION)
    q.set('x_env', '')
    q.set('x_app_version', TRAE_IDE_VERSION)
    q.set('x_app_type', 'stable')
    q.set('code_challenge', challenge)
    q.set('code_challenge_method', 'S256')
    q.set('hide_saas_login', 'true')
    q.set('channel_name', 'common')
    q.set('click_id', `TRAE SOLOSetup-stable-${TRAE_PLUGIN_VERSION}`)

    return {
      accountId,
      url: authUrl.toString(),
      callbackPort,
      expiresAt: new Date(expiresAtMs).toISOString(),
    }
  }

  /**
   * Accept a pasted callback URL (for headless/remote browser flows where `127.0.0.1` cannot reach back).
   * @param accountId - target pool account id.
   * @param rawUrl - full URL copied from the browser address bar.
   * @returns immediate poll result after exchanging credentials.
   */
  async submitCallbackUrl(accountId: string, rawUrl: string): Promise<PollLoginResult> {
    const session = this.pending.get(accountId)
    if (session === undefined) {
      return { accountId, state: 'idle', error: '没有进行中的登录会话，请先点击登录生成授权链接' }
    }
    if (Date.now() > session.expiresAtMs) {
      this.cancelLogin(accountId)
      return { accountId, state: 'expired', error: '登录会话已过期，请重新生成授权链接' }
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl.trim())
    } catch {
      return { accountId, state: 'error', error: '回调地址格式无效，请粘贴完整的 http://127.0.0.1:... 链接' }
    }
    const urlPort = parsedUrl.port === '' ? 0 : Number(parsedUrl.port)
    if (urlPort !== session.callbackPort) {
      return {
        accountId,
        state: 'error',
        error: `回调端口不匹配（期望 ${String(session.callbackPort)}，收到 ${String(urlPort)}），请确认粘的是本次登录的跳转链接`,
      }
    }
    const parsed = parseCallbackUrl(rawUrl)
    if (parsed.refreshToken === '' && parsed.accessToken === '' && parsed.authCode === '') {
      return { accountId, state: 'error', error: '回调链接中未找到 authCodeInfo 或 refreshToken，请确认整段地址已复制完整' }
    }
    session.callback = parsed
    delete session.callbackError
    this.closeCallbackServer(session)
    return await this.pollLogin(accountId)
  }

  /**
   * Poll an active browser login session and exchange the callback credential once received.
   * @param accountId - target pool account id.
   * @returns current login state.
   */
  async pollLogin(accountId: string): Promise<PollLoginResult> {
    const session = this.pending.get(accountId)
    if (session === undefined) return { accountId, state: 'idle' }
    if (session.settled !== undefined) return session.settled
    if (session.inFlight !== undefined) return await session.inFlight
    if (session.callbackError !== undefined) {
      const out: PollLoginResult = { accountId, state: 'error', error: session.callbackError }
      session.settled = out
      this.pending.delete(accountId)
      return out
    }
    if (session.callback === undefined) {
      if (Date.now() > session.expiresAtMs) {
        this.cancelLogin(accountId)
        return { accountId, state: 'expired', error: '授权超时，请重新登录' }
      }
      return { accountId, state: 'pending' }
    }

    const work = this.completeLoginSession(session).finally(() => {
      delete session.inFlight
    })
    session.inFlight = work
    return await work
  }

  /** Cancel and clean up any pending browser login for `accountId`. */
  cancelLogin(accountId: string): void {
    const session = this.pending.get(accountId)
    if (session === undefined) return
    clearTimeout(session.timer)
    this.closeCallbackServer(session)
    this.pending.delete(accountId)
  }

  /**
   * Import an access token (or JSON bundle) directly without browser OAuth.
   * @param accountId - target pool account id.
   * @param rawInput - JWT string or JSON string containing `accessToken`.
   * @returns saved credential verified via `GetUserInfo`.
   */
  async importToken(accountId: string, rawInput: string): Promise<StoredTraeCredential> {
    const trimmed = rawInput.trim()
    if (trimmed === '') throw new Error('Token cannot be empty')

    let accessToken = ''
    let refreshToken = ''
    let deviceId = generateDeviceId()
    let machineId = generateMachineId()
    let apiHost = this.oauthHost

    if (trimmed.startsWith('{')) {
      let parsed: unknown
      try { parsed = JSON.parse(trimmed) } catch { throw new Error('Invalid JSON token payload') }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Token JSON must be an object')
      }
      const rec = parsed as Record<string, unknown>
      const authObj = typeof rec.auth === 'object' && rec.auth !== null && !Array.isArray(rec.auth)
        ? rec.auth as Record<string, unknown>
        : rec
      accessToken = firstStr(authObj, 'accessToken', 'AccessToken', 'access_token', 'token', 'Token')
      refreshToken = firstStr(authObj, 'refreshToken', 'RefreshToken', 'refresh_token')
      const maybeDevice = firstStr(authObj, 'deviceId', 'DeviceID', 'device_id')
      const maybeMachine = firstStr(authObj, 'machineId', 'MachineID', 'machine_id')
      const maybeHost = firstStr(authObj, 'apiHost', 'ApiHost', 'host')
      if (maybeDevice !== '') deviceId = maybeDevice
      if (maybeMachine !== '') machineId = maybeMachine
      if (maybeHost !== '') apiHost = maybeHost.replace(/\/$/, '')
    } else {
      accessToken = trimmed.replace(/^Cloud-IDE-JWT\s+/i, '').replace(/^Bearer\s+/i, '').trim()
    }

    if (accessToken === '') throw new Error('Missing accessToken in payload')

    const info = await this.fetchUserInfo(apiHost, accessToken)
    const cred: StoredTraeCredential = {
      accountId,
      uid: info.uid,
      nickname: info.nickname,
      enterpriseId: info.enterpriseId,
      accessToken,
      refreshToken,
      expiresAt: 0,
      apiHost,
      machineId,
      deviceId,
      updatedAt: Date.now(),
    }
    this.store.set(cred)
    return cred
  }

  /**
   * Ensure `accountId` has a usable access token, serializing refreshes per account.
   * @param accountId - target pool account id.
   * @param forceRefresh - force refresh even if token is not near expiry.
   * @returns usable credential.
   */
  async ensureFreshCredential(accountId: string, forceRefresh = false): Promise<StoredTraeCredential> {
    const existing = this.store.get(accountId)
    if (existing === undefined) {
      throw new TraeError(`TRAE account "${accountId}" is not signed in`, 'AUTH', 'auth', { status: 401 })
    }
    const nearExpiry = existing.expiresAt > 0 && Date.now() >= existing.expiresAt - 10 * 60_000
    if (!forceRefresh && !nearExpiry) return existing
    if (existing.refreshToken === '') {
      if (forceRefresh) {
        throw new TraeError(
          `TRAE account "${accountId}" has no refresh token and requires re-login`,
          'AUTH',
          'auth',
          { status: 401 },
        )
      }
      return existing
    }

    const inFlight = this.refreshLocks.get(accountId)
    if (inFlight !== undefined) return await inFlight

    const work = this.refreshTokenOnce(existing).finally(() => {
      this.refreshLocks.delete(accountId)
    })
    this.refreshLocks.set(accountId, work)
    return await work
  }

  /** Close all open callback servers. */
  dispose(): void {
    for (const accountId of [...this.pending.keys()]) {
      this.cancelLogin(accountId)
    }
  }

  private closeCallbackServer(session: PendingLogin): void {
    clearTimeout(session.timer)
    try { session.server.close() } catch { /* ignore */ }
  }

  private async completeLoginSession(session: PendingLogin): Promise<PollLoginResult> {
    const cb = session.callback!
    let apiHost = cb.host !== '' ? cb.host.replace(/\/$/, '') : this.oauthHost
    let accessToken = cb.accessToken
    let refreshToken = cb.refreshToken
    let expiresAt = 0

    try {
      if (cb.authCode !== '') {
        const exchanged = await this.exchangeAuthCode(cb.authCode, session.codeVerifier, session.machineId, session.deviceId, apiHost)
        accessToken = exchanged.accessToken
        refreshToken = exchanged.refreshToken
        expiresAt = exchanged.expiresAt
        if (exchanged.host !== '') apiHost = exchanged.host
      } else if (refreshToken !== '') {
        const refreshed = await this.exchangeRefreshToken(apiHost, refreshToken)
        accessToken = refreshed.accessToken
        refreshToken = refreshed.refreshToken || refreshToken
        expiresAt = refreshed.expiresAt
      }

      if (accessToken === '') {
        throw new Error('TRAE OAuth did not yield an access token')
      }

      const info = await this.fetchUserInfo(apiHost, accessToken)
      const cred: StoredTraeCredential = {
        accountId: session.accountId,
        uid: info.uid,
        nickname: info.nickname,
        enterpriseId: info.enterpriseId,
        accessToken,
        refreshToken,
        expiresAt,
        apiHost,
        machineId: session.machineId,
        deviceId: session.deviceId,
        updatedAt: Date.now(),
      }
      this.store.set(cred)
      const result: PollLoginResult = {
        accountId: session.accountId,
        state: 'ok',
        uid: info.uid,
        nickname: info.nickname,
        email: info.nickname || info.uid,
      }
      session.settled = result
      this.pending.delete(session.accountId)
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const result: PollLoginResult = { accountId: session.accountId, state: 'error', error: message }
      session.settled = result
      this.pending.delete(session.accountId)
      return result
    }
  }

  private async exchangeAuthCode(
    authCode: string,
    codeVerifier: string,
    machineId: string,
    deviceId: string,
    callbackHost: string,
  ): Promise<{ accessToken: string; refreshToken: string; expiresAt: number; host: string }> {
    const origins: string[] = []
    for (const candidate of [this.ugHost, callbackHost, this.oauthHost]) {
      const clean = candidate.trim().replace(/\/$/, '')
      if (clean !== '' && !origins.includes(clean)) origins.push(clean)
    }

    const body = JSON.stringify({
      ClientID: TRAE_CLIENT_ID,
      AuthCode: authCode,
      CodeVerifier: codeVerifier,
      DeviceInfo: {
        DeviceID: deviceId,
        MachineID: machineId,
        PlatformCode: 'SOLO_PC',
        DeviceType: 'PC',
        DeviceName: deviceDisplayName(),
        DeviceModel: TRAE_DEVICE_BRAND,
        ClientVersion: TRAE_IDE_VERSION,
        DevicePublicKey: generateEcdsaPublicKeyPem(),
        DeviceBrand: TRAE_DEVICE_BRAND,
        DeviceCPU: '',
        OSInfo: 'windows',
        OSVersion: TRAE_OS_VERSION,
      },
      IDEVersion: TRAE_IDE_VERSION,
    })

    let lastError: Error | undefined
    for (const origin of origins) {
      let response: Response
      try {
        response = await this.fetchImpl(`${origin}${EP_AUTHCODE_EXCHANGE}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body,
        })
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        continue
      }
      const text = await response.text()
      if (response.status >= 400) {
        if (response.status === 403 && (text.includes('20401') || text.toLowerCase().includes('device limit'))) {
          throw new Error('设备数量已达上限（20401）：请到其它设备登出该 TRAE 账号后重试')
        }
        const err = new Error(`AuthCode 交换失败（${origin} HTTP ${String(response.status)}）：${text.slice(0, 160)}`)
        // AuthCode is single-use: any terminal 4xx (except 429/408) must stop immediately.
        if (response.status !== 429 && response.status !== 408 && response.status < 500) {
          throw err
        }
        lastError = err
        continue
      }

      const parsed = parseExchangePayload(text)
      if (parsed.accessToken !== '') {
        return { ...parsed, host: origin }
      }
      lastError = new Error(`AuthCode response missing access token (${origin})`)
    }
    throw lastError ?? new Error('AuthCode exchange failed')
  }

  private async exchangeRefreshToken(
    apiHost: string,
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
    const response = await this.fetchImpl(`${apiHost}${EP_REFRESH}`, {
      method: 'POST',
      headers: oauthHeaders(),
      body: JSON.stringify({
        ClientID: TRAE_CLIENT_ID,
        RefreshToken: refreshToken,
        ClientSecret: '-',
        UserID: '',
      }),
    })
    const text = await response.text()
    if (response.status >= 400) {
      throw classifyHttpError(response.status, text, response.headers.get('retry-after'))
    }
    const parsed = parseExchangePayload(text)
    if (parsed.accessToken === '') {
      throw new TraeError('TRAE refresh response contained no access token', 'AUTH', 'auth', { status: 401 })
    }
    return parsed
  }

  private async refreshTokenOnce(cred: StoredTraeCredential): Promise<StoredTraeCredential> {
    const refreshed = await this.exchangeRefreshToken(cred.apiHost || this.oauthHost, cred.refreshToken)
    const next: StoredTraeCredential = {
      ...cred,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken || cred.refreshToken,
      expiresAt: refreshed.expiresAt || cred.expiresAt,
      updatedAt: Date.now(),
    }
    this.store.set(next)
    this.log?.info(`dsh-llm-trae: refreshed token for "${cred.accountId}"`)
    return next
  }

  private async fetchUserInfo(
    apiHost: string,
    accessToken: string,
  ): Promise<{ uid: string; nickname: string; enterpriseId: string }> {
    const response = await this.fetchImpl(`${apiHost}${EP_USER_INFO}`, {
      method: 'POST',
      headers: oauthHeaders(accessToken),
      body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: TRAE_IDE_VERSION }),
    })
    const text = await response.text()
    if (response.status >= 400) {
      throw classifyHttpError(response.status, text, response.headers.get('retry-after'))
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { throw new Error('TRAE GetUserInfo returned invalid JSON') }
    const obj = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
    const result = typeof obj.Result === 'object' && obj.Result !== null
      ? obj.Result as Record<string, unknown>
      : (typeof obj.result === 'object' && obj.result !== null ? obj.result as Record<string, unknown> : obj)
    const uid = firstStr(result, 'UserID', 'userId', 'uid')
    const nickname = firstStr(result, 'ScreenName', 'screenName', 'Nickname', 'nickname')
    const enterpriseId = firstStr(result, 'EnterpriseID', 'enterpriseId')
    return { uid, nickname, enterpriseId }
  }
}

function parseExchangePayload(text: string): { accessToken: string; refreshToken: string; expiresAt: number } {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return { accessToken: '', refreshToken: '', expiresAt: 0 } }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { accessToken: '', refreshToken: '', expiresAt: 0 }
  }
  const root = parsed as Record<string, unknown>
  for (const candidate of [root.Result, root.result, root.data, root]) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
    const rec = candidate as Record<string, unknown>
    const accessToken = firstStr(rec, 'Token', 'AccessToken', 'accessToken', 'access_token', 'token')
    if (accessToken === '') continue
    const refreshToken = firstStr(rec, 'RefreshToken', 'refreshToken', 'refresh_token')
    const rawExpireAt = firstNum(rec, 'TokenExpireAt', 'tokenExpireAt', 'ExpiresAt', 'expiresAt', 'expiredAt')
    const rawDuration = firstNum(rec, 'TokenExpireDuration', 'tokenExpireDuration')
    let expiresAt = normalizeExpiresAtMs(rawExpireAt)
    if (expiresAt === 0 && rawDuration > 0) {
      const durationMs = rawDuration > 1e9 ? rawDuration : rawDuration * 1000
      expiresAt = Date.now() + durationMs
    }
    return { accessToken, refreshToken, expiresAt }
  }
  return { accessToken: '', refreshToken: '', expiresAt: 0 }
}
