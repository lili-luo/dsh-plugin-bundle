/**
 * Projection of DSH request history into Qoder ACP prompts.
 *
 * ACP sessions own their history, so DSH replays its authoritative history
 * once when a session is (re)built and afterwards sends only new input. ACP v1
 * has no client system-prompt channel, so the CLI is launched with
 * `--system-prompt` carrying a short DSH bridge prompt (see
 * {@link bridgeSystemPrompt}) that replaces Qoder's long default CLI prompt,
 * and the first prompt of a session opens with a `<dsh_context>` block
 * carrying the full DSH system prompt, the MCP tool prefix of this exact
 * session, and the instruction to stay on the injected first-class MCP tools
 * (`--tools ""` strips every Qoder built-in tool, while injected `mcp__*`
 * tools survive); earlier turns follow as a delimited `<dsh_history>`
 * transcript in front of the newest user input. Tool calls keep the
 * agent-visible `mcp__<server>__` names.
 * @module dsh-llm-qoder-acp/history
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AcpPromptBlock } from './acp-process.ts'
import { labeled } from './failure.ts'

/**
 * Server names are generated as `dsh_<16 hex>`; the agent prefixes tool names with `mcp__<server>__`.
 */
export function toolPrefix(serverName: string): string {
  return `mcp__${serverName}__`
}

/**
 * The short DSH bridge system prompt passed to `qodercn --acp --system-prompt`
 * or `qoder --acp --system-prompt`. It replaces Qoder's multi-thousand-token
 * default CLI prompt (its built-in-tool and memory habits do not exist in a
 * harness session) and keeps the OS `ARG_MAX` headroom for the real payload,
 * which arrives inside the first message's `<dsh_context>` block.
 * @param prefix - this session's agent-visible tool prefix.
 * @returns the replacement system prompt text.
 */
export function bridgeSystemPrompt(prefix: string): string {
  return [
    'You are running as the model backend of a DeepSeek Harness (DSH) session. DSH owns the conversation, the tools, and their permission policy.',
    `All actions must directly call the tools prefixed \`${prefix}\`: a tool named \`X\` in the instructions is the tool \`${prefix}X\` (non-alphanumeric characters in \`X\`, such as \`-\`, appear as \`_\` in the tool identifier). Pass arguments exactly as each tool's JSON Schema defines.`,
    'The first user message of the session carries <dsh_context> with the complete DSH system instructions, and <dsh_history> with the transcript of earlier turns.',
    'Continue from the newest input without repeating actions that already completed, and never reach for tools outside the harness-provided set.',
  ].join('\n')
}

/**
 * Replay budget for history plus live input: 1.5 MiB (sized for Qoder's 1M
 * context window). A conversation that no longer fits is refused explicitly so
 * DSH compacts instead of the plugin silently dropping context.
 */
export const REPLAY_BUDGET_BYTES = 1536 * 1024

/** Absolute prompt ceiling for the ACP transport; no replay may ever exceed it. */
export const MAX_REPLAY_BYTES = 2048 * 1024

const CONTEXT_OPEN = '<dsh_context>\n'
const CONTEXT_CLOSE = '\n</dsh_context>\n\n'
const HISTORY_OPEN = '<dsh_history>\n'
const HISTORY_CLOSE = '\n</dsh_history>\n\n'
/** Upper bound of the omission notice, reserved before history is selected. */
const OMISSION_NOTICE_RESERVE_BYTES = 128

/**
 * Live input for a rebuild whose trailing messages are all tool results (for
 * example right after compaction in the middle of a tool loop), so the agent
 * receives a meaningful instruction instead of an empty prompt.
 */
export const EMPTY_INPUT_CONTINUATION = 'Continue the task from the latest tool results above.'

/** Image bytes resolved for one durable image reference. */
export interface ResolvedImage {
  data: string
  mimeType: string
}

