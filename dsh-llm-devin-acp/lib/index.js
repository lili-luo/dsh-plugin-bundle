/**
 * DeepSeek Harness primary-model provider for Cognition Devin.
 *
 * `native` drives the locally installed CLI through `devin acp` and lets Devin
 * run its own tools. `proxy` calls `GetChatMessage` with the account key and
 * lets DSH run every tool. Both modes share the account pool and credential
 * files.
 * @module dsh-llm-devin-acp
 */
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SYSTEM_ACCOUNT_ID } from "./accounts.js";
import { DevinAdapter } from "./adapter.js";
import { LEGACY_FALLBACK_IDS } from "./catalog.js";
import { CONFIG_VERSION, current } from "./config.js";
import { reapOrphanDevinProcesses, resolveDevinBinary } from "./preflight.js";
import { defaultFetchProto } from "./quota.js";
import { DevinRemote, registerRemote } from "./remote.js";
import { DevinRuntime } from "./runtime.js";
export { CONFIG_VERSION, Config } from "./config.js";
export const name = 'llm-devin-acp';
export const inject = ['llm', 'subprocess'];
const REQUEST_IMAGE_MAX_BYTES = 7 * 1024 * 1024;
/**
 * Resolve the `devin` executable: an explicit configuration wins, then PATH and
 * standard user/Homebrew bin directories, then the npm global prefix's bin.
 * @param command - configured command path (possibly empty).
 * @returns the executable path (possibly empty for PATH lookup).
 */
function resolveCommand(command) {
    const direct = resolveDevinBinary(command);
    if (direct.found)
        return direct.binary;
    if (command.trim().length > 0)
        return command.trim();
    try {
        const npmRoot = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (npmRoot.length > 0) {
            for (const candidate of [join(npmRoot, 'bin', 'devin'), join(npmRoot, '..', 'bin', 'devin')]) {
                if (existsSync(candidate))
                    return candidate;
            }
        }
    }
    catch { /* npm not available */ }
    return '';
}
/**
 * Migrate a configuration that predates the account pool: the machine login
 * becomes the first account, and an allowlist made only of the old static
 * fallback ids (which pinned the picker to five models) is cleared so the live
 * catalog shows in full.
 * @param stored - stored values.
 * @param stored.accounts - declared accounts.
 * @param stored.visibleModels - provider allowlist.
 * @param stored.configVersion - stored shape version.
 * @returns the migrated values, or undefined when the file is already current.
 */
export function migrateConfig(stored) {
    if (stored.configVersion >= CONFIG_VERSION)
        return undefined;
    const legacyAllowlist = stored.visibleModels.length > 0 && stored.visibleModels.every(id => LEGACY_FALLBACK_IDS.includes(id));
    return {
        accounts: stored.accounts.length > 0
            ? stored.accounts
            : [{ id: SYSTEM_ACCOUNT_ID, displayName: '', enabled: true, system: true, visibleModels: [], priority: 1, weight: 1 }],
        visibleModels: legacyAllowlist ? [] : stored.visibleModels,
        configVersion: CONFIG_VERSION,
    };
}
/** How long a failed {@link resolveCommand} lookup is reused before retrying. */
const COMMAND_RESOLVE_RETRY_MS = 60_000;
/**
 * Memoize {@link resolveCommand} for one plugin instance.
 *
 * `status()` re-reads the command on every poll, and a miss spawns
 * `npm root -g`, so a resolved answer must not be recomputed per call. A hit is
 * kept for the plugin lifetime; a miss is retried after
 * {@link COMMAND_RESOLVE_RETRY_MS} so installing the CLI later starts working
 * without a restart.
 * @returns a resolver that caches both hits and misses per configured command.
 */
