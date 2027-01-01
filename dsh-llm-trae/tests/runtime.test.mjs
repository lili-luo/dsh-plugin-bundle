import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TraeAdapter } from '../lib/adapter.js'
import { Config } from '../lib/config.js'
import { TraeRuntime } from '../lib/runtime.js'

function sseResponse(frames) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f))
      controller.close()
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function makeConfig(configDir, overrides = {}) {
  return Config({ configDir, warmup: false, ...overrides })
}

test('TraeRuntime merges dual-pool catalog, tracks credits (ep=1 excluded, pid=209 included), and checks in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-rt-test-'))
  try {
    let checkinDone = false
    const nowSec = Math.floor(Date.now() / 1000)
    const fetchImpl = async (url, init) => {
      const sUrl = String(url)
      if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
        return new Response(JSON.stringify({ Result: { UserID: 'u-1', ScreenName: 'Alice' } }), { status: 200 })
      }
      if (sUrl.includes('/api/ide/v1/get_detail_param')) {
        const body = JSON.parse(init.body)
        if (body.function === 'solo_work_remote') {
          return new Response(JSON.stringify({
            config_info_list: [
              {
                config_name: 'DeepSeek-V4.1-Flash',
                context_window_tokens: { dev: 200000, max: 1000000 },
                model_detail_list: [{ max_tokens: 128000 }],
                display_config: {
                  display_name: 'DeepSeek-V4.1-Flash',
                  multimodal: true,
                  reasoning_effort_options: ['low', 'medium', 'high'],
                  default_reasoning_effort: 'high',
                },
                display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.11 } } }),
              },
              {
                config_name: 'custom_model_99',
                display_config: { display_name: 'custom', is_custom_model: true },
              },
            ],
          }), { status: 200 })
        }
        if (body.function === 'solo_coder') {
          return new Response(JSON.stringify({
            config_info_list: [
              {
                config_name: 'DeepSeek-V4-Pro',
                context_window_tokens: { dev: 200000, max: 1000000 },
                display_config: { display_name: 'DeepSeek-V4-Pro', multimodal: true },
              },
            ],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ config_info_list: [] }), { status: 200 })
      }
      if (sUrl.includes('/api/remote/v1/models')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            list: [{
              function: 'solo_agent',
              models: [{ name: 'DeepSeek-V4-Pro', features: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.51 } } }) }],
            }],
          },
        }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/pay/web_user_ent_usage')) {
        return new Response(JSON.stringify({
          user_entitlement_pack_list: [
            {
              group_name: '每月登录积分',
              expire_time: nowSec + 86400 * 5,
              entitlement_base_info: { available_endpoint: 0, product_id: 221, entitlement_id: 'e1', quota: { credits_limit: 500 } },
              usage: { credits_amount: 40 },
            },
            {
              group_name: '每日签到',
              expire_time: nowSec + 86400 * 2,
              entitlement_base_info: { available_endpoint: 0, product_id: 209, entitlement_id: 'e2', quota: { credits_limit: 200 } },
              usage: {},
            },
            {
              group_name: '客户端专用',
              expire_time: nowSec + 86400 * 2,
              entitlement_base_info: { available_endpoint: 1, product_id: 208, entitlement_id: 'e3', quota: { credits_limit: 300 } },
              usage: {},
            },
          ],
        }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/ug/checkin_credits/status')) {
        return new Response(JSON.stringify({ code: 0, checked_in: checkinDone, credits: 100, enable: true }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/ug/checkin_credits/claim')) {
        checkinDone = true
        return new Response(JSON.stringify({ code: 0, success: true }), { status: 200 })
      }
      throw new Error(`Unexpected URL ${sUrl}`)
    }

    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl })
    await rt.importToken('acc-1', 'jwt-token-1')
    await rt.warmupOnBoot()

    const adapter = new TraeAdapter(rt, 'TRAE', () => true)
    const listed = await adapter.listModels('trae')
    assert.equal(listed.length, 2)
    assert.equal(listed[0].description, 'x0.11 credits via TRAE SOLO')
    assert.equal(listed[1].description, 'x0.51 credits via TRAE SOLO')

    const status = rt.status()
    assert.equal(status.availableModels.length, 2)
    assert.deepEqual(status.availableModels, [
      { id: 'DeepSeek-V4.1-Flash', name: 'x0.11 credits', enabled: true },
      { id: 'DeepSeek-V4-Pro', name: 'x0.51 credits', enabled: true },
    ])

    rt.configure({ visibleModels: ['DeepSeek-V4.1-Flash'] })
    assert.deepEqual(rt.status().availableModels, [
      { id: 'DeepSeek-V4.1-Flash', name: 'x0.11 credits', enabled: true },
      { id: 'DeepSeek-V4-Pro', name: 'x0.51 credits', enabled: false },
    ])
    const narrowed = await adapter.listModels('trae')
    assert.deepEqual(narrowed.map(m => m.id), ['DeepSeek-V4.1-Flash'])

    rt.configure({ visibleModels: [] })
    assert.equal(rt.status().availableModels.every(m => m.enabled), true)

    const resolved = await adapter.resolveModel('trae', 'DeepSeek-V4.1-Flash')
    assert.equal(resolved.context.contextWindow, 1_000_000)
    assert.equal(resolved.defaultMaxTokens, 128_000)

    const credits = await rt.creditsFor({ accountId: 'acc-1' })
    assert.equal(credits.usable, 660)
    assert.equal(credits.unusable, 300)

    const ck = await rt.checkin.run({ accountId: 'acc-1', trigger: 'manual' })
    assert.equal(ck.ok, true)
    assert.equal(ck.claimed, 1)
    assert.equal(ck.results[0].creditsAdded, 100)

    const ck2 = await rt.checkin.run({ accountId: 'acc-1', trigger: 'manual' })
    assert.equal(ck2.already, 1)
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeRuntime fails over across accounts on 4017/4008/401 and does NOT fail over on 4001 client rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-failover-test-'))
  try {
    const calls = []
    const fetchImpl = async (url, init) => {
      const sUrl = String(url)
      if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
        const tok = init.headers['X-Cloudide-Token']
        return new Response(JSON.stringify({ Result: { UserID: `uid-${tok}`, ScreenName: tok } }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/pay/web_user_ent_usage')) {
        return new Response(JSON.stringify({ user_entitlement_pack_list: [] }), { status: 200 })
      }
      if (sUrl.includes('/api/ide/v1/get_detail_param')) {
        return new Response(JSON.stringify({ config_info_list: [] }), { status: 200 })
      }
      if (sUrl.includes('/api/agent/v3/llm_utils_chat')) {
        const tok = init.headers['X-Ide-Token']
        const body = JSON.parse(init.body)
        calls.push({ tok, model: body.model })
        if (body.model === 'bad-model') {
          return sseResponse(['event: error\ndata: {"code":4001,"message":"config rejected"}\n\n'])
        }
        if (tok === 'tok-a') {
          return sseResponse([
            'event: metadata\ndata: {"model":""}\n\n',
            'event: error\ndata: {"code":4017,"message":"risk limit"}\n\n',
          ])
        }
        return sseResponse([
          'event: output\ndata: {"response":"from-b"}\n\n',
          'event: done\ndata: {"finish_reason":"stop"}\n\n',
        ])
      }
      throw new Error(`Unexpected ${sUrl}`)
    }

    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl })
    await rt.importToken('acc-a', 'tok-a')
    await rt.importToken('acc-b', 'tok-b')

    const adapter = new TraeAdapter(rt, 'TRAE', () => true)
    const chunks = []
    for await (const c of adapter.stream({
      provider: 'trae',
      model: 'DeepSeek-V4.1-Flash',
      sessionId: 'sess-1',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
    })) {
      chunks.push(c)
    }
    assert.deepEqual(calls.map(c => c.tok), ['tok-a', 'tok-b'])
    assert.equal(chunks.find(c => c.type === 'text-delta').text, 'from-b')
    assert.equal(chunks.at(-1).reason.kind, 'stop')

    // Client error 4001 must NOT fail over to another account.
    calls.length = 0
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        provider: 'trae',
        model: 'bad-model',
        sessionId: 'sess-1',
        messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
      })) { /* consume */ }
    }, /4001/)
    assert.equal(calls.length, 1)
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeRuntime credit-expiry-first policy selects account expiring soonest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-expiry-test-'))
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const usedTokens = []
    const fetchImpl = async (url, init) => {
      const sUrl = String(url)
      if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
        const tok = init.headers['X-Cloudide-Token']
        return new Response(JSON.stringify({ Result: { UserID: `u-${tok}`, ScreenName: tok } }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/pay/web_user_ent_usage')) {
        const tok = init.headers.Authorization.replace('Cloud-IDE-JWT ', '')
        const exp = tok === 'tok-soon' ? nowSec + 86400 * 2 : nowSec + 86400 * 60
        return new Response(JSON.stringify({
          user_entitlement_pack_list: [{
            group_name: 'pack',
            expire_time: exp,
            entitlement_base_info: { available_endpoint: 0, product_id: 221, entitlement_id: tok, quota: { credits_limit: 500 } },
            usage: {},
          }],
        }), { status: 200 })
      }
      if (sUrl.includes('/api/agent/v3/llm_utils_chat')) {
        usedTokens.push(init.headers['X-Ide-Token'])
        return sseResponse(['event: output\ndata: {"response":"ok"}\n\n', 'event: done\ndata: {"finish_reason":"stop"}\n\n'])
      }
      return new Response('{}', { status: 200 })
    }

    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl })
    await rt.importToken('acc-far', 'tok-far')
    await rt.importToken('acc-soon', 'tok-soon')
    await rt.creditsFor({ accountId: 'acc-far', force: true })
    await rt.creditsFor({ accountId: 'acc-soon', force: true })

    for await (const _ of rt.stream({
      provider: 'trae',
      model: 'glm-5.2',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
    })) { /* consume */ }

    assert.deepEqual(usedTokens, ['tok-soon'])
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeCatalog falls back from "-" display_name to id and disambiguates duplicate names in listModels()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-names-test-'))
  try {
    const fetchImpl = async (url, init) => {
      const sUrl = String(url)
      if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
        return new Response(JSON.stringify({ Result: { UserID: 'u-1', ScreenName: 'Alice' } }), { status: 200 })
      }
      if (sUrl.includes('/api/ide/v1/get_detail_param')) {
        const body = JSON.parse(init.body)
        if (body.function === 'solo_work_remote') {
          return new Response(JSON.stringify({
            config_info_list: [
              {
                config_name: 'sagitta',
                display_config: { display_name: '-' },
                display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.4 } } }),
              },
              {
                config_name: 'Doubao-Seed-2.1-Turbo',
                display_config: { display_name: 'Seed-2.1-Turbo' },
                display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.2 } } }),
              },
              {
                config_name: 'Doubao-Seed-2.1-Turbo-auto',
                display_config: { display_name: 'Seed-2.1-Turbo' },
              },
            ],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ config_info_list: [] }), { status: 200 })
      }
      if (sUrl.includes('/api/remote/v1/models')) {
        return new Response(JSON.stringify({ code: 0, data: { list: [] } }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/pay/web_user_ent_usage')) {
        return new Response(JSON.stringify({ user_entitlement_pack_list: [] }), { status: 200 })
      }
      throw new Error(`Unexpected URL ${sUrl}`)
    }

    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl })
    await rt.importToken('acc-1', 'jwt-token-1')
    await rt.warmupOnBoot()

    const adapter = new TraeAdapter(rt, 'TRAE', () => true)
    const listed = await adapter.listModels('trae')
    assert.deepEqual(
      listed.map(m => ({ id: m.id, name: m.name })),
      [
        { id: 'sagitta', name: 'sagitta' },
        { id: 'Doubao-Seed-2.1-Turbo', name: 'Seed-2.1-Turbo · Doubao-Seed-2.1-Turbo' },
        { id: 'Doubao-Seed-2.1-Turbo-auto', name: 'Seed-2.1-Turbo · Doubao-Seed-2.1-Turbo-auto' },
      ],
    )
    assert.equal(rt.status().availableModels[0].name, 'x0.4 credits')
    assert.equal(
      rt.status().availableModels.find(model => model.id === 'Doubao-Seed-2.1-Turbo').name,
      'x0.2 credits',
    )
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveModel keeps the requested id when another entry uses it as a display name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-id-collision-test-'))
  try {
    const fetchImpl = async (url, init) => {
      const sUrl = String(url)
      if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
        return new Response(JSON.stringify({ Result: { UserID: 'u-1', ScreenName: 'Alice' } }), { status: 200 })
      }
      if (sUrl.includes('/api/ide/v1/get_detail_param')) {
        const body = JSON.parse(init.body)
        if (body.function === 'solo_work_remote') {
          return new Response(JSON.stringify({
            config_info_list: [
              {
                config_name: 'seed-code-pro-0430',
                context_window_tokens: { dev: 100_000, max: 111_000 },
                display_config: { display_name: 'Doubao-Seed-2.1-Pro', multimodal: true },
              },
              {
                config_name: 'Doubao-Seed-2.1-Pro',
                context_window_tokens: { dev: 200_000, max: 222_000 },
                display_config: { display_name: 'Seed-2.1-Pro-0915', multimodal: true },
              },
              {
                config_name: 'DeepSeek-V4-Flash-Official',
                context_window_tokens: { dev: 100_000, max: 333_000 },
                display_config: { display_name: 'DeepSeek-V4-Flash' },
              },
              {
                config_name: 'DeepSeek-V4-Flash',
                context_window_tokens: { dev: 200_000, max: 444_000 },
                display_config: { display_name: 'DeepSeek-V4-Flash' },
              },
            ],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ config_info_list: [] }), { status: 200 })
      }
      if (sUrl.includes('/api/remote/v1/models')) {
        return new Response(JSON.stringify({ code: 0, data: { list: [] } }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/pay/web_user_ent_usage')) {
        return new Response(JSON.stringify({ user_entitlement_pack_list: [] }), { status: 200 })
      }
      throw new Error(`Unexpected URL ${sUrl}`)
    }

    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl })
    await rt.importToken('acc-1', 'jwt-token-1')
    await rt.warmupOnBoot()
    const adapter = new TraeAdapter(rt, 'TRAE', () => true)

    const pro = await adapter.resolveModel('trae', 'Doubao-Seed-2.1-Pro')
    assert.equal(pro.id, 'Doubao-Seed-2.1-Pro')
    assert.equal(pro.name, 'Seed-2.1-Pro-0915')
    assert.equal(pro.context.contextWindow, 222_000)

    const alias = await adapter.resolveModel('trae', 'seed-code-pro-0430')
    assert.equal(alias.id, 'seed-code-pro-0430')
    assert.equal(alias.name, 'Doubao-Seed-2.1-Pro')
    assert.equal(alias.context.contextWindow, 111_000)

    const flash = await adapter.resolveModel('trae', 'DeepSeek-V4-Flash')
    assert.equal(flash.id, 'DeepSeek-V4-Flash')
    assert.equal(flash.context.contextWindow, 444_000)

    const ids = rt.status().availableModels.map(model => model.id)
    assert.ok(ids.includes('Doubao-Seed-2.1-Pro'))
    assert.ok(ids.includes('seed-code-pro-0430'))
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function streamOptions(model = 'DeepSeek-V4.1-Flash') {
  return {
    provider: 'trae',
    model,
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  }
}

async function drainStream(iterable) {
  for await (const _ of iterable) { /* consume */ }
}

async function captureStreamError(iterable) {
  try {
    await drainStream(iterable)
  } catch (error) {
    return error
  }
  assert.fail('expected stream to fail')
}

function poolFetch({ chat } = {}) {
  return async (url, init) => {
    const sUrl = String(url)
    if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
      const tok = init.headers['X-Cloudide-Token']
      return new Response(JSON.stringify({ Result: { UserID: `uid-${tok}`, ScreenName: tok } }), { status: 200 })
    }
    if (sUrl.includes('/api/agent/v3/llm_utils_chat')) {
      return chat(init)
    }
    return new Response('{}', { status: 200 })
  }
}

