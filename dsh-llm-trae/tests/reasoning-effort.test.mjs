import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { effortLevelFor, TraeCatalog } from '../lib/catalog.js'
import { buildTraeChatBody } from '../lib/trae-client.js'

const CRED = { accessToken: 'token-1', uid: 'u-1' }

function catalogResponse(entries) {
  return new Response(JSON.stringify({ config_info_list: entries }), { status: 200 })
}

/** Fake gateway: `byFunction` maps a directory function to its raw entries. */
function gateway(byFunction) {
  return async (url, init) => {
    const sUrl = String(url)
    if (sUrl.includes('/api/ide/v1/get_detail_param')) {
      const fn = JSON.parse(init.body).function
      return catalogResponse(byFunction[fn] ?? [])
    }
    if (sUrl.includes('/api/remote/v1/models')) {
      return new Response(JSON.stringify({ code: 0, data: { list: [] } }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
}

const MODERN_THINKING = {
  support_thinking: true,
  options: ['light', 'high', 'extra_high'],
  default_level: 'high',
}

test('catalog reads the modern reasoning_effort_config shape into DSH efforts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-effort-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000, max: 1000000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash' },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('deepseek-v4.1-flash')
    assert.deepEqual(entry.efforts, ['low', 'high', 'xhigh'])
    assert.equal(entry.defaultEffort, 'high')
    assert.deepEqual(entry.effortLevels, { low: 'light', high: 'high', xhigh: 'extra_high' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catalog keeps the legacy display_config shape working', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-effort-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'legacy-model',
        display_config: {
          display_name: 'Legacy',
          reasoning_effort_options: ['low', 'medium', 'high'],
          default_reasoning_effort: 'medium',
        },
      }],
    }))
    const entry = catalog.find('legacy-model')
    assert.deepEqual(entry.efforts, ['low', 'medium', 'high'])
    assert.equal(entry.defaultEffort, 'medium')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an explicit support_thinking:false hides every level', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-effort-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'plain-model',
        display_config: { display_name: 'Plain' },
        reasoning_effort_config: { support_thinking: false },
      }],
    }))
    const entry = catalog.find('plain-model')
    assert.deepEqual(entry.efforts, [])
    assert.equal(entry.defaultEffort, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-function merge adopts thinking levels the routing function denies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-effort-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'deepseek-v4.1-flash',
        display_config: { display_name: 'DeepSeek-V4.1-Flash' },
        reasoning_effort_config: { support_thinking: false },
      }],
      solo_agent_remote: [{
        config_name: 'deepseek-v4.1-flash',
        display_config: { display_name: 'DeepSeek-V4.1-Flash' },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('deepseek-v4.1-flash')
    // Routing stays on the priority function; only the thinking config is adopted.
    assert.equal(entry.wireFunction, 'solo_work_remote')
    assert.deepEqual(entry.efforts, ['low', 'high', 'xhigh'])
    assert.deepEqual(entry.effortLevels, { low: 'light', high: 'high', xhigh: 'extra_high' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-function merge adopts the image support the routing function denies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-image-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'minimax-m4',
        context_window_tokens: { dev: 200000 },
        display_config: { display_name: 'MiniMax-M4', multimodal: false },
      }],
      solo_work_lite: [{
        config_name: 'minimax-m4',
        context_window_tokens: { dev: 200000 },
        display_config: { display_name: 'MiniMax-M4', multimodal: true },
      }],
    }))
    const entry = catalog.find('minimax-m4')
    // The routing function stays the priority one — it serves the image turn
    // regardless — but the model is advertised as image-capable.
    assert.equal(entry.wireFunction, 'solo_work_remote')
    assert.equal(entry.supportsImages, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-function merge keeps a model text-only when no function claims images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-noimage-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'text-only-model',
        display_config: { display_name: 'Text Only', multimodal: false },
      }],
      solo_agent_remote: [{
        config_name: 'text-only-model',
        display_config: { display_name: 'Text Only', multimodal: false },
      }],
    }))
    assert.equal(catalog.find('text-only-model').supportsImages, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('effortLevelFor maps DSH efforts onto TRAE wording and falls back to the nearest level', () => {
  const entry = {
    id: 'm',
    name: 'm',
    wireConfigName: 'm',
    wireFunction: 'solo_work_remote',
    contextWindow: 200000,
    devContextWindow: 200000,
    maxContextWindow: 200000,
    supportsImages: false,
    creditsText: '',
    efforts: ['low', 'high', 'xhigh'],
    defaultEffort: 'high',
    effortLevels: { low: 'light', high: 'high', xhigh: 'extra_high' },
  }
  assert.equal(effortLevelFor(entry, 'low'), 'light')
  assert.equal(effortLevelFor(entry, 'high'), 'high')
  assert.equal(effortLevelFor(entry, 'xhigh'), 'extra_high')
  // `max` and `minimal` are off-scale for TRAE: clamp to the closest advertised level.
  assert.equal(effortLevelFor(entry, 'max'), 'extra_high')
  assert.equal(effortLevelFor(entry, 'minimal'), 'light')
  assert.equal(effortLevelFor(entry, undefined), 'high')
  assert.equal(effortLevelFor({ ...entry, efforts: [] }, 'high'), undefined)
})

const MODEL = {
  id: 'deepseek-v4.1-flash',
  name: 'DeepSeek-V4.1-Flash',
  wireConfigName: 'deepseek-v4.1-flash',
  wireFunction: 'solo_work_remote',
  contextWindow: 200000,
  devContextWindow: 200000,
  maxContextWindow: 200000,
  supportsImages: true,
  creditsText: '',
  efforts: ['low', 'high', 'xhigh'],
  defaultEffort: 'high',
  effortLevels: { low: 'light', high: 'high', xhigh: 'extra_high' },
}

function request(reasoningEffort) {
  return {
    provider: 'trae',
    model: 'deepseek-v4.1-flash',
    reasoningEffort,
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }
}

test('buildTraeChatBody sends the TRAE level, not the DSH effort id', async () => {
  const body = await buildTraeChatBody(request('xhigh'), MODEL)
  assert.equal(body.reasoning_effort, 'extra_high')
  assert.equal(body.config_name, 'deepseek-v4.1-flash')
  const low = await buildTraeChatBody(request('low'), MODEL)
  assert.equal(low.reasoning_effort, 'light')
})

test('buildTraeChatBody omits reasoning_effort for a model without thinking control', async () => {
  const silent = { ...MODEL, efforts: [], defaultEffort: undefined, effortLevels: undefined }
  const body = await buildTraeChatBody(request('xhigh'), silent)
  assert.equal('reasoning_effort' in body, false)
})

test('buildTraeChatBody keeps the body free of a level when no effort is requested', async () => {
  const body = await buildTraeChatBody(request(undefined), MODEL)
  assert.equal('reasoning_effort' in body, false)
})

// --- Max Mode: TRAE's top tier is a long-context switch, not a thinking level ---

test('Max Mode appends a max tier backed by the extra_high thinking level', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-max-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_agent_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000, max: 1000000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash', max_mode: true },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('deepseek-v4.1-flash')
    assert.deepEqual(entry.efforts, ['low', 'high', 'xhigh', 'max'])
    assert.equal(entry.maxMode, true)
    assert.equal(entry.maxContextWindow, 1000000)
    // `max` reuses the model's top thinking level; the context switch rides along.
    assert.equal(effortLevelFor(entry, 'max'), 'extra_high')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Max Mode needs both the switch and a max context budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-max-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_agent_remote: [
        // switch on, no budget advertised -> cannot honour it
        { config_name: 'no-budget', display_config: { max_mode: true }, reasoning_effort_config: MODERN_THINKING },
        // budget advertised, switch off -> ordinary model
        { config_name: 'no-switch', context_window_tokens: { dev: 200000, max: 1000000 }, display_config: { max_mode: false }, reasoning_effort_config: MODERN_THINKING },
      ],
    }))
    assert.equal(catalog.find('no-budget').maxMode, undefined)
    assert.deepEqual(catalog.find('no-budget').efforts, ['low', 'high', 'xhigh'])
    assert.equal(catalog.find('no-switch').maxMode, undefined)
    assert.deepEqual(catalog.find('no-switch').efforts, ['low', 'high', 'xhigh'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-function merge adopts Max Mode the routing function denies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-max-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash', max_mode: false },
        reasoning_effort_config: { support_thinking: false },
      }],
      solo_agent_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000, max: 1000000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash', max_mode: true },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('deepseek-v4.1-flash')
    assert.equal(entry.wireFunction, 'solo_work_remote')
    assert.equal(entry.maxMode, true)
    assert.equal(entry.maxModeFunction, 'solo_agent_remote')
    assert.equal(entry.maxContextWindow, 1000000)
    assert.deepEqual(entry.efforts, ['low', 'high', 'xhigh', 'max'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildTraeChatBody turns Max Mode on only for the max tier', async () => {
  const maxModel = { ...MODEL, efforts: ['low', 'high', 'xhigh', 'max'], maxMode: true, maxContextWindow: 1000000 }
  const maxBody = await buildTraeChatBody(request('max'), maxModel)
  assert.deepEqual(maxBody.model_auto_selection, { strategy: 'max' })
  assert.equal(maxBody.context_window_size, 1000000)
  // The thinking level still travels, mapped back to TRAE's top level.
  assert.equal(maxBody.reasoning_effort, 'extra_high')

  for (const effort of ['low', 'high', 'xhigh']) {
    const body = await buildTraeChatBody(request(effort), maxModel)
    assert.equal('model_auto_selection' in body, false, `${effort} must not enable Max Mode`)
    assert.equal('context_window_size' in body, false)
  }

  // A model without Max Mode never sends the switch, even when asked for max.
  const plain = await buildTraeChatBody(request('max'), MODEL)
  assert.equal('model_auto_selection' in plain, false)
  assert.equal(plain.reasoning_effort, 'extra_high')
})

