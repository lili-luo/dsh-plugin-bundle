// End-to-end tests of the Qoder runtime, adapter, and remote against the
// scripted fake Qoder ACP agent.
import { test, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  QoderRuntime, buildAcpArgv, extractQoderToolName, isQueueLimitError,
  mapError, permissionTarget, sanitizeQoderMcpName,
} from '../lib/runtime.js'
import { INVOCATIONS, QoderRemote, invocationsFor } from '../lib/remote.js'
import { QoderAdapter } from '../lib/adapter.js'
import { bridgeSystemPrompt, toolPrefix } from '../lib/history.js'
import { childEnvironment } from '../lib/preflight.js'
import { siteProfile } from '../lib/site.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-qoder-agent.mjs')
const stdioBridge = join(here, '..', 'lib', 'mcp-stdio.js')
const runtimes = []

function readJsonl(path) {
  return existsSync(path)
    ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
}

/** Resolve the plugin's tombstone override into a concrete environment (what `ctx.subprocess` does). */
function resolveEnvironment(overrides) {
  const env = { ...process.env }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function makeRuntime(extra = {}) {
  const site = extra.site ?? 'cn'
  const home = mkdtempSync(join(tmpdir(), `qoder-acp-test-${site}-`))
  const log = join(home, 'prompts.jsonl')
  const initLog = join(home, 'init.jsonl')
  const eventLog = join(home, 'events.jsonl')
  const configDir = join(home, 'config')
  const systemHome = join(home, 'system-home')
  const mismatchFile = join(home, 'mismatch.txt')
  writeFileSync(mismatchFile, `${extra.mismatch ?? 0}\n`)
  const config = {
    site,
    provider: site === 'cn' ? 'qoder' : 'qoder-intl',
    displayName: site === 'cn' ? 'Qoder CN' : 'Qoder Intl',
    command: fake,
    configDir,
    extraEnv: { FAKE_QODER_EXTRA_TAG: extra.extraTag ?? '', ...(extra.config?.extraEnv ?? {}) },
    contextWindow: 0,
    defaultEffort: 'high',
    mcpTransport: 'auto',
    maxLiveSessions: 16,
    maxConcurrentRequests: 16,
    maxConcurrentPerAccount: 2,
    maxIdleMs: 900_000,
    queueNoticeMs: 45_000,
    idleSessionTtlMs: 600_000,
    subagentSessionTtlMs: 45_000,
    parkSettleMs: 80,
    warmup: false,
    hiddenModels: extra.hiddenModels ?? [],
    visibleModels: extra.visibleModels ?? [],
    accounts: extra.accounts ?? [],
    useSystemAccount: extra.useSystemAccount ?? true,
    systemProfile: { env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
    rotateOnRateLimit: extra.rotateOnRateLimit ?? false,
    ...extra.config,
  }
  const logs = []
  const children = []
  const commands = []
  const argvs = []
  const runtime = new QoderRuntime({
    config,
    spawnAcp: (argv, cwd, overlay) => {
      argvs.push([...argv])
      const env = resolveEnvironment({
        ...childEnvironment(site, config.extraEnv),
        FAKE_QODER_LOG: log,
        FAKE_QODER_INIT: initLog,
        FAKE_QODER_EVENTS: eventLog,
        FAKE_QODER_SITE: site,
        FAKE_QODER_MISMATCH_FILE: mismatchFile,
        FAKE_QODER_MISMATCH_AXIS: extra.mismatchAxis ?? 'model',
        FAKE_QODER_NO_HTTP_MCP: extra.noHttpMcp === true ? '1' : '0',
        FAKE_QODER_UNAUTHENTICATED: extra.unauthenticated === true ? '1' : '0',
        FAKE_QODER_MISMATCH_CONFIG: extra.mismatchAlways === true ? '1' : '0',
        FAKE_QODER_IGNORE_SIGTERM: extra.ignoresTermination === true ? '1' : '0',
        FAKE_QODER_DELAY_SIGTERM_MS: String(extra.delaySigtermMs ?? 0),
        ...overlay,
      })
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      children.push(child)
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        kill: () => child.kill('SIGKILL'),
        stderrTail: () => stderr,
      }
    },
    runCommand: async (argv, _timeoutMs, overlay) => {
      commands.push(argv)
      if (argv.includes('--version')) {
        return { code: 0, stdout: `${site === 'cn' ? 'qodercn' : 'qoder'} 1.2.4`, stderr: '' }
      }
      if (argv.includes('status')) {
        const env = resolveEnvironment({
          ...childEnvironment(site, config.extraEnv),
          FAKE_QODER_SITE: site,
          ...overlay,
        })
        return await new Promise((resolve) => {
          const c = spawn(process.execPath, [argv[0], ...argv.slice(1)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
          let stdout = ''
          let stderr = ''
          c.stdout.on('data', (chunk) => { stdout += chunk })
          c.stderr.on('data', (chunk) => { stderr += chunk })
          c.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }))
        })
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    readImage: extra.host?.readImage ?? (async () => ({ data: 'aW1n', mimeType: 'image/png' })),
    canReadImages: () => true,
    stdioBridgePath: stdioBridge,
    log: { info: message => logs.push(message), warn: message => logs.push(message) },
    onModelsChanged: () => { extra.onModelsChanged?.() },
    systemHome,
    admissionTimeoutMs: extra.admissionTimeoutMs ?? 5_000,
    creditsProbe: extra.creditsProbe,
    ...extra.host,
  })
  runtimes.push(runtime)
  return {
    home, configDir, systemHome, logs, runtime,
    adapter: new QoderAdapter(runtime, config.displayName, () => true),
    prompts: () => readJsonl(log),
    inits: () => readJsonl(initLog),
    events: () => readJsonl(eventLog),
    children, commands, argvs,
  }
}

afterEach(async () => { while (runtimes.length > 0) await runtimes.pop().dispose() })
after(async () => { for (const runtime of runtimes) await runtime.dispose() })

const sys = { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are DSH.' }], source: { kind: 'system-prompt' } }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (id, content, provider = 'qoder') => ({ id, role: 'assistant', content, source: { kind: 'model', provider, model: 'auto' } })
const tool = (id, callId, text, isError) => ({ id, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId }, ...isError ? { isError: true } : {} })
const bash = { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }
const read = { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const finishOf = chunks => chunks.at(-1)
const textOf = chunks => chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
const callsOf = chunks => chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').map(chunk => chunk.block)
const usagesOf = chunks => chunks.filter(chunk => chunk.type === 'usage').map(chunk => chunk.usage)

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('condition was not reached in time')
}

const MODEL = 'auto'
const ALT_MODEL = 'qmodel_latest'
const LONG_MODEL = 'kmodel_latest'
const FAST_MODEL = 'fast'

// ── launch argv & helpers ────────────────────────────────────────────────

test('buildAcpArgv keeps --tools empty at the very end and mirrors the six layers', () => {
  const serverName = 'dsh_0123456789abcdef'
  const argv = buildAcpArgv('/opt/homebrew/bin/qodercn', serverName)
  assert.deepEqual(argv, [
    '/opt/homebrew/bin/qodercn',
    '--acp',
    '--strict-mcp-config',
    '--allowed-mcp-server-names', serverName,
    '--setting-sources', 'local',
    '--disable-builtin-skills',
    '--settings', JSON.stringify({ autoMemoryEnabled: false, autoMemoryUserScopeEnabled: false, mcp: { lazyLoad: false } }),
    '--allowed-tools', `mcp__${serverName}__*`,
    '--system-prompt', bridgeSystemPrompt(toolPrefix(serverName)),
    '--context-window', '1000000',
    '--tools', '',
  ])
  assert.equal(argv.at(-2), '--tools')
  assert.equal(argv.at(-1), '')
  assert.equal(sanitizeQoderMcpName('tool name!'), 'tool_name')
  assert.equal(sanitizeQoderMcpName('__a__b__'), 'a_b')
  assert.equal(sanitizeQoderMcpName('mcp.x'), 'mcp_x')
})

test('permissionTarget only allows the session MCP identity with a plain-object payload', () => {
  const serverName = 'dsh_0123456789abcdef'
  const tools = new Set(['read_file', 'my.tool'])
  const call = (meta, rawInput) => ({
    toolCallId: 't1',
    ...meta === undefined ? {} : { meta },
    ...rawInput === undefined ? {} : { rawInput },
  })
  const allowed = { qodercn: { toolName: `mcp__${serverName}__read_file` } }
  assert.equal(permissionTarget(call(allowed, { path: 'a' }), serverName, tools, 'qodercn'), 'tool-call')
  assert.equal(permissionTarget(call(allowed), serverName, tools, 'qodercn'), 'tool-call')
  // Sibling namespace is accepted, and sanitized declared names match uniquely.
  assert.equal(permissionTarget(call({ qoder: { toolName: `mcp__${serverName}__read_file` } }, {}), serverName, tools, 'qodercn'), 'tool-call')
  assert.equal(permissionTarget(call({ qodercn: { toolName: `mcp__${serverName}__my_tool` } }, {}), serverName, tools, 'qodercn'), 'tool-call')
  // Everything else fails closed.
  assert.equal(permissionTarget(call({ qodercn: { toolName: 'Bash' } }, {}), serverName, tools, 'qodercn'), undefined)
  assert.equal(permissionTarget(call({ qodercn: { toolName: `mcp__other__read_file` } }, {}), serverName, tools, 'qodercn'), undefined)
  assert.equal(permissionTarget(call({ qodercn: { toolName: `mcp__${serverName}__not_declared` } }, {}), serverName, tools, 'qodercn'), undefined)
  assert.equal(permissionTarget(call(allowed, ['/tmp']), serverName, tools, 'qodercn'), undefined)
  assert.equal(permissionTarget(call(allowed, 'text'), serverName, tools, 'qodercn'), undefined)
  assert.equal(permissionTarget(call(undefined, {}), serverName, tools, 'qodercn'), undefined)
  assert.equal(permissionTarget(call(allowed, {}), undefined, tools, 'qodercn'), undefined)
  assert.equal(extractQoderToolName({ qodercn: { toolName: 'A' }, qoder: { toolName: 'B' } }, 'qodercn'), 'A')
  assert.equal(extractQoderToolName({ 'qoder/toolName': 'Flat' }, 'qodercn'), 'Flat')
})

// ── single turn, catalog, usage ──────────────────────────────────────────

test('single turn streams reasoning/text/usage with credits, a per-session workspace, and six-layer argv', async () => {
  const { adapter, prompts, inits, argvs, configDir, runtime } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S1', tools: [bash, read], messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.ok(chunks.some(chunk => chunk.type === 'reasoning-delta' && chunk.text === 'thinking(auto:high)'))
  assert.match(textOf(chunks), /^echo:auto:high:/)

  const prompt = prompts()[0]
  assert.equal(prompt.model, MODEL)
  assert.equal(prompt.effort, 'high')
  assert.equal(prompt.transport, 'http')
  assert.match(prompt.serverName, /^dsh_[0-9a-f]{16}$/)
  assert.equal(prompt.secretPresent, true, 'the HTTP descriptor carries the per-session bearer secret')
  assert.deepEqual(prompt.tools, ['bash', 'read_file'])
  assert.equal(prompt.env.qodercnForceFileStorage, 'true')
  assert.match(prompt.env.noProxy, /127\.0\.0\.1/)
  assert.match(prompt.text, /<dsh_context>[\s\S]*You are DSH\.[\s\S]*<\/dsh_context>/)
  assert.match(prompt.text, /Qoder's own built-in tools[\s\S]*are disabled/)
  assert.ok(prompt.cwd.startsWith(`${realpathSync(configDir)}${sep}workspaces${sep}`), 'the ACP process runs in a per-session temporary directory')

  assert.deepEqual(argvs[0], buildAcpArgv(fake, prompt.serverName), 'argv matches the six-layer contract')
  const init = inits()[0]
  assert.equal(init.event, 'initialize')
  assert.equal(init.site, 'cn')
  assert.equal(init.clientInfo.name, 'dsh.qoder')
  assert.equal(init.protocolVersion, 1)
  assert.deepEqual(init.capabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  assert.equal(init.launch.strictMcpConfig, true)
  assert.equal(init.launch.allowedMcpServers, prompt.serverName)
  assert.equal(init.launch.settingSources, 'local')
  assert.equal(init.launch.disableBuiltinSkills, true)
  assert.deepEqual(JSON.parse(init.launch.settings), { autoMemoryEnabled: false, autoMemoryUserScopeEnabled: false, mcp: { lazyLoad: false } })
  assert.equal(init.launch.allowedTools, `mcp__${prompt.serverName}__*`)
  assert.equal(init.launch.systemPrompt, bridgeSystemPrompt(toolPrefix(prompt.serverName)))
  assert.equal(init.launch.toolsFlag, '')
  assert.equal(init.launch.toolsFlagIsLast, true)
  assert.equal(init.argv.at(-2), '--tools')
  assert.equal(init.argv.at(-1), '')
  assert.equal(init.env.qodercnConfigDir, undefined, 'the system account uses ~/.qoder-cn without an override')
  assert.equal(init.env.hasPat, false)
  assert.equal(init.env.hasSak, false)

  // Exact step usage comes from the prompt result and lands before finish.
  // Qoder reports inclusive inputTokens (1200 = 268 uncached + 900 read + 32 write).
  const usage = usagesOf(chunks)[0]
  assert.deepEqual(usage, { inputTokens: 268, outputTokens: 120, cacheReadTokens: 900, cacheWriteTokens: 32, totalTokens: 1320 })
  assert.ok(chunks.findIndex(chunk => chunk.type === 'usage') < chunks.length - 1, 'usage is yielded before the terminal finish')
  const session = runtime.usage('S1')
  assert.equal(session.model, MODEL)
  assert.equal(session.contextTokens, 1200)
  assert.equal(session.contextWindow, 200_000)
  assert.equal(session.totalCredits, 0.5)
  assert.equal(session.queueSuspected, false)

  // The workspace disappears with the process on dispose.
  assert.ok(existsSync(prompt.cwd))
  await runtime.dispose()
  await waitFor(() => runtime.status().liveSessions === 0, 4_000)
  assert.equal(existsSync(prompt.cwd), false)
})

test('a second turn on the same DSH session reuses the ACP session and only sends new input', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S2', tools: [bash] }
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'first')] }))
  const chunks = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'first'), assistant('a1', [{ type: 'text', text: 'echo' }]), user('u2', 'second')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  const list = prompts()
  assert.equal(list.length, 2)
  assert.equal(list[1].session, list[0].session)
  assert.equal(list[1].pid, list[0].pid)
  assert.equal(list[1].text, 'second')
})

