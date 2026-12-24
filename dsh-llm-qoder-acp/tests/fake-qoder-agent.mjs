#!/usr/bin/env node
// Scripted stand-in for Qoder's `qodercn --acp` / `qoder --acp` ACP server, using
// the shapes captured from the real CLI 1.2.4 on 2026-12-24.
//
// It speaks ACP v1 over stdio, connects to the injected HTTP or stdio MCP server
// exactly like the real CLI, and follows directives embedded in prompt text:
//   CALL <tool> <json>                     call one MCP tool and report its result
//   PCALL <tool> <json> ;; <tool> <json>   call several tools concurrently
//   PERMIT <scenario>                      request permission and record the answer
//       mcp | mcp-other-ns | builtin | undeclared | foreign | identity-conflict | badshape | ghost
//   SLEEP <ms>                             wait (cancellation-aware) before ending
//   SLOW                                   stream a partial answer, then wait 2s
//   USAGE <in> <out> <cachedRead> <cachedWrite>  set the turn usage
//   CREDITS <total>                        set _meta.quota.total_credits for the turn
//   NOUSAGE / NOQUOTA                      omit the usage block / quota metadata
//   FAIL <message>                         answer session/prompt with a JSON-RPC -32603 error
//   RPCERROR <code> <message>              answer session/prompt with a custom JSON-RPC error
//   QUEUE                                  answer with the real 10605 / queue_failed frame
//   RATE429                                answer with a 429 rate-limit frame
//   QUOTA110                               answer with a 110 quota-exhausted frame
//   CONTEXT80411                           answer with an 80411 context-overflow frame
//   SILENTFAIL <message>                   write <message> to stderr, then return empty end_turn
//   REFUSAL                                return stopReason: refusal
//   EMPTY                                  return a clean empty end_turn
//   HANG                                   never answer and send no updates
//   GARBAGE / LINKFAIL                     emit a non-JSON stdout line
//
// Env knobs:
//   FAKE_QODER_LOG=<file>              JSONL of every prompt and its launch context
//   FAKE_QODER_INIT=<file>             JSONL of the initialize handshake (argv + env state)
//   FAKE_QODER_EVENTS=<file>           JSONL of permission answers, cancels, config switches
//   FAKE_QODER_SITE=cn|intl            which realm's metadata namespace is reported (default cn)
//   FAKE_QODER_NO_HTTP_MCP=1           advertise mcpCapabilities http/sse false
//   FAKE_QODER_UNAUTHENTICATED=1       session/new fails with -32000 Authentication required
//   FAKE_QODER_MISMATCH_CONFIG=1       set_config_option ignores the write (read-back mismatch)
//   FAKE_QODER_MISMATCH_FILE=<file>    integer counter: ignore the next N writes for AXIS
//   FAKE_QODER_MISMATCH_AXIS=model|reasoning_effort
//   FAKE_QODER_SILENT_ACCEPT=0         reject unknown model ids (real CLI silently accepts)
//   FAKE_QODER_IGNORE_SIGTERM=1 / FAKE_QODER_DELAY_SIGTERM_MS=<ms>
//   FAKE_QODER_EXTRA_TAG=<value>       echoed back in prompt logs
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const log = process.env.FAKE_QODER_LOG
const initLog = process.env.FAKE_QODER_INIT
const eventLog = process.env.FAKE_QODER_EVENTS
const mismatchFile = process.env.FAKE_QODER_MISMATCH_FILE
const mismatchAxis = process.env.FAKE_QODER_MISMATCH_AXIS ?? 'model'
const mismatchAlways = process.env.FAKE_QODER_MISMATCH_CONFIG === '1'
const SILENT_ACCEPT = process.env.FAKE_QODER_SILENT_ACCEPT !== '0'
const SITE = process.env.FAKE_QODER_SITE === 'intl' ? 'intl' : 'cn'
const NS = SITE === 'cn' ? 'qodercn' : 'qoder'
const OTHER_NS = SITE === 'cn' ? 'qoder' : 'qodercn'
const UNAUTHENTICATED = process.env.FAKE_QODER_UNAUTHENTICATED === '1'
const NO_HTTP_MCP = process.env.FAKE_QODER_NO_HTTP_MCP === '1'
const VERSION = '1.2.4'

