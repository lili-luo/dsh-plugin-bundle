import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TraeError } from '../lib/failure.js'
import {
  fetchSettledSessionUsage,
  mergeSettledCacheIntoUsage,
  parseSessionUsageResponse,
  shouldBackfillSessionCache,
} from '../lib/session-usage.js'
import { decodeTraeEvent, normalizeUsageToDsh, SseDecoder } from '../lib/sse.js'
import { buildTraeChatBody, openTraeChatStream } from '../lib/trae-client.js'

const SAMPLE_MODEL = {
  id: 'DeepSeek-V4.1-Flash',
  name: 'DeepSeek-V4.1-Flash',
  wireConfigName: 'DeepSeek-V4.1-Flash',
  wireFunction: 'solo_work_remote',
  contextWindow: 1_000_000,
  devContextWindow: 200_000,
  maxContextWindow: 1_000_000,
  maxTokens: 128_000,
  supportsImages: true,
  creditsText: '',
  efforts: ['low', 'medium', 'high'],
  defaultEffort: 'high',
}

function sseResponse(frames) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of frames) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

test('SseDecoder handles CRLF, split chunks, and multi-line data', () => {
  const sse = new SseDecoder()
  const a = sse.push('event: output\r\ndata: {"response":')
  assert.equal(a.length, 0)
  const b = sse.push('"hi"}\r\n\r\n: keepalive\r\nevent: done\ndata: {"finish_reason":"stop"}\n\n')
  assert.equal(b.length, 2)
  assert.equal(b[0].event, 'output')
  assert.equal(b[0].data, '{"response":"hi"}')
  assert.equal(b[1].event, 'done')
})

test('normalizeUsageToDsh subtracts cached tokens to produce disjoint inputTokens', () => {
  const usage = normalizeUsageToDsh({
    prompt_tokens: 9224,
    completion_tokens: 120,
    total_tokens: 9344,
    reasoning_tokens: 45,
    cache_read_input_tokens: 9000,
    cache_creation_input_tokens: 200,
  })
  assert.deepEqual(usage, {
    inputTokens: 24,
    outputTokens: 120,
    totalTokens: 9344,
    cacheReadTokens: 9000,
    cacheWriteTokens: 200,
    reasoningTokens: 45,
  })
  assert.equal(normalizeUsageToDsh(null), undefined)
  assert.equal(normalizeUsageToDsh([1, 2]), undefined)
})

test('buildTraeChatBody normalizes developer->system, function_call, stringified tools, and images', async () => {
  const body = await buildTraeChatBody({
    provider: 'trae',
    model: 'DeepSeek-V4.1-Flash',
    reasoningEffort: 'high',
    messages: [
      { id: 'm0', role: 'developer', content: [{ type: 'text', text: 'sys rules' }], source: { kind: 'system-prompt' } },
      {
        id: 'm1',
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', width: 10, height: 10, byteSize: 5 } },
        ],
        source: { kind: 'user' },
      },
      {
        id: 'm2',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'tc_1', name: 'bash', arguments: '{"cmd":"ls"}' }],
        source: { kind: 'model', provider: 'trae', model: 'DeepSeek-V4.1-Flash' },
      },
      {
        id: 'm3',
        role: 'tool',
        toolCallId: 'tc_1',
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'tc_1' },
      },
    ],
    tools: [{ name: 'bash', description: 'run cmd', parameters: { cmd: { type: 'string', required: true } } }],
  }, SAMPLE_MODEL, async () => ({ data: 'AQID', mimeType: 'image/png' }))

  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[1].content[1].type, 'image_url')
  assert.equal(body.messages[1].content[1].image_url.url, 'data:image/png;base64,AQID')
  assert.equal(body.messages[2].tool_calls[0].function_call.name, 'bash')
  assert.equal('function' in body.messages[2].tool_calls[0], false)
  assert.equal(typeof body.tools[0].function.parameters, 'string')
  const parsedTool = JSON.parse(body.tools[0].function.parameters)
  assert.equal(parsedTool.type, 'object')
  assert.deepEqual(parsedTool.required, ['cmd'])
  assert.equal(body.reasoning_effort, 'high')
})

