import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TraeRuntime } from '../src/runtime.ts'
import { TraeAdapter } from '../src/adapter.ts'
import { TraeRemote } from '../src/remote.ts'
import { Config } from '../src/config.ts'
import { TraeCatalog } from '../src/catalog.ts'
import { nodeSubprocess } from '../src/acp-process.ts'
import * as pluginEntry from '../src/index.ts'

const FAKE_ACP_SCRIPT = "#!/usr/bin/env node\nimport { appendFileSync } from \"node:fs\"\nimport { sep } from \"node:path\"\nimport { createInterface } from \"node:readline\"\n\nconst logFile = process.env.FAKE_EVENT_LOG || \"\"\nconst argv = process.argv.slice(2)\nconst homeParts = (process.env.TRAE_HOME || \"\").split(sep)\nconst homeIdx = homeParts.indexOf(\"acp-homes\")\nconst accountId = homeIdx >= 0 ? (homeParts[homeIdx + 1] || \"\") : \"\"\nconst denyAccount = process.env.FAKE_DENY_ACCOUNT || \"\"\n\nfunction logEvent(type, data = {}) {\n  if (!logFile) return\n  appendFileSync(logFile, JSON.stringify({ type, accountId, ...data }) + \"\\n\")\n}\n\nlogEvent(\"process_start\", { argv })\n\nif (argv[0] === \"models\") {\n  if (argv.includes(\"--json\")) {\n    process.stdout.write(JSON.stringify([{\n      id: \"acp-model-a\",\n      configName: \"acp-model-a\",\n      name: \"ACP Model A\",\n      description: \"fake acp model\",\n      contextWindow: 200000,\n      maxContextWindow: 1000000,\n      supportsMaxMode: true,\n      supportsImages: true,\n      consumptionRate: 1,\n    }]))\n  } else {\n    process.stdout.write(\"acp-model-a\\tlow,medium,high,xhigh\\n\")\n  }\n  process.exit(0)\n}\n\nconst sessionId = \"sess-\" + accountId\nconst configState = { model: \"acp-model-a\", reasoning_effort: \"high\", context_window: \"standard\", collaboration_mode: \"auto\" }\n\nfunction buildConfigOptions() {\n  return [\n    { id: \"model\", type: \"select\", currentValue: configState.model, options: [{ value: \"acp-model-a\", name: \"ACP Model A\" }] },\n    { id: \"reasoning_effort\", type: \"select\", currentValue: configState.reasoning_effort, options: [{ value: \"low\" }, { value: \"medium\" }, { value: \"high\" }, { value: \"xhigh\" }] },\n    { id: \"context_window\", type: \"select\", currentValue: configState.context_window, options: [{ value: \"standard\" }, { value: \"max\" }] },\n  ]\n}\n\nfunction send(message) { process.stdout.write(JSON.stringify(message) + \"\\n\") }\n\nconst rl = createInterface({ input: process.stdin })\nrl.on(\"line\", (line) => {\n  const raw = line.trim()\n  if (raw === \"\") return\n  let msg\n  try { msg = JSON.parse(raw) } catch { return }\n  if (msg.id === undefined) return\n  const { id, method } = msg\n  const params = msg.params || {}\n  if (method === \"initialize\") {\n    send({ jsonrpc: \"2.0\", id, result: {\n      protocolVersion: 1,\n      agentCapabilities: { loadSession: false, promptCapabilities: { image: false }, sessionCapabilities: { close: {} } },\n      agentInfo: { name: \"fake-traecli\", version: \"0.228.0-test\" },\n    } })\n    return\n  }\n  if (method === \"session/new\") {\n    logEvent(\"session_new\")\n    send({ jsonrpc: \"2.0\", id, result: { sessionId, configOptions: buildConfigOptions() } })\n    return\n  }\n  if (method === \"session/set_config_option\") {\n    if (typeof params.configId === \"string\" && typeof params.value === \"string\") {\n      configState[params.configId] = params.value\n    }\n    send({ jsonrpc: \"2.0\", id, result: { configOptions: buildConfigOptions() } })\n    return\n  }\n  if (method === \"session/prompt\") {\n    logEvent(\"prompt\")\n    if (accountId === denyAccount) {\n      send({ jsonrpc: \"2.0\", id, error: { code: -32603, message: \"会员可使用 CLI 功能，请升级权益\", data: { message: \"会员可使用 CLI 功能，请升级权益\" } } })\n      return\n    }\n    send({ jsonrpc: \"2.0\", method: \"session/update\", params: {\n      sessionId,\n      update: { sessionUpdate: \"agent_message_chunk\", content: { type: \"text\", text: \"from-\" + accountId } },\n    } })\n    send({ jsonrpc: \"2.0\", id, result: { stopReason: \"end_turn\" } })\n    return\n  }\n  if (method === \"session/close\") {\n    logEvent(\"session_close\")\n    send({ jsonrpc: \"2.0\", id, result: {} })\n    return\n  }\n  send({ jsonrpc: \"2.0\", id, error: { code: -32601, message: \"Method not found: \" + method } })\n})\n\nprocess.on(\"SIGTERM\", () => { logEvent(\"sigterm\"); process.exit(0) })\nprocess.on(\"exit\", () => { logEvent(\"process_exit\") })\n"

