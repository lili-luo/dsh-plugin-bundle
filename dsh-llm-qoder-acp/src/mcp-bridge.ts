/**
 * Loopback Streamable HTTP MCP server that exposes DSH tool schemas to the
 * CodeBuddy agent and parks each `tools/call` until DSH has run the tool through
 * its own permission and execution pipeline.
 *
 * The agent connects through a stdio MCP descriptor (see `mcp-stdio.js`);
 * Every ACP session mounts its own tenant with a 192-bit bearer secret; every
 * request on that tenant — `initialize`, `tools/list`, and `tools/call` —
 * must present it. The secret is revoked when the session is torn down, so a
 * stale shim cannot reach the bridge. Request bodies are capped at
 * {@link MAX_MCP_BODY_BYTES}.
 *
 * Calls answer with a server-sent-event stream so response headers leave
 * immediately and a long DSH tool run keeps the shim visibly alive instead of
 * tripping an idle timeout.
 * @module dsh-llm-codebuddy-acp/mcp-bridge
 */

import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** One tool schema advertised over MCP. */
export interface BridgeTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** One MCP content item returned to the agent. */
export type BridgeContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** Result of one parked tool call. */
export interface BridgeToolResult {
  content: BridgeContent[]
  isError?: boolean
}

/** One `tools/call` request delivered to the owner. */
export interface BridgeCallRequest {
  /** Tenant key taken from the request path, identifying the ACP session. */
  tenantKey: string
  /** MCP tool name without any agent-side prefix. */
  name: string
  /** Parsed tool arguments. */
  arguments: Record<string, unknown>
  /** Aborts when the agent disconnects or cancels the call. */
  signal: AbortSignal
}

/** Owner-side routing of tool listings and calls. */
export interface BridgeRouter {
  /**
   * List the tools one tenant may call.
   * @param tenantKey - tenant from the request path.
   * @returns MCP tool descriptors.
   */
  listTools(tenantKey: string): BridgeTool[]
  /**
   * Run one tool call; the promise may stay pending for the full DSH execution.
   * @param request - the parsed call.
   * @returns the MCP tool result.
   */
  callTool(request: BridgeCallRequest): Promise<BridgeToolResult>
}

/** Bridge tuning. */
export interface McpBridgeOptions {
  /** Interval for SSE keepalive comments while a call is parked. */
  keepAliveMs: number
  /** Diagnostic sink. */
  log?: (message: string) => void
}

const MCP_PROTOCOL_VERSION = '2025-06-18'
/** Hard request-body ceiling; a larger body is refused with 413 before parsing. */
export const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024

/** Loopback MCP endpoint shared by every ACP session of one adapter. */
export class McpBridge {
  private server: Server | undefined
  private port = 0
  private readonly secrets = new Map<string, string>()
  private readonly openResponses = new Set<ServerResponse>()

  /**
   * @param router - owner routing for listings and calls.
   * @param options - keepalive and logging.
   */
  constructor(private readonly router: BridgeRouter, private readonly options: McpBridgeOptions) {}

  /** Whether the HTTP listener is bound. */
  get listening(): boolean {
    return this.server !== undefined
  }

