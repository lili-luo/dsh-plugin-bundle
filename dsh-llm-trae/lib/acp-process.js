/**
 * One `traecli acp serve` subprocess bound to an ACP v1 stdio link. Owns child
 * environment construction, permission-mode argv mapping, DSH runtime-context
 * policy extraction, the `initialize` handshake, session RPCs, and idle-deadline
 * enforcement.
 * @module dsh-llm-trae/acp-process
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { JsonRpcClosedError, JsonRpcPeer, JsonRpcRemoteError } from "./jsonrpc.js";
/** ACP v1 protocol version. */
export const ACP_PROTOCOL_VERSION = 1;
/** Client name advertised in `initialize`. */
export const CLIENT_NAME = 'dsh.trae';
/** Client version advertised in `initialize`. */
export const CLIENT_VERSION = '0.2.0';
/** Built-in TRAE tools disabled on the wire in `acp_bridge` mode. */
export const BRIDGE_DISALLOWED_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];
/** Default `SubprocessLike` backed by `node:child_process.spawn`. */
export const nodeSubprocess = {
    spawn(spec) {
        const child = nodeSpawn(spec.command, [...(spec.args ?? [])], {
            ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
            ...(spec.env !== undefined ? { env: spec.env } : {}),
            stdio: [spec.stdin ?? 'pipe', spec.stdout ?? 'pipe', spec.stderr ?? 'pipe'],
            windowsHide: true,
        });
        const exited = new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code, signal) => resolve({ code, signal }));
        });
        exited.catch(() => undefined);
        return {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            exited,
            terminate(signal = 'SIGTERM') {
                try {
                    if (child.exitCode === null && child.signalCode === null)
                        child.kill(signal);
                }
                catch { /* already exited */ }
            },
        };
    },
};
/** Build the exact `traecli` argv for bridge or native ACP serve. */
export function buildTraeAcpArgs(mode, wireMode = 'default') {
    if (mode === 'acp_bridge') {
        const args = ['--permission-mode', 'default', 'acp', 'serve'];
        for (const tool of BRIDGE_DISALLOWED_TOOLS)
            args.push('--disallowed-tool', tool);
        args.push('--disabled-tool', 'AskUserQuestion');
        return args;
    }
    return ['--permission-mode', wireMode, 'acp', 'serve', '--disabled-tool', 'AskUserQuestion'];
}
const DSH_SANDBOX = /Current DSH file policy:\s*(read-only|workspace-write|danger-full-access)\b/;
const DSH_APPROVAL = /Approval prompts are (disabled|enabled) in this session/;
function messageSourceKind(message) {
    const source = message.source;
    return typeof source?.kind === 'string' ? source.kind : undefined;
}
function parseSandboxMode(value) {
    return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access' ? value : undefined;
}
function parseApproval(text) {
    const match = DSH_APPROVAL.exec(text);
    if (match === null)
        return undefined;
    return match[1] === 'disabled' ? 'never' : 'ask';
}
function parseWorkingDirectory(text) {
    const trimmed = text.trim().replace(/^<system-reminder>\s*/i, '').replace(/\s*<\/system-reminder>$/i, '');
    let found;
    for (const line of trimmed.split(/\r?\n/)) {
        const quoted = /Current working directory:\s*("(?:\\.|[^"\\])*")/.exec(line);
        if (quoted?.[1] !== undefined) {
            try {
                const parsed = JSON.parse(quoted[1]);
                if (typeof parsed === 'string' && parsed.trim() !== '') {
                    found = parsed.trim();
                    continue;
                }
            }
            catch { /* fall through to bare */ }
        }
        const bare = /Current working directory:\s*([^\r\n"]+?)\.?\s*$/.exec(line);
        if (bare?.[1] !== undefined && bare[1].trim() !== '')
            found = bare[1].trim();
    }
    return found;
}
/** Read DSH sandbox, approval, and cwd from runtime-context messages. */
export function extractDshPolicy(messages) {
    let sandboxMode;
    let approval;
    let cwd;
    for (const message of messages) {
        const kind = messageSourceKind(message);
        const runtime = kind === 'runtime-context';
        if (kind === 'system-prompt')
            continue;
        if (message.role !== 'system' && !(message.role === 'user' && runtime))
            continue;
        const source = message.source;
        if (runtime && source?.form === 'snapshot' && source.sections !== undefined) {
            const section = (name) => source.sections?.find(part => part.name === name)?.text ?? '';
            sandboxMode = parseSandboxMode(DSH_SANDBOX.exec(section('sandbox:policy'))?.[1]);
            approval = parseApproval(section('approval:policy'));
            cwd = parseWorkingDirectory(section('working-directory:current'));
            continue;
        }
        let text = '';
        for (const block of message.content) {
            if (block.type === 'text')
                text += `${block.text}\n`;
        }
        const parsedSandbox = parseSandboxMode(DSH_SANDBOX.exec(text)?.[1]);
        const parsedApproval = parseApproval(text);
        if (runtime || parsedSandbox !== undefined || parsedApproval !== undefined) {
            sandboxMode = parsedSandbox;
            approval = parsedApproval;
        }
        const parsedCwd = parseWorkingDirectory(text);
        if (parsedCwd !== undefined)
            cwd = parsedCwd;
    }
    return {
        ...(sandboxMode !== undefined ? { sandboxMode } : {}),
        ...(approval !== undefined ? { approval } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
    };
}
/** Map configured ACP permission mode + DSH runtime policy onto TRAE wire mode and plan flag. */
export function resolveNativeWireMode(permissionMode, policy) {
    switch (permissionMode) {
        case 'bypass_permissions': return { wireMode: 'bypass_permissions', plan: false };
        case 'default': return { wireMode: 'default', plan: false };
        case 'ask_risky': return { wireMode: 'auto', plan: false };
        case 'plan': return { wireMode: 'default', plan: true };
        case 'auto':
        default: {
            if (policy.sandboxMode === 'read-only')
                return { wireMode: 'default', plan: false };
            if (policy.sandboxMode === 'danger-full-access' && policy.approval === 'never')
                return { wireMode: 'bypass_permissions', plan: false };
            return { wireMode: 'auto', plan: false };
        }
    }
}
const ENV_WHITELIST = [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USER', 'LOGNAME', 'SHELL',
    'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'PATHEXT',
    'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'LANGUAGE', 'TERM', 'TZ',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];
/** Build the isolated child environment with TRAE_HOME, RUST_LOG=error, and loopback NO_PROXY. */
export function buildTraeChildEnv(baseEnv, traeHome, acpEnv = {}) {
    const out = {};
    for (const key of ENV_WHITELIST) {
        const value = baseEnv[key];
        if (typeof value === 'string' && value.length > 0)
            out[key] = value;
    }
    const baseNoProxy = [out.NO_PROXY, out.no_proxy].filter((v) => v !== undefined);
    out.RUST_LOG = 'error';
    for (const [key, value] of Object.entries(acpEnv)) {
        if (typeof value === 'string')
            out[key] = value;
    }
    const noProxyParts = new Set();
    for (const raw of [out.NO_PROXY, out.no_proxy]) {
        if (raw === undefined)
            continue;
        for (const item of [...baseNoProxy, raw].join(',').split(',')) {
            const trimmed = item.trim();
            if (trimmed.length > 0)
                noProxyParts.add(trimmed);
        }
    }
    noProxyParts.add('127.0.0.1');
    noProxyParts.add('localhost');
    const noProxy = [...noProxyParts].join(',');
    out.NO_PROXY = noProxy;
    out.no_proxy = noProxy;
    // Account isolation is an invariant and cannot be overridden by acpEnv.
    out.TRAE_HOME = traeHome;
    out.RUST_LOG = out.RUST_LOG.length > 0 ? out.RUST_LOG : 'error';
    return out;
}
const MAX_STDERR_TAIL = 16 * 1024;
/** One running `traecli acp serve` process with an initialized ACP v1 link. */
export class AcpProcess {
    child;
    peer;
    linkError;
    exitError;
    stderrText = '';
    sessionListeners = new Map();
    initializeResult;
    idleTimer;
    idleDeadline = 0;
    idleLimitMs = 0;
    idleSessionId;
    retired = false;
    options;
    constructor(options) {
        this.options = options;
    }
    get alive() {
        return this.child !== undefined && this.peer !== undefined && !this.peer.isClosed && this.linkError === undefined && !this.retired;
    }
    stderrTail() {
        return this.stderrText.slice(-4000);
    }
    supportsHttpMcp() {
        const mcp = this.capabilities('mcpCapabilities');
        return mcp?.http === true;
    }
    supportsSystemPrompt() {
        const sessionCaps = this.capabilities('sessionCapabilities');
        return sessionCaps !== undefined && 'systemPrompt' in sessionCaps;
    }
    supportsCloseSession() {
        const sessionCaps = this.capabilities('sessionCapabilities');
        return sessionCaps !== undefined && 'close' in sessionCaps;
    }
    capabilities(key) {
        const caps = this.initializeResult?.agentCapabilities;
        if (caps === null || typeof caps !== 'object' || Array.isArray(caps))
            return undefined;
        const value = caps[key];
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            return undefined;
        return value;
    }
    /** Spawn the subprocess and complete `initialize`. */
    async start(timeoutMs = 30_000) {
        const child = this.options.subprocess.spawn({
            command: this.options.command,
            args: this.options.args,
            cwd: this.options.cwd,
            env: this.options.env,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
        });
        this.child = child;
        child.stderr?.on('data', (chunk) => {
            const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            this.stderrText = (this.stderrText + text).slice(-MAX_STDERR_TAIL);
        });
        if (child.stdin === null || child.stdout === null) {
            child.terminate('SIGKILL');
            throw new Error('traecli ACP subprocess did not open stdin/stdout pipes');
        }
        const peer = new JsonRpcPeer(child.stdout, child.stdin, {
            onRequest: (method, params) => this.onRequest(method, params),
            onNotification: (method, params) => this.onNotification(method, params),
            onClose: (error) => { this.linkError ??= error; this.stopIdle(); },
        });
        this.peer = peer;
        void child.exited.then(({ code, signal }) => {
            const tail = this.stderrTail().trim().split('\n').slice(-6).join(' | ');
            const error = new Error(`traecli acp serve exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`);
            this.exitError = error;
            peer.close(error);
            this.linkError ??= error;
            this.stopIdle();
        }, (cause) => {
            const error = cause instanceof Error ? cause : new Error(String(cause));
            this.exitError = error;
            peer.close(error);
            this.linkError ??= error;
            this.stopIdle();
        });
        try {
            this.initializeResult = await peer.request('initialize', {
                protocolVersion: ACP_PROTOCOL_VERSION,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
            }, { timeoutMs });
        }
        catch (error) {
            const wrapped = this.exitError ?? (error instanceof Error ? error : new Error(String(error)));
            this.failLink(wrapped);
            throw wrapped;
        }
        if (this.exitError !== undefined) {
            this.failLink(this.exitError);
            throw this.exitError;
        }
        return this.initializeResult;
    }
    async newSession(params, timeoutMs = 90_000) {
        const result = await this.withExitPreference(this.link().request('session/new', params, { timeoutMs }));
        if (result === null || typeof result !== 'object' || typeof result.sessionId !== 'string') {
            throw new Error('traecli session/new returned no sessionId');
        }
        return result;
    }
    attachListener(sessionId, handlers) {
        this.sessionListeners.set(sessionId, handlers);
    }
    detachListener(sessionId) {
        this.sessionListeners.delete(sessionId);
    }
    async closeSession(sessionId, timeoutMs = 2_000) {
        this.sessionListeners.delete(sessionId);
        if (!this.alive)
            return;
        try {
            await this.withExitPreference(this.link().request('session/close', { sessionId }, { timeoutMs }));
        }
        catch { /* best-effort; process teardown also releases the session */ }
    }
    async setConfigOption(sessionId, configId, value) {
        const result = await this.withExitPreference(this.link().request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 60_000 }));
        if (Array.isArray(result))
            return result;
        return result?.configOptions ?? [];
    }
    prompt(sessionId, prompt, maxIdleMs) {
        this.idleSessionId = sessionId;
        this.idleLimitMs = maxIdleMs;
        this.idleDeadline = Date.now() + maxIdleMs;
        if (this.idleTimer === undefined) {
            this.idleTimer = setInterval(() => this.checkIdle(), Math.max(25, Math.min(1_000, Math.floor(maxIdleMs / 4))));
            this.idleTimer.unref?.();
        }
        return this.withExitPreference(this.link().request('session/prompt', { sessionId, prompt }))
            .finally(() => this.stopIdle(sessionId));
    }
    touch(sessionId) {
        if (this.idleSessionId === sessionId)
            this.idleDeadline = Date.now() + this.idleLimitMs;
    }
    cancel(sessionId) {
        this.peer?.notify('session/cancel', { sessionId });
    }
    /** Terminate the process gracefully, then force-kill after grace. */
    async retire(graceMs = 1_500, forceWaitMs = 1_500) {
        if (this.retired)
            return 'exited';
        this.retired = true;
        this.failLink(new Error('traecli ACP session retired'));
        const child = this.child;
        if (child === undefined)
            return 'exited';
        try {
            child.terminate('SIGTERM');
        }
        catch { /* ignore */ }
        const first = await Promise.race([
            child.exited.then(() => 'exited', () => 'exited'),
            delay(graceMs).then(() => 'timeout'),
        ]);
        if (first === 'timeout') {
            try {
                child.terminate('SIGKILL');
            }
            catch { /* ignore */ }
            const second = await Promise.race([
                child.exited.then(() => 'exited', () => 'exited'),
                delay(forceWaitMs).then(() => 'timeout'),
            ]);
            return second === 'exited' ? 'exited' : 'unconfirmed';
        }
        return 'exited';
    }
    link() {
        if (this.peer === undefined || this.peer.isClosed || this.linkError !== undefined) {
            throw this.exitError ?? this.linkError ?? new Error('traecli ACP link is unavailable');
        }
        return this.peer;
    }
    async withExitPreference(request) {
        try {
            return await request;
        }
        catch (error) {
            if (error instanceof JsonRpcClosedError && this.exitError !== undefined)
                throw this.exitError;
            throw error;
        }
    }
    failLink(error) {
        if (this.linkError === undefined)
            this.linkError = error;
        this.stopIdle();
        this.peer?.close(error);
        try {
            this.child?.terminate('SIGTERM');
        }
        catch { /* ignore */ }
    }
    checkIdle() {
        if (this.idleSessionId === undefined || Date.now() <= this.idleDeadline)
            return;
        this.failLink(new Error(`traecli ACP made no progress for ${this.idleLimitMs}ms; terminating session`));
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
        if (method !== 'session/update')
            return;
        const record = params;
        if (record?.sessionId === undefined || record.update === undefined || typeof record.update !== 'object')
            return;
        this.touch(record.sessionId);
        this.options.handlers.onUpdate(record.sessionId, record.update);
        this.sessionListeners.get(record.sessionId)?.onUpdate(record.sessionId, record.update);
    }
    async onRequest(method, params) {
        if (method === 'session/request_permission') {
            const request = params;
            const listener = request.sessionId !== undefined ? this.sessionListeners.get(request.sessionId) : undefined;
            const outcome = await (listener !== undefined ? listener.onPermission(request) : this.options.handlers.onPermission(request));
            return { outcome };
        }
        throw new JsonRpcRemoteError(method, { code: -32601, message: `${method} is not supported by DeepSeek Harness` });
    }
}
function delay(ms) {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
    });
}
