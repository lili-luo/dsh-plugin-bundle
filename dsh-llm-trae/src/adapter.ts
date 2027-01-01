/**
 * DSH `LlmAdapter` implementation for the TRAE CN SOLO provider.
 * @module dsh-llm-trae/adapter
 */

import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ReasoningEffortId,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { EFFORT_NAMES, nearestEffort } from './catalog.ts'
import type { EngineMode } from './config.ts'
import type { TraeRuntime } from './runtime.ts'

function modelDescription(mode: EngineMode, creditsText: string): string {
  if (mode === 'acp_native') {
    return creditsText.length > 0 ? `${creditsText} via TRAE ACP (Native)` : 'TRAE CLI ACP (Native)'
  }
  if (mode === 'acp_bridge') {
    return creditsText.length > 0 ? `${creditsText} via TRAE ACP (DSH Bridge)` : 'TRAE CLI ACP (DSH Bridge)'
  }
  return creditsText.length > 0 ? `${creditsText} via TRAE SOLO` : 'TRAE CN SOLO'
}

/** TRAE primary-model adapter. */
export class TraeAdapter extends LlmAdapter {
  private readonly runtime: TraeRuntime
  private readonly displayName: string
  private readonly imageInput: () => boolean

  constructor(
    runtime: TraeRuntime,
    displayName: string,
    imageInput: () => boolean,
  ) {
    super()
    this.runtime = runtime
    this.displayName = displayName
    this.imageInput = imageInput
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.displayName }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    await this.runtime.awaitInitialCatalog()
    const visible = typeof this.runtime.listActiveModels === 'function'
      ? this.runtime.listActiveModels()
      : this.runtime.catalog.list({
        hiddenModels: this.runtime.config.hiddenModels,
        visibleModels: this.runtime.visibleModels(),
      })
    const mode = typeof this.runtime.effectiveEngineMode === 'function' ? this.runtime.effectiveEngineMode() : 'solo'
    const nameCounts = new Map<string, number>()
    const resolvedNames = visible.map((model) => {
      const rawName = model.name.trim()
      return rawName === '' || rawName === '-' ? model.id : rawName
    })
    for (const baseName of resolvedNames) {
      nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1)
    }
    return visible.map((model, idx) => {
      const baseName = resolvedNames[idx]!
      const count = nameCounts.get(baseName) ?? 0
      const displayName = count > 1 && baseName.toLowerCase() !== model.id.toLowerCase()
        ? `${baseName} · ${model.id}`
        : baseName
      return {
        provider,
        id: model.id,
        name: displayName,
        description: modelDescription(mode, model.creditsText),
        inputModalities: model.supportsImages && this.imageInput() ? ['text', 'image'] as const : ['text'] as const,
      }
    })
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    await this.runtime.awaitInitialCatalog()
    const entry = typeof this.runtime.findActiveModel === 'function'
      ? this.runtime.findActiveModel(model)
      : this.runtime.catalog.find(model)
    // The configured default wins, mapped onto the levels TRAE actually offers.
    //
    // `max` is deliberately excluded from the default: it is the Max Mode
    // context switch (the `__max` variant with the 1M budget), not a thinking
    // strength. A `defaultEffort: max` profile means "think as hard as
    // possible", so it lands on the model's top *thinking* tier; Max Mode stays
    // available in the picker but is never switched on behind the user's back,
    // because it changes the routing function and the context budget per turn.
    const thinkingEfforts = entry.efforts.filter(effort => effort !== 'max')
    const preferred = this.runtime.defaultEffort()
    const defaultEffort = thinkingEfforts.length > 0
      ? nearestEffort(preferred === 'max' ? 'xhigh' : preferred, thinkingEfforts)
      : undefined
    const rawName = entry.name.trim()
    const name = rawName === '' || rawName === '-' ? model : rawName
    return {
      provider,
      id: model,
      name,
      inputModalities: entry.supportsImages && this.imageInput() ? ['text', 'image'] as const : ['text'] as const,
      context: { contextWindow: this.runtime.contextWindowFor(model) },
      ...(entry.maxTokens === undefined ? {} : { defaultMaxTokens: entry.maxTokens }),
      ...(entry.efforts.length > 0 ? {
        reasoning: {
          efforts: entry.efforts.map(id => ({ id: id as ReasoningEffortId, name: EFFORT_NAMES[id] })),
          ...(defaultEffort === undefined ? {} : { defaultEffort: defaultEffort as ReasoningEffortId }),
        },
      } : {}),
      systemPromptUpdate: 'in-history',
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.runtime.stream(options)
  }
}