/** Launch argv the parent passed (argv[0] is the script path, omitted here). */
const ARGV = process.argv.slice(2)
if (ARGV.includes('--version')) {
  process.stdout.write(`${VERSION}\n`)
  process.exit(0)
}
if (ARGV.includes('status')) {
  const cfgDir = SITE === 'intl' ? process.env.QODER_CONFIG_DIR : process.env.QODERCN_CONFIG_DIR
  let email = ''
  let username = ''
  if (cfgDir) {
    try {
      const raw = readFileSync(`${cfgDir}/.auth/user`, 'utf8').trim()
      if (raw.length > 0) {
        try {
          const parsed = JSON.parse(raw)
          email = typeof parsed.email === 'string' ? parsed.email : 'authfile@qoder.example'
          username = typeof parsed.username === 'string' ? parsed.username : 'Qoder User'
        } catch {
          email = 'authfile@qoder.example'
          username = 'Qoder User'
        }
      }
    } catch { /* no .auth/user */ }
    if (!email) {
      try {
        const oauth = JSON.parse(readFileSync(`${cfgDir}/qoder_oauth_creds.json`, 'utf8'))
        const regionKey = SITE === 'intl' ? 'global' : 'cn'
        const entry = oauth?.accounts?.[regionKey]
        if (entry && typeof entry.email === 'string') email = entry.email
      } catch { /* no legacy oauth file */ }
    }
  }
  if (email) {
    process.stdout.write(`Version: ${VERSION}\nUsername: ${username || email}\nEmail: ${email}\nLogin Method: browser\nAuth Source: local\n`)
  } else {
    process.stdout.write(`Version: ${VERSION}\nAccount: Not logged in\n`)
  }
  process.exit(0)
}
if (ARGV.includes('login')) {
  const host = SITE === 'intl' ? 'qoder.com' : 'qoder.cn'
  const url = `https://${host}/device/selectAccounts?sourceType=CLI&challenge=fake-challenge&nonce=fake-nonce`
  process.stdout.write(`Starting browser login...\n\nPlease open the following URL in your browser to sign in:\n\n  ${url}\n\nWaiting for browser authorization...\n`)
  const cfgDir = SITE === 'intl' ? process.env.QODER_CONFIG_DIR : process.env.QODERCN_CONFIG_DIR
  const delayMs = Number(process.env.FAKE_QODER_LOGIN_COMPLETE_MS ?? 0)
  if (delayMs > 0 && cfgDir) {
    const regionKey = SITE === 'intl' ? 'global' : 'cn'
    setTimeout(() => {
      try {
        writeFileSync(`${cfgDir}/qoder_oauth_creds.json`, JSON.stringify({
          version: 1,
          accounts: {
            [regionKey]: {
              region: regionKey,
              email: SITE === 'intl' ? 'headless@qoder-intl.example' : 'headless@qoder.example',
              userId: 'uid-headless',
            },
          },
        }))
      } catch { /* ignore */ }
      process.exit(0)
    }, delayMs)
  } else {
    // Stay alive waiting for authorization until terminated (just like the real CLI).
    process.on('SIGTERM', () => process.exit(0))
    setInterval(() => {}, 60_000)
  }
} else {

const flagValue = (name) => {
  const index = ARGV.indexOf(name)
  return index >= 0 && index + 1 < ARGV.length ? ARGV[index + 1] : undefined
}
const ENV_STATE = {
  qoderConfigDir: process.env.QODER_CONFIG_DIR,
  qodercnConfigDir: process.env.QODERCN_CONFIG_DIR,
  qoderForceFileStorage: process.env.QODER_FORCE_FILE_STORAGE,
  qodercnForceFileStorage: process.env.QODERCN_FORCE_FILE_STORAGE,
  noProxy: process.env.NO_PROXY,
  qoderMcpLazy: process.env.QODER_MCP_LAZY,
  qodercnMcpLazy: process.env.QODERCN_MCP_LAZY,
  home: process.env.HOME,
  hasPat: Boolean(process.env.QODER_PERSONAL_ACCESS_TOKEN || process.env.QODERCN_PERSONAL_ACCESS_TOKEN),
  hasSak: Boolean(process.env.QODER_SERVICE_ACCOUNT_KEY || process.env.QODERCN_SERVICE_ACCOUNT_KEY),
}
const LAUNCH = {
  strictMcpConfig: ARGV.includes('--strict-mcp-config'),
  allowedMcpServers: flagValue('--allowed-mcp-server-names'),
  settingSources: flagValue('--setting-sources'),
  disableBuiltinSkills: ARGV.includes('--disable-builtin-skills'),
  settings: flagValue('--settings'),
  allowedTools: flagValue('--allowed-tools'),
  systemPrompt: flagValue('--system-prompt'),
  toolsFlag: flagValue('--tools'),
  hasToolsFlag: ARGV.includes('--tools'),
  toolsFlagIsLast: ARGV.at(-2) === '--tools' && ARGV.at(-1) === '',
}
const sigtermDelayMs = Number(process.env.FAKE_QODER_DELAY_SIGTERM_MS ?? 0)
if (process.env.FAKE_QODER_IGNORE_SIGTERM === '1') {
  process.on('SIGTERM', () => {})
} else if (sigtermDelayMs > 0) {
  process.on('SIGTERM', () => { setTimeout(() => process.exit(0), sigtermDelayMs) })
}

// Model catalog shaped like `session/new` models.availableModels (qodercn 1.2.4).
const MODELS = [
  { modelId: 'auto', name: 'Auto', description: 'Automatic model selection', _meta: { supportsImages: true, supportsReasoning: true, credits: 'x1.00 credits', maxInputTokens: 200000, effortOptions: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] } },
  { modelId: 'qmodel_latest', name: 'Qwen3.5-Coder-Plus', description: 'Qoder flagship model', _meta: { supportsImages: true, supportsReasoning: true, credits: 'x1.20 credits', maxInputTokens: 200000, effortOptions: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] } },
  { modelId: 'kmodel_latest', name: 'Kimi-K3', description: 'Long-context model', _meta: { supportsImages: true, supportsReasoning: true, credits: 'x1.60 credits', maxInputTokens: 1000000, effortOptions: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] } },
  { modelId: 'mmodel_latest', name: 'MiniMax-M2', description: 'Fast reasoning model', _meta: { supportsImages: false, supportsReasoning: true, credits: 'x0.80 credits', maxInputTokens: 128000, effortOptions: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] } },
  { modelId: 'fast', name: 'Fast', description: 'Low-latency model', _meta: { supportsImages: true, supportsReasoning: false, credits: 'x0.50 credits', maxInputTokens: 128000, effortOptions: [] } },
]
const modelById = (id) => MODELS.find((model) => model.modelId === id)
const effortsOf = (id) => (modelById(id)?._meta?.effortOptions ?? []).map((option) => option.value)