  /**
   * Base URL of the endpoint; append `/<tenant>` for a tenant-scoped endpoint.
   * @returns the loopback MCP URL.
   */
  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`
  }

  /** Bind the loopback listener on an ephemeral port. */
  async start(): Promise<void> {
    if (this.server !== undefined) return
    const server = createServer((req, res) => { void this.handle(req, res) })
    server.keepAliveTimeout = 0
    server.requestTimeout = 0
    server.headersTimeout = 0
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    this.port = (server.address() as AddressInfo).port
    this.server = server
  }

  /**
   * Authorize one ACP session and return its bearer secret.
   * @param tenantKey - per-session tenant id.
   * @returns the secret the shim must present.
   */
  mountSession(tenantKey: string): string {
    const secret = randomBytes(24).toString('hex')
    this.secrets.set(tenantKey, secret)
    return secret
  }

  /**
   * Revoke one session's access. Calls on the tenant fail from then on.
   * @param tenantKey - per-session tenant id.
   */
  revokeSession(tenantKey: string): void {
    this.secrets.delete(tenantKey)
  }

  /** Close every open call stream and the listener. */
  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.secrets.clear()
    for (const res of this.openResponses) res.destroy()
    this.openResponses.clear()
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        // Keep-alive sockets would otherwise hold the close until the client
        // gives up; shutdown must be immediate.
        server.closeAllConnections()
        server.close(() => resolve())
      })
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const segments = url.pathname.split('/').filter(Boolean)
    const tenantKey = segments[1]
    if (segments[0] !== 'mcp' || segments.length !== 2 || tenantKey === undefined) {
      res.writeHead(404).end()
      return
    }
    const secret = this.secrets.get(tenantKey)
    if (secret === undefined || req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401).end()
      return
    }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }).end(); return }
    let body: unknown
    try {
      body = JSON.parse(await readBody(req))
    } catch (error) {
      const status = error instanceof BodyTooLargeError ? 413 : 400
      writeJson(res, status, { jsonrpc: '2.0', id: null, error: { code: status === 413 ? -32000 : -32700, message: status === 413 ? 'Request body too large' : 'Parse error' } })
      return
    }
    const messages = Array.isArray(body) ? body : [body]
    const requests = messages.filter((m): m is RpcRequest => isRecord(m) && typeof m.method === 'string' && m.id !== undefined && m.id !== null)
    if (requests.length === 0) {
      // Notifications and client responses only.
      res.writeHead(202).end()
      return
    }
    const call = requests.find(r => r.method === 'tools/call')
    if (call !== undefined && requests.length === 1) {
      await this.handleCall(res, call, tenantKey)
      return
    }
    const replies = await Promise.all(requests.map(r => this.answer(r, tenantKey)))
    writeJson(res, 200, Array.isArray(body) ? replies : replies[0])
  }

  private answer(request: RpcRequest, tenantKey: string): unknown {
    const reply = (result: unknown): unknown => ({ jsonrpc: '2.0', id: request.id, result })
    switch (request.method) {
      case 'initialize': {
        const params = isRecord(request.params) ? request.params : {}
        const version = typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION
        return reply({
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh', version: '0.1.0' },
          instructions: 'Tools of the DeepSeek Harness session. Every call is executed by the harness under its own permission policy.',
        })
      }
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools: this.router.listTools(tenantKey) })
      case 'resources/list':
        return reply({ resources: [] })
      case 'resources/templates/list':
        return reply({ resourceTemplates: [] })
      case 'prompts/list':
        return reply({ prompts: [] })
      case 'tools/call':
        return { jsonrpc: '2.0', id: request.id, error: { code: -32600, message: 'tools/call must be sent alone' } }
      default:
        return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } }
    }
  }

  private async handleCall(res: ServerResponse, request: RpcRequest, tenantKey: string): Promise<void> {
    const params = isRecord(request.params) ? request.params : {}
    const meta = isRecord(params._meta) ? params._meta : {}
    const name = typeof params.name === 'string' ? params.name : ''
    const args = isRecord(params.arguments) ? params.arguments : {}
    const progressToken = meta.progressToken

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })
    res.flushHeaders()
    this.openResponses.add(res)
    const controller = new AbortController()
    let settled = false
    const onClose = (): void => {
      this.openResponses.delete(res)
      if (!settled) controller.abort(new Error('MCP client closed the tool call'))
    }
    res.on('close', onClose)
    let ticks = 0
    const keepAlive = setInterval(() => {
      if (res.writableEnded) return
      ticks++
      res.write(': keepalive\n\n')
      if ((typeof progressToken === 'string' || typeof progressToken === 'number')) {
        writeEvent(res, { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ticks, message: 'DeepSeek Harness is running the tool' } })
      }
    }, this.options.keepAliveMs)

    let result: BridgeToolResult
    try {
      result = await this.router.callTool({ tenantKey, name, arguments: args, signal: controller.signal })
    } catch (error) {
      result = { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }
    } finally {
      settled = true
      clearInterval(keepAlive)
    }
    if (!res.writableEnded && !res.destroyed) {
      writeEvent(res, { jsonrpc: '2.0', id: request.id, result })
      res.end()
    }
    this.openResponses.delete(res)
    res.off('close', onClose)
    if (controller.signal.aborted) this.options.log?.(`mcp: call ${name} finished after the agent disconnected`)
  }
}

interface RpcRequest {
  jsonrpc?: string
  id: string | number
  method: string
  params?: unknown
}

/** Raised when one request body exceeds {@link MAX_MCP_BODY_BYTES}. */
class BodyTooLargeError extends Error {
  override readonly name = 'BodyTooLargeError'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const bytes = chunk as Buffer
    total += bytes.length
    if (total > MAX_MCP_BODY_BYTES) throw new BodyTooLargeError(`MCP request body exceeds ${MAX_MCP_BODY_BYTES} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function writeEvent(res: ServerResponse, value: unknown): void {
  res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`)
}
