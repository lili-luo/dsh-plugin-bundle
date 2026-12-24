/**
 * One Qoder `--acp` process (`qodercn --acp` or `qoder --acp`) bound to exactly
 * one ACP session. Keeping one process per ACP session means the main
 * conversation, each subagent, and each auxiliary call have an independent
 * failure domain: a crash in one never touches another.
 *
 * The process owns its stdio JSON-RPC link and completes the `initialize`
 * handshake once at startup. Qoder authenticates from its config directory
 * (`qoder_oauth_creds.json` or PAT/SAK environment variables), so a signed-out
 * CLI is detected by `authenticate`/`session/new`/`session/prompt` failing or
 * the process exiting with a login hint on stderr, never by a browser round
 * trip inside this class.
 * @module dsh-llm-qoder-acp/acp-process
 */

import type { Readable, Writable } from 'node:stream'
import { JsonRpcClosedError, JsonRpcPeer, JsonRpcRemoteError } from './jsonrpc.ts'
import { delay } from './util.ts'

/** ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1
/** Client name advertised in `initialize`. */
export const CLIENT_NAME = 'dsh.qoder'

/** Minimal handle of a spawned ACP process. */
export interface AcpChild {
  stdin: Writable
  stdout: Readable
  /** Resolves when the process exits. */
  exited: Promise<{ code: number | null; signal: string | null }>
  /** Request termination using the platform's staged procedure. */
  terminate(): void
  /** Force-kill the process; used after the termination grace expires. */
  kill?(): void
  /** Recent stderr text for diagnostics. */
  stderrTail(): string
}

/**
 * Start one ACP child. `env` carries the per-account overlay (an isolated
 * config root and optional PAT/SAK/proxy entries) that the host merges over
 * the shared child environment, so every account sees only its own login.
 */
export type AcpSpawner = (argv: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => AcpChild

/** One prompt content block: text or an inline base64 image. */
export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** Per-session observer of agent notifications and requests. */
export interface AcpSessionListener {
  onUpdate(update: AcpSessionUpdate): void
  onPermission(request: AcpPermissionRequest): AcpPermissionOutcome
}

/** One select option value. */
export interface AcpSelectOption {
  value: string
  name?: string
  description?: string
}

/** One group of select option values. */
export interface AcpSelectGroup {
  group: string
  name?: string
  options: AcpSelectOption[]
}

/** One select-type session configuration option. */
export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  description?: string
  currentValue?: string | boolean
  options?: (AcpSelectOption | AcpSelectGroup)[]
}

/** One effort option inside a model's `_meta`. */
export interface AcpEffortOption {
  value?: string
  name?: string
}

/** One model inside `session/new`'s `models.availableModels`. */
export interface AcpAdvertisedModel {
  modelId?: string
  name?: string
  description?: string
  supportsReasoning?: boolean
  _meta?: {
    supportsImages?: boolean
    supportsReasoning?: boolean
    credits?: string
    maxInputTokens?: number
    contextWindow?: number
    effortOptions?: AcpEffortOption[]
    supportedEfforts?: string[]
    retiring?: boolean
    retiringAt?: string
  }
}

/** `session/new` result. */
export interface AcpNewSessionResult {
  sessionId: string
  configOptions?: AcpConfigOption[]
  models?: { availableModels?: AcpAdvertisedModel[]; currentModelId?: string }
  modes?: { availableModes?: unknown[]; currentModeId?: string }
  _meta?: Record<string, unknown>
}

/** Context report carried by a `usage_update` session update. */
export interface AcpUsageUpdate {
  used: number
  size: number
  /** Optional wire metadata (may carry `_meta.usage` or `_meta.quota`). */
  _meta?: Record<string, unknown>
}

/** One `session/update` payload. */
export interface AcpSessionUpdate {
  sessionUpdate: string
  content?: { type: string; text?: string }
  toolCallId?: string
  title?: string
  kind?: string
  rawInput?: unknown
  status?: string
  configOptions?: AcpConfigOption[]
  _meta?: Record<string, unknown>
  used?: number
  size?: number
  [key: string]: unknown
}

/** `session/request_permission` parameters. */
export interface AcpPermissionRequest {
  sessionId: string
  toolCall?: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown; _meta?: Record<string, unknown> }
  options: { optionId: string; name?: string; kind: string }[]
}

/** `session/request_permission` outcome. */
export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' }

/** `session/prompt` result as returned by Qoder's ACP server. */
export interface AcpPromptResult {
  stopReason: string
  userMessageId?: string
  usage?: Record<string, unknown>
  _meta?: Record<string, unknown>
}