test('DSH session spend accumulates across model switches and history rebuilds in both realms', async () => {
  for (const site of ['cn', 'intl']) {
    const { adapter, runtime, prompts } = makeRuntime({ site })
    const base = { provider: site === 'cn' ? 'qoder' : 'qoder-intl', sessionId: `credits-${site}`, model: 'auto' }
    const firstInput = user('u1', 'CREDITS 2')
    let history = [sys, firstInput]
    let chunks = await collect(adapter.stream({ ...base, messages: history }))
    assert.equal(finishOf(chunks).reason.kind, 'stop')
    assert.equal(runtime.usage(base.sessionId).totalCredits, 2)
    history = [...history, assistant('a1', [{ type: 'text', text: textOf(chunks) }], base.provider), user('u2', 'CREDITS 3')]
    chunks = await collect(adapter.stream({ ...base, messages: history }))
    assert.equal(runtime.usage(base.sessionId).totalCredits, 3, 'the same ACP cumulative sample must not be summed twice')
    assert.equal(prompts()[0].session, prompts()[1].session)
    history = [...history, assistant('a2', [{ type: 'text', text: textOf(chunks) }], base.provider), user('u3', 'CREDITS 1')]
    chunks = await collect(adapter.stream({ ...base, model: 'fast', messages: history }))
    assert.equal(finishOf(chunks).reason.kind, 'stop')
    assert.notEqual(prompts()[1].session, prompts()[2].session)
    assert.equal(runtime.usage(base.sessionId).totalCredits, 4, 'a new ACP session adds its own spend to the DSH total')
    chunks = await collect(adapter.stream({ ...base, model: 'fast', messages: [sys, user('compact-u1', 'CREDITS 0.5')] }))
    assert.equal(finishOf(chunks).reason.kind, 'stop')
    assert.equal(runtime.usage(base.sessionId).totalCredits, 4.5, 'history rebuild preserves spend before compaction')
  }
})

test('DSH session spend never regresses on lower or missing cumulative samples', async () => {
  const { adapter, runtime } = makeRuntime()
  const base = { provider: 'qoder', model: 'auto', sessionId: 'credits-highwater' }
  let history = [sys]
  for (const [index, text, expected] of [[1, 'CREDITS 2', 2], [2, 'CREDITS 1', 2], [3, 'CREDITS 3', 3], [4, 'NOQUOTA', 3]]) {
    history.push(user(`credit-u${index}`, text))
    const chunks = await collect(adapter.stream({ ...base, messages: [...history] }))
    assert.equal(finishOf(chunks).reason.kind, 'stop')
    assert.equal(runtime.usage(base.sessionId).totalCredits, expected)
    history.push(assistant(`credit-a${index}`, [{ type: 'text', text: textOf(chunks) }]))
  }
})

test('a confirmed zero session spend remains distinct from missing quota data', async () => {
  const { adapter, runtime } = makeRuntime()
  const base = { provider: 'qoder', model: 'auto' }
  await collect(adapter.stream({ ...base, sessionId: 'zero-credits', messages: [sys, user('zero-u1', 'CREDITS 0')] }))
  assert.equal(runtime.usage('zero-credits').totalCredits, 0)
  await collect(adapter.stream({ ...base, sessionId: 'unknown-credits', messages: [sys, user('unknown-u1', 'NOQUOTA')] }))
  assert.equal(runtime.usage('unknown-credits').totalCredits, undefined)
})

