/**
 * Plugin configuration and live settings helpers for `dsh-llm-trae`.
 * @module dsh-llm-trae/config
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
/** Supported TRAE reasoning efforts in ascending order. */
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/**
 * Supported TRAE runtime execution modes:
 * - `solo`: direct TRAE CN SOLO HTTP/SSE channel (works for all accounts including Free).
 * - `acp_native`: local official `traecli acp serve` with native CLI tools + optional DSH MCP tools (requires Lite+ or Enterprise).
 * - `acp_bridge`: local official `traecli acp serve` with DSH owning all tools via loopback MCP (requires Lite+ or Enterprise).
 */
export const ENGINE_MODES = ['solo', 'acp_native', 'acp_bridge'];
/**
 * Whether an engine mode drives the local official TRAE CLI over ACP v1.
 * @param mode - runtime execution mode.
 * @returns true for `acp_native` and `acp_bridge`.
 */
export function isAcpEngine(mode) {
    return mode === 'acp_native' || mode === 'acp_bridge';
}
/** Narrow a candidate value to a supported TRAE engine mode. */
export function asEngineMode(value) {
    return typeof value === 'string' && ENGINE_MODES.includes(value)
        ? value
        : undefined;
}
/** ACP native permission mode selectors (`auto` follows DSH request sandbox/approval). */
export const ACP_PERMISSION_MODES = ['auto', 'default', 'ask_risky', 'plan', 'bypass_permissions'];
/** Narrow a candidate value to a supported ACP permission mode. */
export function asAcpPermissionMode(value) {
    return typeof value === 'string' && ACP_PERMISSION_MODES.includes(value)
        ? value
        : undefined;
}
/** Fallback policy for answering `session/request_permission` in ACP native mode. */
export const ACP_PERMISSION_POLICIES = ['ask-dsh', 'auto-allow', 'auto-deny'];
/** Narrow a candidate value to a supported ACP permission policy. */
export function asAcpPermissionPolicy(value) {
    return typeof value === 'string' && ACP_PERMISSION_POLICIES.includes(value)
        ? value
        : undefined;
}
/** Loopback MCP bridge transport mode for ACP sessions. */
export const MCP_TRANSPORTS = ['auto', 'http', 'stdio'];
/** Narrow a candidate value to a supported MCP transport mode. */
export function asMcpTransport(value) {
    return typeof value === 'string' && MCP_TRANSPORTS.includes(value)
        ? value
        : undefined;
}
/** Default credit-expiry policy. */
export const DEFAULT_CREDIT_POLICY = Object.freeze({ enabled: true, horizonDays: 30 });
/**
 * Normalize an arbitrary credit-policy payload.
 * @param value - partial or untrusted policy input.
 * @returns normalized policy with bounded horizon.
 */
export function normalizeCreditPolicy(value) {
    const record = value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
    const enabled = record.enabled === undefined ? DEFAULT_CREDIT_POLICY.enabled : record.enabled !== false;
    const raw = Number(record.horizonDays);
    const horizonDays = Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_CREDIT_POLICY.horizonDays;
    return { enabled, horizonDays: Math.min(365, Math.max(1, horizonDays)) };
}
/**
 * Parse a `HH:MM` 24-hour clock string.
 * @param text - candidate clock string.
 * @returns parsed hour and minute, or undefined when invalid.
 */
export function parseClock(text) {
    const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
    if (match === null)
        return undefined;
    return { hour: Number(match[1]), minute: Number(match[2]) };
}
/** Configuration schema. */
export const Config = z.object({
    provider: z.string().default('trae'),
    displayName: z.string().default('TRAE CN'),
    configDir: z.string().default(''),
    contextWindow: z.number().step(1).min(0).max(2_097_152).default(0).volatile(),
    defaultEffort: z.union(EFFORTS).default('high').volatile(),
    maxConcurrentRequests: z.number().step(1).min(1).max(128).default(16),
    maxIdleMs: z.number().step(1).min(5_000).default(180_000),
    warmup: z.boolean().default(true),
    hiddenModels: z.array(z.string()).default([]),
    visibleModels: z.array(z.string()).default([]).volatile(),
    accounts: z.array(z.object({
        id: z.string().default(''),
        displayName: z.string().default(''),
        enabled: z.boolean().default(true),
        contextWindow: z.number().step(1).min(0).max(2_097_152).default(0),
        visibleModels: z.array(z.string()).default([]),
        priority: z.number().step(1).min(1).max(999).default(1),
        weight: z.number().step(1).min(1).max(100).default(1),
    })).default([]).volatile(),
    checkin: z.object({
        enabled: z.boolean().default(false),
        time: z.string().pattern(/^([01]?\d|2[0-3]):[0-5]\d$/).default('09:00'),
    }).default({}).volatile(),
    creditPolicy: z.object({
        enabled: z.boolean().default(DEFAULT_CREDIT_POLICY.enabled),
        horizonDays: z.number().step(1).min(1).max(365).default(DEFAULT_CREDIT_POLICY.horizonDays),
    }).default({}).volatile(),
    rotateOnRateLimit: z.boolean().default(true).volatile(),
    engineMode: z.union(ENGINE_MODES).default('solo').volatile(),
    acpCommand: z.string().default(''),
    acpEnv: z.dict(z.string()).default({}),
    acpPermissionMode: z.union(ACP_PERMISSION_MODES).default('auto').volatile(),
    acpPermissionPolicy: z.union(ACP_PERMISSION_POLICIES).default('ask-dsh').volatile(),
    mcpTransport: z.union(MCP_TRANSPORTS).default('auto').volatile(),
    maxLiveSessions: z.number().step(1).min(1).max(64).default(8),
    maxConcurrentPerAccount: z.number().step(1).min(1).max(16).default(2),
    idleSessionTtlMs: z.number().step(1).min(10_000).default(480_000),
    subagentSessionTtlMs: z.number().step(1).min(5_000).default(45_000),
    acpMaxIdleMs: z.number().step(1).min(10_000).default(900_000),
});
/**
 * Read the current value of a volatile or plain config field.
 * @param value - volatile wrapper or direct value.
 * @returns current value.
 */
