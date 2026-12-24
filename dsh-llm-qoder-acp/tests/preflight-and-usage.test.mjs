// Lower-level unit tests: preflight (binary/env/identity/orphans) and usage tracking.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  accountAuthSignature,
  binarySignature,
  childEnvironment,
  createWorkspace,
  ensureLoopbackNoProxy,
  localCredsSignature,
  parseCliStatusIdentity,
  prepareConfigDir,
  prepareWorkspacesRoot,
  readCliAccountIdentity,
  readLocalAccountIdentity,
  readVersion,
  reapOrphanQoderProcesses,
  removeWorkspace,
  resolveConfigDir,
  resolveQoderBinary,
  resolveWindowsQoderArgv,
  validateAccountEnv,
} from '../lib/preflight.js'
import {
  TranscriptUsageTracker,
  compressWorkspacePathName,
  extractUsageFromPromptResult,
  promptContextTokens,
  removeProjectTranscriptDir,
  removeWorkspaceTranscriptDirs,
  resolveProjectTranscriptDir,
  resolveSessionTranscriptPath,
  toTokenUsage,
} from '../lib/usage.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'qoder-acp-shapes.json'), 'utf8'))

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'qoder-preflight-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
}

// ── resolveQoderBinary ────────────────────────────────────────────────────

test('resolveQoderBinary honours explicit paths and realm-specific search order', async () => {
  await withTemp(async (dir) => {
    const configured = join(dir, 'bin', 'qodercn')
    assert.equal(resolveQoderBinary('cn', configured, { exists: (p) => p === configured }), configured)
    assert.throws(() => resolveQoderBinary('intl', configured, { exists: () => false }), /configured Qoder binary not found/)
    assert.throws(() => resolveQoderBinary('cn', 'qodercn', { exists: () => true }), /absolute path/)

    // 1. Official installer entry shim under $HOME wins over PATH.
    const home = join(dir, 'home')
    const entryCn = join(home, '.qoder-cn', 'entry', 'qodercn')
    const pathDir = join(dir, 'path-bin')
    const pathQoder = join(pathDir, 'qoder')
    assert.equal(resolveQoderBinary('cn', '', {
      home,
      env: { PATH: pathDir },
      platform: 'darwin',
      exists: (p) => p === entryCn || p === pathQoder,
    }), entryCn)

    // 2. PATH is consulted after the entry shim.
    assert.equal(resolveQoderBinary('intl', '', {
      home,
      env: { PATH: `${pathDir}` },
      platform: 'darwin',
      exists: (p) => p === pathQoder,
    }), pathQoder)

    // 3. POSIX extras include /opt/homebrew/bin.
    const brew = '/opt/homebrew/bin/qodercn'
    assert.equal(resolveQoderBinary('cn', '', {
      home,
      env: { PATH: '' },
      platform: 'darwin',
      exists: (p) => p === brew,
    }), brew)

    // 4. intl prefers qoder over qodercli in the same directory.
    const pathCli = join(pathDir, 'qodercli')
    assert.equal(resolveQoderBinary('intl', '', {
      home,
      env: { PATH: pathDir },
      platform: 'darwin',
      exists: (p) => p === pathQoder || p === pathCli,
    }), pathQoder)

    // 5. Windows checks .cmd/.exe/.bat shims and %APPDATA%\npm.
    const candidates = []
    const winFound = resolveQoderBinary('cn', '', {
      home: 'C:\\Users\\tester',
      env: { PATH: 'C:\\tools' },
      platform: 'win32',
      exists: (p) => { candidates.push(p); return p.endsWith('qodercn.cmd') },
    })
    assert.ok(winFound.endsWith('qodercn.cmd'))
    assert.ok(candidates.some((p) => p.endsWith('qodercn.exe')))
    assert.ok(candidates.some((p) => p.endsWith('qodercn.bat')))

    assert.throws(() => resolveQoderBinary('cn', '', { home, env: { PATH: '' }, platform: 'darwin', exists: () => false }), (error) => {
      assert.ok(error.message.includes('@qodercn-ai/qoderclicn'))
      assert.ok(error.message.includes('浏览器授权链接'))
      return true
    })
  })
})

