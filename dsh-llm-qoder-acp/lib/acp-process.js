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
import { JsonRpcClosedError, JsonRpcPeer, JsonRpcRemoteError } from "./jsonrpc.js";
import { delay } from "./util.js";
/** ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;
/** Client name advertised in `initialize`. */
export const CLIENT_NAME = 'dsh.qoder';
/** One running Qoder `--acp` process with its initialized link. */
export class AcpProcess {
    options;
    listeners = new Map();
    child;
    peer;
    linkError;
    /** The OS exit error (with the stderr tail); preferred over bare link-closed errors. */
    exitError;
    childExit = Promise.resolve();
    /** Agent `initialize` result. */
    initializeResult;
    linkFailureListeners = new Set();
    exitListeners = new Set();
    idleTimer;
    idleDeadline = 0;
    idleLimitMs = 0;
    idleSessionId;
    /** @param options - launch parameters. */
    constructor(options) {
        this.options = options;
    }
    /** Whether the process is running with an initialized link. */
    get alive() {
        return this.peer !== undefined && !this.peer.isClosed && this.linkError === undefined;
    }
    /** Resolves only when the OS child process has actually exited. */
    get exited() {
        return this.childExit;
    }
    /**
     * Whether the agent advertised Streamable HTTP MCP support in
     * `initialize.agentCapabilities.mcpCapabilities.http`.
     */
    supportsHttpMcp() {
        const agentCaps = this.initializeResult?.agentCapabilities;
        if (agentCaps === null || typeof agentCaps !== 'object' || Array.isArray(agentCaps))
            return false;
        const mcpCaps = agentCaps.mcpCapabilities;
        if (mcpCaps === null || typeof mcpCaps !== 'object' || Array.isArray(mcpCaps))
            return false;
        return mcpCaps.http === true;
    }
    /** Recent stderr text of the child process, or empty when not spawned. */
    stderrTail() {
        return this.child?.stderrTail() ?? '';
    }
    /**
     * Observe ACP link failure (transport closed, protocol error, termination
     * requested). In-flight requests fail immediately; the OS process may still
     * be alive and is handled by {@link onExit}.
     * @param listener - receives the cause.
     * @returns a disposer.
     */
    onLinkFailure(listener) {
        this.linkFailureListeners.add(listener);
        return () => this.linkFailureListeners.delete(listener);
    }
    /**
     * Observe the OS child process exit. This is the only event that confirms
     * the process is gone and its resources can be released.
     * @param listener - receives the cause.
     * @returns a disposer.
     */
    onExit(listener) {
        this.exitListeners.add(listener);
        return () => this.exitListeners.delete(listener);
    }
    /**
     * Spawn the process and complete `initialize`. Qoder reuses its own
     * config-dir login (or PAT/SAK env); a signed-out CLI is reported by
     * `session/new` / `session/prompt` failing with `-32000` or the process
     * exiting with a login hint on stderr.
     * @param timeoutMs - deadline for the handshake request.
     */
    async start(timeoutMs) {
        const child = this.options.spawn(this.options.argv, this.options.cwd, this.options.env);
        this.child = child;
        this.childExit = child.exited.then(() => undefined, () => undefined);
        const peer = new JsonRpcPeer(child.stdout, child.stdin, {
            onRequest: (method, params) => this.onRequest(method, params),
            onNotification: (method, params) => this.onNotification(method, params),
            onClose: (error) => this.failLink(error),
        });
        this.peer = peer;
        void child.exited.then(({ code, signal }) => {
            const tail = child.stderrTail().trim().split('\n').slice(-5).join(' | ');
            const error = new Error(`qoder --acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`);
            this.exitError = error;
            peer.close(error);
            this.failLink(error);
            for (const listener of this.exitListeners)
                listener(error);
        }, (cause) => {
            const error = cause instanceof Error ? cause : new Error(String(cause));
            this.exitError = error;
            peer.close(error);
            this.failLink(error);
            for (const listener of this.exitListeners)
                listener(error);
        });
        try {
            this.initializeResult = await peer.request('initialize', {
                protocolVersion: ACP_PROTOCOL_VERSION,
                clientCapabilities: {
                    fs: { readTextFile: false, writeTextFile: false },
                    terminal: false,
                },
                clientInfo: { name: CLIENT_NAME, version: this.options.clientVersion },
            }, { timeoutMs });
        }
        catch (error) {
            this.failLink(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    }
    /** Terminate the process. */
    stop() {
        this.failLink(new Error('qoder-acp: ACP process stopped'));
    }
    /**
     * Retire the process. The two waits are bounded; the returned outcome says
     * whether the OS child exit was actually observed. Resource release is owned
     * by the caller through {@link exited}, never by this bounded wait.
     * @param graceMs - graceful termination window.
     * @param finalWaitMs - bound after the forced kill.
     * @returns `exited` when the child exit was observed, `unconfirmed` otherwise.
     */
    async retire(graceMs, finalWaitMs) {
        this.failLink(new Error('qoder-acp: ACP process retired'));
        const child = this.child;
        if (child === undefined)
            return 'exited';
        const first = await Promise.race([
            child.exited.then(() => 'exited'),
            delay(graceMs).then(() => 'timeout'),
        ]);
        if (first === 'timeout') {
            this.options.log?.(`qoder-acp: process ignored termination for ${graceMs}ms; forcing kill`);
            child.kill?.();
        }
        const final = await Promise.race([
            child.exited.then(() => 'exited'),
            delay(finalWaitMs).then(() => 'timeout'),
        ]);
        if (final === 'exited')
            return 'exited';
        this.options.log?.(`qoder-acp: process exit unconfirmed ${finalWaitMs}ms after forced kill; its resident slot stays occupied`);
        return 'unconfirmed';
    }
    /**
     * Create this process's ACP session.
     * @param params - `session/new` parameters.
     * @param listener - observer bound to the new session id.
     * @param timeoutMs - setup deadline.
     * @returns the session result.
     */
    async newSession(params, listener, timeoutMs) {
        const result = await this.withExitPreference(this.link().request('session/new', params, { timeoutMs }));
        this.listeners.set(result.sessionId, listener);
        return result;
    }
    /**
     * Best-effort `session/close` RPC. Qoder advertises `sessionCapabilities.close`
     * and supports multi-session close on a shared process; failures (including
     * older CLIs without `session/close`) are silently ignored. Always detaches
     * the local listener.
     * @param sessionId - ACP session to close.
     * @param timeoutMs - bound on the RPC wait.
     */
    async closeSession(sessionId, timeoutMs = 3_000) {
        this.listeners.delete(sessionId);
        if (!this.alive)
            return;
        try {
            await this.withExitPreference(this.link().request('session/close', { sessionId }, { timeoutMs: Math.max(1, timeoutMs) }));
        }
        catch {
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
    async withExitPreference(request) {
        try {
            return await request;
        }
        catch (error) {
            if (!(error instanceof JsonRpcClosedError))
                throw error;
            if (this.exitError !== undefined)
                throw this.compose(error);
            // A bounded, short wait only: the OS 'exit' event usually precedes the
            // stdout close, but the wait must never delay a transport failure past
            // the owner's forced kill.
            for (let waited = 0; waited < 50 && this.exitError === undefined; waited += 5) {
                await delay(5);
            }
            throw this.exitError === undefined ? error : this.compose(error);
        }
    }
    /**
     * Keep the original transport cause and append the OS exit detail, so the
     * stderr tail (for example a login hint from a signed-out CLI) reaches the
     * error mapping without replacing the protocol-level cause.
     * @param error - the original transport failure.
     * @returns an error carrying both messages.
     */
    compose(error) {
        return new JsonRpcClosedError(`${error.message} (${this.exitError?.message ?? ''})`);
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
    async setConfigOption(sessionId, configId, value) {
        const result = await this.withExitPreference(this.link().request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 60_000 }));
        return result.configOptions ?? [];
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
    prompt(sessionId, prompt, maxIdleMs) {
        this.idleSessionId = sessionId;
        this.idleLimitMs = maxIdleMs;
        this.idleDeadline = Date.now() + maxIdleMs;
        this.idleTimer ??= setInterval(() => this.checkIdle(), Math.max(25, Math.min(1_000, Math.floor(maxIdleMs / 4))));
        return this.withExitPreference(this.link().request('session/prompt', { sessionId, prompt })).finally(() => this.stopIdle(sessionId));
    }
    /**
     * Refresh the no-progress deadline for the running turn.
     * @param sessionId - ACP session that made progress.
     */
    touch(sessionId) {
        if (this.idleSessionId === sessionId)
            this.idleDeadline = Date.now() + this.idleLimitMs;
    }
    /**
     * Request cancellation of the running turn. The agent answers the pending
     * prompt with `stopReason: "cancelled"`.
     * @param sessionId - ACP session.
     */
    cancel(sessionId) {
        this.peer?.notify('session/cancel', { sessionId });
    }
    link() {
        if (this.peer === undefined || this.peer.isClosed || this.linkError !== undefined) {
            throw new Error(`qoder-acp: ACP link unavailable${this.linkError ? `: ${this.linkError.message}` : ''}`);
        }
        return this.peer;
    }
    failLink(error) {
        if (this.linkError !== undefined)
            return;
        this.linkError = error;
        this.stopIdle(undefined);
        this.peer?.close(error);
        this.child?.terminate();
        for (const listener of this.linkFailureListeners)
            listener(error);
    }
    checkIdle() {
        if (this.idleSessionId === undefined || Date.now() <= this.idleDeadline)
            return;
        this.failLink(new Error(`qoder-acp: Qoder ACP made no progress for ${this.idleLimitMs}ms; terminating the session`));
    }
    stopIdle(sessionId) {
        if (sessionId !== undefined && this.idleSessionId !== sessionId)
            return;
        this.idleSessionId = undefined;
        if (this.idleTimer !== undefined) {
            clearInterval(this.idleTimer);
            this.idleTimer = undefined;
        }
    }
    onNotification(method, params) {
        if (method === 'session/update') {
            const record = params;
            if (record.sessionId === undefined || record.update === undefined) {
                throw new JsonRpcRemoteError(method, { code: -32602, message: 'session/update without sessionId or update' });
            }
            this.touch(record.sessionId);
            this.listeners.get(record.sessionId)?.onUpdate(record.update);
            return;
        }
        // Private notifications and unknown methods never block Qoder.
        this.options.log?.(`qoder-acp: ignored notification ${method} ${summarize(params)}`);
    }
    onRequest(method, params) {
        if (method === 'session/request_permission') {
            const request = params;
            return { outcome: this.listener(request.sessionId, method).onPermission(request) };
        }
        this.options.log?.(`qoder-acp: refused agent request ${method}`);
        throw new JsonRpcRemoteError(method, { code: -32601, message: `${method} is not supported by DeepSeek Harness` });
    }
    listener(sessionId, method) {
        const found = sessionId === undefined ? [...this.listeners.values()][0] : this.listeners.get(sessionId);
        if (found === undefined) {
            throw new JsonRpcRemoteError(method, { code: -32602, message: `${method} arrived before a session existed` });
        }
        return found;
    }
}
/**
 * Compact one notification for the log.
 * @param params - notification parameters.
 * @returns a short JSON excerpt.
 */
function summarize(params) {
    const text = JSON.stringify(params ?? null);
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}