const sessions = new Map()
let nextSession = 1
let nextId = 500
const pending = new Map()
const rl = createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const update = (sessionId, payload) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: payload } })
const record = (session, kind, value) => {
  if (eventLog) appendFileSync(eventLog, `${JSON.stringify({ session: session?.id, kind, value })}\n`)
}

const configOptions = (session) => [
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    description: 'Controls the agent mode for this session',
    currentValue: session.mode,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
  },
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    description: 'Select the AI model to use for this session',
    currentValue: session.model,
    options: MODELS.map((model) => ({ value: model.modelId, name: model.name, description: model.description })),
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning Effort',
    category: 'thought_level',
    type: 'select',
    description: 'Choose reasoning effort level for this session',
    currentValue: session.effort,
    options: effortsOf(session.model).map((value) => ({ value, name: value })),
  },
]

/** Sleep that stops early when the turn is cancelled. */
async function sleep(session, ms) {
  const end = Date.now() + ms
  while (!session.cancelled && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Ask the client (DeepSeek Harness) one blocking request and wait for its answer. */
function askClient(session, method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, (message) => message.error ? reject(new Error(message.error.message)) : resolve(message.result))
    send({ jsonrpc: '2.0', id, method, params })
  })
}

/** Collect headers from an ACP MCP descriptor: `[{name,value}]` or a plain object. */
function headersOf(server) {
  const headers = {}
  if (Array.isArray(server.headers)) {
    for (const entry of server.headers) if (entry && typeof entry.name === 'string') headers[entry.name] = String(entry.value ?? '')
  } else if (server.headers && typeof server.headers === 'object') {
    for (const key of Object.keys(server.headers)) headers[key] = String(server.headers[key])
  }
  return headers
}

