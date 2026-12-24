#!/usr/bin/env node
// Real-machine acceptance probe for the Qoder provider (manual; not part of
// `npm test` — it talks to the real qodercn / qoder CLIs and spends credits
// when signed in).
//
// For each detected realm binary it runs:
//   1. six-layer `--acp` launch + `initialize` capability check;
//   2. `session/new` with an HTTP MCP server pointing at the plugin's own
//      loopback bridge (a signed-out CLI answers -32000 Authentication
//      required, which is mapped and reported with the login command);
//   3. when signed in: model catalog fetch, `model` / `reasoning_effort` switch
//      with read-back, and a full prompt round trip that calls the bridge tool
//      over Streamable HTTP.
//
// Usage:
//   node tests/probe-real-qoder.mjs [--prompt "..."] [--model auto] [--effort high]
//   node tests/probe-real-qoder.mjs --site cn      # only qodercn
//   node tests/probe-real-qoder.mjs --site intl    # only qoder
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpProcess } from '../lib/acp-process.js'
import { classifyQoderError, cleanProviderMessage } from '../lib/failure.js'
import { bridgeSystemPrompt, toolPrefix } from '../lib/history.js'
import { McpBridge } from '../lib/mcp-bridge.js'
import { childEnvironment, readCliAccountIdentity, readLocalAccountIdentity, readVersion, resolveQoderBinary } from '../lib/preflight.js'
import { siteProfile } from '../lib/site.js'
import { extractUsageFromPromptResult, removeWorkspaceTranscriptDirs } from '../lib/usage.js'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : fallback
}
const MODEL = flag('--model', '')
const EFFORT = flag('--effort', 'high')
const SITE_FILTER = flag('--site', '')
const PROMPT = flag('--prompt', 'Call the echo_probe tool with message "QODER_PROBE_OK", then reply with exactly: QODER_OK')
const SERVER_NAME = 'dsh_probe0000000001'
const TOOL_NAME = 'echo_probe'

function buildArgv(binary) {
  return [
    binary,
    '--acp',
    '--strict-mcp-config',
    '--allowed-mcp-server-names', SERVER_NAME,
    '--setting-sources', 'local',
    '--disable-builtin-skills',
    '--settings', JSON.stringify({ autoMemoryEnabled: false, autoMemoryUserScopeEnabled: false, mcp: { lazyLoad: false } }),
    '--allowed-tools', `mcp__${SERVER_NAME}__*`,
    '--system-prompt', bridgeSystemPrompt(toolPrefix(SERVER_NAME)),
    '--tools', '',
  ]
}

function spawner(argv, cwd, env) {
  const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited: new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal }))),
    terminate: () => child.kill(),
    kill: () => child.kill('SIGKILL'),
    stderrTail: () => stderr,
  }
}

function runCommand(argv, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && error.code === undefined) {
        reject(error)
        return
      }
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

function configValue(options, id) {
  const list = Array.isArray(options) ? options : []
  const option = list.find((entry) => entry && entry.id === id)
  return option ? option.currentValue : undefined
}

