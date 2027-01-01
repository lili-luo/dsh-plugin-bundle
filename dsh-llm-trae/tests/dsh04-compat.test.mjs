import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bundlePath = join(root, 'lib', 'client.js')

function loadClientHarness(getService) {
  let spec = null
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => [init, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  vm.runInNewContext(readFileSync(bundlePath, 'utf8'), {
    window: { __ModuleLoader__: { load(value) { spec = value } } },
    navigator: { language: 'en-US' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  }, { filename: bundlePath })
  const plugin = spec.factory((pkg) => {
    if (pkg === 'react') return React
    return { Button: () => null, Modal: () => null, IconCloseOutlineRegular: () => null, IconPlusOutlineRegular: () => null }
  })
  const registrations = []
  const disposers = []
  const declared = new Set(['settings.section', 'settings.models.provider-card', 'conversation.input.right'])
  const pending = new Map()
  const slots = {
    spec: (name) => (declared.has(name) ? { kind: 'list', scope: 'session' } : undefined),
    specDynamic: (name) => (declared.has(name) ? { kind: 'list', scope: 'session' } : undefined),
    inject(name, cb) {
      if (declared.has(name)) cb()
      else {
        const list = pending.get(name) || []
        list.push(cb)
        pending.set(name, list)
      }
      return () => {}
    },
    register(meta, Component) {
      const entry = { meta, Component }
      registrations.push(entry)
      return () => { const i = registrations.indexOf(entry); if (i >= 0) registrations.splice(i, 1) }
    },
  }
  const declare = (...names) => {
    for (const name of names) declared.add(name)
    for (const name of names) {
      const list = pending.get(name) || []
      pending.delete(name)
      for (const cb of list) cb()
    }
  }
  const ctx = {
    remote: { $mount: () => () => {} },
    slots,
    modelDirectories: { directoryFor: () => ({ store: { getSnapshot: () => ({ current: null }), subscribe: () => () => {} } }) },
    get: getService,
    inject: (_deps, cb) => cb(ctx),
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => { if (typeof d === 'function') d() } },
  }
  plugin.apply(ctx)
  return {
    registrations,
    declare,
    dispose: () => { for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* ignore */ } } },
  }
}

test('client resolves traeProvider through remote: colon key and falls back to remote. dot key', async () => {
  const fakeRemote = { status: async () => ({ state: 'ready', marker: 'ok' }) }
  for (const mode of ['colon', 'dot']) {
    const requested = []
    const harness = loadClientHarness((key) => {
      requested.push(key)
      if (mode === 'colon' && key === 'remote:traeProvider') return fakeRemote
      if (mode === 'dot' && key === 'remote.traeProvider') return fakeRemote
      return undefined
    })
    try {
      const section = harness.registrations.find((entry) => entry.meta.name === 'settings.section')
      const { client } = section.meta.inject()
      const status = await client.status()
      assert.equal(status.marker, 'ok')
      assert.equal(requested.find((key) => key.startsWith('remote')), 'remote:traeProvider')
    } finally {
      harness.dispose()
    }
  }
})

test('model parameter rows bind only on conversation.input.model.options when legacy parameters is undeclared (DSH 0.4)', () => {
  const harness = loadClientHarness(() => undefined)
  try {
    harness.declare('conversation.input.model.options')
    const menuEntries = harness.registrations.filter((entry) => entry.meta.name.startsWith('conversation.input.model.'))
    assert.equal(menuEntries.length, 1)
    assert.equal(menuEntries[0].meta.name, 'conversation.input.model.options')
    assert.equal(menuEntries[0].meta.id, 'trae-parameters')
    assert.equal(harness.registrations.some((entry) => entry.meta.name === 'conversation.input.model.parameters'), false)
  } finally {
    harness.dispose()
  }
})

test('model parameter rows claim legacy parameters exclusively when both siblings declare together', () => {
  const harness = loadClientHarness(() => undefined)
  try {
    harness.declare('conversation.input.model.options', 'conversation.input.model.parameters')
    const menuEntries = harness.registrations.filter((entry) => entry.meta.name.startsWith('conversation.input.model.'))
    assert.equal(menuEntries.length, 1)
    assert.equal(menuEntries[0].meta.name, 'conversation.input.model.parameters')
    assert.equal(harness.registrations.some((entry) => entry.meta.name === 'conversation.input.model.options'), false)
  } finally {
    harness.dispose()
  }
})
