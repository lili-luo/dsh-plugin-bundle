#!/usr/bin/env node
// stdio MCP transport fallback for the Qoder agent: forwards newline-delimited
// JSON-RPC frames to the harness loopback MCP bridge and writes the replies
// back on stdout. Used when HTTP MCP transport is unavailable or `mcpTransport`
// is set to `stdio`; every tool call still executes inside the harness.
//
// Usage: node mcp-stdio.js <bridge-url>
//        (the per-session bearer secret arrives as DSH_MCP_SECRET)
const url = process.argv[2]
const secret = process.env.DSH_MCP_SECRET
if (url === undefined || secret === undefined) {
  process.stderr.write('dsh-llm-qoder-acp: mcp-stdio requires <bridge-url> and DSH_MCP_SECRET\n')
  process.exit(2)
}

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${secret}`,
}

/** Forward one frame and write every reply message the bridge emitted. */
async function forward(message) {
  let response
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(message) })
  } catch (error) {
    if (message.id !== undefined && message.id !== null) {
      write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: `MCP bridge unreachable: ${error.message}` } })
    }
    return
  }
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    // Stream the SSE body so keepalive and progress events reach the agent as
    // they happen instead of after the tool finishes.
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const event = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = event.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
        if (data.length > 0) write(JSON.parse(data))
        boundary = buffer.indexOf('\n\n')
      }
    }
    if (response.status !== 200) throw new Error(`MCP bridge answered ${response.status}`)
    return
  }
  const body = await response.text()
  if (response.status === 202 || body.length === 0) return
  if (response.status !== 200) throw new Error(`MCP bridge answered ${response.status}: ${body.slice(0, 200)}`)
  write(JSON.parse(body))
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length > 0) {
      void forward(JSON.parse(line)).catch((error) => {
        process.stderr.write(`dsh-llm-qoder-acp: mcp-stdio failed: ${error instanceof Error ? error.message : String(error)}\n`)
        process.exit(1)
      })
    }
    newline = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))
