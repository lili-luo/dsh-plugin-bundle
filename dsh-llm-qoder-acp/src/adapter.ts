/**
 * The DSH `LlmAdapter` for Qoder routes: catalog, exact-model metadata (context
 * window, credit price, image support, reasoning efforts), and streaming through
 * the Qoder ACP runtime.
 * @module dsh-llm-qoder-acp/adapter
 */

import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, ReasoningEffortId, ResolvedRetryPolicy, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { EFFORT_NAMES, creditBadgeFor, nearestEffort } from './catalog.ts'
import { EFFORTS } from './config.ts'
import type { QoderRuntime } from './runtime.ts'

/** Qoder primary-model adapter. */
export class QoderAdapter extends LlmAdapter {
  /**
   * @param runtime - process and session owner.
   * @param displayName - provider group name.
   * @param imageInput - whether request images can be read.
   */
  constructor(
    private readonly runtime: QoderRuntime,
    private readonly displayName: string,
    private readonly imageInput: () => boolean,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.displayName }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    // Keep automatic retries away from RATE_LIMIT/QUOTA: 10605 queue pressure is
    // device-linked and must never be hammered by generic retry loops.
    return {
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: ['TIMEOUT', 'TRANSPORT', 'SERVER'],
      initialDelayMs: 1_000,
      maxDelayMs: 5_000,
      jitterRatio: 0.1,
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    await this.runtime.awaitInitialCatalog()
    return this.runtime.catalog.list().map((model) => {
      const badge = creditBadgeFor(model.credits)
      return {
        provider,
        id: model.id,
        name: model.name,
        description: model.credits.length > 0 ? `${model.credits} via Qoder ACP` : 'Qoder via the official ACP server',
        inputModalities: model.supportsImages && this.imageInput() ? ['text', 'image'] as const : ['text'] as const,
        ...badge !== undefined ? { badge } : {},
      }
    })
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    await this.runtime.awaitInitialCatalog()
    const entry = this.runtime.catalog.find(model)
    const efforts = this.runtime.catalog.observed ? this.runtime.catalog.effortsFor(model) : EFFORTS
    const defaultEffort = efforts.length > 0 ? nearestEffort(this.runtime.defaultEffort(), efforts) : undefined
    return {
      provider,
      id: model,
      name: entry.name,
      inputModalities: entry.supportsImages && this.imageInput() ? ['text', 'image'] as const : ['text'] as const,
      context: { contextWindow: this.runtime.contextWindowFor(model) },
      ...efforts.length > 0 ? {
        reasoning: {
          efforts: efforts.map(id => ({ id: id as ReasoningEffortId, name: EFFORT_NAMES[id] })),
          ...defaultEffort !== undefined ? { defaultEffort: defaultEffort as ReasoningEffortId } : {},
        },
      } : {},
      systemPromptUpdate: 'in-history',
    }
  }

  override contextOccupancy(_provider: string, model: string, sessionId: string): number | undefined {
    return this.runtime.contextOccupancy(sessionId, model)
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.runtime.stream(options)
  }
}