test('openTraeChatStream streams reasoning, text, tool_calls, usage, and finish', async () => {
  const fetchImpl = async () => sseResponse([
    'event: metadata\ndata: {"model":""}\n\n',
    'event: output\ndata: {"reasoning_content":"think "}\n\n',
    'event: output\ndata: {"response":"hello "}\n\n',
    'event: output\ndata: {"tool_calls":[{"index":0,"id":"c1","type":"function","function_call":{"name":"read","arguments":"{\\"path\\":","namespace":"ignored"}}]}\n\n',
    'event: output\ndata: {"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]}\n\n',
    'event: token_usage\ndata: {"prompt_tokens":100,"completion_tokens":20,"cache_read_input_tokens":80}\n\n',
    'event: done\ndata: {"finish_reason":"stop"}\n\n',
  ])

  const iterable = await openTraeChatStream({
    cred: { accessToken: 'jwt', uid: 'u1', machineId: 'm', deviceId: '123' },
    body: { stream: true },
    fetchImpl,
  })
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)

  assert.ok(chunks.some(c => c.type === 'reasoning-delta' && c.text === 'think '))
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'hello '))
  const toolEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(toolEnd.block.name, 'read')
  assert.equal(toolEnd.block.arguments, '{"path":"a.ts"}')
  const usageChunk = chunks.find(c => c.type === 'usage')
  assert.equal(usageChunk.usage.inputTokens, 20)
  assert.equal(usageChunk.usage.cacheReadTokens, 80)
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})

test('openTraeChatStream throws classified TraeError on pre-output 200 SSE refusal after queue/metadata', async () => {
  for (const [code, expectedCode, expectedKind] of [
    [3004, 'RATE_LIMIT', 'soft_rate'],
    [4011, 'RATE_LIMIT', 'soft_rate'],
    [4017, 'RATE_LIMIT', 'soft_rate'],
    [4008, 'QUOTA', 'hard_credit'],
    [1005, 'QUOTA', 'hard_credit'],
  ]) {
    const fetchImpl = async () => sseResponse([
      'event: queue_begin\ndata: {"position":2}\n\n',
      'event: metadata\ndata: {"prompt_cache_pool_record":null}\n\n',
      `event: error\ndata: ${JSON.stringify({ code, message: 'refused' })}\n\n`,
    ])
    await assert.rejects(
      () => openTraeChatStream({ cred: { accessToken: 'jwt' }, body: { stream: true }, fetchImpl }),
      (err) => err instanceof TraeError && err.code === expectedCode && err.kind === expectedKind && err.accountFailover === true,
    )
  }
})

