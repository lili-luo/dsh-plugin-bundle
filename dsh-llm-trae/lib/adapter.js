/**
 * DSH `LlmAdapter` implementation for the TRAE CN SOLO provider.
 * @module dsh-llm-trae/adapter
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { EFFORT_NAMES, nearestEffort } from "./catalog.js";
function modelDescription(mode, creditsText) {
    if (mode === 'acp_native') {
        return creditsText.length > 0 ? `${creditsText} via TRAE ACP (Native)` : 'TRAE CLI ACP (Native)';
    }
    if (mode === 'acp_bridge') {
        return creditsText.length > 0 ? `${creditsText} via TRAE ACP (DSH Bridge)` : 'TRAE CLI ACP (DSH Bridge)';
    }
    return creditsText.length > 0 ? `${creditsText} via TRAE SOLO` : 'TRAE CN SOLO';
}
/** TRAE primary-model adapter. */
export class TraeAdapter extends LlmAdapter {
    runtime;
    displayName;
    imageInput;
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
        return undefined;
    }
    async listModels(provider) {
        await this.runtime.awaitInitialCatalog();
        const visible = typeof this.runtime.listActiveModels === 'function'
            ? this.runtime.listActiveModels()
            : this.runtime.catalog.list({
                hiddenModels: this.runtime.config.hiddenModels,
                visibleModels: this.runtime.visibleModels(),
            });
        const mode = typeof this.runtime.effectiveEngineMode === 'function' ? this.runtime.effectiveEngineMode() : 'solo';
        const nameCounts = new Map();
        const resolvedNames = visible.map((model) => {
            const rawName = model.name.trim();
            return rawName === '' || rawName === '-' ? model.id : rawName;
        });
        for (const baseName of resolvedNames) {
            nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1);
        }
        return visible.map((model, idx) => {
            const baseName = resolvedNames[idx];
            const count = nameCounts.get(baseName) ?? 0;
            const displayName = count > 1 && baseName.toLowerCase() !== model.id.toLowerCase()
                ? `${baseName} · ${model.id}`
                : baseName;
            return {
                provider,
                id: model.id,
                name: displayName,
                description: modelDescription(mode, model.creditsText),
                inputModalities: model.supportsImages && this.imageInput() ? ['text', 'image'] : ['text'],
            };
        });
    }
    async resolveModel(provider, model) {
        await this.runtime.awaitInitialCatalog();
        const entry = typeof this.runtime.findActiveModel === 'function'
            ? this.runtime.findActiveModel(model)
            : this.runtime.catalog.find(model);
        // The configured default wins, mapped onto the levels TRAE actually offers.
        //
        // `max` is deliberately excluded from the default: it is the Max Mode
        // context switch (the `__max` variant with the 1M budget), not a thinking
        // strength. A `defaultEffort: max` profile means "think as hard as
        // possible", so it lands on the model's top *thinking* tier; Max Mode stays
        // available in the picker but is never switched on behind the user's back,
        // because it changes the routing function and the context budget per turn.
        const thinkingEfforts = entry.efforts.filter(effort => effort !== 'max');
        const preferred = this.runtime.defaultEffort();
        const defaultEffort = thinkingEfforts.length > 0
            ? nearestEffort(preferred === 'max' ? 'xhigh' : preferred, thinkingEfforts)
            : undefined;
        const rawName = entry.name.trim();
        const name = rawName === '' || rawName === '-' ? model : rawName;
        return {
            provider,
            id: model,
            name,
            inputModalities: entry.supportsImages && this.imageInput() ? ['text', 'image'] : ['text'],
            context: { contextWindow: this.runtime.contextWindowFor(model) },
            ...(entry.maxTokens === undefined ? {} : { defaultMaxTokens: entry.maxTokens }),
            ...(entry.efforts.length > 0 ? {
                reasoning: {
                    efforts: entry.efforts.map(id => ({ id: id, name: EFFORT_NAMES[id] })),
                    ...(defaultEffort === undefined ? {} : { defaultEffort: defaultEffort }),
                },
            } : {}),
            systemPromptUpdate: 'in-history',
        };
    }
    stream(options) {
        return this.runtime.stream(options);
    }
}