function memoizeCommandResolver() {
    let cached;
    return (command) => {
        if (cached !== undefined && cached.key === command) {
            if (cached.value.length > 0 || Date.now() - cached.at < COMMAND_RESOLVE_RETRY_MS)
                return cached.value;
        }
        const value = resolveCommand(command);
        cached = { key: command, value, at: Date.now() };
        return value;
    };
}
/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx, config) {
    const subprocess = ctx.subprocess;
    const attachments = () => ctx.get('attachments');
    const childEnv = () => ({ ...process.env, ...current(config.env) });
    const reaped = reapOrphanDevinProcesses();
    if (reaped > 0)
        ctx.logger.info(`devin-acp: reaped ${reaped} orphan Devin ACP process(es)`);
    const spawnAcp = (argv, cwd, env) => {
        const handle = subprocess.spawn({
            argv,
            cwd,
            stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
            graceMs: 5_000,
            env: env ?? childEnv(),
        });
        if (handle.stdin === undefined || handle.stdout === undefined)
            throw new Error('devin-acp: ACP process has no stdio pipes');
        return {
            stdin: handle.stdin,
            stdout: handle.stdout,
            exited: handle.done.then(outcome => ({ code: outcome.exitCode, signal: outcome.signal }), (error) => ({ code: null, signal: error instanceof Error ? error.message : String(error) })),
            terminate: () => handle.terminate(),
            stderrTail: () => handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const runCommand = async (argv, timeoutMs, env) => {
        const handle = subprocess.spawn({
            argv,
            cwd: homedir(),
            stdio: { stdin: 'ignore', stdout: { maxBytes: 8 * 1024 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
            graceMs: 3_000,
            signal: AbortSignal.timeout(timeoutMs),
            env: env ?? childEnv(),
        });
        const outcome = await handle.done;
        return {
            code: outcome.exitCode,
            stdout: handle.collected.stdout?.readFrom(0).text ?? '',
            stderr: handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const spawnTerminal = typeof subprocess.spawnTerminal !== 'function' ? undefined : async (argv, cwd, env) => {
        const entries = Object.entries(env).filter((entry) => typeof entry[1] === 'string');
        const handle = await subprocess.spawnTerminal({
            argv,
            cwd,
            env: Object.fromEntries(entries),
            // Wide enough that the sign-in URL is printed on one line.
            rows: 40,
            cols: 1000,
            terminalType: 'xterm-256color',
            graceMs: 3_000,
        });
        return {
            output: handle.output,
            write: data => handle.write(data),
            done: handle.done.then(outcome => ({ code: outcome.exitCode })),
            terminate: () => handle.terminate(),
        };
    };
    // One resolver per plugin instance: `status()` re-reads this on every poll.
    const resolveConfiguredCommand = memoizeCommandResolver();
    const runtime = new DevinRuntime({
        command: () => resolveConfiguredCommand(current(config.command)),
        cwd: () => process.cwd(),
        env: childEnv,
        spawn: spawnAcp,
        ...spawnTerminal !== undefined ? { spawnTerminal } : {},
        runCommand,
        fetchProto: defaultFetchProto,
        resolveImage: async (block) => {
            const store = attachments();
            if (store === undefined)
                return undefined;
            const ref = block.attachment;
            const image = await store.readImageRequest(block.attachment, {
                width: ref.width,
                height: ref.height,
                maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
                imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
                maxBytes: REQUEST_IMAGE_MAX_BYTES,
            });
            return { data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType };
        },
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
    }, config);
    const fiberEntry = ctx.fiber.entry;
    const settingsNs = fiberEntry?.options?.id ?? name;
    const migration = migrateConfig({
        accounts: current(config.accounts) ?? [],
        visibleModels: current(config.visibleModels) ?? [],
        configVersion: current(config.configVersion) ?? 0,
    });
    if (migration !== undefined)
        runtime.seed({ accounts: migration.accounts, visibleModels: migration.visibleModels });
    let migrationStored = migration === undefined;
    /**
     * Store the boot migration once. A load inside a profile recomposition runs
     * within that HMR transaction, which refuses nested profile writes for every
     * continuation of this async context; the first settings-page call arrives
     * on its own request context and stores it then. Until stored, each start
     * re-applies the same migration in memory.
     */
    const storeMigration = async () => {
        if (migrationStored || disposed)
            return;
        const settings = ctx.get('settings');
        if (settings?.writable !== true || typeof settings.update !== 'function')
            return;
        try {
            await settings.update(settingsNs, { accounts: runtime.storedAccounts(), visibleModels: runtime.visibleModelsList(), configVersion: CONFIG_VERSION });
            migrationStored = true;
        }
        catch (_deferred) {
            // Refused inside a recomposition; the next settings-page call retries.
        }
    };
    const adapter = new DevinAdapter(runtime, runtime.displayName(), () => attachments() !== undefined);
    let disposed = false;
    let warmupTask;
    registerRemote(ctx);
    ctx.effect(function* () {
        yield async () => {
            disposed = true;
            // Settle the warmup first: it can still be starting the ACP process, and
            // disposing before it lands would leave that process without an owner.
            if (warmupTask !== undefined)
                await warmupTask.catch(() => undefined);
            await runtime.dispose();
        };
        const remoteFiber = ctx.plugin(DevinRemote, { runtime, settingsNs, beforeCall: storeMigration });
        if (typeof remoteFiber?.dispose === 'function')
            yield remoteFiber.dispose;
        const offConfigurable = ctx.llm.registerConfigurableProviders([
            {
                provider: config.provider,
                displayName: runtime.displayName(),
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
    }, 'devin-acp: runtime');
    ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx.get('settings');
        if (typeof settings?.configure === 'function') {
            settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'devin-acp: custom settings card');
        }
        void storeMigration();
    });
    if (config.warmup) {
        warmupTask = runtime.warmupOnBoot().catch((error) => {
            if (!disposed) {
                ctx.logger.warn(`devin-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
    }
}
