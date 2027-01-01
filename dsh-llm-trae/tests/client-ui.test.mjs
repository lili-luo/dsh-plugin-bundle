import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Config } from '../lib/config.js'
import { TraeRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const libClientPath = join(root, 'lib', 'client.js')
const srcClientPath = join(root, 'src', 'client.js')
const modelSelectionPath = join(root, 'src', 'model-selection.js')

function clientBundleFromSrc() {
  return `;(() => {\n${readFileSync(modelSelectionPath, 'utf8')}\n${readFileSync(srcClientPath, 'utf8')}\n})();\n`
}

function createMiniReact() {
  let active = null
  const flatten = (items, out = []) => {
    for (const item of items) {
      if (Array.isArray(item)) flatten(item, out)
      else if (item !== null && item !== undefined && typeof item !== 'boolean') out.push(item)
    }
    return out
  }
  const depsEqual = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const React = {
    createElement(type, props, ...children) {
      const flat = flatten(children)
      const nextProps = { ...(props || {}) }
      if (flat.length > 0) nextProps.children = flat
      return { __vnode: true, type, props: nextProps }
    },
    useState(initial) {
      const inst = active
      const idx = inst.hookIndex++
      if (!(idx in inst.hooks)) inst.hooks[idx] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = inst.hooks[idx]
      const setState = (next) => {
        const val = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(val, slot.value)) {
          slot.value = val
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
      const inst = active
      React.useEffect(() => subscribe(() => inst.root.render()), [subscribe])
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
          const children = (vnode.props.children || []).map((c, i) => renderVNode(c, `${path}/${i}`)).filter(c => c !== null)
          return { tag: vnode.type, props: vnode.props, children }
        }
        root.tree = renderVNode(React.createElement(Component, root.props), 'root')
        while (root.pendingEffects.length > 0) {
          for (const fn of root.pendingEffects.splice(0)) fn()
        }
        return root.tree
      },
      unmount() {
        for (const inst of root.instances.values()) {
          for (const hook of inst.hooks) if (hook && typeof hook.cleanup === 'function') hook.cleanup()
        }
      },
    }
    root.render()
    return root
  }
  return { React, mount }
}

const textOf = (n) => (n == null ? '' : typeof n === 'string' ? n : (n.children || []).map(textOf).join(''))
const flush = async () => { await new Promise(r => setTimeout(r, 0)) }
function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findNodes(child, pred, out)
  return out
}

const CONTEXT_OPTIONS = [
  { value: 0, label: 'Auto (per model)' },
  { value: 1048576, label: '1M' },
  { value: 500000, label: '500K' },
  { value: 200000, label: '200K' },
]