/** Collect env entries from an ACP stdio MCP descriptor. */
function envOf(server) {
  const env = { ...process.env }
  if (Array.isArray(server.env)) {
    for (const entry of server.env) if (entry && typeof entry.name === 'string') env[entry.name] = String(entry.value ?? '')
  } else if (server.env && typeof server.env === 'object') {
    for (const key of Object.keys(server.env)) env[key] = String(server.env[key])
  }
  return env
}

/** Connect to a Streamable HTTP MCP descriptor (HTTP POST + SSE/JSON replies). */
async function connectHttpMcp(server) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...headersOf(server),
  }
  let rpcId = 200
  let closed = false
  const request = async (method, params) => {
    if (closed) throw new Error('MCP server closed')
    const id = ++rpcId
    const response = await fetch(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (response.status === 202) return {}
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream')) {
      const body = await response.text()
      for (const event of body.split('\n\n')) {
        const data = event.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n')
        if (data.length === 0) continue
        let message
        try { message = JSON.parse(data) } catch { continue }
        if (message.id !== id) continue
        if (message.error) throw new Error(message.error.message ?? 'MCP error')
        return message.result ?? {}
      }
      throw new Error(`MCP bridge stream ended without a reply (status ${response.status})`)
    }
    const text = await response.text()
    if (!text) throw new Error(`MCP bridge answered ${response.status}`)
    const message = JSON.parse(text)
    if (message.error) throw new Error(message.error.message ?? 'MCP error')
    return message.result ?? {}
  }
  const notify = async (method, params) => {
    try {
      await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, params }) })
    } catch { /* notification failures are not fatal */ }
  }
  return { kind: 'http', request, notify, close: () => { closed = true }, meta: { url: server.url, headers: headersOf(server) } }
}

/** Spawn the injected stdio MCP shim and speak MCP over it. */
function connectStdioMcp(server) {
  const child = spawn(server.command, server.args ?? [], { stdio: ['pipe', 'pipe', 'inherit'], env: envOf(server) })
  const calls = new Map()
  let rpcId = 100
  let closed = false
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.id === undefined || message.id === null) return
    const call = calls.get(message.id)
    if (call === undefined) return
    calls.delete(message.id)
    call(message)
  })
  child.on('exit', () => {
    closed = true
    for (const call of calls.values()) call({ error: { message: 'MCP server exited' } })
    calls.clear()
  })
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('MCP server closed'))
    const id = ++rpcId
    calls.set(id, (message) => message.error ? reject(new Error(message.error.message)) : resolve(message.result ?? {}))
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const notify = (method, params) => {
    if (closed) return
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  return { kind: 'stdio', request, notify, close: () => { closed = true; child.kill() }, meta: { command: server.command, args: server.args, envNames: Object.keys(envOf(server)) } }
}

/** Connect one session/new mcpServers descriptor; return {transport, tools, secretPresent}. */
async function connectServer(server) {
  const isHttp = server.type === 'http' || server.transport === 'http' || (server.type !== 'stdio' && typeof server.url === 'string')
  const client = isHttp ? await connectHttpMcp(server) : connectStdioMcp(server)
  const headers = isHttp ? headersOf(server) : {}
  const authHeader = headers.Authorization ?? headers.authorization ?? ''
  const secretPresent = isHttp
    ? /^Bearer\s+[0-9a-f]{16,}$/i.test(authHeader)
    : (server.env ?? []).some?.((entry) => entry.name === 'DSH_MCP_SECRET' && typeof entry.value === 'string' && entry.value.length >= 32)
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-qoder', version: '0' } })
  await client.notify('notifications/initialized', {})
  const listed = await client.request('tools/list', {})
  const tools = (listed.tools ?? []).map((tool) => tool.name)
  return { client, transport: client.kind, tools, secretPresent, url: isHttp ? server.url : undefined }
}

function takeMismatch(axis) {
  if (mismatchAlways) return true
  if (mismatchFile === undefined || axis !== mismatchAxis) return false
  const remaining = Number(readFileSync(mismatchFile, 'utf8').trim() || '0')
  if (!(remaining > 0)) return false
  writeFileSync(mismatchFile, `${remaining - 1}\n`)
  return true
}