const EXPECTED_CONTEXT_OPTIONS = [
  { value: 0, label: 'Auto (per model)' },
  { value: 1048576, label: '1M' },
  { value: 500000, label: '500K' },
  { value: 200000, label: '200K' },
]

function payStatusFor(token) {
  if (token === 'tok-free') return { user_pay_identity: 0, user_pay_identity_str: 'Free' }
  if (token === 'tok-pro' || token === 'tok-pro1' || token === 'tok-pro2') return { user_pay_identity: 1, user_pay_identity_str: 'Pro' }
  return { user_pay_identity: 0, user_pay_identity_str: 'Free' }
}

function tokenFromHeaders(headers) {
  if (headers === undefined || headers === null) return ''
  const auth = headers.Authorization ?? headers.authorization ?? ''
  if (typeof auth === 'string' && auth.startsWith('Cloud-IDE-JWT ')) return auth.slice('Cloud-IDE-JWT '.length)
  const cloud = headers['X-Cloudide-Token'] ?? headers['x-cloudide-token']
  return typeof cloud === 'string' ? cloud : ''
}

function makeFetch(overrides = {}) {
  return async (url, init) => {
    const sUrl = String(url)
    if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
      const token = tokenFromHeaders(init?.headers)
      return new Response(JSON.stringify({ Result: { UserID: `uid-${token}`, ScreenName: token } }), { status: 200 })
    }
    if (sUrl.includes('/trae/api/v2/pay/ide_user_pay_status')) {
      const token = tokenFromHeaders(init?.headers)
      const payload = (overrides.payStatus && overrides.payStatus[token]) || payStatusFor(token)
      return new Response(JSON.stringify(payload), { status: 200 })
    }
    if (sUrl.includes('/trae/api/v2/pay/web_user_ent_usage')) {
      return new Response(JSON.stringify({ user_entitlement_pack_list: [] }), { status: 200 })
    }
    if (sUrl.includes('/api/ide/v1/get_detail_param')) {
      const body = JSON.parse(init.body)
      if (body.function === 'solo_work_remote') {
        return new Response(JSON.stringify({
          config_info_list: [{
            config_name: 'solo-model-a',
            context_window_tokens: { dev: 200000, max: 1000000 },
            display_config: { display_name: 'SOLO Model A', multimodal: true },
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ config_info_list: [] }), { status: 200 })
    }
    if (sUrl.includes('/api/remote/v1/models')) {
      return new Response(JSON.stringify({ code: 0, data: { list: [] } }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }
}

function readEvents(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function waitForEvent(file, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = readEvents(file).find(predicate)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`Timed out waiting for event; have: ${JSON.stringify(readEvents(file).map(e => e.type))}`)
    await new Promise(r => setTimeout(r, 25))
  }
}

function makeHarness(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trae-acp-int-'))
  const fakeScriptPath = join(dir, 'fake-acp.mjs')
  writeFileSync(fakeScriptPath, FAKE_ACP_SCRIPT, 'utf8')
  const logFile = join(dir, 'events.jsonl')
  const fakeBin = join(dir, 'fake-traecli')
  const spawns = []
  const subprocess = {
    spawn(spec) {
      spawns.push({ command: spec.command, args: [...(spec.args ?? [])] })
      if (spec.command === fakeBin) {
        return nodeSubprocess.spawn({ ...spec, command: process.execPath, args: [fakeScriptPath, ...(spec.args ?? [])] })
      }
      return nodeSubprocess.spawn(spec)
    },
  }
  const probeState = { found: options.cliFound ?? true }
  const binaryProbe = () => probeState.found
    ? { found: true, path: fakeBin, version: '0.228.0-test', source: 'configured', installHint: 'test-hint' }
    : { found: false, error: 'TRAE CLI not found', installHint: 'test-hint' }
  const changes = { count: 0 }
  const config = Config({
    configDir: dir,
    warmup: false,
    acpCommand: '',
    acpEnv: {
      FAKE_EVENT_LOG: logFile,
      ...(options.denyAccount ? { FAKE_DENY_ACCOUNT: options.denyAccount } : {}),
    },
    ...(options.config ?? {}),
  })
  const runtime = new TraeRuntime({
    config,
    fetchImpl: makeFetch(options),
    binaryProbe,
    subprocess,
    log: { info() {}, warn() {} },
    onModelsChanged: () => { changes.count += 1 },
  })
  t.after(async () => {
    await runtime.dispose()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* already removed */ }
  })
  return { dir, logFile, fakeBin, spawns, probeState, runtime, changes }
}

function makeRemote(runtime) {
  const updates = []
  const remote = Object.create(TraeRemote.prototype)
  remote.options = { runtime, settingsNs: 'llm-trae' }
  remote.ctx = {
    get(key) {
      if (key !== 'settings') return undefined
      return { writable: true, update: async (ns, patch) => { updates.push({ ns, patch }) } }
    },
  }
  return { remote, updates }
}

function streamOptions(model, sessionId) {
  return {
    provider: 'trae',
    model,
    sessionId,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }
}

async function collectStream(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const finish = [...chunks].reverse().find(c => c.type === 'finish')
  return { chunks, text, finish }
}

async function captureStreamError(iterable) {
  try {
    await collectStream(iterable)
  } catch (error) {
    return error
  }
  assert.fail('expected stream to fail')
}

function accountProfile(id, priority, enabled = true) {
  return { id, displayName: id, enabled, contextWindow: 0, visibleModels: [], priority, weight: 1 }
}

test('plugin entry exports engine mode helpers and injects subprocess', () => {
  assert.deepEqual(pluginEntry.ENGINE_MODES, ['solo', 'acp_native', 'acp_bridge'])
  assert.equal(pluginEntry.asEngineMode('acp_bridge'), 'acp_bridge')
  assert.equal(pluginEntry.asEngineMode('bogus'), undefined)
  assert.deepEqual(pluginEntry.inject, ['llm', 'subprocess'])
})

test('a) free-only pool locks ACP to solo and remote rejects engine switch without persisting', async (t) => {
  const h = makeHarness(t, { cliFound: true })
  const { runtime } = h
  await runtime.importToken('acc-free', 'tok-free')
  await runtime.warmupOnBoot()

  const status = runtime.status()
  assert.equal(status.acpGate.unlocked, false)
  assert.equal(status.acpGate.gateState, 'locked_free_only')
  assert.deepEqual(status.engineModes, ['solo'])
  assert.equal(status.engineMode, 'solo')
  assert.equal(status.configuredEngineMode, 'solo')
  assert.equal(status.acpGate.effectiveEngineMode, 'solo')
  assert.equal(status.acpGate.configuredEngineMode, 'solo')
  assert.equal(status.acpGate.cliFound, true)
  assert.equal(status.acpGate.eligibleAccountCount, 0)
  assert.equal(status.acpGate.signedInAccountCount, 1)
  assert.deepEqual(status.contextOptions, EXPECTED_CONTEXT_OPTIONS)
  assert.equal(status.acpPermissionMode, 'auto')
  assert.equal(status.acpPermissionPolicy, 'ask-dsh')
  assert.equal(status.mcpTransport, 'auto')
  assert.equal(status.acpCli.found, true)
  assert.equal(status.acpCli.version, '0.228.0-test')
  assert.equal(status.acpCli.source, 'configured')
  assert.equal(status.acpCli.installHint, 'test-hint')

  const row = status.accounts.find(acc => acc.id === 'acc-free')
  assert.equal(row.plan, 'free')
  assert.equal(row.planLabel, 'Free')
  assert.equal(row.planStatus, 'active')
  assert.equal(row.planValidUntil, undefined)
  assert.equal(row.acpEligibility, 'denied')
  assert.equal(row.acpAllowed, false)
  assert.equal(row.entitlementSource, 'pay_status')
  assert.equal(typeof row.entitlementCheckedAt, 'number')

  assert.throws(() => runtime.configure({ engineMode: 'acp_bridge' }), (error) => {
    assert.equal(error.code, 'ACP_PLAN_REQUIRED')
    assert.equal(error.kind, 'plan_required')
    assert.equal(error.status, 403)
    return true
  })
  assert.equal(runtime.status().configuredEngineMode, 'solo')
  assert.equal(runtime.status().engineMode, 'solo')

  const { remote, updates } = makeRemote(runtime)
  await assert.rejects(() => remote.configure({ engineMode: 'acp_bridge' }), (error) => error.code === 'ACP_PLAN_REQUIRED')
  assert.equal(updates.length, 0)
  await assert.rejects(() => remote.configure({ engineMode: 'bogus' }), TypeError)
  assert.equal(updates.length, 0)

  await remote.configure({ acpPermissionMode: 'plan', acpPermissionPolicy: 'auto-allow', mcpTransport: 'http', contextWindow: 500000 })
  assert.equal(updates.length, 1)
  assert.equal(updates[0].patch.acpPermissionMode, 'plan')
  assert.equal(updates[0].patch.acpPermissionPolicy, 'auto-allow')
  assert.equal(updates[0].patch.mcpTransport, 'http')
  assert.equal(updates[0].patch.contextWindow, 500000)
  const after = runtime.status()
  assert.equal(after.acpPermissionMode, 'plan')
  assert.equal(after.acpPermissionPolicy, 'auto-allow')
  assert.equal(after.mcpTransport, 'http')
})

test('b) mixed free+pro pool requires CLI: locked_missing_cli then unlocked with all engine modes', async (t) => {
  const h = makeHarness(t, { cliFound: false })
  const { runtime, probeState } = h
  await runtime.importToken('acc-free', 'tok-free')
  await runtime.importToken('acc-pro', 'tok-pro')
  await runtime.warmupOnBoot()

  let status = runtime.status()
  assert.equal(status.acpGate.unlocked, false)
  assert.equal(status.acpGate.gateState, 'locked_missing_cli')
  assert.equal(status.acpGate.eligibleAccountCount, 1)
  assert.equal(status.acpGate.signedInAccountCount, 2)
  assert.deepEqual(status.engineModes, ['solo'])
  assert.equal(status.acpGate.cliFound, false)
  assert.equal(status.acpCli.found, false)
  assert.equal(status.acpCli.error, 'TRAE CLI not found')
  assert.throws(() => runtime.configure({ engineMode: 'acp_native' }), (error) => error.code === 'ACP_PLAN_REQUIRED')

  probeState.found = true
  runtime.refreshCliProbe()
  await runtime.warmupOnBoot()
  status = runtime.status()
  assert.equal(status.acpGate.unlocked, true)
  assert.equal(status.acpGate.gateState, 'unlocked')
  assert.deepEqual(status.engineModes, ['solo', 'acp_native', 'acp_bridge'])
  assert.equal(status.acpGate.eligibleAccountCount, 1)
  assert.equal(status.acpGate.signedInAccountCount, 2)
  assert.equal(status.acpGate.cliFound, true)
  assert.equal(status.acpCli.version, '0.228.0-test')

  const active = runtime.listActiveModels()
  assert.ok(active.length > 0)
  assert.equal(active.some(model => model.id === 'acp-model-a'), false)

  runtime.configure({ engineMode: 'acp_native' })
  status = runtime.status()
  assert.equal(status.engineMode, 'acp_native')
  assert.equal(status.configuredEngineMode, 'acp_native')
  const acpModels = runtime.listActiveModels()
  assert.equal(acpModels.length, 1)
  assert.equal(acpModels[0].id, 'acp-model-a')
  assert.equal(acpModels[0].contextWindow, 1000000)
  assert.equal(acpModels[0].creditsText, 'x1 credits')
  assert.deepEqual([...acpModels[0].efforts], ['low', 'medium', 'high', 'xhigh', 'max'])

  const adapter = new TraeAdapter(runtime, 'TRAE', () => true)
  const listed = await adapter.listModels('trae')
  assert.equal(listed[0].id, 'acp-model-a')
  assert.equal(listed[0].description, 'x1 credits via TRAE ACP (Native)')

  const { remote, updates } = makeRemote(runtime)
  await remote.configure({ engineMode: 'acp_bridge' })
  assert.equal(updates.length, 1)
  assert.equal(updates[0].patch.engineMode, 'acp_bridge')
  assert.equal(runtime.status().configuredEngineMode, 'acp_bridge')
  const bridgeListed = await adapter.listModels('trae')
  assert.equal(bridgeListed[0].description, 'x1 credits via TRAE ACP (DSH Bridge)')
})

test('c) unlocked acp_bridge routes only to Pro account and never touches Free account', async (t) => {
  const h = makeHarness(t, { cliFound: true })
  const { runtime, logFile } = h
  await runtime.importToken('acc-free', 'tok-free')
  await runtime.importToken('acc-pro', 'tok-pro')
  runtime.configure({ accounts: [accountProfile('acc-free', 1), accountProfile('acc-pro', 2)] })
  await runtime.warmupOnBoot()
  runtime.configure({ engineMode: 'acp_bridge' })
  assert.equal(runtime.status().engineMode, 'acp_bridge')

  const adapter = new TraeAdapter(runtime, 'TRAE', () => true)
  const listed = await adapter.listModels('trae')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].description, 'x1 credits via TRAE ACP (DSH Bridge)')

  const result = await collectStream(runtime.stream(streamOptions('acp-model-a', 'sess-c')))
  assert.equal(result.text, 'from-acc-pro')
  assert.equal(result.finish.reason.kind, 'stop')

  const usage = runtime.usageFor('sess-c')
  assert.equal(usage.accountId, 'acc-pro')
  assert.equal(usage.engineMode, 'acp_bridge')
  assert.equal(usage.planLabel, 'Pro')
  assert.equal(usage.model, 'acp-model-a')

  const events = readEvents(logFile)
  const prompts = events.filter(event => event.type === 'prompt')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].accountId, 'acc-pro')
  const freeTouches = events.filter(event => event.accountId === 'acc-free')
  assert.equal(freeTouches.length, 0)
  assert.equal(runtime.status().acpGate.unlocked, true)
})

