// UI tests for the Qoder Intl usage pill and settings card in src/client.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const modelSelectionPath = join(root, 'src', 'model-selection.js')
const accountPanelPath = join(root, 'src', 'account-panel.js')
const srcClientPath = join(root, 'src', 'client.js')
const libClientPath = join(root, 'lib', 'client.js')

function clientBundleFromSrc() {
  const composed = [modelSelectionPath, accountPanelPath]
    .filter((candidate) => existsSync(candidate))
    .map((candidate) => readFileSync(candidate, 'utf8'))
    .concat([readFileSync(srcClientPath, 'utf8')])
    .join('\n')
  return `;(() => {\n${composed}\n})();\n`
}

const FIXED_NOW = Date.parse('2026-12-24T00:00:00.000Z')

function createMiniReact() {
  let active = null

  const flatten = (items, out = []) => {
    for (const item of items) {
      if (Array.isArray(item)) flatten(item, out)
      else if (item !== null && item !== undefined && typeof item !== 'boolean') out.push(item)
    }
    return out
  }
  const depsEqual = (a, b) => {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
    return true
  }

  const React = {
    createElement(type, props, ...children) {
      const flat = flatten(children)
      const nextProps = { ...(props || {}) }
      if (flat.length > 0) nextProps.children = flat
      return { __vnode: true, type, props: nextProps, ref: props ? props.ref : undefined }
    },
    useState(initial) {
      const inst = active
      const idx = inst.hookIndex++
      if (!(idx in inst.hooks)) inst.hooks[idx] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = inst.hooks[idx]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) {
          slot.value = value
          inst.root.render()
        }
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const inst = active
      const idx = inst.hookIndex++
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: initial }
      return inst.hooks[idx]
    },
    useCallback(fn, deps) {
      const inst = active
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) inst.hooks[idx] = { fn, deps }
      return inst.hooks[idx].fn
    },
    useEffect(fn, deps) {
      const inst = active
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        const slot = { deps, cleanup: prev ? prev.cleanup : undefined }
        inst.hooks[idx] = slot
        inst.root.pendingEffects.push(() => {
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = fn()
        })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      React.useEffect(() => subscribe(() => activeRootRender()), [subscribe])
      const inst = active
      const activeRootRender = () => inst.root.render()
      return getSnapshot()
    },
  }

  function mount(Component, initialProps) {
    const root = {
      props: initialProps,
      instances: new Map(),
      pendingEffects: [],
      tree: null,
      render() {
        const seen = new Set()
        const renderVNode = (vnode, path) => {
          if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null
          if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode)
          if (!vnode.__vnode) return null
          if (typeof vnode.type === 'function') {
            seen.add(path)
            let inst = root.instances.get(path)
            if (!inst) {
              inst = { hooks: [], hookIndex: 0, root }
              root.instances.set(path, inst)
            }
            const prev = active
            active = inst
            inst.hookIndex = 0
            const rendered = vnode.type(vnode.props)
            active = prev
            return renderVNode(rendered, `${path}>f`)
          }
          const children = (vnode.props.children || []).map((child, i) => renderVNode(child, `${path}/${i}`)).filter((child) => child !== null)
          return { tag: vnode.type, props: vnode.props, children }
        }
        root.tree = renderVNode(React.createElement(Component, root.props), 'root')
        for (const [key, inst] of root.instances.entries()) {
          if (!seen.has(key)) {
            for (const hook of inst.hooks) if (hook && typeof hook.cleanup === 'function') hook.cleanup()
            root.instances.delete(key)
          }
        }
        while (root.pendingEffects.length > 0) {
          const batch = root.pendingEffects.splice(0)
          for (const run of batch) run()
        }
        return root.tree
      },
      unmount() {
        for (const inst of root.instances.values()) {
          for (const hook of inst.hooks) if (hook && typeof hook.cleanup === 'function') hook.cleanup()
        }
        root.instances.clear()
        root.tree = null
      },
    }
    root.render()
    return root
  }

  return { React, mount }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  return (node.children || []).map(textOf).join('')
}

function findAll(node, predicate, acc = []) {
  if (!node || typeof node === 'string') return acc
  if (predicate(node)) acc.push(node)
  for (const child of node.children || []) findAll(child, predicate, acc)
  return acc
}
const findOne = (node, predicate) => findAll(node, predicate)[0] || null
const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }

const CATALOG = [
  { id: 'auto', name: 'Auto', enabled: true },
  { id: 'qmodel_latest', name: 'Qwen3.5-Coder-Plus', enabled: true },
  { id: 'fast', name: 'Fast', enabled: false },
]
const MODELS = [
  { id: 'auto', name: 'Auto', credits: 'x1.00 credits' },
  { id: 'qmodel_latest', name: 'Qwen3.5-Coder-Plus', credits: 'x1.20 credits' },
]