function createFakeStatus(overrides = {}) {
  return {
    state: 'ready',
    provider: 'trae',
    displayName: 'TRAE',
    configDir: '/tmp/trae-test',
    configuredContextWindow: 0,
    defaultEffort: 'high',
    visibleModels: ['DeepSeek-V4.1-Flash'],
    creditPolicy: { enabled: true, horizonDays: 30 },
    rotateOnRateLimit: false,
    models: [{ id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek-V4.1-Flash', efforts: ['high'], contextWindow: 200000 }],
    availableModels: [{ id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek-V4.1-Flash', enabled: true }],
    accounts: [],
    engineMode: 'solo',
    configuredEngineMode: 'solo',
    engineModes: ['solo'],
    contextOptions: CONTEXT_OPTIONS,
    acpPermissionMode: 'auto',
    acpPermissionPolicy: 'ask-dsh',
    mcpTransport: 'auto',
    acpCli: {
      found: false,
      installHint: 'sh -c "$(curl -fsSL https://trae.cn/trae-cli/install_v2.sh)"',
    },
    acpGate: {
      unlocked: false,
      effectiveEngineMode: 'solo',
      configuredEngineMode: 'solo',
      availableEngineModes: ['solo'],
      eligibleAccountCount: 0,
      signedInAccountCount: 1,
      gateState: 'locked_free_only',
      reason: '当前已启用账号均为 Free，TRAE CLI (ACP) 需 Lite 及以上会员或企业版；升级并刷新后将自动开放',
      cliFound: false,
    },
    ...overrides,
  }
}

function makeFakeRemote(initial = {}) {
  const state = createFakeStatus(initial)
  const patches = []
  const build = () => ({
    ...state,
    creditPolicy: state.creditPolicy ? { ...state.creditPolicy } : { enabled: true, horizonDays: 30 },
    accounts: Array.isArray(state.accounts) ? state.accounts.map((row) => ({ ...row })) : [],
    acpGate: state.acpGate ? { ...state.acpGate } : undefined,
    acpCli: state.acpCli ? { ...state.acpCli } : undefined,
  })
  const configure = async (patch) => {
    patches.push({ ...patch })
    if (typeof patch.contextWindow === 'number') state.configuredContextWindow = patch.contextWindow
    if (typeof patch.engineMode === 'string') {
      state.engineMode = patch.engineMode
      state.configuredEngineMode = patch.engineMode
      if (state.acpGate) {
        state.acpGate = { ...state.acpGate, effectiveEngineMode: patch.engineMode, configuredEngineMode: patch.engineMode }
      }
    }
    for (const key of ['mcpTransport', 'acpPermissionMode', 'acpPermissionPolicy']) {
      if (typeof patch[key] === 'string') state[key] = patch[key]
    }
    return build()
  }
  return { status: async () => build(), configure, build, patches, state }
}

function makeDirectoryStore(initial) {
  let current = initial
  const subs = new Set()
  return {
    store: {
      getSnapshot: () => ({ current }),
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn) },
    },
    setCurrent(next) {
      current = next
      for (const fn of subs) fn()
    },
  }
}

function loadScenarioPlugin(options = {}) {
  const { React, mount } = createMiniReact()
  let spec = null
  const sandbox = {
    window: { __ModuleLoader__: { load(s) { spec = s } } },
    document: { addEventListener() {}, removeEventListener() {} },
    navigator: { language: 'zh-CN' },
    Date,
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
    setInterval() { return {} },
    clearInterval() {},
  }
  vm.runInNewContext(readFileSync(libClientPath, 'utf8'), sandbox, { filename: libClientPath })
  const plugin = spec.factory((pkg) => {
    if (pkg === 'react') return React
    if (pkg === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Modal(p) { return p.open ? React.createElement('div', { role: 'dialog', 'aria-label': p.title }, p.children) : null },
        Button(p) { return React.createElement('button', { type: 'button', disabled: p.disabled, onClick: p.onClick }, p.children) },
      }
    }
    throw new Error(`Unexpected require(${pkg})`)
  })
  const defaultRemote = makeFakeRemote(options.status || {})
  const remote = options.remote || defaultRemote
  const service = {
    status: async () => await remote.status(),
    warmup: async () => await remote.status(),
    configure: async (patch) => await remote.configure(patch),
    credits: async () => ({ status: 'ok', usable: 660, unusable: 0, packages: [] }),
    creditExpiry: async () => ({ horizonDays: 30, accounts: {} }),
    usage: async () => ({ session: { model: 'DeepSeek-V4.1-Flash' } }),
    checkinStatus: async () => null,
    checkin: async () => ({ results: [] }),
    configureCheckin: async () => null,
    configureCreditPolicy: async () => await remote.status(),
    deleteAccount: async () => await remote.status(),
    refreshAccount: async () => await remote.status(),
    beginLogin: async () => ({}),
    submitCallback: async () => ({ state: 'pending' }),
    pollLogin: async () => ({ state: 'pending' }),
    cancelLogin: async () => await remote.status(),
    importToken: async () => await remote.status(),
    testModel: async () => ({}),
  }
  const directory = makeDirectoryStore({ provider: 'trae', model: 'DeepSeek-V4.1-Flash' })
  const registrations = []
  const disposers = []
  const declared = new Set(options.declaredSlots || [
    'settings.section',
    'settings.models.provider-card',
    'conversation.input.right',
    'conversation.input.model.options',
  ])
  const pending = new Map()
  const slots = {
    spec: (name) => (declared.has(name) ? { kind: 'list', scope: 'session' } : undefined),
    specDynamic: (name) => (declared.has(name) ? { kind: 'list', scope: 'session' } : undefined),
    inject(name, factory) {
      if (declared.has(name)) {
        const cleanup = factory()
        return typeof cleanup === 'function' ? cleanup : () => {}
      }
      const list = pending.get(name) || []
      list.push(factory)
      pending.set(name, list)
      return () => {}
    },
    register(meta, Component) {
      const entry = { meta, Component }
      registrations.push(entry)
      return () => { const i = registrations.indexOf(entry); if (i >= 0) registrations.splice(i, 1) }
    },
  }
  const ctx = {
    remote: { $mount() {} },
    slots,
    modelDirectories: { directoryFor: () => ({ store: directory.store }) },
    get: (key) => (key === 'remote:traeProvider' || key === 'remote.traeProvider' ? service : undefined),
    inject: (_deps, cb) => cb(ctx),
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
  }
  plugin.apply(ctx)
  const slotOf = (name, key) => registrations
    .filter((entry) => entry.meta.name === name)
    .find((entry) => key === undefined || entry.meta.id === key || entry.meta.key === key)
  return {
    mount,
    registrations,
    slotOf,
    store: directory.store,
    setCurrent: directory.setCurrent,
    patches: remote.patches,
    dispose: () => { for (const fn of disposers.splice(0).reverse()) { try { fn() } catch { /* ignore */ } } },
  }
}

test('composed lib/client.js matches build output and mounts all UI slots cleanly', async () => {
  assert.equal(existsSync(libClientPath), true)
  assert.equal(readFileSync(libClientPath, 'utf8'), clientBundleFromSrc())

  const dir = mkdtempSync(join(tmpdir(), 'trae-ui-test-'))
  let rt = null
  try {
    const fetchImpl = async (url, init) => {
      const sUrl = String(url)
      if (sUrl.includes('/cloudide/api/v3/trae/GetUserInfo')) {
        return new Response(JSON.stringify({ Result: { UserID: 'u1', ScreenName: 'Alice' } }), { status: 200 })
      }
      if (sUrl.includes('/api/ide/v1/get_detail_param')) {
        const body = JSON.parse(init.body)
        if (body.function === 'solo_work_remote') {
          return new Response(JSON.stringify({
            config_info_list: [
              {
                config_name: 'DeepSeek-V4.1-Flash',
                context_window_tokens: { dev: 200000, max: 1000000 },
                display_config: { display_name: 'DeepSeek-V4.1-Flash', multimodal: true },
                display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.11 } } }),
              },
              {
                config_name: 'glm-5.3-flash',
                context_window_tokens: { dev: 200000, max: 200000 },
                display_config: { display_name: 'GLM-5.3-Flash', multimodal: false },
                display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.08 } } }),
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
        return new Response(JSON.stringify({
          user_entitlement_pack_list: [{
            group_name: 'pack',
            expire_time: Math.floor(Date.now() / 1000) + 86400 * 5,
            entitlement_base_info: { available_endpoint: 0, product_id: 221, entitlement_id: 'e1', quota: { credits_limit: 660 } },
            usage: {},
          }],
        }), { status: 200 })
      }
      if (sUrl.includes('/trae/api/v2/ug/checkin_credits/status')) {
        return new Response(JSON.stringify({ code: 0, checked_in: false, credits: 100, enable: true }), { status: 200 })
      }
      throw new Error(`Unexpected URL ${sUrl}`)
    }

    rt = new TraeRuntime({ config: Config({ configDir: dir, warmup: false }), fetchImpl })
    await rt.importToken('acc-1', 'jwt-token-1')
    await rt.warmupOnBoot()

    const { React, mount } = createMiniReact()
    let spec = null
    const sandbox = {
      window: { __ModuleLoader__: { load(s) { spec = s } } },
      document: { addEventListener() {}, removeEventListener() {} },
      navigator: { language: 'zh-CN' },
      Date,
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
      setInterval() { return {} },
      clearInterval() {},
    }
    vm.runInNewContext(readFileSync(libClientPath, 'utf8'), sandbox, { filename: libClientPath })
    assert.equal(spec.id, 'dsh-llm-trae')

    const plugin = spec.factory((pkg) => {
      if (pkg === 'react') return React
      if (pkg === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          Modal(p) { return p.open ? React.createElement('div', { role: 'dialog', 'aria-label': p.title }, p.children) : null },
          Button(p) { return React.createElement('button', { type: 'button', disabled: p.disabled, onClick: p.onClick }, p.children) },
        }
      }
      throw new Error(`Unexpected require(${pkg})`)
    })

    const slots = new Map()
    const declared = new Set([
      'settings.section',
      'settings.models.provider-card',
      'conversation.input.right',
      'conversation.input.model.options',
    ])
    let mountedDescriptors = null
    const configureCalls = []
    const remoteService = {
      status: async () => rt.status(),
      warmup: async () => await rt.warmupOnBoot(),
      configure: async (patch) => {
        configureCalls.push(patch)
        return rt.configure(patch)
      },
      credits: async (req) => await rt.creditsFor(req),
      usage: async () => ({ session: { model: 'DeepSeek-V4.1-Flash', engineMode: 'solo', planLabel: 'Free' } }),
      checkinStatus: async () => rt.checkin.status(),
    }

    let current = { provider: 'trae', model: 'DeepSeek-V4.1-Flash' }
    const subs = new Set()
    const modelStore = {
      getSnapshot: () => ({ current }),
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn) },
    }

    const ctx = {
      remote: { $mount(info) { mountedDescriptors = info } },
      slots: {
        spec: (name) => (declared.has(name) ? { kind: 'list', scope: 'session' } : undefined),
        specDynamic: (name) => (declared.has(name) ? { kind: 'list', scope: 'session' } : undefined),
        inject(slot, factory) {
          if (!declared.has(slot)) return () => {}
          const cleanup = factory()
          return typeof cleanup === 'function' ? cleanup : () => {}
        },
        register(meta, Component) { slots.set(meta.name, { meta, Component }); return () => { slots.delete(meta.name) } },
      },
      modelDirectories: { directoryFor: () => ({ store: modelStore }) },
      get(key) { return key === 'remote.traeProvider' ? remoteService : undefined },
      effect(fn) { return fn() },
      inject(deps, cb) { cb(ctx) },
    }

    plugin.apply(ctx)
    assert.equal(mountedDescriptors.package, 'dsh-llm-trae')
    assert.equal(mountedDescriptors.descriptors.length, 18)
    assert.equal(slots.has('settings.section'), true)
    assert.equal(slots.has('settings.models.provider-card'), true)
    assert.equal(slots.has('conversation.input.right'), true)
    assert.equal(slots.has('conversation.input.model.options'), true)
    assert.equal(slots.has('conversation.input.model.parameters'), false)

    const settingsSlot = slots.get('settings.section')
    const settingsRoot = mount(settingsSlot.Component, settingsSlot.meta.inject())
    await flush()
    await flush()

    const initialText = textOf(settingsRoot.tree)
    assert.match(initialText, /TRAE/)
    assert.match(initialText, /Alice/)
    assert.match(initialText, /全部 2 个模型/)
    assert.match(initialText, /DeepSeek-V4\.1-Flash/)
    assert.match(initialText, /glm-5\.3-flash/)
    assert.doesNotMatch(initialText, /尚未获取模型目录/)
    assert.doesNotMatch(initialText, /该提供商没有上报任何模型/)
    assert.doesNotMatch(initialText, /上下文窗口/)
    assert.doesNotMatch(initialText, /默认思考/)

    // Click "获取可用模型" and verify the selection modal opens with checkboxes and no error.
    const fetchBtn = findNodes(settingsRoot.tree, n => n.tag === 'button' && textOf(n).includes('获取可用模型'))[0]
    assert.ok(fetchBtn, 'Fetch models button should exist')
    fetchBtn.props.onClick()
    await flush()
    await flush()

    const dialogs = findNodes(settingsRoot.tree, n => n.tag === 'div' && n.props?.role === 'dialog')
    assert.equal(dialogs.length, 1)
    const checkboxes = findNodes(dialogs[0], n => n.tag === 'input' && n.props?.type === 'checkbox')
    assert.equal(checkboxes.length, 2)
    assert.doesNotMatch(textOf(settingsRoot.tree), /该提供商没有上报任何模型/)

    // Click inline remove on one model and verify configure({ visibleModels: [...] }) + badge update.
    const removeBtns = findNodes(settingsRoot.tree, n => n.tag === 'button' && n.props?.className === 'dsh-modelselection-remove')
    assert.equal(removeBtns.length, 2)
    removeBtns[1].props.onClick()
    await flush()
    await flush()
    assert.equal(configureCalls.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(configureCalls[0])), { visibleModels: ['DeepSeek-V4.1-Flash'] })
    assert.match(textOf(settingsRoot.tree), /已选 1 \/ 2 个模型/)

    const pillSlot = slots.get('conversation.input.right')
    const pillRoot = mount(pillSlot.Component, pillSlot.meta.inject('sess-1'))
    await flush()
    await flush()
    assert.match(textOf(pillRoot.tree), /660/)
    const pillBtn = findNodes(pillRoot.tree, n => n.tag === 'button' && (n.props?.className === 'dsh-trae-pill-trigger'))[0]
    assert.ok(pillBtn, 'usage pill trigger should exist')
    pillBtn.props.onClick()
    await flush()
    await flush()
    const pillText = textOf(pillRoot.tree)
    assert.match(pillText, /运行模式/)
    assert.match(pillText, /SOLO 直连/)
    assert.match(pillText, /套餐/)
    assert.match(pillText, /Free/)

    // Hide pill when another provider is active.
    current = { provider: 'deepseek', model: 'deepseek-chat' }
    for (const fn of subs) fn()
    assert.equal(pillRoot.tree, null)
  } finally {
    if (rt !== null) await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('model menu binds conversation.input.model.options once and legacy parameters wins when both coexist', () => {
  const modern = loadScenarioPlugin()
  try {
    const entries = modern.registrations.filter((entry) => entry.meta.name.startsWith('conversation.input.model.'))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].meta.name, 'conversation.input.model.options')
    assert.equal(entries[0].meta.id, 'trae-parameters')
  } finally {
    modern.dispose()
  }
  const legacy = loadScenarioPlugin({
    declaredSlots: [
      'settings.section',
      'settings.models.provider-card',
      'conversation.input.right',
      'conversation.input.model.options',
      'conversation.input.model.parameters',
    ],
  })
  try {
    const entries = legacy.registrations.filter((entry) => entry.meta.name.startsWith('conversation.input.model.'))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].meta.name, 'conversation.input.model.parameters')
  } finally {
    legacy.dispose()
  }
})

