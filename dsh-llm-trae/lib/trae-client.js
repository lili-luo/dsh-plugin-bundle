/**
 * Direct TRAE CN SOLO chat client (`llm_utils_chat`):
 * - Projects DSH messages, images, and sanitized tools into TRAE SOLO JSON.
 * - Performs bounded head-stream peek to catch HTTP 200 in-stream refusals
 *   before yielding any chunk so account-pool failover can recover transparently.
 * - Streams native DSH `StreamChunk` objects and verifies tool-call JSON completeness.
 * @module dsh-llm-trae/trae-client
 */
import { randomUUID } from 'node:crypto';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { effortLevelFor } from "./catalog.js";
import { classifyHttpError, classifyStreamError, TraeError } from "./failure.js";
import { EP_CHAT, soloHeaders, TRAE_AGENT_HOST } from "./protocol.js";
import { sanitizeToolSchema } from "./schema.js";
import { fetchSettledSessionUsage, mergeSettledCacheIntoUsage, shouldBackfillSessionCache, } from "./session-usage.js";
import { decodeTraeEvent, SseDecoder } from "./sse.js";
const PEEK_MAX_CHUNKS = 64;
const PEEK_MAX_BYTES = 262_144;
const PEEK_SETTLE_MS = 2_500;
function textFromBlocks(blocks) {
    const parts = [];
    for (const block of blocks) {
        if (block.type === 'text')
            parts.push(block.text);
        else if (block.type === 'file')
            parts.push(`[file: ${block.attachment.attachmentId}]`);
    }
    return parts.join('');
}
async function projectContentBlocks(blocks, supportsImages, readImage) {
    const out = [];
    for (const block of blocks) {
        if (block.type === 'text') {
            if (block.text !== '')
                out.push({ type: 'text', text: block.text });
        }
        else if (block.type === 'image') {
            if (block.offloaded !== true && supportsImages && readImage !== undefined) {
                const resolved = await readImage(block);
                if (resolved !== undefined) {
                    out.push({
                        type: 'image_url',
                        image_url: { url: `data:${resolved.mimeType};base64,${resolved.data}` },
                    });
                    continue;
                }
            }
            out.push({ type: 'text', text: `[image: ${block.attachment.attachmentId}]` });
        }
        else if (block.type === 'file') {
            out.push({ type: 'text', text: `[file: ${block.attachment.attachmentId}]` });
        }
    }
    return out;
}
/**
 * Whether a chosen DSH effort should turn TRAE Max Mode on.
 *
 * Only the `max` tier does: it is the tier the catalog reserves for Max Mode,
 * and `effortLevelFor` maps it back onto the model's top thinking level so the
 * request still carries a valid `reasoning_effort`.
 * @param effort - requested DSH effort.
 * @returns true when the request should select the `__max` variant.
 */
function wantsMaxMode(effort) {
    return effort === 'max';
}
/**
 * Project DSH {@link GenerateOptions} into a TRAE SOLO `llm_utils_chat` request body.
 * @param options - DSH model request.
 * @param modelEntry - resolved TRAE model catalog entry.
 * @param readImage - optional attachment image reader.
 * @returns serializable JSON payload object.
 */