function makeSiteFixture(site = 'intl') {
  const isCn = site === 'cn'
  return {
    site,
    provider: isCn ? 'qoder' : 'qoder-intl',
    displayName: isCn ? 'Qoder' : 'Qoder Intl',
    state: 'ready',
    version: '1.2.4',
    binary: `/opt/homebrew/bin/${isCn ? 'qodercn' : 'qoder'}`,
    configDir: `/tmp/test-dsh/storages/${isCn ? 'qoder-acp' : 'qoder-intl-acp'}`,
    contextWindow: 200_000,
    configuredContextWindow: 0,
    defaultEffort: 'high',
    mcpTransport: 'auto',
    maxConcurrentPerAccount: 2,
    rotateOnRateLimit: false,
    models: MODELS,
    availableModels: CATALOG,
    visibleModels: ['auto', 'qmodel_latest'],
    accounts: [
      {
        id: 'default',
        label: 'This Mac',
        system: true,
        enabled: true,
        state: 'idle',
        sessions: 0,
        email: 'dev@qoder-intl.example',
        authMode: 'oauth',
        env: {},
        contextWindow: 0,
        visibleModels: [],
        availableModels: CATALOG,
      },
    ],
  }
}

function loadClientPlugin({ language = 'zh-CN', remote = {}, usage, credits, serviceMap } = {}) {
  const { React, mount } = createMiniReact()
  let loadedSpec = null
  const window = { __ModuleLoader__: { load(spec) { loadedSpec = spec } } }

  class CustomDate extends Date {
    static now() { return FIXED_NOW }
  }

  const intervals = new Set()
  const sandbox = {
    window,
    document: { addEventListener() {}, removeEventListener() {} },
    navigator: { language },
    Date: CustomDate,
    console,
    TypeError,
    Error,
    Promise,
    Object,
    Array,
    Number,
    String,
    Math,
    RegExp,
    JSON,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval(fn) { const token = { fn }; intervals.add(token); return token },
    clearInterval(token) { intervals.delete(token) },
  }
  vm.runInNewContext(clientBundleFromSrc(), sandbox, { filename: srcClientPath })
  assert.ok(loadedSpec, 'window.__ModuleLoader__.load should receive a module spec')
  assert.equal(loadedSpec.id, 'dsh-llm-qoder-acp')

  const plugin = loadedSpec.factory((pkg) => {
    if (pkg === 'react') return React
    if (pkg === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Modal(props) {
          if (props.open !== true) return null
          const footer = props.footer ? (Array.isArray(props.footer) ? props.footer : [props.footer]) : []
          return React.createElement('div', { 'aria-label': props.title, role: 'dialog' }, props.children, ...footer)
        },
        Button(props) {
          return React.createElement('button', {
            type: 'button',
            disabled: props.disabled,
            onClick: props.onClick,
            title: props.title,
          }, props.children)
        },
      }
    }
    throw new Error(`Unexpected require(${pkg})`)
  })

  const registrations = []
  const mounted = []
  let currentModel = { provider: 'qoder-intl', model: 'auto' }
  const subscribers = new Set()
  const store = {
    getSnapshot: () => ({ current: currentModel }),
    subscribe: (callback) => { subscribers.add(callback); return () => subscribers.delete(callback) },
    setCurrent(next) { currentModel = next; for (const callback of [...subscribers]) callback() },
  }

  const calls = { status: 0, warmup: 0, configure: [], usage: [], credits: [], refreshAccount: [], beginLogin: [], pollLogin: [], cancelLogin: [], accounts: 0 }
  const status = makeSiteFixture('intl')
  const intlService = {
    status: async () => { calls.status += 1; return status },
    usage: async (request) => {
      calls.usage.push(request)
      if (usage) return usage(request)
      return {
        session: {
          sessionId: request && request.sessionId,
          model: 'auto',
          contextTokens: 1200,
          contextWindow: 200_000,
          totalCredits: 0.5,
          queueSuspected: false,
          updatedAt: new Date(FIXED_NOW).toISOString(),
        },
      }
    },
    credits: async (request) => {
      calls.credits.push(request)
      if (credits) return credits(request)
      return {
        status: 'ok',
        accountId: (request && request.accountId) || 'default',
        accountLabel: 'dev@qoder-intl.example',
        planName: 'Ultra',
        expiresAt: '2027-01-01T16:00:00.000Z',
        remaining: 20300,
        total: 20300,
        used: 0,
        groups: [
          { kind: 'plan', name: '套餐积分', used: 0, total: 20000, remaining: 20000, unit: 'credits' },
          { kind: 'addon', name: '附加包积分', used: 0, total: 300, remaining: 300, unit: 'credits' },
        ],
        updatedAt: new Date(FIXED_NOW).toISOString(),
      }
    },
    warmup: async () => { calls.warmup += 1; return status },
    configure: async (patch) => {
      calls.configure.push(patch)
      const next = { ...status, ...patch }
      if (patch.contextWindow !== undefined) next.configuredContextWindow = patch.contextWindow
      Object.assign(status, next)
      return next
    },
    accounts: async () => { calls.accounts += 1; return { accounts: status.accounts } },
    refreshAccount: async (request) => {
      calls.refreshAccount.push(request)
      const next = {
        ...status,
        accounts: status.accounts.map((account) => account.id === request.accountId ? { ...account, email: 'new@qoder-intl.example', authMode: 'oauth' } : account),
      }
      Object.assign(status, next)
      return next
    },
    beginLogin: async (request) => {
      calls.beginLogin.push(request)
      return {
        accountId: request.accountId,
        url: `https://qoder.com/device/selectAccounts?sourceType=CLI&nonce=test`,
        expiresAt: new Date(FIXED_NOW + 600_000).toISOString(),
      }
    },
    pollLogin: async (request) => {
      calls.pollLogin.push(request)
      const next = {
        ...status,
        accounts: status.accounts.map((account) => account.id === request.accountId ? { ...account, email: 'new@qoder-intl.example', authMode: 'oauth' } : account),
      }
      Object.assign(status, next)
      return { accountId: request.accountId, state: 'ok', email: 'new@qoder-intl.example', status: next }
    },
    cancelLogin: async (request) => {
      calls.cancelLogin.push(request)
      return status
    },
    ...remote,
  }

  const slots = {
    inject(_slotName, registerFn) { return registerFn() },
    register(meta, Component) {
      const entry = { meta, Component }
      registrations.push(entry)
      return () => {
        const index = registrations.indexOf(entry)
        if (index >= 0) registrations.splice(index, 1)
      }
    },
  }
  const defaultServiceMap = {
    'remote:qoderIntlAcp': intlService,
    'remote.qoderIntlAcp': intlService,
  }
  const ctx = {
    remote: { $mount: (payload) => { mounted.push(payload); return () => undefined } },
    slots,
    modelDirectories: { directoryFor: () => ({ store }) },
    effect(fn) { fn() },
    get(key) {
      if (serviceMap) return serviceMap[key]
      return defaultServiceMap[key]
    },
    inject(_deps, callback) { callback(ctx) },
  }
  plugin.apply(ctx)
  const slotOf = (name, key) => registrations.filter((entry) => entry.meta.name === name).find((entry) => key === undefined || entry.meta.id === key || entry.meta.key === key)
  return { registrations, mounted, mount, store, intervals, calls, services: { intl: intlService }, slotOf }
}

