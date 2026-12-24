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

import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { AcpPromptResult, AcpSessionUpdate, AcpUsageUpdate } from './acp-process.ts'
import { classifyAcpResult, labeled, type ClassifiedFailure } from './failure.ts'
import type { BridgeToolResult } from './mcp-bridge.ts'
import { AsyncQueue, deferred, type Deferred } from './util.ts'

/** One tool call the agent issued and DSH has to run. */
export interface ParkedCall {
  readonly id: ToolCallId
  readonly name: string
  readonly argumentsJson: string
  /** The turn that parked this call; a later turn's result is discarded. */
  readonly turn: AcpTurn
  readonly result: Deferred<BridgeToolResult>
}

/** Event observed during one ACP turn. */
export type TurnEvent =
  | { kind: 'thought'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'usage'; update: AcpUsageUpdate }
  | { kind: 'park'; call: ParkedCall }
  | { kind: 'done'; result: AcpPromptResult }
  | { kind: 'error'; error: Error }

/** One running ACP prompt turn. */
export class AcpTurn {
  readonly events = new AsyncQueue<TurnEvent>()
  /** Calls handed to DSH whose results have not arrived yet. */
  readonly pendingCalls = new Map<string, ParkedCall>()
  /** Calls the agent issued during this turn. */
  readonly calls = new Map<string, ParkedCall>()
  /** The agent ended the prompt. */
  finished = false
  /** The underlying prompt request settled (resolved or rejected). */
  settled = false
  /** The turn produced visible text or a tool call. */
  produced = false
  private nextCall = 0

  /**
   * @param sessionTag - short ACP session tag used in synthesized call ids.
   * @param generation - monotonically increasing conversation turn number.
   */
  constructor(private readonly sessionTag: string, readonly generation: number) {}

  /**
   * Register one agent tool call.
   * @param name - DSH tool name.
   * @param args - parsed arguments.
   * @returns the parked call.
   */
  park(name: string, args: Record<string, unknown>): ParkedCall {
    const call: ParkedCall = {
      id: ToolCallId(`qd_${this.sessionTag}_${this.generation}_${++this.nextCall}`),
      name,
      argumentsJson: JSON.stringify(args),
      turn: this,
      result: deferred<BridgeToolResult>(),
    }
    this.calls.set(call.id, call)
    this.events.push({ kind: 'park', call })
    return call
  }

  /**
   * Route one ACP session update into the event queue.
   * @param update - the agent notification.
   */
  onUpdate(update: AcpSessionUpdate): void {
    if (update.sessionUpdate === 'usage_update') {
      // Bare `{used,size}` updates are context pressure snapshots; tolerate
      // frames missing numeric fields without crashing the JSON-RPC transport.
      if (typeof update.used !== 'number' || typeof update.size !== 'number' || !Number.isFinite(update.used) || !Number.isFinite(update.size)) return
      this.events.push({
        kind: 'usage',
        update: {
          used: update.used,
          size: update.size,
          ...update._meta !== undefined ? { _meta: update._meta } : {},
        },
      })
      return
    }
    const text = update.content?.type === 'text' ? update.content.text ?? '' : ''
    if (text.length === 0) return
    if (update.sessionUpdate === 'agent_message_chunk') this.events.push({ kind: 'text', text })
    else if (update.sessionUpdate === 'agent_thought_chunk') this.events.push({ kind: 'thought', text })
  }

  /**
   * Abandon every parked call with an error result.
   * @param reason - message delivered to the agent.
   */
  abandon(reason: string): void {
    for (const call of this.calls.values()) {
      call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true })
    }
    this.pendingCalls.clear()
  }
}

/** Effects the pump needs from its owner. */
export interface PumpHost {
  /** Window that groups parallel tool calls into one DSH step. */
  parkSettleMs: number
  /** Request cancellation of the running turn. */
  cancel(): void
  /**
   * Observe one bare `{used,size}` context snapshot report. The snapshot is
   * context pressure, not per-call token accounting; it is never emitted as a
   * {@link TokenUsage} chunk by itself. The exact per-step `TokenUsage` is
   * extracted by `consumeStepUsage` and yielded through `{ type: 'usage', usage }`
   * before each terminal `finish`.
   */
  recordUsage(update: AcpUsageUpdate): void
  /** Extract the exact per-step {@link TokenUsage} immediately before a terminal `finish`. */
  consumeStepUsage?(): Promise<TokenUsage | undefined>
  /** Observe every settled `session/prompt` result at the start of the `done` branch. */
  recordPromptResult?(result: AcpPromptResult): void
  /**
   * Inspect an apparently empty `end_turn` (`stopReason === 'end_turn'` with no
   * visible text or tool call) for silent upstream failures in stderr/meta.
   * Returns the classified failure when one is found, else undefined.
   */
  inspectSilentFailure?(result: AcpPromptResult): Promise<ClassifiedFailure | undefined> | ClassifiedFailure | undefined
}