/** One stdio MCP server descriptor passed on session setup. */
export interface AcpStdioMcpServer {
  name: string
  type: 'stdio'
  command: string
  args: string[]
  env: { name: string; value: string }[]
}

/** One Streamable HTTP MCP server descriptor passed on session setup. */
export interface AcpHttpMcpServer {
  name: string
  type: 'http'
  url: string
  headers: { name: string; value: string }[]
}

/** Any MCP server descriptor accepted by `session/new` when supported. */
export type AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer

/** Launch parameters of one ACP process. */
export interface AcpProcessOptions {
  argv: readonly string[]
  cwd: string
  spawn: AcpSpawner
  clientVersion: string
  log?: (message: string) => void
  /** Per-account environment overlay handed to the spawner. */
  env?: NodeJS.ProcessEnv | undefined
}

/** One running Qoder `--acp` process with its initialized link. */
export class AcpProcess {
  private readonly listeners = new Map<string, AcpSessionListener>()
  private child: AcpChild | undefined
  private peer: JsonRpcPeer | undefined
  private linkError: Error | undefined
  /** The OS exit error (with the stderr tail); preferred over bare link-closed errors. */
  private exitError: Error | undefined
  private childExit: Promise<void> = Promise.resolve()
  /** Agent `initialize` result. */
  initializeResult: Record<string, unknown> | undefined
  private readonly linkFailureListeners = new Set<(error: Error) => void>()
  private readonly exitListeners = new Set<(error: Error) => void>()
  private idleTimer: ReturnType<typeof setInterval> | undefined
  private idleDeadline = 0
  private idleLimitMs = 0
  private idleSessionId: string | undefined

  /** @param options - launch parameters. */
  constructor(private readonly options: AcpProcessOptions) {}

  /** Whether the process is running with an initialized link. */
  get alive(): boolean {
    return this.peer !== undefined && !this.peer.isClosed && this.linkError === undefined
  }

  /** Resolves only when the OS child process has actually exited. */
  get exited(): Promise<void> {
    return this.childExit
  }

  /**
   * Whether the agent advertised Streamable HTTP MCP support in
   * `initialize.agentCapabilities.mcpCapabilities.http`.
   */
  supportsHttpMcp(): boolean {
    const agentCaps = this.initializeResult?.agentCapabilities
    if (agentCaps === null || typeof agentCaps !== 'object' || Array.isArray(agentCaps)) return false
    const mcpCaps = (agentCaps as Record<string, unknown>).mcpCapabilities
    if (mcpCaps === null || typeof mcpCaps !== 'object' || Array.isArray(mcpCaps)) return false
    return (mcpCaps as Record<string, unknown>).http === true
  }

  /** Recent stderr text of the child process, or empty when not spawned. */
  stderrTail(): string {
    return this.child?.stderrTail() ?? ''
  }

  /**
   * Observe ACP link failure (transport closed, protocol error, termination
   * requested). In-flight requests fail immediately; the OS process may still
   * be alive and is handled by {@link onExit}.
   * @param listener - receives the cause.
   * @returns a disposer.
   */
  onLinkFailure(listener: (error: Error) => void): () => void {
    this.linkFailureListeners.add(listener)
    return () => this.linkFailureListeners.delete(listener)
  }

