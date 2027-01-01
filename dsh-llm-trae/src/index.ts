/**
 * DeepSeek Harness primary-model provider for TRAE CN SOLO.
 *
 * Talks directly to TRAE CN SOLO (`trae-api-cn.mchost.guru`) with per-account
 * browser PKCE OAuth, manual callback/token fallback, multi-account pool
 * scheduling, and optional daily check-in.
 * @module dsh-llm-trae
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessLike } from './acp-runtime.ts'
import { TraeAdapter } from './adapter.ts'
import { Config, migrateLegacyConfigDir } from './config.ts'
import { registerRemote, TraeRemote } from './remote.ts'
import { TraeRuntime } from './runtime.ts'
import type { ImageResolver } from './trae-client.ts'

export { Config } from './config.ts'
export { asEngineMode, ENGINE_MODES } from './config.ts'
export type { EngineMode } from './config.ts'
export const name = 'llm-trae'
export const inject = ['llm', 'subprocess']

interface ImageStore {
  readImageRequest(
    ref: unknown,
    target: { width: number; height: number; maxImageBytes: number; imageTargetBytes: number; maxBytes?: number },
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array; mediaType: string }>
}

interface ToolRegistry {
  register(definition: unknown): () => void
}

/** Minimal structural view of the Host `subprocess` service (`@deepseek-ai/dsh-subprocess`). */
interface HostSubprocessSpawnSpec {
  argv: readonly string[]
  cwd: string
  stdio: {
    stdin: 'pipe' | 'ignore' | { readonly data: string }
    stdout: 'pipe' | 'inherit' | { readonly maxBytes: number }
    stderr: 'pipe' | 'inherit' | { readonly maxBytes: number }
  }
  graceMs: number
  env?: NodeJS.ProcessEnv
}

interface HostSubprocessHandle {
  readonly stdin?: NodeJS.WritableStream | undefined
  readonly stdout?: NodeJS.ReadableStream | undefined
  readonly stderr?: NodeJS.ReadableStream | undefined
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  terminate(): void
}

interface HostSubprocessRuntime {
  spawn(spec: HostSubprocessSpawnSpec): HostSubprocessHandle
}

/**
 * Adapt the Host subprocess service to the ACP runtime spawner contract.
 * `@deepseek-ai/dsh-subprocess` has no `ignore` output mode, so non-pipe
 * stdout/stderr map to a bounded collect disposition instead.
 */
function adaptHostSubprocess(host: HostSubprocessRuntime): SubprocessLike {
  return {
    spawn(spec) {
      const handle = host.spawn({
        argv: [spec.command, ...(spec.args ?? [])],
        cwd: spec.cwd ?? process.cwd(),
        stdio: {
          stdin: spec.stdin === 'pipe' ? 'pipe' : 'ignore',
          stdout: spec.stdout === 'pipe' ? 'pipe' : { maxBytes: 1024 },
          stderr: spec.stderr === 'pipe' ? 'pipe' : { maxBytes: 1024 },
        },
        graceMs: 5_000,
        ...(spec.env === undefined ? {} : { env: spec.env }),
      })
      const exited = handle.done.then(
        outcome => ({ code: outcome.exitCode, signal: outcome.signal }),
        () => ({ code: null, signal: null }),
      )
      return {
        stdin: handle.stdin ?? null,
        stdout: handle.stdout ?? null,
        stderr: handle.stderr ?? null,
        exited,
        terminate: () => { handle.terminate() },
      }
    },
  }
}

const REQUEST_IMAGE_MAX_BYTES = 7 * 1024 * 1024
const CHECKIN_BOOT_DELAY_MS = 15_000
const CHECKIN_TICK_MS = 60_000

