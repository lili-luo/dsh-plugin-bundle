/**
 * Per-conversation ACP session state and the turn pump that maps one ACP
 * prompt turn onto DSH model steps.
 *
 * An ACP prompt turn can span many model calls: Qoder calls a DSH tool through
 * the MCP bridge, the call parks, and the pump ends the current DSH step with
 * `finish(tool-calls)`. DSH runs the tool through its own pipeline and opens
 * the next step with the result, which resolves the parked call and resumes
 * the same ACP turn until `session/prompt` settles.
 * @module dsh-llm-qoder-acp/conversation
 */
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm';
import { classifyAcpResult, labeled } from "./failure.js";
import { AsyncQueue, deferred } from "./util.js";
/** One running ACP prompt turn. */
export class AcpTurn {
    sessionTag;
    generation;
    events = new AsyncQueue();
    /** Calls handed to DSH whose results have not arrived yet. */
    pendingCalls = new Map();
    /** Calls the agent issued during this turn. */
    calls = new Map();
    /** The agent ended the prompt. */
    finished = false;
    /** The underlying prompt request settled (resolved or rejected). */
    settled = false;
    /** The turn produced visible text or a tool call. */
    produced = false;
    nextCall = 0;
    /**
     * @param sessionTag - short ACP session tag used in synthesized call ids.
     * @param generation - monotonically increasing conversation turn number.
     */
    constructor(sessionTag, generation) {
        this.sessionTag = sessionTag;
        this.generation = generation;
    }
    /**
     * Register one agent tool call.
     * @param name - DSH tool name.
     * @param args - parsed arguments.
     * @returns the parked call.
     */
    park(name, args) {
        const call = {
            id: ToolCallId(`qd_${this.sessionTag}_${this.generation}_${++this.nextCall}`),
            name,
            argumentsJson: JSON.stringify(args),
            turn: this,
            result: deferred(),
        };
        this.calls.set(call.id, call);
        this.events.push({ kind: 'park', call });
        return call;
    }
    /**
     * Route one ACP session update into the event queue.
     * @param update - the agent notification.
     */
    onUpdate(update) {
        if (update.sessionUpdate === 'usage_update') {
            // Bare `{used,size}` updates are context pressure snapshots; tolerate
            // frames missing numeric fields without crashing the JSON-RPC transport.
            if (typeof update.used !== 'number' || typeof update.size !== 'number' || !Number.isFinite(update.used) || !Number.isFinite(update.size))
                return;
            this.events.push({
                kind: 'usage',
                update: {
                    used: update.used,
                    size: update.size,
                    ...update._meta !== undefined ? { _meta: update._meta } : {},
                },
            });
            return;
        }
        const text = update.content?.type === 'text' ? update.content.text ?? '' : '';
        if (text.length === 0)
            return;
        if (update.sessionUpdate === 'agent_message_chunk')
            this.events.push({ kind: 'text', text });
        else if (update.sessionUpdate === 'agent_thought_chunk')
            this.events.push({ kind: 'thought', text });
    }
    /**
     * Abandon every parked call with an error result.
     * @param reason - message delivered to the agent.
     */
    abandon(reason) {
        for (const call of this.calls.values()) {
            call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true });
        }
        this.pendingCalls.clear();
    }
}
function permissionDeniedOutcome(result) {
    const meta = result._meta;
    if (meta === undefined)
        return false;
    return meta.outcome === 'PERMISSION_DENIED'
        || meta['qoder/outcome'] === 'PERMISSION_DENIED'
        || meta['qodercn/outcome'] === 'PERMISSION_DENIED';
}
/**
 * Stream one DSH step out of the running turn.
 * @param turn - the running ACP turn.
 * @param host - owner effects.
 * @param signal - DSH cancellation.
 * @yields DSH stream chunks ending with one finish chunk.
 */