test('free plan hides window/effort settings, shows Free SOLO badge and gate lock, and menu exposes only context', async () => {
  const remote = makeFakeRemote({
    configuredContextWindow: 0,
    accounts: [{
      id: 'acc-free',
      label: 'Alice',
      signedIn: true,
      enabled: true,
      plan: 'free',
      planLabel: 'Free',
      planStatus: 'active',
      acpEligibility: 'denied',
      acpAllowed: false,
      entitlementSource: 'pay_status',
    }],
    acpGate: {
      unlocked: false,
      effectiveEngineMode: 'solo',
      configuredEngineMode: 'solo',
      availableEngineModes: ['solo'],
      eligibleAccountCount: 0,
      signedInAccountCount: 1,
      gateState: 'locked_free_only',
      reason: '当前已启用账号均为 Free，TRAE CLI (ACP) 需 Lite 及以上会员或企业版；升级并刷新后将自动开放',
      cliFound: false,
    },
  })
  const plugin = loadScenarioPlugin({ remote })
  try {
    const settingsSlot = plugin.slotOf('settings.section', 'trae')
    const settingsRoot = plugin.mount(settingsSlot.Component, settingsSlot.meta.inject())
    await flush()
    await flush()
    await flush()
    const settingsText = textOf(settingsRoot.tree)
    assert.doesNotMatch(settingsText, /上下文窗口/)
    assert.doesNotMatch(settingsText, /默认思考/)
    assert.match(settingsText, /已连接 · SOLO 直连/)
    assert.match(settingsText, /Free · 仅 SOLO/)
    assert.match(settingsText, /已自动锁定（免费版）/)
    assert.match(settingsText, /SOLO 直连（ACP 未解锁）/)
    assert.match(settingsText, /需 Lite 及以上会员或企业版/)
    assert.equal(findNodes(settingsRoot.tree, (n) => n.props?.['data-trae-acp-config'] === 'true').length, 0)
    settingsRoot.unmount()

    const menuSlot = plugin.slotOf('conversation.input.model.options', 'trae-parameters')
    assert.ok(menuSlot, 'menu options slot registered')
    const menuRoot = plugin.mount(menuSlot.Component, menuSlot.meta.inject('sess-free'))
    await flush()
    await flush()
    await flush()
    assert.doesNotMatch(textOf(menuRoot.tree), /运行模式/)
    const triggers = findNodes(menuRoot.tree, (n) => n.tag === 'button' && n.props?.role === 'menuitem')
    assert.equal(triggers.length, 1)
    assert.match(textOf(triggers[0]), /上下文/)
    assert.match(textOf(triggers[0]), /满血·按模型/)
    triggers[0].props.onClick()
    await flush()
    const options = findNodes(menuRoot.tree, (n) => n.tag === 'button' && n.props?.role === 'menuitemradio')
    assert.deepEqual(options.map((node) => textOf(node)), ['满血·按模型', '1M', '500K', '200K'])
    const option500 = options.find((node) => textOf(node).includes('500K'))
    assert.ok(option500, '500K option should be rendered')
    option500.props.onClick()
    await flush()
    await flush()
    await flush()
    assert.deepEqual(JSON.parse(JSON.stringify(plugin.patches)), [{ contextWindow: 500000 }])
    const updatedTrigger = findNodes(menuRoot.tree, (n) => n.tag === 'button' && n.props?.role === 'menuitem')[0]
    assert.match(textOf(updatedTrigger), /500K/)
    menuRoot.unmount()
  } finally {
    plugin.dispose()
  }
})