test('catalog reads both model variants and keeps the dev ceiling as the default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-max-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_agent_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000, max: 1000000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash', max_mode: true },
        reasoning_effort_config: MODERN_THINKING,
        model_detail_list: [
          { model_name: 'deepseek-v4.1-flash__dev', max_tokens: 32000, prompt_max_tokens: 168000 },
          { model_name: 'deepseek-v4.1-flash__max', max_tokens: 64000, prompt_max_tokens: 936000 },
        ],
      }],
    }))
    const entry = catalog.find('deepseek-v4.1-flash')
    // The default ceiling stays the dev variant's, valid on both variants.
    assert.equal(entry.maxTokens, 32000)
    assert.equal(entry.maxWireModel, 'deepseek-v4.1-flash__max')
    assert.equal(entry.maxModeMaxTokens, 64000)
    assert.equal(entry.contextWindow, 1000000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildTraeChatBody routes the max tier through the advertising function and __max variant', async () => {
  const model = {
    ...MODEL,
    maxMode: true,
    maxModeFunction: 'solo_agent_remote',
    maxWireModel: 'deepseek-v4.1-flash__max',
    maxModeMaxTokens: 64000,
  }
  const body = await buildTraeChatBody(request('max'), model)
  assert.equal(body.function, 'solo_agent_remote')
  assert.equal(body.model, 'deepseek-v4.1-flash__max')
  // config_name must never carry the `__max` suffix: the gateway rejects it.
  assert.equal(body.config_name, 'deepseek-v4.1-flash')
  assert.equal(body.max_tokens, 64000)

  const lower = await buildTraeChatBody(request('high'), model)
  assert.equal(lower.function, 'solo_work_remote')
  assert.equal(lower.model, 'deepseek-v4.1-flash')
  assert.equal('max_tokens' in lower, false)
})