test('openTraeChatStream reports max-tokens on truncated tool call JSON and EMPTY_RESPONSE on empty stream', async () => {
  const truncatedFetch = async () => sseResponse([
    'event: output\ndata: {"tool_calls":[{"index":0,"id":"c1","function_call":{"name":"bash","arguments":"{\\"cmd\\":\\"unclosed"}}]}\n\n',
    'event: done\ndata: {"finish_reason":"stop"}\n\n',
  ])
  const it1 = await openTraeChatStream({ cred: { accessToken: 'jwt' }, body: { stream: true }, fetchImpl: truncatedFetch })
  const c1 = []
  for await (const chunk of it1) c1.push(chunk)
  assert.equal(c1.at(-1).reason.kind, 'max-tokens')

  const emptyFetch = async () => sseResponse([
    'event: done\ndata: {"finish_reason":"stop"}\n\n',
  ])
  const it2 = await openTraeChatStream({ cred: { accessToken: 'jwt' }, body: { stream: true }, fetchImpl: emptyFetch })
  const c2 = []
  for await (const chunk of it2) c2.push(chunk)
  assert.equal(c2.at(-1).reason.kind, 'error')
  assert.equal(c2.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('decodeTraeEvent detects unnamed error-band codes', () => {
  const ev = decodeTraeEvent({ data: '{"code":4017,"message":"risk"}' })
  assert.equal(ev.type, 'error')
  assert.equal(ev.code, 4017)
})

test('buildTraeChatBody attaches a unique UUID session_id per call', async () => {
  const opts = {
    provider: 'trae',
    model: 'DeepSeek-V4.1-Flash',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  }
  const bodyA = await buildTraeChatBody(opts, SAMPLE_MODEL)
  const bodyB = await buildTraeChatBody(opts, SAMPLE_MODEL)
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  assert.match(bodyA.session_id, uuidRe)
  assert.match(bodyB.session_id, uuidRe)
  assert.notEqual(bodyA.session_id, bodyB.session_id)
})

test('parseSessionUsageResponse parses extra_info, usage_group_details, empty envelope, and business errors', () => {
  assert.deepEqual(
    parseSessionUsageResponse({
      user_usage_group_by_session: {
        credits_float: 0,
        credits_by_source: { trae: '0.01400', bonus: '0.00600' },
        extra_info: {
          input_token: 4086,
          output_token: 37,
          cache_read_token: 3968,
          cache_write_token: 0,
        },
      },
    }),
    {
      inputTokens: 4086,
      outputTokens: 37,
      cacheReadTokens: 3968,
      cacheWriteTokens: 0,
      credits: 0.02,
    },
  )

  assert.deepEqual(
    parseSessionUsageResponse({
      data: {
        code: 0,
        userUsageGroupBySession: {
          extraInfo: { inputToken: '0', outputToken: '0', cacheReadToken: '0', cacheWriteToken: '0' },
          usage_group_details: [
            { extra_info: { input_token: 1000, output_token: 10, cache_read_token: 800, cache_write_token: 0 } },
            { extra_info: { input_token: 500, output_token: 5, cache_read_token: 400, cache_write_token: 100 } },
          ],
          credits_float: 0.25,
        },
      },
    }),
    {
      inputTokens: 1500,
      outputTokens: 15,
      cacheReadTokens: 1200,
      cacheWriteTokens: 100,
      credits: 0.25,
    },
  )

  assert.equal(
    parseSessionUsageResponse({
      user_usage_group_by_session: {
        extra_info: { input_token: 0, output_token: 0, cache_read_token: 0, cache_write_token: 0 },
      },
    }),
    null,
  )
  assert.equal(parseSessionUsageResponse({ code: 40001, message: 'invalid' }), 'rejected')
  assert.equal(parseSessionUsageResponse({ data: { code: 4001 } }), 'rejected')
  assert.equal(parseSessionUsageResponse(null), null)
  assert.equal(parseSessionUsageResponse([]), null)
})

test('mergeSettledCacheIntoUsage computes disjoint buckets, handles writes/cold/existing, and clamps', () => {
  const sseWarm = {
    inputTokens: 4086,
    outputTokens: 37,
    totalTokens: 4123,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 20,
  }
  assert.equal(shouldBackfillSessionCache(sseWarm), true)

  assert.deepEqual(
    mergeSettledCacheIntoUsage(sseWarm, {
      inputTokens: 4086,
      outputTokens: 37,
      cacheReadTokens: 3968,
      cacheWriteTokens: 0,
    }),
    {
      inputTokens: 118,
      outputTokens: 37,
      totalTokens: 4123,
      cacheReadTokens: 3968,
      cacheWriteTokens: 0,
      reasoningTokens: 20,
    },
  )

  assert.deepEqual(
    mergeSettledCacheIntoUsage(
      { inputTokens: 1000, outputTokens: 10, totalTokens: 1010 },
      { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 300 },
    ),
    {
      inputTokens: 500,
      outputTokens: 10,
      totalTokens: 1010,
      cacheReadTokens: 200,
      cacheWriteTokens: 300,
    },
  )

  // Cold turn stays unchanged
  assert.equal(
    mergeSettledCacheIntoUsage(sseWarm, {
      inputTokens: 4086,
      outputTokens: 37,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    sseWarm,
  )

  // Non-zero SSE cache stays untouched
  const alreadyCached = { inputTokens: 100, outputTokens: 20, totalTokens: 1120, cacheReadTokens: 1000 }
  assert.equal(shouldBackfillSessionCache(alreadyCached), false)
  assert.equal(
    mergeSettledCacheIntoUsage(alreadyCached, {
      inputTokens: 1100,
      outputTokens: 20,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
    }),
    alreadyCached,
  )

  // Clamps over-large settled cacheReadTokens to SSE rawPrompt
  assert.deepEqual(
    mergeSettledCacheIntoUsage(
      { inputTokens: 500, outputTokens: 10, totalTokens: 510, cacheReadTokens: 0 },
      { inputTokens: 600, outputTokens: 10, cacheReadTokens: 999, cacheWriteTokens: 50 },
    ),
    {
      inputTokens: 0,
      outputTokens: 10,
      totalTokens: 510,
      cacheReadTokens: 500,
    },
  )
})

test('openTraeChatStream backfills cacheReadTokens from get_session_usage after unsettled first poll', async () => {
  const requests = []
  let usageCalls = 0
  const fetchImpl = async (url, init) => {
    const sUrl = String(url)
    requests.push({ url: sUrl, body: JSON.parse(init.body) })
    if (sUrl.endsWith('/api/v1/commercial/get_session_usage')) {
      usageCalls += 1
      if (usageCalls === 1) {
        return new Response(JSON.stringify({
          user_usage_group_by_session: {
            extra_info: { input_token: 0, output_token: 0, cache_read_token: 0, cache_write_token: 0 },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        user_usage_group_by_session: {
          credits_by_source: { trae: '0.01400' },
          extra_info: { input_token: 4086, output_token: 37, cache_read_token: 3968, cache_write_token: 0 },
        },
      }), { status: 200 })
    }
    return sseResponse([
      'event: output\ndata: {"response":"ok"}\n\n',
      'event: token_usage\ndata: {"prompt_tokens":4086,"completion_tokens":37,"total_tokens":4123,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"reasoning_tokens":12}\n\n',
      'event: done\ndata: {"finish_reason":"stop"}\n\n',
    ])
  }

  const iterable = await openTraeChatStream({
    cred: { accessToken: 'jwt' },
    body: { stream: true, session_id: 'sid-poll-retry' },
    fetchImpl,
    sessionUsageOptions: { attemptDelaysMs: [0, 5, 5], totalBudgetMs: 200, requestTimeoutMs: 100 },
  })
  const chunks = []
  for await (const c of iterable) chunks.push(c)

  assert.equal(usageCalls, 2)
  assert.equal(requests.filter(r => r.url.endsWith('/get_session_usage'))[0].body.session_id, 'sid-poll-retry')
  const usageChunk = chunks.find(c => c.type === 'usage')
  assert.deepEqual(usageChunk.usage, {
    inputTokens: 118,
    outputTokens: 37,
    totalTokens: 4123,
    cacheReadTokens: 3968,
    cacheWriteTokens: 0,
    reasoningTokens: 12,
  })
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

test('openTraeChatStream skips get_session_usage when SSE already has cache hits, resolveSessionUsage is false, or session_id is missing', async () => {
  for (const [label, body, sseUsage, resolveSessionUsage] of [
    ['sse-nonzero', { stream: true, session_id: 'sid-1' }, '{"prompt_tokens":100,"completion_tokens":10,"cache_read_input_tokens":80}', undefined],
    ['opt-out', { stream: true, session_id: 'sid-2' }, '{"prompt_tokens":100,"completion_tokens":10,"cache_read_input_tokens":0}', false],
    ['no-sid', { stream: true }, '{"prompt_tokens":100,"completion_tokens":10,"cache_read_input_tokens":0}', undefined],
  ]) {
    let usagePolled = 0
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/api/v1/commercial/get_session_usage')) {
        usagePolled += 1
        return new Response('{}', { status: 200 })
      }
      return sseResponse([
        'event: output\ndata: {"response":"ok"}\n\n',
        `event: token_usage\ndata: ${sseUsage}\n\n`,
        'event: done\ndata: {"finish_reason":"stop"}\n\n',
      ])
    }
    const it = await openTraeChatStream({
      cred: { accessToken: 'jwt' },
      body,
      fetchImpl,
      ...(resolveSessionUsage === undefined ? {} : { resolveSessionUsage }),
      sessionUsageOptions: { attemptDelaysMs: [0], totalBudgetMs: 100, requestTimeoutMs: 50 },
    })
    for await (const _ of it) { /* consume */ }
    assert.equal(usagePolled, 0, `${label} should not call get_session_usage`)
  }
})

test('openTraeChatStream degrades gracefully on HTTP 400, business error, network error, or budget exhaustion', async () => {
  for (const [label, handler, expectedCalls] of [
    ['http-400', async () => new Response('bad request', { status: 400 }), 1],
    ['biz-err', async () => new Response(JSON.stringify({ code: 40001, message: 'err' }), { status: 200 }), 1],
    ['net-err', async () => { throw new Error('ECONNRESET') }, 2],
    ['slow-budget', async (_u, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true })
    }), 1],
  ]) {
    let calls = 0
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith('/api/v1/commercial/get_session_usage')) {
        calls += 1
        return await handler(url, init)
      }
      return sseResponse([
        'event: output\ndata: {"response":"ok"}\n\n',
        'event: token_usage\ndata: {"prompt_tokens":500,"completion_tokens":10,"total_tokens":510,"cache_read_input_tokens":0}\n\n',
        'event: done\ndata: {"finish_reason":"stop"}\n\n',
      ])
    }
    const it = await openTraeChatStream({
      cred: { accessToken: 'jwt' },
      body: { stream: true, session_id: `sid-${label}` },
      fetchImpl,
      sessionUsageOptions: label === 'slow-budget'
        ? { attemptDelaysMs: [0, 10], totalBudgetMs: 60, requestTimeoutMs: 35 }
        : { attemptDelaysMs: [0, 5], totalBudgetMs: 200, requestTimeoutMs: 100 },
    })
    const chunks = []
    for await (const c of it) chunks.push(c)
    assert.equal(calls, expectedCalls, `${label} call count`)
    const usageChunk = chunks.find(c => c.type === 'usage')
    assert.equal(usageChunk.usage.inputTokens, 500)
    assert.equal(usageChunk.usage.cacheReadTokens, 0)
    assert.equal(chunks.at(-1).reason.kind, 'stop')
  }
})

test('fetchSettledSessionUsage exits promptly when signal aborts during delay', async () => {
  const controller = new AbortController()
  let called = 0
  const started = Date.now()
  setTimeout(() => controller.abort(), 15)
  const result = await fetchSettledSessionUsage({
    agentHost: 'https://trae-api-cn.mchost.guru',
    cred: { accessToken: 'jwt' },
    sessionId: 'sid-abort',
    signal: controller.signal,
    fetchImpl: async () => {
      called += 1
      return new Response('{}', { status: 200 })
    },
    options: { attemptDelaysMs: [500], totalBudgetMs: 1000, requestTimeoutMs: 500 },
  })
  assert.equal(result, undefined)
  assert.equal(called, 0)
  assert.ok(Date.now() - started < 200)
})