/** Resolves image blocks to inline bytes; undefined sends a text placeholder. */
export type ImageResolver = (block: Extract<ContentBlock, { type: 'image' }>) => Promise<ResolvedImage | undefined>

/** System prompt and conversation messages split from one request. */
export interface SplitRequest {
  system: string
  messages: readonly RequestMessage[]
}

/**
 * Split leading system messages (and the one-shot `system` field) from history.
 * @param options - the model request.
 * @returns the combined system text and the remaining messages.
 */
export function splitSystem(options: GenerateOptions): SplitRequest {
  const parts: string[] = []
  if (options.system !== undefined && options.system.length > 0) parts.push(options.system)
  let index = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    parts.push(textOf(message.content))
    index++
  }
  return { system: parts.filter(Boolean).join('\n\n'), messages: options.messages.slice(index) }
}

/**
 * Join the text blocks of one message.
 * @param content - message content blocks.
 * @returns concatenated text.
 */
export function textOf(content: readonly ContentBlock[]): string {
  return content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('')
}

/**
 * The `<dsh_context>` block that opens a session: DSH system prompt, the
 * bridge instructions for this exact server name, and the hard instruction to
 * stay on the injected MCP tools.
 * @param system - the DSH system prompt.
 * @param prefix - this session's agent-visible tool prefix.
 * @returns the complete block.
 */
export function contextBlock(system: string, prefix: string): string {
  const preamble = [
    'You are the primary model of a DeepSeek Harness (DSH) session. The harness owns the conversation, the tools, and their permissions.',
    `Every harness tool is provided to you as a first-class tool under the prefix \`${prefix}\`: a tool named \`X\` in the instructions below is directly available as \`${prefix}X\` (non-alphanumeric characters in \`X\`, such as \`-\`, appear as \`_\` in the tool identifier). Pass arguments exactly as their schemas define.`,
    `Qoder's own built-in tools (Bash, Read, Edit, Write, Glob, Grep, Skill, Agent, and the like) are disabled and are outside the harness policy. Every operation — reading, writing, searching, running commands, loading skills, delegating to subagents — must call the \`${prefix}*\` tools directly.`,
    'When a user message contains a <dsh_history> block, it reproduces the earlier part of this conversation; continue from the newest input after it without repeating completed actions.',
  ].join('\n')
  const body = system.length > 0 ? `${preamble}\n\n${system}` : preamble
  return `${CONTEXT_OPEN}${body}${CONTEXT_CLOSE}`
}

/**
 * Break forged session delimiters inside replayed content. This is a
 * best-effort instruction safeguard, not a security control: the replay text
 * is model input, and the real control is that every tool call routes back
 * through DSH.
 * @param text - rendered transcript text.
 * @returns text with `<dsh_context>`, `<dsh_history>`, and `</dsh` prefixes broken.
 */
export function sanitizeTranscript(text: string): string {
  return text
    .replaceAll('<dsh_context>', '<dsh_·context>')
    .replaceAll('<dsh_history>', '<dsh_·history>')
    .replaceAll('</dsh', '<dsh_·')
}

/**
 * Render a list of messages as transcript text.
 * @param messages - earlier conversation messages.
 * @param prefix - this session's agent-visible tool prefix.
 * @returns transcript lines with forged delimiters neutralized.
 */
