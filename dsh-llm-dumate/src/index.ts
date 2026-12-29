/**
 * DeepSeek Harness provider for a signed-in Baidu DuMate account.
 *
 * Reads the desktop login (or browser / pasted cookie), exchanges it for a
 * gateway token, streams chat completions as a primary model provider, and
 * exposes a Typert remote service for the Settings panel and composer pill.
 * @module dsh-llm-dumate
 */

import type { Context } from '@deepseek-ai/cordis'
import { DumateAdapter } from './adapter.ts'
import { claimDailyBonus } from './auth.ts'
import { loginWithBrowser } from './browser-login.ts'
import { Config } from './config.ts'
import { DumateRemote, registerRemote } from './remote.ts'
import { DumateRuntime, imageReader } from './runtime.ts'
import { migrateLegacySessionFile } from './session-file.ts'

export { Config } from './config.ts'
export const name = 'llm-dumate'
export const inject = ['llm']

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

const WARMUP_DELAY_MS = 2_500
const CHECKIN_DELAY_MS = 8_000
const GROWTH_AUTO_DELAY_MS = 14_000
const GROWTH_AUTO_INTERVAL_MS = 6 * 60 * 60 * 1_000

/**
 * Plugin entry point.
 * @param ctx - Cordis plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const attachments = (): ImageStore | undefined => ctx.get('attachments') as ImageStore | undefined
  try {
    if (migrateLegacySessionFile()) ctx.logger.info('dsh-llm-dumate: migrated saved session from cache to storages')
  } catch (error) {
    ctx.logger.warn(`dsh-llm-dumate: legacy session migration failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const fiberEntry = (ctx.fiber as { entry?: { options?: { id?: string } } }).entry
  const settingsNs = fiberEntry?.options?.id ?? name
  const clearPersistedManualCookie = async (): Promise<void> => {
    const editor = ctx.get('configEditor') as {
      edit?(entry: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>): Promise<void>
    } | undefined
    if (editor !== undefined && typeof editor.edit === 'function' && fiberEntry !== undefined) {
      await editor.edit(fiberEntry, cur => ({ ...cur, manualCookie: '' }))
      return
    }
    const settings = ctx.get('settings') as {
      writable?: boolean
      update?(ns: string, patch: Record<string, unknown>): Promise<void>
    } | undefined
    if (settings !== undefined && typeof settings.update === 'function' && settings.writable !== false) {
      await settings.update(settingsNs, { manualCookie: '' })
    }
  }
  const runtime = new DumateRuntime(
    config,
    block => imageReader(attachments())(block),
    {
      onModelsChanged: () => ctx.emit('llm/models-updated', config.provider),
      clearPersistedManualCookie,
    },
  )
  const adapter = new DumateAdapter(runtime, config.displayName)

  ctx.effect(function* () {
    yield () => { runtime.dispose() }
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
    ctx.emit('llm/models-updated', config.provider)
  }, 'dsh-llm-dumate: runtime')

  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as { configure?: (opts: { auto: boolean }, fiber: unknown) => () => void } | undefined
    if (typeof settings?.configure === 'function') {
      settingsCtx.effect(() => settings.configure!({ auto: false }, ctx.fiber), 'dsh-llm-dumate: custom settings card')
    }
  })

  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (!runtime.status().signedIn) return
      void runtime.warmup().catch((error: unknown) => {
        ctx.logger.warn(`dsh-llm-dumate: startup catalog sync failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, WARMUP_DELAY_MS)
    timer.unref?.()
    return () => { clearTimeout(timer) }
  }, 'dsh-llm-dumate: startup catalog sync')

  ctx.effect(() => {
    const timer = setTimeout(() => {
      if (!runtime.effectiveAutoCheckin()) return
      void claimDailyBonus(runtime.credentialOptions()).then(result => {
        runtime.recordCheckinResult(result)
        const line = `dsh-llm-dumate: ${result.message}`
        if (result.ok) ctx.logger.info(line)
        else ctx.logger.warn(line)
      }, (error: unknown) => {
        ctx.logger.warn(`dsh-llm-dumate: check-in failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, CHECKIN_DELAY_MS)
    timer.unref?.()
    return () => { clearTimeout(timer) }
  }, 'dsh-llm-dumate: check-in')

  ctx.effect(() => {
    const triggerAutoGrowth = () => {
      if (!runtime.effectiveAutoGrowthPlan() || !runtime.status().signedIn) return
      void runtime.runGrowthAuto().then(result => {
        const line = `dsh-llm-dumate: auto growth-plan: ${result.message}`
        if (result.ok) ctx.logger.info(line)
        else ctx.logger.warn(line)
      }, (error: unknown) => {
        ctx.logger.warn(`dsh-llm-dumate: auto growth-plan failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    const startupTimer = setTimeout(triggerAutoGrowth, GROWTH_AUTO_DELAY_MS)
    startupTimer.unref?.()
    const periodicTimer = setInterval(triggerAutoGrowth, GROWTH_AUTO_INTERVAL_MS)
    periodicTimer.unref?.()
    return () => {
      clearTimeout(startupTimer)
      clearInterval(periodicTimer)
    }
  }, 'dsh-llm-dumate: auto growth-plan')

  ctx.inject(['tools'], (toolsCtx) => {
    const registry = toolsCtx.get('tools') as ToolRegistry | undefined
    if (registry === undefined || typeof registry.register !== 'function') return
    const definition = {
      name: 'dumate_login',
      environment: 'independent',
      host: 'independent',
      description:
        'Open a Chrome window on the Baidu account login page and, after the user signs in, '
        + 'store that session for the DuMate provider. No DuMate desktop app is required. '
        + 'The saved cookie is not returned.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', description: 'Whether the Baidu account login finished, plus a display name.' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async () => {
        const res = await loginWithBrowser()
        await runtime.onToolLoginComplete(res.accountName)
        return res
      },
    }
    toolsCtx.effect(() => registry.register(definition), 'dsh-llm-dumate: browser login')
  })

  registerRemote(ctx)
  ctx.plugin(DumateRemote, { runtime, settingsNs, entry: fiberEntry })
}
