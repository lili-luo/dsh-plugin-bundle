// Lower-level unit tests: catalog, failure taxonomy, site profiles and config.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONTEXT_WINDOW,
  EFFORT_NAMES,
  ModelCatalog,
  catalogEntryOf,
  creditBadgeFor,
  disambiguatedModelName,
  effortFromRaw,
  effortValueFor,
  effortsFromValues,
  extractEffortsFromConfigOptions,
  isHiddenModel,
  isListedModel,
  isVisibleModel,
  nearestEffort,
  parseCreditMultiplier,
} from '../lib/catalog.js'
import {
  QUEUE_LIMIT_RETRY_AFTER_MS,
  classifyAcpResult,
  classifyQoderError,
  cleanProviderMessage,
  labeled,
  parseResetTime,
} from '../lib/failure.js'
import { JsonRpcClosedError, JsonRpcRemoteError } from '../lib/jsonrpc.js'
import { SITES, SITE_PROFILES, siteProfile, withSiteEnvironment } from '../lib/site.js'
import { EFFORTS, MCP_TRANSPORTS, Config, asEffort, asMcpTransport, current } from '../lib/config.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'qoder-acp-shapes.json'), 'utf8'))
const advertised = fixture.sessionNewAuthenticated.models.availableModels
const configOptions = fixture.sessionNewAuthenticated.configOptions

// ── site ──────────────────────────────────────────────────────────────────

test('the China profile is the default and the two realms stay separate', () => {
  assert.deepEqual([...SITES], ['cn', 'intl'])
  const cn = siteProfile(undefined)
  assert.equal(cn, SITE_PROFILES.cn)
  assert.equal(cn.provider, 'qoder')
  assert.equal(cn.displayName, 'Qoder CN')
  assert.equal(cn.serviceName, 'qoderAcp')
  assert.equal(cn.cacheDirName, 'qoder-acp')
  assert.equal(cn.configDirEnv, 'QODERCN_CONFIG_DIR')
  assert.equal(cn.homeEnv, 'QODERCN_HOME')
  assert.equal(cn.forceFileStorageEnv, 'QODERCN_FORCE_FILE_STORAGE')
  assert.equal(cn.patEnv, 'QODERCN_PERSONAL_ACCESS_TOKEN')
  assert.equal(cn.sakEnv, 'QODERCN_SERVICE_ACCOUNT_KEY')
  assert.equal(cn.metaNamespace, 'qodercn')
  assert.equal(cn.regionKey, 'cn')
  assert.equal(cn.loginCommandName, 'qodercn')
  assert.ok(cn.binaryNames.includes('qodercn'))
  assert.ok(cn.installHint.includes('@qodercn-ai/qoderclicn'))
  assert.ok(cn.installHint.includes('浏览器授权链接'))

  const intl = siteProfile('intl')
  assert.equal(intl, SITE_PROFILES.intl)
  assert.equal(intl.provider, 'qoder-intl')
  assert.equal(intl.displayName, 'Qoder Intl')
  assert.equal(intl.serviceName, 'qoderIntlAcp')
  assert.equal(intl.cacheDirName, 'qoder-intl-acp')
  assert.equal(intl.configDirEnv, 'QODER_CONFIG_DIR')
  assert.equal(intl.forceFileStorageEnv, 'QODER_FORCE_FILE_STORAGE')
  assert.equal(intl.patEnv, 'QODER_PERSONAL_ACCESS_TOKEN')
  assert.equal(intl.sakEnv, 'QODER_SERVICE_ACCOUNT_KEY')
  assert.equal(intl.metaNamespace, 'qoder')
  assert.equal(intl.regionKey, 'global')
  assert.equal(intl.loginCommandName, 'qoder')
  assert.ok(intl.installHint.includes('@qoder-ai/qodercli'))
  assert.ok(intl.installHint.includes('浏览器授权链接'))
  // Unknown ids fall back to the China realm rather than throwing.
  assert.equal(siteProfile('bogus'), SITE_PROFILES.cn)
})

