/**
 * End-to-end tests for the TRAE ACP transport stack using a self-contained fake
 * `traecli acp serve` Node subprocess and real loopback MCP HTTP + stdio shim.
 * All network traffic stays on `127.0.0.1` and secrets are generated dynamically.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { probeTraeBinary, resolveTraeBinary } from '../src/preflight.ts'
import { TraeError } from '../src/failure.ts'
import { nodeSubprocess } from '../src/acp-process.ts'
import { TraeAcpRuntime } from '../src/acp-runtime.ts'

const FAKE_BINARY_MARKER = join(tmpdir(), 'fake-traecli-binary-marker')

const FAKE_ACP_SCRIPT = "#!/usr/bin/env node\nimport { spawn } from 'node:child_process'\nimport { appendFileSync } from 'node:fs'\nimport { createInterface } from 'node:readline'\n\nconst scenario = process.env.FAKE_SCENARIO || 'echo'\nconst logFile = process.env.FAKE_EVENT_LOG || ''\nconst disableHttp = process.env.FAKE_DISABLE_HTTP_MCP === '1'\n\nfunction logEvent(type, data = {}) {\n  if (!logFile) return\n  appendFileSync(logFile, JSON.stringify({ type, ...data }) + '\\n')\n}\n\nlogEvent('process_start', {\n  argv: process.argv.slice(2),\n  cwd: process.cwd(),\n  traeHome: process.env.TRAE_HOME || '',\n  rustLog: process.env.RUST_LOG || '',\n  noProxy: process.env.NO_PROXY || '',\n  noProxyLower: process.env.no_proxy || '',\n  customEnv: process.env.FAKE_ACP_CUSTOM || '',\n})\n\nlet nextClientReqId = 50000\nlet nextMcpId = 1\nlet nextStdioId = 1\nconst pendingFromClient = new Map()\nconst sessions = new Map()\n\nfunction send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n') }\nfunction respond(id, result) { send({ jsonrpc: '2.0', id, result }) }\nfunction respondError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }\nfunction notify(method, params) { send({ jsonrpc: '2.0', method, params }) }\nfunction callClient(method, params) {\n  const id = nextClientReqId++\n  return new Promise((resolve, reject) => {\n    pendingFromClient.set(id, { resolve, reject })\n    send({ jsonrpc: '2.0', id, method, params })\n  })\n}\n\nconst configState = { model: 'model-a', reasoning_effort: 'low', context_window: 'standard', collaboration_mode: 'auto' }\nfunction buildConfigOptions() {\n  return [\n    { id: 'model', type: 'select', currentValue: configState.model, options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] },\n    { id: 'reasoning_effort', type: 'select', currentValue: configState.reasoning_effort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },\n    { id: 'context_window', type: 'select', currentValue: configState.context_window, options: [{ value: 'standard' }, { value: 'max' }] },\n    { id: 'collaboration_mode', type: 'select', currentValue: configState.collaboration_mode, options: [{ value: 'auto' }, { value: 'plan' }] },\n  ]\n}\n\nlet stdioChild = null\nlet stdioBuf = ''\nconst stdioPending = new Map()\nfunction ensureStdioMcp(server) {\n  if (stdioChild) return\n  const env = { ...process.env }\n  for (const pair of server.env || []) env[pair.name] = pair.value\n  stdioChild = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })\n  stdioChild.stderr.on('data', d => logEvent('shim_stderr', { text: String(d).slice(0, 200) }))\n  stdioChild.stdout.setEncoding('utf8')\n  stdioChild.stdout.on('data', chunk => {\n    stdioBuf += chunk\n    let i\n    while ((i = stdioBuf.indexOf('\\n')) >= 0) {\n      const line = stdioBuf.slice(0, i).trim()\n      stdioBuf = stdioBuf.slice(i + 1)\n      if (!line) continue\n      const msg = JSON.parse(line)\n      if (msg.id !== undefined && stdioPending.has(msg.id)) {\n        const p = stdioPending.get(msg.id)\n        stdioPending.delete(msg.id)\n        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))\n        else p.resolve(msg.result)\n      }\n    }\n  })\n}\nfunction stdioRpc(method, params) {\n  const id = nextStdioId++\n  return new Promise((resolve, reject) => {\n    stdioPending.set(id, { resolve, reject })\n    stdioChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n')\n  })\n}\n\nlet httpServer = null\nfunction getMcpServer(mcpServers) {\n  const s = (mcpServers || []).find(x => x.type === 'http' || x.type === 'stdio')\n  if (!s) throw new Error('No MCP server mounted')\n  if (s.type === 'http') httpServer = s\n  return s\n}\nasync function mcpCall(mcpServers, method, params) {\n  const server = getMcpServer(mcpServers)\n  if (server.type === 'stdio') {\n    ensureStdioMcp(server)\n    return await stdioRpc(method, params)\n  }\n  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }\n  for (const h of server.headers || []) headers[h.name.toLowerCase()] = h.value\n  const res = await fetch(server.url, {\n    method: 'POST',\n    headers,\n    body: JSON.stringify({ jsonrpc: '2.0', id: nextMcpId++, method, params }),\n  })\n  const ct = res.headers.get('content-type') || ''\n  if (ct.includes('text/event-stream')) {\n    const text = await res.text()\n    const lines = text.split(/\\r?\\n/).filter(l => l.startsWith('data:'))\n    const payloads = lines.map(l => JSON.parse(l.slice(5).trim())).filter(m => m && m.result !== undefined)\n    const last = payloads[payloads.length - 1]\n    if (last?.result?.isError) return last.result\n    return last?.result ?? last\n  }\n  const text = await res.text()\n  if (!text) return {}\n  const parsed = JSON.parse(text)\n  return parsed.result ?? parsed\n}\n\nfunction textOfPrompt(prompt) {\n  return (prompt || []).filter(b => b.type === 'text').map(b => b.text).join('\\n')\n}\n\nasync function runMcpToolCycle(session) {\n  const srv = session.mcpServers.find(s => s.type === 'http' || s.type === 'stdio')\n  if (!srv) throw new Error('mcp server missing')\n  await mcpCall(session.mcpServers, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } })\n  const list = await mcpCall(session.mcpServers, 'tools/list', {})\n  logEvent('mcp_tools_list', { names: (list.tools || []).map(t => t.name) })\n  const names = (list.tools || []).map(t => t.name)\n  const t1 = names.includes('dsh_alpha') ? 'dsh_alpha' : names[0]\n  const t2 = names.includes('dsh_beta') ? 'dsh_beta' : names[1] || names[0]\n  const p1 = mcpCall(session.mcpServers, 'tools/call', { name: t1, arguments: { tag: 'first' } })\n  const p2 = mcpCall(session.mcpServers, 'tools/call', { name: t2, arguments: { tag: 'second' } })\n  logEvent('parallel_tool_calls_started', { tools: [t1, t2] })\n  const [r1, r2] = await Promise.all([p1, p2])\n  const txt1 = (r1.content || []).map(c => c.text || '').join(',')\n  const txt2 = (r2.content || []).map(c => c.text || '').join(',')\n  logEvent('mcp_tool_results_received', { txt1, txt2 })\n  notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'combined:' + txt1 + '|' + txt2 } } })\n}\n\nasync function handlePrompt(session, promptText) {\n  try {\n    if (scenario === 'bridge-tools') {\n      await runMcpToolCycle(session)\n      respond(session.promptRpcId, { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 7 } })\n      return\n    }\n    if (scenario === 'bridge-permissions') {\n      const serverName = session.mcpServers[0]?.name || 'dsh_unknown'\n      const baseOpts = [\n        { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },\n        { optionId: 'opt_deny', name: 'Reject', kind: 'reject_once' },\n      ]\n      const cases = [\n        { tag: 'own-mcp', toolCall: { toolCallId: 'pc-1', title: 'mcp__' + serverName + '__dsh_alpha', kind: 'other' }, options: baseOpts },\n        { tag: 'builtin-bash', toolCall: { toolCallId: 'pc-2', title: 'Bash', kind: 'execute', rawInput: { command: 'ls' } }, options: baseOpts },\n        { tag: 'foreign-server', toolCall: { toolCallId: 'pc-3', title: 'mcp__foreign_srv__dsh_alpha', kind: 'other', serverName: 'foreign_srv', toolName: 'dsh_alpha' }, options: baseOpts },\n        { tag: 'undeclared-tool', toolCall: { toolCallId: 'pc-4', title: 'mcp__' + serverName + '__not_declared', kind: 'other' }, options: baseOpts },\n        { tag: 'conflicting-identity', toolCall: { toolCallId: 'pc-5', serverName, toolName: 'dsh_alpha', name: 'mcp__foreign_srv__dsh_alpha', kind: 'other' }, options: baseOpts },\n        { tag: 'prefix-field-only', toolCall: { toolCallId: 'pc-6', name: 'mcp__' + serverName + '__dsh_beta', kind: 'other' }, options: baseOpts },\n      ]\n      const results = []\n      for (const item of cases) {\n        const reply = await callClient('session/request_permission', { sessionId: session.id, toolCall: item.toolCall, options: item.options })\n        results.push({ tag: item.tag, outcome: reply?.outcome })\n      }\n      logEvent('permission_results', { results })\n      notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'permissions-checked' } } })\n      respond(session.promptRpcId, { stopReason: 'end_turn' })\n      return\n    }\n    if (scenario === 'native-permissions') {\n      const opts = [\n        { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },\n        { optionId: 'opt_deny', name: 'Reject', kind: 'reject_once' },\n      ]\n      const rBash = await callClient('session/request_permission', { sessionId: session.id, toolCall: { toolCallId: 'np-1', title: 'Bash', kind: 'execute' }, options: opts })\n      logEvent('native_permission_bash', { outcome: rBash?.outcome })\n      notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native-ok' } } })\n      respond(session.promptRpcId, { stopReason: 'end_turn' })\n      return\n    }\n    if (scenario === 'config-options') {\n      notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cfg-done' } } })\n      respond(session.promptRpcId, { stopReason: 'end_turn' })\n      return\n    }\n    if (scenario === 'plan-required') {\n      const warning = 'Warning: Automatic continuation of background results is paused after this turn failed. Please run traecli interactively to resume.'\n      // Split into two chunks mid-prefix to verify buffered prefix filtering.\n      const cut = 37\n      notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: warning.slice(0, cut) } } })\n      notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: warning.slice(cut) } } })\n      setTimeout(() => {\n        respondError(session.promptRpcId, -32603, '会员可使用 CLI 功能，请升级权益')\n      }, 15)\n      return\n    }\n    notify('session/update', { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + promptText.slice(0, 80) } } })\n    respond(session.promptRpcId, { stopReason: 'end_turn' })\n  } catch (err) {\n    logEvent('scenario_error', { message: err instanceof Error ? err.message : String(err) })\n    respondError(session.promptRpcId, -32603, err instanceof Error ? err.message : String(err))\n  }\n}\n\nconst rl = createInterface({ input: process.stdin })\nrl.on('line', line => {\n  if (!line.trim()) return\n  const msg = JSON.parse(line)\n  if (msg.method === undefined && msg.id !== undefined) {\n    const p = pendingFromClient.get(msg.id)\n    if (p) {\n      pendingFromClient.delete(msg.id)\n      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))\n      else p.resolve(msg.result)\n    }\n    return\n  }\n  if (msg.method === 'initialize') {\n    respond(msg.id, {\n      protocolVersion: 1,\n      agentCapabilities: {\n        promptCapabilities: { image: true, embeddedContext: true },\n        mcpCapabilities: { http: !disableHttp, sse: false },\n        sessionCapabilities: { list: {}, close: {}, systemPrompt: {} },\n      },\n      agentInfo: { name: 'fake-trae-acp', version: '0.228.0' },\n    })\n    return\n  }\n  if (msg.method === 'session/new') {\n    const id = 'fake_sess_' + Math.random().toString(16).slice(2, 10)\n    const session = { id, cwd: msg.params.cwd, mcpServers: msg.params.mcpServers || [], systemPrompt: msg.params.systemPrompt, knownPrompt: '' }\n    sessions.set(id, session)\n    logEvent('session_new', { params: msg.params })\n    respond(msg.id, { sessionId: id, configOptions: buildConfigOptions(), models: { currentModelId: 'model-a', availableModels: [{ modelId: 'model-a', name: 'Model A' }, { modelId: 'model-b', name: 'Model B' }] } })\n    return\n  }\n  if (msg.method === 'session/set_config_option') {\n    const { sessionId, configId, value } = msg.params\n    configState[configId] = value\n    logEvent('set_config_option', { sessionId, configId, value })\n    respond(msg.id, { configOptions: buildConfigOptions() })\n    return\n  }\n  if (msg.method === 'session/close') {\n    respond(msg.id, {})\n    return\n  }\n  if (msg.method === 'session/cancel') {\n    const s = sessions.get(msg.params?.sessionId)\n    if (s) respond(s.promptRpcId, { stopReason: 'cancelled' })\n    return\n  }\n  if (msg.method === 'session/prompt') {\n    const s = sessions.get(msg.params.sessionId)\n    s.promptRpcId = msg.id\n    const text = textOfPrompt(msg.params.prompt)\n    logEvent('prompt', { text, promptBlocks: msg.params.prompt.length })\n    void handlePrompt(s, text)\n    return\n  }\n})\n\nprocess.on('SIGTERM', () => { if (stdioChild) stdioChild.kill('SIGKILL'); process.exit(0) })\n"

function makeTempDir(t, prefix = 'trae-acp-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ } })
  return dir
}

function readEvents(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function waitForEvent(file, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const events = readEvents(file)
    const found = events.find(predicate)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`Timed out waiting for event in ${file}; have: ${JSON.stringify(events.map(e => e.type))}`)
    await new Promise(r => setTimeout(r, 25))
  }
}

function makeCredential(accountId, seed) {
  return {
    accountId,
    uid: `uid-${seed}`,
    nickname: `tester-${seed}`,
    enterpriseId: '',
    accessToken: 'test-token-' + seed + '-' + Math.random().toString(36).slice(2),
    refreshToken: 'refresh-' + seed + '-' + Math.random().toString(36).slice(2),
    expiresAt: Date.now() + 3_600_000,
    apiHost: 'https://example.invalid',
    machineId: 'm' + seed,
    deviceId: '123456789012345',
    updatedAt: Date.now(),
  }
}

function createHarness(t, options = {}) {
  const dir = makeTempDir(t)
  const fakeScript = join(dir, 'fake-acp.mjs')
  writeFileSync(fakeScript, FAKE_ACP_SCRIPT, 'utf8')
  const logFile = join(dir, 'events.jsonl')
  const spawns = []
  const subprocess = {
    spawn(spec) {
      spawns.push({ command: spec.command, args: [...(spec.args ?? [])], cwd: spec.cwd })
      if (spec.command === FAKE_BINARY_MARKER) {
        return nodeSubprocess.spawn({ ...spec, command: process.execPath, args: [fakeScript, ...(spec.args ?? [])] })
      }
      return nodeSubprocess.spawn(spec)
    },
  }
  const state = {
    permissionMode: options.permissionMode ?? 'auto',
    permissionPolicy: options.permissionPolicy ?? 'ask-dsh',
    mcpTransport: options.mcpTransport ?? 'auto',
    acpEnv: { FAKE_SCENARIO: options.scenario ?? 'echo', FAKE_EVENT_LOG: logFile, ...(options.acpEnv ?? {}) },
  }
  const runtime = new TraeAcpRuntime({
    configDir: join(dir, 'state'),
    binaryProbe: () => ({ found: true, path: FAKE_BINARY_MARKER, version: '0.228.0-test', source: 'configured', installHint: 'test-hint' }),
    acpEnv: () => state.acpEnv,
    permissionMode: () => state.permissionMode,
    permissionPolicy: () => state.permissionPolicy,
    mcpTransport: () => state.mcpTransport,
    maxLiveSessions: options.maxLiveSessions ?? 4,
    maxConcurrentPerAccount: options.maxConcurrentPerAccount ?? 2,
    idleSessionTtlMs: options.idleSessionTtlMs ?? 60_000,
    subagentSessionTtlMs: options.subagentSessionTtlMs ?? 30_000,
    acpMaxIdleMs: options.acpMaxIdleMs ?? 20_000,
    subprocess,
    readImage: options.readImage,
  })
  t.after(async () => { await runtime.dispose() })
  return { dir, logFile, runtime, state, spawns }
}

function baseOptions(messages, extra = {}) {
  return { provider: 'trae-test', model: 'model-a', messages, sessionId: 'dsh-sess-' + Math.random().toString(36).slice(2), ...extra }
}

async function collectTurn(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const toolCalls = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  const finish = [...chunks].reverse().find(c => c.type === 'finish')
  return { chunks, text, toolCalls, finish }
}

// ---------------------------------------------------------------------------
// 1. preflight priority and version parsing
// ---------------------------------------------------------------------------

test('preflight: binary priority order and --version parsing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-preflight-'))
  try {
    const home = join(dir, 'home')
    const pathDir = join(dir, 'path-bin')
    mkdirSync(home, { recursive: true })
    mkdirSync(pathDir, { recursive: true })
    const makeBin = (path, version) => {
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, `#!/bin/sh\necho "traecli ${version}"\necho "installation: public"\n`, 'utf8')
      chmodSync(path, 0o755)
    }
    const managedPath = join(home, '.local', 'share', 'traecli', 'current', 'traex')
    const localBinPath = join(home, '.local', 'bin', 'traecli')
    const localBinTraex = join(home, '.local', 'bin', 'traex')
    const pathBinPath = join(pathDir, 'traecli')
    makeBin(managedPath, '0.228.0')
    makeBin(localBinPath, '0.227.1')
    makeBin(localBinTraex, '0.227.2')
    makeBin(pathBinPath, '0.226.0')
    const env = { HOME: home, PATH: pathDir, NO_PROXY: '' }

    const managed = resolveTraeBinary(undefined, env)
    assert.equal(managed.found, true)
    assert.equal(managed.source, 'managed')
    assert.equal(managed.path, managedPath)

    const probedManaged = probeTraeBinary(undefined, env)
    assert.equal(probedManaged.version, '0.228.0')
    assert.match(probedManaged.installHint, /install_v2\.sh/)

    rmSync(managedPath)
    assert.equal(resolveTraeBinary(undefined, env).path, localBinPath)
    assert.equal(resolveTraeBinary(undefined, env).source, 'local-bin')
    rmSync(localBinPath)
    assert.equal(resolveTraeBinary(undefined, env).path, localBinTraex)
    rmSync(localBinTraex)
    const fromPath = resolveTraeBinary(undefined, env)
    assert.equal(fromPath.source, 'path')
    assert.equal(fromPath.path, pathBinPath)
    assert.equal(probeTraeBinary(undefined, env).version, '0.226.0')

    // Explicit configured path beats managed and local-bin.
    const configuredPath = join(dir, 'custom-traex')
    makeBin(configuredPath, '0.229.5')
    makeBin(managedPath, '0.228.0')
    const explicit = probeTraeBinary(configuredPath, env)
    assert.equal(explicit.source, 'configured')
    assert.equal(explicit.path, configuredPath)
    assert.equal(explicit.version, '0.229.5')

    const missingConfigured = resolveTraeBinary(join(dir, 'missing-bin'), env)
    assert.equal(missingConfigured.found, false)
    assert.equal(missingConfigured.source, 'configured')
    assert.ok(missingConfigured.error)

    const emptyHome = join(dir, 'empty-home')
    const emptyPath = join(dir, 'empty-path')
    mkdirSync(emptyHome, { recursive: true })
    mkdirSync(emptyPath, { recursive: true })
    const missing = resolveTraeBinary(undefined, { HOME: emptyHome, PATH: emptyPath })
    assert.equal(missing.found, false)
    assert.ok(missing.installHint.includes('install_v2.sh'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. acp_bridge HTTP MCP full tool loop + stdio shim fallback
// ---------------------------------------------------------------------------

test('acp_bridge: HTTP MCP parks concurrent calls and resumes on tool results', async t => {
  const h = createHarness(t, { scenario: 'bridge-tools', mcpTransport: 'http' })
  const tools = [
    { name: 'dsh_alpha', description: 'Alpha tool', parameters: { type: 'object', properties: { tag: { type: 'string' } } } },
    { name: 'dsh_beta', description: 'Beta tool', parameters: { type: 'object', properties: { tag: { type: 'string' } } } },
  ]
  const sid = 'sess-http-' + Math.random().toString(36).slice(2)
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'run both tools' }] }]
  const options = baseOptions(messages, { tools, sessionId: sid, system: 'You are a test system prompt.' })

  const step1 = await collectTurn(h.runtime.streamTurn({
    options, mode: 'acp_bridge', accountId: 'acc-1', cred: makeCredential('acc-1', '1'), modelId: 'model-a',
  }))
  assert.equal(step1.toolCalls.length, 2)
  assert.deepEqual(step1.toolCalls.map(t => t.name).sort(), ['dsh_alpha', 'dsh_beta'])
  assert.equal(step1.finish?.reason.kind, 'tool-calls')
  const parallelStarted = await waitForEvent(h.logFile, e => e.type === 'parallel_tool_calls_started')
  assert.equal(parallelStarted.tools.length, 2)

  // Verify loopback bridge rejects wrong bearer secret.
  const sessionNew = readEvents(h.logFile).find(e => e.type === 'session_new')
  const mcpHttp = sessionNew.params.mcpServers.find(s => s.type === 'http')
  assert.ok(mcpHttp.url.startsWith('http://127.0.0.1:'))
  const unauthorized = await fetch(mcpHttp.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token-' + Math.random() }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  assert.equal(unauthorized.status, 401)

  // Feed results back to resume the parked ACP prompt on the same session.
  const followupMessages = [
    ...messages,
    { role: 'assistant', content: step1.toolCalls },
    ...step1.toolCalls.map((block, idx) => ({ role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'tool-output-' + idx }] })),
  ]
  const step2 = await collectTurn(h.runtime.streamTurn({
    options: baseOptions(followupMessages, { tools, sessionId: sid }),
    mode: 'acp_bridge', accountId: 'acc-1', cred: makeCredential('acc-1', '1'), modelId: 'model-a',
  }))
  assert.equal(step2.text, 'combined:tool-output-0|tool-output-1')
  assert.equal(step2.finish?.reason.kind, 'stop')
  // Same ACP session was reused (only one session_new for this conversation).
  const sessionNews = readEvents(h.logFile).filter(e => e.type === 'session_new')
  assert.equal(sessionNews.length, 1)
  // Bridge workspace lives under configDir/acp-workspaces and uses default permission mode.
  assert.ok(sessionNews[0].params.cwd.includes('acp-workspaces'))
  assert.equal(sessionNews[0].params.systemPrompt?.mode, 'append')
  assert.ok(sessionNews[0].params.systemPrompt?.content?.[0]?.text?.includes('You are a test system prompt.'))
  const workspaceToClean = sessionNews[0].params.cwd
  await h.runtime.closeAll()
  assert.equal(existsSync(workspaceToClean), false, 'bridge temp workspace must be removed on session close')
  const startEvent = readEvents(h.logFile).find(e => e.type === 'process_start')
  assert.equal(startEvent.argv[startEvent.argv.indexOf('--permission-mode') + 1], 'default')
  for (const tool of ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch']) {
    const idx = startEvent.argv.indexOf(tool)
    assert.ok(idx > 0 && startEvent.argv[idx - 1] === '--disallowed-tool', `expected --disallowed-tool ${tool}`)
  }
  assert.ok(startEvent.argv.includes('AskUserQuestion'))
  // Isolated TRAE_HOME and loopback NO_PROXY were set on the child env.
  assert.ok(startEvent.traeHome.includes('acp-homes'))
  assert.equal(startEvent.rustLog, 'error')
  assert.ok(startEvent.noProxy.includes('127.0.0.1') && startEvent.noProxy.includes('localhost'))
})

test('acp_bridge: stdio shim fallback drives the same MCP tool loop when http MCP is unavailable', async t => {
  const h = createHarness(t, {
    scenario: 'bridge-tools',
    mcpTransport: 'auto',
    acpEnv: { FAKE_DISABLE_HTTP_MCP: '1', FAKE_ACP_CUSTOM: 'stdio-run' },
  })
  const tools = [
    { name: 'dsh_alpha', description: 'Alpha tool', parameters: { type: 'object' } },
    { name: 'dsh_beta', description: 'Beta tool', parameters: { type: 'object' } },
  ]
  const sid = 'sess-stdio-' + Math.random().toString(36).slice(2)
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'stdio bridge' }] }]
  const step1 = await collectTurn(h.runtime.streamTurn({
    options: baseOptions(messages, { tools, sessionId: sid }),
    mode: 'acp_bridge', accountId: 'acc-stdio', cred: makeCredential('acc-stdio', '2'), modelId: 'model-a',
  }))
  assert.equal(step1.toolCalls.length, 2)
  const sessionNew = readEvents(h.logFile).find(e => e.type === 'session_new')
  const stdioMcp = sessionNew.params.mcpServers.find(s => s.type === 'stdio')
  assert.ok(stdioMcp, 'expected stdio MCP server descriptor')
  assert.equal(stdioMcp.command, process.execPath)
  assert.ok(stdioMcp.args[0].endsWith('mcp-stdio.js'))
  assert.ok(stdioMcp.env.some(e => e.name === 'DSH_MCP_SECRET' && e.value.length >= 32))

  const followup = [
    ...messages,
    { role: 'assistant', content: step1.toolCalls },
    ...step1.toolCalls.map((block, idx) => ({ role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'stdio-out-' + idx }] })),
  ]
  const step2 = await collectTurn(h.runtime.streamTurn({
    options: baseOptions(followup, { tools, sessionId: sid }),
    mode: 'acp_bridge', accountId: 'acc-stdio', cred: makeCredential('acc-stdio', '2'), modelId: 'model-a',
  }))
  assert.equal(step2.text, 'combined:stdio-out-0|stdio-out-1')
  assert.equal(step2.finish?.reason.kind, 'stop')
})

// ---------------------------------------------------------------------------
// 3. acp_bridge fail-closed permission decisions
// ---------------------------------------------------------------------------

test('acp_bridge: permission fail-closed allows own declared MCP tools only', async t => {
  const h = createHarness(t, { scenario: 'bridge-permissions', mcpTransport: 'http' })
  const tools = [
    { name: 'dsh_alpha', description: 'Alpha tool', parameters: { type: 'object' } },
    { name: 'dsh_beta', description: 'Beta tool', parameters: { type: 'object' } },
  ]
  const result = await collectTurn(h.runtime.streamTurn({
    options: baseOptions([{ role: 'user', content: [{ type: 'text', text: 'test permissions' }] }], { tools }),
    mode: 'acp_bridge', accountId: 'acc-perm', cred: makeCredential('acc-perm', '3'), modelId: 'model-a',
  }))
  assert.equal(result.text, 'permissions-checked')
  const event = await waitForEvent(h.logFile, e => e.type === 'permission_results')
  const byTag = Object.fromEntries(event.results.map(r => [r.tag, r.outcome]))
  assert.deepEqual(byTag['own-mcp'], { outcome: 'selected', optionId: 'opt_allow' })
  assert.deepEqual(byTag['prefix-field-only'], { outcome: 'selected', optionId: 'opt_allow' })
  for (const tag of ['builtin-bash', 'foreign-server', 'undeclared-tool', 'conflicting-identity']) {
    assert.deepEqual(byTag[tag], { outcome: 'cancelled' }, `permission ${tag} must fail closed with cancelled`)
  }
})

// ---------------------------------------------------------------------------
// 4. acp_native permission mode mapping and collaboration_mode: plan
// ---------------------------------------------------------------------------

test('acp_native: wire permission modes, cwd validation, plan mode and native permissions', async t => {
  // 4a. auto + workspace-write runtime-context -> --permission-mode auto and runtime cwd.
  const workDir = makeTempDir(t, 'trae-native-cwd-')
  const h1 = createHarness(t, { scenario: 'native-permissions', permissionMode: 'auto' })
  const runtimeCtx = {
    role: 'system',
    source: { kind: 'runtime-context', form: 'snapshot', sections: [
      { name: 'sandbox:policy', text: 'Current DSH file policy: workspace-write.' },
      { name: 'approval:policy', text: 'Approval prompts are enabled in this session.' },
      { name: 'working-directory:current', text: 'Current working directory: ' + JSON.stringify(workDir) },
    ] },
    content: [{ type: 'text', text: `Current DSH file policy: workspace-write.\nCurrent working directory: "${workDir}"` }],
  }
  const r1 = await collectTurn(h1.runtime.streamTurn({
    options: baseOptions([runtimeCtx, { role: 'user', content: [{ type: 'text', text: 'native run' }] }]),
    mode: 'acp_native', accountId: 'acc-native', cred: makeCredential('acc-native', '4'), modelId: 'model-a',
  }))
  assert.equal(r1.text, 'native-ok')
  const e1 = await waitForEvent(h1.logFile, e => e.type === 'process_start')
  assert.equal(e1.argv[e1.argv.indexOf('--permission-mode') + 1], 'auto')
  assert.equal(realpathSync(e1.cwd), realpathSync(workDir))
  assert.equal(e1.noProxy.includes('127.0.0.1'), true)
  assert.ok(!e1.argv.includes('--disallowed-tool'), 'native mode must not disallow built-in tools')
  const nativeBashPerm = await waitForEvent(h1.logFile, e => e.type === 'native_permission_bash')
  assert.deepEqual(nativeBashPerm.outcome, { outcome: 'selected', optionId: 'opt_deny' })

  // 4b. plan permission mode -> wire default + collaboration_mode plan.
  const h2 = createHarness(t, { scenario: 'native-permissions', permissionMode: 'plan' })
  await collectTurn(h2.runtime.streamTurn({
    options: baseOptions([{ role: 'user', content: [{ type: 'text', text: 'plan please' }] }]),
    mode: 'acp_native', accountId: 'acc-plan', cred: makeCredential('acc-plan', '5'), modelId: 'model-a',
  }))
  const e2 = readEvents(h2.logFile).find(e => e.type === 'process_start')
  assert.equal(e2.argv[e2.argv.indexOf('--permission-mode') + 1], 'default')
  const planCall = await waitForEvent(h2.logFile, e => e.type === 'set_config_option' && e.configId === 'collaboration_mode')
  assert.equal(planCall.value, 'plan')

  // 4c. bypass_permissions -> --permission-mode bypass_permissions.
  const h3 = createHarness(t, { scenario: 'native-permissions', permissionMode: 'bypass_permissions' })
  await collectTurn(h3.runtime.streamTurn({
    options: baseOptions([{ role: 'user', content: [{ type: 'text', text: 'bypass' }] }]),
    mode: 'acp_native', accountId: 'acc-bypass', cred: makeCredential('acc-bypass', '6'), modelId: 'model-a',
  }))
  const e3 = readEvents(h3.logFile).find(e => e.type === 'process_start')
  assert.equal(e3.argv[e3.argv.indexOf('--permission-mode') + 1], 'bypass_permissions')

  // 4d. invalid runtime-context cwd fails before spawning a session.
  const h4 = createHarness(t, { scenario: 'native-permissions' })
  const badCtx = { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: `Current working directory: "${join(workDir, 'does-not-exist')}"\nCurrent DSH file policy: workspace-write` }] }
  await assert.rejects(async () => {
    await collectTurn(h4.runtime.streamTurn({
      options: baseOptions([badCtx, { role: 'user', content: [{ type: 'text', text: 'bad cwd' }] }]),
      mode: 'acp_native', accountId: 'acc-badcwd', cred: makeCredential('acc-badcwd', '7'), modelId: 'model-a',
    }))
  }, /工作目录不可用/)
  assert.equal(h4.spawns.length, 0)
})

// ---------------------------------------------------------------------------
// 5. session/set_config_option model / reasoning_effort / context_window
// ---------------------------------------------------------------------------

test('session/set_config_option switches model, effort and max -> context_window max', async t => {
  const h = createHarness(t, { scenario: 'config-options' })
  const cred = makeCredential('acc-cfg', '8')
  const r1 = await collectTurn(h.runtime.streamTurn({
    options: baseOptions([{ role: 'user', content: [{ type: 'text', text: 'cfg high' }] }]),
    mode: 'acp_native', accountId: 'acc-cfg', cred, modelId: 'model-b', effort: 'high',
  }))
  assert.equal(r1.text, 'cfg-done')

  const r2 = await collectTurn(h.runtime.streamTurn({
    options: baseOptions([{ role: 'user', content: [{ type: 'text', text: 'cfg max' }] }]),
    mode: 'acp_native', accountId: 'acc-cfg', cred, modelId: 'model-a', effort: 'max',
  }))
  assert.equal(r2.text, 'cfg-done')

  const calls = readEvents(h.logFile).filter(e => e.type === 'set_config_option')
  const triples = calls.map(c => [c.configId, c.value])
  assert.ok(triples.some(([k, v]) => k === 'model' && v === 'model-b'), 'model-b switch missing')
  assert.ok(triples.some(([k, v]) => k === 'reasoning_effort' && v === 'high'), 'high effort missing')
  assert.ok(triples.some(([k, v]) => k === 'context_window' && v === 'standard'), 'standard context window missing')
  assert.ok(triples.some(([k, v]) => k === 'model' && v === 'model-a'), 'model-a switch missing')
  assert.ok(triples.some(([k, v]) => k === 'reasoning_effort' && v === 'xhigh'), 'max effort must pick highest model thinking level (xhigh)')
  assert.ok(triples.some(([k, v]) => k === 'context_window' && v === 'max'), 'max effort must set context_window max')
})

// ---------------------------------------------------------------------------
// 6. Free plan rejection classified as ACP_PLAN_REQUIRED before any output
// ---------------------------------------------------------------------------

test('free plan rejection maps to ACP_PLAN_REQUIRED and suppresses pre-output warning noise', async t => {
  const h = createHarness(t, { scenario: 'plan-required' })
  const emitted = []
  await assert.rejects(async () => {
    for await (const chunk of h.runtime.streamTurn({
      options: baseOptions([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]),
      mode: 'acp_bridge', accountId: 'acc-free', cred: makeCredential('acc-free', '9'), modelId: 'model-a',
    })) {
      emitted.push(chunk)
    }
  }, (error) => {
    assert.ok(error instanceof TraeError, 'expected TraeError instance')
    assert.equal(error.code, 'ACP_PLAN_REQUIRED')
    assert.match(error.message, /会员可使用/)
    return true
  })
  assert.deepEqual(emitted, [], 'no chunks (especially warning text) may be emitted before ACP_PLAN_REQUIRED')
})

// Optional sanity: model discovery parser merges camelCase + --effort tab lines.
test('parseTraeModels merges models --json and models --effort output', async () => {
  const { parseTraeModels } = await import('../src/acp-runtime.ts')
  const models = parseTraeModels(JSON.stringify([{
    id: 'm1', configName: 'm1-cfg', displayName: 'Model One', contextWindow: 200000, maxContextWindow: 1000000,
    supportsMaxMode: true, inputModalities: ['text', 'image'], consumptionRate: 1.5,
  }]), 'provider\tm1\tlow, high, xhigh\n')
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'm1')
  assert.equal(models[0].configName, 'm1-cfg')
  assert.equal(models[0].maxContextWindow, 1000000)
  assert.equal(models[0].supportsImages, true)
  assert.deepEqual(models[0].efforts, ['low', 'high', 'xhigh'])
  assert.equal(models[0].consumptionRate, 1.5)
  void spawnSync
})