test('resolveWindowsQoderArgv unwraps npm .cmd shims and falls back to cmd.exe', () => {
  const program = 'C:\\Users\\tester\\AppData\\Roaming\\npm\\qodercn.cmd'
  const script = '@ECHO off\r\n"%~dp0\\node_modules\\@qodercn-ai\\qoderclicn\\bin\\qoder.js" %*\r\n'
  const target = 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@qodercn-ai\\qoderclicn\\bin\\qoder.js'
  const siblingNode = 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node.exe'
  const unwrapped = resolveWindowsQoderArgv([program, '--acp', '--tools', ''], {
    platform: 'win32',
    readFile: () => script,
    exists: (p) => p === target || p === siblingNode,
  })
  assert.deepEqual(unwrapped, [siblingNode, target, '--acp', '--tools', ''])

  const withoutSibling = resolveWindowsQoderArgv([program, '--acp'], {
    platform: 'win32',
    readFile: () => script,
    exists: (p) => p === target,
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
  })
  assert.deepEqual(withoutSibling, ['C:\\Program Files\\nodejs\\node.exe', target, '--acp'])

  const fallback = resolveWindowsQoderArgv([program, '--acp'], {
    platform: 'win32',
    readFile: () => '@echo off\r\n',
    exists: () => false,
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  })
  assert.deepEqual(fallback, ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', program, '--acp'])
  const fallbackDefault = resolveWindowsQoderArgv([program], { platform: 'win32', readFile: () => { throw new Error('nope') }, env: {} })
  assert.deepEqual(fallbackDefault, ['cmd.exe', '/d', '/s', '/c', program])

  const native = ['C:\\Program Files\\Qoder\\qodercn.exe', '--acp']
  assert.deepEqual(resolveWindowsQoderArgv(native, { platform: 'win32' }), native)
  assert.deepEqual(resolveWindowsQoderArgv(['/usr/local/bin/qodercn', '--acp'], { platform: 'darwin' }), ['/usr/local/bin/qodercn', '--acp'])
  assert.deepEqual(resolveWindowsQoderArgv([], { platform: 'win32' }), [])
})

// ── directories & config ──────────────────────────────────────────────────

test('resolveConfigDir resolves the DSH storage root per realm and validates configured paths', async () => {
  await withTemp(async (dir) => {
    const absolute = join(dir, 'qoder-root')
    assert.equal(resolveConfigDir(absolute, 'qoder-acp'), absolute)
    assert.throws(() => resolveConfigDir('relative/path', 'qoder-acp'), /absolute path/)
    assert.throws(() => resolveConfigDir('relative/path'), /absolute path/)
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      assert.equal(resolveConfigDir(''), join(dir, 'storages', 'qoder-acp'))
      assert.equal(resolveConfigDir('', 'qoder-intl-acp'), join(dir, 'storages', 'qoder-intl-acp'))
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
    assert.equal(prepareConfigDir(absolute), absolute)
    assert.equal(existsSync(absolute), true)
    const workspaces = prepareWorkspacesRoot(absolute)
    assert.equal(workspaces, join(absolute, 'workspaces'))
    const workspace = createWorkspace(workspaces, 'S-1')
    assert.equal(workspace, join(workspaces, 'S-1'))
    assert.equal(existsSync(workspace), true)
    removeWorkspace(workspace)
    assert.equal(existsSync(workspace), false)
    removeWorkspace(workspace)
  })
})

test('validateAccountEnv rejects PAT+SAK and socks5h proxies per realm', () => {
  assert.equal(validateAccountEnv({}, 'cn'), undefined)
  assert.equal(validateAccountEnv({ QODERCN_PERSONAL_ACCESS_TOKEN: 'pat-only' }, 'cn'), undefined)
  assert.equal(validateAccountEnv({ QODER_SERVICE_ACCOUNT_KEY: 'sak-only' }, 'intl'), undefined)
  const conflictCn = validateAccountEnv({ QODERCN_PERSONAL_ACCESS_TOKEN: 'a', QODERCN_SERVICE_ACCOUNT_KEY: 'b' }, 'cn')
  assert.ok(conflictCn && conflictCn.includes('互斥'))
  assert.equal(validateAccountEnv({ QODER_PERSONAL_ACCESS_TOKEN: 'a', QODERCN_SERVICE_ACCOUNT_KEY: 'b' }, 'cn'), undefined, 'the other realm\'s env is ignored')
  const conflictIntl = validateAccountEnv({ QODER_PERSONAL_ACCESS_TOKEN: 'a', QODER_SERVICE_ACCOUNT_KEY: 'b' }, 'intl')
  assert.ok(conflictIntl && conflictIntl.includes('QODER_PERSONAL_ACCESS_TOKEN'))
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'https_proxy']) {
    const message = validateAccountEnv({ [key]: 'socks5h://127.0.0.1:1080' }, 'cn')
    assert.ok(message && message.includes('socks5h://') && message.includes('http://'), `${key} must be rejected`)
  }
  assert.equal(validateAccountEnv({ HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost' }, 'cn'), undefined)
  assert.equal(validateAccountEnv({ ALL_PROXY: 'socks5://127.0.0.1:1080' }, 'cn'), undefined, 'only socks5h:// is rejected')
})

test('ensureLoopbackNoProxy merges loopback hosts into both spellings and stays idempotent', () => {
  const env = { NO_PROXY: 'example.com, localhost' }
  ensureLoopbackNoProxy(env)
  const tokens = env.NO_PROXY.split(',')
  assert.deepEqual(tokens.slice(0, 2), ['example.com', 'localhost'])
  assert.ok(tokens.includes('127.0.0.1'))
  assert.ok(tokens.includes('::1'))
  assert.equal(env.no_proxy, env.NO_PROXY)
  assert.equal(tokens.filter((token) => token === 'localhost').length, 1)
  const again = ensureLoopbackNoProxy(env)
  assert.equal(again.NO_PROXY, env.NO_PROXY)
  const fresh = ensureLoopbackNoProxy({})
  assert.equal(fresh.NO_PROXY, '127.0.0.1,localhost,::1')
  assert.equal(fresh.no_proxy, fresh.NO_PROXY)
})

test('childEnvironment tombstones ambient credentials and forces site invariants', () => {
  const base = {
    PATH: '/usr/bin',
    HOME: '/Users/stranger',
    QODERCN_PERSONAL_ACCESS_TOKEN: 'ambient-pat',
    QODERCN_JOB_TOKEN: 'ambient-job',
    QODERCN_MCP_LAZY: '1',
    MY_RANDOM_SECRET: 'leak-me',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'internal.local',
    NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
  }
  const env = childEnvironment('cn', { QODERCN_CONFIG_DIR: '/tmp/account-1', QODERCN_FORCE_FILE_STORAGE: 'false', QODERCN_MCP_LAZY: '1', QODERCN_SERVICE_ACCOUNT_KEY: 'explicit-sak' }, base, 'darwin')
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, homedir())
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/etc/ca.pem')
  assert.equal(env.QODERCN_PERSONAL_ACCESS_TOKEN, undefined)
  assert.equal(env.QODERCN_JOB_TOKEN, undefined)
  assert.equal(env.MY_RANDOM_SECRET, undefined)
  assert.equal(env.QODERCN_CONFIG_DIR, '/tmp/account-1')
  assert.equal(env.QODERCN_SERVICE_ACCOUNT_KEY, 'explicit-sak')
  assert.equal(env.QODERCN_FORCE_FILE_STORAGE, 'true')
  assert.equal(env.QODERCN_EXPOSE_TOKEN_USAGE, '1')
  assert.equal(env.QODERCN_MCP_LAZY, undefined)
  assert.equal(env.QODER_MCP_LAZY, undefined)
  assert.ok(env.NO_PROXY.split(',').includes('127.0.0.1'))
  assert.ok(env.NO_PROXY.split(',').includes('internal.local'))
  assert.equal(env.no_proxy, env.NO_PROXY)

  // Explicit extraEnv may intentionally provide PAT/SAK, proxy, or telemetry overrides.
  const withPat = childEnvironment('intl', { QODER_PERSONAL_ACCESS_TOKEN: 'pat', HTTPS_PROXY: 'http://127.0.0.1:7890' }, { PATH: '/usr/bin' }, 'darwin')
  assert.equal(withPat.QODER_PERSONAL_ACCESS_TOKEN, 'pat')
  assert.equal(withPat.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(withPat.QODER_FORCE_FILE_STORAGE, 'true')
  assert.equal(withPat.QODER_EXPOSE_TOKEN_USAGE, '1')
  const optOut = childEnvironment('intl', { QODER_EXPOSE_TOKEN_USAGE: '0' }, { PATH: '/usr/bin' }, 'darwin')
  assert.equal(optOut.QODER_EXPOSE_TOKEN_USAGE, '0')

  // Windows keeps allowlisted keys case-insensitively.
  const win = childEnvironment('cn', {}, { Path: 'C:\\bin', SECRET_THING: 'x', USERPROFILE: 'C:\\Users\\x' }, 'win32')
  assert.equal(win.PATH, 'C:\\bin')
  assert.equal(win.SECRET_THING, undefined)
  assert.equal(win.HOME, homedir())
  assert.equal(win.USERPROFILE, homedir())
})

// ── local identity ────────────────────────────────────────────────────────

test('readLocalAccountIdentity reads OAuth metadata without leaking tokens', async () => {
  await withTemp(async (dir) => {
    assert.deepEqual(readLocalAccountIdentity(dir, 'cn'), { email: '', authMode: 'none' })
    const creds = {
      accounts: {
        cn: { email: 'cn@example.com', accessToken: 'ACCESS_SECRET_CN', refreshToken: 'REFRESH_SECRET_CN', expiresAt: 1766550000 },
        global: { userName: 'intl-user', accessToken: 'ACCESS_SECRET_INTL', refreshToken: 'REFRESH_SECRET_INTL' },
      },
    }
    writeFileSync(join(dir, 'qoder_oauth_creds.json'), JSON.stringify(creds))
    const cn = readLocalAccountIdentity(dir, 'cn')
    assert.equal(cn.email, 'cn@example.com')
    assert.equal(cn.authMode, 'oauth')
    assert.equal(cn.expiresAt, new Date(1766550000 * 1000).toISOString())
    assert.ok(!JSON.stringify(cn).includes('SECRET'))
    const intl = readLocalAccountIdentity(dir, 'intl')
    assert.equal(intl.email, 'intl-user')
    assert.equal(intl.authMode, 'oauth')
    assert.equal(intl.expiresAt, undefined)
    assert.ok(!JSON.stringify(intl).includes('SECRET'))

    // PAT / SAK overlays win over local OAuth and never echo the token value.
    const pat = readLocalAccountIdentity(dir, 'cn', { QODERCN_PERSONAL_ACCESS_TOKEN: 'tok-secret-value' })
    assert.deepEqual(pat, { email: 'PAT', authMode: 'pat' })
    assert.ok(!JSON.stringify(pat).includes('tok-secret-value'))
  })
})

test('Qoder 1.2.4 encrypted .auth/user store and `qoder status` identity parsing', async () => {
  await withTemp(async (dir) => {
    assert.equal(localCredsSignature(dir), '')
    mkdirSync(join(dir, '.auth'), { recursive: true })
    writeFileSync(join(dir, '.auth', 'user'), '3cno/aDMPBnwAHCbj9hD+encrypted-payload')
    assert.ok(localCredsSignature(dir).startsWith('auth:'))
    assert.deepEqual(readLocalAccountIdentity(dir, 'intl'), { email: '', authMode: 'oauth' })
  })

  assert.deepEqual(
    parseCliStatusIdentity('Version: 1.2.4\nUsername: Example User\nEmail: user@example.com\nLogin Method: browser\nAuth Source: local\n'),
    { email: 'user@example.com', authMode: 'oauth' },
  )
  assert.deepEqual(
    parseCliStatusIdentity('Version: 1.2.4\nUsername: Alice\nLogin Method: browser\n'),
    { email: 'Alice', authMode: 'oauth' },
  )
  assert.deepEqual(
    parseCliStatusIdentity('Version: 1.2.4\nAccount: Not logged in\n'),
    { email: '', authMode: 'none' },
  )

  const ok = await readCliAccountIdentity('/fake/qoder', async (argv) => {
    assert.deepEqual(argv, ['/fake/qoder', 'status'])
    return { code: 0, stdout: 'Version: 1.2.4\nEmail: dev@qoder.com\n', stderr: '' }
  })
  assert.deepEqual(ok, { ok: true, identity: { email: 'dev@qoder.com', authMode: 'oauth' } })
  const failed = await readCliAccountIdentity('/fake/qoder', async () => ({ code: 1, stdout: '', stderr: 'boom' }))
  assert.deepEqual(failed, { ok: false, identity: { email: '', authMode: 'none' } })
})

test('readLocalAccountIdentity keeps legacy PAT/SAK precedence over .auth/user and ignores malformed json', async () => {
  await withTemp(async (dir) => {
    mkdirSync(join(dir, '.auth'), { recursive: true })
    writeFileSync(join(dir, '.auth', 'user'), 'encrypted-bytes')
    assert.deepEqual(readLocalAccountIdentity(dir, 'intl', { QODER_SERVICE_ACCOUNT_KEY: 'sak' }), { email: 'Service Account', authMode: 'sak' })
  })
  await withTemp(async (dir) => {
    const sak = readLocalAccountIdentity(dir, 'intl', { QODER_SERVICE_ACCOUNT_KEY: 'sak-secret-value' })
    assert.deepEqual(sak, { email: 'Service Account', authMode: 'sak' })

    // Fall back to nickName then userId; blank entries are anonymous.
    writeFileSync(join(dir, 'qoder_oauth_creds.json'), JSON.stringify({ accounts: { cn: { nickName: 'nick', userId: 'u-1' }, global: {} } }))
    assert.deepEqual(readLocalAccountIdentity(dir, 'cn'), { email: 'nick', authMode: 'oauth' })
    assert.deepEqual(readLocalAccountIdentity(dir, 'intl'), { email: '', authMode: 'none' })

    writeFileSync(join(dir, 'qoder_oauth_creds.json'), JSON.stringify({ accounts: { cn: { userId: 'u-2', expiresAt: '2027-01-01T00:00:00.000Z' } } }))
    assert.deepEqual(readLocalAccountIdentity(dir, 'cn'), { email: 'u-2', authMode: 'oauth', expiresAt: '2027-01-01T00:00:00.000Z' })

    for (const bad of ['not json', '[]', '{"accounts":[]}', '{"accounts":{"cn":null}}']) {
      writeFileSync(join(dir, 'qoder_oauth_creds.json'), bad)
      assert.deepEqual(readLocalAccountIdentity(dir, 'cn'), { email: '', authMode: 'none' }, bad)
    }
  })
})

test('readVersion reads the first stdout line and binarySignature tracks the resolved binary', async () => {
  const calls = []
  const version = await readVersion('/fake/qodercn', async (argv, timeoutMs) => {
    calls.push({ argv, timeoutMs })
    return { code: 0, stdout: 'qodercn 1.2.4\nextra line\n', stderr: '' }
  })
  assert.equal(version, 'qodercn 1.2.4')
  assert.deepEqual(calls, [{ argv: ['/fake/qodercn', '--version'], timeoutMs: 30_000 }])
  assert.equal(await readVersion('/fake/qodercn', async () => ({ code: 1, stdout: 'qodercn 1.2.4', stderr: 'boom' })), 'unknown')
  assert.equal(await readVersion('/fake/qodercn', async () => ({ code: 0, stdout: '  ', stderr: '' })), 'unknown')
  assert.equal(await readVersion('/fake/qodercn', async () => { throw new Error('spawn failed') }), 'unknown')

  await withTemp(async (dir) => {
    const file = join(dir, 'qodercn')
    writeFileSync(file, '#!/bin/sh\n')
    const sig = binarySignature(file)
    assert.ok(sig.startsWith(file))
    assert.ok(sig.includes(`:${readFileSync(file).length}:`))
    assert.equal(binarySignature(join(dir, 'missing')), join(dir, 'missing'))
  })
})

test('accountAuthSignature hashes PAT/SAK without exposing secrets and falls back to localCredsSignature', async () => {
  await withTemp(async (dir) => {
    assert.equal(accountAuthSignature(dir, 'intl', {}), '')
    const patSig = accountAuthSignature(dir, 'intl', { QODER_PERSONAL_ACCESS_TOKEN: 'raw-pat-123' })
    assert.match(patSig, /^pat:[0-9a-f]{16}$/)
    assert.equal(patSig.includes('raw-pat-123'), false)
    const sakSig = accountAuthSignature(dir, 'cn', { QODERCN_SERVICE_ACCOUNT_KEY: 'raw-sak-456' })
    assert.match(sakSig, /^sak:[0-9a-f]{16}$/)
    assert.equal(sakSig.includes('raw-sak-456'), false)
    mkdirSync(join(dir, '.auth'), { recursive: true })
    writeFileSync(join(dir, '.auth', 'user'), 'encrypted')
    assert.ok(accountAuthSignature(dir, 'intl', {}).startsWith('auth:'))
  })
})

test('reapOrphanQoderProcesses only signals orphaned ACP servers, stdio bridges, and quota probes', () => {
  const ps = [
    '  100     1 /opt/homebrew/bin/qodercn --acp --strict-mcp-config --allowed-mcp-server-names mcp__dsh_abc',
    '  101     1 /usr/local/bin/node /tmp/dsh-llm-qoder-acp/lib/mcp-stdio.js http://127.0.0.1:9/mcp/x',
    '  106     1 /usr/local/bin/node /tmp/dsh-llm-qoder-acp/lib/mcp-stdio.mjs http://127.0.0.1:9/mcp/legacy',
    '  102    42 /opt/homebrew/bin/qodercn --acp mcp__dsh_abc',
    '  103     1 /usr/local/bin/node unrelated-server.js --port 3000',
    `  ${process.pid}     1 qodercn --acp mcp__dsh_abc`,
    '  104     1 /opt/homebrew/bin/qodercn --version',
    '  105     1 /usr/bin/python3 -c # dsh-qoder-quota-probe',
    'malformed line',
  ].join('\n')
  const killed = []
  const reaped = reapOrphanQoderProcesses({ platform: 'darwin', listProcesses: () => ps, killPid: (pid) => killed.push(pid) })
  assert.equal(reaped, 4)
  assert.deepEqual(killed, [100, 101, 106, 105])
  assert.equal(reapOrphanQoderProcesses({ platform: 'win32', listProcesses: () => ps, killPid: () => assert.fail('must not kill on win32') }), 0)
  assert.equal(reapOrphanQoderProcesses({ platform: 'linux', listProcesses: () => { throw new Error('ps failed') } }), 0)
  const partial = reapOrphanQoderProcesses({ platform: 'darwin', listProcesses: () => ps, killPid: (pid) => { if (pid === 100) throw new Error('gone'); killed.push(pid) } })
  assert.equal(partial, 3)
})

test('removeWorkspaceTranscriptDirs cleans both logical and symlink-resolved project transcript slugs', async () => {
  await withTemp(async (dir) => {
    const qoderDir = join(dir, 'qoder')
    const realWs = join(dir, 'real-ws')
    const linkWs = join(dir, 'link-ws')
    mkdirSync(realWs, { recursive: true })
    symlinkSync(realWs, linkWs)
    const logicalSlug = resolveProjectTranscriptDir(qoderDir, linkWs)
    const canonicalSlug = resolveProjectTranscriptDir(qoderDir, realpathSync(linkWs))
    assert.notEqual(logicalSlug, canonicalSlug)
    mkdirSync(logicalSlug, { recursive: true })
    mkdirSync(canonicalSlug, { recursive: true })
    writeFileSync(join(canonicalSlug, 'sess.jsonl'), '{}\n')
    removeWorkspaceTranscriptDirs(qoderDir, linkWs)
    assert.equal(existsSync(logicalSlug), false)
    assert.equal(existsSync(canonicalSlug), false)
  })
})

// ── usage ─────────────────────────────────────────────────────────────────

test('extractUsageFromPromptResult reads the captured prompt result and quota shapes', () => {
  // Qoder 1.2.4 reports inclusive inputTokens (uncached + cacheRead + cacheWrite):
  // 1820 gross = 732 uncached + 1024 cacheRead + 64 cacheWrite.
  const sample = extractUsageFromPromptResult(fixture.promptResultWithQuota)
  assert.ok(sample !== undefined)
  assert.equal(sample.inputTokens, 732)
  assert.equal(sample.outputTokens, 240)
  assert.equal(sample.cacheReadTokens, 1024)
  assert.equal(sample.cacheWriteTokens, 64)
  assert.equal(sample.reasoningTokens, 0)
  assert.equal(sample.cacheReported, true)
  assert.equal(sample.totalCredits, 12.5)

  const quotaOnly = extractUsageFromPromptResult({
    stopReason: 'end_turn',
    _meta: {
      quota: {
        token_count: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 },
        model_usage: [{ model: 'kmodel_latest', token_count: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 } }],
        total_credits: 3.5,
      },
    },
  })
  assert.equal(quotaOnly.inputTokens, 60)
  assert.equal(quotaOnly.outputTokens, 20)
  assert.equal(quotaOnly.cacheReadTokens, 30)
  assert.equal(quotaOnly.cacheWriteTokens, 10)
  assert.equal(quotaOnly.cacheReported, true)
  assert.equal(quotaOnly.responseModelId, 'kmodel_latest')
  assert.equal(quotaOnly.totalCredits, 3.5)

  // Real Qoder 1.2.4 live capture under QODER_EXPOSE_TOKEN_USAGE=1:
  // Turn 1: 3745 total prompt (3301 cached -> 444 uncached, 88% hit).
  // Turn 2: 3828 total prompt (3739 cached -> 89 uncached, 98% hit).
  const liveTurn1 = extractUsageFromPromptResult({
    stopReason: 'end_turn',
    usage: { inputTokens: 3745, outputTokens: 67, totalTokens: 3812, cachedReadTokens: 3301, cachedWriteTokens: 0 },
  })
  assert.equal(liveTurn1.inputTokens, 444)
  assert.equal(liveTurn1.cacheReadTokens, 3301)
  assert.equal(promptContextTokens(toTokenUsage({ calls: 1, sample: liveTurn1 })), 3745)
  const liveTurn2 = extractUsageFromPromptResult({
    stopReason: 'end_turn',
    usage: { inputTokens: 3828, outputTokens: 4, totalTokens: 3832, cachedReadTokens: 3739, cachedWriteTokens: 0 },
  })
  assert.equal(liveTurn2.inputTokens, 89)
  assert.equal(liveTurn2.cacheReadTokens, 3739)
  assert.equal(promptContextTokens(toTokenUsage({ calls: 1, sample: liveTurn2 })), 3828)

  assert.equal(extractUsageFromPromptResult({ stopReason: 'end_turn' }), undefined)
  assert.equal(extractUsageFromPromptResult({ stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } }), undefined)
})