/**
 * Plugin entry point.
 * @param ctx - Cordis plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const attachments = (): ImageStore | undefined => ctx.get('attachments') as ImageStore | undefined

  const readImage: ImageResolver = async (block) => {
    const store = attachments()
    if (store === undefined) return undefined
    const ref = block.attachment
    const image = await store.readImageRequest(ref, {
      width: ref.width,
      height: ref.height,
      maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
      imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
      maxBytes: REQUEST_IMAGE_MAX_BYTES,
    })
    return { data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType }
  }

  if (config.configDir.trim().length === 0) {
    try {
      const migration = migrateLegacyConfigDir()
      if (migration.moved) ctx.logger.info('dsh-llm-trae: migrated persistent state from cache to storages')
    } catch (error) {
      ctx.logger.warn(`dsh-llm-trae: legacy directory migration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const runtime = new TraeRuntime({
    config,
    readImage,
    log: {
      info: message => ctx.logger.info(message),
      warn: message => ctx.logger.warn(message),
    },
    onModelsChanged: () => ctx.emit('llm/models-updated', config.provider),
    ...(() => {
      const hostSubprocess = ctx.get('subprocess') as HostSubprocessRuntime | undefined
      if (hostSubprocess === undefined || typeof hostSubprocess.spawn !== 'function') return {}
      return { subprocess: adaptHostSubprocess(hostSubprocess) }
    })(),
  })

  const fiberEntry = (ctx.fiber as { entry?: { options?: { id?: string } } }).entry
  const settingsNs = fiberEntry?.options?.id ?? name
  const adapter = new TraeAdapter(runtime, config.displayName, () => attachments() !== undefined)

  ctx.effect(function* () {
    yield async () => { await runtime.dispose() }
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
  }, 'dsh-llm-trae: runtime')

  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as { configure?: (opts: { auto: boolean }, fiber: unknown) => () => void } | undefined
    if (typeof settings?.configure === 'function') {
      settingsCtx.effect(() => settings.configure!({ auto: false }, ctx.fiber), 'dsh-llm-trae: custom settings card')
    }
  })

  const tick = (): void => {
    void runtime.checkin.tick().then((run) => {
      if (run !== undefined) ctx.logger.info(`dsh-llm-trae: daily check-in: ${run.report}`)
    }, (error: unknown) => {
      ctx.logger.warn(`dsh-llm-trae: daily check-in failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  ctx.effect(() => {
    const boot = setTimeout(tick, CHECKIN_BOOT_DELAY_MS)
    const timer = setInterval(tick, CHECKIN_TICK_MS)
    boot.unref?.()
    timer.unref?.()
    return () => {
      clearTimeout(boot)
      clearInterval(timer)
    }
  }, 'dsh-llm-trae: daily check-in timer')

  ctx.inject(['tools'], (toolsCtx) => {
    const registry = toolsCtx.get('tools') as ToolRegistry | undefined
    if (registry === undefined || typeof registry.register !== 'function') return
    const definitions = [
      {
        name: 'trae_checkin_status',
        environment: 'independent',
        host: 'independent',
        description: 'Read-only daily check-in state and schedule for all signed-in TRAE accounts.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', description: 'TRAE check-in schedule and per-account results.' },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        execute: async () => runtime.checkin.status(),
      },
      {
        name: 'trae_checkin',
        environment: 'independent',
        host: 'independent',
        description: 'Run daily check-in for all signed-in TRAE accounts or one optional accountId.',
        parameters: {
          type: 'object',
          properties: { accountId: { type: 'string', description: 'Optional TRAE pool account id.' } },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', description: 'TRAE check-in run summary.' },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        execute: async (args: Record<string, unknown> | undefined) => {
          const accountId = typeof args?.accountId === 'string' && args.accountId.trim() !== ''
            ? args.accountId.trim()
            : undefined
          return await runtime.checkin.run({
            ...(accountId === undefined ? {} : { accountId }),
            trigger: 'manual',
          })
        },
      },
    ]
    toolsCtx.effect(() => {
      const disposers = definitions.map(def => registry.register(def))
      return () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* ignore */ }
        }
      }
    }, 'dsh-llm-trae: check-in tools')
  })

  registerRemote(ctx)
  ctx.plugin(TraeRemote, { runtime, settingsNs })

  if (config.warmup) {
    void runtime.warmupOnBoot().catch((error: unknown) => {
      ctx.logger.warn(`dsh-llm-trae: warmup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}