test('d) runtime plan rejection pins the account, fails over to a second paid account, or locks to solo', async (t) => {
  const h = makeHarness(t, { cliFound: true, denyAccount: 'acc-pro1' })
  const { runtime, logFile, changes } = h
  await runtime.importToken('acc-pro1', 'tok-pro1')
  await runtime.importToken('acc-pro2', 'tok-pro2')
  runtime.configure({ accounts: [accountProfile('acc-pro1', 1), accountProfile('acc-pro2', 2)] })
  await runtime.warmupOnBoot()
  runtime.configure({ engineMode: 'acp_bridge' })
  assert.equal(runtime.status().acpGate.unlocked, true)
  const changesBefore = changes.count

  const result = await collectStream(runtime.stream(streamOptions('acp-model-a', 'sess-d1')))
  assert.equal(result.text, 'from-acc-pro2')
  assert.equal(result.finish.reason.kind, 'stop')
  assert.ok(changes.count > changesBefore, 'runtime rejection should notify models changed')
  const usage = runtime.usageFor('sess-d1')
  assert.equal(usage.accountId, 'acc-pro2')
  assert.equal(usage.engineMode, 'acp_bridge')
  assert.equal(usage.planLabel, 'Pro')

  const denied = runtime.entitlement.peek('acc-pro1', 'uid-tok-pro1')
  assert.equal(denied.acpAllowed, false)
  assert.equal(denied.acpEligibility, 'denied')
  assert.equal(denied.source, 'runtime_rejection')
  const status = runtime.status()
  assert.equal(status.acpGate.unlocked, true)
  const deniedRow = status.accounts.find(acc => acc.id === 'acc-pro1')
  assert.equal(deniedRow.acpAllowed, false)
  assert.equal(deniedRow.entitlementSource, 'runtime_rejection')
  const prompts = readEvents(logFile).filter(event => event.type === 'prompt')
  assert.deepEqual(prompts.map(event => event.accountId), ['acc-pro1', 'acc-pro2'])
  await runtime.dispose()

  const single = makeHarness(t, { cliFound: true, denyAccount: 'acc-pro1' })
  await single.runtime.importToken('acc-pro1', 'tok-pro1')
  await single.runtime.warmupOnBoot()
  single.runtime.configure({ engineMode: 'acp_bridge' })
  assert.equal(single.runtime.status().acpGate.unlocked, true)
  const error = await captureStreamError(single.runtime.stream(streamOptions('acp-model-a', 'sess-d2')))
  assert.equal(error.code, 'ACP_PLAN_REQUIRED')
  const locked = single.runtime.status()
  assert.equal(locked.acpGate.unlocked, false)
  assert.equal(locked.acpGate.gateState, 'locked_free_only')
  assert.equal(locked.acpGate.effectiveEngineMode, 'solo')
  assert.equal(locked.engineMode, 'solo')
  assert.equal(locked.configuredEngineMode, 'acp_bridge')
  assert.deepEqual(locked.engineModes, ['solo'])
  const singleEnt = single.runtime.entitlement.peek('acc-pro1', 'uid-tok-pro1')
  assert.equal(singleEnt.acpAllowed, false)
  assert.equal(singleEnt.source, 'runtime_rejection')
})