test('a tool call parks through the HTTP MCP bridge, ends the step, and resumes the same ACP turn', async () => {
  const { adapter, prompts, events } = makeRuntime()
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S3', tools: [bash, read] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL read_file {"path":"/etc/hosts"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  assert.equal(call.name, 'read_file')
  assert.deepEqual(JSON.parse(call.arguments), { path: '/etc/hosts' })
  assert.match(call.id, /^qd_/)
  const sessionEvent = events().find(event => event.kind === 'session/new')
  assert.equal(sessionEvent.value.transport, 'http')
  assert.equal(sessionEvent.value.secretPresent, true)
  assert.equal(sessionEvent.value.mcpServer.type, 'http')

  const history = [sys, user('u1', 'CALL read_file {"path":"/etc/hosts"}'), assistant('a1', [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }]), tool('t1', call.id, 'file-a')]
  const step2 = await collect(adapter.stream({ ...base, messages: history }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(textOf(step2), 'RESULT(read_file)=file-a')
  assert.equal(prompts().length, 1, 'tool results resume the running prompt instead of sending a new one')

  const next = [...history, assistant('a2', [{ type: 'text', text: 'done' }]), user('u2', 'CALL read_file {"path":"/etc/passwd"}')]
  const step3 = await collect(adapter.stream({ ...base, messages: next }))
  const [second] = callsOf(step3)
  assert.notEqual(second.id, call.id)
})

test('parallel tool calls arrive as one DSH step and resume together', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S4', tools: [bash, read] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'PCALL bash {"command":"pwd"} ;; read_file {"path":"a.txt"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const calls = callsOf(step1)
  assert.deepEqual(calls.map(call => call.name).sort(), ['bash', 'read_file'])
  assert.equal(calls.length, 2)
  const history = [sys, user('u1', 'PCALL bash {"command":"pwd"} ;; read_file {"path":"a.txt"}'), assistant('a1', calls.map(call => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }))), ...calls.map((call, index) => tool(`t${index}`, call.id, `out-${call.name}`))]
  const step2 = await collect(adapter.stream({ ...base, messages: history }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.match(textOf(step2), /RESULT\(bash\)=out-bash/)
  assert.match(textOf(step2), /RESULT\(read_file\)=out-read_file/)
})

test('a parked parent yields account capacity to a child and reacquires it before resuming', async () => {
  const { adapter, prompts } = makeRuntime({
    config: { maxConcurrentPerAccount: 1 }, admissionTimeoutMs: 300,
  })
  const input = user('u1', 'CALL read_file {"path":"a.txt"}')
  const base = { provider: 'qoder', model: MODEL, sessionId: 'parked-parent', tools: [read] }
  const parked = await collect(adapter.stream({ ...base, messages: [sys, input] }))
  assert.equal(finishOf(parked).reason.kind, 'tool-calls')
  const [call] = callsOf(parked)

  const child = await collect(adapter.stream({
    ...base, sessionId: 'parked-child', purpose: 'subagent',
    messages: [sys, user('child-u1', 'hello from child')],
  }))
  assert.equal(finishOf(child).reason.kind, 'stop', 'a parent waiting on DSH tools must not consume a model execution permit')

  const resumed = await collect(adapter.stream({ ...base, messages: [
    sys, input,
    assistant('a1', [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }]),
    tool('t1', call.id, 'child-finished'),
  ] }))
  assert.equal(finishOf(resumed).reason.kind, 'stop')
  assert.equal(textOf(resumed), 'RESULT(read_file)=child-finished')
  assert.equal(prompts().length, 2, 'resuming the parent must not start a replacement prompt')
})

test('resuming a parked turn waits for account capacity and never bypasses the execution limit', async () => {
  const { adapter, prompts } = makeRuntime({
    config: { maxConcurrentPerAccount: 1 }, admissionTimeoutMs: 250,
  })
  const input = user('u1', 'CALL read_file {"path":"a.txt"}')
  const base = { provider: 'qoder', model: MODEL, sessionId: 'resume-bounded', tools: [read] }
  const parked = await collect(adapter.stream({ ...base, messages: [sys, input] }))
  const [call] = callsOf(parked)
  const child = collect(adapter.stream({
    ...base, sessionId: 'busy-child', messages: [sys, user('child-u1', 'SLEEP 1000')],
  }))
  try {
    await waitFor(() => prompts().length === 2)
    await assert.rejects(collect(adapter.stream({ ...base, messages: [
      sys, input,
      assistant('a1', [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }]),
      tool('t1', call.id, 'must-wait'),
    ] })), error => error.code === 'MAX_SESSIONS')
    assert.equal(prompts().length, 2, 'no extra prompt starts while the account is full')
  } finally {
    assert.equal(finishOf(await child).reason.kind, 'stop')
  }
  const after = await collect(adapter.stream({
    ...base, sessionId: 'after-full-resume', messages: [sys, user('after-u1', 'hello')],
  }))
  assert.equal(finishOf(after).reason.kind, 'stop', 'failed resumption must not leak an account permit')
})

test('aborting account readmission of a parked turn does not leak capacity', async () => {
  const { adapter, prompts } = makeRuntime({
    config: { maxConcurrentPerAccount: 1 }, admissionTimeoutMs: 2000,
  })
  const input = user('u1', 'CALL read_file {"path":"a.txt"}')
  const base = { provider: 'qoder', model: MODEL, sessionId: 'resume-abort', tools: [read] }
  const parked = await collect(adapter.stream({ ...base, messages: [sys, input] }))
  const [call] = callsOf(parked)
  const child = collect(adapter.stream({
    ...base, sessionId: 'abort-busy-child', messages: [sys, user('child-u1', 'SLEEP 500')],
  }))
  try {
    await waitFor(() => prompts().length === 2)
    const controller = new AbortController()
    const resumed = collect(adapter.stream({ ...base, signal: controller.signal, messages: [
      sys, input,
      assistant('a1', [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }]),
      tool('t1', call.id, 'cancelled-result'),
    ] }))
    const timer = setTimeout(() => controller.abort(), 50)
    try {
      assert.equal(finishOf(await resumed).reason.kind, 'aborted')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    assert.equal(finishOf(await child).reason.kind, 'stop')
  }
  const after = await collect(adapter.stream({
    ...base, sessionId: 'after-aborted-resume', messages: [sys, user('after-u1', 'hello')],
  }))
  assert.equal(finishOf(after).reason.kind, 'stop')
})

// ── MCP transports ───────────────────────────────────────────────────────

test('stdio MCP fallback is used when the agent does not advertise HTTP MCP', async () => {
  const { adapter, prompts, events } = makeRuntime({ noHttpMcp: true })
  const step1 = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S5', tools: [read], messages: [sys, user('u1', 'CALL read_file {"path":"a.txt"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const prompt = prompts()[0]
  assert.equal(prompt.transport, 'stdio')
  assert.equal(prompt.secretPresent, true, 'the stdio descriptor env carries DSH_MCP_SECRET')
  const sessionEvent = events().find(event => event.kind === 'session/new')
  assert.equal(sessionEvent.value.mcpServer.type, 'stdio')
  assert.deepEqual(sessionEvent.value.mcpServer.envNames, ['DSH_MCP_SECRET'])
  assert.equal(sessionEvent.value.mcpServer.hasCommand, true)
  const [call] = callsOf(step1)
  const history = [sys, user('u1', 'CALL read_file {"path":"a.txt"}'), assistant('a1', [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }]), tool('t1', call.id, 'stdio-ok')]
  const step2 = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S5', tools: [read], messages: history }))
  assert.equal(textOf(step2), 'RESULT(read_file)=stdio-ok')
})