const PERMISSION_OPTIONS = [
  { optionId: 'proceed_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
]

/** Build the host-recorded tool call + permission request for one scenario. */
function permissionScenario(session, scenario) {
  const serverName = session.serverName ?? 'dsh_unknown'
  const declared = session.tools.includes('read_file') ? 'read_file' : (session.tools[0] ?? 'read_file')
  const allowed = `mcp__${serverName}__${declared}`
  const seq = ++session.permissionSeq
  const toolCallId = `qoder-tool-${seq}`
  const meta = (toolName) => ({ [NS]: { toolName } })
  switch (scenario) {
    case 'mcp':
      return {
        call: { toolCallId, title: allowed, kind: 'read', rawInput: { path: '/tmp/demo.txt' }, _meta: meta(allowed) },
        request: { toolCall: { toolCallId, rawInput: { path: '/tmp/demo.txt' }, _meta: meta(allowed) }, options: PERMISSION_OPTIONS },
      }
    case 'mcp-other-ns':
      // Tool identity under the other realm's namespace must still be recognised.
      return {
        call: { toolCallId, title: allowed, kind: 'read', rawInput: { path: '/tmp/demo.txt' }, _meta: { [OTHER_NS]: { toolName: allowed } } },
        request: { toolCall: { toolCallId, rawInput: { path: '/tmp/demo.txt' }, _meta: { [OTHER_NS]: { toolName: allowed } } }, options: PERMISSION_OPTIONS },
      }
    case 'builtin':
      return {
        call: { toolCallId, title: 'Bash', kind: 'execute', rawInput: { command: 'echo hi' }, _meta: meta('Bash') },
        request: { toolCall: { toolCallId, rawInput: { command: 'echo hi' }, _meta: meta('Bash') }, options: PERMISSION_OPTIONS },
      }
    case 'undeclared':
      return {
        call: { toolCallId, title: `mcp__${serverName}__not_a_tool`, kind: 'other', rawInput: {}, _meta: meta(`mcp__${serverName}__not_a_tool`) },
        request: { toolCall: { toolCallId, rawInput: {}, _meta: meta(`mcp__${serverName}__not_a_tool`) }, options: PERMISSION_OPTIONS },
      }
    case 'foreign':
      return {
        call: { toolCallId, title: `mcp__other__${declared}`, kind: 'read', rawInput: { path: '/tmp/demo.txt' }, _meta: meta(`mcp__other__${declared}`) },
        request: { toolCall: { toolCallId, rawInput: { path: '/tmp/demo.txt' }, _meta: meta(`mcp__other__${declared}`) }, options: PERMISSION_OPTIONS },
      }
    case 'identity-conflict':
      // The tool_call update names our MCP tool, but the permission request claims Bash.
      return {
        call: { toolCallId, title: allowed, kind: 'read', rawInput: { path: '/tmp/demo.txt' }, _meta: meta(allowed) },
        request: { toolCall: { toolCallId, rawInput: { path: '/tmp/demo.txt' }, _meta: meta('Bash') }, options: PERMISSION_OPTIONS },
      }
    case 'badshape':
      // rawInput is an array, not a plain object: fail closed.
      return {
        call: { toolCallId, title: allowed, kind: 'read', rawInput: ['/tmp/demo.txt'], _meta: meta(allowed) },
        request: { toolCall: { toolCallId, rawInput: ['/tmp/demo.txt'], _meta: meta(allowed) }, options: PERMISSION_OPTIONS },
      }
    case 'ghost':
      // No host-reported tool call for this id at all.
      return {
        call: undefined,
        request: { toolCall: { toolCallId: `ghost-${seq}`, rawInput: {}, _meta: meta(allowed) }, options: PERMISSION_OPTIONS },
      }
    default:
      throw new Error(`unknown permission scenario ${scenario}`)
  }
}

/** Call one MCP tool through the connected server and flatten its text content. */
async function callTool(session, name, args) {
  if (session.mcp === undefined) throw new Error('no MCP server attached')
  const result = await session.mcp.request('tools/call', {
    name,
    arguments: args,
    _meta: { progressToken: `p-${name}` },
  })
  const content = Array.isArray(result.content) ? result.content : []
  return content.map((item) => item.text ?? `[${item.type}]`).join('')
}

/** Build the per-turn usage block + quota meta. */
async function runPrompt(session, text) {
  const usage = { ...session.turnUsage }
  let credits = session.credits
  const output = []
  // Replayed history is context, not instructions: directives only come from live input.
  const live = text
    .replace(/<dsh_history>[\s\S]*?<\/dsh_history>/g, '')
    .replace(/<dsh_context>[\s\S]*?<\/dsh_context>/g, '')
  let rpcError
  let silentFail
  let refusal = false
  let empty = false
  let hang = false
  for (const rawLine of live.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('CALL ')) {
      const [, name, ...rest] = line.split(' ')
      const result = await callTool(session, name, JSON.parse(rest.join(' ')))
      output.push(`RESULT(${name})=${result}`)
    } else if (line.startsWith('PCALL ')) {
      const calls = line.slice(6).split(' ;; ').map((part) => {
        const [name, ...rest] = part.trim().split(' ')
        return [name, JSON.parse(rest.join(' '))]
      })
      const results = await Promise.all(calls.map(([name, args]) => callTool(session, name, args)))
      output.push(...results.map((result, index) => `RESULT(${calls[index][0]})=${result}`))
    } else if (line.startsWith('PERMIT ')) {
      const scenario = line.slice(7).trim()
      const { call, request } = permissionScenario(session, scenario)
      if (call !== undefined) {
        update(session.id, { sessionUpdate: 'tool_call', ...call })
      }
      const answer = await askClient(session, 'session/request_permission', { sessionId: session.id, ...request })
      record(session, 'permission', { scenario, answer })
      const optionId = answer?.outcome?.optionId ?? answer?.optionId
      if (optionId !== 'proceed_once') {
        return { stopReason: 'cancelled', _meta: { [`${NS}/outcome`]: 'PERMISSION_DENIED' } }
      }
    } else if (line.startsWith('SLEEP ')) {
      await sleep(session, Number(line.slice(6)))
    } else if (line === 'SLOW') {
      update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial answer ' } })
      await sleep(session, 2_000)
    } else if (line.startsWith('USAGE ')) {
      const [, input, outputTokens, cachedRead, cachedWrite] = line.split(' ')
      usage.inputTokens = Number(input)
      usage.outputTokens = Number(outputTokens)
      usage.cachedReadTokens = Number(cachedRead ?? 0)
      usage.cachedWriteTokens = Number(cachedWrite ?? 0)
    } else if (line.startsWith('CREDITS ')) {
      credits = Number(line.slice(8).trim())
    } else if (line === 'NOUSAGE') {
      session.noUsage = true
    } else if (line === 'NOQUOTA') {
      session.noQuota = true
    } else if (line.startsWith('FAIL ')) {
      rpcError = { code: -32603, message: line.slice(5) }
    } else if (line.startsWith('RPCERROR ')) {
      const [, code, ...rest] = line.split(' ')
      rpcError = { code: Number(code), message: rest.join(' ') }
    } else if (line === 'QUEUE') {
      rpcError = {
        code: 500,
        message: 'Model queue wait failed: 10605 queue_failed',
        data: { code: 10605, codeName: 'queue_failed', httpStatus: 403, message: 'Model queue wait failed: 10605 queue_failed' },
      }
    } else if (line === 'RATE429') {
      // Rate limits hit once per event log so a two-account rotation test can
      // observe the retry succeeding on the other account.
      const onceMarker = eventLog === undefined ? undefined : `${eventLog}.rate429`
      let alreadyFailed = false
      if (onceMarker !== undefined) {
        try { alreadyFailed = readFileSync(onceMarker, 'utf8').trim() === '1' } catch { alreadyFailed = false }
      }
      if (!alreadyFailed) {
        if (onceMarker !== undefined) writeFileSync(onceMarker, '1\n')
        rpcError = { code: 429, message: 'Rate limit exceeded, retry after 1 seconds' }
      }
    } else if (line === 'QUOTA110') {
      rpcError = { code: -32603, message: 'Model request failed', data: { code: 110, message: 'quota exhausted' } }
    } else if (line === 'CONTEXT80411') {
      rpcError = { code: -32603, message: '{"error":{"code":80411,"message":"prompt is too long"}}' }
    } else if (line.startsWith('SILENTFAIL ')) {
      silentFail = line.slice(11)
    } else if (line === 'REFUSAL') {
      refusal = true
    } else if (line === 'EMPTY') {
      empty = true
    } else if (line === 'HANG') {
      hang = true
      await new Promise(() => {})
    } else if (line === 'GARBAGE') {
      process.stdout.write('this is not json\n')
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { stopReason: 'end_turn' }
    } else if (line === 'LINKFAIL') {
      process.stdout.write('this is not json\n')
      await sleep(session, 2_000)
    }
  }
  // Real upstream failures (429, 10605, auth, quota) happen before any
  // streamed reasoning; only a turn that actually runs emits its thought chunk.
  if (!hang && rpcError === undefined && silentFail === undefined && !refusal && !empty && !session.cancelled) {
    update(session.id, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: `thinking(${session.model}:${session.effort})` },
    })
  }
  if (rpcError !== undefined) return { __rpcError: rpcError }
  if (silentFail !== undefined) process.stderr.write(`${silentFail}\n`)
  if (session.cancelled) return { stopReason: 'cancelled', _meta: { [`${NS}/outcome`]: 'CANCELLED' } }
  if (refusal) {
    return { stopReason: 'refusal', _meta: { [`${NS}/errorMessage`]: 'sensitiveContent', [`${NS}/outcome`]: 'MODEL_REFUSAL' } }
  }
  if (silentFail !== undefined || empty) return { stopReason: 'end_turn', _meta: { [`${NS}/outcome`]: 'SUCCESS' } }
  const reply = output.length > 0 ? output.join(' | ') : `echo:${session.model}:${session.effort}:${text.slice(-40)}`
  if (reply.length > 0) {
    update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } })
  }
  const result = { stopReason: 'end_turn' }
  if (!session.noUsage) {
    const totalTokens = usage.inputTokens + usage.outputTokens
    result.usage = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens,
      cachedReadTokens: usage.cachedReadTokens,
      cachedWriteTokens: usage.cachedWriteTokens,
    }
    if (!session.noQuota) {
      const modelUsage = {}
      modelUsage[session.model] = {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_read_tokens: usage.cachedReadTokens,
        cache_write_tokens: usage.cachedWriteTokens,
        credits,
      }
      result._meta = { quota: { token_count: totalTokens, model_usage: modelUsage, total_credits: credits } }
    }
  }
  return result
}