  /**
   * Observe the OS child process exit. This is the only event that confirms
   * the process is gone and its resources can be released.
   * @param listener - receives the cause.
   * @returns a disposer.
   */
  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  /**
   * Spawn the process and complete `initialize`. Qoder reuses its own
   * config-dir login (or PAT/SAK env); a signed-out CLI is reported by
   * `session/new` / `session/prompt` failing with `-32000` or the process
   * exiting with a login hint on stderr.
   * @param timeoutMs - deadline for the handshake request.
   */
  async start(timeoutMs: number): Promise<void> {
    const child = this.options.spawn(this.options.argv, this.options.cwd, this.options.env)
    this.child = child
    this.childExit = child.exited.then(() => undefined, () => undefined)
    const peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onClose: (error) => this.failLink(error),
    })
    this.peer = peer
    void child.exited.then(({ code, signal }) => {
      const tail = child.stderrTail().trim().split('\n').slice(-5).join(' | ')
      const error = new Error(`qoder --acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`)
      this.exitError = error
      peer.close(error)
      this.failLink(error)
      for (const listener of this.exitListeners) listener(error)
    }, (cause: unknown) => {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      this.exitError = error
      peer.close(error)
      this.failLink(error)
      for (const listener of this.exitListeners) listener(error)
    })
    try {
      this.initializeResult = await peer.request<Record<string, unknown>>('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: CLIENT_NAME, version: this.options.clientVersion },
      }, { timeoutMs })
    } catch (error) {
      this.failLink(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
  }

  /** Terminate the process. */
  stop(): void {
    this.failLink(new Error('qoder-acp: ACP process stopped'))
  }

  /**
   * Retire the process. The two waits are bounded; the returned outcome says
   * whether the OS child exit was actually observed. Resource release is owned
   * by the caller through {@link exited}, never by this bounded wait.
   * @param graceMs - graceful termination window.
   * @param finalWaitMs - bound after the forced kill.
   * @returns `exited` when the child exit was observed, `unconfirmed` otherwise.
   */
  async retire(graceMs: number, finalWaitMs: number): Promise<'exited' | 'unconfirmed'> {
    this.failLink(new Error('qoder-acp: ACP process retired'))
    const child = this.child
    if (child === undefined) return 'exited'
    const first = await Promise.race([
      child.exited.then(() => 'exited' as const),
      delay(graceMs).then(() => 'timeout' as const),
    ])
    if (first === 'timeout') {
      this.options.log?.(`qoder-acp: process ignored termination for ${graceMs}ms; forcing kill`)
      child.kill?.()
    }
    const final = await Promise.race([
      child.exited.then(() => 'exited' as const),
      delay(finalWaitMs).then(() => 'timeout' as const),
    ])
    if (final === 'exited') return 'exited'
    this.options.log?.(`qoder-acp: process exit unconfirmed ${finalWaitMs}ms after forced kill; its resident slot stays occupied`)
    return 'unconfirmed'
  }

  /**
   * Create this process's ACP session.
   * @param params - `session/new` parameters.
   * @param listener - observer bound to the new session id.
   * @param timeoutMs - setup deadline.
   * @returns the session result.
   */
  async newSession(params: Record<string, unknown>, listener: AcpSessionListener, timeoutMs: number): Promise<AcpNewSessionResult> {
    const result = await this.withExitPreference(
      this.link().request<AcpNewSessionResult>('session/new', params, { timeoutMs }),
    )
    this.listeners.set(result.sessionId, listener)
    return result
  }

  /**
   * Best-effort `session/close` RPC. Qoder advertises `sessionCapabilities.close`
   * and supports multi-session close on a shared process; failures (including
   * older CLIs without `session/close`) are silently ignored. Always detaches
   * the local listener.
   * @param sessionId - ACP session to close.
   * @param timeoutMs - bound on the RPC wait.
   */
  async closeSession(sessionId: string, timeoutMs = 3_000): Promise<void> {
    this.listeners.delete(sessionId)
    if (!this.alive) return
    try {
      await this.withExitPreference(
        this.link().request('session/close', { sessionId }, { timeoutMs: Math.max(1, timeoutMs) }),
      )
    } catch {
      // Best-effort: the session is released when its process exits.
    }
  }

  /**
   * Await one link request, preferring the OS exit error (which carries the
   * child's stderr tail) over a bare `stream ended` transport error. This is
   * how a signed-out CLI surfaces: it prints the login hint on stderr and
   * exits, and the exit error must reach the user verbatim.
   * @param request - the in-flight request promise.
   * @returns the request result.
   */
  private async withExitPreference<T>(request: Promise<T>): Promise<T> {
    try {
      return await request
    } catch (error) {
      if (!(error instanceof JsonRpcClosedError)) throw error
      if (this.exitError !== undefined) throw this.compose(error)
      // A bounded, short wait only: the OS 'exit' event usually precedes the
      // stdout close, but the wait must never delay a transport failure past
      // the owner's forced kill.
      for (let waited = 0; waited < 50 && this.exitError === undefined; waited += 5) {
        await delay(5)
      }
      throw this.exitError === undefined ? error : this.compose(error)
    }
  }

  /**
   * Keep the original transport cause and append the OS exit detail, so the
   * stderr tail (for example a login hint from a signed-out CLI) reaches the
   * error mapping without replacing the protocol-level cause.
   * @param error - the original transport failure.
   * @returns an error carrying both messages.
   */
  private compose(error: JsonRpcClosedError): Error {
    return new JsonRpcClosedError(`${error.message} (${this.exitError?.message ?? ''})`)
  }

  /**
   * Select one configuration option value (`model`, `reasoning_effort` / `thought_level`, …).
   *
   * The CLI can accept values it does not strictly validate, so callers should
   * verify the returned `configOptions` read-back.
   * @param sessionId - ACP session.
   * @param configId - option id.
   * @param value - option value.
   * @returns the complete resulting option list the agent reports.
   */
  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<AcpConfigOption[]> {
    const result = await this.withExitPreference(
      this.link().request<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 60_000 }),
    )
    return result.configOptions ?? []
  }

  /**
   * Send one prompt; resolves when the agent ends the turn. Permission
   * requests emitted by the agent during the turn are answered through the
   * session listener on the same link.
   *
   * The turn is bounded by `maxIdleMs` without progress: every streamed
   * `session/update`, and every explicit {@link touch} from the owner (an MCP
   * tool call or delivered tool results), refreshes the deadline. Expiry
   * terminates the process, so the pending request rejects and the owner's
   * locks and permits are released by the ordinary failure path.
   * @param sessionId - ACP session.
   * @param prompt - prompt content blocks.
   * @param maxIdleMs - no-progress deadline in milliseconds.
   * @returns the prompt result.
   */
  prompt(sessionId: string, prompt: readonly AcpPromptBlock[], maxIdleMs: number): Promise<AcpPromptResult> {
    this.idleSessionId = sessionId
    this.idleLimitMs = maxIdleMs
    this.idleDeadline = Date.now() + maxIdleMs
    this.idleTimer ??= setInterval(() => this.checkIdle(), Math.max(25, Math.min(1_000, Math.floor(maxIdleMs / 4))))
    return this.withExitPreference(
      this.link().request<AcpPromptResult>('session/prompt', { sessionId, prompt }),
    ).finally(() => this.stopIdle(sessionId))
  }

  /**
   * Refresh the no-progress deadline for the running turn.
   * @param sessionId - ACP session that made progress.
   */
  touch(sessionId: string): void {
    if (this.idleSessionId === sessionId) this.idleDeadline = Date.now() + this.idleLimitMs
  }

  /**
   * Request cancellation of the running turn. The agent answers the pending
   * prompt with `stopReason: "cancelled"`.
   * @param sessionId - ACP session.
   */
  cancel(sessionId: string): void {
    this.peer?.notify('session/cancel', { sessionId })
  }

  private link(): JsonRpcPeer {
    if (this.peer === undefined || this.peer.isClosed || this.linkError !== undefined) {
      throw new Error(`qoder-acp: ACP link unavailable${this.linkError ? `: ${this.linkError.message}` : ''}`)
    }
    return this.peer
  }

  private failLink(error: Error): void {
    if (this.linkError !== undefined) return
    this.linkError = error
    this.stopIdle(undefined)
    this.peer?.close(error)
    this.child?.terminate()
    for (const listener of this.linkFailureListeners) listener(error)
  }

  private checkIdle(): void {
    if (this.idleSessionId === undefined || Date.now() <= this.idleDeadline) return
    this.failLink(new Error(`qoder-acp: Qoder ACP made no progress for ${this.idleLimitMs}ms; terminating the session`))
  }

  private stopIdle(sessionId: string | undefined): void {
    if (sessionId !== undefined && this.idleSessionId !== sessionId) return
    this.idleSessionId = undefined
    if (this.idleTimer !== undefined) {
      clearInterval(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method === 'session/update') {
      const record = params as { sessionId?: string; update?: AcpSessionUpdate }
      if (record.sessionId === undefined || record.update === undefined) {
        throw new JsonRpcRemoteError(method, { code: -32602, message: 'session/update without sessionId or update' })
      }
      this.touch(record.sessionId)
      this.listeners.get(record.sessionId)?.onUpdate(record.update)
      return
    }
    // Private notifications and unknown methods never block Qoder.
    this.options.log?.(`qoder-acp: ignored notification ${method} ${summarize(params)}`)
  }

  private onRequest(method: string, params: unknown): unknown {
    if (method === 'session/request_permission') {
      const request = params as AcpPermissionRequest
      return { outcome: this.listener(request.sessionId, method).onPermission(request) }
    }
    this.options.log?.(`qoder-acp: refused agent request ${method}`)
    throw new JsonRpcRemoteError(method, { code: -32601, message: `${method} is not supported by DeepSeek Harness` })
  }

  private listener(sessionId: string | undefined, method: string): AcpSessionListener {
    const found = sessionId === undefined ? [...this.listeners.values()][0] : this.listeners.get(sessionId)
    if (found === undefined) {
      throw new JsonRpcRemoteError(method, { code: -32602, message: `${method} arrived before a session existed` })
    }
    return found
  }
}

/**
 * Compact one notification for the log.
 * @param params - notification parameters.
 * @returns a short JSON excerpt.
 */
function summarize(params: unknown): string {
  const text = JSON.stringify(params ?? null)
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}