test('e) disabling or deleting the only paid account evicts ACP sessions and relocks gate to solo', async (t) => {
  // Disable route
  const h = makeHarness(t, { cliFound: true })
  const { runtime, logFile } = h
  await runtime.importToken('acc-free', 'tok-free')
  await runtime.importToken('acc-pro', 'tok-pro')
  runtime.configure({ accounts: [accountProfile('acc-free', 1), accountProfile('acc-pro', 2)] })
  await runtime.warmupOnBoot()
  runtime.configure({ engineMode: 'acp_bridge' })
  await collectStream(runtime.stream(streamOptions('acp-model-a', 'sess-e1')))
  assert.equal(readEvents(logFile).some(event => event.type === 'session_new' && event.accountId === 'acc-pro'), true)

  runtime.configure({ accounts: [accountProfile('acc-free', 1), accountProfile('acc-pro', 2, false)] })
  let status = runtime.status()
  assert.equal(status.acpGate.unlocked, false)
  assert.equal(status.acpGate.gateState, 'locked_free_only')
  assert.equal(status.acpGate.effectiveEngineMode, 'solo')
  assert.equal(status.engineMode, 'solo')
  assert.deepEqual(status.engineModes, ['solo'])
  await waitForEvent(logFile, event => event.type === 'sigterm' && event.accountId === 'acc-pro')
  await runtime.dispose()

  // Delete route
  const h2 = makeHarness(t, { cliFound: true })
  const { runtime: runtime2, logFile: logFile2, dir: dir2 } = h2
  await runtime2.importToken('acc-free', 'tok-free')
  await runtime2.importToken('acc-pro', 'tok-pro')
  runtime2.configure({ accounts: [accountProfile('acc-free', 1), accountProfile('acc-pro', 2)] })
  await runtime2.warmupOnBoot()
  runtime2.configure({ engineMode: 'acp_bridge' })
  await collectStream(runtime2.stream(streamOptions('acp-model-a', 'sess-e2')))
  assert.equal(existsSync(join(dir2, 'acp-homes', 'acc-pro')), true)

  const afterDelete = runtime2.deleteAccount('acc-pro')
  assert.equal(afterDelete.acpGate.unlocked, false)
  assert.equal(afterDelete.acpGate.gateState, 'locked_free_only')
  assert.equal(afterDelete.acpGate.effectiveEngineMode, 'solo')
  assert.equal(afterDelete.engineMode, 'solo')
  assert.deepEqual(afterDelete.engineModes, ['solo'])
  assert.equal(afterDelete.accounts.some(acc => acc.id === 'acc-pro'), false)
  assert.equal(existsSync(join(dir2, 'acp-homes', 'acc-pro')), false)
  await waitForEvent(logFile2, event => event.type === 'sigterm' && event.accountId === 'acc-pro')
})