test('withSiteEnvironment forces file credentials and drops lazy-MCP flags', () => {
  const cn = withSiteEnvironment({ QODERCN_FORCE_FILE_STORAGE: 'false', QODERCN_MCP_LAZY: '1', QODER_MCP_LAZY: '1', KEEP: 'yes' }, 'cn')
  assert.equal(cn.QODERCN_FORCE_FILE_STORAGE, 'true')
  assert.equal(cn.QODERCN_EXPOSE_TOKEN_USAGE, '1')
  assert.equal(cn.QODERCN_MCP_LAZY, undefined)
  assert.equal(cn.QODER_MCP_LAZY, undefined)
  assert.equal(cn.KEEP, 'yes')
  const intl = withSiteEnvironment({ QODER_FORCE_FILE_STORAGE: 'false', QODER_MCP_LAZY: '1' }, 'intl')
  assert.equal(intl.QODER_FORCE_FILE_STORAGE, 'true')
  assert.equal(intl.QODER_EXPOSE_TOKEN_USAGE, '1')
  assert.equal(intl.QODER_MCP_LAZY, undefined)
  const optedOut = withSiteEnvironment({ QODER_EXPOSE_TOKEN_USAGE: '0' }, 'intl')
  assert.equal(optedOut.QODER_EXPOSE_TOKEN_USAGE, '0')
})

// ── config ────────────────────────────────────────────────────────────────

test('config defaults match the anti-risk posture and volatile helpers read through', () => {
  assert.deepEqual([...EFFORTS], ['low', 'medium', 'high', 'max'])
  assert.deepEqual([...MCP_TRANSPORTS], ['auto', 'http', 'stdio'])
  assert.equal(typeof Config, 'function')
  const defaults = typeof Config === 'function' ? Config({}) : {}
  assert.equal(defaults.site, 'cn')
  assert.equal(defaults.provider, 'qoder')
  assert.equal(defaults.displayName, 'Qoder CN')
  assert.equal(current(defaults.defaultEffort), 'high')
  assert.equal(current(defaults.mcpTransport), 'auto')
  assert.equal(current(defaults.contextWindow), 0)
  assert.equal(current(defaults.maxConcurrentPerAccount), 2)
  assert.equal(current(Config({ maxConcurrentPerAccount: 0 }).maxConcurrentPerAccount), 0)
  assert.throws(() => Config({ maxConcurrentPerAccount: -1 }))
  assert.equal(defaults.maxConcurrentRequests, 8)
  assert.equal(defaults.maxLiveSessions, 8)
  assert.equal(current(defaults.rotateOnRateLimit), false)
  assert.equal(defaults.queueNoticeMs, 45_000)
  assert.equal(defaults.idleSessionTtlMs, 8 * 60_000)
  assert.equal(defaults.parkSettleMs, 250)
  assert.deepEqual(defaults.hiddenModels, [])
  assert.deepEqual(current(defaults.visibleModels), [])
  assert.deepEqual(current(defaults.accounts), [])
  assert.equal(defaults.useSystemAccount, true)
  assert.equal(defaults.warmup, true)
  const systemProfile = current(defaults.systemProfile)
  assert.equal(systemProfile.env && typeof systemProfile.env, 'object')

  assert.equal(asEffort('high'), 'high')
  assert.equal(asEffort('max'), 'max')
  assert.equal(asEffort('xhigh'), undefined)
  assert.equal(asEffort(undefined), undefined)
  assert.equal(asMcpTransport('http'), 'http')
  assert.equal(asMcpTransport('stdio'), 'stdio')
  assert.equal(asMcpTransport('auto'), 'auto')
  assert.equal(asMcpTransport('sse'), undefined)

  assert.equal(current(3), 3)
  assert.equal(current({ get: () => 'max' }), 'max')
  assert.deepEqual(current({ value: 'raw' }), { value: 'raw' })
})

// ── failure ───────────────────────────────────────────────────────────────