test('toTokenUsage scales multi-call batches per call and preserves explicit zero cacheReadTokens', () => {
  const usage = toTokenUsage({
    calls: 1,
    sample: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5, cacheReported: true },
  })
  assert.deepEqual(usage, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 160 })
  const scaled = toTokenUsage({
    calls: 2,
    sample: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 20, reasoningTokens: 10, cacheReported: true },
  })
  assert.deepEqual(scaled, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 5, totalTokens: 160 })
  // Explicit zero cache read (cold first step) must remain `cacheReadTokens: 0`
  // so DSH token-meter does not mark the session as cache-unknown.
  const cold = toTokenUsage({ calls: 1, sample: { inputTokens: 5000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cacheReported: true } })
  assert.equal('cacheReadTokens' in cold, true)
  assert.equal(cold.cacheReadTokens, 0)
  assert.equal('cacheWriteTokens' in cold, false)
  assert.equal(promptContextTokens(cold), 5000)
  // Unreported cache omits cacheReadTokens.
  const bare = toTokenUsage({ calls: 0, sample: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } })
  assert.equal('reasoningTokens' in bare, false)
  assert.equal('cacheReadTokens' in bare, false)
  assert.equal('cacheWriteTokens' in bare, false)
  assert.equal(bare.totalTokens, 10)
  assert.equal(promptContextTokens(bare), 7)
  assert.equal(promptContextTokens(usage), 140)
})

