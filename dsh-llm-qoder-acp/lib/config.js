/**
 * Plugin configuration. Fields marked volatile are live settings: the Web
 * settings surface edits them through the profile patch and the next request
 * reads the new value without restarting the plugin.
 * @module dsh-llm-qoder-acp/config
 */
import z from '@deepseek-ai/schemastery';
import { SITES } from "./site.js";
/** Reasoning effort ids DSH exposes; Qoder raw values map onto them. */
export const EFFORTS = ['low', 'medium', 'high', 'max'];
/** MCP attachment mode for the DSH loopback tool bridge. */
export const MCP_TRANSPORTS = ['auto', 'http', 'stdio'];
/** Configuration schema. */
export const Config = z.object({
    site: z.union(SITES).default('cn'),
    provider: z.string().default('qoder'),
    displayName: z.string().default('Qoder CN'),
    command: z.string().default(''),
    configDir: z.string().default(''),
    extraEnv: z.dict(z.string(), z.string()).default({}),
    contextWindow: z.number().step(1).min(0).default(0).volatile(),
    defaultEffort: z.union(EFFORTS).default('high').volatile(),
    mcpTransport: z.union(MCP_TRANSPORTS).default('auto').volatile(),
    maxLiveSessions: z.number().step(1).min(1).max(64).default(8),
    maxConcurrentRequests: z.number().step(1).min(1).max(256).default(8),
    maxConcurrentPerAccount: z.number().step(1).min(0).max(16).default(2).volatile(),
    maxIdleMs: z.number().step(1).min(1_000).default(15 * 60_000),
    queueNoticeMs: z.number().step(1).min(5_000).default(45_000),
    idleSessionTtlMs: z.number().step(1).min(10_000).default(8 * 60_000),
    subagentSessionTtlMs: z.number().step(1).min(5_000).default(45_000),
    parkSettleMs: z.number().step(1).min(0).max(5_000).default(250),
    warmup: z.boolean().default(true),
    hiddenModels: z.array(z.string()).default([]),
    visibleModels: z.array(z.string()).default([]).volatile(),
    accounts: z.array(z.object({
        id: z.string().default(''),
        displayName: z.string().default(''),
        home: z.string().default(''),
        enabled: z.boolean().default(true),
        env: z.dict(z.string(), z.string()).default({}),
        contextWindow: z.number().step(1).min(0).max(1_048_576).default(0),
        visibleModels: z.array(z.string()).default([]),
        priority: z.number().step(1).min(1).max(999).default(1),
        weight: z.number().step(1).min(1).max(100).default(1),
    })).default([]).volatile(),
    useSystemAccount: z.boolean().default(true),
    systemProfile: z.object({
        env: z.dict(z.string(), z.string()).default({}),
        contextWindow: z.number().step(1).min(0).max(1_048_576).default(0),
        visibleModels: z.array(z.string()).default([]),
        priority: z.number().step(1).min(1).max(999).default(1),
        weight: z.number().step(1).min(1).max(100).default(1),
    }).default({}).volatile(),
    rotateOnRateLimit: z.boolean().default(false).volatile(),
    checkin: z.object({
        enabled: z.boolean().default(false),
        time: z.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).default('10:05'),
    }).default({}).volatile(),
    // The published schemastery declarations type `.volatile()` fields as plain values.
});
/**
 * Read the current value of one possibly-volatile field.
 * @param value - plain value or volatile reference.
 * @returns the current value.
 */
export function current(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}
/**
 * Narrow an arbitrary effort id to a DSH effort.
 * @param value - requested effort id.
 * @returns the effort, or undefined when it is not one of {@link EFFORTS}.
 */
export function asEffort(value) {
    return EFFORTS.includes(value ?? '') ? value : undefined;
}
/**
 * Narrow an arbitrary transport id to a supported MCP transport mode.
 * @param value - configured transport id.
 * @returns the transport mode, or undefined when unknown.
 */
export function asMcpTransport(value) {
    return MCP_TRANSPORTS.includes(value ?? '') ? value : undefined;
}