test('unlocked pro plan shows ACP auto-unlock, ACP config rows, and switchable engine mode in settings and menu', async () => {
  const validUntil = Date.UTC(2027, 6, 1, 12, 0, 0)
  const remote = makeFakeRemote({
    configuredContextWindow: 0,
    engineMode: 'acp_native',
    configuredEngineMode: 'acp_native',
    engineModes: ['solo', 'acp_native', 'acp_bridge'],
    accounts: [{
      id: 'acc-pro',
      label: 'Alice',
      signedIn: true,
      enabled: true,
      plan: 'pro',
      planLabel: 'Pro',
      planStatus: 'active',
      planValidUntil: validUntil,
      acpEligibility: 'allowed',
      acpAllowed: true,
      entitlementSource: 'pay_status',
    }],
    acpPermissionMode: 'auto',
    acpPermissionPolicy: 'ask-dsh',
    mcpTransport: 'auto',
    acpCli: {
      found: true,
      path: '/usr/local/bin/traecli',
      version: '0.228.0',
      source: 'path',
      installHint: 'sh -c "$(curl -fsSL https://trae.cn/trae-cli/install_v2.sh)"',
    },
    acpGate: {
      unlocked: true,
      effectiveEngineMode: 'acp_native',
      configuredEngineMode: 'acp_native',
      availableEngineModes: ['solo', 'acp_native', 'acp_bridge'],
      eligibleAccountCount: 1,
      signedInAccountCount: 1,
      gateState: 'unlocked',
      cliFound: true,
      cliPath: '/usr/local/bin/traecli',
      cliVersion: '0.228.0',
      cliSource: 'path',
    },
  })
  const plugin = loadScenarioPlugin({ remote })
  try {
    const settingsSlot = plugin.slotOf('settings.section', 'trae')
    const settingsRoot = plugin.mount(settingsSlot.Component, settingsSlot.meta.inject())
    await flush()
    await flush()
    await flush()
    const settingsText = textOf(settingsRoot.tree)
    assert.doesNotMatch(settingsText, /上下文窗口/)
    assert.doesNotMatch(settingsText, /默认思考/)
    assert.match(settingsText, /已连接 · CLI ACP \(原生\)/)
    assert.match(settingsText, /Pro · ACP 可用/)
    assert.match(settingsText, /07-01/)
    assert.match(settingsText, /已自动解锁（1 个会员\/企业账号）/)
    assert.match(settingsText, /traecli v0\.228\.0/)
    assert.match(settingsText, /MCP 传输/)
    assert.match(settingsText, /原生权限模式/)
    assert.match(settingsText, /原生审批策略/)
    assert.match(settingsText, /CLI 路径/)
    assert.match(settingsText, /\/usr\/local\/bin\/traecli/)
    assert.equal(findNodes(settingsRoot.tree, (n) => n.props?.['data-trae-acp-config'] === 'true').length, 1)
    settingsRoot.unmount()

    const menuSlot = plugin.slotOf('conversation.input.model.options', 'trae-parameters')
    const menuRoot = plugin.mount(menuSlot.Component, menuSlot.meta.inject('sess-pro'))
    await flush()
    await flush()
    await flush()
    const triggers = findNodes(menuRoot.tree, (n) => n.tag === 'button' && n.props?.role === 'menuitem')
    assert.equal(triggers.length, 2)
    const engineTrigger = triggers.find((node) => textOf(node).includes('运行模式'))
    const contextTrigger = triggers.find((node) => textOf(node).includes('上下文'))
    assert.ok(engineTrigger, 'engine mode row should be visible when unlocked')
    assert.ok(contextTrigger, 'context row should be visible')
    assert.match(textOf(engineTrigger), /CLI ACP · 原生工具/)
    engineTrigger.props.onClick()
    await flush()
    const choices = findNodes(menuRoot.tree, (n) => n.tag === 'button' && n.props?.role === 'menuitemradio')
    assert.equal(choices.length, 3)
    const bridgeChoice = choices.find((node) => textOf(node).includes('DSH 桥接'))
    assert.ok(bridgeChoice, 'acp_bridge option should be rendered')
    bridgeChoice.props.onClick()
    await flush()
    await flush()
    await flush()
    assert.deepEqual(JSON.parse(JSON.stringify(plugin.patches)), [{ engineMode: 'acp_bridge' }])
    const updatedTrigger = findNodes(menuRoot.tree, (n) => n.tag === 'button' && n.props?.role === 'menuitem')
      .find((node) => textOf(node).includes('运行模式'))
    assert.match(textOf(updatedTrigger), /DSH 桥接/)
    menuRoot.unmount()

    const settingsAgain = plugin.mount(settingsSlot.Component, settingsSlot.meta.inject())
    await flush()
    await flush()
    await flush()
    const bridgeText = textOf(settingsAgain.tree)
    assert.match(bridgeText, /MCP 传输/)
    assert.match(bridgeText, /CLI 路径/)
    assert.doesNotMatch(bridgeText, /原生权限模式/)
    assert.doesNotMatch(bridgeText, /原生审批策略/)
    const engineChoiceRow = findNodes(settingsAgain.tree, (n) => n.tag === 'button' && textOf(n).includes('运行模式'))[0]
    assert.ok(engineChoiceRow, 'engine mode choice row should be interactive when unlocked')
    engineChoiceRow.props.onClick()
    await flush()
    const engineOptions = findNodes(settingsAgain.tree, (n) => n.tag === 'button' && (n.props?.className || '').includes('dsh-trae-option'))
    const soloOption = engineOptions.find((node) => textOf(node).includes('SOLO 直连'))
    assert.ok(soloOption, 'SOLO direct option should be selectable')
    soloOption.props.onClick()
    await flush()
    await flush()
    await flush()
    assert.deepEqual(JSON.parse(JSON.stringify(plugin.patches[plugin.patches.length - 1])), { engineMode: 'solo' })
    assert.equal(findNodes(settingsAgain.tree, (n) => n.props?.['data-trae-acp-config'] === 'true').length, 0)
    settingsAgain.unmount()
  } finally {
    plugin.dispose()
  }
})