test('Max Mode is withheld when the max budget does not exceed the dev budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-max-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_agent_remote: [{
        config_name: 'flat-model',
        // The switch is on, but the variant is the same size: the tier would be a no-op.
        context_window_tokens: { dev: 184000, max: 184000 },
        display_config: { display_name: 'Flat', max_mode: true },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('flat-model')
    assert.equal(entry.maxMode, undefined)
    assert.deepEqual(entry.efforts, ['low', 'high', 'xhigh'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Max Mode adopted across functions still respects a level-less model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-max-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'silent-model',
        context_window_tokens: { dev: 200000 },
        display_config: { display_name: 'Silent', max_mode: false },
        reasoning_effort_config: { support_thinking: false },
      }],
      solo_agent_remote: [{
        config_name: 'silent-model',
        context_window_tokens: { dev: 200000, max: 1000000 },
        display_config: { display_name: 'Silent', max_mode: true },
        reasoning_effort_config: { support_thinking: false },
      }],
    }))
    const entry = catalog.find('silent-model')
    // Max Mode exists on the wire, but a level-less model keeps an empty picker.
    assert.equal(entry.maxMode, true)
    assert.deepEqual(entry.efforts, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a level-carrying turn is routed to the function that advertises the level', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-route-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_work_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash' },
        reasoning_effort_config: { support_thinking: false },
      }],
      solo_agent_remote: [{
        config_name: 'deepseek-v4.1-flash',
        context_window_tokens: { dev: 200000, max: 1000000 },
        display_config: { display_name: 'DeepSeek-V4.1-Flash', max_mode: true },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('deepseek-v4.1-flash')
    assert.equal(entry.wireFunction, 'solo_work_remote')
    assert.equal(entry.effortFunction, 'solo_agent_remote')

    // A level-carrying turn follows the levels to the advertising function.
    const withLevel = await buildTraeChatBody(request('high'), entry)
    assert.equal(withLevel.function, 'solo_agent_remote')
    assert.equal(withLevel.reasoning_effort, 'high')

    // A turn with no level keeps the cheaper priority routing.
    const plain = await buildTraeChatBody(request(undefined), entry)
    assert.equal(plain.function, 'solo_work_remote')
    assert.equal('reasoning_effort' in plain, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a model whose own function publishes the levels keeps its routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-route-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_agent_remote: [{
        config_name: 'native-thinker',
        context_window_tokens: { dev: 200000 },
        display_config: { display_name: 'Native' },
        reasoning_effort_config: MODERN_THINKING,
      }],
    }))
    const entry = catalog.find('native-thinker')
    assert.equal(entry.effortFunction, 'solo_agent_remote')
    const body = await buildTraeChatBody(request('low'), entry)
    assert.equal(body.function, 'solo_agent_remote')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
