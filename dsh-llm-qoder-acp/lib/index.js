/**
 * DeepSeek Harness primary-model provider for Qoder (`qodercn` CN / `qoder` Intl).
 *
 * Drives the local official Qoder CLI over ACP v1 (`--acp`), exposes DSH tools
 * through a loopback MCP bridge, and registers the `qoder` (or configured
 * provider) route with the LLM service. Authentication is the CLI's own login
 * (`qodercn login` / `qoder login`) or PAT/SAK environment entries; isolated
 * accounts use `QODER*_CONFIG_DIR` plus plain-file credential storage.
 * @module dsh-llm-qoder-acp
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QoderAdapter } from "./adapter.js";
import { QoderCheckinService, normalizeCheckinConfig } from "./checkin.js";
import { current } from "./config.js";
import { childEnvironment, prepareConfigDir, reapOrphanQoderProcesses, resolveConfigDir, resolveWindowsQoderArgv, } from "./preflight.js";
import { QoderRemote, registerRemote } from "./remote.js";
import { QoderRuntime, MAX_PROMPT_IMAGE_BYTES } from "./runtime.js";
import { siteProfile, withSiteEnvironment } from "./site.js";
export { Config } from "./config.js";
export const name = 'llm-qoder-acp';
export const inject = ['llm', 'subprocess'];
/** Check-in timer cadence; the service schedule decides whether a tick runs. */
const CHECKIN_TICK_MS = 60_000;
/** First tick after load, so a missed slot (sleep, restart) catches up promptly. */
const CHECKIN_BOOT_DELAY_MS = 15_000;
/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx, config) {
    const subprocess = ctx.get('subprocess');
    const attachments = () => ctx.get('attachments');
    const profile = siteProfile(config.site);
    const reaped = reapOrphanQoderProcesses();
    if (reaped > 0)
        ctx.logger.info(`qoder-acp: reaped ${reaped} orphan ACP process(es)`);
    const resolvedConfigDir = prepareConfigDir(resolveConfigDir(config.configDir, profile.cacheDirName));
    const compileCacheDir = join(resolvedConfigDir, 'compile-cache');
    mkdirSync(compileCacheDir, { recursive: true });
    const baseEnv = withSiteEnvironment(childEnvironment(profile.id, { NODE_COMPILE_CACHE: compileCacheDir, ...config.extraEnv }), profile.id);
    const childEnv = (overlay) => withSiteEnvironment(overlay === undefined ? { ...baseEnv } : { ...baseEnv, ...overlay }, profile.id);
    const spawnAcp = (argv, cwd, overlay) => {
        const handle = subprocess.spawn({
            argv: resolveWindowsQoderArgv(argv),
            cwd,
            stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
            graceMs: 5_000,
            // Account overlay lands last: it pins QODER*_CONFIG_DIR for sandboxed logins.
            env: childEnv(overlay),
        });
        if (handle.stdin === undefined || handle.stdout === undefined)
            throw new Error('qoder-acp: ACP process has no stdio pipes');
        return {
            stdin: handle.stdin,
            stdout: handle.stdout,
            exited: handle.done.then(outcome => ({ code: outcome.exitCode, signal: outcome.signal }), (error) => ({ code: null, signal: error instanceof Error ? error.message : String(error) })),
            terminate: () => handle.terminate(),
            stderrTail: () => handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const runCommand = async (argv, timeoutMs, overlay) => {
        const handle = subprocess.spawn({
            argv: resolveWindowsQoderArgv(argv),
            cwd: homedir(),
            stdio: { stdin: 'ignore', stdout: { maxBytes: 8 * 1024 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
            graceMs: 3_000,
            signal: AbortSignal.timeout(timeoutMs),
            env: childEnv(overlay),
        });
        const outcome = await handle.done;
        return {
            code: outcome.exitCode,
            stdout: handle.collected.stdout?.readFrom(0).text ?? '',
            stderr: handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const readImage = async (block) => {
        const store = attachments();
        if (store === undefined)
            return undefined;
        const ref = block.attachment;
        const image = await store.readImageRequest(ref, {
            width: ref.width,
            height: ref.height,
            maxImageBytes: MAX_PROMPT_IMAGE_BYTES,
            imageTargetBytes: MAX_PROMPT_IMAGE_BYTES,
            maxBytes: MAX_PROMPT_IMAGE_BYTES,
        });
        return { data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType };
    };
    const runtime = new QoderRuntime({
        config,
        spawnAcp,
        runCommand,
        readImage,
        canReadImages: () => attachments() !== undefined,
        stdioBridgePath: fileURLToPath(new URL('./mcp-stdio.js', import.meta.url)),
        log: {
            info: message => ctx.logger.info(message),
            warn: message => ctx.logger.warn(message),
        },
        onModelsChanged: () => ctx.emit('llm/models-updated', config.provider),
        isSubagentSession: (sessionId) => {
            const sessions = ctx.get('sessions');
            const header = sessions?.get?.(sessionId)?.header;
            return header?.origin === 'subagent' || header?.parentSession !== undefined;
        },
    });
    // Daily Qoder credit check-in. The live schedule starts from the volatile
    // config and follows persisted edits; the timer always ticks so the service
    // alone decides from `enabled` whether anything runs.
    let checkinOverride;
    const checkinConfig = () => {
        const stored = checkinOverride ?? current(config.checkin);
        try {
            return normalizeCheckinConfig(stored);
        }
        catch {
            return { enabled: false, time: '10:05' };
        }
    };
    const setCheckinConfig = (next) => {
        checkinOverride = normalizeCheckinConfig(next);
    };
    const checkinAccounts = () => runtime.status().accounts.map((account) => {
        let personalToken;
        try {
            const raw = runtime.accountEnvironment(account.id)?.[profile.patEnv] ?? config.extraEnv[profile.patEnv];
            if (typeof raw === 'string' && raw.trim().length > 0)
                personalToken = raw.trim();
        }
        catch { /* account disappeared between status and lookup */ }
        return {
            accountId: account.id,
            label: account.label,
            enabled: account.enabled,
            ...(personalToken !== undefined ? { personalToken } : {}),
        };
    });
    const checkin = new QoderCheckinService({
        site: config.site,
        stateDir: resolvedConfigDir,
        accounts: checkinAccounts,
        config: checkinConfig,
        onClaim: (accountId) => {
            // No public runtime invalidation hook: drop the cached credits snapshot
            // directly so the next poll re-reads the balance without an extra probe.
            const reader = runtime.creditsReader;
            if (typeof reader?.invalidate === 'function') {
                try {
                    reader.invalidate(accountId);
                }
                catch { /* best-effort */ }
                return;
            }
            void runtime.credits({ accountId, force: true }).catch(() => { });
        },
    });
    const fiberEntry = ctx.fiber.entry;
    const settingsNs = fiberEntry?.options?.id ?? name;
    const adapter = new QoderAdapter(runtime, config.displayName, () => attachments() !== undefined);
    let disposed = false;
    let warmupRetryTimer;
    ctx.effect(function* () {
        yield async () => {
            disposed = true;
            if (warmupRetryTimer !== undefined) {
                clearTimeout(warmupRetryTimer);
                warmupRetryTimer = undefined;
            }
            await runtime.dispose();
        };
        const offConfigurable = ctx.llm.registerConfigurableProviders([
            {
                provider: config.provider,
                displayName: config.displayName,
                settingsNs,
                settingsPath: [],
                nativeAuth: { env: [], oauth: true },
            },
        ]);
        if (typeof offConfigurable === 'function')
            yield offConfigurable;
        const offAdapter = ctx.llm.registerAdapter([config.provider], adapter);
        if (typeof offAdapter === 'function')
            yield offAdapter;
    }, 'qoder-acp: runtime');
    ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx.get('settings');
        if (typeof settings?.configure === 'function') {
            settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'qoder-acp: custom settings card');
        }
    });
    let checkinDisposed = false;
    const tickCheckin = () => {
        if (checkinDisposed)
            return;
        void checkin.tick().catch((error) => {
            if (checkinDisposed)
                return;
            ctx.logger.warn(`qoder-acp: daily check-in failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    };
    ctx.effect(() => {
        const boot = setTimeout(tickCheckin, CHECKIN_BOOT_DELAY_MS);
        const timer = setInterval(tickCheckin, CHECKIN_TICK_MS);
        boot.unref?.();
        timer.unref?.();
        return async () => {
            checkinDisposed = true;
            clearTimeout(boot);
            clearInterval(timer);
            await checkin.dispose();
        };
    }, 'qoder-acp: daily check-in timer');
    const toolPrefix = config.site === 'intl' ? 'qoder_intl' : 'qoder';
    const checkinTools = [
        {
            name: `${toolPrefix}_checkin_status`,
            environment: 'independent',
            host: 'independent',
            description: `Read-only daily Qoder credit check-in state for ${profile.displayName}: schedule, window, next run, and per-account `
                + 'credential/device presence and last result. Check-in uses an undocumented community API (未公开社区 API), not an official public Qoder API; '
                + 'tokens and device headers stay server-side.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            output: {
                schema: { type: 'object', description: 'Qoder check-in schedule and per-account state.' },
                render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
            },
            execute: async () => checkin.status(),
        },
        {
            name: `${toolPrefix}_checkin`,
            environment: 'independent',
            host: 'independent',
            description: `Run the daily Qoder credit check-in now for every configured account of ${profile.displayName}, or only "accountId". `
                + 'This calls an undocumented community API (未公开社区 API) with the data configured in Settings: an access token, a personal token, '
                + 'or browser device headers. It never changes the automatic check-in toggle and may be subject to Qoder risk control.',
            parameters: {
                type: 'object',
                properties: {
                    accountId: { type: 'string', description: 'Optional Qoder pool account id; omit to check every enabled account.' },
                },
                additionalProperties: false,
            },
            output: {
                schema: { type: 'object', description: 'Per-account check-in results with credits and messages.' },
                render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
            },
            execute: async (args, exec) => {
                const accountId = typeof args?.accountId === 'string' && args.accountId.trim().length > 0
                    ? args.accountId.trim()
                    : undefined;
                return await checkin.run({
                    ...(accountId === undefined ? {} : { accountId }),
                    trigger: 'manual',
                }, exec?.signal);
            },
        },
    ];
    ctx.inject(['tools'], (toolsCtx) => {
        const registry = toolsCtx.get('tools');
        if (registry === undefined || typeof registry.register !== 'function')
            return;
        toolsCtx.effect(() => {
            const disposers = checkinTools.map(definition => registry.register(definition));
            return () => {
                for (const dispose of disposers) {
                    try {
                        dispose();
                    }
                    catch { /* already disposed with the scope */ }
                }
            };
        }, 'qoder-acp: check-in tools');
    });
    registerRemote(ctx, profile.serviceName);
    ctx.plugin(QoderRemote, {
        runtime,
        settingsNs,
        checkin,
        checkinConfig,
        setCheckinConfig,
        serviceName: profile.serviceName,
    });
    if (config.warmup) {
        const runBootWarmup = (allowRetry) => {
            void runtime.warmupOnBoot().catch((error) => {
                ctx.logger.warn(`qoder-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`);
                if (!disposed && allowRetry && runtime.status().availableModels.length === 0) {
                    warmupRetryTimer = setTimeout(() => {
                        warmupRetryTimer = undefined;
                        if (!disposed && runtime.status().availableModels.length === 0)
                            runBootWarmup(false);
                    }, 10_000);
                    warmupRetryTimer.unref?.();
                }
            });
        };
        runBootWarmup(true);
    }
}
