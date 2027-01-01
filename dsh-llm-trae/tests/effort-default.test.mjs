import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TraeAdapter } from '../lib/adapter.js'
import { TraeCatalog } from '../lib/catalog.js'

const CRED = { accessToken: 'token-1', uid: 'u-1' }

function gateway(byFunction) {
  return async (url, init) => {
    const sUrl = String(url)
    if (sUrl.includes('/api/ide/v1/get_detail_param')) {
      const fn = JSON.parse(init.body).function
      return new Response(JSON.stringify({ config_info_list: byFunction[fn] ?? [] }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: { list: [] } }), { status: 200 })
  }
}

const THINKING = { support_thinking: true, options: ['light', 'high', 'extra_high'], default_level: 'high' }

/** Build an adapter whose catalog holds one Max-Mode-capable model. */
async function adapterWith(defaultEffort, runtimeOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trae-def-'))
  const catalog = new TraeCatalog(dir)
  await catalog.refreshFromAccount(CRED, gateway({
    solo_agent_remote: [{
      config_name: 'thinker',
      context_window_tokens: { dev: 200000, max: 1000000 },
      display_config: { display_name: 'Thinker', max_mode: true },
      reasoning_effort_config: THINKING,
      model_detail_list: [{ model_name: 'thinker__max', max_tokens: 64000 }],
    }],
  }))
  const runtime = {
    awaitInitialCatalog: async () => {},
    defaultEffort: () => defaultEffort,
    contextWindowFor: () => catalog.find('thinker').contextWindow,
    config: { hiddenModels: [] },
    visibleModels: () => [],
    catalog,
    ...runtimeOverrides,
  }
  return { adapter: new TraeAdapter(runtime, 'TRAE', () => true), dir }
}

test('a max default resolves to the top thinking tier, not Max Mode', async () => {
  const { adapter, dir } = await adapterWith('max')
  try {
    const resolved = await adapter.resolveModel('trae', 'thinker')
    // `max` is the context switch; the default must stay a thinking strength.
    assert.equal(resolved.reasoning.defaultEffort, 'xhigh')
    // The tier is still offered, just not pre-selected.
    assert.deepEqual(resolved.reasoning.efforts.map(e => e.id), ['low', 'high', 'xhigh', 'max'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a low default resolves to the model top tier only when it asks for it', async () => {
  const { adapter, dir } = await adapterWith('low')
  try {
    const resolved = await adapter.resolveModel('trae', 'thinker')
    assert.equal(resolved.reasoning.defaultEffort, 'low')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a model without a max tier is unaffected by a max default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-def-'))
  try {
    const catalog = new TraeCatalog(dir)
    await catalog.refreshFromAccount(CRED, gateway({
      solo_agent_remote: [{
        config_name: 'plain',
        display_config: { display_name: 'Plain' },
        reasoning_effort_config: { support_thinking: true, options: ['light', 'high'], default_level: 'high' },
      }],
    }))
    const runtime = {
      awaitInitialCatalog: async () => {},
      defaultEffort: () => 'max',
      contextWindowFor: () => 200000,
      config: { hiddenModels: [] },
      visibleModels: () => [],
      catalog,
    }
    const adapter = new TraeAdapter(runtime, 'TRAE', () => true)
    const resolved = await adapter.resolveModel('trae', 'plain')
    assert.deepEqual(resolved.reasoning.efforts.map(e => e.id), ['low', 'high'])
    assert.equal(resolved.reasoning.defaultEffort, 'high')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