test('forcing mcpTransport=stdio uses the shim even when HTTP is advertised', async () => {
  const { adapter, prompts, runtime } = makeRuntime()
  runtime.configure({ mcpTransport: 'stdio' })
  const step1 = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S5s', tools: [read], messages: [sys, user('u1', 'CALL read_file {"path":"b.txt"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  assert.equal(prompts()[0].transport, 'stdio')
})

// ── permissions ─────────────────────────────────────────────────────────

test('permission policy allows the MCP namespace shapes and refuses everything else fail-closed', async () => {
  const { adapter, events, logs } = makeRuntime()
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S6', tools: [read] }
  const allows = ['mcp', 'mcp-other-ns']
  const denials = ['builtin', 'undeclared', 'foreign', 'identity-conflict', 'badshape', 'ghost']
  const messages = [sys, user('u1', allows.map(scenario => `PERMIT ${scenario}`).join('\n'))]
  const turn1 = await collect(adapter.stream({ ...base, messages }))
  assert.equal(finishOf(turn1).reason.kind, 'stop', 'allowed permission shapes never end the turn')
  for (const [index, scenario] of denials.entries()) {
    messages.push(user(`u${index + 2}`, `PERMIT ${scenario}`))
    const chunks = await collect(adapter.stream({ ...base, messages: [...messages] }))
    const finish = finishOf(chunks)
    assert.equal(finish.reason.kind, 'error', `${scenario} must end the turn with a denial`)
    assert.match(finish.reason.failure.message, /denied a tool permission/)
  }
  const answers = events()
    .filter(event => event.kind === 'permission')
    .map(event => ({ scenario: event.value.scenario, optionId: event.value.answer.outcome?.optionId }))
  assert.deepEqual(answers, [
    { scenario: 'mcp', optionId: 'proceed_once' },
    { scenario: 'mcp-other-ns', optionId: 'proceed_once' },
    { scenario: 'builtin', optionId: 'cancel' },
    { scenario: 'undeclared', optionId: 'cancel' },
    { scenario: 'foreign', optionId: 'cancel' },
    { scenario: 'identity-conflict', optionId: 'cancel' },
    { scenario: 'badshape', optionId: 'cancel' },
    { scenario: 'ghost', optionId: 'cancel' },
  ])
  assert.ok(logs.some(message => message.includes('refused permission request')))
  assert.ok(logs.some(message => message.includes('host never reported')), 'ghost requests are named')
  assert.ok(logs.some(message => message.includes('conflicting tool identity')), 'identity conflicts are named')
})

// ── model catalog & switching ───────────────────────────────────────────

test('warmup populates the catalog and the adapter exposes exact model metadata', async () => {
  const { runtime, adapter, prompts, commands, systemHome } = makeRuntime()
  await runtime.warmup()
  assert.equal(prompts().length, 0, 'warmup never sends a prompt')
  assert.ok(commands.some(argv => argv.includes('--version') && argv.includes(fake)))
  const status = runtime.status()
  assert.equal(status.state, 'ready')
  assert.equal(status.version, 'qodercn 1.2.4')
  assert.equal(status.mcpTransport, 'auto')
  assert.equal(status.configuredContextWindow, 0)
  assert.equal(status.contextWindow, 1_000_000)
  assert.equal(status.defaultEffort, 'high')
  assert.deepEqual(status.availableModels.map(model => model.id), ['auto', 'qmodel_latest', 'kmodel_latest', 'mmodel_latest', 'fast'])
  assert.ok(status.availableModels.every(model => model.enabled))
  assert.equal(status.accounts.length, 1)
  assert.equal(status.accounts[0].id, 'default')
  assert.equal(status.accounts[0].system, true)
  assert.equal(status.accounts[0].configDir, join(systemHome, '.qoder-cn'))
  assert.equal(status.accounts[0].authMode, 'none')
  assert.equal(status.accounts[0].email, '')

  assert.equal(adapter.providerInfo('qoder').name, 'Qoder CN')
  assert.deepEqual({ ...adapter.providerRetryPolicy('qoder') }, { mode: 'normal', maxRetries: 2, retryableCodes: ['TIMEOUT', 'TRANSPORT', 'SERVER'], initialDelayMs: 1_000, maxDelayMs: 5_000, jitterRatio: 0.1 })
  const list = await adapter.listModels('qoder')
  assert.equal(list.length, 5)
  const auto = list.find(model => model.id === MODEL)
  assert.equal(auto.provider, 'qoder')
  assert.deepEqual([...auto.inputModalities], ['text', 'image'])
  assert.match(auto.description, /x1\.00 credits via Qoder ACP/)
  const mini = list.find(model => model.id === 'mmodel_latest')
  assert.deepEqual([...mini.inputModalities], ['text'])

  const long = await adapter.resolveModel('qoder', LONG_MODEL)
  assert.equal(long.context.contextWindow, 1_000_000)
  assert.equal(long.systemPromptUpdate, 'in-history')
  assert.deepEqual(long.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'max'])
  assert.equal(long.reasoning.defaultEffort, 'high')
  const miniResolved = await adapter.resolveModel('qoder', 'mmodel_latest')
  assert.equal(miniResolved.context.contextWindow, 128_000)
  assert.deepEqual(miniResolved.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  const fastResolved = await adapter.resolveModel('qoder', FAST_MODEL)
  assert.equal(fastResolved.reasoning, undefined, 'a model without effort options ships no selector')
})

test('dynamic model and reasoning_effort switches are written and verified on the same session', async () => {
  const { adapter, prompts, events, inits } = makeRuntime()
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S7', tools: [] }
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'hello')] }))
  const chunks = await collect(adapter.stream({ ...base, model: ALT_MODEL, reasoningEffort: 'max', messages: [sys, user('u1', 'hello'), assistant('a1', [{ type: 'text', text: 'ok' }]), user('u2', 'again')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.match(textOf(chunks), /^echo:qmodel_latest:max:/)
  const list = prompts()
  assert.equal(list.length, 2)
  assert.equal(list[1].model, ALT_MODEL)
  assert.equal(list[1].effort, 'max')
  assert.notEqual(list[1].session, list[0].session, 'a selection change rebuilds the ACP session on the next prompt')
  assert.equal(inits().length, 2)
  assert.equal(list[1].pid, inits()[1].pid)
  const switches = events().filter(event => event.kind === 'set_config_option' && event.session === list[1].session).map(event => event.value)
  assert.ok(switches.some(entry => entry.configId === 'model' && entry.value === ALT_MODEL))
  assert.ok(switches.some(entry => entry.configId === 'reasoning_effort' && entry.value === 'max'))

  // A model without reasoning options skips the effort write.
  const before = events().length
  const third = await collect(adapter.stream({ ...base, model: FAST_MODEL, reasoningEffort: 'max', messages: [sys, user('u1', 'hello'), assistant('a1', [{ type: 'text', text: 'ok' }]), user('u2', 'again'), assistant('a2', [{ type: 'text', text: 'ok' }]), user('u3', 'fast')] }))
  assert.equal(finishOf(third).reason.kind, 'stop')
  assert.equal(prompts()[2].model, FAST_MODEL)
  const fastSwitches = events().slice(before).filter(event => event.kind === 'set_config_option').map(event => event.value)
  assert.ok(fastSwitches.some(entry => entry.configId === 'model' && entry.value === FAST_MODEL))
  assert.equal(fastSwitches.some(entry => entry.configId === 'reasoning_effort'), false, 'fast exposes no reasoning_effort option')
})

test('a model read-back mismatch rebuilds the session once and then succeeds', async () => {
  const { adapter, prompts, inits } = makeRuntime({ mismatch: 1 })
  const chunks = await collect(adapter.stream({ provider: 'qoder', model: ALT_MODEL, sessionId: 'S8', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  const initializations = inits().filter(event => event.event === 'initialize')
  assert.equal(initializations.length, 2, 'the mismatch rebuilds the process once')
  const prompt = prompts()[0]
  assert.equal(prompt.model, ALT_MODEL)
  assert.equal(prompt.pid, initializations[1].pid, 'the prompt runs on the rebuilt session')
  assert.match(prompt.text, /<dsh_context>/, 'the rebuilt session replays the system block')
})

test('a persistent model read-back mismatch fails closed as INVALID_MODEL_CONFIG', async () => {
  const { adapter, prompts } = makeRuntime({ mismatch: 2 })
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: ALT_MODEL, sessionId: 'S9', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'INVALID_MODEL_CONFIG' && /did not apply the requested model parameters/.test(error.message),
  )
  assert.equal(prompts().length, 0, 'the prompt is never sent with the wrong model')
})

test('a reasoning_effort read-back mismatch fails closed the same way', async () => {
  const { adapter, prompts } = makeRuntime({ mismatch: 2, mismatchAxis: 'reasoning_effort' })
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: MODEL, reasoningEffort: 'max', sessionId: 'S9e', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'INVALID_MODEL_CONFIG' && /did not apply the requested model parameters/.test(error.message),
  )
  assert.equal(prompts().length, 0)
})

test('unknown and hidden models are rejected before any prompt is sent', async () => {
  const { adapter, prompts, runtime } = makeRuntime({ hiddenModels: ['kmodel_*'] })
  await runtime.warmup()
  assert.equal(runtime.status().availableModels.some(model => model.id === LONG_MODEL), false, 'hidden models are pruned from the available list')
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: 'gpt-404', sessionId: 'S10', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'UNKNOWN_MODEL' && /not in the advertised catalog/.test(error.message),
  )
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: LONG_MODEL, sessionId: 'S10', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'UNKNOWN_MODEL',
  )
  assert.equal(prompts().length, 0)
  const narrowed = runtime.configure({ visibleModels: ['auto', 'fast'] })
  assert.deepEqual(narrowed.visibleModels, ['auto', 'fast'])
  assert.deepEqual(narrowed.models.map(model => model.id), ['auto', 'fast'])
  assert.deepEqual(narrowed.availableModels.map(model => [model.id, model.enabled]), [['auto', true], ['qmodel_latest', false], ['mmodel_latest', false], ['fast', true]])
})

// ── failure mapping & anti-risk control ─────────────────────────────────

test('10605 queue_failed cools the account for ten minutes and never rotates to another account', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'qoder-acc-a-'))
  const homeB = mkdtempSync(join(tmpdir(), 'qoder-acc-b-'))
  const accounts = [
    { id: 'acc-a', displayName: 'Account A', home: homeA, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
    { id: 'acc-b', displayName: 'Account B', home: homeB, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
  ]
  const { adapter, prompts, logs, runtime } = makeRuntime({ accounts, useSystemAccount: false, rotateOnRateLimit: true })
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S11', tools: [] }
  let caught
  try {
    await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'QUEUE')] }))
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '10605 must reject the request')
  assert.equal(caught.code, 'RATE_LIMIT')
  assert.match(caught.message, /10605|queue_failed|排队/)
  assert.equal(caught.failure.providerRetryAfterMs, 600_000)
  assert.equal(isQueueLimitError(caught), true)
  assert.equal(prompts().length, 1, 'the failed prompt is never replayed on another account even with rotateOnRateLimit=true')
  assert.ok(logs.some(message => message.includes('without account rotation')))
  assert.equal(runtime.usage('S11').queueSuspected, true, 'the queue pill stays flagged during cooldown')

  // A new conversation can still use the other (healthy) account.
  const next = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S11b', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(next).reason.kind, 'stop')
  const list = prompts()
  assert.equal(list.length, 2)
  assert.notEqual(list[1].env.qodercnConfigDir, list[0].env.qodercnConfigDir, 'the second conversation lands on the other isolated account')
  assert.match(list[0].env.qodercnConfigDir, /\/qoder$/)
  assert.equal(list[0].env.qodercnForceFileStorage, 'true')
})

test('non-10605 rate limits rotate to another account only when rotateOnRateLimit is enabled', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'qoder-rot-a-'))
  const homeB = mkdtempSync(join(tmpdir(), 'qoder-rot-b-'))
  const accounts = [
    { id: 'acc-a', displayName: 'Account A', home: homeA, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
    { id: 'acc-b', displayName: 'Account B', home: homeB, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
  ]
  const { adapter, prompts } = makeRuntime({ accounts, useSystemAccount: false, rotateOnRateLimit: true })
  const chunks = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S12', messages: [sys, user('u1', 'RATE429')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.match(textOf(chunks), /RATE429$/)
  const list = prompts()
  assert.equal(list.length, 2, 'the rate-limited prompt is retried on the second account')
  assert.match(list[1].text, /RATE429$/)
  assert.notEqual(list[0].env.qodercnConfigDir, list[1].env.qodercnConfigDir)
})