const bridge = new McpBridge({
  listTools: () => [{
    name: TOOL_NAME,
    description: 'Probe echo tool: returns the message verbatim.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  }],
  callTool: async (request) => ({
    content: [{ type: 'text', text: `echo:${String(request.arguments.message ?? '')}` }],
  }),
}, { keepAliveMs: 5_000, log: () => {} })
await bridge.start()

let failures = 0

async function probeSite(site, binary) {
  const profile = siteProfile(site)
  const login = profile.loginCommandName
  console.log(`\n=== ${site} (${profile.provider}) — ${binary} ===`)
  const version = await readVersion(binary, runCommand)
  console.log('VERSION:', version || '(unknown)')
  const qoderConfigDir = join(homedir(), profile.defaultConfigSubdir)
  const localIdentity = readLocalAccountIdentity(qoderConfigDir, site)
  const cliIdentity = localIdentity.authMode === 'oauth' && localIdentity.email.length === 0
    ? (await readCliAccountIdentity(binary, runCommand)).identity
    : localIdentity
  console.log('LOCAL AUTH:', cliIdentity.authMode, cliIdentity.email || '(no email)', cliIdentity.expiresAt ? `expires ${cliIdentity.expiresAt}` : '')

  const tenant = `probe_${site}_${Date.now().toString(36)}`
  const secret = bridge.mountSession(tenant)
  const workspace = mkdtempSync(join(tmpdir(), `qoder-accept-${site}-`))
  const proc = new AcpProcess({
    argv: buildArgv(binary),
    cwd: workspace,
    spawn: spawner,
    clientVersion: '0.1.0',
    env: childEnvironment(site, {}),
    log: () => {},
  })

  const updates = []
  let toolCallCount = 0
  let session
  try {
    await proc.start(120_000)
    const init = proc.initializeResult ?? {}
    console.log('INIT ok:', {
      agent: init.agentInfo?.name,
      version: init.agentInfo?.version,
      authMethods: (init.authMethods ?? []).map((method) => method.id).join(',') || '(none)',
      httpMcp: init.agentCapabilities?.mcpCapabilities?.http === true,
      image: init.agentCapabilities?.promptCapabilities?.image === true,
      embeddedContext: init.agentCapabilities?.promptCapabilities?.embeddedContext === true,
      sessionCapabilities: init.agentCapabilities?.sessionCapabilities ?? {},
    })
    if (init.agentInfo === undefined) {
      console.log('INIT ERROR: agentInfo missing from initialize result')
      failures += 1
      return
    }

    const mcpServers = proc.supportsHttpMcp()
      ? [{ name: SERVER_NAME, type: 'http', url: `${bridge.url}/${tenant}`, headers: [{ name: 'Authorization', value: `Bearer ${secret}` }] }]
      : [{ name: SERVER_NAME, type: 'stdio', command: process.execPath, args: [new URL('../lib/mcp-stdio.js', import.meta.url).pathname, `${bridge.url}/${tenant}`], env: [{ name: 'DSH_MCP_SECRET', value: secret }] }]
    console.log('MCP transport:', mcpServers[0].type)

    try {
      session = await proc.newSession({ cwd: workspace, mcpServers }, {
        onUpdate: (update) => {
          const kind = update.sessionUpdate
          if (kind === 'tool_call') toolCallCount += 1
          if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
            updates.push({ kind, text: update.content?.text ?? '' })
          } else {
            updates.push({ kind })
          }
        },
        onPermission: (request) => {
          const meta = request.toolCall?._meta ?? {}
          const toolName = meta[profile.metaNamespace]?.toolName ?? meta[site === 'cn' ? 'qoder' : 'qodercn']?.toolName
          console.log('PERMISSION:', JSON.stringify({ toolName, title: request.toolCall?.title, options: request.options }).slice(0, 600))
          const allow = request.options.find((option) => option.kind === 'allow_once' || option.optionId === 'proceed_once')
          return allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
        },
      }, 120_000)
    } catch (error) {
      const failure = classifyQoderError(error, site)
      console.log('SESSION/NEW FAILED:', failure.code, '-', failure.message)
      if (failure.code === 'AUTH') {
        console.log(`AUTH mapping OK. Sign in first: ${login} login`)
      } else {
        failures += 1
      }
      return
    }

    console.log('SESSION:', session.sessionId)
    const models = session.models?.availableModels ?? []
    console.log('MODELS advertised:', models.length, models.map((entry) => entry.modelId ?? entry.id ?? entry.name).join(', '))
    const options = Array.isArray(session.configOptions) ? session.configOptions : []
    console.log('CONFIG options:', options.map((option) => `${option.id}=${String(option.currentValue)}`).join(', '))
    const modelCurrent = configValue(options, 'model')
    const effortCurrent = configValue(options, 'reasoning_effort')
    console.log('DEFAULTS: model=', modelCurrent, 'reasoning_effort=', effortCurrent ?? '(unsupported)')

    const targetModel = MODEL || (models.some((entry) => (entry.modelId ?? entry.id) === 'auto') ? 'auto' : undefined)
    if (targetModel && targetModel !== modelCurrent) {
      try {
        const after = await proc.setConfigOption(session.sessionId, 'model', targetModel)
        const readBack = configValue(after, 'model')
        console.log('SWITCH model:', modelCurrent, '->', targetModel, '| read-back:', readBack)
        if (readBack !== targetModel) {
          console.log('MODEL read-back mismatch; continuing with agent default')
        }
      } catch (error) {
        console.log('MODEL switch skipped:', cleanProviderMessage(error instanceof Error ? error.message : String(error)))
      }
    }
    if (effortCurrent !== undefined) {
      try {
        const after = await proc.setConfigOption(session.sessionId, 'reasoning_effort', EFFORT)
        const readBack = configValue(after, 'reasoning_effort')
        console.log('SWITCH reasoning_effort:', effortCurrent, '->', EFFORT, '| read-back:', readBack)
        if (readBack !== EFFORT) {
          console.log('EFFORT read-back mismatch; continuing with agent default')
        }
      } catch (error) {
        console.log('EFFORT switch skipped:', cleanProviderMessage(error instanceof Error ? error.message : String(error)))
      }
    }

    const t0 = Date.now()
    const result = await proc.prompt(session.sessionId, [{ type: 'text', text: PROMPT }], 300_000)
    const reply = updates.filter((update) => update.kind === 'agent_message_chunk').map((update) => update.text).join('')
    console.log('PROMPT stopReason:', result.stopReason, `(${Date.now() - t0}ms)`)
    console.log('REPLY:', JSON.stringify(reply))
    console.log('TOOL CALLS observed:', toolCallCount)
    try {
      const usage = extractUsageFromPromptResult(result)
      console.log('USAGE:', JSON.stringify(usage))
    } catch (error) {
      console.log('USAGE parse skipped:', error instanceof Error ? error.message : String(error))
    }
    if (result.stopReason !== 'end_turn') {
      const failure = classifyQoderError(result._meta?.error ?? `stopReason=${result.stopReason}`, site)
      console.log('PROMPT non-clean stop:', failure.code, '-', failure.message)
      failures += 1
    } else if (toolCallCount === 0) {
      console.log('WARN: the model answered without calling echo_probe (MCP tool round trip not exercised)')
    } else {
      console.log('MCP TOOL ROUND TRIP PASS')
    }
  } catch (error) {
    failures += 1
    console.log('PROBE ERROR:', error instanceof Error ? error.message : String(error))
  } finally {
    if (session !== undefined) await proc.closeSession(session.sessionId, 3_000).catch(() => {})
    await proc.retire(2_000, 2_000).catch(() => {})
    try { removeWorkspaceTranscriptDirs(qoderConfigDir, workspace) } catch { /* best effort */ }
    try { rmSync(workspace, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

try {
  const sites = SITE_FILTER === 'cn' ? ['cn'] : SITE_FILTER === 'intl' ? ['intl'] : ['cn', 'intl']
  let found = 0
  for (const site of sites) {
    const override = site === 'cn' ? process.env.QODER_PROBE_CN : process.env.QODER_PROBE_INTL
    let binary
    if (override && existsSync(override)) {
      binary = override
    } else {
      try { binary = resolveQoderBinary(site, '') } catch { binary = undefined }
    }
    if (binary === undefined) {
      console.log(`\n=== ${site}: CLI not found ===`)
      continue
    }
    found += 1
    await probeSite(site, binary)
  }
  console.log(`\nPROBE DONE: ${found} binary(ies) probed, failures=${failures}`)
  process.exitCode = failures === 0 ? 0 : 1
} finally {
  await bridge.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 200)
}
