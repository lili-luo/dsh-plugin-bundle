/**
 * Loopback Streamable HTTP MCP server exposing DSH tool schemas to TRAE CLI and
 * parking each `tools/call` until DSH executes it through its own pipeline.
 *
 * Every ACP session mounts its own tenant with a 192-bit bearer secret and
 * per-tenant URL path; requests without the matching Authorization header are
 * rejected with 401. `tools/call` responses stream as SSE with keepalives so a
 * long DSH tool run never trips an idle timeout.
 * @module dsh-llm-trae/mcp-bridge
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
/** Loopback MCP endpoint shared by every ACP session of one runtime. */
export class McpBridge {
    server;
    port = 0;
    secrets = new Map();
    openResponses = new Set();
    router;
    options;
    constructor(router, options) {
        this.router = router;
        this.options = options;
    }
    get listening() {
        return this.server !== undefined;
    }
    /** Base URL (`http://127.0.0.1:<port>/mcp`); append `/<tenant>` per session. */
    get url() {
        return `http://127.0.0.1:${this.port}/mcp`;
    }
    async start() {
        if (this.server !== undefined)
            return;
        const server = createServer((req, res) => { void this.handle(req, res); });
        server.keepAliveTimeout = 0;
        server.requestTimeout = 0;
        server.headersTimeout = 0;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
        });
        this.port = server.address().port;
        this.server = server;
    }
    /** Authorize one ACP session and return its fresh 192-bit bearer secret. */
    mountSession(tenantKey) {
        const secret = randomBytes(24).toString('hex');
        this.secrets.set(tenantKey, secret);
        return secret;
    }
    revokeSession(tenantKey) {
        this.secrets.delete(tenantKey);
    }
    async close() {
        const server = this.server;
        this.server = undefined;
        this.secrets.clear();
        for (const res of this.openResponses)
            res.destroy();
        this.openResponses.clear();
        if (server !== undefined) {
            await new Promise((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            });
        }
    }
    async handle(req, res) {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const segments = url.pathname.split('/').filter(Boolean);
        const tenantKey = segments[1];
        if (segments[0] !== 'mcp' || segments.length !== 2 || tenantKey === undefined) {
            res.writeHead(404).end();
            return;
        }
        const secret = this.secrets.get(tenantKey);
        if (secret === undefined || req.headers.authorization !== `Bearer ${secret}`) {
            res.writeHead(401).end();
            return;
        }
        if (req.method === 'DELETE') {
            res.writeHead(200).end();
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST, DELETE' }).end();
            return;
        }
        let body;
        try {
            body = JSON.parse(await readBody(req));
        }
        catch (error) {
            const status = error instanceof BodyTooLargeError ? 413 : 400;
            writeJson(res, status, { jsonrpc: '2.0', id: null, error: { code: status === 413 ? -32000 : -32700, message: status === 413 ? 'Request body too large' : 'Parse error' } });
            return;
        }
        const messages = Array.isArray(body) ? body : [body];
        const requests = messages.filter((m) => isRecord(m) && typeof m.method === 'string' && m.id !== undefined && m.id !== null);
        if (requests.length === 0) {
            res.writeHead(202).end();
            return;
        }
        const call = requests.find(r => r.method === 'tools/call');
        if (call !== undefined && requests.length === 1) {
            await this.handleCall(res, call, tenantKey);
            return;
        }
        const replies = await Promise.all(requests.map(r => this.answer(r, tenantKey)));
        writeJson(res, 200, Array.isArray(body) ? replies : (replies[0] ?? null));
    }
    answer(request, tenantKey) {
        const reply = (result) => ({ jsonrpc: '2.0', id: request.id, result });
        switch (request.method) {
            case 'initialize': {
                const params = isRecord(request.params) ? request.params : {};
                const version = typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION;
                return reply({
                    protocolVersion: version,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'dsh', version: '0.1.0' },
                    instructions: 'Tools of the DeepSeek Harness session. Every call is executed by the harness under its own permission policy.',
                });
            }
            case 'ping':
                return reply({});
            case 'tools/list':
                return reply({ tools: this.router.listTools(tenantKey) });
            case 'resources/list':
                return reply({ resources: [] });
            case 'resources/templates/list':
                return reply({ resourceTemplates: [] });
            case 'prompts/list':
                return reply({ prompts: [] });
            case 'tools/call':
                return { jsonrpc: '2.0', id: request.id, error: { code: -32600, message: 'tools/call must be sent alone' } };
            default:
                return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } };
        }
    }
    async handleCall(res, request, tenantKey) {
        const params = isRecord(request.params) ? request.params : {};
        const meta = isRecord(params._meta) ? params._meta : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args = isRecord(params.arguments) ? params.arguments : {};
        const progressToken = meta.progressToken;
        res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
        });
        res.flushHeaders();
        this.openResponses.add(res);
        const controller = new AbortController();
        let settled = false;
        const onClose = () => {
            this.openResponses.delete(res);
            if (!settled)
                controller.abort(new Error('MCP client closed the tool call'));
        };
        res.on('close', onClose);
        let ticks = 0;
        const keepAlive = setInterval(() => {
            if (res.writableEnded)
                return;
            ticks++;
            res.write(': keepalive\n\n');
            if (typeof progressToken === 'string' || typeof progressToken === 'number') {
                writeEvent(res, { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ticks, message: 'DeepSeek Harness is running the tool' } });
            }
        }, this.options.keepAliveMs);
        keepAlive.unref?.();
        let result;
        try {
            result = await this.router.callTool({ tenantKey, name, arguments: args, signal: controller.signal });
        }
        catch (error) {
            result = { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
        finally {
            settled = true;
            clearInterval(keepAlive);
        }
        if (!res.writableEnded && !res.destroyed) {
            writeEvent(res, { jsonrpc: '2.0', id: request.id, result });
            res.end();
        }
        this.openResponses.delete(res);
        res.off('close', onClose);
        if (controller.signal.aborted)
            this.options.log?.(`mcp: call ${name} finished after the agent disconnected`);
    }
}
class BodyTooLargeError extends Error {
    name = 'BodyTooLargeError';
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
async function readBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const bytes = chunk;
        total += bytes.length;
        if (total > MAX_MCP_BODY_BYTES)
            throw new BodyTooLargeError(`MCP request body exceeds ${MAX_MCP_BODY_BYTES} bytes`);
        chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
}
function writeJson(res, status, value) {
    const body = JSON.stringify(value);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}
function writeEvent(res, value) {
    res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
}