test('compressWorkspacePathName mirrors Qoder project slugs including long-path hashing', () => {
  assert.equal(compressWorkspacePathName('/tmp/qoder-ws-1'), '-tmp-qoder-ws-1')
  assert.equal(compressWorkspacePathName('/Users/x/.dsh/storages/qoder-acp/workspaces/S1'), '-Users-x--dsh-storages-qoder-acp-workspaces-S1')
  const short = '/a/b'
  assert.equal(compressWorkspacePathName(short), '-a-b')
  const long = `/tmp/${'VeryLongSegment_'.repeat(20)}`
  const slug = compressWorkspacePathName(long)
  assert.equal(slug.length, 200 + 1 + slug.split('-').at(-1).length)
  assert.ok(/^[a-zA-Z0-9-]+$/.test(slug))
  assert.equal(compressWorkspacePathName(long), slug)
})

test('transcript path helpers resolve and remove per-workspace project directories', async () => {
  await withTemp(async (dir) => {
    const configDir = join(dir, 'config')
    const workspace = join(dir, 'ws')
    mkdirSync(workspace, { recursive: true })
    const projectDir = resolveProjectTranscriptDir(configDir, workspace)
    assert.equal(projectDir, join(configDir, 'projects', compressWorkspacePathName(workspace)))
    assert.equal(resolveSessionTranscriptPath(configDir, workspace, 'q-sess-1'), join(projectDir, 'q-sess-1.jsonl'))
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'q-sess-1.jsonl'), '{}\n')
    removeProjectTranscriptDir(projectDir)
    assert.equal(existsSync(projectDir), false)
    removeProjectTranscriptDir(projectDir)
    removeProjectTranscriptDir(undefined)
    removeProjectTranscriptDir('')
  })
})