test('TraeRuntime reports MISSING_CREDENTIAL when no account is signed in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-missing-cred-'))
  try {
    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl: poolFetch() })
    const error = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(error.code, 'MISSING_CREDENTIAL')
    assert.match(error.message, /No TRAE account is signed in/)
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeRuntime reports MODEL_UNSUPPORTED when signed-in accounts exclude the model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-model-unsupported-'))
  try {
    const rt = new TraeRuntime({ config: makeConfig(dir), fetchImpl: poolFetch() })
    await rt.importToken('acc-1', 'tok-a')
    rt.configure({
      accounts: [{
        id: 'acc-1',
        displayName: 'a',
        enabled: true,
        contextWindow: 0,
        visibleModels: ['other-model'],
        priority: 1,
        weight: 1,
      }],
    })
    const error = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(error.code, 'MODEL_UNSUPPORTED')
    assert.match(error.message, /No enabled TRAE account allows model/)
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeRuntime keeps RATE_LIMIT after SOLO 4011 cooldown instead of AUTH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-cooldown-rate-'))
  try {
    const rt = new TraeRuntime({
      config: makeConfig(dir),
      fetchImpl: poolFetch({
        chat: () => sseResponse([
          'event: error\ndata: {"code":4011,"message":"We\'re sorry, your requests have exceeded the rate limit. Please wait and try again later."}\n\n',
        ]),
      }),
    })
    await rt.importToken('acc-1', 'tok-a')

    const first = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(first.code, 'RATE_LIMIT')
    assert.match(first.message, /4011/)

    const cooled = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(cooled.code, 'RATE_LIMIT')
    assert.equal(cooled.kind, 'soft_rate')
    assert.equal(cooled.status, 429)
    assert.ok(cooled.retryAfterMs > 0)
    assert.match(cooled.message, /cooling down/)
    assert.match(cooled.message, /4011/)
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TraeRuntime keeps AUTH after credential cooldown and QUOTA after credit cooldown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trae-cooldown-auth-quota-'))
  try {
    let mode = 'auth'
    const rt = new TraeRuntime({
      config: makeConfig(dir),
      fetchImpl: poolFetch({
        chat: () => {
          if (mode === 'auth') {
            return new Response('unauthorized', { status: 401 })
          }
          return sseResponse(['event: error\ndata: {"code":4008,"message":"quota exhausted"}\n\n'])
        },
      }),
    })
    await rt.importToken('acc-auth', 'tok-auth')

    const firstAuth = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(firstAuth.code, 'AUTH')
    const cooledAuth = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(cooledAuth.code, 'AUTH')
    assert.match(cooledAuth.message, /cooling down/)

    mode = 'quota'
    await rt.importToken('acc-quota', 'tok-quota')
    rt.configure({
      accounts: [
        { id: 'acc-auth', displayName: 'auth', enabled: false, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-quota', displayName: 'quota', enabled: true, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ],
    })

    const firstQuota = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(firstQuota.code, 'QUOTA')
    const cooledQuota = await captureStreamError(rt.stream(streamOptions()))
    assert.equal(cooledQuota.code, 'QUOTA')
    assert.equal(cooledQuota.kind, 'hard_credit')
    assert.match(cooledQuota.message, /cooling down/)
    await rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