test('a 429 rate limit without rotation cools the (account, model) and fails fast on retry', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'qoder', model: MODEL, sessionId: 'S13', tools: [] }
  await assert.rejects(
    collect(adapter.stream({ ...base, messages: [sys, user('u1', 'RATE429')] })),
    error => error.code === 'RATE_LIMIT' && /频率限制/.test(error.message) && error.failure.providerRetryAfterMs > 0,
  )
  assert.equal(prompts().length, 1)
  await assert.rejects(
    collect(adapter.stream({ ...base, messages: [sys, user('u1', 'RATE429')] })),
    error => error.code === 'RATE_LIMIT' && /限流冷却中/.test(error.message),
  )
  assert.equal(prompts().length, 1, 'a cooled account is not respawned for the same model')
})

test('quota and context errors map to their failure codes without blind retries', async () => {
  const { adapter, prompts } = makeRuntime()
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S14', messages: [sys, user('u1', 'QUOTA110')] })),
    error => error.code === 'QUOTA' && /额度用尽/.test(error.message),
  )
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S14b', messages: [sys, user('u1', 'CONTEXT80411')] })),
    error => error.code === 'CONTEXT_WINDOW_EXCEEDED' && /上下文超限/.test(error.message),
  )
  assert.equal(prompts().length, 2)
})

test('a silent empty end_turn with a stderr failure is intercepted and never reported as success', async () => {
  const { adapter } = makeRuntime()
  const silent = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S15', messages: [sys, user('u1', 'SILENTFAIL Authentication required: Authentication is required.')] }))
  const finish = finishOf(silent)
  assert.equal(finish.reason.kind, 'error', 'a silent end_turn with a failing stderr is reported as an error, never stop')
  assert.equal(finish.reason.failure.code, 'AUTH')
  assert.match(finish.reason.failure.message, /未登录/)
  assert.match(finish.reason.failure.message, /设置 → Qoder/)
  const { adapter: adapter2 } = makeRuntime()
  await assert.rejects(
    collect(adapter2.stream({ provider: 'qoder', model: MODEL, sessionId: 'S15b', messages: [sys, user('u1', 'EMPTY')] })),
    error => error.code === 'EMPTY_RESPONSE' && /without visible output/.test(error.message),
  )
})

test('the queue notice timer flags a slow turn and clears when output resumes', async () => {
  const { adapter, runtime } = makeRuntime({ config: { queueNoticeMs: 1_000 } })
  const pending = collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S16', messages: [sys, user('u1', 'SLEEP 1700')] }))
  await waitFor(() => runtime.usage('S16')?.queueSuspected === true, 4_000)
  const chunks = await pending
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.equal(runtime.usage('S16').queueSuspected, false, 'the flag clears once the turn completes')
})

test('unauthenticated session/new maps to AUTH with the realm Settings login hint', async () => {
  const cn = makeRuntime({ unauthenticated: true, site: 'cn' })
  await assert.rejects(
    collect(cn.adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'S17', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'AUTH' && /设置 → Qoder/.test(error.message) && /浏览器授权链接/.test(error.message),
  )
  assert.equal(cn.prompts().length, 0)
  const intl = makeRuntime({ unauthenticated: true, site: 'intl' })
  await assert.rejects(
    collect(intl.adapter.stream({ provider: 'qoder-intl', model: MODEL, sessionId: 'S17i', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'AUTH' && /设置 → Qoder Intl/.test(error.message) && /浏览器授权链接/.test(error.message),
  )
  assert.equal(intl.prompts().length, 0)
})

// ── concurrency gates ───────────────────────────────────────────────────

test('the per-account concurrency gate bounds simultaneous model requests', async () => {
  const { adapter, prompts } = makeRuntime({ config: { maxConcurrentPerAccount: 1, maxConcurrentRequests: 8 }, admissionTimeoutMs: 250 })
  const first = collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'C1', messages: [sys, user('u1', 'SLEEP 1200')] }))
  await waitFor(() => prompts().length === 1)
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'C2', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'MAX_SESSIONS' && /already has 1 concurrent model requests/.test(error.message),
  )
  assert.equal(prompts().length, 1, 'the second request never reached the CLI')
  assert.equal(finishOf(await first).reason.kind, 'stop')
  const after = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'C3', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(after).reason.kind, 'stop')
  assert.equal(prompts().length, 2)
})

// ── environments, accounts, proxies ──────────────────────────────────────

test('disabling the per-account limit permits concurrent prompts in both realms', async () => {
  for (const site of ['cn', 'intl']) {
    const { adapter, runtime, prompts } = makeRuntime({ site, config: { maxConcurrentPerAccount: 0 }, admissionTimeoutMs: 150 })
    assert.equal(runtime.status().maxConcurrentPerAccount, 0)
    const results = await Promise.all([1, 2, 3].map(index => collect(adapter.stream({
      provider: site === 'cn' ? 'qoder' : 'qoder-intl', model: MODEL,
      sessionId: `unlimited-${site}-${index}`, messages: [sys, user(`u${index}`, 'SLEEP 400')],
    }))))
    assert.equal(prompts().length, 3)
    assert.ok(results.every(chunks => finishOf(chunks).reason.kind === 'stop'))
    assert.equal(runtime.configure({ maxConcurrentPerAccount: 2 }).maxConcurrentPerAccount, 2)
    assert.equal(runtime.configure({ maxConcurrentPerAccount: 0 }).maxConcurrentPerAccount, 0)
    assert.equal(runtime.configure({ maxConcurrentPerAccount: -1 }).maxConcurrentPerAccount, 1)
    assert.equal(runtime.configure({ maxConcurrentPerAccount: 0.1 }).maxConcurrentPerAccount, 1)
  }
})

test('disabling the per-account limit retains global request admission', async () => {
  const { adapter, prompts } = makeRuntime({ config: { maxConcurrentPerAccount: 0, maxConcurrentRequests: 1 }, admissionTimeoutMs: 150 })
  const base = { provider: 'qoder', model: MODEL }
  const first = collect(adapter.stream({ ...base, sessionId: 'global-first', messages: [sys, user('u1', 'SLEEP 500')] }))
  try {
    await waitFor(() => prompts().length === 1)
    await assert.rejects(collect(adapter.stream({ ...base, sessionId: 'global-second', messages: [sys, user('u2', 'hello')] })),
      error => error.code === 'MAX_SESSIONS' && /concurrent model requests/.test(error.message))
    assert.equal(prompts().length, 1)
  } finally {
    assert.equal(finishOf(await first).reason.kind, 'stop')
  }
})

test('remote configuration accepts zero for the disabled per-account limit', async () => {
  const { runtime } = makeRuntime()
  const writes = []
  const self = { options: { runtime, settingsNs: 'llm-qoder-acp' }, ctx: {
    get: name => name === 'settings' ? { writable: true, update: async (ns, patch) => writes.push({ ns, patch }) } : undefined,
  } }
  const status = await QoderRemote.prototype.configure.call(self, { maxConcurrentPerAccount: 0 })
  assert.equal(status.maxConcurrentPerAccount, 0)
  assert.equal(writes[0].patch.maxConcurrentPerAccount, 0)
  await assert.rejects(QoderRemote.prototype.configure.call(self, { maxConcurrentPerAccount: -1 }), /Invalid qoder maxConcurrentPerAccount/)
  assert.equal(runtime.status().maxConcurrentPerAccount, 0)
})

test('switching models rebinds a conversation to an account that serves the new model', async () => {
  const accounts = ['auto', 'fast'].map((model, index) => ({
    id: `acc-${index}`, displayName: model, home: '', enabled: true, env: {},
    contextWindow: 0, visibleModels: [model], priority: 1, weight: 1,
  }))
  const { adapter, runtime, prompts } = makeRuntime({ accounts, useSystemAccount: false })
  const base = { provider: 'qoder', sessionId: 'model-rebind' }
  const input = user('u1', 'hello')
  const first = await collect(adapter.stream({ ...base, model: 'auto', messages: [sys, input] }))
  assert.equal(finishOf(first).reason.kind, 'stop')
  assert.equal(runtime.usage(base.sessionId).accountId, 'acc-0')
  const second = await collect(adapter.stream({ ...base, model: 'fast', messages: [
    sys, input, assistant('a1', [{ type: 'text', text: textOf(first) }]), user('u2', 'next'),
  ] }))
  assert.equal(finishOf(second).reason.kind, 'stop')
  assert.equal(runtime.usage(base.sessionId).accountId, 'acc-1')
  assert.equal(prompts().length, 2)
  assert.notEqual(prompts()[0].env.qodercnConfigDir, prompts()[1].env.qodercnConfigDir)
})

test('declared accounts pin QODERCN_CONFIG_DIR and file storage per account', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'qoder-iso-a-'))
  const accounts = [{ id: 'acc-a', displayName: 'Work', home: homeA, enabled: true, env: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }]
  const { adapter, prompts, inits, runtime } = makeRuntime({ accounts, useSystemAccount: false })
  const chunks = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'E1', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  const prompt = prompts()[0]
  assert.equal(prompt.env.qodercnConfigDir, join(homeA, 'qoder'))
  assert.equal(prompt.env.qodercnForceFileStorage, 'true')
  assert.equal(inits()[0].env.qodercnConfigDir, join(homeA, 'qoder'))
  assert.notEqual(inits()[0].env.home, join(homeA, 'home'), 'sandboxed accounts never point HOME at the sandbox')
  const status = runtime.status()
  assert.equal(status.accounts.length, 1)
  assert.equal(status.accounts[0].id, 'acc-a')
  assert.equal(status.accounts[0].label, 'Work')
  assert.equal(status.accounts[0].system, false)
  assert.equal(status.accounts[0].configDir, join(homeA, 'qoder'))
  assert.equal(status.accounts[0].proxyUrl, 'http://127.0.0.1:7890')
  assert.equal(runtime.accountEnvironment('acc-a').QODERCN_CONFIG_DIR, join(homeA, 'qoder'))
})

