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

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { QoderAdapter } from './adapter.ts'
import type { AcpSpawner } from './acp-process.ts'
import { Config } from './config.ts'
import type { ImageResolver } from './history.ts'
import {
  childEnvironment, prepareConfigDir, reapOrphanQoderProcesses, resolveConfigDir, resolveWindowsQoderArgv,
  type CommandRunner,
} from './preflight.ts'
import { QoderRemote, registerRemote } from './remote.ts'
import { QoderRuntime, MAX_PROMPT_IMAGE_BYTES } from './runtime.ts'
import { siteProfile, withSiteEnvironment } from './site.ts'

export { Config } from './config.ts'
export const name = 'llm-qoder-acp'
export const inject = ['llm', 'subprocess']

interface ImageStore {
  readImageRequest(ref: unknown, target: { width: number; height: number; maxImageBytes: number; imageTargetBytes: number; maxBytes?: number }, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string }>
}

/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const subprocess = ctx.get('subprocess') as SubprocessRuntime
  const attachments = (): ImageStore | undefined => ctx.get('attachments') as ImageStore | undefined
  const profile = siteProfile(config.site)
  const reaped = reapOrphanQoderProcesses()
  if (reaped > 0) ctx.logger.info(`qoder-acp: reaped ${reaped} orphan ACP process(es)`)
  const resolvedConfigDir = prepareConfigDir(resolveConfigDir(config.configDir, profile.cacheDirName))
  const compileCacheDir = join(resolvedConfigDir, 'compile-cache')
  mkdirSync(compileCacheDir, { recursive: true })
  const baseEnv = withSiteEnvironment(childEnvironment(profile.id, { NODE_COMPILE_CACHE: compileCacheDir, ...config.extraEnv }), profile.id)
  const childEnv = (overlay?: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    withSiteEnvironment(overlay === undefined ? { ...baseEnv } : { ...baseEnv, ...overlay }, profile.id)

  const spawnAcp: AcpSpawner = (argv, cwd, overlay) => {
    const handle = subprocess.spawn({
      argv: resolveWindowsQoderArgv(argv),
      cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
      graceMs: 5_000,
      // Account overlay lands last: it pins QODER*_CONFIG_DIR for sandboxed logins.
      env: childEnv(overlay),
    })
    if (handle.stdin === undefined || handle.stdout === undefined) throw new Error('qoder-acp: ACP process has no stdio pipes')
    return {
      stdin: handle.stdin,
      stdout: handle.stdout,
      exited: handle.done.then(
        outcome => ({ code: outcome.exitCode, signal: outcome.signal }),
        (error: unknown) => ({ code: null, signal: error instanceof Error ? error.message : String(error) }),
      ),
      terminate: () => handle.terminate(),
      stderrTail: () => handle.collected.stderr?.readFrom(0).text ?? '',
    }
  }

  const runCommand: CommandRunner = async (argv, timeoutMs, overlay) => {
    const handle = subprocess.spawn({
      argv: resolveWindowsQoderArgv(argv),
      cwd: homedir(),
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8 * 1024 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
      graceMs: 3_000,
      signal: AbortSignal.timeout(timeoutMs),
      env: childEnv(overlay),
    })
    const outcome = await handle.done
    return {
      code: outcome.exitCode,
      stdout: handle.collected.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected.stderr?.readFrom(0).text ?? '',
    }
  }

  const readImage: ImageResolver = async (block) => {
    const store = attachments()
    if (store === undefined) return undefined
    const ref = block.attachment
    const image = await store.readImageRequest(ref, {
      width: ref.width,
      height: ref.height,
      maxImageBytes: MAX_PROMPT_IMAGE_BYTES,
      imageTargetBytes: MAX_PROMPT_IMAGE_BYTES,
      maxBytes: MAX_PROMPT_IMAGE_BYTES,
    })
    return { data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType }
  }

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
      const sessions = ctx.get('sessions') as { get?(id: string): { header?: { origin?: string; parentSession?: string } } | undefined } | undefined
      const header = sessions?.get?.(sessionId)?.header
      return header?.origin === 'subagent' || header?.parentSession !== undefined
    },
  })

  const fiberEntry = (ctx.fiber as { entry?: { options?: { id?: string } } }).entry
  const settingsNs = fiberEntry?.options?.id ?? name
  const adapter = new QoderAdapter(runtime, config.displayName, () => attachments() !== undefined)
  let disposed = false
  let warmupRetryTimer: ReturnType<typeof setTimeout> | undefined
  ctx.effect(function* () {
    yield async () => {
      disposed = true
      if (warmupRetryTimer !== undefined) {
        clearTimeout(warmupRetryTimer)
        warmupRetryTimer = undefined
      }
      await runtime.dispose()
    }
    const offConfigurable = ctx.llm.registerConfigurableProviders([
      {
        provider: config.provider,
        displayName: config.displayName,
        settingsNs,
        settingsPath: [],
        nativeAuth: { env: [], oauth: true },
      },
    ])
    if (typeof offConfigurable === 'function') yield offConfigurable
    const offAdapter = ctx.llm.registerAdapter([config.provider], adapter)
    if (typeof offAdapter === 'function') yield offAdapter
  }, 'qoder-acp: runtime')

  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as { configure?: (opts: { auto: boolean }, fiber: unknown) => () => void } | undefined
    if (typeof settings?.configure === 'function') {
      settingsCtx.effect(() => settings.configure!({ auto: false }, ctx.fiber), 'qoder-acp: custom settings card')
    }
  })

  registerRemote(ctx, profile.serviceName)
  ctx.plugin(QoderRemote, { runtime, settingsNs, serviceName: profile.serviceName })

  if (config.warmup) {
    const runBootWarmup = (allowRetry: boolean): void => {
      void runtime.warmupOnBoot().catch((error: unknown) => {
        ctx.logger.warn(`qoder-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!disposed && allowRetry && runtime.status().availableModels.length === 0) {
          warmupRetryTimer = setTimeout(() => {
            warmupRetryTimer = undefined
            if (!disposed && runtime.status().availableModels.length === 0) runBootWarmup(false)
          }, 10_000)
          warmupRetryTimer.unref?.()
        }
      })
    }
    runBootWarmup(true)
  }
}
