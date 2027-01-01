// UI tests for the dual-realm usage pill and settings card in src/client.js.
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

function makeSiteFixture(site) {
  const isCn = site === 'cn'
  return {
    site,
    provider: isCn ? 'qoder' : 'qoder-intl',
    displayName: isCn ? 'Qoder' : 'Qoder Intl',
    state: 'ready',
    version: '1.2.4',
    binary: `/opt/homebrew/bin/${isCn ? 'qodercn' : 'qoder'}`,
    configDir: `/Users/test/.dsh/storages/${isCn ? 'qoder-acp' : 'qoder-intl-acp'}`,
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
        email: isCn ? 'dev@qoder.example' : 'dev@qoder-intl.example',
        authMode: 'oauth',
        env: {},
        contextWindow: 0,
        visibleModels: [],
        availableModels: CATALOG,
      },
    ],
  }
}

function createNoticeStorage() {
  const values = new Map()
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => { values.set(key, String(value)) },
    removeItem: key => { values.delete(key) },
    read: key => values.get(key),
  }
}

function loadClientPlugin({ language = 'zh-CN', sites = ['cn', 'intl'], remote = {}, usage, credits, noticeStorage = createNoticeStorage() } = {}) {
  const { React, mount } = createMiniReact()
  let loadedSpec = null
  const window = { __ModuleLoader__: { load(spec) { loadedSpec = spec } } }

  class CustomDate extends Date {
    static now() { return FIXED_NOW }
  }

  const intervals = new Set()
  const sandbox = {
    window,
    localStorage: noticeStorage,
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
  let currentModel = { provider: 'qoder', model: 'auto' }
  const subscribers = new Set()
  const store = {
    getSnapshot: () => ({ current: currentModel }),
    subscribe: (callback) => { subscribers.add(callback); return () => subscribers.delete(callback) },
    setCurrent(next) { currentModel = next; for (const callback of [...subscribers]) callback() },
  }

  const calls = { status: 0, warmup: 0, configure: [], usage: [], credits: [], refreshAccount: [], beginLogin: [], pollLogin: [], cancelLogin: [], accounts: 0, checkinStatus: 0, checkin: [], configureCheckin: [], checkinCredential: [] }
  const services = {}
  for (const site of sites) {
    const status = makeSiteFixture(site)
    const checkinState = { site, config: { enabled: false, time: '10:05' }, window: '2026-12-24', running: false,
      accounts: [{ accountId: 'default', label: 'Example', enabled: true, hasCredential: false, hasDevice: false }] }
    const service = {
      checkinStatus: async () => { calls.checkinStatus++; return checkinState },
      configureCheckin: async request => { calls.configureCheckin.push(request); checkinState.config = request; return checkinState },
      checkinCredential: async request => { calls.checkinCredential.push(request); checkinState.accounts[0].hasCredential = request.credential !== null; return checkinState },
      checkin: async request => {
        calls.checkin.push(request)
        const run = { results: [{ accountId: 'default', label: 'Example', state: 'success', credits: 100, message: '领取成功', window: '2026-12-24', at: new Date(FIXED_NOW).toISOString() }], at: new Date(FIXED_NOW).toISOString(), trigger: 'manual' }
        checkinState.lastRun = run
        return run
      },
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
          accountLabel: site === 'intl' ? 'dev@qoder-intl.example' : 'dev@qoder.example',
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
          accounts: status.accounts.map((account) => account.id === request.accountId ? { ...account, email: 'new@qoder.example', authMode: 'oauth' } : account),
        }
        Object.assign(status, next)
        return next
      },
      beginLogin: async (request) => {
        calls.beginLogin.push(request)
        const host = site === 'intl' ? 'qoder.com' : 'qoder.cn'
        return {
          accountId: request.accountId,
          url: `https://${host}/device/selectAccounts?sourceType=CLI&nonce=test`,
          expiresAt: new Date(FIXED_NOW + 600_000).toISOString(),
        }
      },
      pollLogin: async (request) => {
        calls.pollLogin.push(request)
        const next = {
          ...status,
          accounts: status.accounts.map((account) => account.id === request.accountId ? { ...account, email: 'new@qoder.example', authMode: 'oauth' } : account),
        }
        Object.assign(status, next)
        return { accountId: request.accountId, state: 'ok', email: 'new@qoder.example', status: next }
      },
      cancelLogin: async (request) => {
        calls.cancelLogin.push(request)
        return status
      },
      ...(remote[site] || {}),
    }
    services[site] = service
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
  const ctx = {
    remote: { $mount: (payload) => { mounted.push(payload); return () => undefined } },
    slots,
    modelDirectories: { directoryFor: () => ({ store }) },
    effect(fn) { fn() },
    get(key) {
      if (key === 'remote.qoderAcp') return services.cn
      if (key === 'remote.qoderIntlAcp') return services.intl
      return undefined
    },
    inject(_deps, callback) { callback(ctx) },
  }
  plugin.apply(ctx)
  const slotOf = (name, key) => registrations.filter((entry) => entry.meta.name === name).find((entry) => key === undefined || entry.meta.id === key || entry.meta.key === key)
  return { registrations, mounted, mount, store, intervals, calls, services, slotOf }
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

test('both realms mount fourteen Typert descriptors sharing the package name', () => {
  const plugin = loadClientPlugin()
  assert.equal(plugin.mounted.length, 1)
  const { package: pkg, descriptors } = plugin.mounted[0]
  assert.equal(pkg, 'dsh-llm-qoder-acp')
  assert.equal(descriptors.length, 28)
  const expected = ['status', 'usage', 'credits', 'warmup', 'configure', 'accounts', 'refreshAccount', 'beginLogin', 'pollLogin', 'cancelLogin', 'checkinStatus', 'checkin', 'configureCheckin', 'checkinCredential']
  for (const service of ['qoderAcp', 'qoderIntlAcp']) {
    const mine = descriptors.filter((descriptor) => descriptor.service === service)
    assert.equal(JSON.stringify(mine.map((descriptor) => descriptor.method)), JSON.stringify(expected), service)
    assert.ok(mine.every((descriptor) => descriptor.namespace === service))
    assert.ok(mine.every((descriptor) => descriptor.invocation.kind === 'direct'))
    assert.ok(mine.every((descriptor) => descriptor.id === `dsh-llm-qoder-acp#${service}/${descriptor.method}`))
    const byMethod = Object.fromEntries(mine.map((descriptor) => [descriptor.method, descriptor]))
    assert.equal(byMethod.status.parameters.length, 0)
    assert.equal(byMethod.warmup.parameters.length, 0)
    assert.equal(byMethod.accounts.parameters.length, 0)
    for (const method of ['usage', 'credits', 'configure', 'refreshAccount', 'beginLogin', 'pollLogin', 'cancelLogin', 'checkin', 'configureCheckin', 'checkinCredential']) {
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
  }
})

// ── UsagePill ─────────────────────────────────────────────────────────────

test('multi-account and checkin notices can be dismissed, restored, and persisted per realm', async () => {
  const noticeStorage = createNoticeStorage()
  const mountSettings = async (plugin, site) => {
    const slot = plugin.slotOf('settings.section', site === 'cn' ? 'qoder-acp' : 'qoder-intl-acp')
    const view = plugin.mount(slot.Component, slot.meta.inject())
    await flush(); await flush()
    return view
  }
  const plugin = loadClientPlugin({ noticeStorage })
  const cn = await mountSettings(plugin, 'cn')
  const control = (view, key) => findOne(view.tree, node => node.props?.[key] === 'true')
  assert.ok(control(cn, 'data-qdr-risk-banner'))
  assert.ok(control(cn, 'data-qdr-checkin-risk'))
  control(cn, 'data-qdr-risk-dismiss').props.onClick()
  control(cn, 'data-qdr-checkin-risk-dismiss').props.onClick()
  assert.equal(control(cn, 'data-qdr-risk-banner'), null)
  assert.equal(control(cn, 'data-qdr-checkin-risk'), null)
  assert.ok(control(cn, 'data-qdr-risk-restore'))
  assert.ok(control(cn, 'data-qdr-checkin-risk-restore'))
  assert.deepEqual(JSON.parse(noticeStorage.read('dsh.qoder-acp.notices.v1')), {
    'qoder:multi-account': true,
    'qoder:checkin-risk': true,
  })
  control(cn, 'data-qdr-risk-restore').props.onClick()
  assert.ok(control(cn, 'data-qdr-risk-banner'))
  assert.equal(control(cn, 'data-qdr-checkin-risk'), null, 'restoring one notice leaves the other dismissed')
  cn.unmount()

  const intl = await mountSettings(plugin, 'intl')
  assert.ok(control(intl, 'data-qdr-risk-banner'), 'CN multi-account choice does not hide Intl')
  assert.ok(control(intl, 'data-qdr-checkin-risk'), 'CN check-in choice does not hide Intl')
  control(intl, 'data-qdr-risk-dismiss').props.onClick()
  control(intl, 'data-qdr-checkin-risk-dismiss').props.onClick()
  assert.equal(control(intl, 'data-qdr-risk-banner'), null)
  assert.equal(control(intl, 'data-qdr-checkin-risk'), null)
  intl.unmount()

  const reloaded = loadClientPlugin({ noticeStorage })
  const cnReloaded = await mountSettings(reloaded, 'cn')
  assert.ok(control(cnReloaded, 'data-qdr-risk-banner'))
  assert.equal(control(cnReloaded, 'data-qdr-checkin-risk'), null)
  control(cnReloaded, 'data-qdr-checkin-risk-restore').props.onClick()
  assert.ok(control(cnReloaded, 'data-qdr-checkin-risk'))
  assert.deepEqual(JSON.parse(noticeStorage.read('dsh.qoder-acp.notices.v1')), {
    'qoder-intl:multi-account': true,
    'qoder-intl:checkin-risk': true,
  })
  cnReloaded.unmount()
})

test('notice preferences fail open without breaking immediate dismiss and restore', async () => {
  const noticeStorage = {
    getItem() { throw new Error('storage blocked') },
    setItem() { throw new Error('storage blocked') },
    removeItem() { throw new Error('storage blocked') },
  }
  const plugin = loadClientPlugin({ noticeStorage })
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush(); await flush()
  const control = key => findOne(view.tree, node => node.props?.[key] === 'true')
  control('data-qdr-risk-dismiss').props.onClick()
  assert.equal(control('data-qdr-risk-banner'), null)
  control('data-qdr-risk-restore').props.onClick()
  assert.ok(control('data-qdr-risk-banner'))
  view.unmount()
})

test('both realm checkin panels keep automation opt-in and route manual actions separately', async () => {
  for (const site of ['cn', 'intl']) {
    const plugin = loadClientPlugin()
    const slot = plugin.slotOf('settings.section', site === 'cn' ? 'qoder-acp' : 'qoder-intl-acp')
    const view = plugin.mount(slot.Component, slot.meta.inject())
    await flush(); await flush()
    const control = key => findOne(view.tree, node => node.props?.[key] === 'true')
    assert.ok(control('data-qdr-checkin-panel'))
    assert.match(textOf(control('data-qdr-checkin-panel')), /社区|未公开/)
    assert.equal(control('data-qdr-checkin-automatic').props['aria-checked'], false)
    assert.equal(control('data-qdr-checkin-time').props.value, '10:05')
    assert.equal(plugin.calls.checkin.length, 0, 'loading status never checks in')
    control('data-qdr-checkin-automatic').props.onClick()
    control('data-qdr-checkin-time').props.onChange({ target: { value: '11:30' } })
    assert.equal(plugin.calls.configureCheckin.length, 0)
    control('data-qdr-checkin-save-config').props.onClick()
    await flush(); await flush()
    assert.deepEqual(JSON.parse(JSON.stringify(plugin.calls.configureCheckin.at(-1))), { enabled: true, time: '11:30' })
    control('data-qdr-checkin-now').props.onClick()
    await flush(); await flush()
    assert.deepEqual(JSON.parse(JSON.stringify(plugin.calls.checkin.at(-1))), {})
    assert.match(textOf(view.tree), /签到成功|领取成功/)
    control('data-qdr-checkin-one').props.onClick()
    await flush(); await flush()
    assert.equal(plugin.calls.checkin.at(-1).accountId, 'default')
    view.unmount()
  }
})

test('checkin credentials are write-only in the panel and form fields clear after saving', async () => {
  const plugin = loadClientPlugin()
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush(); await flush()
  const control = key => findOne(view.tree, node => node.props?.[key] === 'true')
  control('data-qdr-checkin-credential').props.onClick(); await flush()
  assert.equal(control('data-qdr-checkin-token').props.type, 'password')
  control('data-qdr-checkin-token').props.onChange({ target: { value: 'Bearer dt-test-private' } })
  control('data-qdr-checkin-headers').props.onChange({ target: { value: '{"Cosy-MachineId":"example-device"}' } })
  control('data-qdr-checkin-save-credential').props.onClick()
  await flush(); await flush()
  const request = plugin.calls.checkinCredential.at(-1)
  assert.equal(request.accountId, 'default')
  assert.equal(request.credential.accessToken, 'dt-test-private')
  assert.equal(control('data-qdr-checkin-token').props.value, '')
  assert.equal(control('data-qdr-checkin-headers').props.value, '')
  assert.doesNotMatch(textOf(view.tree), /dt-test-private|example-device/)
  control('data-qdr-checkin-delete-credential').props.onClick()
  await flush(); await flush()
  assert.equal(plugin.calls.checkinCredential.at(-1).credential, null)
  view.unmount()
})

test('checkin schedule failures retain the confirmed config and present feedback', async () => {
  const plugin = loadClientPlugin({ remote: { cn: { configureCheckin: async () => { throw new Error('settings write refused') } } } })
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
  const view = plugin.mount(slot.Component, slot.meta.inject())
  await flush(); await flush()
  const control = key => findOne(view.tree, node => node.props?.[key] === 'true')
  control('data-qdr-checkin-automatic').props.onClick()
  control('data-qdr-checkin-save-config').props.onClick()
  await flush(); await flush()
  assert.match(textOf(control('data-qdr-checkin-error')), /settings write refused/)
  assert.equal(plugin.calls.checkin.length, 0)
  view.unmount()
})

test('both realm pills calculate remaining quota independently of context and session spend', async () => {
  for (const site of ['cn', 'intl']) {
    for (const [remaining, total, width] of [[75, 100, '75%'], [0, 100, '0.0%'], [120, 100, '100%']]) {
      const plugin = loadClientPlugin({
        credits: async () => ({ status: 'ok', accountId: 'default', remaining, total, groups: [], updatedAt: new Date(FIXED_NOW).toISOString() }),
        usage: async ({ sessionId }) => ({ session: {
          sessionId, model: 'auto', totalCredits: 2.75,
          contextTokens: 900000, contextWindow: 1000000,
          updatedAt: new Date(FIXED_NOW).toISOString(),
        } }),
      })
      plugin.store.setCurrent({ provider: site === 'cn' ? 'qoder' : 'qoder-intl', model: 'auto' })
      const slot = plugin.slotOf('conversation.input.right', site === 'cn' ? 'qoder-acp-usage' : 'qoder-intl-acp-usage')
      const view = plugin.mount(slot.Component, slot.meta.inject(`quota-${site}-${remaining}`))
      await flush()
      await flush()
      assert.match(textOf(view.tree), /本会话\s*2\.75 积分/)
      assert.doesNotMatch(textOf(view.tree), /900K\/1M ctx/)
      const fill = findOne(view.tree, node => node.props?.className === 'dsh-qdr-bar-fill')
      assert.ok(fill, `${site}: known quota has a bar`)
      assert.equal(fill.props.style.width, width)
      const button = findOne(view.tree, node => node.tag === 'button')
      assert.match(button.props.title, /剩余|Remaining/)
      view.unmount()
    }
  }
})

test('unknown quota totals never masquerade as a measured balance progress', async () => {
  for (const quota of [
    { status: 'ok', remaining: 50 },
    { status: 'ok', remaining: 0, total: 0 },
    { status: 'ok', remaining: 50, total: NaN },
    { status: 'ok', remaining: Infinity, total: 100 },
    { status: 'error' },
  ]) {
    const plugin = loadClientPlugin({ credits: async () => ({ ...quota, accountId: 'default', groups: [] }) })
    const slot = plugin.slotOf('conversation.input.right', 'qoder-acp-usage')
    const view = plugin.mount(slot.Component, slot.meta.inject('unknown-quota'))
    await flush()
    await flush()
    assert.match(textOf(view.tree), /本会话\s*0\.5 积分/)
    assert.equal(findOne(view.tree, node => node.props?.className === 'dsh-qdr-bar-fill'), null)
    view.unmount()
  }
})

test('unknown session spend is distinguished from a confirmed zero in both realms', async () => {
  for (const site of ['cn', 'intl']) {
    for (const spend of [undefined, NaN, Infinity, -1]) {
      const plugin = loadClientPlugin({ usage: async ({ sessionId }) => ({ session: { sessionId, model: 'auto', totalCredits: spend } }) })
      plugin.store.setCurrent({ provider: site === 'cn' ? 'qoder' : 'qoder-intl', model: 'auto' })
      const slot = plugin.slotOf('conversation.input.right', site === 'cn' ? 'qoder-acp-usage' : 'qoder-intl-acp-usage')
      const view = plugin.mount(slot.Component, slot.meta.inject('unknown-spend'))
      await flush()
      await flush()
      assert.match(textOf(view.tree), /本会话 — 积分/)
      assert.doesNotMatch(textOf(view.tree), /本会话 0 积分/)
      view.unmount()
    }
  }
})

test('remaining quota falls back to group totals and warns only when balance is low', async () => {
  for (const [remaining, total, tone] of [
    [10, 100, 'var(--dsw-alias-state-error-primary)'],
    [25, 100, 'var(--dsw-alias-state-warn-primary)'],
    [80, 100, 'currentColor'],
  ]) {
    const plugin = loadClientPlugin({ credits: async () => ({ status: 'ok', remaining, groups: [{ total }], accountId: 'default' }) })
    const slot = plugin.slotOf('conversation.input.right', 'qoder-acp-usage')
    const view = plugin.mount(slot.Component, slot.meta.inject('group-quota'))
    await flush()
    await flush()
    const fill = findOne(view.tree, node => node.props?.['data-qdr-bar-fill'] === 'remaining')
    assert.ok(fill)
    assert.equal(fill.props.style.background, tone)
    assert.equal(fill.props.style.width, `${remaining}%`)
    view.unmount()
  }
})

test('stale quota is clearly marked in both pills and failure time is not presented as a successful refresh', async () => {
  for (const site of ['cn', 'intl']) {
    for (const failed of [false, true]) {
      const plugin = loadClientPlugin({
        usage: async () => ({ session: null }),
        credits: async () => ({ status: failed ? 'error' : 'ok', cached: true,
          remaining: 75, total: 100, groups: [], accountId: 'default',
          error: failed ? 'offline' : undefined, updatedAt: new Date(FIXED_NOW).toISOString() }),
      })
      plugin.store.setCurrent({ provider: site === 'cn' ? 'qoder' : 'qoder-intl', model: 'auto' })
      const slot = plugin.slotOf('conversation.input.right', site === 'cn' ? 'qoder-acp-usage' : 'qoder-intl-acp-usage')
      const view = plugin.mount(slot.Component, slot.meta.inject('stale-quota'))
      await flush(); await flush()
      const button = findOne(view.tree, node => node.tag === 'button')
      const marker = findOne(view.tree, node => node.props?.className === 'dsh-qdr-stale')
      if (failed) {
        assert.ok(marker)
        assert.match(textOf(marker), /上次额度/)
        assert.match(button.props.title, /可能已过期/)
      } else assert.equal(marker, null, 'normal cached results are not stale')
      button.props.onClick()
      await flush(); await flush()
      const dialog = findOne(view.tree, node => node.props?.role === 'dialog')
      if (failed) {
        assert.match(textOf(dialog), /上次结果/)
        assert.match(textOf(dialog), /刷新失败/)
      } else assert.doesNotMatch(textOf(dialog), /上次结果|刷新失败/)
      view.unmount()
    }
  }
})

test('the usage pill shows session spend and remaining quota while context stays in the popover', async () => {
  const { mount, store, calls, slotOf } = loadClientPlugin({
    language: 'zh-CN',
    credits: async () => ({
      status: 'ok', accountId: 'default', accountLabel: 'dev@qoder.example',
      planName: 'Ultra', remaining: 2500, total: 10000, used: 7500,
      groups: [
        { kind: 'plan', name: '套餐积分', used: 7000, total: 9000, remaining: 2000, unit: 'credits' },
        { kind: 'addon', name: '附加包积分', used: 500, total: 1000, remaining: 500, unit: 'credits' },
      ], expiresAt: '2027-01-01T16:00:00.000Z', updatedAt: new Date(FIXED_NOW).toISOString(),
    }),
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
  const slot = slotOf('conversation.input.right', 'qoder-acp-usage')
  assert.ok(slot, 'cn UsagePill registers on conversation.input.right')
  assert.equal(slot.meta.order < (slotOf('conversation.input.right', 'qoder-intl-acp-usage').meta.order), true)
  const view = mount(slot.Component, slot.meta.inject('session-q'))
  await flush()
  await flush()
  assert.equal(calls.usage.length, 1)
  assert.equal(calls.usage[0].sessionId, 'session-q')
  assert.equal(calls.credits.length, 1)
  const text = textOf(view.tree)
  assert.match(text, /^Qoder/)
  assert.match(text, /本会话\s*12\.5 积分/)
  assert.doesNotMatch(text, /2,500 积分|150K\/1M ctx/)
  assert.match(text, /排队中/)
  const button = findOne(view.tree, (node) => node.tag === 'button')
  assert.match(button.props.title, /排队/)
  assert.match(button.props.title, /10605/)
  const queueBadge = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-queue')
  assert.ok(queueBadge, 'the queued badge renders in the trigger')
  const fills = findAll(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-bar-fill')
  assert.equal(fills.length, 1)
  assert.equal(fills[0].props.style.width, '25%')

  button.props.onClick()
  await flush()
  await flush()
  const dialog = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  assert.ok(dialog, 'clicking the pill opens the details popover')
  const dialogText = textOf(dialog)
  assert.match(dialogText, /Qoder CN 账号额度/)
  assert.match(dialogText, /2,500 积分/)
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

test('the pill keeps zero session spend and omits a quota bar when account quota is unavailable', async () => {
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
  const slot = slotOf('conversation.input.right', 'qoder-acp-usage')
  const view = mount(slot.Component, slot.meta.inject('session-plain'))
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /Qoder/)
  assert.doesNotMatch(text, /500\/200K ctx/)
  assert.match(text, /Session\s*0 credits/)
  assert.doesNotMatch(text, /Queued|排队/)
  const button = findOne(view.tree, (node) => node.tag === 'button')
  const fill = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-bar-fill')
  assert.equal(fill, null)
  button.props.onClick()
  await flush()
  await flush()
  const dialog = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  assert.match(textOf(dialog), /Session credits/)
  assert.match(textOf(dialog), /0 credits/)
  assert.doesNotMatch(textOf(dialog), /Queued/)
  view.unmount()
})

test('the qoder-intl pill tracks the intl provider and service separately', async () => {
  const { mount, store, calls, slotOf } = loadClientPlugin({
    language: 'zh-CN',
    usage: async ({ sessionId }) => ({
      session: {
        sessionId,
        model: 'qmodel_latest',
        contextTokens: 140_000,
        contextWindow: 200_000,
        totalCredits: 3.25,
        queueSuspected: false,
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
    }),
  })
  const cnSlot = slotOf('conversation.input.right', 'qoder-acp-usage')
  const cnView = mount(cnSlot.Component, cnSlot.meta.inject('session-cn'))
  await flush()
  await flush()
  const cnButton = findOne(cnView.tree, (node) => node.tag === 'button')
  cnButton.props.onClick()
  await flush()
  await flush()
  const cnDialog = findOne(cnView.tree, (node) => node.props && node.props.role === 'dialog')
  assert.match(textOf(cnDialog), /3\.25 积分/)
  const cnFill = findOne(cnView.tree, (node) => node.props && node.props.className === 'dsh-qdr-bar-fill')
  assert.equal(cnFill.props.style.width, '100%')
  assert.equal(cnFill.props.style.background, 'currentColor')
  cnView.unmount()
  store.setCurrent({ provider: 'qoder-intl', model: 'qmodel_latest' })
  const intlSlot = slotOf('conversation.input.right', 'qoder-intl-acp-usage')
  assert.equal(intlSlot.meta.order, cnSlot.meta.order + 1)
  const view = mount(intlSlot.Component, intlSlot.meta.inject('session-intl'))
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /^Qoder Intl/)
  assert.match(text, /本会话\s*3\.25 积分/)
  assert.doesNotMatch(text, /20,300 积分|140K\/200K ctx/)
  const fill = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-bar-fill')
  assert.equal(fill.props.style.width, '100%')
  assert.equal(fill.props.style.background, 'currentColor')
  const cnButtonAgain = findOne(view.tree, (node) => node.tag === 'button')
  assert.ok(cnButtonAgain)
  assert.equal(calls.usage.at(-1).sessionId, 'session-intl')
  view.unmount()
})

test('the pill surfaces an error badge and retry popover when usage and credits cannot be read', async () => {
  const { mount, slotOf } = loadClientPlugin({
    language: 'zh-CN',
    usage: async () => { throw new Error('boom') },
    credits: async () => ({ status: 'error', accountId: 'default', accountLabel: '', error: 'quota unavailable', groups: [], updatedAt: new Date(FIXED_NOW).toISOString() }),
  })
  const slot = slotOf('conversation.input.right', 'qoder-acp-usage')
  const view = mount(slot.Component, slot.meta.inject('session-err'))
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /^Qoder/)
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
  const emptySlot = emptyPlugin.slotOf('conversation.input.right', 'qoder-acp-usage')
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
  const namedSlot = namedPlugin.slotOf('conversation.input.right', 'qoder-acp-usage')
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
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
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

test('the cn settings card exposes status, policy choices, models, accounts, and the anti-risk banner', async () => {
  const plugin = loadClientPlugin()
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
  assert.ok(slot, 'cn settings card registers at qoder-acp')
  assert.equal(slot.meta.label(), 'Qoder CN')
  assert.equal(slot.meta.order, 45)
  const injected = slot.meta.inject()
  assert.equal(injected.label, 'Qoder CN')
  assert.equal(injected.cliName, 'qodercn')
  const view = plugin.mount(slot.Component, injected)
  await flush()
  await flush()
  const text = textOf(view.tree)
  assert.match(text, /^Qoder/)
  assert.match(text, /状态已连接 · qodercn 1\.2\.4/)
  assert.doesNotMatch(text, /上下文窗口/)
  assert.doesNotMatch(text, /默认思考/)
  assert.match(text, /MCP 传输自动 · HTTP 优先/)
  assert.match(text, /单账号并发上限2/)
  assert.match(text, /限流自动换号关闭（推荐防风控）/)
  // The model block receives the status catalog through the provider adapter.
  assert.match(text, /已选 2 \/ 3 个模型/)
  // The account panel renders the built-in multi-account notice above the rows.
  const banner = findOne(view.tree, (node) => node.props && node.props['data-qdr-risk-banner'] === 'true')
  assert.ok(banner, 'risk banner is rendered inside the accounts panel')
  const bannerText = textOf(banner)
  assert.match(bannerText, /多账号提醒/)
  assert.match(bannerText, /硬件指纹/)
  assert.match(bannerText, /单号正常使用不受影响/)
  assert.match(bannerText, /单主力号/)
  assert.match(bannerText, /低并发/)
  assert.match(text, /dev@qoder\.example/)
  // The environment card shows only the binary path and config root.
  const env = findOne(view.tree, (node) => node.props && node.props.className === 'dsh-qdr-section')
  assert.ok(env)
  const envText = textOf(env)
  assert.match(envText, /\/opt\/homebrew\/bin\/qodercn/)
  assert.match(envText, /\/Users\/test\/\.dsh\/storages\/qoder-acp/)
  assert.doesNotMatch(envText, /鉴权/)

  // Refresh reruns warmup and force-refreshes credits rather than plain status.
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
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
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
  assert.deepEqual(choices.map(textOf), ['1', '2', '4', '8', '关闭（不限单账号并发）'])
  choices.find((node) => textOf(node) === '4').props.onClick()
  await flush()
  await flush()
  assert.equal(JSON.stringify(plugin.calls.configure.at(-1)), JSON.stringify({ maxConcurrentPerAccount: 4 }))
  assert.match(textOf(view.tree), /单账号并发上限4/)
  view.unmount()
})

test('both realm settings preserve and submit the disabled per-account limit', async () => {
  for (const site of ['cn', 'intl']) {
    const plugin = loadClientPlugin({ remote: { [site]: {
      status: async () => ({ ...makeSiteFixture(site), maxConcurrentPerAccount: 0 }),
    } } })
    const slot = plugin.slotOf('settings.section', site === 'cn' ? 'qoder-acp' : 'qoder-intl-acp')
    const view = plugin.mount(slot.Component, slot.meta.inject())
    await flush(); await flush()
    const row = () => findOne(view.tree, node => node.tag === 'button' && textOf(node).startsWith('单账号并发上限'))
    assert.match(textOf(row()), /关闭（不限单账号并发）/)
    row().props.onClick(); await flush()
    let choices = findAll(view.tree, node => node.props?.['aria-checked'] !== undefined)
    assert.equal(choices.find(node => textOf(node) === '关闭（不限单账号并发）').props['aria-checked'], true)
    choices.find(node => textOf(node) === '2').props.onClick(); await flush(); await flush()
    assert.equal(plugin.calls.configure.at(-1).maxConcurrentPerAccount, 2)
    row().props.onClick(); await flush()
    choices = findAll(view.tree, node => node.props?.['aria-checked'] !== undefined)
    choices.find(node => textOf(node) === '关闭（不限单账号并发）').props.onClick(); await flush(); await flush()
    assert.equal(plugin.calls.configure.at(-1).maxConcurrentPerAccount, 0)
    assert.match(textOf(row()), /关闭（不限单账号并发）/)
    view.unmount()
  }
})

test('the intl settings card binds qoderIntlAcp, label Qoder Intl, and cliName qoder', async () => {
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
  assert.match(text, /\/opt\/homebrew\/bin\/qoder/)
  assert.match(text, /\/Users\/test\/\.dsh\/storages\/qoder-intl-acp/)
  assert.match(text, /dev@qoder-intl\.example/)
  assert.equal(plugin.calls.configure.length, 0)
  view.unmount()
})

test('provider-card entries register for both realms and show the model catalog block', async () => {
  const plugin = loadClientPlugin()
  const cnSlot = plugin.slotOf('settings.models.provider-card', 'llm-qoder-acp')
  const intlSlot = plugin.slotOf('settings.models.provider-card', 'llm-qoder-intl-acp')
  assert.ok(cnSlot)
  assert.ok(intlSlot)
  const view = plugin.mount(cnSlot.Component, cnSlot.meta.inject())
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
  const base = makeSiteFixture('cn')
  const accounts = [{ ...base.accounts[0], email: '', authMode: 'none' }]
  let pollStep = 0
  const plugin = loadClientPlugin({
    remote: {
      cn: {
        status: async () => ({ ...base, accounts }),
        configure: async (patch) => ({ ...base, ...patch, accounts }),
        warmup: async () => ({ ...base, accounts }),
        pollLogin: async (req) => {
          pollStep += 1
          if (pollStep === 1) return { accountId: req.accountId, state: 'pending', email: '', status: { ...base, accounts } }
          const signed = [{ ...base.accounts[0], email: 'new@qoder.example', authMode: 'oauth' }]
          return { accountId: req.accountId, state: 'ok', email: 'new@qoder.example', status: { ...base, accounts: signed } }
        },
      },
    },
  })
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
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
  assert.match(link.props.href, /^https:\/\/qoder\.cn\/device\/selectAccounts\?/)
  assert.equal(findOne(view.tree, (node) => node.tag === 'pre'), null, 'no terminal command box is shown')
  assert.ok(findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '复制链接'), 'renders a Copy link button for VPS use')
  const check = findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '检测登录')
  assert.ok(check)
  // First click sees pending and shows browser-authorization hint (not terminal hint).
  check.props.onClick()
  await flush()
  await flush()
  assert.match(textOf(view.tree), /浏览器打开授权链接/)
  assert.doesNotMatch(textOf(view.tree), /终端/)
  // Second click sees ok and closes the login panel with signed-in notice.
  const check2 = findOne(view.tree, (node) => node.tag === 'button' && textOf(node) === '检测登录')
  assert.ok(check2)
  check2.props.onClick()
  await flush()
  await flush()
  assert.equal(pollStep, 2)
  assert.match(textOf(view.tree), /已登录 new@qoder\.example/)
  assert.equal(findOne(view.tree, (node) => node.tag === 'a'), null, 'login panel closes after completion')
  view.unmount()
})

test('expired or failed pollLogin closes the login panel and surfaces the error', async () => {
  const base = makeSiteFixture('cn')
  const accounts = [{ ...base.accounts[0], email: '', authMode: 'none' }]
  const plugin = loadClientPlugin({
    remote: {
      cn: {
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
    },
  })
  const slot = plugin.slotOf('settings.section', 'qoder-acp')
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
    remote: {
      intl: {
        status: async () => buildStatus(),
        configure: async (patch) => {
          patches.push({ ...patch })
          if (typeof patch.contextWindow === 'number') configuredContextWindow = patch.contextWindow
          return buildStatus()
        },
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