export function renderTranscript(messages: readonly RequestMessage[], prefix: string): string {
  const lines: string[] = []
  for (const message of messages) {
    switch (message.role) {
      case 'user':
        lines.push(`<user>\n${renderBlocks(message.content, prefix)}\n</user>`)
        break
      case 'assistant': {
        const text = renderBlocks(message.content.filter(b => b.type !== 'tool-call' && b.type !== 'reasoning'), prefix)
        if (text.length > 0) lines.push(`<assistant>\n${text}\n</assistant>`)
        for (const block of message.content) {
          if (block.type === 'tool-call') {
            lines.push(`<tool_call id="${block.id}" name="${prefix}${block.name}">\n${block.arguments}\n</tool_call>`)
          }
        }
        break
      }
      case 'tool':
        lines.push(`<tool_result id="${message.toolCallId}"${message.isError === true ? ' error="true"' : ''}>\n${renderBlocks(message.content, prefix)}\n</tool_result>`)
        break
      case 'developer': {
        const text = renderBlocks(message.content, prefix)
        if (text.length > 0) lines.push(`<harness_notice>\n${text}\n</harness_notice>`)
        break
      }
      case 'system':
        lines.push(`<system_update>\n${renderBlocks(message.content, prefix)}\n</system_update>`)
        break
      default:
        break
    }
  }
  return sanitizeTranscript(lines.join('\n\n'))
}

function renderBlocks(content: readonly ContentBlock[], prefix: string): string {
  const parts: string[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'image':
        parts.push(`[image ${block.attachment.attachmentId}${block.offloaded === true ? ' (offloaded)' : ''}]`)
        break
      case 'file':
        parts.push(`[file ${block.attachment.attachmentId}]`)
        break
      case 'tool-addition':
        parts.push(`[tool added: ${prefix}${block.toolName}]`)
        break
      case 'tool-removal':
        parts.push(`[tool removed: ${prefix}${block.toolName}]`)
        break
      default:
        break
    }
  }
  return parts.join('\n')
}

/**
 * Convert one user-role message into ACP prompt blocks, inlining images.
 * @param content - user content blocks.
 * @param prefix - this session's agent-visible tool prefix.
 * @param resolveImage - image byte resolver.
 * @returns prompt blocks in content order.
 */
export async function promptBlocks(content: readonly ContentBlock[], prefix: string, resolveImage: ImageResolver): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text.length > 0) blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && block.offloaded !== true) {
      const image = await resolveImage(block)
      if (image !== undefined) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      else blocks.push({ type: 'text', text: `[image ${block.attachment.attachmentId} unavailable]` })
    } else {
      const text = renderBlocks([block], prefix)
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
  }
  return blocks
}

/**
 * Build the prompt that (re)creates a session: the `<dsh_context>` system
 * instruction, earlier history as a transcript, then the trailing input
 * messages as live content.
 *
 * The trailing input is always complete. History renders newest-first into the
 * remaining byte budget, so the most recent turns survive and only the oldest
 * messages are omitted; an omitted prefix is announced inside the block. When
 * the newest input alone exceeds the budget the request fails explicitly so
 * DSH compacts, and the assembled prompt may never exceed the transport
 * ceiling.
 * @param system - the DSH system prompt.
 * @param prefix - this session's agent-visible tool prefix.
 * @param history - messages before the trailing input.
 * @param input - trailing input messages sent as live content.
 * @param resolveImage - image byte resolver.
 * @param maxBytes - replay budget in bytes, clamped to {@link MAX_REPLAY_BYTES}.
 * @returns prompt blocks.
 */