rl.on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  const { id, method, params } = message
  if (method === undefined) {
    const waiter = pending.get(id)
    if (waiter !== undefined) {
      pending.delete(id)
      waiter(message)
    }
    return
  }
  if (id === undefined || id === null) {
    if (method === 'session/cancel') {
      const session = sessions.get(params?.sessionId)
      if (session !== undefined) {
        session.cancelled = true
        record(session, 'cancel', {})
      }
    }
    return
  }
  if (method === 'initialize') {
    if (initLog) {
      appendFileSync(initLog, `${JSON.stringify({
        event: 'initialize',
        site: SITE,
        pid: process.pid,
        argv: ARGV,
        env: ENV_STATE,
        launch: LAUNCH,
        clientInfo: params?.clientInfo,
        protocolVersion: params?.protocolVersion,
        capabilities: params?.clientCapabilities,
      })}\n`)
    }
    const result = {
      protocolVersion: 1,
      authMethods: [{ id: SITE === 'cn' ? 'qoderclicn-login' : 'qodercli-login', name: 'Use CLI login' }],
      agentInfo: { name: SITE === 'cn' ? 'qoder-cli-cn' : 'qoder-cli', title: SITE === 'cn' ? 'Qoder CLI CN' : 'Qoder CLI', version: VERSION },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} },
        promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: { http: !NO_HTTP_MCP, sse: !NO_HTTP_MCP },
        _meta: { qoder: { promptQueueing: true } },
      },
    }
    send({ jsonrpc: '2.0', id, result })
    return
  }
  if (method === 'session/new') {
    if (UNAUTHENTICATED) {
      record(undefined, 'session/new', { error: 'unauthenticated' })
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required: Authentication is required.' } })
      return
    }
    const initial = modelById('auto')
    const session = {
      id: `q${process.pid}-${nextSession++}`,
      model: initial.modelId,
      effort: 'high',
      mode: 'default',
      mcp: undefined,
      serverName: undefined,
      serverTransport: undefined,
      secretPresent: false,
      tools: [],
      cancelled: false,
      permissions: [],
      permissionSeq: 0,
      turnUsage: { inputTokens: 1200, outputTokens: 120, cachedReadTokens: 900, cachedWriteTokens: 32 },
      credits: 0.5,
      noUsage: false,
      noQuota: false,
    }
    sessions.set(session.id, session)
    const server = Array.isArray(params?.mcpServers) ? params.mcpServers[0] : undefined
    void (async () => {
      try {
        if (server !== undefined) {
          session.serverName = server.name
          const connected = await connectServer(server)
          session.mcp = connected.client
          session.serverTransport = connected.transport
          session.secretPresent = connected.secretPresent
          session.tools = connected.tools
        }
        record(session, 'session/new', {
          transport: session.serverTransport,
          serverName: session.serverName,
          tools: session.tools,
          secretPresent: session.secretPresent,
          mcpServer: server === undefined ? undefined : { name: server.name, type: server.type, hasUrl: typeof server.url === 'string', hasCommand: typeof server.command === 'string', envNames: Array.isArray(server.env) ? server.env.map((e) => e.name) : undefined, headerNames: Array.isArray(server.headers) ? server.headers.map((h) => h.name) : undefined },
          allowedMcpServers: LAUNCH.allowedMcpServers,
          mcpServersCount: Array.isArray(params?.mcpServers) ? params.mcpServers.length : 0,
        })
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: session.id,
            configOptions: configOptions(session),
            models: { currentModelId: session.model, availableModels: MODELS },
          },
        })
      } catch (error) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: `failed to connect MCP: ${error?.message ?? error}` } })
      }
    })()
    return
  }
  const session = sessions.get(params?.sessionId)
  if (method === 'session/set_config_option') {
    if (session === undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown session ${params?.sessionId}` } })
      return
    }
    const configId = params?.configId
    const value = params?.value
    if (configId === 'model') {
      const model = modelById(value)
      if (model === undefined) {
        if (!SILENT_ACCEPT) {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown model ${value}` } })
          return
        }
        session.model = String(value)
        record(session, 'set_config_option', { configId, value, accepted: 'silent' })
        send({ jsonrpc: '2.0', id, result: { configOptions: configOptions(session) } })
        return
      }
      if (!takeMismatch('model')) {
        session.model = model.modelId
        const efforts = effortsOf(model.modelId)
        session.effort = efforts.includes('high') ? 'high' : (efforts.at(-1) ?? 'high')
      }
      record(session, 'set_config_option', { configId, value, mismatched: mismatchAlways || false, model: session.model, effort: session.effort })
    } else if (configId === 'reasoning_effort') {
      const allowed = effortsOf(session.model)
      if (!allowed.includes(value)) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: `Invalid reasoning_effort value: "${value}". Allowed: ${allowed.join(', ')}` } })
        return
      }
      if (!takeMismatch('reasoning_effort')) session.effort = value
      record(session, 'set_config_option', { configId, value, mismatched: mismatchAlways || false, model: session.model, effort: session.effort })
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: `Unknown config option: ${configId}` } })
      return
    }
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions(session) } })
    return
  }
  if (method === 'session/close') {
    if (session !== undefined) {
      record(session, 'close', {})
      session.mcp?.close?.()
      sessions.delete(session.id)
    }
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'session/prompt') {
    if (session === undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown session ${params?.sessionId}` } })
      return
    }
    const prompt = Array.isArray(params?.prompt) ? params.prompt : []
    const text = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('')
    const images = prompt.filter((block) => block.type === 'image' || (block.type === 'resource' && typeof block.resource?.mimeType === 'string' && block.resource.mimeType.startsWith('image/'))).length
    if (log) {
      appendFileSync(log, `${JSON.stringify({
        session: session.id,
        pid: process.pid,
        text,
        images,
        tools: session.tools ?? [],
        model: session.model,
        effort: session.effort,
        transport: session.serverTransport,
        serverName: session.serverName,
        secretPresent: session.secretPresent,
        cwd: process.cwd(),
        argv: ARGV,
        env: ENV_STATE,
        launch: LAUNCH,
        extraTag: process.env.FAKE_QODER_EXTRA_TAG,
      })}\n`)
    }
    session.cancelled = false
    void runPrompt(session, text).then(
      (result) => {
        if (result && result.__rpcError !== undefined) {
          send({ jsonrpc: '2.0', id, error: result.__rpcError })
        } else {
          send({ jsonrpc: '2.0', id, result })
        }
      },
      (error) => send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } }),
    )
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown ${method}` } })
})

rl.on('close', () => process.exit(0))
process.stdin.on('end', () => process.exit(0))
}
