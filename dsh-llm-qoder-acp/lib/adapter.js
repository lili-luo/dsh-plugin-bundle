/**
 * The DSH `LlmAdapter` for Qoder routes: catalog, exact-model metadata (context
 * window, credit price, image support, reasoning efforts), and streaming through
 * the Qoder ACP runtime.
 * @module dsh-llm-qoder-acp/adapter
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { EFFORT_NAMES, creditBadgeFor, nearestEffort } from "./catalog.js";
import { EFFORTS } from "./config.js";
/** Qoder primary-model adapter. */
export class QoderAdapter extends LlmAdapter {
    runtime;
    displayName;
    imageInput;
    /**
     * @param runtime - process and session owner.
     * @param displayName - provider group name.
     * @param imageInput - whether request images can be read.
     */
    constructor(runtime, displayName, imageInput) {
        super();
        this.runtime = runtime;
        this.displayName = displayName;
        this.imageInput = imageInput;
    }
    providerInfo(provider) {
        return { id: provider, name: this.displayName };
    }
    providerRetryPolicy(_provider) {
        // Keep automatic retries away from RATE_LIMIT/QUOTA: 10605 queue pressure is
        // device-linked and must never be hammered by generic retry loops.
        return {
            mode: 'normal',
            maxRetries: 2,
            retryableCodes: ['TIMEOUT', 'TRANSPORT', 'SERVER'],
            initialDelayMs: 1_000,
            maxDelayMs: 5_000,
            jitterRatio: 0.1,
        };
    }
    async listModels(provider) {
        await this.runtime.awaitInitialCatalog();
        return this.runtime.catalog.list().map((model) => {
            const badge = creditBadgeFor(model.credits);
            return {
                provider,
                id: model.id,
                name: model.name,
                description: model.credits.length > 0 ? `${model.credits} via Qoder ACP` : 'Qoder via the official ACP server',
                inputModalities: model.supportsImages && this.imageInput() ? ['text', 'image'] : ['text'],
                ...badge !== undefined ? { badge } : {},
            };
        });
    }
    async resolveModel(provider, model) {
        await this.runtime.awaitInitialCatalog();
        const entry = this.runtime.catalog.find(model);
        const efforts = this.runtime.catalog.observed ? this.runtime.catalog.effortsFor(model) : EFFORTS;
        const defaultEffort = efforts.length > 0 ? nearestEffort(this.runtime.defaultEffort(), efforts) : undefined;
        return {
            provider,
            id: model,
            name: entry.name,
            inputModalities: entry.supportsImages && this.imageInput() ? ['text', 'image'] : ['text'],
            context: { contextWindow: this.runtime.contextWindowFor(model) },
            ...efforts.length > 0 ? {
                reasoning: {
                    efforts: efforts.map(id => ({ id: id, name: EFFORT_NAMES[id] })),
                    ...defaultEffort !== undefined ? { defaultEffort: defaultEffort } : {},
                },
            } : {},
            systemPromptUpdate: 'in-history',
        };
    }
    contextOccupancy(_provider, model, sessionId) {
        return this.runtime.contextOccupancy(sessionId, model);
    }
    stream(options) {
        return this.runtime.stream(options);
    }
}