export async function replayPrompt(
  system: string,
  prefix: string,
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  maxBytes: number,
): Promise<AcpPromptBlock[]> {
  const budget = Math.min(maxBytes, MAX_REPLAY_BYTES)
  const inputBlocks: AcpPromptBlock[] = input.length > 0
    ? await inputPrompt(input, prefix, resolveImage)
    : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }]
  const inputBytes = inputBlocks.reduce((total, block) => total + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  if (inputBytes > budget) {
    throw new LlmError(
      labeled('CONTEXT_WINDOW_EXCEEDED', `The newest user input is ${inputBytes} bytes, above the ${budget}-byte Qoder replay budget.`),
      'CONTEXT_WINDOW_EXCEEDED',
    )
  }
  const context = contextBlock(system, prefix)
  const blocks: AcpPromptBlock[] = [{ type: 'text', text: context }]
  if (history.length > 0) {
    const overhead = utf8Bytes(context) + utf8Bytes(HISTORY_OPEN) + utf8Bytes(HISTORY_CLOSE) + OMISSION_NOTICE_RESERVE_BYTES
    const text = historyTranscript(history, prefix, Math.max(0, budget - inputBytes - overhead))
    if (text.length > 0) blocks.push({ type: 'text', text })
  }
  blocks.push(...inputBlocks)
  const totalBytes = blocks.reduce((total, block) => total + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  if (totalBytes > MAX_REPLAY_BYTES) {
    throw new LlmError(labeled('CONTEXT_WINDOW_EXCEEDED', `The replay prompt is ${totalBytes} bytes, above the ${MAX_REPLAY_BYTES}-byte Qoder transport ceiling.`), 'CONTEXT_WINDOW_EXCEEDED')
  }
  return blocks
}

/**
 * Render the newest messages that fit `budget`, announcing any omitted prefix.
 * @param history - messages before the trailing input.
 * @param prefix - this session's agent-visible tool prefix.
 * @param budget - byte budget for the transcript body.
 * @returns the complete `<dsh_history>` block, or an empty string without history.
 */
function historyTranscript(history: readonly RequestMessage[], prefix: string, budget: number): string {
  const parts: string[] = []
  let used = 0
  let dropped = 0
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index] as RequestMessage
    const rendered = renderTranscript([message], prefix)
    const separator = parts.length === 0 ? 0 : 2
    const bytes = utf8Bytes(rendered)
    if (used + separator + bytes > budget) {
      if (parts.length === 0 && message.role === 'tool' && budget > 1024) {
        const truncated = truncatedToolTranscript(message, prefix, budget)
        if (truncated !== undefined) {
          parts.unshift(truncated)
          dropped = index
        } else {
          dropped = index + 1
        }
      } else {
        dropped = index + 1
      }
      break
    }
    parts.unshift(rendered)
    used += separator + bytes
  }
  if (dropped > 0) parts.unshift(`[Earlier ${dropped} history messages omitted to fit the context replay budget]`)
  if (parts.length === 0) return ''
  return `${HISTORY_OPEN}${parts.join('\n\n')}${HISTORY_CLOSE}`
}

/**
 * Render one oversized tool result with its head kept inside `budget`.
 * @param message - the newest tool message.
 * @param prefix - this session's agent-visible tool prefix.
 * @param budget - byte budget for its rendered transcript.
 * @returns the truncated transcript, or undefined when even the markup does not fit.
 */
function truncatedToolTranscript(message: Extract<RequestMessage, { role: 'tool' }>, prefix: string, budget: number): string | undefined {
  const marker = '\n[tool result truncated to fit the context replay budget]'
  let limit = budget - utf8Bytes(marker)
  for (let attempt = 0; attempt < 8 && limit > 0; attempt++) {
    const content: ContentBlock[] = [{ type: 'text', text: `${headWithinBytes(renderBlocks(message.content, prefix), limit)}${marker}` }]
    const rendered = renderTranscript([{ ...message, content }], prefix)
    const bytes = utf8Bytes(rendered)
    if (bytes <= budget) return rendered
    limit -= bytes - budget
  }
  return undefined
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function headWithinBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end--
  return bytes.subarray(0, end).toString('utf8')
}

/**
 * Convert new input messages (user, developer notices) into live prompt blocks.
 * @param input - messages that arrived after the session's known history.
 * @param prefix - this session's agent-visible tool prefix.
 * @param resolveImage - image byte resolver.
 * @returns prompt blocks.
 */
export async function inputPrompt(input: readonly RequestMessage[], prefix: string, resolveImage: ImageResolver): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  for (const message of input) {
    if (message.role === 'user') blocks.push(...await promptBlocks(message.content, prefix, resolveImage))
    else {
      const text = renderTranscript([message], prefix)
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: 'Continue.' })
  return blocks
}