export function current(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}
/**
 * Narrow a candidate string to a supported effort id.
 * @param value - candidate effort string.
 * @returns effort id or undefined.
 */
export function asEffort(value) {
    return EFFORTS.includes(value ?? '') ? value : undefined;
}
function resolveDshHome(env = process.env) {
    return env.DSH_HOME?.trim() || join(homedir(), '.dsh');
}
/**
 * Legacy plugin state directory under `$DSH_HOME/cache/dsh-llm-trae`.
 * @param env - optional environment override for tests.
 * @returns absolute legacy directory path.
 */
export function legacyConfigDir(env = process.env) {
    return join(resolveDshHome(env), 'cache', 'dsh-llm-trae');
}
/**
 * Resolve the plugin state directory.
 * @param configured - explicit `configDir` setting.
 * @param env - optional environment override for tests.
 * @returns absolute directory path.
 */
export function resolveConfigDir(configured, env = process.env) {
    const trimmed = configured.trim();
    if (trimmed.length > 0) {
        if (!isAbsolute(trimmed))
            throw new Error(`dsh-llm-trae: configDir must be an absolute path, got ${trimmed}`);
        return trimmed;
    }
    return join(resolveDshHome(env), 'storages', 'dsh-llm-trae');
}
function isRegularFile(path) {
    try {
        return lstatSync(path).isFile();
    }
    catch (_unreadableFile) {
        // Missing or unreadable files are treated as absent.
        return false;
    }
}
function hasRegularFile(dir) {
    let entries;
    try {
        entries = readdirSync(dir);
    }
    catch (_unreadableDir) {
        // Unreadable directories carry no recoverable regular files.
        return false;
    }
    for (const name of entries) {
        const entryPath = join(dir, name);
        let st;
        try {
            st = lstatSync(entryPath);
        }
        catch (_unreadableEntry) {
            // Skip entries that vanish or cannot be stat'd.
            continue;
        }
        if (st.isFile())
            return true;
        if (st.isDirectory() && hasRegularFile(entryPath))
            return true;
    }
    return false;
}
const CROSS_OR_LOCKED_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'EBUSY']);
function movePath(src, dst) {
    try {
        renameSync(src, dst);
        return;
    }
    catch (error) {
        const code = error?.code;
        if (!code || !CROSS_OR_LOCKED_CODES.has(code))
            throw error;
    }
    try {
        cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    }
    catch (error) {
        const code = error?.code;
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EACCES')
            throw error;
        cpSync(src, dst, {
            recursive: true,
            filter: (entryPath) => {
                try {
                    return !lstatSync(entryPath).isSymbolicLink();
                }
                catch (_vanishedEntry) {
                    // Skip entries that vanish during copy.
                    return false;
                }
            },
        });
    }
    try {
        rmSync(src, { recursive: true, force: true });
    }
    catch (error) {
        const code = error?.code;
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')
            throw error;
    }
}
/**
 * Move persistent TRAE accounts and check-in state from the legacy cache
 * directory into `targetDir`, ignoring wiped empty/symlink skeletons.
 * @param targetDir - destination persistent directory.
 * @param legacyDir - legacy cache directory.
 * @returns whether any files moved.
 */
export function migrateLegacyConfigDir(targetDir = resolveConfigDir(''), legacyDir = legacyConfigDir()) {
    if (resolve(targetDir) === resolve(legacyDir) || !existsSync(legacyDir) || !hasRegularFile(legacyDir)) {
        return { moved: false };
    }
    if (!existsSync(targetDir)) {
        mkdirSync(dirname(targetDir), { recursive: true });
        movePath(legacyDir, targetDir);
        return { moved: true };
    }
    let moved = false;
    for (const name of ['accounts.json', 'checkin-state.json']) {
        const src = join(legacyDir, name);
        const dst = join(targetDir, name);
        if (!existsSync(dst) && isRegularFile(src)) {
            movePath(src, dst);
            moved = true;
        }
    }
    return { moved };
}
