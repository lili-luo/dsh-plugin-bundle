#!/usr/bin/env node
// stdio MCP transport fallback for TRAE CLI ACP sessions: forwards newline-delimited
// JSON-RPC frames to the harness loopback MCP bridge and writes replies to stdout.
// Used when the agent does not advertise Streamable HTTP MCP or mcpTransport is "stdio".
//
// Usage: node mcp-stdio.js <bridge-url>
//        (the per-session bearer secret arrives as DSH_MCP_SECRET)
const url = process.argv[2]
const secret = process.env.DSH_MCP_SECRET
if (url === undefined || secret === undefined) {
  process.stderr.write('dsh-llm-trae: mcp-stdio requires <bridge-url> and DSH_MCP_SECRET\n')
  process.exit(2)
}

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${secret}`,
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function emitSseData(event) {
  const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
  if (data.length > 0) write(JSON.parse(data))
}

async function forward(message) {
  let response
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(message) })
  } catch (error) {
    if (message.id !== undefined && message.id !== null) {
      write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: `MCP bridge unreachable: ${error instanceof Error ? error.message : String(error)}` } })
    }
    return
  }
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    if (response.body === null) return
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        emitSseData(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, '\n')
    if (buffer.trim().length > 0) emitSseData(buffer)
    if (response.status !== 200) throw new Error(`MCP bridge answered ${response.status}`)
    return
  }
  const body = await response.text()
  if (response.status === 202 || body.length === 0) return
  if (response.status !== 200) throw new Error(`MCP bridge answered ${response.status}: ${body.slice(0, 200)}`)
  const parsed = JSON.parse(body)
  if (Array.isArray(parsed)) { for (const item of parsed) write(item) } else write(parsed)
}

let buffer = ''
let inFlight = 0
let ended = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length > 0) {
      inFlight++
      void forward(JSON.parse(line)).catch((error) => {
        process.stderr.write(`dsh-llm-trae: mcp-stdio failed: ${error instanceof Error ? error.message : String(error)}\n`)
        process.exit(1)
      }).finally(() => {
        inFlight--
        if (ended && inFlight === 0) process.exit(0)
      })
    }
    newline = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => {
  ended = true
  if (inFlight === 0) process.exit(0)
})
