/**
 * Runtime orchestrator for `dsh-llm-trae`:
 * owns account profiles, credential refresh, model catalog, credit balance &
 * expiry scheduling, session stickiness, concurrency gating, and automatic
 * pre-output failover across accounts.
 * @module dsh-llm-trae/runtime
 */
import { mkdirSync } from 'node:fs';
import { QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
import { removeTraeCliHome } from "./acp-auth-sync.js";
import { TraeAcpRuntime } from "./acp-runtime.js";
import { TraeAuthManager, TraeCredentialStore, } from "./auth.js";
import { acpModelToEntry, availableModelRows, filterModelEntries, findModelEntry, TraeCatalog, } from "./catalog.js";
import { TraeCheckinService } from "./checkin.js";
import { asAcpPermissionMode, asAcpPermissionPolicy, asEffort, asEngineMode, asMcpTransport, current, isAcpEngine, normalizeCreditPolicy, resolveConfigDir, } from "./config.js";
import { TraeCreditsReader } from "./credits.js";
import { evaluateAcpGate, TraeEntitlementReader } from "./entitlement.js";
import { ACP_PLAN_REQUIRED_CODE, classifyAcpError, TraeError } from "./failure.js";
import { probeTraeBinary } from "./preflight.js";
import { TRAE_AGENT_HOST, TRAE_UG_HOST } from "./protocol.js";
import { buildTraeChatBody, openTraeChatStream } from "./trae-client.js";
const RATE_LIMIT_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000];
const HARD_CREDIT_COOLDOWN_MS = 12 * 3600_000;
const AUTH_COOLDOWN_MS = 24 * 3600_000;
/** Preset context-window choices exposed to the Settings dialog. */
export const CONTEXT_OPTIONS = [
    { value: 0, label: 'Auto (per model)' },
    { value: 1_048_576, label: '1M' },
    { value: 500_000, label: '500K' },
    { value: 200_000, label: '200K' },
];
function isCleanFinishChunk(chunk) {
    return chunk.type === 'finish' && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls' || chunk.reason.kind === 'max-tokens');
}
class Semaphore {
    active = 0;
    queue = [];
    max;
    constructor(max) {
        this.max = max;
    }
    async acquire(signal) {
        if (signal?.aborted)
            throw new TraeError('Request aborted', 'ABORTED', 'client');
        if (this.active < this.max) {
            this.active += 1;
            return () => this.release();
        }
        await new Promise((resolve, reject) => {
            const onAbort = () => {
                const idx = this.queue.indexOf(grant);
                if (idx >= 0)
                    this.queue.splice(idx, 1);
                reject(new TraeError('Request aborted while waiting for concurrency slot', 'ABORTED', 'client'));
            };
            const grant = () => {
                signal?.removeEventListener('abort', onAbort);
                this.active += 1;
                resolve();
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.queue.push(grant);
        });
        return () => this.release();
    }
    release() {
        this.active = Math.max(0, this.active - 1);
        const next = this.queue.shift();
        if (next !== undefined)
            next();
    }
}
function matchesAccountModels(modelId, allowlist) {
    if (allowlist.length === 0)
        return true;
    const lower = modelId.toLowerCase();
    for (const pat of allowlist) {
        const p = pat.trim().toLowerCase();
        if (p === '')
            continue;
        if (p.endsWith('*') ? lower.startsWith(p.slice(0, -1)) : lower === p)
            return true;
    }
    return false;
}
/** Central owner for TRAE accounts, catalog, credits, check-in, and streaming. */
export class TraeRuntime {
    config;
    configDir;
    store;
    auth;
    catalog;
    credits;
    checkin;
    entitlement;
    acp;
    readImage;
    fetchImpl;
    agentHost;
    probeBinary;
    log;
    onModelsChanged;
    semaphore;
    sessionAffinity = new Map();
    sessionUsage = new Map();
    cooldowns = new Map();
    lastUsedAt = new Map();
    contextWindowOverride;
    defaultEffortOverride;
    visibleModelsOverride;
    accountsOverride;
    creditPolicyOverride;
    rotateOnRateLimitOverride;
    checkinOverride;
    engineModeOverride;
    acpPermissionModeOverride;
    acpPermissionPolicyOverride;
    mcpTransportOverride;
    cliProbe;
    acpModels = [];
    lastError;
    initialCatalogPromise;
    constructor(options) {
        this.config = options.config;
        this.configDir = resolveConfigDir(options.config.configDir);
        mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.agentHost = (options.agentHost ?? TRAE_AGENT_HOST).replace(/\/$/, '');
        if (options.readImage !== undefined)
            this.readImage = options.readImage;
        if (options.log !== undefined)
            this.log = options.log;
        if (options.onModelsChanged !== undefined)
            this.onModelsChanged = options.onModelsChanged;
        this.probeBinary = options.binaryProbe ?? (() => probeTraeBinary(this.config.acpCommand));
        this.semaphore = new Semaphore(options.config.maxConcurrentRequests);
        this.store = new TraeCredentialStore(this.configDir);
        this.auth = new TraeAuthManager({
            store: this.store,
            fetchImpl: this.fetchImpl,
            ...(options.consoleHost === undefined ? {} : { consoleHost: options.consoleHost }),
            ...(options.ugHost === undefined ? {} : { ugHost: options.ugHost }),
            ...(options.oauthHost === undefined ? {} : { oauthHost: options.oauthHost }),
            ...(this.log === undefined ? {} : { log: this.log }),
        });
        this.catalog = new TraeCatalog(this.configDir, {
            ...(options.agentHost === undefined ? {} : { agentHost: options.agentHost }),
            ...(options.workHost === undefined ? {} : { workHost: options.workHost }),
        });
        this.credits = new TraeCreditsReader({
            ugHost: options.ugHost ?? TRAE_UG_HOST,
            fetchImpl: this.fetchImpl,
        });
        this.entitlement = new TraeEntitlementReader({
            ugHost: options.ugHost ?? TRAE_UG_HOST,
            fetchImpl: this.fetchImpl,
        });
        this.checkin = new TraeCheckinService({
            configDir: this.configDir,
            ugHost: options.ugHost ?? TRAE_UG_HOST,
            fetchImpl: this.fetchImpl,
            targets: () => this.checkinTargets(),
            schedule: () => this.currentCheckinConfig(),
            ...(this.log === undefined ? {} : { log: this.log }),
        });
        this.acp = options.acpRuntime ?? new TraeAcpRuntime({
            configDir: this.configDir,
            binaryProbe: () => this.acpCliProbe(),
            acpEnv: () => ({ ...this.config.acpEnv }),
            permissionMode: () => this.acpPermissionMode(),
            permissionPolicy: () => this.acpPermissionPolicy(),
            mcpTransport: () => this.mcpTransport(),
            maxLiveSessions: this.config.maxLiveSessions,
            maxConcurrentPerAccount: this.config.maxConcurrentPerAccount,
            idleSessionTtlMs: this.config.idleSessionTtlMs,
            subagentSessionTtlMs: this.config.subagentSessionTtlMs,
            acpMaxIdleMs: this.config.acpMaxIdleMs,
            ...(options.subprocess === undefined ? {} : { subprocess: options.subprocess }),
            ...(options.readImage === undefined ? {} : { readImage: options.readImage }),
            ...(this.log === undefined ? {} : { log: this.log }),
        });
    }
    configuredContextWindow() {
        return this.contextWindowOverride ?? current(this.config.contextWindow);
    }
    defaultEffort() {
        return this.defaultEffortOverride ?? asEffort(current(this.config.defaultEffort)) ?? 'high';
    }
    visibleModels() {
        return this.visibleModelsOverride ?? [...current(this.config.visibleModels)];
    }
    creditPolicy() {
        return this.creditPolicyOverride ?? normalizeCreditPolicy(current(this.config.creditPolicy));
    }
    rotateOnRateLimit() {
        return this.rotateOnRateLimitOverride ?? (current(this.config.rotateOnRateLimit) !== false);
    }
    configuredEngineMode() {
        return this.engineModeOverride ?? asEngineMode(current(this.config.engineMode)) ?? 'solo';
    }
    /** Effective engine mode; fail-closed to `solo` whenever the ACP plan gate is locked. */
    effectiveEngineMode() {
        return this.acpGate().effectiveEngineMode;
    }
    acpPermissionMode() {
        return this.acpPermissionModeOverride ?? asAcpPermissionMode(current(this.config.acpPermissionMode)) ?? 'auto';
    }
    acpPermissionPolicy() {
        return this.acpPermissionPolicyOverride ?? asAcpPermissionPolicy(current(this.config.acpPermissionPolicy)) ?? 'ask-dsh';
    }
    mcpTransport() {
        return this.mcpTransportOverride ?? asMcpTransport(current(this.config.mcpTransport)) ?? 'auto';
    }
    /** Refresh the cached local TRAE CLI probe by invoking `--version` again. */
    refreshCliProbe() {
        this.cliProbe = this.probeBinary();
        return this.cliProbe;
    }
    /** Cached local TRAE CLI probe, probing lazily on first use. */
    acpCliProbe() {
        return this.cliProbe ?? this.refreshCliProbe();
    }
    /** Evaluate the fail-closed pool-level ACP plan gate from cached entitlements and CLI probe. */
    acpGate() {
        const probe = this.acpCliProbe();
        const accounts = this.accountProfiles().map((profile) => {
            const cred = this.store.get(profile.id);
            const entitlement = cred === undefined ? undefined : this.entitlement.peek(profile.id, cred.uid);
            return {
                id: profile.id,
                enabled: profile.enabled,
                signedIn: cred !== undefined,
                ...(entitlement === undefined ? {} : { entitlement }),
            };
        });
        return evaluateAcpGate({
            configuredEngineMode: this.configuredEngineMode(),
            accounts,
            cli: {
                found: probe.found,
                ...(probe.path === undefined ? {} : { path: probe.path }),
                ...(probe.version === undefined ? {} : { version: probe.version }),
                ...(probe.source === undefined ? {} : { source: probe.source }),
            },
        });
    }
    activeModelEntries() {
        return isAcpEngine(this.effectiveEngineMode()) && this.acpModels.length > 0
            ? this.acpModels
            : this.catalog.all();
    }
    /** Models served by the currently effective engine (`acp_native`/`acp_bridge` use ACP discovery). */
    listActiveModels() {
        return filterModelEntries(this.activeModelEntries(), {
            hiddenModels: this.config.hiddenModels,
            visibleModels: this.visibleModels(),
        });
    }
    /** Resolve one active model entry (falls back to the shared safe default for unknown ids). */
    findActiveModel(modelId) {
        return findModelEntry(this.activeModelEntries(), modelId);
    }
    /** Active model picker rows (`MS.ModelSelectionBlock` shape). */
    availableActiveModels() {
        return availableModelRows(this.activeModelEntries(), {
            hiddenModels: this.config.hiddenModels,
            visibleModels: this.visibleModels(),
        });
    }
    currentCheckinConfig() {
        if (this.checkinOverride !== undefined)
            return this.checkinOverride;
        const raw = current(this.config.checkin);
        return { enabled: raw.enabled === true, time: raw.time || '09:00' };
    }
    setCheckinConfig(next) {
        const prev = this.currentCheckinConfig();
        this.checkinOverride = {
            enabled: next.enabled ?? prev.enabled,
            time: next.time ?? prev.time,
        };
        return this.checkinOverride;
    }
    /** Effective context window for `modelId` (global override if > 0, else model metadata). */
    contextWindowFor(modelId) {
        const override = this.configuredContextWindow();
        if (override > 0)
            return override;
        return this.findActiveModel(modelId).contextWindow;
    }
    /** Effective list of declared + stored account profiles. */
    accountProfiles() {
        const configured = this.accountsOverride ?? [...current(this.config.accounts)];
        const byId = new Map();
        for (let i = 0; i < configured.length; i += 1) {
            const item = configured[i];
            const id = item.id.trim() || `acc-${String(i + 1)}`;
            if (!byId.has(id)) {
                byId.set(id, { ...item, id });
            }
        }
        for (const cred of this.store.list()) {
            if (!byId.has(cred.accountId)) {
                byId.set(cred.accountId, {
                    id: cred.accountId,
                    displayName: cred.nickname || cred.uid || cred.accountId,
                    enabled: true,
                    contextWindow: 0,
                    visibleModels: [],
                    priority: 1,
                    weight: 1,
                });
            }
        }
        return [...byId.values()];
    }
    checkinTargets() {
        const out = [];
        for (const profile of this.accountProfiles()) {
            if (!profile.enabled)
                continue;
            const cred = this.store.get(profile.id);
            if (cred === undefined)
                continue;
            out.push({
                id: profile.id,
                label: profile.displayName || cred.nickname || cred.uid || profile.id,
                uid: cred.uid,
                credential: () => this.auth.ensureFreshCredential(profile.id),
            });
        }
        return out;
    }
    async awaitInitialCatalog() {
        if (this.initialCatalogPromise !== undefined) {
            await this.initialCatalogPromise;
        }
    }
    /** Warm up model catalog, credits, plan entitlements, and ACP availability at boot. */
    async warmupOnBoot() {
        const run = (async () => {
            const gateBefore = this.acpGate();
            this.refreshCliProbe();
            const signedAccounts = this.accountProfiles().filter(p => p.enabled && this.store.get(p.id) !== undefined);
            let catalogChanged = false;
            if (signedAccounts.length > 0) {
                let refreshed = false;
                let firstError;
                for (const account of signedAccounts) {
                    try {
                        const cred = await this.auth.ensureFreshCredential(account.id);
                        await this.catalog.refreshFromAccount(cred, this.fetchImpl);
                        this.lastError = undefined;
                        catalogChanged = true;
                        refreshed = true;
                        break;
                    }
                    catch (error) {
                        firstError ??= error instanceof Error ? error.message : String(error);
                    }
                }
                if (!refreshed && firstError !== undefined) {
                    this.lastError = firstError;
                    this.log?.warn(`dsh-llm-trae: catalog refresh failed: ${this.lastError}`);
                }
                await Promise.allSettled(signedAccounts.map(async (p) => {
                    try {
                        const cred = await this.auth.ensureFreshCredential(p.id);
                        const label = p.displayName || cred.nickname || cred.uid || p.id;
                        const snap = await this.credits.read(p.id, label, cred, { horizonDays: this.creditPolicy().horizonDays });
                        await this.entitlement.read(p.id, cred, {
                            subscriptionPacks: snap?.subscriptionPacks ?? [],
                        });
                    }
                    catch { /* per-account credits/plan probe is best-effort */ }
                }));
            }
            const gate = this.acpGate();
            let acpChanged = false;
            if (gate.unlocked) {
                acpChanged = await this.refreshAcpModelsBestEffort();
            }
            else if (this.acpModels.length > 0) {
                this.acpModels = [];
                acpChanged = true;
            }
            const gateAfter = this.acpGate();
            const gateChanged = gateBefore.unlocked !== gateAfter.unlocked
                || gateBefore.gateState !== gateAfter.gateState
                || gateBefore.effectiveEngineMode !== gateAfter.effectiveEngineMode
                || gateBefore.availableEngineModes.join(',') !== gateAfter.availableEngineModes.join(',');
            if (catalogChanged || gateChanged || acpChanged)
                this.onModelsChanged?.();
            return this.status();
        })();
        this.initialCatalogPromise = run.then(() => undefined, () => undefined);
        return await run;
    }
    async refreshAcpModelsFor(accountId, cred) {
        try {
            const discovered = await this.acp.discoverModels(accountId, cred);
            const entries = discovered.map(acpModelToEntry);
            if (entries.length === 0)
                return false;
            this.acpModels = entries;
            return true;
        }
        catch (error) {
            this.log?.warn(`dsh-llm-trae: ACP model discovery failed: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }
    async refreshAcpModelsBestEffort(preferredAccountId, notify = false) {
        const profiles = this.accountProfiles().filter(p => p.enabled && this.store.get(p.id) !== undefined);
        const ordered = preferredAccountId === undefined
            ? profiles
            : [
                ...profiles.filter(p => p.id === preferredAccountId),
                ...profiles.filter(p => p.id !== preferredAccountId),
            ];
        for (const profile of ordered) {
            let cred;
            try {
                cred = await this.auth.ensureFreshCredential(profile.id);
            }
            catch {
                continue;
            }
            if (this.entitlement.peek(profile.id, cred.uid)?.acpAllowed !== true)
                continue;
            const updated = await this.refreshAcpModelsFor(profile.id, cred);
            if (updated) {
                if (notify)
                    this.onModelsChanged?.();
                return true;
            }
        }
        return false;
    }
    /** Apply live configuration overrides and return updated status. */
    configure(patch) {
        const requestedMode = patch.engineMode === undefined ? undefined : asEngineMode(patch.engineMode);
        if (patch.engineMode !== undefined && requestedMode === undefined) {
            throw new TypeError('Invalid engineMode');
        }
        if (requestedMode !== undefined && isAcpEngine(requestedMode)) {
            const gate = this.acpGate();
            if (!gate.unlocked) {
                throw new TraeError(gate.reason ?? '当前套餐未开放 TRAE CLI (ACP)', ACP_PLAN_REQUIRED_CODE, 'plan_required', { status: 403 });
            }
        }
        const requestedPermissionMode = patch.acpPermissionMode === undefined ? undefined : asAcpPermissionMode(patch.acpPermissionMode);
        if (patch.acpPermissionMode !== undefined && requestedPermissionMode === undefined) {
            throw new TypeError('Invalid acpPermissionMode');
        }
        const requestedPermissionPolicy = patch.acpPermissionPolicy === undefined ? undefined : asAcpPermissionPolicy(patch.acpPermissionPolicy);
        if (patch.acpPermissionPolicy !== undefined && requestedPermissionPolicy === undefined) {
            throw new TypeError('Invalid acpPermissionPolicy');
        }
        const requestedMcpTransport = patch.mcpTransport === undefined ? undefined : asMcpTransport(patch.mcpTransport);
        if (patch.mcpTransport !== undefined && requestedMcpTransport === undefined) {
            throw new TypeError('Invalid mcpTransport');
        }
        if (patch.contextWindow !== undefined) {
            const previous = this.configuredContextWindow();
            this.contextWindowOverride = patch.contextWindow;
            if (patch.contextWindow !== previous)
                this.onModelsChanged?.();
        }
        if (patch.defaultEffort !== undefined)
            this.defaultEffortOverride = patch.defaultEffort;
        if (patch.visibleModels !== undefined) {
            this.visibleModelsOverride = [...patch.visibleModels];
            this.onModelsChanged?.();
        }
        if (patch.accounts !== undefined) {
            const wasUnlocked = this.acpGate().unlocked;
            const previousEnabled = new Map(this.accountProfiles().map(p => [p.id, p.enabled]));
            this.accountsOverride = patch.accounts.map((acc, idx) => ({
                ...acc,
                id: acc.id.trim() || `acc-${String(idx + 1)}`,
            }));
            for (const account of this.accountsOverride) {
                if (previousEnabled.get(account.id) === true && !account.enabled) {
                    void this.acp.evictAccount(account.id);
                }
            }
            const nowUnlocked = this.acpGate().unlocked;
            if (wasUnlocked !== nowUnlocked) {
                if (!nowUnlocked)
                    this.acpModels = [];
                this.onModelsChanged?.();
            }
        }
        if (patch.creditPolicy !== undefined)
            this.creditPolicyOverride = normalizeCreditPolicy(patch.creditPolicy);
        if (patch.rotateOnRateLimit !== undefined)
            this.rotateOnRateLimitOverride = patch.rotateOnRateLimit;
        if (requestedMode !== undefined) {
            const previousMode = this.configuredEngineMode();
            this.engineModeOverride = requestedMode;
            if (previousMode !== requestedMode) {
                void this.acp.evictIdle();
                if (isAcpEngine(requestedMode) && this.acpModels.length === 0) {
                    void this.refreshAcpModelsBestEffort(undefined, true).catch(() => undefined);
                }
                this.onModelsChanged?.();
            }
        }
        if (requestedPermissionMode !== undefined)
            this.acpPermissionModeOverride = requestedPermissionMode;
        if (requestedPermissionPolicy !== undefined)
            this.acpPermissionPolicyOverride = requestedPermissionPolicy;
        if (requestedMcpTransport !== undefined)
            this.mcpTransportOverride = requestedMcpTransport;
        return this.status();
    }
    /** Start browser PKCE OAuth flow for `accountId` (auto-assigns an id if omitted). */
    async beginLogin(accountId) {
        const id = this.resolveOrCreateAccountId(accountId);
        return await this.auth.beginLogin(id);
    }
    async submitCallback(accountId, callbackUrl) {
        const res = await this.auth.submitCallbackUrl(accountId, callbackUrl);
        if (res.state === 'ok')
            await this.onAccountSignedIn(accountId);
        return res;
    }
    async pollLogin(accountId) {
        const res = await this.auth.pollLogin(accountId);
        if (res.state === 'ok')
            await this.onAccountSignedIn(accountId);
        return res;
    }
    cancelLogin(accountId) {
        this.auth.cancelLogin(accountId);
    }
    async importToken(accountId, rawToken) {
        const id = this.resolveOrCreateAccountId(accountId);
        await this.auth.importToken(id, rawToken);
        await this.onAccountSignedIn(id);
        return this.status();
    }
    async refreshAccount(accountId) {
        const cred = await this.auth.ensureFreshCredential(accountId, true);
        this.cooldowns.delete(accountId);
        const profile = this.accountProfiles().find(p => p.id === accountId);
        const label = profile?.displayName || cred.nickname || cred.uid || accountId;
        const snap = await this.credits.read(accountId, label, cred, { force: true, horizonDays: this.creditPolicy().horizonDays });
        await this.entitlement.read(accountId, cred, { force: true, subscriptionPacks: snap?.subscriptionPacks ?? [] });
        this.refreshCliProbe();
        try {
            await this.catalog.refreshFromAccount(cred, this.fetchImpl);
        }
        catch { /* keep existing catalog on transient error */ }
        if (this.acpGate().unlocked && this.entitlement.peek(accountId, cred.uid)?.acpAllowed === true) {
            await this.refreshAcpModelsFor(accountId, cred);
        }
        this.onModelsChanged?.();
        return this.status();
    }
    deleteAccount(accountId) {
        const wasUnlocked = this.acpGate().unlocked;
        this.auth.cancelLogin(accountId);
        this.store.delete(accountId);
        this.cooldowns.delete(accountId);
        this.entitlement.clear(accountId);
        try {
            removeTraeCliHome(this.configDir, accountId);
        }
        catch { /* best-effort isolated home cleanup */ }
        void this.acp.evictAccount(accountId);
        for (const [sid, bound] of this.sessionAffinity.entries()) {
            if (bound === accountId)
                this.sessionAffinity.delete(sid);
        }
        const next = this.accountProfiles().filter(p => p.id !== accountId);
        this.accountsOverride = next;
        const nowUnlocked = this.acpGate().unlocked;
        if (wasUnlocked !== nowUnlocked) {
            if (!nowUnlocked)
                this.acpModels = [];
            this.onModelsChanged?.();
        }
        return this.status();
    }
    resolveOrCreateAccountId(accountId) {
        const trimmed = (accountId ?? '').trim();
        if (trimmed !== '') {
            const profiles = this.accountProfiles();
            if (!profiles.some(p => p.id === trimmed)) {
                this.accountsOverride = [
                    ...profiles,
                    { id: trimmed, displayName: '', enabled: true, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
                ];
            }
            return trimmed;
        }
        const existing = new Set(this.accountProfiles().map(p => p.id));
        let idx = existing.size + 1;
        while (existing.has(`acc-${String(idx)}`))
            idx += 1;
        const generated = `acc-${String(idx)}`;
        this.accountsOverride = [
            ...this.accountProfiles(),
            { id: generated, displayName: '', enabled: true, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        ];
        return generated;
    }
    async onAccountSignedIn(accountId) {
        this.cooldowns.delete(accountId);
        const cred = this.store.get(accountId);
        if (cred === undefined)
            return;
        const profiles = this.accountProfiles();
        const target = profiles.find(p => p.id === accountId);
        if (target !== undefined && target.displayName.trim() === '' && (cred.nickname !== '' || cred.uid !== '')) {
            this.accountsOverride = profiles.map(p => (p.id === accountId
                ? { ...p, displayName: cred.nickname || cred.uid }
                : p));
        }
        const label = target?.displayName || cred.nickname || cred.uid || accountId;
        this.entitlement.clear(accountId);
        const snap = await this.credits.read(accountId, label, cred, { force: true, horizonDays: this.creditPolicy().horizonDays });
        await this.entitlement.read(accountId, cred, { force: true, subscriptionPacks: snap?.subscriptionPacks ?? [] });
        this.refreshCliProbe();
        if (!this.catalog.observed) {
            try {
                await this.catalog.refreshFromAccount(cred, this.fetchImpl);
            }
            catch { /* keep fallback catalog */ }
        }
        if (this.acpGate().unlocked && this.acpModels.length === 0) {
            await this.refreshAcpModelsBestEffort(accountId);
        }
        this.onModelsChanged?.();
    }
    /** Return credits snapshot for the requested account or session's active account. */
    async creditsFor(request = {}) {
        const profiles = this.accountProfiles();
        let targetId = request.accountId;
        if (targetId === undefined && request.sessionId !== undefined) {
            targetId = this.sessionAffinity.get(request.sessionId);
        }
        if (targetId === undefined) {
            const signed = profiles.find(p => p.enabled && this.store.get(p.id) !== undefined)
                ?? profiles.find(p => this.store.get(p.id) !== undefined);
            targetId = signed?.id;
        }
        if (targetId === undefined) {
            return {
                accountId: '',
                accountLabel: '',
                status: 'error',
                usable: 0,
                unusable: 0,
                packages: [],
                expiringCredits: 0,
                fetchedAt: Date.now(),
                stale: false,
                error: '请先在「设置 → TRAE」添加并登录账号',
            };
        }
        const profile = profiles.find(p => p.id === targetId);
        let cred;
        try {
            cred = await this.auth.ensureFreshCredential(targetId);
        }
        catch (error) {
            return {
                accountId: targetId,
                accountLabel: profile?.displayName || targetId,
                status: 'error',
                usable: 0,
                unusable: 0,
                packages: [],
                expiringCredits: 0,
                fetchedAt: Date.now(),
                stale: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
        const label = profile?.displayName || cred.nickname || cred.uid || targetId;
        return await this.credits.read(targetId, label, cred, {
            ...(request.force === undefined ? {} : { force: request.force }),
            horizonDays: this.creditPolicy().horizonDays,
        });
    }
    /** Return credit-expiry overview across all signed-in accounts. */
    creditExpiry() {
        const horizonDays = this.creditPolicy().horizonDays;
        const accounts = {};
        for (const profile of this.accountProfiles()) {
            if (this.store.get(profile.id) === undefined)
                continue;
            const snap = this.credits.peek(profile.id, horizonDays);
            if (snap === undefined)
                continue;
            accounts[profile.id] = {
                status: snap.status,
                expiring: snap.expiringCredits,
                ...(snap.soonestExpireAt === undefined ? {} : { nextExpiryAt: snap.soonestExpireAt }),
                ...(snap.stale ? { stale: true } : {}),
                ...(snap.error === undefined ? {} : { error: snap.error }),
            };
        }
        return { horizonDays, accounts };
    }
    /** Return session snapshot for the composer pill popover. */
    usageFor(sessionId) {
        return this.sessionUsage.get(sessionId) ?? null;
    }
    /** Build full status snapshot for Settings UI and diagnostics. */
    status() {
        const profiles = this.accountProfiles();
        const now = Date.now();
        const horizonDays = this.creditPolicy().horizonDays;
        const rows = profiles.map((profile) => {
            const cred = this.store.get(profile.id);
            const cd = this.cooldowns.get(profile.id);
            const activeCd = cd !== undefined && cd.until > now ? cd : undefined;
            const snap = this.credits.peek(profile.id, horizonDays);
            const entitlement = cred === undefined ? undefined : this.entitlement.peek(profile.id, cred.uid);
            return {
                id: profile.id,
                label: profile.displayName || cred?.nickname || cred?.uid || profile.id,
                uid: cred?.uid ?? '',
                nickname: cred?.nickname ?? '',
                enterpriseId: cred?.enterpriseId ?? '',
                signedIn: cred !== undefined,
                enabled: profile.enabled,
                contextWindow: profile.contextWindow,
                visibleModels: [...profile.visibleModels],
                priority: profile.priority,
                weight: profile.weight,
                ...(activeCd === undefined ? {} : { cooldownUntil: activeCd.until, cooldownReason: activeCd.reason }),
                ...(snap?.status === 'ok' ? {
                    usableCredits: snap.usable,
                    unusableCredits: snap.unusable,
                    ...(snap.soonestExpireAt === undefined ? {} : { soonestExpireAt: snap.soonestExpireAt }),
                } : {}),
                ...(entitlement === undefined ? {} : {
                    plan: entitlement.plan,
                    planLabel: entitlement.planLabel,
                    planStatus: entitlement.status,
                    ...(entitlement.validUntil === undefined ? {} : { planValidUntil: entitlement.validUntil }),
                    acpEligibility: entitlement.acpEligibility,
                    acpAllowed: entitlement.acpAllowed,
                    entitlementSource: entitlement.source,
                    ...(entitlement.reason === undefined ? {} : { entitlementReason: entitlement.reason }),
                    entitlementCheckedAt: entitlement.checkedAt,
                }),
            };
        });
        const hasSignedIn = rows.some(r => r.signedIn && r.enabled);
        const state = this.lastError !== undefined && !hasSignedIn
            ? 'error'
            : (hasSignedIn ? 'ready' : 'idle');
        const visibleModels = this.visibleModels();
        const gate = this.acpGate();
        const probe = this.acpCliProbe();
        const activeEntries = this.activeModelEntries();
        return {
            state,
            provider: this.config.provider,
            displayName: this.config.displayName,
            configDir: this.configDir,
            configuredContextWindow: this.configuredContextWindow(),
            defaultEffort: this.defaultEffort(),
            visibleModels,
            creditPolicy: this.creditPolicy(),
            rotateOnRateLimit: this.rotateOnRateLimit(),
            models: [...activeEntries],
            availableModels: availableModelRows(activeEntries, {
                hiddenModels: this.config.hiddenModels,
                visibleModels,
            }),
            accounts: rows,
            ...(this.lastError === undefined ? {} : { error: this.lastError }),
            engineMode: gate.effectiveEngineMode,
            configuredEngineMode: gate.configuredEngineMode,
            engineModes: [...gate.availableEngineModes],
            acpGate: gate,
            acpCli: {
                found: probe.found,
                ...(probe.path === undefined ? {} : { path: probe.path }),
                ...(probe.version === undefined ? {} : { version: probe.version }),
                ...(probe.source === undefined ? {} : { source: probe.source }),
                ...(probe.error === undefined ? {} : { error: probe.error }),
                installHint: probe.installHint,
            },
            acpPermissionMode: this.acpPermissionMode(),
            acpPermissionPolicy: this.acpPermissionPolicy(),
            mcpTransport: this.mcpTransport(),
            contextOptions: CONTEXT_OPTIONS.map(option => ({ ...option })),
        };
    }
    /** Send a minimal `ping` probe to test whether `accountId` can serve `modelId`. */
    async testModel(accountId, modelId) {
        const mode = this.effectiveEngineMode();
        if (isAcpEngine(mode))
            return await this.testAcpModel(mode, accountId, modelId);
        const cred = await this.auth.ensureFreshCredential(accountId);
        const entry = this.catalog.find(modelId);
        const body = await buildTraeChatBody({
            provider: this.config.provider,
            model: modelId,
            messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: ok' }] }],
            maxTokens: 16,
        }, entry);
        try {
            const iterable = await openTraeChatStream({
                cred,
                body,
                agentHost: this.agentHost,
                maxIdleMs: 30_000,
                fetchImpl: this.fetchImpl,
                resolveSessionUsage: false,
            });
            for await (const chunk of iterable) {
                if (chunk.type === 'finish') {
                    if (chunk.reason.kind === 'error') {
                        return { ok: false, model: entry.id, message: chunk.reason.failure.message };
                    }
                    return { ok: true, model: entry.id, message: '可用' };
                }
            }
            return { ok: true, model: entry.id, message: '可用' };
        }
        catch (error) {
            return { ok: false, model: entry.id, message: error instanceof Error ? error.message : String(error) };
        }
    }
    /** Probe one account over the ACP channel after verifying plan entitlement and CLI presence. */
    async testAcpModel(mode, accountId, modelId) {
        let cred;
        try {
            cred = await this.auth.ensureFreshCredential(accountId);
            const entitlement = await this.entitlement.read(accountId, cred, { force: true });
            if (!entitlement.acpAllowed) {
                return { ok: false, model: modelId, message: entitlement.reason ?? '当前套餐未开放 TRAE CLI (ACP)' };
            }
            const probe = this.refreshCliProbe();
            if (!probe.found) {
                return { ok: false, model: modelId, message: probe.error ?? `TRAE CLI not found: ${probe.installHint}` };
            }
            const entry = this.findActiveModel(modelId);
            const contextWindowMode = this.configuredContextWindow() >= 500_000 ? 'max' : 'standard';
            const options = {
                provider: this.config.provider,
                model: modelId,
                messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: ok' }] }],
            };
            const iterable = this.acp.streamTurn({
                options,
                mode,
                accountId,
                cred,
                modelId: entry.id,
                contextWindowMode,
            });
            for await (const chunk of iterable) {
                if (chunk.type === 'finish') {
                    if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
                        return { ok: false, model: entry.id, message: chunk.reason.failure.message };
                    }
                    return { ok: true, model: entry.id, message: '可用' };
                }
            }
            return { ok: true, model: entry.id, message: '可用' };
        }
        catch (error) {
            const traeErr = classifyAcpError(error);
            if (traeErr.kind === 'plan_required' && cred !== undefined) {
                try {
                    this.entitlement.markRuntimeAcpDenied(accountId, cred.uid, traeErr.message);
                    await this.acp.evictAccount(accountId);
                    if (!this.acpGate().unlocked)
                        this.acpModels = [];
                    this.onModelsChanged?.();
                }
                catch { /* best-effort denial backstop */ }
            }
            return { ok: false, model: modelId, message: traeErr.message };
        }
    }
    /** Stream one DSH model turn with automatic pre-output account-pool failover. */
    async *stream(options) {
        const release = await this.semaphore.acquire(options.signal);
        try {
            const mode = this.effectiveEngineMode();
            if (isAcpEngine(mode)) {
                yield* this.streamAcp(options, mode);
                return;
            }
            const modelEntry = this.catalog.find(options.model);
            const candidates = this.selectCandidates(options.model, options.sessionId);
            if (candidates.length === 0) {
                throw this.noCandidateError(options.model);
            }
            const maxAttempts = Math.min(candidates.length, 4);
            let lastError;
            for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
                const account = candidates[attempt];
                let cred;
                try {
                    cred = await this.auth.ensureFreshCredential(account.id);
                }
                catch (err) {
                    const authErr = err instanceof TraeError
                        ? err
                        : new TraeError(err instanceof Error ? err.message : String(err), 'AUTH', 'auth', { status: 401, cause: err });
                    this.markCooldown(account.id, authErr);
                    lastError = authErr;
                    continue;
                }
                const body = await buildTraeChatBody(options, modelEntry, this.readImage);
                let iterable;
                try {
                    iterable = await this.openWithSingle401Retry(account.id, cred, body, options.signal);
                }
                catch (err) {
                    const traeErr = err instanceof TraeError
                        ? err
                        : new TraeError(err instanceof Error ? err.message : String(err), 'TRANSPORT', 'server', { cause: err });
                    lastError = traeErr;
                    if (traeErr.accountFailover) {
                        this.markCooldown(account.id, traeErr);
                        if (options.sessionId !== undefined)
                            this.sessionAffinity.delete(options.sessionId);
                        const mayRotate = traeErr.kind !== 'soft_rate' || this.rotateOnRateLimit();
                        if (mayRotate && attempt + 1 < maxAttempts) {
                            this.log?.warn(`dsh-llm-trae: failover from "${account.id}" (${traeErr.kind}): ${traeErr.message}`);
                            continue;
                        }
                    }
                    throw traeErr;
                }
                // Pre-output peek succeeded: bind session affinity and stream chunks.
                this.lastUsedAt.set(account.id, Date.now());
                if (options.sessionId !== undefined) {
                    this.sessionAffinity.set(options.sessionId, account.id);
                    const planLabel = this.entitlement.peek(account.id, cred.uid)?.planLabel;
                    this.sessionUsage.set(options.sessionId, {
                        sessionId: options.sessionId,
                        accountId: account.id,
                        accountLabel: account.displayName || cred.nickname || cred.uid || account.id,
                        model: modelEntry.id,
                        updatedAt: new Date().toISOString(),
                        engineMode: 'solo',
                        ...(planLabel === undefined ? {} : { planLabel }),
                    });
                }
                let cleanFinish = false;
                for await (const chunk of iterable) {
                    if (chunk.type === 'finish' && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls' || chunk.reason.kind === 'max-tokens')) {
                        cleanFinish = true;
                    }
                    yield chunk;
                }
                if (cleanFinish) {
                    this.cooldowns.delete(account.id);
                    this.lastError = undefined;
                }
                return;
            }
            throw lastError ?? new TraeError('All TRAE pool accounts failed', 'PROVIDER_ERROR', 'server', { status: 503 });
        }
        finally {
            release();
        }
    }
    async *streamAcp(options, mode) {
        const entry = this.findActiveModel(options.model);
        const candidates = this.selectCandidates(options.model, options.sessionId, { requireAcp: true });
        if (candidates.length === 0) {
            const gate = this.acpGate();
            if (!gate.unlocked) {
                throw new TraeError(gate.reason ?? '当前套餐未开放 TRAE CLI (ACP)', ACP_PLAN_REQUIRED_CODE, 'plan_required', { status: 403 });
            }
            throw this.noCandidateError(options.model);
        }
        const maxAttempts = Math.min(candidates.length, 4);
        const configuredContext = this.configuredContextWindow();
        const effort = asEffort(typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined);
        const contextWindowMode = (effort === 'max' || configuredContext >= 500_000) ? 'max' : 'standard';
        let lastError;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const account = candidates[attempt];
            let cred;
            try {
                cred = await this.auth.ensureFreshCredential(account.id);
            }
            catch (err) {
                const authErr = err instanceof TraeError
                    ? err
                    : new TraeError(err instanceof Error ? err.message : String(err), 'AUTH', 'auth', { status: 401, cause: err });
                this.markCooldown(account.id, authErr);
                lastError = authErr;
                continue;
            }
            if (this.entitlement.peek(account.id, cred.uid)?.acpAllowed !== true) {
                const gate = this.acpGate();
                lastError = new TraeError(gate.reason ?? '当前套餐未开放 TRAE CLI (ACP)', ACP_PLAN_REQUIRED_CODE, 'plan_required', { status: 403 });
                continue;
            }
            const started = await this.startAcpAttempt({
                options,
                mode,
                accountId: account.id,
                cred,
                modelId: entry.id,
                ...(effort === undefined ? {} : { effort }),
                contextWindowMode,
            });
            if (started.status === 'error') {
                const traeErr = started.error;
                if (traeErr.kind === 'plan_required') {
                    this.entitlement.markRuntimeAcpDenied(account.id, started.cred.uid, traeErr.message);
                    await this.acp.evictAccount(account.id);
                    if (options.sessionId !== undefined)
                        this.sessionAffinity.delete(options.sessionId);
                    if (!this.acpGate().unlocked)
                        this.acpModels = [];
                    this.onModelsChanged?.();
                    lastError = traeErr;
                    if (attempt + 1 < maxAttempts) {
                        this.log?.warn(`dsh-llm-trae: failover from "${account.id}" (plan_required): ${traeErr.message}`);
                        continue;
                    }
                    throw traeErr;
                }
                if (traeErr.accountFailover) {
                    this.markCooldown(account.id, traeErr);
                    if (options.sessionId !== undefined)
                        this.sessionAffinity.delete(options.sessionId);
                    lastError = traeErr;
                    const mayRotate = traeErr.kind !== 'soft_rate' || this.rotateOnRateLimit();
                    if (mayRotate && attempt + 1 < maxAttempts) {
                        this.log?.warn(`dsh-llm-trae: failover from "${account.id}" (${traeErr.kind}): ${traeErr.message}`);
                        continue;
                    }
                    throw traeErr;
                }
                throw traeErr;
            }
            const { iterator, first, cred: activeCred } = started;
            this.lastUsedAt.set(account.id, Date.now());
            if (options.sessionId !== undefined) {
                this.sessionAffinity.set(options.sessionId, account.id);
                const planLabel = this.entitlement.peek(account.id, activeCred.uid)?.planLabel;
                this.sessionUsage.set(options.sessionId, {
                    sessionId: options.sessionId,
                    accountId: account.id,
                    accountLabel: account.displayName || activeCred.nickname || activeCred.uid || account.id,
                    model: entry.id,
                    updatedAt: new Date().toISOString(),
                    engineMode: mode,
                    ...(planLabel === undefined ? {} : { planLabel }),
                });
            }
            let cleanFinish = isCleanFinishChunk(first);
            yield first;
            try {
                for (;;) {
                    const next = await iterator.next();
                    if (next.done === true)
                        break;
                    const chunk = next.value;
                    if (isCleanFinishChunk(chunk))
                        cleanFinish = true;
                    yield chunk;
                }
            }
            catch (err) {
                throw err instanceof TraeError ? err : classifyAcpError(err);
            }
            if (cleanFinish) {
                this.cooldowns.delete(account.id);
                this.lastError = undefined;
            }
            return;
        }
        throw lastError ?? new TraeError('All TRAE ACP pool accounts failed', 'PROVIDER_ERROR', 'server', { status: 503 });
    }
    async startAcpAttempt(params) {
        let cred = params.cred;
        for (let retry = 0; retry <= 1; retry += 1) {
            const turn = await this.startAcpTurn({
                options: params.options,
                mode: params.mode,
                accountId: params.accountId,
                cred,
                modelId: params.modelId,
                ...(params.effort === undefined ? {} : { effort: params.effort }),
                contextWindowMode: params.contextWindowMode,
            });
            if (turn.kind === 'ok')
                return { status: 'ok', iterator: turn.iterator, first: turn.first, cred };
            if (turn.kind === 'empty') {
                return {
                    status: 'error',
                    error: new TraeError('TRAE CLI ACP returned an empty turn', 'PROVIDER_ERROR', 'server', { status: 503 }),
                    cred,
                };
            }
            if (turn.error.kind === 'auth' && retry === 0 && cred.refreshToken !== '') {
                try {
                    cred = await this.auth.ensureFreshCredential(params.accountId, true);
                    continue;
                }
                catch (refreshErr) {
                    const wrapped = refreshErr instanceof TraeError
                        ? refreshErr
                        : new TraeError(refreshErr instanceof Error ? refreshErr.message : String(refreshErr), 'AUTH', 'auth', { status: 401, cause: refreshErr });
                    return { status: 'error', error: wrapped, cred };
                }
            }
            return { status: 'error', error: turn.error, cred };
        }
        return {
            status: 'error',
            error: new TraeError('TRAE CLI ACP authentication failed', 'AUTH', 'auth', { status: 401 }),
            cred,
        };
    }
    async startAcpTurn(params) {
        let iterator;
        try {
            const stream = this.acp.streamTurn({
                options: params.options,
                mode: params.mode,
                accountId: params.accountId,
                cred: params.cred,
                modelId: params.modelId,
                ...(params.effort === undefined ? {} : { effort: params.effort }),
                contextWindowMode: params.contextWindowMode,
            });
            iterator = stream[Symbol.asyncIterator]();
        }
        catch (error) {
            return { kind: 'error', error: classifyAcpError(error) };
        }
        try {
            const first = await iterator.next();
            if (first.done === true)
                return { kind: 'empty' };
            return { kind: 'ok', iterator, first: first.value };
        }
        catch (error) {
            try {
                await iterator.return?.();
            }
            catch { /* generator already closed */ }
            return { kind: 'error', error: classifyAcpError(error) };
        }
    }
    async openWithSingle401Retry(accountId, cred, body, signal) {
        try {
            return await openTraeChatStream({
                cred,
                body,
                agentHost: this.agentHost,
                maxIdleMs: this.config.maxIdleMs,
                fetchImpl: this.fetchImpl,
                ...(signal === undefined ? {} : { signal }),
            });
        }
        catch (err) {
            if (err instanceof TraeError && err.status === 401 && cred.refreshToken !== '') {
                const refreshed = await this.auth.ensureFreshCredential(accountId, true);
                return await openTraeChatStream({
                    cred: refreshed,
                    body,
                    agentHost: this.agentHost,
                    maxIdleMs: this.config.maxIdleMs,
                    fetchImpl: this.fetchImpl,
                    ...(signal === undefined ? {} : { signal }),
                });
            }
            throw err;
        }
    }
    selectCandidates(modelId, sessionId, options = {}) {
        const now = Date.now();
        const policy = this.creditPolicy();
        const eligible = this.accountProfiles().filter((profile) => {
            if (!profile.enabled)
                return false;
            const cred = this.store.get(profile.id);
            if (cred === undefined)
                return false;
            if (options.requireAcp === true && this.entitlement.peek(profile.id, cred.uid)?.acpAllowed !== true)
                return false;
            if (!matchesAccountModels(modelId, profile.visibleModels))
                return false;
            const cd = this.cooldowns.get(profile.id);
            return cd === undefined || cd.until <= now;
        });
        const boundId = sessionId === undefined ? undefined : this.sessionAffinity.get(sessionId);
        eligible.sort((a, b) => {
            if (boundId !== undefined) {
                if (a.id === boundId && b.id !== boundId)
                    return -1;
                if (b.id === boundId && a.id !== boundId)
                    return 1;
            }
            if (a.priority !== b.priority)
                return a.priority - b.priority;
            const snapA = this.credits.peek(a.id, policy.horizonDays);
            const snapB = this.credits.peek(b.id, policy.horizonDays);
            if (policy.enabled) {
                const expA = snapA?.status === 'ok' ? snapA.expiringCredits : 0;
                const expB = snapB?.status === 'ok' ? snapB.expiringCredits : 0;
                if (expA !== expB)
                    return expB - expA;
                const soonA = snapA?.soonestExpireAt ? Date.parse(snapA.soonestExpireAt) : Number.POSITIVE_INFINITY;
                const soonB = snapB?.soonestExpireAt ? Date.parse(snapB.soonestExpireAt) : Number.POSITIVE_INFINITY;
                if (soonA !== soonB)
                    return soonA - soonB;
            }
            const remA = snapA?.status === 'ok' ? snapA.usable : 0;
            const remB = snapB?.status === 'ok' ? snapB.usable : 0;
            if (remA !== remB)
                return remB - remA;
            return (this.lastUsedAt.get(a.id) ?? 0) - (this.lastUsedAt.get(b.id) ?? 0);
        });
        return eligible;
    }
    noCandidateError(modelId) {
        const profiles = this.accountProfiles();
        if (profiles.length === 0 || profiles.every(p => this.store.get(p.id) === undefined)) {
            return new TraeError('No TRAE account is signed in. Open Settings → TRAE to sign in or import a token.', 'MISSING_CREDENTIAL', 'auth', { status: 401 });
        }
        const now = Date.now();
        const cooled = profiles
            .map(p => ({ p, cd: this.cooldowns.get(p.id) }))
            .filter((x) => x.cd !== undefined && x.cd.until > now);
        if (cooled.length > 0) {
            const earliest = cooled.sort((a, b) => a.cd.until - b.cd.until)[0];
            const message = `All TRAE accounts are cooling down (next retry at ${new Date(earliest.cd.until).toLocaleTimeString()}): ${earliest.cd.reason}`;
            return this.cooldownError(message, earliest.cd, now);
        }
        return new TraeError(`No enabled TRAE account allows model "${modelId}".`, 'MODEL_UNSUPPORTED', 'client', { status: 400 });
    }
    /** Map an active cooldown to the DSH failure code that caused it. */
    cooldownError(message, cd, now) {
        const retryAfterMs = Math.max(1, cd.until - now);
        if (cd.kind === 'soft_rate') {
            return new TraeError(message, 'RATE_LIMIT', 'soft_rate', { status: 429, retryAfterMs });
        }
        if (cd.kind === 'hard_credit') {
            return new TraeError(message, QUOTA_EXCEEDED_CODE, 'hard_credit', { status: 402, retryAfterMs });
        }
        if (cd.kind === 'auth') {
            return new TraeError(message, 'AUTH', 'auth', { status: 401, retryAfterMs });
        }
        return new TraeError(message, 'SERVER', 'server', { status: 503, retryAfterMs });
    }
    markCooldown(accountId, err) {
        const prev = this.cooldowns.get(accountId);
        const streak = (prev?.streak ?? 0) + 1;
        let durationMs;
        if (err.kind === 'auth') {
            durationMs = AUTH_COOLDOWN_MS;
        }
        else if (err.kind === 'hard_credit') {
            durationMs = HARD_CREDIT_COOLDOWN_MS;
        }
        else if (err.retryAfterMs !== undefined && err.retryAfterMs > 0) {
            durationMs = err.retryAfterMs;
        }
        else {
            const idx = Math.min(streak - 1, RATE_LIMIT_BACKOFF_MS.length - 1);
            durationMs = RATE_LIMIT_BACKOFF_MS[idx];
        }
        this.cooldowns.set(accountId, {
            until: Date.now() + durationMs,
            reason: err.message,
            streak,
            kind: err.kind,
        });
        this.lastError = err.message;
    }
    async dispose() {
        try {
            await this.acp.dispose();
        }
        finally {
            this.auth.dispose();
        }
    }
}