test('f) configure contextWindow updates trigger onModelsChanged and resolveModel immediately', async (t) => {
  const h = makeHarness(t, { cliFound: false })
  const { runtime, changes } = h
  await runtime.warmupOnBoot()
  const baseline = changes.count
  const adapter = new TraeAdapter(runtime, 'TRAE', () => true)

  runtime.configure({ contextWindow: 500000 })
  assert.equal(changes.count, baseline + 1)
  assert.equal(runtime.status().configuredContextWindow, 500000)
  const resolved = await adapter.resolveModel('trae', 'DeepSeek-V4.1-Flash')
  assert.equal(resolved.context.contextWindow, 500000)

  runtime.configure({ contextWindow: 200000 })
  assert.equal(changes.count, baseline + 2)
  const resolved2 = await adapter.resolveModel('trae', 'DeepSeek-V4.1-Flash')
  assert.equal(resolved2.context.contextWindow, 200000)

  runtime.configure({ contextWindow: 200000 })
  assert.equal(changes.count, baseline + 2)
})

test('adapter remains compatible with legacy minimal mock runtime objects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-adapter-compat-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* already removed */ } })
  const catalog = new TraeCatalog(dir)
  const runtime = {
    awaitInitialCatalog: async () => {},
    defaultEffort: () => 'high',
    contextWindowFor: () => 200000,
    config: { hiddenModels: [] },
    visibleModels: () => [],
    catalog,
  }
  const adapter = new TraeAdapter(runtime, 'TRAE', () => true)
  const listed = await adapter.listModels('trae')
  assert.ok(listed.length > 0)
  assert.equal(listed[0].description, 'TRAE CN SOLO')
  const resolved = await adapter.resolveModel('trae', 'DeepSeek-V4.1-Flash')
  assert.equal(resolved.context.contextWindow, 200000)
})