test('the intl realm uses QODER_* isolation, qoder login, and the qoder meta namespace', async () => {
  const homeB = mkdtempSync(join(tmpdir(), 'qoder-iso-intl-'))
  const accounts = [{ id: 'acc-i', displayName: 'Intl Work', home: homeB, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }]
  const { adapter, prompts, events, runtime } = makeRuntime({ site: 'intl', accounts, useSystemAccount: false })
  const base = { provider: 'qoder-intl', model: MODEL, sessionId: 'I1', tools: [read] }
  const chunks = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'PERMIT mcp')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  const prompt = prompts()[0]
  assert.equal(prompt.env.qoderConfigDir, join(homeB, 'qoder'))
  assert.equal(prompt.env.qoderForceFileStorage, 'true')
  assert.equal(prompt.env.qodercnConfigDir, undefined)
  assert.equal(prompt.env.noProxy.includes('localhost'), true)
  const permission = events().find(event => event.kind === 'permission')
  assert.equal(permission.value.answer.outcome.optionId, 'proceed_once')
  const denied = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'PERMIT mcp'), assistant('a1', [{ type: 'text', text: 'ok' }]), user('u2', 'PERMIT builtin')] }))
  assert.equal(finishOf(denied).reason.kind, 'error')
  assert.equal(runtime.status().provider, 'qoder-intl')
  assert.equal(runtime.status().displayName, 'Qoder Intl')
  assert.equal(runtime.status().site, 'intl')
})

test('socks5h:// proxies and simultaneous PAT+SAK are rejected before any process starts', async () => {
  const proxy = makeRuntime({ config: { extraEnv: { HTTPS_PROXY: 'socks5h://127.0.0.1:7890' } } })
  await assert.rejects(
    collect(proxy.adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'X1', messages: [sys, user('u1', 'hello')] })),
    error => /socks5h|http:\/\/|https:\/\//i.test(error.message),
  )
  assert.equal(proxy.prompts().length, 0)
  const creds = makeRuntime({ config: { extraEnv: { QODERCN_PERSONAL_ACCESS_TOKEN: 'pat-x', QODERCN_SERVICE_ACCOUNT_KEY: 'sak-y' } } })
  await assert.rejects(
    collect(creds.adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'X2', messages: [sys, user('u1', 'hello')] })),
    error => /PAT|SAK|互斥|personal access token|service account/i.test(error.message),
  )
  assert.equal(creds.prompts().length, 0)
})

// ── cancellation, cleanup, dispose ───────────────────────────────────────

test('cancelling a running turn sends session/cancel and settles as aborted', async () => {
  const { adapter, events, runtime } = makeRuntime({ host: { cancelSettleMs: 500, retireGraceMs: 500, retireFinalWaitMs: 1_000 } })
  const controller = new AbortController()
  const stream = adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'K1', signal: controller.signal, messages: [sys, user('u1', 'SLOW')] })
  const chunks = []
  for await (const chunk of stream) {
    chunks.push(chunk)
    if (chunk.type === 'text-delta') controller.abort()
  }
  assert.equal(finishOf(chunks).reason.kind, 'aborted')
  assert.ok(events().some(event => event.kind === 'cancel'), 'session/cancel was delivered')
  await waitFor(() => runtime.status().liveSessions === 0, 4_000)
})

test('subagent/auxiliary sessions close after their step while the main session stays resident', async () => {
  const { adapter, runtime, logs } = makeRuntime()
  const main = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'M1', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(main).reason.kind, 'stop')
  assert.equal(runtime.status().liveSessions, 1)
  const aux = await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'M1', purpose: 'title', messages: [sys, user('t1', 'name this chat')] }))
  assert.equal(finishOf(aux).reason.kind, 'stop')
  await waitFor(() => runtime.status().liveSessions === 1, 4_000, 'the auxiliary process retires after its step')
  const anon = await collect(adapter.stream({ provider: 'qoder', model: MODEL, messages: [sys, user('a1', 'no session id')] }))
  assert.equal(finishOf(anon).reason.kind, 'stop')
  await waitFor(() => runtime.status().liveSessions === 1, 4_000)
  assert.ok(logs.length > 0)
})

test('dispose is idempotent, reaps every child and temporary workspace, and reports zero sessions', async () => {
  const { adapter, prompts, runtime, configDir } = makeRuntime()
  await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'D1', messages: [sys, user('u1', 'hello')] }))
  await collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'D2', messages: [sys, user('u1', 'hello')] }))
  const dirs = prompts().map(prompt => prompt.cwd)
  assert.equal(dirs.length, 2)
  assert.ok(dirs.every(dir => existsSync(dir)))
  assert.ok(dirs.every(dir => dir.startsWith(`${realpathSync(configDir)}${sep}workspaces${sep}`)))
  await runtime.dispose()
  await runtime.dispose()
  await waitFor(() => runtime.status().liveSessions === 0, 4_000)
  assert.equal(dirs.some(dir => existsSync(dir)), false, 'workspace directories are removed')
  await assert.rejects(
    collect(adapter.stream({ provider: 'qoder', model: MODEL, sessionId: 'D3', messages: [sys, user('u1', 'hello')] })),
    error => error.code === 'TRANSPORT',
  )
})

// ── remote service facade ────────────────────────────────────────────────

test('remote invocations expose fourteen methods per realm with strict request parsing', () => {
  assert.equal(INVOCATIONS.length, 14)
  assert.deepEqual(INVOCATIONS.map(entry => entry.method), ['status', 'usage', 'credits', 'warmup', 'configure', 'accounts', 'refreshAccount', 'beginLogin', 'pollLogin', 'cancelLogin', 'checkinStatus', 'checkin', 'configureCheckin', 'checkinCredential'])
  const intl = invocationsFor('qoderIntlAcp')
  assert.equal(intl.length, 14)
  assert.ok(intl.every(entry => entry.id.startsWith('dsh-llm-qoder-acp#qoderIntlAcp/') && entry.service === 'qoderIntlAcp' && entry.namespace === 'qoderIntlAcp'))
  const usageCodec = INVOCATIONS.find(entry => entry.method === 'usage').parameters[0].codec.create()
  assert.deepEqual(usageCodec.parse({ sessionId: 'S1' }), { sessionId: 'S1' })
  assert.throws(() => usageCodec.parse({ sessionId: '' }), /Invalid qoder usage request\.sessionId/)
  const creditsCodec = INVOCATIONS.find(entry => entry.method === 'credits').parameters[0].codec.create()
  assert.deepEqual(creditsCodec.parse({}), {})
  assert.deepEqual(creditsCodec.parse({ accountId: 'acc-a', force: true }), { accountId: 'acc-a', force: true })
  assert.throws(() => creditsCodec.parse({ force: 'yes' }), /Invalid qoder credits request\.force/)
  const accountCodec = INVOCATIONS.find(entry => entry.method === 'beginLogin').parameters[0].codec.create()
  assert.deepEqual(accountCodec.parse({ accountId: 'default' }), { accountId: 'default' })
  assert.throws(() => accountCodec.parse({}), /Invalid qoder account request\.accountId/)
  const configureCodec = INVOCATIONS.find(entry => entry.method === 'configure').parameters[0].codec.create()
  const parsed = configureCodec.parse({ mcpTransport: 'stdio', maxConcurrentPerAccount: 4, rotateOnRateLimit: true, visibleModels: ['auto', ' fast ', 'auto'], defaultEffort: 'max', contextWindow: 200_000 })
  assert.equal(parsed.mcpTransport, 'stdio')
  assert.equal(parsed.maxConcurrentPerAccount, 4)
  assert.equal(parsed.rotateOnRateLimit, true)
  assert.equal(parsed.defaultEffort, 'max')
  assert.equal(parsed.contextWindow, 200_000)
  assert.deepEqual(parsed.visibleModels, ['auto', 'fast'])
  assert.deepEqual(configureCodec.parse({ accounts: [{ id: 'acc-a', displayName: 'A', home: '/tmp/a', enabled: true, env: { HTTP_PROXY: 'http://p' }, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }] }).accounts, [{ id: 'acc-a', displayName: 'A', home: '/tmp/a', enabled: true, env: { HTTP_PROXY: 'http://p' }, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }])
  assert.throws(() => configureCodec.parse({ mcpTransport: 'sse' }), /mcpTransport/)
  assert.equal(configureCodec.parse({ maxConcurrentPerAccount: 0 }).maxConcurrentPerAccount, 0)
  assert.throws(() => configureCodec.parse({ maxConcurrentPerAccount: -1 }), /maxConcurrentPerAccount/)
  assert.throws(() => configureCodec.parse({ rotateOnRateLimit: 'yes' }), /rotateOnRateLimit/)
  assert.throws(() => configureCodec.parse({ visibleModels: 'nope' }), /visibleModels/)
  assert.throws(() => configureCodec.parse({ defaultEffort: 'extreme' }), /defaultEffort/)
  assert.throws(() => configureCodec.parse([]), /Invalid qoder configure request/)
  const request = { accountId: 'acc-a', displayName: 'A', home: '/tmp/a', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }
  assert.throws(() => configureCodec.parse({ accounts: [{ ...request, id: 'bad id!' }] }), /accounts\[0\]\.id/)
  assert.throws(() => configureCodec.parse({ accounts: [{ ...request, priority: 0 }] }), /accounts\[0\]\.priority/)
  assert.throws(() => configureCodec.parse({ accounts: [{ ...request, weight: 101 }] }), /accounts\[0\]\.weight/)
  assert.throws(() => configureCodec.parse({ accounts: [{ ...request, contextWindow: -1 }] }), /accounts\[0\]\.contextWindow/)
  assert.throws(() => configureCodec.parse({ accounts: [{ ...request, enabled: 'yes' }] }), /accounts\[0\]\.enabled/)
  assert.throws(() => configureCodec.parse({ accounts: [{ ...request, env: { K: 1 } }] }), /accounts\[0\]\.env\.K/)
})