test('TranscriptUsageTracker falls back to prompt summaries and prefers wire/transcript samples', () => {
  const empty = new TranscriptUsageTracker()
  assert.equal(empty.hasTranscriptFile(), false)
  assert.equal(empty.consumeStepBatch(), undefined)
  assert.equal(empty.latestCredits(), undefined)

  const summary = new TranscriptUsageTracker()
  summary.pushPromptResult(fixture.promptResultWithQuota)
  assert.equal(summary.latestCredits(), 12.5)
  const batch = summary.consumeStepBatch()
  assert.equal(batch.calls, 1)
  assert.equal(batch.sample.inputTokens, 732)
  assert.equal(batch.sample.outputTokens, 240)
  assert.equal(batch.sample.cacheReadTokens, 1024)
  assert.equal(batch.sample.cacheWriteTokens, 64)
  assert.equal(batch.sample.totalCredits, 12.5)
  assert.equal(summary.consumeStepBatch(), undefined)

  // Credits-only quota still updates latestCredits without producing tokens.
  const creditsOnly = new TranscriptUsageTracker()
  creditsOnly.pushPromptResult({ stopReason: 'end_turn', _meta: { quota: { total_credits: 9.5 } } })
  assert.equal(creditsOnly.latestCredits(), 9.5)
  assert.equal(creditsOnly.consumeStepBatch(), undefined)

  // Prompt summaries are dropped when per-call wire telemetry exists for the step.
  const wire = new TranscriptUsageTracker()
  wire.pushPromptResult(fixture.promptResultWithQuota)
  wire.pushWireMeta({
    quota: { total_credits: 2.25 },
    usage: { prompt_tokens: 300, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } },
    'qodercn/messageId': 'msg_wire_1',
    'qodercn/responseModelId': 'kmodel_latest',
  })
  const wireBatch = wire.consumeStepBatch()
  assert.equal(wireBatch.calls, 1)
  assert.equal(wireBatch.sample.messageId, 'msg_wire_1')
  assert.equal(wireBatch.sample.responseModelId, 'kmodel_latest')
  assert.equal(wireBatch.sample.inputTokens, 200)
  assert.equal(wireBatch.sample.outputTokens, 30)
  assert.equal(wireBatch.sample.cacheReadTokens, 100)
  assert.equal(wireBatch.sample.totalCredits, 2.25)
  assert.equal(wire.latestCredits(), 2.25)
  assert.equal(wire.consumeStepBatch(), undefined)

  // Quota-only wire frames become a sample too.
  const wireQuota = new TranscriptUsageTracker()
  wireQuota.pushWireMeta({ quota: { token_count: { input_tokens: 7, output_tokens: 3 }, total_credits: 2 } })
  const wireQuotaBatch = wireQuota.consumeStepBatch()
  assert.equal(wireQuotaBatch.calls, 1)
  assert.equal(wireQuotaBatch.sample.inputTokens, 7)
  assert.equal(wireQuotaBatch.sample.outputTokens, 3)
  assert.equal(wireQuotaBatch.sample.totalCredits, 2)
  wireQuota.pushWireMeta(undefined)
  assert.equal(wireQuota.consumeStepBatch(), undefined)
})