test('labeled prefixes the Chinese failure label once', () => {
  assert.equal(labeled('RATE_LIMIT', 'slow down'), '[频率限制] slow down')
  assert.equal(labeled('RATE_LIMIT', '[频率限制] slow down'), '[频率限制] slow down')
  assert.equal(labeled('AUTH', 'login'), '[未登录] login')
  assert.equal(labeled('QUOTA', 'out'), '[额度用尽] out')
  assert.equal(labeled('NO_SUCH_CODE', 'as-is'), 'as-is')
  assert.equal(labeled('INVALID_MODEL_CONFIG', 'x'), '[模型参数未生效] x')
  assert.equal(labeled('EMPTY_RESPONSE', 'x'), '[空响应] x')
  assert.equal(labeled('PROCESS_CLEANUP_FAILED', 'x'), '[进程未退出] x')
})

test('cleanProviderMessage unwraps JSON error text and caps length', () => {
  assert.equal(cleanProviderMessage(undefined), undefined)
  assert.equal(cleanProviderMessage('   '), undefined)
  assert.equal(cleanProviderMessage('Internal error: boom'), 'boom')
  assert.equal(cleanProviderMessage('session/prompt: boom'), 'boom')
  assert.equal(cleanProviderMessage('Error:   spaced\n\n  out  '), 'spaced out')
  assert.equal(cleanProviderMessage('{"error":{"message":"inner boom"}}'), 'inner boom')
  assert.equal(cleanProviderMessage('[{"error":{"message":"array boom"}}]'), 'array boom')
  assert.equal(cleanProviderMessage('oops (deadbeef1234)'), 'oops')
  const long = cleanProviderMessage('x'.repeat(400))
  assert.equal(long.length, 300)
  assert.ok(long.endsWith('…'))
  assert.equal(cleanProviderMessage('x'.repeat(50), 10).length, 10)
})

test('parseResetTime understands UTC+8, ISO offsets and invalid dates', () => {
  const now = Date.UTC(2026, 11, 24, 7, 0, 0) // 15:00 Asia/Shanghai
  const parsed = parseResetTime('将在 2026-12-24 15:30:00 UTC+8 重置', now)
  assert.ok(parsed !== undefined)
  assert.equal(parsed.at, Date.UTC(2026, 11, 24, 7, 30, 0))
  assert.equal(parsed.minutes, 30)
  assert.match(parsed.clock, /^\d{2}:\d{2}:\d{2}$/)
  const iso = parseResetTime('reset at 2026-12-24T07:30:00Z', now)
  assert.equal(iso.at, Date.UTC(2026, 11, 24, 7, 30, 0))
  assert.equal(iso.minutes, 30)
  const offset = parseResetTime('2026-12-24T15:30:00+08:00', now)
  assert.equal(offset.at, Date.UTC(2026, 11, 24, 7, 30, 0))
  const past = parseResetTime('2026-12-24 14:00:00 UTC+8', now)
  assert.equal(past.minutes, 0)
  assert.equal(parseResetTime('no timestamp here', now), undefined)
  assert.equal(parseResetTime(undefined, now), undefined)
  assert.equal(parseResetTime('2026-13-40 99:99:99 UTC+8', now), undefined)
})