function permissionDeniedOutcome(result: AcpPromptResult): boolean {
  const meta = result._meta
  if (meta === undefined) return false
  return meta.outcome === 'PERMISSION_DENIED'
    || meta['qoder/outcome'] === 'PERMISSION_DENIED'
    || meta['qodercn/outcome'] === 'PERMISSION_DENIED'
}

/**
 * Stream one DSH step out of the running turn.
 * @param turn - the running ACP turn.
 * @param host - owner effects.
 * @param signal - DSH cancellation.
 * @yields DSH stream chunks ending with one finish chunk.
 */
export async function * pumpStep(turn: AcpTurn, host: PumpHost, signal: AbortSignal | undefined): AsyncGenerator<StreamChunk> {
  let index = 0
  let open: { index: number; type: 'text' | 'reasoning'; text: string } | undefined
  const close = function * (): Generator<StreamChunk> {
    if (open === undefined) return
    const block: ContentBlock = open.type === 'text' ? { type: 'text', text: open.text } : { type: 'reasoning', text: open.text }
    yield { type: 'block-end', index: open.index, block }
    open = undefined
  }
  const append = function * (type: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
    if (open?.type !== type) {
      yield * close()
      open = { index: index++, type, text: '' }
      yield { type: 'block-start', index: open.index, blockType: type }
    }
    open.text += text
    yield type === 'text' ? { type: 'text-delta', index: open.index, text } : { type: 'reasoning-delta', index: open.index, text }
  }

  for (;;) {
    const ready = await turn.events.wait(signal)
    if (!ready) {
      host.cancel()
      turn.abandon('The harness cancelled this request.')
      yield * close()
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } }
      return
    }
    const event = turn.events.shift() as TurnEvent
    switch (event.kind) {
      case 'thought':
        yield * append('reasoning', event.text)
        break
      case 'text':
        turn.produced = true
        yield * append('text', event.text)
        break
      case 'usage':
        host.recordUsage(event.update)
        break
      case 'park': {
        turn.produced = true
        yield * close()
        const batch: ParkedCall[] = [event.call]
        // Parallel calls of one model response arrive within a short window.
        while (await turn.events.wait(signal, host.parkSettleMs)) {
          const next = turn.events.peek()
          if (next?.kind !== 'park') break
          turn.events.shift()
          batch.push(next.call)
        }
        for (const call of batch) {
          const blockIndex = index++
          turn.pendingCalls.set(call.id, call)
          yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson }
          yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson } }
        }
        const usage = await host.consumeStepUsage?.()
        if (usage !== undefined) yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      case 'done': {
        host.recordPromptResult?.(event.result)
        turn.finished = true
        yield * close()
        const stop = event.result.stopReason

        if (stop === 'end_turn' && !turn.produced) {
          // Silent upstream failures (rate limit, quota, auth, 10605) can
          // surface as an empty end_turn; let the host inspect stderr/meta first.
          const silent = await host.inspectSilentFailure?.(event.result)
          if (silent !== undefined) {
            const silentUsage = await host.consumeStepUsage?.()
            if (silentUsage !== undefined) yield { type: 'usage', usage: silentUsage }
            yield { type: 'finish', reason: { kind: 'error', failure: silent } }
            return
          }
          throw new LlmError(labeled('EMPTY_RESPONSE', 'Qoder ended the turn without visible output'), 'EMPTY_RESPONSE')
        }

        // The exact per-step TokenUsage must be yielded before the terminal
        // `finish`; `finish` is terminal and no chunk may follow it.
        const usage = await host.consumeStepUsage?.()
        if (usage !== undefined) yield { type: 'usage', usage }
        switch (stop) {
          case 'end_turn':
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          case 'max_tokens':
          case 'max_turn_requests':
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          case 'cancelled':
            if (permissionDeniedOutcome(event.result)) {
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: { message: 'Qoder denied a tool permission and ended the turn', code: 'PROVIDER_ERROR' },
                },
              }
              return
            }
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Qoder cancelled the turn', code: 'ABORTED' } } }
            return
          case 'refusal': {
            const failure = classifyAcpResult(event.result)
              ?? { message: labeled('REFUSAL', 'Qoder stopped the turn as a refusal.'), code: 'REFUSAL' }
            yield { type: 'finish', reason: { kind: 'error', failure } }
            return
          }
          default:
            yield { type: 'finish', reason: { kind: 'error', failure: { message: `Qoder stopped: ${stop}`, code: 'PROVIDER_ERROR' } } }
            return
        }
      }
      case 'error':
        turn.finished = true
        yield * close()
        throw event.error
    }
  }
}