test('TranscriptUsageTracker reads JSONL incrementally and deduplicates message ids', async () => {
  await withTemp(async (dir) => {
    const transcript = join(dir, 'q-sess.jsonl')
    writeFileSync(transcript, '')
    const tracker = new TranscriptUsageTracker(transcript)
    assert.equal(tracker.hasTranscriptFile(), true)

    const line = (id, input, output, read, write, credits) => JSON.stringify({
      type: 'assistant',
      total_credits: credits,
      message: {
        id,
        role: 'assistant',
        model: 'kmodel_latest',
        usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write },
      },
    })
    const rawLine = (text) => text
    appendFileSync(transcript, `${line('msg_1', 100, 20, 30, 10, 1.5)}\n`)
    appendFileSync(transcript, 'not json\n')
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`)
    appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { id: 'err', usage: { input_tokens: 99 } } })}\n`)

    const first = tracker.consumeStepBatch()
    assert.equal(first.calls, 1)
    assert.equal(first.sample.messageId, 'msg_1')
    assert.equal(first.sample.responseModelId, 'kmodel_latest')
    assert.equal(first.sample.inputTokens, 60)
    assert.equal(first.sample.outputTokens, 20)
    assert.equal(first.sample.cacheReadTokens, 30)
    assert.equal(first.sample.cacheWriteTokens, 10)
    assert.equal(first.sample.cacheReported, true)
    assert.equal(first.sample.reasoningTokens, 0)
    assert.equal(first.sample.totalCredits, 1.5)
    assert.equal(tracker.latestCredits(), 1.5)
    assert.equal(tracker.consumeStepBatch(), undefined)

    // A partial line is not consumed until its newline arrives.
    const partial = line('msg_2', 50, 5, 0, 0, 4)
    appendFileSync(transcript, partial.slice(0, 40))
    assert.equal(tracker.consumeStepBatch(), undefined)
    appendFileSync(transcript, `${partial.slice(40)}\n`)
    const second = tracker.consumeStepBatch()
    assert.equal(second.calls, 1)
    assert.equal(second.sample.messageId, 'msg_2')
    assert.equal(second.sample.inputTokens, 50)
    assert.equal(second.sample.outputTokens, 5)
    assert.equal(second.sample.cacheReadTokens, 0)
    assert.equal(second.sample.cacheReported, true)
    assert.equal(toTokenUsage(second).cacheReadTokens, 0)
    assert.equal(tracker.latestCredits(), 4)

    // Duplicate message ids in the transcript and on the wire are counted once.
    appendFileSync(transcript, `${line('msg_2', 50, 5, 0, 0, 4)}\n`)
    tracker.pushWireMeta({
      'qodercn/messageId': 'msg_2',
      usage: { inputTokens: 50, outputTokens: 5 },
      quota: { total_credits: 6 },
    })
    assert.equal(tracker.consumeStepBatch(), undefined)
    assert.equal(tracker.latestCredits(), 6)

    // Truncated/rewritten files restart from offset zero.
    truncateSync(transcript, 0)
    writeFileSync(transcript, `${line('msg_3', 7, 3, 1, 1, 0)}\n`)
    const third = tracker.consumeStepBatch()
    assert.equal(third.calls, 1)
    assert.equal(third.sample.messageId, 'msg_3')
    assert.equal(third.sample.inputTokens, 5)
    assert.equal(third.sample.outputTokens, 3)
    assert.equal(third.sample.cacheReadTokens, 1)
    assert.equal(third.sample.cacheWriteTokens, 1)
    assert.equal(tracker.latestCredits(), 0)

    // Multi-step prompt-result fallback subtracts already-consumed transcript
    // steps so whole-turn summaries never double-count prior tool calls.
    const multi = new TranscriptUsageTracker(transcript)
    truncateSync(transcript, 0)
    appendFileSync(transcript, `${line('step_1', 1000, 50, 800, 0, 1)}\n`)
    const s1 = multi.consumeStepBatch({ allowPromptFallback: false })
    assert.equal(s1.sample.inputTokens, 200)
    assert.equal(s1.sample.cacheReadTokens, 800)
    multi.pushPromptResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 2500, outputTokens: 120, totalTokens: 2620, cachedReadTokens: 2100, cachedWriteTokens: 0 },
    })
    // Polling with allowPromptFallback=false waits without draining promptQueue.
    assert.equal(multi.consumeStepBatch({ allowPromptFallback: false }), undefined)
    // Fallback returns only step 2's delta (uncached: 400-200=200, cacheRead: 2100-800=1300, output: 120-50=70).
    const s2 = multi.consumeStepBatch({ allowPromptFallback: true })
    assert.equal(s2.sample.inputTokens, 200)
    assert.equal(s2.sample.cacheReadTokens, 1300)
    assert.equal(s2.sample.outputTokens, 70)
  })
})

test('TranscriptUsageTracker preserves credits and context_usage_ratio when Qoder 1.2.4 zeroes wire token counts', async () => {
  await withTemp(async (dir) => {
    const transcript = join(dir, 'zero-tokens.jsonl')
    const tracker = new TranscriptUsageTracker(transcript)
    writeFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm-zero-1',
        role: 'assistant',
        model: 'auto',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          credits: 0.021324,
          context_usage_ratio: 0.002605,
        },
      },
    })}\n`)
    tracker.pushPromptResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
      _meta: { quota: { total_credits: 0.021324 } },
    })
    assert.equal(tracker.consumeStepBatch(), undefined)
    assert.equal(tracker.latestCredits(), 0.021324)
    assert.equal(tracker.latestContextUsageRatio(), 0.002605)
    assert.equal(tracker.latestResponseModelId(), 'auto')
  })
})