export async function buildTraeChatBody(options, modelEntry, readImage) {
    const messages = [];
    if (typeof options.system === 'string' && options.system.trim() !== '') {
        messages.push({ role: 'system', content: [{ type: 'text', text: options.system }] });
    }
    for (const msg of options.messages) {
        switch (msg.role) {
            case 'system': {
                const text = textFromBlocks(msg.content);
                if (text !== '')
                    messages.push({ role: 'system', content: [{ type: 'text', text }] });
                break;
            }
            case 'developer': {
                const text = textFromBlocks(msg.content);
                if (text !== '')
                    messages.push({ role: 'system', content: [{ type: 'text', text }] });
                break;
            }
            case 'user': {
                const parts = await projectContentBlocks(msg.content, modelEntry.supportsImages, readImage);
                messages.push({ role: 'user', content: parts.length > 0 ? parts : [{ type: 'text', text: '' }] });
                break;
            }
            case 'assistant': {
                const textParts = [];
                const reasoningParts = [];
                const toolCalls = [];
                for (const block of msg.content) {
                    if (block.type === 'text')
                        textParts.push(block.text);
                    else if (block.type === 'reasoning')
                        reasoningParts.push(block.text);
                    else if (block.type === 'tool-call') {
                        if (block.name.trim() === '')
                            continue;
                        toolCalls.push({
                            id: block.id,
                            type: 'function',
                            function_call: {
                                name: block.name,
                                arguments: block.arguments,
                            },
                        });
                    }
                }
                const entry = {
                    role: 'assistant',
                    content: [{ type: 'text', text: textParts.join('') }],
                };
                if (reasoningParts.length > 0)
                    entry.reasoning_content = reasoningParts.join('');
                if (toolCalls.length > 0)
                    entry.tool_calls = toolCalls;
                messages.push(entry);
                break;
            }
            case 'tool': {
                const text = textFromBlocks(msg.content);
                messages.push({
                    role: 'tool',
                    tool_call_id: msg.toolCallId,
                    content: [{ type: 'text', text }],
                });
                break;
            }
        }
    }
    const tools = (options.tools ?? []).map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: JSON.stringify(sanitizeToolSchema(tool.parameters)),
        },
    }));
    const body = {
        messages,
        model: modelEntry.wireConfigName,
        config_name: modelEntry.wireConfigName,
        function: modelEntry.wireFunction,
        session_id: randomUUID(),
        stream: true,
    };
    if (tools.length > 0)
        body.tools = tools;
    // TRAE names its levels `light` / `high` / `extra_high`; the DSH picker exposes
    // `low` / `high` / `xhigh`. Send the upstream wording, never the DSH id, and
    // stay silent when no level was chosen so the gateway keeps its own default.
    const effortLevel = options.reasoningEffort === undefined
        ? undefined
        : effortLevelFor(modelEntry, options.reasoningEffort);
    if (effortLevel !== undefined) {
        body.reasoning_effort = effortLevel;
        // Thinking is per-function: most models publish their levels on
        // `solo_agent_remote` / `chat_v3` while the priority routing function reports
        // `support_thinking:false` for the same id. Send a level-carrying turn to the
        // function that actually advertises the level, otherwise the picker claims a
        // strength the request cannot apply.
        if (modelEntry.effortFunction !== undefined)
            body.function = modelEntry.effortFunction;
    }
    // Max Mode is a long-context switch, not a thinking level: TRAE turns it on by
    // routing the request through the function that advertises the switch,
    // selecting the `__max` model variant, and passing the max context budget.
    // `config_name` must stay the plain catalog id — the gateway rejects a
    // `__max` suffix there. Only the `max` tier does this, so ordinary turns keep
    // the cheaper dev routing.
    if (modelEntry.maxMode === true && wantsMaxMode(options.reasoningEffort)) {
        if (modelEntry.maxModeFunction !== undefined)
            body.function = modelEntry.maxModeFunction;
        if (modelEntry.maxWireModel !== undefined)
            body.model = modelEntry.maxWireModel;
        body.model_auto_selection = { strategy: 'max' };
        body.context_window_size = modelEntry.maxContextWindow;
    }
    // The Max variant has its own output ceiling; prefer it when Max Mode is on.
    const maxTokenCeiling = modelEntry.maxMode === true && wantsMaxMode(options.reasoningEffort)
        ? modelEntry.maxModeMaxTokens
        : undefined;
    if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
        body.max_tokens = Math.trunc(options.maxTokens);
    }
    else if (maxTokenCeiling !== undefined && maxTokenCeiling > 0) {
        body.max_tokens = maxTokenCeiling;
    }
    return body;
}
async function readWithTimeout(reader, waitMs) {
    const pending = reader.read();
    void pending.catch(() => { });
    if (waitMs === undefined)
        return { kind: 'chunk', value: await pending };
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout', pending }), Math.max(0, waitMs));
    });
    try {
        return await Promise.race([pending.then(value => ({ kind: 'chunk', value })), timeout]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
function isCompleteToolArguments(raw) {
    if (raw.trim() === '')
        return false;
    try {
        const parsed = JSON.parse(raw);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    }
    catch {
        return false;
    }
}
/**
 * Open a TRAE SOLO chat stream and peek past pre-output diagnostics/queue events
 * before returning the DSH `StreamChunk` generator. Any HTTP >= 400 or pre-output
 * `event: error` throws a classified {@link TraeError} synchronously during `open`,
 * enabling zero-output account failover.
 */
export async function openTraeChatStream(options) {
    const agentHost = (options.agentHost ?? TRAE_AGENT_HOST).replace(/\/$/, '');
    const fetchImpl = options.fetchImpl ?? fetch;
    const maxIdleMs = options.maxIdleMs ?? 180_000;
    const response = await fetchImpl(`${agentHost}${EP_CHAT}`, {
        method: 'POST',
        headers: soloHeaders(options.cred, { stream: true }),
        body: JSON.stringify(options.body),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!response.ok) {
        const bodyText = await response.text();
        throw classifyHttpError(response.status, bodyText, response.headers.get('retry-after'));
    }
    if (response.body === null) {
        throw new TraeError('TRAE upstream returned an empty response body', 'PROVIDER_ERROR', 'server', { status: 502 });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const sse = new SseDecoder();
    const preDecoded = [];
    let bufferedBytes = 0;
    let bufferedChunks = 0;
    let settleDeadline;
    let ended = false;
    let pendingRead;
    try {
        while (bufferedChunks < PEEK_MAX_CHUNKS && bufferedBytes < PEEK_MAX_BYTES) {
            const waitMs = settleDeadline === undefined ? undefined : settleDeadline - Date.now();
            const step = await readWithTimeout(reader, waitMs);
            if (step.kind === 'timeout') {
                pendingRead = step.pending;
                break;
            }
            const res = step.value;
            if (res.done) {
                ended = true;
                for (const frame of sse.finish()) {
                    const ev = decodeTraeEvent(frame);
                    if (ev.type === 'error') {
                        throw classifyStreamError(ev.code, ev.message, ev.extra);
                    }
                    preDecoded.push(ev);
                }
                break;
            }
            bufferedChunks += 1;
            bufferedBytes += res.value.byteLength;
            let sawOutput = false;
            for (const frame of sse.push(decoder.decode(res.value, { stream: true }))) {
                const ev = decodeTraeEvent(frame);
                if (ev.type === 'error') {
                    await reader.cancel().catch(() => { });
                    throw classifyStreamError(ev.code, ev.message, ev.extra);
                }
                preDecoded.push(ev);
                if (ev.type === 'delta' && (ev.text !== '' || ev.reasoning !== '' || ev.toolCalls.length > 0)) {
                    sawOutput = true;
                }
                else if (ev.type === 'usage' || ev.type === 'done') {
                    sawOutput = true;
                }
                else if (ev.type !== 'ignore' && settleDeadline === undefined) {
                    settleDeadline = Date.now() + PEEK_SETTLE_MS;
                }
            }
            if (sawOutput)
                break;
        }
    }
    catch (err) {
        reader.releaseLock();
        throw err;
    }
    const sessionId = typeof options.body.session_id === 'string' && options.body.session_id.trim() !== ''
        ? options.body.session_id.trim()
        : undefined;
    return iterateTraeChunks({
        preDecoded,
        reader,
        decoder,
        sse,
        ended,
        pendingRead,
        maxIdleMs,
        agentHost,
        cred: options.cred,
        fetchImpl,
        resolveSessionUsage: options.resolveSessionUsage ?? true,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(options.sessionUsageOptions === undefined ? {} : { sessionUsageOptions: options.sessionUsageOptions }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
}
async function* iterateTraeChunks(state) {
    let blockIndex = 0;
    let openBlock;
    let sawAnyOutput = false;
    let usage;
    let upstreamFinishReason;
    let midStreamError;
    const toolCalls = new Map();
    function* closeOpenBlock() {
        if (openBlock === undefined)
            return;
        const block = openBlock.type === 'text'
            ? { type: 'text', text: openBlock.text }
            : { type: 'reasoning', text: openBlock.text };
        yield { type: 'block-end', index: openBlock.index, block };
        openBlock = undefined;
    }
    function* processEvent(ev) {
        switch (ev.type) {
            case 'delta': {
                if (ev.reasoning !== '') {
                    sawAnyOutput = true;
                    if (openBlock?.type !== 'reasoning') {
                        yield* closeOpenBlock();
                        openBlock = { index: blockIndex++, type: 'reasoning', text: '' };
                        yield { type: 'block-start', index: openBlock.index, blockType: 'reasoning' };
                    }
                    openBlock.text += ev.reasoning;
                    yield { type: 'reasoning-delta', index: openBlock.index, text: ev.reasoning };
                }
                if (ev.text !== '') {
                    sawAnyOutput = true;
                    if (openBlock?.type !== 'text') {
                        yield* closeOpenBlock();
                        openBlock = { index: blockIndex++, type: 'text', text: '' };
                        yield { type: 'block-start', index: openBlock.index, blockType: 'text' };
                    }
                    openBlock.text += ev.text;
                    yield { type: 'text-delta', index: openBlock.index, text: ev.text };
                }
                if (ev.toolCalls.length > 0) {
                    sawAnyOutput = true;
                    yield* closeOpenBlock();
                    for (const call of ev.toolCalls) {
                        let draft = toolCalls.get(call.index);
                        if (draft === undefined) {
                            draft = {
                                blockIndex: blockIndex++,
                                id: ToolCallId(call.id ?? `call_${randomUUID().replaceAll('-', '').slice(0, 16)}`),
                                name: call.name ?? '',
                                arguments: '',
                                started: true,
                            };
                            toolCalls.set(call.index, draft);
                            yield { type: 'block-start', index: draft.blockIndex, blockType: 'tool-call' };
                        }
                        else {
                            if (call.id !== undefined)
                                draft.id = ToolCallId(call.id);
                            if (call.name !== undefined && call.name !== '')
                                draft.name = call.name;
                        }
                        const deltaText = call.argumentsDelta ?? '';
                        draft.arguments += deltaText;
                        if (deltaText !== '' || call.name !== undefined) {
                            yield {
                                type: 'tool-call-delta',
                                index: draft.blockIndex,
                                id: draft.id,
                                ...(call.name === undefined ? {} : { name: call.name }),
                                argumentsDelta: deltaText,
                            };
                        }
                    }
                }
                break;
            }
            case 'usage':
                usage = ev.usage;
                break;
            case 'done':
                if (ev.finishReason !== undefined)
                    upstreamFinishReason = ev.finishReason;
                break;
            case 'error':
                midStreamError = classifyStreamError(ev.code, ev.message, ev.extra);
                break;
            default:
                break;
        }
    }
    try {
        for (const ev of state.preDecoded) {
            yield* processEvent(ev);
            if (midStreamError !== undefined)
                break;
        }
        let ended = state.ended;
        let pending = state.pendingRead;
        while (!ended && midStreamError === undefined) {
            if (state.signal?.aborted) {
                await state.reader.cancel().catch(() => { });
                yield* closeOpenBlock();
                yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
                return;
            }
            let readRes;
            if (pending !== undefined) {
                const timed = await Promise.race([
                    pending.then(v => ({ kind: 'chunk', v })),
                    new Promise(resolve => {
                        const t = setTimeout(() => resolve({ kind: 'idle' }), state.maxIdleMs);
                        t.unref?.();
                    }),
                ]);
                pending = undefined;
                if (timed.kind === 'idle') {
                    await state.reader.cancel().catch(() => { });
                    midStreamError = new TraeError('TRAE stream timed out with no progress', 'TIMEOUT', 'server', { status: 504 });
                    break;
                }
                readRes = timed.v;
            }
            else {
                const step = await readWithTimeout(state.reader, state.maxIdleMs);
                if (step.kind === 'timeout') {
                    await state.reader.cancel().catch(() => { });
                    midStreamError = new TraeError('TRAE stream timed out with no progress', 'TIMEOUT', 'server', { status: 504 });
                    break;
                }
                readRes = step.value;
            }
            if (readRes.done) {
                ended = true;
                for (const frame of state.sse.finish()) {
                    yield* processEvent(decodeTraeEvent(frame));
                }
                break;
            }
            for (const frame of state.sse.push(state.decoder.decode(readRes.value, { stream: true }))) {
                yield* processEvent(decodeTraeEvent(frame));
                if (midStreamError !== undefined)
                    break;
            }
        }
        yield* closeOpenBlock();
        if (midStreamError !== undefined) {
            if (usage !== undefined
                && sawAnyOutput
                && state.resolveSessionUsage
                && state.sessionId !== undefined
                && shouldBackfillSessionCache(usage)
                && !state.signal?.aborted) {
                const settled = await fetchSettledSessionUsage({
                    agentHost: state.agentHost,
                    cred: state.cred,
                    sessionId: state.sessionId,
                    fetchImpl: state.fetchImpl,
                    ...(state.signal === undefined ? {} : { signal: state.signal }),
                    ...(state.sessionUsageOptions === undefined ? {} : { options: state.sessionUsageOptions }),
                });
                if (settled !== undefined) {
                    usage = mergeSettledCacheIntoUsage(usage, settled);
                }
            }
            if (usage !== undefined)
                yield { type: 'usage', usage };
            yield {
                type: 'finish',
                reason: {
                    kind: 'error',
                    failure: {
                        message: midStreamError.message,
                        code: midStreamError.code,
                        ...(midStreamError.status === undefined ? {} : { status: midStreamError.status }),
                    },
                },
            };
            return;
        }
        let anyTruncatedTool = false;
        const sortedCalls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
        for (const call of sortedCalls) {
            if (call.name === '' || !isCompleteToolArguments(call.arguments)) {
                anyTruncatedTool = true;
                continue;
            }
            yield {
                type: 'block-end',
                index: call.blockIndex,
                block: {
                    type: 'tool-call',
                    id: call.id,
                    name: call.name,
                    arguments: call.arguments,
                },
            };
        }
        if (usage !== undefined
            && sawAnyOutput
            && state.resolveSessionUsage
            && state.sessionId !== undefined
            && shouldBackfillSessionCache(usage)
            && !state.signal?.aborted) {
            const settled = await fetchSettledSessionUsage({
                agentHost: state.agentHost,
                cred: state.cred,
                sessionId: state.sessionId,
                fetchImpl: state.fetchImpl,
                ...(state.signal === undefined ? {} : { signal: state.signal }),
                ...(state.sessionUsageOptions === undefined ? {} : { options: state.sessionUsageOptions }),
            });
            if (settled !== undefined) {
                usage = mergeSettledCacheIntoUsage(usage, settled);
            }
        }
        if (usage !== undefined)
            yield { type: 'usage', usage };
        if (upstreamFinishReason === 'length' || anyTruncatedTool) {
            yield { type: 'finish', reason: { kind: 'max-tokens' } };
            return;
        }
        if (sortedCalls.length > 0) {
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
        }
        if (!sawAnyOutput) {
            yield {
                type: 'finish',
                reason: {
                    kind: 'error',
                    failure: { message: 'TRAE returned an empty response with no content', code: 'EMPTY_RESPONSE' },
                },
            };
            return;
        }
        yield { type: 'finish', reason: { kind: 'stop' } };
    }
    catch (error) {
        yield* closeOpenBlock();
        if (state.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
            return;
        }
        const failure = error instanceof TraeError
            ? {
                message: error.message,
                code: error.code,
                ...(error.status === undefined ? {} : { status: error.status }),
            }
            : {
                message: error instanceof Error ? error.message : String(error),
                code: 'TRANSPORT',
            };
        yield { type: 'finish', reason: { kind: 'error', failure } };
    }
    finally {
        try {
            state.reader.releaseLock();
        }
        catch { /* ignore */ }
    }
}