// ── bundle & descriptors ──────────────────────────────────────────────────

test('lib/client.js bundles the shared modules ahead of client.js and is isolated in a combo script', () => {
  const bundle = readFileSync(libClientPath, 'utf8')
  assert.equal(bundle, clientBundleFromSrc())
  const loaded = []
  vm.runInNewContext(`${bundle}\n${bundle}`, { window: { __ModuleLoader__: { load(spec) { loaded.push(spec.id) } } } })
  assert.deepEqual(loaded, ['dsh-llm-qoder-acp', 'dsh-llm-qoder-acp'])
})

test('client.js stays compatible with the mini-React sandbox (no Set/Map/useMemo)', () => {
  const source = readFileSync(srcClientPath, 'utf8')
  assert.doesNotMatch(source, /\bnew\s+(?:Set|Map)\s*\(/)
  assert.doesNotMatch(source, /\buseMemo\s*\(/)
})

test('single Qoder Intl instance mounts ten Typert descriptors on qoderIntlAcp', () => {
  const plugin = loadClientPlugin()
  assert.equal(plugin.mounted.length, 1)
  const { package: pkg, descriptors } = plugin.mounted[0]
  assert.equal(pkg, 'dsh-llm-qoder-acp')
  assert.equal(descriptors.length, 10)
  assert.ok(descriptors.every((descriptor) => descriptor.service === 'qoderIntlAcp'))
  const expected = ['status', 'usage', 'credits', 'warmup', 'configure', 'accounts', 'refreshAccount', 'beginLogin', 'pollLogin', 'cancelLogin']
  const mine = descriptors.filter((descriptor) => descriptor.service === 'qoderIntlAcp')
  assert.equal(JSON.stringify(mine.map((descriptor) => descriptor.method)), JSON.stringify(expected))
  assert.ok(mine.every((descriptor) => descriptor.namespace === 'qoderIntlAcp'))
  assert.ok(mine.every((descriptor) => descriptor.invocation.kind === 'direct'))
  assert.ok(mine.every((descriptor) => descriptor.id === `dsh-llm-qoder-acp#qoderIntlAcp/${descriptor.method}`))
  const byMethod = Object.fromEntries(mine.map((descriptor) => [descriptor.method, descriptor]))
  assert.equal(byMethod.status.parameters.length, 0)
  assert.equal(byMethod.warmup.parameters.length, 0)
  assert.equal(byMethod.accounts.parameters.length, 0)
  for (const method of ['usage', 'credits', 'configure', 'refreshAccount', 'beginLogin', 'pollLogin', 'cancelLogin']) {
    assert.equal(byMethod[method].parameters.length, 1, method)
    assert.equal(byMethod[method].parameters[0].name, 'request')
    assert.equal(byMethod[method].parameters[0].wire, 'request')
    assert.equal(byMethod[method].parameters[0].source, 'json')
    assert.equal(byMethod[method].parameters[0].codec.mode, 'strict')
  }
  assert.equal(byMethod.status.result.typeSymbol, 'dsh-llm-qoder-acp#Status')
  assert.equal(byMethod.usage.result.typeSymbol, 'dsh-llm-qoder-acp#Usage')
  assert.equal(byMethod.credits.result.typeSymbol, 'dsh-llm-qoder-acp#Credits')
  assert.equal(byMethod.beginLogin.result.typeSymbol, 'dsh-llm-qoder-acp#BrowserLogin')
  assert.throws(() => byMethod.status.result.create().parse([]), /Invalid qoder payload/)
  assert.equal(JSON.stringify(byMethod.status.result.create().parse({ ok: true })), JSON.stringify({ ok: true }))

  // China-site UI slots are not mounted.
  assert.equal(plugin.slotOf('settings.section', 'qoder-acp'), undefined)
  assert.equal(plugin.slotOf('settings.models.provider-card', 'llm-qoder-acp'), undefined)
  assert.equal(plugin.slotOf('conversation.input.right', 'qoder-acp-usage'), undefined)
})

test('makeClient prefers remote:<service> and falls back to remote.<service> when key or method is missing', async () => {
  const baseUsage = async ({ sessionId }) => ({
    session: { sessionId, model: 'auto', contextTokens: 10_000, contextWindow: 200_000, totalCredits: 1, queueSuspected: false },
  })

  // 1. Colon key is preferred over dot key when both implement the method.
  const dotUsage = async ({ sessionId }) => ({
    session: { sessionId, model: 'auto', contextTokens: 22_000, contextWindow: 200_000, totalCredits: 1, queueSuspected: false },
  })
  const seedPlugin = loadClientPlugin({
    usage: async ({ sessionId }) => {
      const r = await baseUsage({ sessionId })
      return { session: { ...r.session, contextTokens: 111_000 } }
    },
  })
  const colonService = seedPlugin.services.intl
  const dotService = { ...colonService, usage: dotUsage }
  const colonPlugin = loadClientPlugin({
    serviceMap: { 'remote:qoderIntlAcp': colonService, 'remote.qoderIntlAcp': dotService },
  })
  const colonSlot = colonPlugin.slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  const colonView = colonPlugin.mount(colonSlot.Component, colonSlot.meta.inject('session-colon'))
  await flush()
  await flush()
  assert.match(textOf(colonView.tree), /111K\/200K ctx/)
  colonView.unmount()

  // Wrap into fresh plugin instances sharing the dot service to exercise each fallback branch.
  for (const map of [
    { 'remote.qoderIntlAcp': dotService },
    { 'remote:qoderIntlAcp': { status: async () => ({}) }, 'remote.qoderIntlAcp': dotService },
  ]) {
    const plugin = loadClientPlugin({ serviceMap: { ...map } })
    // Replace only `usage` on the dot service; colon stub lacks `usage` or the colon key itself is absent.
    const slot = plugin.slotOf('conversation.input.right', 'qoder-intl-acp-usage')
    const view = plugin.mount(slot.Component, slot.meta.inject('session-dot'))
    await flush()
    await flush()
    assert.match(textOf(view.tree), /22K\/200K ctx/)
    view.unmount()
  }
})

// ── UsagePill ─────────────────────────────────────────────────────────────

test('the usage pill shows account credits, context occupancy, cache hit, and the queue hint', async () => {
  const { mount, store, calls, slotOf } = loadClientPlugin({
    language: 'zh-CN',
    usage: async ({ sessionId }) => ({
      session: {
        sessionId,
        model: 'kmodel_latest',
        contextTokens: 150_000,
        contextWindow: 1_000_000,
        inputTokens: 20_000,
        cacheReadTokens: 130_000,
        totalCredits: 12.5,
        queueSuspected: true,
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
    }),
  })
  const slot = slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  assert.ok(slot, 'intl UsagePill registers on conversation.input.right')
  assert.equal(slot.meta.order, 1002)
  const view = mount(slot.Component, slot.meta.inject('session-q'))
  await flush()
  await flush()
  assert.equal(calls.usage.length, 1)
  assert.equal(calls.usage[0].sessionId, 'session-q')
  assert.equal(calls.credits.length, 1)
  const text = textOf(view.tree)
  assert.match(text, /^Qoder Intl/)
  assert.match(text, /20,300 积分/)
  assert.match(text, /150K\/1M ctx/)
  assert.match(text, /排队中/)
  const button = findOne(view.tree, (node) => node.tag === 'button')
  assert.match(button.props.title, /排队/)
  assert.match(button.props.title, /10605/)
  const queueBadge = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-queue')
  assert.ok(queueBadge, 'the queued badge renders in the trigger')
  const fills = findAll(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-bar-fill')
  assert.equal(fills.length, 1)
  assert.equal(fills[0].props.style.width, '15%')

  button.props.onClick()
  await flush()
  await flush()
  const dialog = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  assert.ok(dialog, 'clicking the pill opens the details popover')
  const dialogText = textOf(dialog)
  assert.match(dialogText, /Qoder 账号额度|Qoder Intl 账号额度/)
  assert.match(dialogText, /20,300 积分/)
  assert.match(dialogText, /Ultra/)
  assert.match(dialogText, /套餐积分/)
  assert.match(dialogText, /附加包积分/)
  assert.match(dialogText, /到期时间/)
  assert.match(dialogText, /状态/)
  assert.match(dialogText, /排队中/)
  assert.match(dialogText, /模型/)
  assert.match(dialogText, /kmodel_latest/)
  assert.match(dialogText, /上下文/)
  assert.match(dialogText, /150K\/1M ctx \(15%\)/)
  assert.match(dialogText, /缓存命中/)
  assert.match(dialogText, /130K \(87%\)/)
  assert.match(dialogText, /本会话积分/)
  assert.match(dialogText, /12\.5 积分/)
  const refresh = findOne(dialog, (node) => node.tag === 'button' && textOf(node) === '刷新')
  assert.ok(refresh)
  refresh.props.onClick()
  await flush()
  await flush()
  assert.equal(calls.usage.length, 3)
  assert.equal(calls.credits.at(-1).force, true)

  // The pill hides as soon as another provider is selected.
  store.setCurrent({ provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(view.tree, null)
  view.unmount()
})

test('the intl pill hides for China provider ids and only tracks qoder-intl', async () => {
  const plugin = loadClientPlugin({ language: 'zh-CN' })
  const slot = plugin.slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  assert.equal(slot.meta.order, 1002)
  const view = plugin.mount(slot.Component, slot.meta.inject('session-intl'))
  await flush()
  await flush()
  assert.match(textOf(view.tree), /^Qoder Intl/)
  plugin.store.setCurrent({ provider: 'qoder', model: 'auto' })
  assert.equal(view.tree, null, 'selecting the legacy cn provider id does not activate the intl pill')
  plugin.store.setCurrent({ provider: 'qoder-intl', model: 'qmodel_latest' })
  assert.ok(view.tree)
  view.unmount()
})

test('the pill omits credits and the queue hint when account quota is unavailable and session spent zero', async () => {
  const { mount, slotOf } = loadClientPlugin({
    language: 'en-US',
    credits: async () => ({ status: 'error', accountId: 'default', accountLabel: '', error: '', groups: [], updatedAt: new Date(FIXED_NOW).toISOString() }),
    usage: async ({ sessionId }) => ({
      session: {
        sessionId,
        model: 'auto',
        contextTokens: 500,
        contextWindow: 200_000,
        totalCredits: 0,
        queueSuspected: false,
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
    }),
  })
  const slot = slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  const view = mount(slot.Component, slot.meta.inject('session-plain'))
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /Qoder Intl/)
  assert.match(text, /500\/200K ctx/)
  assert.doesNotMatch(text, /credits/)
  assert.doesNotMatch(text, /Queued|排队/)
  const button = findOne(view.tree, (node) => node.tag === 'button')
  assert.match(button.props.title, /Qoder credits and session/)
  const fill = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-bar-fill')
  assert.equal(fill.props.style.width, '0.3%')
  assert.equal(fill.props.style.background, 'currentColor')
  button.props.onClick()
  await flush()
  await flush()
  const dialog = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  assert.match(textOf(dialog), /Session credits/)
  assert.match(textOf(dialog), /0 credits/)
  assert.doesNotMatch(textOf(dialog), /Queued/)
  view.unmount()
})

test('the pill surfaces an error badge and retry popover when usage and credits cannot be read', async () => {
  const { mount, slotOf } = loadClientPlugin({
    language: 'zh-CN',
    usage: async () => { throw new Error('boom') },
    credits: async () => ({ status: 'error', accountId: 'default', accountLabel: '', error: 'quota unavailable', groups: [], updatedAt: new Date(FIXED_NOW).toISOString() }),
  })
  const slot = slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  const view = mount(slot.Component, slot.meta.inject('session-err'))
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /^Qoder Intl/)
  assert.match(text, /!$/)
  const button = findOne(view.tree, (node) => node.tag === 'button')
  assert.match(button.props.title, /读取失败：boom/)
  button.props.onClick()
  await flush()
  await flush()
  const dialog = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  assert.ok(dialog)
  const statusNode = findOne(dialog, (node) => node.props && node.props.role === 'status')
  assert.ok(statusNode)
  assert.match(textOf(statusNode), /boom/)
  assert.match(textOf(dialog), /本会话积分/)
  view.unmount()
})

test('the pill renders modelName when provided and a compact empty-session hint before the first message', async () => {
  const emptyPlugin = loadClientPlugin({
    language: 'zh-CN',
    usage: async () => ({ session: null }),
  })
  const emptySlot = emptyPlugin.slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  const emptyView = emptyPlugin.mount(emptySlot.Component, emptySlot.meta.inject('session-empty'))
  await flush()
  await flush()
  findOne(emptyView.tree, (node) => node.tag === 'button').props.onClick()
  await flush()
  await flush()
  const emptyDialog = findOne(emptyView.tree, (node) => node.props && node.props.role === 'dialog')
  assert.match(textOf(emptyDialog), /20,300 积分/)
  assert.match(textOf(emptyDialog), /本会话尚未发送消息/)
  assert.doesNotMatch(textOf(emptyDialog), /本会话积分/)
  emptyView.unmount()

  const namedPlugin = loadClientPlugin({
    language: 'zh-CN',
    usage: async ({ sessionId }) => ({
      session: {
        sessionId,
        model: 'cmodel',
        modelName: 'Cantus',
        contextTokens: 2000,
        contextWindow: 200_000,
        totalCredits: 0.25,
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
    }),
  })
  const namedSlot = namedPlugin.slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  const namedView = namedPlugin.mount(namedSlot.Component, namedSlot.meta.inject('session-named'))
  await flush()
  await flush()
  findOne(namedView.tree, (node) => node.tag === 'button').props.onClick()
  await flush()
  await flush()
  const namedDialog = findOne(namedView.tree, (node) => node.props && node.props.role === 'dialog')
  assert.match(textOf(namedDialog), /Cantus/)
  assert.doesNotMatch(textOf(namedDialog), /cmodel/)
  namedView.unmount()
})

test('account editor blocks socks5h:// proxy URLs before calling configure', async () => {
  const plugin = loadClientPlugin({ language: 'zh-CN' })
  const slot = plugin.slotOf('settings.section', 'qoder-intl-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush()
  await flush()
  findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '编辑').props.onClick()
  await flush()
  const proxyInput = findOne(view.tree, (node) => node.tag === 'input' && node.props['aria-label'] === '代理')
  assert.ok(proxyInput)
  assert.match(proxyInput.props.placeholder, /不支持 socks5h/)
  proxyInput.props.onChange({ target: { value: 'socks5h://127.0.0.1:7890' } })
  await flush()
  findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '保存').props.onClick()
  await flush()
  assert.equal(plugin.calls.configure.length, 0)
  assert.match(textOf(view.tree), /不支持 socks5h:\/\//)
  view.unmount()
})

test('settings top card shows credits summary row with inline breakdown and account card expands per-account quota', async () => {
  const plugin = loadClientPlugin({ language: 'zh-CN' })
  const slot = plugin.slotOf('settings.section', 'qoder-intl-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush()
  await flush()
  // Top settings card automatically loads and renders remaining credits right under Status.
  const topCreditsRow = findOne(view.tree, (node) => node.props && node.props['data-qdr-settings-credits'] === 'true')
  assert.ok(topCreditsRow, 'top settings card shows the Credits summary row')
  assert.match(textOf(topCreditsRow), /剩余额度/)
  assert.match(textOf(topCreditsRow), /20,300 积分/)
  assert.match(textOf(topCreditsRow), /Ultra/)
  topCreditsRow.props.onClick()
  await flush()
  const detail = findOne(view.tree, (node) => node.props && node.props['data-qdr-settings-credits-detail'] === 'true')
  assert.ok(detail, 'clicking the top Credits row expands inline group bars and expiry')
  assert.match(textOf(detail), /套餐积分/)
  assert.match(textOf(detail), /附加包积分/)
  assert.match(textOf(detail), /到期时间/)

  // Per-account Quota button still works independently.
  const quotaBtn = findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '额度')
  assert.ok(quotaBtn, 'signed-in account renders the Quota toggle button')
  quotaBtn.props.onClick()
  await flush()
  await flush()
  assert.equal(plugin.calls.credits.at(-1).accountId, 'default')
  const quotaBox = findOne(view.tree, (node) => node.props && node.props['data-acct-quota'] === 'default')
  assert.ok(quotaBox, 'clicking Quota expands the per-account quota panel')
  const quotaText = textOf(quotaBox)
  assert.match(quotaText, /20,300 积分/)
  assert.match(quotaText, /Ultra/)
  assert.match(quotaText, /套餐积分/)
  assert.match(quotaText, /附加包积分/)
  view.unmount()
})

// ── SettingsCard ────────────────────────────────────────────────────────

test('the intl settings card exposes status, policy choices, models, accounts, and the anti-risk banner', async () => {
  const plugin = loadClientPlugin()
  const slot = plugin.slotOf('settings.section', 'qoder-intl-acp')
  assert.ok(slot, 'intl settings card registers at qoder-intl-acp')
  assert.equal(slot.meta.label(), 'Qoder Intl')
  assert.equal(slot.meta.order, 46)
  const injected = slot.meta.inject()
  assert.equal(injected.label, 'Qoder Intl')
  assert.equal(injected.cliName, 'qoder')
  const view = plugin.mount(slot.Component, injected)
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /^Qoder Intl/)
  assert.match(text, /已连接 · qoder 1\.2\.4/)
  assert.doesNotMatch(text, /上下文窗口/)
  assert.doesNotMatch(text, /默认思考/)
  assert.match(text, /MCP 传输自动 · HTTP 优先/)
  assert.match(text, /单账号并发上限2/)
  assert.match(text, /限流自动换号关闭（推荐防风控）/)
  assert.match(text, /已选 2 \/ 3 个模型/)
  const banner = findOne(view.tree, (node) => node.props && node.props['data-qdr-risk-banner'] === 'true')
  assert.ok(banner, 'risk banner is rendered inside the accounts panel')
  const bannerText = textOf(banner)
  assert.match(bannerText, /多账号提醒/)
  assert.match(bannerText, /硬件指纹/)
  assert.match(bannerText, /单号正常使用不受影响/)
  assert.match(bannerText, /单主力号/)
  assert.match(bannerText, /低并发/)
  assert.match(text, /dev@qoder-intl\.example/)
  const env = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-section')
  assert.ok(env)
  const envText = textOf(env)
  assert.match(envText, /\/opt\/homebrew\/bin\/qoder/)
  assert.match(envText, /\/tmp\/test-dsh\/storages\/qoder-intl-acp/)
  assert.doesNotMatch(envText, /鉴权/)

  const refresh = findOne(view.tree, (node) => node.props && String(node.props.className || '').includes('dsh-qdr-refresh'))
  assert.ok(refresh)
  assert.equal(textOf(refresh), '刷新')
  const statusBefore = plugin.calls.status
  refresh.props.onClick()
  await flush()
  await flush()
  assert.equal(plugin.calls.warmup, 1)
  assert.equal(plugin.calls.status, statusBefore)
  assert.equal(plugin.calls.credits.at(-1).force, true)
  view.unmount()
})

test('MCP transport and rate-limit rotation rows patch the live overrides', async () => {
  const plugin = loadClientPlugin()
  const slot = plugin.slotOf('settings.section', 'qoder-intl-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush()
  await flush()
  const rowByLabel = (label) => findOne(view.tree, (node) => node.tag === 'button' && node.props['aria-expanded'] !== undefined && String(textOf(node)).startsWith(label))

  const transportRow = rowByLabel('MCP 传输')
  assert.ok(transportRow)
  assert.equal(textOf(transportRow), 'MCP 传输自动 · HTTP 优先')
  transportRow.props.onClick()
  await flush()
  let choices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(choices.map(textOf), ['自动 · HTTP 优先', 'Streamable HTTP', 'Stdio 垫片'])
  assert.equal(choices.find((node) => textOf(node) === '自动 · HTTP 优先').props['aria-checked'], true)
  choices.find((node) => textOf(node) === 'Stdio 垫片').props.onClick()
  await flush()
  await flush()
  assert.equal(JSON.stringify(plugin.calls.configure.at(-1)), JSON.stringify({ mcpTransport: 'stdio' }))
  assert.match(textOf(view.tree), /MCP 传输Stdio 垫片/)
  assert.equal(rowByLabel('MCP 传输').props['aria-expanded'], false)

  const rotateRow = rowByLabel('限流自动换号')
  assert.ok(rotateRow)
  assert.equal(textOf(rotateRow), '限流自动换号关闭（推荐防风控）')
  rotateRow.props.onClick()
  await flush()
  choices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(choices.map(textOf), ['关闭（推荐防风控）', '开启（仅非 10605 限流）'])
  choices.find((node) => textOf(node) === '开启（仅非 10605 限流）').props.onClick()
  await flush()
  await flush()
  assert.equal(JSON.stringify(plugin.calls.configure.at(-1)), JSON.stringify({ rotateOnRateLimit: true }))
  assert.match(textOf(view.tree), /限流自动换号开启（仅非 10605 限流）/)

  const concurrencyRow = rowByLabel('单账号并发上限')
  concurrencyRow.props.onClick()
  await flush()
  choices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(choices.map(textOf), ['1', '2', '4', '8'])
  choices.find((node) => textOf(node) === '4').props.onClick()
  await flush()
  await flush()
  assert.equal(JSON.stringify(plugin.calls.configure.at(-1)), JSON.stringify({ maxConcurrentPerAccount: 4 }))
  assert.match(textOf(view.tree), /单账号并发上限4/)
  view.unmount()
})

test('provider-card entry registers only for intl and shows the model catalog block', async () => {
  const plugin = loadClientPlugin()
  assert.equal(plugin.slotOf('settings.models.provider-card', 'llm-qoder-acp'), undefined)
  const intlSlot = plugin.slotOf('settings.models.provider-card', 'llm-qoder-intl-acp')
  assert.ok(intlSlot)
  const view = plugin.mount(intlSlot.Component, intlSlot.meta.inject())
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /已选 2 \/ 3 个模型/)
  assert.match(text, /对外可用模型/)
  assert.match(text, /Qwen3\.5-Coder-Plus|qmodel_latest/)
  assert.match(text, /还有 1 个可选/)
  assert.equal(plugin.calls.status > 0, true)
  view.unmount()
})

test('headless OAuth sign-in renders only the clickable authorization link and poll detects login', async () => {
  const base = makeSiteFixture('intl')
  const accounts = [{ ...base.accounts[0], email: '', authMode: 'none' }]
  let pollStep = 0
  const plugin = loadClientPlugin({
    remote: {
      status: async () => ({ ...base, accounts }),
      configure: async (patch) => ({ ...base, ...patch, accounts }),
      warmup: async () => ({ ...base, accounts }),
      pollLogin: async (req) => {
        pollStep += 1
        if (pollStep === 1) return { accountId: req.accountId, state: 'pending', email: '', status: { ...base, accounts } }
        const signed = [{ ...base.accounts[0], email: 'new@qoder-intl.example', authMode: 'oauth' }]
        return { accountId: req.accountId, state: 'ok', email: 'new@qoder-intl.example', status: { ...base, accounts: signed } }
      },
    },
  })
  const slot = plugin.slotOf('settings.section', 'qoder-intl-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush()
  await flush()
  const signIn = findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '登录')
  assert.ok(signIn, 'an unsigned account shows the sign-in button')
  signIn.props.onClick()
  await flush()
  await flush()
  assert.equal(JSON.stringify(plugin.calls.beginLogin), JSON.stringify([{ accountId: 'default' }]))
  const link = findOne(view.tree, (node) => node.tag === 'a')
  assert.ok(link, 'the login panel renders a clickable authorization link')
  assert.match(link.props.href, /^https:\/\/qoder\.com\/device\/selectAccounts\?/)
  assert.equal(findOne(view.tree, (node) => node.tag === 'pre'), null, 'no terminal command box is shown')
  assert.ok(findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '复制链接'), 'renders a Copy link button for VPS use')
  const check = findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '检测登录')
  assert.ok(check)
  check.props.onClick()
  await flush()
  await flush()
  assert.match(textOf(view.tree), /浏览器打开授权链接/)
  assert.doesNotMatch(textOf(view.tree), /终端/)
  const check2 = findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '检测登录')
  assert.ok(check2)
  check2.props.onClick()
  await flush()
  await flush()
  assert.equal(pollStep, 2)
  assert.match(textOf(view.tree), /已登录 new@qoder-intl\.example/)
  assert.equal(findOne(view.tree, (node) => node.tag === 'a'), null, 'login panel closes after completion')
  view.unmount()
})

test('expired or failed pollLogin closes the login panel and surfaces the error', async () => {
  const base = makeSiteFixture('intl')
  const accounts = [{ ...base.accounts[0], email: '', authMode: 'none' }]
  const plugin = loadClientPlugin({
    remote: {
      status: async () => ({ ...base, accounts }),
      configure: async (patch) => ({ ...base, ...patch, accounts }),
      warmup: async () => ({ ...base, accounts }),
      pollLogin: async (req) => ({
        accountId: req.accountId,
        state: 'expired',
        email: '',
        error: '登录授权链接已过期，请重新点击「登录」生成新链接',
        status: { ...base, accounts },
      }),
    },
  })
  const slot = plugin.slotOf('settings.section', 'qoder-intl-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush()
  await flush()
  findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '登录').props.onClick()
  await flush()
  await flush()
  assert.ok(findOne(view.tree, (node) => node.tag === 'a'))
  findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '检测登录').props.onClick()
  await flush()
  await flush()
  assert.equal(findOne(view.tree, (node) => node.tag === 'a'), null, 'expired login closes the panel')
  assert.match(textOf(view.tree), /登录授权链接已过期/)
  view.unmount()
})

test('composer model-menu context row offers Auto (1M) / 900K / 512K / 256K and patches contextWindow', async () => {
  const base = makeSiteFixture('intl')
  let configuredContextWindow = 0
  const patches = []
  const buildStatus = () => ({
    ...base,
    configuredContextWindow,
    contextWindow: configuredContextWindow > 0 ? configuredContextWindow : 1_000_000,
    contextWindows: {
      kmodel: configuredContextWindow > 0 ? Math.min(configuredContextWindow, 1_000_000) : 1_000_000,
      efficient: configuredContextWindow > 0 ? Math.min(configuredContextWindow, 200_000) : 200_000,
    },
  })
  const plugin = loadClientPlugin({
    selection: { provider: 'qoder-intl', model: 'kmodel' },
    remote: {
      status: async () => buildStatus(),
      configure: async (patch) => {
        patches.push({ ...patch })
        if (typeof patch.contextWindow === 'number') configuredContextWindow = patch.contextWindow
        return buildStatus()
      },
    },
  })
  plugin.store.setCurrent({ provider: 'qoder-intl', model: 'kmodel' })
  const slot = plugin.slotOf('conversation.input.model.options', 'qoder-intl-acp-parameters')
  assert.ok(slot, 'registers model-menu context parameter row for qoder-intl')
  const view = plugin.mount(slot.Component, slot.meta.inject('sess-ctx'))
  await flush()
  await flush()
  const trigger = findOne(view.tree, (node) => node.tag === 'button' && node.props.role === 'menuitem')
  assert.ok(trigger, 'renders menuitem trigger for Context')
  assert.match(textOf(trigger), /上下文/)
  assert.match(textOf(trigger), /自动 \(1M\)/)

  trigger.props.onClick()
  await flush()
  const options = findAll(view.tree, (node) => node.tag === 'button' && node.props.role === 'menuitemradio')
  assert.deepEqual(options.map((o) => textOf(o)), ['自动 (1M)', '900K', '512K', '256K'])

  options.find((o) => textOf(o) === '900K').props.onClick()
  await flush()
  await flush()
  assert.deepEqual(patches, [{ contextWindow: 900_000 }])
  const updatedTrigger = findOne(view.tree, (node) => node.tag === 'button' && node.props.role === 'menuitem')
  assert.match(textOf(updatedTrigger), /900K/)

  // Switching to efficient (200K max) caps the displayed label to 900K → 200K.
  plugin.store.setCurrent({ provider: 'qoder-intl', model: 'efficient' })
  await flush()
  await flush()
  const effTrigger = findOne(view.tree, (node) => node.tag === 'button' && node.props.role === 'menuitem')
  assert.match(textOf(effTrigger), /900K → 200K/)

  // Hides completely when a non-Qoder provider is selected.
  plugin.store.setCurrent({ provider: 'deepseek', model: 'deepseek-v4' })
  await flush()
  assert.equal(view.tree, null)
  view.unmount()
})