test('locked_missing_cli shows install command and guidance in settings', async () => {
  const installHint = 'sh -c "$(curl -fsSL https://trae.cn/trae-cli/install_v2.sh)"'
  const remote = makeFakeRemote({
    accounts: [{
      id: 'acc-ent',
      label: 'Bob',
      signedIn: true,
      enabled: true,
      plan: 'enterprise',
      planLabel: 'Enterprise',
      planStatus: 'active',
      acpEligibility: 'allowed',
      acpAllowed: true,
      entitlementSource: 'enterprise',
    }],
    acpCli: { found: false, error: 'TRAE CLI (traecli / traex) was not found on this machine', installHint },
    acpGate: {
      unlocked: false,
      effectiveEngineMode: 'solo',
      configuredEngineMode: 'solo',
      availableEngineModes: ['solo'],
      eligibleAccountCount: 1,
      signedInAccountCount: 1,
      gateState: 'locked_missing_cli',
      reason: '已检测到 1 个支持 ACP 的付费/企业账号，但本机未找到 traecli；安装后刷新即可启用',
      cliFound: false,
    },
  })
  const plugin = loadScenarioPlugin({ remote })
  try {
    const settingsSlot = plugin.slotOf('settings.section', 'trae')
    const settingsRoot = plugin.mount(settingsSlot.Component, settingsSlot.meta.inject())
    await flush()
    await flush()
    await flush()
    const settingsText = textOf(settingsRoot.tree)
    assert.match(settingsText, /Enterprise · ACP 可用/)
    assert.match(settingsText, /套餐已支持 · 未找到 traecli/)
    assert.match(settingsText, /install_v2\.sh/)
    assert.match(settingsText, /安装后刷新即可启用/)
    assert.match(settingsText, /SOLO 直连（ACP 未解锁）/)
    assert.equal(findNodes(settingsRoot.tree, (n) => n.props?.['data-trae-acp-config'] === 'true').length, 0)
    const copyBtn = findNodes(settingsRoot.tree, (n) => n.tag === 'button' && textOf(n) === '复制')
    assert.ok(copyBtn.length >= 1, 'install command should expose a copy button')
    settingsRoot.unmount()
  } finally {
    plugin.dispose()
  }
})