test('QoderRemote delegates to the runtime and drives headless OAuth link login with account isolation', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'qoder-rm-a-'))
  const accounts = [{ id: 'acc-a', displayName: 'A', home: homeA, enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }]
  const { runtime, adapter } = makeRuntime({
    accounts,
    useSystemAccount: false,
    creditsProbe: async () => 'QoderCN Plan: Ultra\nPlan Expires At: Jan 2, 2027, 00:00:00 GMT+8\nPlan Credits Used: 100/20000\nAdd-on Credits Used: 0/300\nOrg Resource Package: N/A\n',
  })
  await runtime.warmup()
  const persisted = []
  const settings = { writable: true, update: async (namespace, patch) => persisted.push({ namespace, patch }) }
  const self = {
    options: { runtime, settingsNs: 'llm-qoder-acp' },
    ctx: { get: name => name === 'settings' ? settings : undefined },
  }
  const remote = {
    status: () => QoderRemote.prototype.status.call(self),
    usage: request => QoderRemote.prototype.usage.call(self, request),
    credits: request => QoderRemote.prototype.credits.call(self, request),
    warmup: () => QoderRemote.prototype.warmup.call(self),
    configure: request => QoderRemote.prototype.configure.call(self, request),
    accounts: () => QoderRemote.prototype.accounts.call(self),
    refreshAccount: request => QoderRemote.prototype.refreshAccount.call(self, request),
    beginLogin: request => QoderRemote.prototype.beginLogin.call(self, request),
    pollLogin: request => QoderRemote.prototype.pollLogin.call(self, request),
    cancelLogin: request => QoderRemote.prototype.cancelLogin.call(self, request),
  }
  assert.equal(remote.status().provider, 'qoder')
  assert.deepEqual(remote.usage({ sessionId: 'missing' }), { session: null })
  assert.throws(() => remote.usage({ sessionId: '' }), /Invalid qoder usage request\.sessionId/)
  assert.equal(remote.accounts().length, 1)
  assert.equal(remote.accounts()[0].id, 'acc-a')
  const warmed = await remote.warmup()
  assert.equal(warmed.state, 'ready')
  assert.equal(warmed.availableModels.length, 5)

  const configured = await remote.configure({ mcpTransport: 'stdio', maxConcurrentPerAccount: 4, rotateOnRateLimit: true, defaultEffort: 'max', contextWindow: 128_000 })
  assert.equal(configured.mcpTransport, 'stdio')
  assert.equal(configured.maxConcurrentPerAccount, 4)
  assert.equal(configured.rotateOnRateLimit, true)
  assert.equal(configured.defaultEffort, 'max')
  assert.equal(configured.configuredContextWindow, 128_000)
  assert.equal(configured.contextWindow, 128_000)
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].namespace, 'llm-qoder-acp')
  assert.equal(persisted[0].patch.mcpTransport, 'stdio')

  const refreshed = await remote.refreshAccount({ accountId: 'acc-a' })
  assert.equal(refreshed.accounts[0].id, 'acc-a')
  await assert.rejects(() => remote.refreshAccount({ accountId: 'ghost' }), /Unknown qoder account/)

  // Headless device-authorization link login works without a local browser or terminal command.
  const started = await remote.beginLogin({ accountId: 'acc-a' })
  assert.equal(started.accountId, 'acc-a')
  assert.match(started.url, /^https:\/\/qoder\.cn\/device\/selectAccounts\?/)
  assert.equal('command' in started, false)
  // Multiple polls and intervening status/accounts reads must keep the background login process alive.
  const pending1 = await remote.pollLogin({ accountId: 'acc-a' })
  assert.equal(pending1.state, 'pending')
  assert.equal(remote.status().accounts[0].id, 'acc-a')
  const pending2 = await remote.pollLogin({ accountId: 'acc-a' })
  assert.equal(pending2.state, 'pending')
  const credsPath = join(homeA, 'qoder', 'qoder_oauth_creds.json')
  writeFileSync(credsPath, JSON.stringify({
    version: 1,
    accounts: { cn: { region: 'cn', email: 'vps@qoder.example', userId: 'uid-vps' } },
  }))
  const completed = await remote.pollLogin({ accountId: 'acc-a' })
  assert.equal(completed.state, 'ok')
  assert.equal(completed.email, 'vps@qoder.example')
  assert.equal(completed.status.accounts[0].email, 'vps@qoder.example')

  // Re-login on an already signed-in account stays pending until credentials are actually refreshed.
  const restarted = await remote.beginLogin({ accountId: 'acc-a' })
  assert.match(restarted.url, /^https:\/\/qoder\.cn\/device\/selectAccounts\?/)
  const reloginPending = await remote.pollLogin({ accountId: 'acc-a' })
  assert.equal(reloginPending.state, 'pending')
  writeFileSync(credsPath, JSON.stringify({
    version: 1,
    accounts: { cn: { region: 'cn', email: 'switched@qoder.example', userId: 'uid-vps-2' } },
  }))
  const reloginDone = await remote.pollLogin({ accountId: 'acc-a' })
  assert.equal(reloginDone.state, 'ok')
  assert.equal(reloginDone.email, 'switched@qoder.example')
  const cancelled = remote.cancelLogin({ accountId: 'acc-a' })
  assert.equal(cancelled.provider, 'qoder')

  // A session running on the runtime is visible to the usage RPC, contextOccupancy, and credits RPC.
  const base = { provider: 'qoder', model: MODEL, sessionId: 'R1', tools: [] }
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'hello')] }))
  const usage = remote.usage({ sessionId: 'R1' })
  assert.equal(usage.session.model, MODEL)
  assert.equal(usage.session.modelName, 'Auto')
  assert.equal(usage.session.totalCredits, 0.5)
  const occ = adapter.contextOccupancy('qoder', MODEL, 'R1')
  assert.ok(typeof occ === 'number' && occ > 0 && occ < 1, 'adapter.contextOccupancy returns live occupancy')
  const creditsSnap = await remote.credits({ accountId: 'acc-a' })
  assert.equal(creditsSnap.status, 'ok')
  assert.equal(creditsSnap.planName, 'Ultra')
  assert.equal(creditsSnap.remaining, 20200)
  assert.equal(creditsSnap.groups.length, 2)
})

test('remote configuration leaves runtime state unchanged when persistence fails', async () => {
  const { runtime } = makeRuntime()
  const before = runtime.status()
  const settings = { writable: true, update: async () => { throw new Error('settings write conflict') } }
  const self = {
    options: { runtime, settingsNs: 'llm-qoder-acp' },
    ctx: { get: name => name === 'settings' ? settings : undefined },
  }
  await assert.rejects(QoderRemote.prototype.configure.call(self, {
    visibleModels: ['fast'], maxConcurrentPerAccount: 4,
    accounts: [{ id: '', displayName: 'new account', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [] }],
  }), /settings write conflict/)
  const after = runtime.status()
  assert.deepEqual(after.visibleModels, before.visibleModels)
  assert.equal(after.maxConcurrentPerAccount, before.maxConcurrentPerAccount)
  assert.deepEqual(after.accounts.map(account => account.id), before.accounts.map(account => account.id))
})

test('remote configuration persists normalized account IDs before applying live changes', async () => {
  const { runtime } = makeRuntime()
  const before = runtime.status().accounts.map(account => account.id)
  const writes = []
  const settings = { writable: true, update: async (namespace, patch) => {
    assert.deepEqual(runtime.status().accounts.map(account => account.id), before, 'persistence must precede runtime mutation')
    writes.push({ namespace, patch })
  } }
  const self = {
    options: { runtime, settingsNs: 'llm-qoder-acp' },
    ctx: { get: name => name === 'settings' ? settings : undefined },
  }
  const after = await QoderRemote.prototype.configure.call(self, {
    accounts: [{ id: '', displayName: '  example  ', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [] }],
  })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].namespace, 'llm-qoder-acp')
  const stored = writes[0].patch.accounts[0]
  assert.ok(stored.id.length > 0)
  assert.equal(stored.displayName, 'example')
  assert.equal(stored.home, '', 'normalization must not pin a derived account home')
  const account = after.accounts.find(entry => !entry.system)
  assert.equal(account.id, stored.id)
  assert.equal(account.label, stored.displayName)
})

test('remote configuration rejects unavailable settings without applying live changes', async () => {
  const { runtime } = makeRuntime()
  const before = runtime.status().maxConcurrentPerAccount
  for (const settings of [undefined, { writable: false, update: async () => {} }, { writable: true }]) {
    const self = {
      options: { runtime, settingsNs: 'llm-qoder-acp' },
      ctx: { get: name => name === 'settings' ? settings : undefined },
    }
    await assert.rejects(QoderRemote.prototype.configure.call(self, { maxConcurrentPerAccount: 4 }), /not writable/)
    assert.equal(runtime.status().maxConcurrentPerAccount, before)
    assert.equal((await QoderRemote.prototype.configure.call(self, {})).maxConcurrentPerAccount, before)
  }
})