test('classifyQoderError maps auth, queue, quota, context, rate-limit, refusal and timeout', () => {
  const authCn = classifyQoderError(new JsonRpcRemoteError('session/prompt', { code: -32000, message: 'Authentication required: Authentication is required.' }), 'cn')
  assert.equal(authCn.code, 'AUTH')
  assert.match(authCn.message, /^\[未登录\]/)
  assert.ok(authCn.message.includes('设置 → Qoder'))
  assert.ok(authCn.message.includes('浏览器授权链接'))
  const authIntl = classifyQoderError(new JsonRpcRemoteError('session/new', { code: -32000, message: 'Authentication required' }), 'intl')
  assert.equal(authIntl.code, 'AUTH')
  assert.ok(authIntl.message.includes('设置 → Qoder Intl'))
  assert.ok(authIntl.message.includes('浏览器授权链接'))

  const queue = classifyQoderError(fixture.queueLimitError)
  assert.equal(queue.code, 'RATE_LIMIT')
  assert.equal(queue.isQueueLimit, true)
  assert.equal(queue.providerRetryAfterMs, QUEUE_LIMIT_RETRY_AFTER_MS)
  assert.equal(QUEUE_LIMIT_RETRY_AFTER_MS, 10 * 60_000)
  assert.match(queue.message, /10605/)
  const queueErr = classifyQoderError(new Error('Model queue wait failed: 10605 queue_failed'))
  assert.equal(queueErr.isQueueLimit, true)
  assert.equal(queueErr.code, 'RATE_LIMIT')
  const p4 = classifyQoderError('queued by p4 risk control')
  assert.equal(p4.isQueueLimit, true)
  const modelQueued = classifyQoderError('model_queued')
  assert.equal(modelQueued.isQueueLimit, true)

  const quota = classifyQoderError(new JsonRpcRemoteError('session/prompt', { code: -32603, message: 'Model request failed', data: { code: 110, message: 'quota exhausted' } }))
  assert.equal(quota.code, 'QUOTA')
  assert.match(quota.message, /^\[额度用尽\]/)
  assert.equal(classifyQoderError('Maximum budget exceeded.').code, 'QUOTA')
  assert.equal(classifyQoderError('status=402').code, 'QUOTA')

  const ctx = classifyQoderError('{"error":{"code":80411,"message":"prompt is too long"}}')
  assert.equal(ctx.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(classifyQoderError('80412').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(classifyQoderError('status=413').code, 'CONTEXT_WINDOW_EXCEEDED')

  const rpc429 = classifyQoderError(new JsonRpcRemoteError('session/prompt', { code: 429, message: 'Rate limit exceeded, retry after 2 seconds' }))
  assert.equal(rpc429.code, 'RATE_LIMIT')
  assert.equal(rpc429.providerRetryAfterMs, 2_000)
  assert.equal(rpc429.isQueueLimit, undefined)
  const resetIso = `${new Date(Date.now() + 180_000).toISOString().slice(0, 19)}Z`
  const withReset = classifyQoderError(`Rate limit exceeded, reset at ${resetIso}`)
  assert.equal(withReset.code, 'RATE_LIMIT')
  assert.ok(withReset.providerRetryAfterMs > 0 && withReset.providerRetryAfterMs <= 180_000)

  assert.equal(classifyQoderError(new JsonRpcRemoteError('session/prompt', { code: 406, message: 'blocked' })).code, 'REFUSAL')
  assert.equal(classifyQoderError('{"error":{"message":"sensitiveContent"}}').code, 'REFUSAL')
  assert.equal(classifyQoderError('code 10408 lock wait exceeded').code, 'TIMEOUT')
  assert.equal(classifyQoderError('request timed out').code, 'TIMEOUT')

  const socks = classifyQoderError('TypeError: Invalid URL protocol: socks5h://127.0.0.1:1080')
  assert.equal(socks.code, 'SERVER')
  assert.ok(socks.message.includes('socks5h://'))
  assert.ok(socks.message.includes('http://'))

  const closed = classifyQoderError(new JsonRpcClosedError('stream ended'))
  assert.equal(closed.code, 'TRANSPORT')
  const plain = classifyQoderError(new Error('something odd happened'))
  assert.equal(plain.code, 'SERVER')
  assert.match(plain.message, /^\[服务端错误\]/)
})

test('classifyAcpResult only surfaces failures backed by stderr or meta signals', () => {
  assert.equal(classifyAcpResult({ stopReason: 'end_turn' }), undefined)
  assert.equal(classifyAcpResult({ stopReason: 'end_turn' }, 'starting session... ready\n'), undefined)
  assert.equal(classifyAcpResult({ stopReason: 'end_turn' }, '   '), undefined)

  const refusal = classifyAcpResult({ stopReason: 'refusal' })
  assert.equal(refusal.code, 'REFUSAL')
  const refusalMeta = classifyAcpResult({
    stopReason: 'refusal',
    _meta: { 'qodercn/errorMessage': 'sensitiveContent', 'qodercn/outcome': 'MODEL_REFUSAL' },
  }, undefined, 'cn')
  assert.equal(refusalMeta.code, 'REFUSAL')

  const refusalQueue = classifyAcpResult({
    stopReason: 'refusal',
    _meta: { 'qodercn/errorMessage': '{"code":10605,"message":"queue_failed"}' },
  }, undefined, 'cn')
  assert.equal(refusalQueue.code, 'RATE_LIMIT')
  assert.equal(refusalQueue.isQueueLimit, true)

  const silentQueue = classifyAcpResult({ stopReason: 'end_turn' }, '2026-12-24 ERROR model queue failed: 10605 queue_failed\n')
  assert.equal(silentQueue.code, 'RATE_LIMIT')
  assert.equal(silentQueue.isQueueLimit, true)
  const silentQuota = classifyAcpResult({ stopReason: 'end_turn' }, 'Error: Maximum budget exceeded.\n')
  assert.equal(silentQuota.code, 'QUOTA')
  const silentAuth = classifyAcpResult({ stopReason: 'end_turn' }, 'Not logged in. Please log in.\n', 'intl')
  assert.equal(silentAuth.code, 'AUTH')
  const silent429 = classifyAcpResult({ stopReason: 'end_turn' }, 'HTTP 429 Too Many Requests\n')
  assert.equal(silent429.code, 'RATE_LIMIT')
  assert.equal(silent429.status, 429)

  const metaQueue = classifyAcpResult({
    stopReason: 'end_turn',
    _meta: { 'qodercn/errorMessage': 'model_queued: 10605' },
  }, undefined, 'cn')
  assert.equal(metaQueue.code, 'RATE_LIMIT')
  assert.equal(metaQueue.isQueueLimit, true)
  const metaPlain = classifyAcpResult({ stopReason: 'end_turn', _meta: { 'qodercn/outcome': 'SUCCESS' } }, undefined, 'cn')
  assert.equal(metaPlain, undefined)
})

// ── catalog ───────────────────────────────────────────────────────────────

test('catalogEntryOf maps the captured session/new models onto flat entries', () => {
  const auto = catalogEntryOf(advertised[0])
  assert.deepEqual(auto, {
    id: 'auto',
    name: 'Auto',
    modelId: 'auto',
    credits: 'x1.00 credits',
    contextWindow: 200_000,
    supportsImages: true,
    effortValues: ['low', 'medium', 'high', 'max'],
  })
  const fast = catalogEntryOf(advertised.find((model) => model.modelId === 'fast'))
  assert.equal(fast.supportsImages, true)
  assert.deepEqual(fast.effortValues, [])
  assert.equal(fast.contextWindow, 128_000)
  const mmodel = catalogEntryOf(advertised.find((model) => model.modelId === 'mmodel_latest'))
  assert.equal(mmodel.supportsImages, false)
  assert.deepEqual(mmodel.effortValues, ['low', 'medium', 'high'])
  assert.equal(mmodel.contextWindow, 128_000)

  // Fallback efforts apply only when the model does not advertise its own and does not opt out.
  const bare = catalogEntryOf({ modelId: 'bare', name: 'Bare' }, ['low', 'high'])
  assert.deepEqual(bare.effortValues, ['low', 'high'])
  assert.equal(bare.contextWindow, DEFAULT_CONTEXT_WINDOW)
  const noReasoning = catalogEntryOf({ modelId: 'plain', supportsReasoning: false, _meta: { supportsReasoning: false } }, ['low', 'high'])
  assert.deepEqual(noReasoning.effortValues, [])
  const altWindow = catalogEntryOf({ modelId: 'ctx', _meta: { contextWindow: 256_000 } })
  assert.equal(altWindow.contextWindow, 256_000)
  // Real Qoder 1.2.4 session/new omits _meta on auto startup; infer efforts, silent-1M context windows, and Vision from description + known table.
  const realReasoning = catalogEntryOf({ modelId: 'kmodel_latest', name: 'Kimi-K3.1-Pro', description: 'Reasoning · Vision · New · 0.40x Credit' })
  assert.deepEqual(realReasoning.effortValues, ['low', 'medium', 'high', 'max'])
  assert.equal(realReasoning.contextWindow, 1_000_000)
  assert.equal(realReasoning.supportsImages, true)
  const realQwen4 = catalogEntryOf({ modelId: 'qmodel_latest', name: 'Qwen4-Max', description: 'Reasoning · Vision · New · 0.40x Credit' })
  assert.equal(realQwen4.contextWindow, 1_000_000)
  const realTextOnly = catalogEntryOf({ modelId: 'dmodel', name: 'DeepSeek-V4-Pro', description: 'Reasoning · 0.50x Credit' })
  assert.equal(realTextOnly.supportsImages, false)
  assert.equal(realTextOnly.contextWindow, 1_000_000)
  const realNonReasoning = catalogEntryOf({ modelId: 'auto', name: 'Auto (default)', description: 'Vision · 0.30x Credit' })
  assert.deepEqual(realNonReasoning.effortValues, [])
  assert.equal(realNonReasoning.contextWindow, 1_000_000)
  assert.equal(realNonReasoning.supportsImages, true)
  const realEfficient = catalogEntryOf({ modelId: 'efficient', name: 'Efficient', description: 'Vision · 0.00x Credit' })
  assert.equal(realEfficient.contextWindow, 200_000)
  assert.equal(catalogEntryOf({ modelId: '   ' }), undefined)
  assert.equal(catalogEntryOf({ name: 'no id' }), undefined)
})

test('effort helpers map raw values onto DSH efforts and back', () => {
  assert.equal(effortFromRaw('max'), 'max')
  assert.equal(effortFromRaw('xhigh'), 'max')
  assert.equal(effortFromRaw('minimal'), 'low')
  assert.equal(effortFromRaw('HIGH'), 'high')
  assert.equal(effortFromRaw('enabled'), undefined)
  assert.equal(effortFromRaw('disabled'), undefined)
  assert.equal(effortFromRaw('none'), undefined)
  assert.equal(effortFromRaw('turbo'), undefined)

  assert.deepEqual(effortsFromValues(['xhigh', 'low', 'max', 'medium', 'low', 'bogus']), ['low', 'medium', 'max'])
  assert.deepEqual(effortsFromValues(['minimal', 'high']), ['low', 'high'])
  assert.deepEqual(effortsFromValues([]), [])

  assert.equal(effortValueFor(['low', 'medium', 'high', 'max'], 'max'), 'max')
  assert.equal(effortValueFor(['xhigh', 'max'], 'max'), 'max')
  assert.equal(effortValueFor(['xhigh'], 'max'), 'xhigh')
  assert.equal(effortValueFor(['minimal'], 'low'), 'minimal')
  assert.equal(effortValueFor(['low', 'high'], 'medium'), undefined)
  assert.equal(effortValueFor(['low', 'high'], 'high'), 'high')
  assert.equal(effortValueFor([], 'high'), undefined)

  assert.equal(nearestEffort('max', ['low', 'medium', 'high']), 'high')
  assert.equal(nearestEffort('low', ['medium', 'high']), 'medium')
  assert.equal(nearestEffort('medium', ['low', 'medium', 'high']), 'medium')
  assert.equal(nearestEffort('low', []), 'low')
  assert.deepEqual(EFFORT_NAMES, { low: 'Low', medium: 'Medium', high: 'High', max: 'Max' })
})

test('extractEffortsFromConfigOptions reads flat and grouped select options', () => {
  assert.deepEqual(extractEffortsFromConfigOptions(configOptions), ['low', 'medium', 'high', 'max'])
  assert.deepEqual(extractEffortsFromConfigOptions(configOptions.filter((option) => option.id === 'reasoning_effort')), ['low', 'medium', 'high', 'max'])
  assert.deepEqual(extractEffortsFromConfigOptions(undefined), [])
  const grouped = [{
    id: 'thought_level',
    category: 'thought_level',
    options: [
      { group: 'basic', options: [{ value: 'low' }, { value: 'medium' }] },
      { group: 'advanced', options: [{ value: 'high' }, { value: 'xhigh' }] },
    ],
  }]
  assert.deepEqual(extractEffortsFromConfigOptions(grouped), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(extractEffortsFromConfigOptions([{ id: 'mode', options: [{ value: 'plan' }] }]), [])
})

test('hidden and visible model lists support exact ids and series prefixes', () => {
  assert.equal(isHiddenModel('kmodel_latest', ['kmodel_latest']), true)
  assert.equal(isHiddenModel('kmodel_latest', ['kmodel_*']), true)
  assert.equal(isHiddenModel('qmodel_latest', ['kmodel_*']), false)
  assert.equal(isHiddenModel('qmodel_latest', []), false)
  assert.equal(isListedModel('auto', ['auto']), true)
  assert.equal(isListedModel('auto', ['*']), true)
  assert.equal(isListedModel('auto', ['fast']), false)

  assert.equal(isVisibleModel('auto', ['auto', 'fast'], [], []), true)
  assert.equal(isVisibleModel('kmodel_latest', ['auto', 'fast'], [], []), false)
  assert.equal(isVisibleModel('kmodel_latest', ['auto', 'kmodel_latest'], ['kmodel_*'], []), false, 'hiddenModels wins over advertised')
  assert.equal(isVisibleModel('qmodel_latest', ['qmodel_latest'], [], ['qmodel_*']), true)
  assert.equal(isVisibleModel('kmodel_latest', ['auto', 'fast'], [], ['auto', 'fast']), false)
  assert.equal(isVisibleModel('auto', ['auto', 'fast'], [], ['auto']), true)
  assert.equal(isVisibleModel('auto', [], [], []), true)
  assert.equal(isVisibleModel('auto', [], ['auto'], []), false)
})

test('duplicate display names are disambiguated with the model id', () => {
  assert.equal(disambiguatedModelName('Qwen', 'qwen-plus'), 'Qwen · Qwen-plus')
  assert.equal(disambiguatedModelName('Hy4', 'hy4free'), 'Hy4 · free')
  assert.equal(disambiguatedModelName('Hy4', 'hy4std'), 'Hy4 · std')
  assert.equal(disambiguatedModelName('Hy4', 'hy4'), 'Hy4')
})

test('ModelCatalog observes the captured list, prunes, allows and caches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qoder-catalog-'))
  try {
    const cachePath = join(dir, 'models.json')
    const catalog = new ModelCatalog(cachePath, [], [])
    assert.equal(catalog.observed, false)
    assert.deepEqual([...catalog.list()], [])
    assert.equal(catalog.contextWindowFor('auto'), DEFAULT_CONTEXT_WINDOW)
    assert.equal(catalog.maxAdvertisedContextWindow(), DEFAULT_CONTEXT_WINDOW)

    catalog.setBinarySignature('sig-1')
    const changed = catalog.observe(advertised, [], [], configOptions)
    assert.equal(changed, true)
    assert.equal(catalog.observed, true)
    assert.deepEqual(catalog.list().map((model) => model.modelId), ['auto', 'qmodel_latest', 'kmodel_latest', 'mmodel_latest', 'fast'])
    assert.deepEqual(catalog.available().map((model) => model.id), ['auto', 'qmodel_latest', 'kmodel_latest', 'mmodel_latest', 'fast'])
    assert.ok(catalog.available().every((model) => model.enabled === true))
    assert.deepEqual(catalog.advertisedIds(), ['auto', 'qmodel_latest', 'kmodel_latest', 'mmodel_latest', 'fast'])
    assert.equal(catalog.contextWindowFor('kmodel_latest'), 1_000_000)
    assert.equal(catalog.contextWindowFor('auto'), 200_000)
    assert.equal(catalog.maxAdvertisedContextWindow(), 1_000_000)
    assert.deepEqual([...catalog.effortsFor('mmodel_latest')], ['low', 'medium', 'high'])
    assert.deepEqual([...catalog.effortsFor('fast')], [])
    assert.equal(catalog.effortValueFor('mmodel_latest', 'max'), undefined)
    assert.equal(catalog.effortValueFor('mmodel_latest', 'high'), 'high')
    assert.equal(catalog.allows('auto', [], []), true)
    assert.equal(catalog.allows('ghost', [], []), false)
    assert.equal(catalog.allows('auto', ['auto'], []), false)
    assert.equal(catalog.allows('auto', [], ['fast']), false)
    assert.equal(catalog.allows('fast', [], ['fast']), true)

    const synthesized = catalog.find('ghost')
    assert.equal(synthesized.id, 'ghost')
    assert.equal(synthesized.contextWindow, DEFAULT_CONTEXT_WINDOW)
    assert.equal(synthesized.supportsImages, true)
    assert.deepEqual(synthesized.effortValues, [])

    assert.equal(existsSync(cachePath), true)
    const cached = new ModelCatalog(cachePath, [], [])
    assert.deepEqual(cached.list().map((model) => model.modelId), ['auto', 'qmodel_latest', 'kmodel_latest', 'mmodel_latest', 'fast'])
    assert.equal(cached.hasFreshCacheFor('sig-1'), true)
    assert.equal(cached.hasFreshCacheFor('sig-2'), false)

    // Observation replaces the whole list; hidden entries prune the picker but stay synthesizable.
    catalog.observe(advertised.slice(0, 2), [], [], configOptions)
    assert.deepEqual(catalog.list().map((model) => model.modelId), ['auto', 'qmodel_latest'])
    assert.equal(catalog.allows('fast', [], []), false)

    catalog.observe(advertised, ['mmodel_*', 'fast'], [], configOptions)
    assert.deepEqual(catalog.list().map((model) => model.modelId), ['auto', 'qmodel_latest', 'kmodel_latest'])
    assert.deepEqual(catalog.available().map((model) => [model.id, model.enabled]), [
      ['auto', true], ['qmodel_latest', true], ['kmodel_latest', true],
    ])
    assert.equal(catalog.allows('fast', ['fast'], []), false)

    catalog.observe(advertised, [], ['auto', 'fast'], configOptions)
    assert.deepEqual(catalog.list().map((model) => model.modelId), ['auto', 'fast'])
    assert.deepEqual(catalog.available().map((model) => [model.id, model.enabled]), [
      ['auto', true], ['qmodel_latest', false], ['kmodel_latest', false], ['mmodel_latest', false], ['fast', true],
    ])
    assert.equal(catalog.observe(undefined, [], []), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseCreditMultiplier and creditBadgeFor format Qoder credit multipliers with semantic tones', () => {
  assert.deepEqual(parseCreditMultiplier('Reasoning · Vision · New · 8.00x Credit'), { value: 8, label: '8x' })
  assert.deepEqual(parseCreditMultiplier('Vision · 0.30x Credit'), { value: 0.3, label: '0.3x' })
  assert.deepEqual(parseCreditMultiplier('Reasoning · Vision · New · 0.18x Credit'), { value: 0.18, label: '0.18x' })
  assert.deepEqual(parseCreditMultiplier('Vision · 0.00x Credit'), { value: 0, label: '0x' })
  assert.deepEqual(parseCreditMultiplier('x1.20 credits'), { value: 1.2, label: '1.2x' })
  assert.equal(parseCreditMultiplier('No price listed'), undefined)

  assert.deepEqual(creditBadgeFor('Vision · 0.00x Credit'), { text: { en: 'Free', zh: '免费' }, tone: 'success' })
  assert.deepEqual(creditBadgeFor('Vision · 0.30x Credit'), { text: '0.3x', tone: 'neutral' })
  assert.deepEqual(creditBadgeFor('Reasoning · Vision · New · 1.00x Credit'), { text: '1x', tone: 'info' })
  assert.deepEqual(creditBadgeFor('Reasoning · Vision · New · 4.00x Credit'), { text: '4x', tone: 'warning' })
  assert.deepEqual(creditBadgeFor('Reasoning · Vision · New · 8.00x Credit'), { text: '8x', tone: 'warning' })
  assert.equal(creditBadgeFor(''), undefined)
})