test('remaining ACP gate states render explicit labels in settings', async () => {
  const scenarios = [
    { gateState: 'locked_unknown_plan', expected: /套餐未确认（已保守锁定）/, reason: '尚未完成账号套餐检测或检测失败，ACP 已保守锁定；请点击刷新重试' },
    { gateState: 'locked_no_account', expected: /待登录检测/, reason: '尚未登录启用任何 TRAE 账号，登录后将自动检测套餐并决定是否开放 ACP' },
  ]
  for (const scenario of scenarios) {
    const remote = makeFakeRemote({
      acpGate: {
        unlocked: false,
        effectiveEngineMode: 'solo',
        configuredEngineMode: 'solo',
        availableEngineModes: ['solo'],
        eligibleAccountCount: 0,
        signedInAccountCount: 0,
        gateState: scenario.gateState,
        reason: scenario.reason,
        cliFound: false,
      },
    })
    const plugin = loadScenarioPlugin({ remote })
    try {
      const settingsSlot = plugin.slotOf('settings.section', 'trae')
      const settingsRoot = plugin.mount(settingsSlot.Component, settingsSlot.meta.inject())
      await flush()
      await flush()
      await flush()
      const settingsText = textOf(settingsRoot.tree)
      assert.match(settingsText, scenario.expected)
      assert.match(settingsText, /SOLO 直连（ACP 未解锁）/)
      settingsRoot.unmount()
    } finally {
      plugin.dispose()
    }
  }
})