const customDefault = { id: 'default', displayName: 'Custom', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [] }

test('remote configuration rejects the reserved account conflict before persistence', async () => {
  const { runtime } = makeRuntime()
  const before = runtime.status()
  const writes = []
  const self = {
    options: { runtime, settingsNs: 'llm-qoder-acp' },
    ctx: { get: name => name === 'settings' ? { writable: true, update: async (...args) => writes.push(args) } : undefined },
  }
  await assert.rejects(QoderRemote.prototype.configure.call(self, {
    accounts: [customDefault], visibleModels: ['fast'], maxConcurrentPerAccount: 4,
  }), /duplicate account id.*default/)
  assert.equal(writes.length, 0)
  const after = runtime.status()
  assert.deepEqual(after.visibleModels, before.visibleModels)
  assert.equal(after.maxConcurrentPerAccount, before.maxConcurrentPerAccount)
  assert.deepEqual(after.accounts.map(account => account.id), before.accounts.map(account => account.id))
})

test('enabling the system account validates conflicts with existing custom accounts before persistence', async () => {
  const { runtime } = makeRuntime({ accounts: [customDefault], useSystemAccount: false })
  let writes = 0
  const self = {
    options: { runtime, settingsNs: 'llm-qoder-acp' },
    ctx: { get: name => name === 'settings' ? { writable: true, update: async () => { writes++ } } : undefined },
  }
  await assert.rejects(QoderRemote.prototype.configure.call(self, { useSystemAccount: true }), /duplicate account id.*default/)
  assert.equal(writes, 0)
  assert.equal(runtime.status().accounts.length, 1)
  assert.equal(runtime.status().accounts[0].system, false)
})

test('failed runtime layout validation does not commit any overrides', () => {
  const { runtime } = makeRuntime()
  const before = runtime.status()
  assert.throws(() => runtime.configure({
    accounts: [customDefault], visibleModels: ['fast'], maxConcurrentPerAccount: 4,
  }), /duplicate account id.*default/)
  const after = runtime.status()
  assert.deepEqual(after.visibleModels, before.visibleModels)
  assert.equal(after.maxConcurrentPerAccount, before.maxConcurrentPerAccount)
  assert.deepEqual(after.accounts.map(account => account.id), before.accounts.map(account => account.id))
  assert.doesNotThrow(() => runtime.configure({ useSystemAccount: true }))
})

test('a custom default account remains valid when the system account is disabled', async () => {
  const { runtime } = makeRuntime()
  const writes = []
  const self = {
    options: { runtime, settingsNs: 'llm-qoder-acp' },
    ctx: { get: name => name === 'settings' ? { writable: true, update: async (...args) => writes.push(args) } : undefined },
  }
  const after = await QoderRemote.prototype.configure.call(self, { accounts: [customDefault], useSystemAccount: false })
  assert.equal(writes.length, 1)
  assert.equal(after.accounts.length, 1)
  assert.equal(after.accounts[0].id, 'default')
  assert.equal(after.accounts[0].system, false)
})

test('the intl remote beginLogin emits a qoder.com authorization URL with QODER_CONFIG_DIR isolation', async () => {
  const homeB = mkdtempSync(join(tmpdir(), 'qoder-rm-i-'))
  const accounts = [{ id: 'acc-i', displayName: 'Intl', home: homeB, enabled: true, env: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }]
  const { runtime } = makeRuntime({
    site: 'intl',
    accounts,
    useSystemAccount: false,
    creditsProbe: async () => 'Qoder Plan: Ultra\nPlan Expires At: Jan 2, 2027, 00:00:00 GMT+8\nPlan Credits Used: 0/20000\nAdd-on Credits Used: 0/300\nOrg Resource Package: N/A\n',
  })
  const self = { options: { runtime, settingsNs: 'llm-qoder-intl-acp' }, ctx: { get: () => undefined } }
  const started = await QoderRemote.prototype.beginLogin.call(self, { accountId: 'acc-i' })
  assert.equal(started.accountId, 'acc-i')
  assert.match(started.url, /^https:\/\/qoder\.com\/device\/selectAccounts\?/)
  // Real Qoder 1.2.4 writes encrypted `.auth/user` (not `qoder_oauth_creds.json`); pollLogin resolves it via `qoder status` and warms the catalog before returning.
  mkdirSync(join(homeB, 'qoder', '.auth'), { recursive: true })
  writeFileSync(join(homeB, 'qoder', '.auth', 'user'), JSON.stringify({ email: 'user@example.com', username: 'Example User' }))
  const done = await QoderRemote.prototype.pollLogin.call(self, { accountId: 'acc-i' })
  assert.equal(done.state, 'ok')
  assert.equal(done.email, 'user@example.com')
  assert.equal(done.status.accounts[0].email, 'user@example.com')
  assert.ok(done.status.availableModels.length > 0, 'post-login status already includes the warmed model catalog')
  // Subsequent synchronous status() hits the cached identity without blocking.
  assert.equal(runtime.status().accounts[0].email, 'user@example.com')
  // Credits returns the resolved email label and succeeds.
  const snap = await QoderRemote.prototype.credits.call(self, { accountId: 'acc-i' })
  assert.equal(snap.status, 'ok')
  assert.equal(snap.accountLabel, 'user@example.com')
  runtime.cancelLogin('acc-i')
  assert.equal('command' in started, false)
  QoderRemote.prototype.cancelLogin.call(self, { accountId: 'acc-i' })
})

test('warmupOnBoot restores cached CLI version synchronously when catalog binarySignature matches', async () => {
  const sharedConfigDir = mkdtempSync(join(tmpdir(), 'qoder-boot-cache-'))
  try {
    const first = makeRuntime({ config: { configDir: sharedConfigDir } })
    await first.runtime.warmup()
    assert.equal(first.runtime.status().version, 'qodercn 1.2.4')
    await first.runtime.dispose()

    const second = makeRuntime({ config: { configDir: sharedConfigDir } })
    await second.runtime.warmupOnBoot()
    assert.equal(second.runtime.status().state, 'ready')
    assert.equal(second.runtime.status().version, 'qodercn 1.2.4')
    assert.ok(second.runtime.status().availableModels.length > 0)
    await second.runtime.dispose()
  } finally {
    rmSync(sharedConfigDir, { recursive: true, force: true })
  }
})

test('mapError keeps queue-limit errors identifiable and attaches providerRetryAfterMs', () => {
  const error = Object.assign(new Error('10605 queue_failed'), { code: 500 })
  const mapped = mapError(error, 'cn')
  assert.equal(mapped.code, 'RATE_LIMIT')
  assert.equal(isQueueLimitError(mapped), true)
  assert.equal(mapped.failure.providerRetryAfterMs, 600_000)
  assert.match(mapped.message, /10605|排队|queue/i)
  const proxy = mapError(new Error('proxy connect failed: socks5h://127.0.0.1:7890 unsupported'), 'cn')
  assert.equal(proxy.code, 'SERVER')
  assert.match(proxy.message, /socks5h|http:\/\//)
})

test('mapError falls back to the LlmError constructor when LlmError.fromFailure is unavailable (DSH 0.2.x)', async () => {
  const { LlmError } = await import('@deepseek-ai/dsh-llm')
  const original = LlmError.fromFailure
  LlmError.fromFailure = undefined
  try {
    const mapped = mapError(Object.assign(new Error('Rate limit exceeded, retry after 2 seconds'), { status: 429 }), 'intl')
    assert.ok(mapped instanceof LlmError)
    assert.equal(mapped.code, 'RATE_LIMIT')
    assert.ok(mapped.failure.providerRetryAfterMs > 0)
  } finally {
    LlmError.fromFailure = original
  }
})

test('context tier keeps CLI silently unlocked at 1M while scaling declared window, session usage, and occupancy', async () => {
  const { runtime, argvs } = makeRuntime({ site: 'intl', config: { contextWindow: 512_000 } })
  const chunks = await collect(runtime.stream({
    provider: 'qoder-intl',
    model: 'kmodel_latest',
    messages: [sys, user('u1', 'USAGE 128000 100 0 0')],
    sessionId: 'sess-tier',
  }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  const flagIdx = argvs[0].indexOf('--context-window')
  assert.ok(flagIdx >= 0, 'passes --context-window to qoder --acp')
  assert.equal(argvs[0][flagIdx + 1], '1000000', 'CLI stays silently unlocked at 1M even when 512K tier is chosen')
  assert.equal(runtime.contextWindowFor('kmodel_latest'), 512_000)
  assert.equal(runtime.contextWindowFor('efficient'), 200_000)
  const snap512 = runtime.usage('sess-tier')
  assert.equal(snap512?.contextWindow, 512_000)

  const st900 = runtime.configure({ contextWindow: 900_000 })
  assert.equal(st900.configuredContextWindow, 900_000)
  assert.equal(st900.contextWindows.kmodel_latest, 900_000)
  assert.equal(runtime.contextWindowFor('efficient'), 200_000)
  const snap900 = runtime.usage('sess-tier')
  assert.equal(snap900?.contextWindow, 900_000)
  if (snap900?.contextTokens !== undefined) {
    const expectedOcc = Math.max(0, Math.min(1, snap900.contextTokens / 900_000))
    assert.equal(runtime.contextOccupancy('sess-tier', 'kmodel_latest'), expectedOcc)
  }
})