export async function* pumpStep(turn, host, signal) {
    let index = 0;
    let open;
    const close = function* () {
        if (open === undefined)
            return;
        const block = open.type === 'text' ? { type: 'text', text: open.text } : { type: 'reasoning', text: open.text };
        yield { type: 'block-end', index: open.index, block };
        open = undefined;
    };
    const append = function* (type, text) {
        if (open?.type !== type) {
            yield* close();
            open = { index: index++, type, text: '' };
            yield { type: 'block-start', index: open.index, blockType: type };
        }
        open.text += text;
        yield type === 'text' ? { type: 'text-delta', index: open.index, text } : { type: 'reasoning-delta', index: open.index, text };
    };
    for (;;) {
        const ready = await turn.events.wait(signal);
        if (!ready) {
            host.cancel();
            turn.abandon('The harness cancelled this request.');
            yield* close();
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
            return;
        }
        const event = turn.events.shift();
        switch (event.kind) {
            case 'thought':
                yield* append('reasoning', event.text);
                break;
            case 'text':
                turn.produced = true;
                yield* append('text', event.text);
                break;
            case 'usage':
                host.recordUsage(event.update);
                break;
            case 'park': {
                turn.produced = true;
                yield* close();
                const batch = [event.call];
                // Parallel calls of one model response arrive within a short window.
                while (await turn.events.wait(signal, host.parkSettleMs)) {
                    const next = turn.events.peek();
                    if (next?.kind !== 'park')
                        break;
                    turn.events.shift();
                    batch.push(next.call);
                }
                for (const call of batch) {
                    const blockIndex = index++;
                    turn.pendingCalls.set(call.id, call);
                    yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
                    yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson };
                    yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson } };
                }
                const usage = await host.consumeStepUsage?.();
                if (usage !== undefined)
                    yield { type: 'usage', usage };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            case 'done': {
                host.recordPromptResult?.(event.result);
                turn.finished = true;
                yield* close();
                const stop = event.result.stopReason;
                if (stop === 'end_turn' && !turn.produced) {
                    // Silent upstream failures (rate limit, quota, auth, 10605) can
                    // surface as an empty end_turn; let the host inspect stderr/meta first.
                    const silent = await host.inspectSilentFailure?.(event.result);
                    if (silent !== undefined) {
                        const silentUsage = await host.consumeStepUsage?.();
                        if (silentUsage !== undefined)
                            yield { type: 'usage', usage: silentUsage };
                        yield { type: 'finish', reason: { kind: 'error', failure: silent } };
                        return;
                    }
                    throw new LlmError(labeled('EMPTY_RESPONSE', 'Qoder ended the turn without visible output'), 'EMPTY_RESPONSE');
                }
                // The exact per-step TokenUsage must be yielded before the terminal
                // `finish`; `finish` is terminal and no chunk may follow it.
                const usage = await host.consumeStepUsage?.();
                if (usage !== undefined)
                    yield { type: 'usage', usage };
                switch (stop) {
                    case 'end_turn':
                        yield { type: 'finish', reason: { kind: 'stop' } };
                        return;
                    case 'max_tokens':
                    case 'max_turn_requests':
                        yield { type: 'finish', reason: { kind: 'max-tokens' } };
                        return;
                    case 'cancelled':
                        if (permissionDeniedOutcome(event.result)) {
                            yield {
                                type: 'finish',
                                reason: {
                                    kind: 'error',
                                    failure: { message: 'Qoder denied a tool permission and ended the turn', code: 'PROVIDER_ERROR' },
                                },
                            };
                            return;
                        }
                        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Qoder cancelled the turn', code: 'ABORTED' } } };
                        return;
                    case 'refusal': {
                        const failure = classifyAcpResult(event.result)
                            ?? { message: labeled('REFUSAL', 'Qoder stopped the turn as a refusal.'), code: 'REFUSAL' };
                        yield { type: 'finish', reason: { kind: 'error', failure } };
                        return;
                    }
                    default:
                        yield { type: 'finish', reason: { kind: 'error', failure: { message: `Qoder stopped: ${stop}`, code: 'PROVIDER_ERROR' } } };
                        return;
                }
            }
            case 'error':
                turn.finished = true;
                yield* close();
                throw event.error;
        }
    }
}
