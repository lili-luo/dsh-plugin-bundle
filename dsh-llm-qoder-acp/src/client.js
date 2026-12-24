/**
 * Minimal browser half of dsh-llm-qoder-acp:
 * 1. Compact provider pill beside the composer model seat: account remaining
 *    quota ratio, credits consumed in this DSH session, and a prominent queue
 *    hint when Qoder queues the request (10605 / p4). Context occupancy,
 *    account balance and session details stay in the popover only. Strictly
 *    hidden unless a Qoder model is active.
 * 2. Settings section for the connection, context window, reasoning effort,
 *    MCP transport, per-account concurrency, rate-limit rotation, the
 *    credit-metered model list and isolated accounts.
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-qoder-acp',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    function loadPrimitives(requireFn, reactMod) {
      try {
        const mod = requireFn('@deepseek-ai/dsh-client-ui-primitives')
        return mod && mod !== reactMod && typeof mod === 'object' ? mod : {}
      } catch {
        return {}
      }
    }

    const P = loadPrimitives(require, React)
    const { Modal, Button, IconCloseOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular } = P
    const PACKAGE = 'dsh-llm-qoder-acp'
    const INSTANCES = [
      { provider: 'qoder-intl', service: 'qoderIntlAcp', sectionId: 'qoder-intl-acp', pillId: 'qoder-intl-acp-usage', cardKey: 'llm-qoder-intl-acp', label: 'Qoder Intl', cliName: 'qoder', order: 46 },
      { provider: 'qoder', service: 'qoderAcp', sectionId: 'qoder-acp', pillId: 'qoder-acp-usage', cardKey: 'llm-qoder-acp', label: 'Qoder', cliName: 'qodercn', order: 45 },
    ]

    const isZh = () => typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = (en, cn) => (isZh() ? cn : en)
    const MS = createModelSelection({ React, h, t, Modal, Button, IconCloseOutlineRegular, IconPlusOutlineRegular })
    const AP = createAccountPanel({ React, h, t, Modal, Button, MS })
    const qoderModelAdapter = (client) => MS.providerAdapter({ client, field: 'visibleModels' })

    /** One account row as the configure request spells a profile. */
    const accountProfileOf = (account, visibleModels) => ({
      id: account.id,
      displayName: account.label,
      home: account.home,
      enabled: account.enabled,
      env: { ...(account.env || {}) },
      contextWindow: account.contextWindow,
      visibleModels: [...visibleModels],
      priority: Number(account.priority) || 1,
      weight: Number(account.weight) || 1,
    })

    /** Write one account's model subset (system account lives in systemProfile). */
    const submitAccountModels = (client, accountId, status, ids) => {
      const accounts = status && Array.isArray(status.accounts) ? status.accounts : []
      const target = accounts.filter((entry) => entry && entry.id === accountId)[0]
      if (target && target.system === true) {
        return client.configure({
          systemProfile: {
            env: { ...(target.env || {}) },
            contextWindow: target.contextWindow,
            visibleModels: [...ids],
            priority: Number(target.priority) || 1,
            weight: Number(target.weight) || 1,
          },
        })
      }
      return client.configure({
        accounts: accounts.filter((entry) => entry && entry.system !== true).map((entry) => accountProfileOf(entry, entry.id === accountId ? ids : (entry.visibleModels || []))),
      })
    }

    const qoderAccountAdapter = (client) => (row) => MS.accountAdapter({
      client,
      accountId: row.id,
      title: t('Routable models', '账号调度模型'),
      submit: (status, ids) => submitAccountModels(client, row.id, status, ids),
    })

    /**
     * Headless device-authorization login: spawns `qoder login` / `qodercn login`
     * in headless mode on the host and returns ONLY the clickable OAuth
     * authorization URL (`https://qoder.(com|cn)/device/selectAccounts?...`).
     * Works identically on local desktops and GUI-less VPS servers.
     */
    const qoderLogin = (client) => ({
      begin: async (row) => {
        const ticket = await client.beginLogin({ accountId: row.id })
        const url = ticket && typeof ticket.url === 'string' ? ticket.url.trim() : ''
        if (url.length === 0) {
          throw new Error(t('Failed to generate authorization link', '未能获取授权登录链接'))
        }
        return { url }
      },
      check: async (row) => {
        const polled = await client.pollLogin({ accountId: row.id })
        if (polled && polled.state === 'ok') {
          return { status: polled.status, email: typeof polled.email === 'string' ? polled.email : '' }
        }
        if (polled && (polled.state === 'error' || polled.state === 'expired')) {
          return {
            status: polled.status,
            email: '',
            terminal: true,
            error: polled.error || t('Sign-in failed or expired', '登录失败或已过期'),
          }
        }
        return { status: polled && polled.status ? polled.status : undefined, email: '' }
      },
      cancel: (row) => client.cancelLogin({ accountId: row.id }),
    })

    function codec(symbol, parse) {
      return { mode: 'strict', typeSymbol: `${PACKAGE}#${symbol}`, create: () => ({ parse }) }
    }
    const anyObject = (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid qoder payload')
      return value
    }
    const descriptorsFor = (service) => [
      { id: `${PACKAGE}#${service}/status`, service, namespace: service, method: 'status', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${service}/usage`, service, namespace: service, method: 'usage', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('UsageRequest', anyObject) }], result: codec('Usage', anyObject) },
      { id: `${PACKAGE}#${service}/credits`, service, namespace: service, method: 'credits', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('CreditsRequest', anyObject) }], result: codec('Credits', anyObject) },
      { id: `${PACKAGE}#${service}/warmup`, service, namespace: service, method: 'warmup', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${service}/configure`, service, namespace: service, method: 'configure', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ConfigureRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${service}/accounts`, service, namespace: service, method: 'accounts', invocation: { kind: 'direct' }, parameters: [], result: codec('Accounts', anyObject) },
      { id: `${PACKAGE}#${service}/refreshAccount`, service, namespace: service, method: 'refreshAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${service}/beginLogin`, service, namespace: service, method: 'beginLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('BrowserLogin', anyObject) },
      { id: `${PACKAGE}#${service}/pollLogin`, service, namespace: service, method: 'pollLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('BrowserLogin', anyObject) },
      { id: `${PACKAGE}#${service}/cancelLogin`, service, namespace: service, method: 'cancelLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('Status', anyObject) },
    ]
    const DESCRIPTORS = INSTANCES.flatMap((instance) => descriptorsFor(instance.service))

    function unwrap(result) {
      if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
        if (result.ok && 'value' in result) return result.value
        if (!result.ok && result.error && typeof result.error === 'object') {
          throw new Error(result.error.message || 'unknown error')
        }
      }
      return result
    }

    function resolveRemoteService(scope, serviceName, method) {
      const colon = scope.get(`remote:${serviceName}`)
      if (colon && typeof colon[method] === 'function') return colon
      const dot = scope.get(`remote.${serviceName}`)
      if (dot && typeof dot[method] === 'function') return dot
      return undefined
    }

    function makeClient(scope, serviceName) {
      const notReady = () => new Error(t('Qoder service is not ready', 'Qoder 服务尚未就绪'))
      const call = async (method, ...args) => {
        const deadline = Date.now() + 20_000
        for (;;) {
          const service = resolveRemoteService(scope, serviceName, method)
          if (service) return unwrap(await service[method](...args))
          if (Date.now() >= deadline) throw notReady()
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
      }
      return {
        status: () => call('status'),
        statusNow: () => {
          const service = resolveRemoteService(scope, serviceName, 'status')
          if (!service) return Promise.resolve(undefined)
          return Promise.resolve(service.status()).then(unwrap)
        },
        usage: (sessionId) => call('usage', { sessionId }),
        credits: (request) => call('credits', request && typeof request === 'object' ? request : {}),
        warmup: () => call('warmup'),
        configure: (patch) => call('configure', patch),
        accounts: () => call('accounts'),
        refreshAccount: (request) => call('refreshAccount', request),
        beginLogin: (request) => call('beginLogin', request),
        pollLogin: (request) => call('pollLogin', request),
        cancelLogin: (request) => call('cancelLogin', request),
      }
    }

    function createSettingsStore(provider) {
      let current = {
        provider,
        configuredContextWindow: 0,
        contextWindow: 1_000_000,
        contextWindows: {},
      }
      let listeners = []
      return {
        get current() { return current },
        getSnapshot: () => current,
        subscribe: (fn) => {
          listeners = listeners.concat([fn])
          return () => { listeners = listeners.filter((item) => item !== fn) }
        },
        set: (next) => {
          current = next
          const snapshot = listeners.slice()
          for (let i = 0; i < snapshot.length; i += 1) snapshot[i]()
        },
      }
    }

    function rememberSettings(store, status) {
      if (!store || !status || typeof status !== 'object') return
      const prev = store.current || {}
      store.set({
        provider: typeof status.provider === 'string' && status.provider.length > 0 ? status.provider : prev.provider,
        configuredContextWindow: Number.isFinite(Number(status.configuredContextWindow)) ? Number(status.configuredContextWindow) : (prev.configuredContextWindow || 0),
        contextWindow: Number(status.contextWindow) > 0 ? Number(status.contextWindow) : (prev.contextWindow || 1_000_000),
        contextWindows: status.contextWindows && typeof status.contextWindows === 'object' ? status.contextWindows : (prev.contextWindows || {}),
      })
    }

    const tokens = (n) => {
      const scaled = (value) => (value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10))
      if (n < 1000) return String(Math.round(n))
      if (n < 1_000_000) return `${scaled(n / 1000)}K`
      return `${scaled(n / 1_000_000)}M`
    }
    const contextLabel = (entry) => {
      if (!entry || !Number.isFinite(entry.contextTokens)) return '—'
      return Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
        ? `${tokens(entry.contextTokens)}/${tokens(entry.contextWindow)}`
        : tokens(entry.contextTokens)
    }
    const stateLabel = (state) => ({
      idle: t('Idle', '待命'),
      starting: t('Starting', '启动中'),
      ready: t('Connected', '已连接'),
      error: t('Error', '异常'),
    }[state] || '…')
    const creditsFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
    const smallCreditsFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 })
    const formatCredits = (value) => (value > 0 && value < 0.01 ? smallCreditsFormatter.format(value) : creditsFormatter.format(value))
    const creditsUnit = () => t('credits', '积分')

    const formatLocalTime = (iso) => {
      if (typeof iso !== 'string' || iso.length === 0) return '—'
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return iso
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    const creditsRemaining = (snap) => (snap && Number.isFinite(snap.remaining) ? snap.remaining : undefined)
    const creditsPlan = (snap) => (snap && typeof snap.planName === 'string' && snap.planName.length > 0 ? snap.planName : '')
    const creditsAccount = (snap) => (snap && typeof snap.accountLabel === 'string' && snap.accountLabel.length > 0 ? snap.accountLabel : '')
    const creditsGroups = (snap) => (snap && Array.isArray(snap.groups) ? snap.groups.filter((g) => g && Number.isFinite(g.total) && g.total > 0) : [])
    /**
     * Account remaining quota ratio derived from the live snapshot (never from
     * a hardcoded plan total). Prefers the snapshot's own total, otherwise the
     * sum of positive group totals; undefined when either side is unavailable.
     */
    const creditsRemainingFraction = (snap) => {
      const remaining = creditsRemaining(snap)
      if (remaining === undefined) return undefined
      const groups = creditsGroups(snap)
      const groupTotal = groups.reduce((sum, group) => sum + group.total, 0)
      const total = Number.isFinite(snap.total) && snap.total > 0 ? snap.total : (groupTotal > 0 ? groupTotal : undefined)
      if (total === undefined || total <= 0) return undefined
      return Math.max(0, Math.min(1, remaining / total))
    }
    const groupLabel = (group) => {
      if (group.kind === 'plan') return t('Plan credits', '套餐积分')
      if (group.kind === 'addon') return t('Add-on credits', '附加包积分')
      if (group.kind === 'org') return t('Org package', '团队资源包')
      return group.name || t('Credits', '积分')
    }
    const cacheHitLabel = (entry) => {
      if (!entry || !Number.isFinite(entry.cacheReadTokens) || entry.cacheReadTokens < 0) return null
      const denom = (Number.isFinite(entry.inputTokens) ? entry.inputTokens : 0)
        + entry.cacheReadTokens
        + (Number.isFinite(entry.cacheWriteTokens) ? entry.cacheWriteTokens : 0)
      if (denom <= 0) return null
      const hitPct = ` (${Math.round((entry.cacheReadTokens / denom) * 100)}%)`
      return `${tokens(entry.cacheReadTokens)}${hitPct}`
    }

    function useStore(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }
    const contextFraction = (entry) => {
      if (!entry || !Number.isFinite(entry.contextTokens) || !Number.isFinite(entry.contextWindow) || entry.contextWindow <= 0) return undefined
      return Math.max(0, Math.min(1, entry.contextTokens / entry.contextWindow))
    }
    const pct = (fraction) => (fraction < 0.1 ? `${(fraction * 100).toFixed(1)}%` : `${Math.round(fraction * 100)}%`)
    const fractionColor = (fraction) => (fraction > 0.8 ? 'var(--dsw-alias-state-error-primary)' : fraction > 0.6 ? 'var(--dsw-alias-state-warn-primary)' : 'inherit')
    // Remaining-quota bars invert the occupancy thresholds: low remaining is bad.
    const remainingFractionColor = (fraction) => (fraction <= 0.1 ? 'var(--dsw-alias-state-error-primary)' : fraction <= 0.25 ? 'var(--dsw-alias-state-warn-primary)' : 'inherit')
    const usageBar = (fraction, width = 64, mode = 'occupancy') => {
      const tone = mode === 'remaining' ? remainingFractionColor(fraction) : fractionColor(fraction)
      return h('span', {
        'aria-hidden': 'true',
        className: 'dsh-qdr-bar',
        ...(mode === 'remaining' ? { 'data-qdr-bar': 'remaining' } : {}),
        style: {
          display: 'inline-block',
          width,
          height: 4,
          borderRadius: 999,
          background: 'color-mix(in srgb, currentColor 16%, transparent)',
          overflow: 'hidden',
          verticalAlign: 'middle',
          flexShrink: 0,
        },
      }, h('span', {
        className: 'dsh-qdr-bar-fill',
        ...(mode === 'remaining' ? { 'data-qdr-bar-fill': 'remaining' } : {}),
        style: {
          display: 'block',
          height: '100%',
          width: pct(fraction),
          borderRadius: 999,
          background: tone === 'inherit' ? 'currentColor' : tone,
        },
      }))
    }

    const stateDotColor = (state) => ({
      ready: 'var(--dsw-alias-state-success-primary)',
      starting: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }[state] || 'var(--dsw-alias-state-idle-primary)')

    const refreshIcon = () => (typeof IconRefreshOutlineRegular === 'function'
      ? h(IconRefreshOutlineRegular, { size: 13 })
      : h('svg', {
        viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
      }, h('path', {
        d: 'M20 11a8 8 0 1 0-2.4 5.7M20 5v6h-6',
        stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      })))

    const ROW_CSS = [
      '.dsh-qdr-list{display:flex;flex-direction:column}',
      '.dsh-qdr-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left}',
      'button.dsh-qdr-row{cursor:pointer;outline:none}',
      'button.dsh-qdr-row:disabled{cursor:default;opacity:.55}',
      'button.dsh-qdr-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-qdr-row[aria-expanded="true"]{background:color-mix(in srgb, currentColor 4%, transparent)}',
      '@media(hover:hover){button.dsh-qdr-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-qdr-label{flex:0 0 auto;white-space:nowrap;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-qdr-value{flex:1 1 auto;min-width:0;text-align:right;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-qdr-row[data-interactive="true"] .dsh-qdr-value{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-qdr-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--dsw-alias-menu-icon);transition:transform 120ms ease}',
      '.dsh-qdr-options{display:flex;flex-direction:column}',
      '.dsh-qdr-options-menu{display:flex;flex-direction:column;margin:2px 0 4px 10px;padding-left:6px;border-left:0.5px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 14%,transparent))}',
      '.dsh-qdr-option{padding-left:20px}',
      '.dsh-qdr-options-menu .dsh-qdr-option{min-height:30px;padding-left:10px}',
      '.dsh-qdr-option .dsh-qdr-value{display:inline-flex;justify-content:flex-end;align-items:center}',
      '.dsh-qdr-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-meter{display:inline-flex;align-items:center;gap:7px;justify-content:flex-end;font-variant-numeric:tabular-nums}',
      '.dsh-qdr-bar,.dsh-qdr-bar-fill{border-radius:999px;corner-shape:round}',
      '.dsh-qdr-pill-trigger{display:inline-flex;align-items:center;gap:6px;flex:none;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer}',
      '.dsh-qdr-pill-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '@media(hover:hover){.dsh-qdr-pill-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.dsh-qdr-popover{--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);max-height:min(420px,65dvh);overflow-y:auto;overscroll-behavior:contain}',
      '.dsh-qdr-popover-refresh{border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:18px;padding:1px 8px;cursor:pointer}',
      '@media(hover:hover){.dsh-qdr-popover-refresh:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-qdr-settings-card{box-sizing:border-box;max-width:680px;display:flex;flex-direction:column;gap:20px;padding:4px 0 16px;color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-header{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dsh-qdr-header h3{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-refresh{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;padding:0 11px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;transition:background 120ms ease}',
      '.dsh-qdr-refresh > svg{flex-shrink:0}',
      '@media(hover:hover){.dsh-qdr-refresh:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-qdr-refresh:disabled{opacity:.45;cursor:default}',
      '.dsh-qdr-section{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.dsh-qdr-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px}',
      '.dsh-qdr-section-title{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-card{display:flex;flex-direction:column;padding:2px 6px;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}',
      '.dsh-qdr-settings-card .dsh-qdr-card > .dsh-qdr-row{min-height:40px;padding:6px 10px;border-radius:0}',
      '.dsh-qdr-settings-card .dsh-qdr-card > .dsh-qdr-list{padding:2px 0}',
      '.dsh-qdr-settings-card .dsh-qdr-card > .dsh-qdr-list > .dsh-qdr-row{min-height:38px;padding:6px 10px;border-radius:var(--dsw-radius-md)}',
      '.dsh-qdr-settings-card .dsh-qdr-card > * + *{border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-qdr-settings-card .dsh-qdr-options{margin:2px 4px 6px 10px;padding:4px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}',
      '.dsh-qdr-settings-card .dsh-qdr-options .dsh-qdr-option{min-height:32px;padding:0 10px;border-radius:var(--dsw-radius-sm)}',
      '.dsh-qdr-settings-card .dsh-qdr-options .dsh-qdr-option[aria-checked="true"]{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-qdr-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;corner-shape:round;font-size:11px;line-height:18px;font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-dot{display:inline-block;width:7px;height:7px;border-radius:999px;corner-shape:round;flex:0 0 auto}',
      '.dsh-qdr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:400px;display:inline-block;vertical-align:bottom}',
      '.dsh-qdr-pill-account{opacity:.55;font-weight:400}',
      '.dsh-qdr-credits-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;corner-shape:round;font-size:12px;line-height:18px;font-weight:500;font-variant-numeric:tabular-nums;background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-plan-tag{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.dsh-qdr-queue{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;corner-shape:round;font-size:11px;line-height:16px;font-weight:600;background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);color:var(--dsw-alias-state-warn-primary);white-space:nowrap}',
      '.dsh-qdr-credits{font-variant-numeric:tabular-nums;opacity:.78}',
      '.dsh-qdr-risk-banner{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:var(--dsw-radius-md,12px);border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-qdr-risk-banner strong{font-weight:500;color:var(--dsw-alias-state-warn-primary)}',
      '@media(pointer:coarse){'
        + '.dsh-qdr-pill-trigger{min-height:36px;padding:6px 10px}'
        + '.dsh-qdr-popover-refresh,.dsh-qdr-refresh{min-height:36px;height:auto;padding:6px 11px}'
        + '.dsh-qdr-settings-card .dsh-qdr-card > .dsh-qdr-row{min-height:44px}'
        + '.dsh-qdr-settings-card input,.dsh-qdr-settings-card select,.dsh-qdr-settings-card textarea{font-size:16px}'
        + '}',
    ].join('\n')
    const STYLE_ID = 'qoder-acp-rows-style'
    function ensureStyles() {
      const doc = typeof document === 'undefined' ? undefined : document
      if (!doc || !doc.createElement || !doc.head || !doc.head.appendChild) return
      const fullCss = `${ROW_CSS}\n${MS.CSS}\n${AP.CSS}`
      const existing = doc.getElementById ? doc.getElementById(STYLE_ID) : null
      if (existing) {
        existing.textContent = fullCss
        return
      }
      const style = doc.createElement('style')
      style.id = STYLE_ID
      style.textContent = fullCss
      doc.head.appendChild(style)
    }

    const chevron = (open) => h('svg', {
      className: 'dsh-qdr-chevron',
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
      style: open ? { transform: 'rotate(90deg)' } : undefined,
    }, h('path', {
      d: 'M9 6l6 6-6 6', stroke: 'currentColor', 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const checkMark = () => h('span', { className: 'dsh-qdr-check', 'aria-hidden': 'true' },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none' },
        h('path', {
          d: 'M5 13l4 4L19 7', stroke: 'currentColor', 'stroke-width': 2,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        })))

    function useDismissOpenKey(openKey, setOpenKey, rootRef, buttonRefsByKey) {
      React.useEffect(() => {
        if (openKey === null) return undefined
        const doc = typeof document === 'undefined' ? undefined : document
        if (!doc || typeof doc.addEventListener !== 'function') return undefined
        const onPointerDown = (e) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(e.target) : root === e.target
          if (!inside) setOpenKey(null)
        }
        const onDocKeyDown = (e) => {
          if (e.key === 'Escape') {
            if (typeof e.preventDefault === 'function') e.preventDefault()
            if (typeof e.stopPropagation === 'function') e.stopPropagation()
            if (buttonRefsByKey && buttonRefsByKey[openKey] && buttonRefsByKey[openKey].current) {
              const root = rootRef.current
              const activeEl = doc.activeElement || null
              if (root && activeEl && typeof root.contains === 'function' && root.contains(activeEl)) {
                if (typeof buttonRefsByKey[openKey].current.focus === 'function') buttonRefsByKey[openKey].current.focus()
              }
            }
            setOpenKey(null)
          }
        }
        doc.addEventListener('pointerdown', onPointerDown)
        doc.addEventListener('keydown', onDocKeyDown, true)
        return () => {
          doc.removeEventListener('pointerdown', onPointerDown)
          doc.removeEventListener('keydown', onDocKeyDown, true)
        }
      }, [openKey])
    }

    const CONTEXT_TIERS = [0, 900_000, 512_000, 256_000]
    const windowOptions = (snapshot, model) => {
      const requested = snapshot && Number.isFinite(Number(snapshot.configuredContextWindow)) ? Number(snapshot.configuredContextWindow) : 0
      const perModel = model && snapshot && snapshot.contextWindows ? Number(snapshot.contextWindows[model]) : 0
      const effective = perModel > 0 ? perModel : (snapshot && Number(snapshot.contextWindow) > 0 ? Number(snapshot.contextWindow) : 1_000_000)
      const autoLabel = t('Auto', '自动')
      const values = CONTEXT_TIERS.slice()
      if (requested > 0 && values.indexOf(requested) === -1) values.push(requested)
      return values.map((value) => {
        if (value === 0) {
          const autoCap = perModel > 0 && requested === 0 ? perModel : (model === 'efficient' ? 200_000 : 1_000_000)
          return { value, label: `${autoLabel} (${tokens(autoCap)})` }
        }
        let label = tokens(value)
        if (value === requested && effective > 0 && effective < value) {
          label = `${label} → ${tokens(effective)}`
        }
        return { value, label }
      })
    }

    /** One live setting row, expanding its choices inline. */
    function ChoiceRow(props) {
      const [innerOpen, setInnerOpen] = React.useState(false)
      const controlled = typeof props.open === 'boolean'
      const isOpen = controlled ? props.open : innerOpen
      const toggle = (next) => {
        if (controlled) {
          if (typeof props.onToggle === 'function') props.onToggle(next)
        } else {
          setInnerOpen(next)
        }
      }
      const current = props.options.find((option) => option.value === props.value)
      const menu = props.menu === true
      return h('div', { className: 'dsh-qdr-list' },
        h('button', {
          type: 'button',
          ref: props.buttonRef || undefined,
          ...(props.title ? { title: props.title } : {}),
          ...(menu ? { role: 'menuitem' } : {}),
          'aria-expanded': isOpen,
          'aria-label': `${props.label} ${current ? current.label : ''}`.trim(),
          disabled: props.disabled,
          'data-interactive': 'true',
          className: 'dsh-qdr-row',
          onClick: () => { if (!props.disabled) toggle(!isOpen) },
        },
          h('span', { className: 'dsh-qdr-label' }, props.label),
          h('span', { className: 'dsh-qdr-value' }, current ? current.label : '—'),
          chevron(isOpen)),
        isOpen ? h('div', {
          className: menu ? 'dsh-qdr-options-menu' : 'dsh-qdr-options',
          ...(menu ? { style: { maxHeight: 'min(168px, 38vh)', overflowY: 'auto' } } : {}),
        },
          ...props.options.map((option) => h('button', {
            key: String(option.value),
            type: 'button',
            ...(menu ? { role: 'menuitemradio' } : {}),
            'aria-checked': option.value === props.value,
            disabled: props.disabled,
            className: 'dsh-qdr-row dsh-qdr-option',
            onClick: () => {
              if (props.disabled) return
              toggle(false)
              props.onChange(option.value)
            },
          },
            h('span', { className: 'dsh-qdr-label' }, option.label),
            h('span', { className: 'dsh-qdr-value' }, option.value === props.value ? checkMark() : null)))) : null)
    }

    function InfoRow(props) {
      return h('div', { className: 'dsh-qdr-row' },
        h('span', { className: 'dsh-qdr-label' }, props.label),
        h('span', { className: 'dsh-qdr-value' }, props.children ?? props.value))
    }

    /** Plain-language notice above the account list about shared hardware fingerprint. */
    function RiskBanner() {
      return h('div', { className: 'dsh-qdr-risk-banner', role: 'note', 'data-qdr-risk-banner': 'true' },
        h('strong', null, t('Multi-account notice', '多账号提醒')),
        h('span', null,
          t(
            'Accounts on this machine share the same hardware fingerprint; frequent switching or high concurrency may trigger queue limits. Normal single-account use is unaffected — keep one main account per site at low concurrency.',
            '同一台设备上的多个账号会共享硬件指纹，高频切号或高并发可能触发限流排队；单号正常使用不受影响，建议每区保留单主力号并保持低并发。',
          )))
    }

    function UsagePill(props) {
      const state = useStore(props.store)
      const fallbackSettingsStore = React.useRef(null)
      if (!fallbackSettingsStore.current) fallbackSettingsStore.current = createSettingsStore(props.provider || 'qoder')
      const settingsSnap = useStore(props.settingsStore || fallbackSettingsStore.current)
      const configuredWindow = settingsSnap ? settingsSnap.configuredContextWindow : 0
      const selection = state && state.current
      const provider = props.provider || 'qoder'
      const label = props.label || 'Qoder'
      const active = !!selection && selection.provider === provider
      const rootRef = React.useRef(null)
      const popoverRef = React.useRef(null)
      const [credits, setCredits] = React.useState(null)
      const [usage, setUsage] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [open, setOpen] = React.useState(false)
      const [popStyle, setPopStyle] = React.useState(null)

      const creditsRequest = React.useCallback((force) => {
        const req = {}
        if (typeof props.sessionId === 'string' && props.sessionId.length > 0) req.sessionId = props.sessionId
        if (force) req.force = true
        return req
      }, [props.sessionId])

      const refreshUsage = React.useCallback(async () => {
        try {
          const payload = await props.client.usage(props.sessionId)
          setUsage(payload && payload.session ? payload.session : null)
          return null
        } catch (e) {
          return e instanceof Error ? e.message : String(e)
        }
      }, [props.client, props.sessionId])

      const refreshCredits = React.useCallback(async (force) => {
        if (typeof props.client.credits !== 'function') return null
        try {
          const snap = await props.client.credits(creditsRequest(force))
          setCredits(snap)
          return snap && snap.status === 'error' ? snap.error : null
        } catch (e) {
          return e instanceof Error ? e.message : String(e)
        }
      }, [props.client, creditsRequest])

      const refresh = React.useCallback(async (force) => {
        if (force) setRefreshing(true)
        try {
          const [usageErr, creditsErr] = await Promise.all([
            refreshUsage(),
            refreshCredits(force === true),
          ])
          setError(usageErr || creditsErr || null)
        } finally {
          if (force) setRefreshing(false)
        }
      }, [refreshUsage, refreshCredits])

      React.useEffect(() => {
        setUsage(null)
      }, [props.sessionId])

      const prevWindowRef = React.useRef(configuredWindow)
      React.useEffect(() => {
        if (prevWindowRef.current === configuredWindow) return undefined
        prevWindowRef.current = configuredWindow
        if (!active) return undefined
        void refreshUsage()
        return undefined
      }, [active, configuredWindow, refreshUsage])

      React.useEffect(() => {
        if (!active) { setOpen(false); return undefined }
        void refresh(false)
        const usageTimer = setInterval(() => { void refreshUsage() }, 5_000)
        const creditsTimer = setInterval(() => { void refreshCredits(false) }, 60_000)
        return () => {
          clearInterval(usageTimer)
          clearInterval(creditsTimer)
        }
      }, [active, refresh, refreshUsage, refreshCredits])

      const computePosition = React.useCallback(() => {
        const anchor = rootRef.current
        const win = typeof window === 'undefined' ? undefined : window
        if (!anchor || typeof anchor.getBoundingClientRect !== 'function' || !win) {
          setPopStyle({ position: 'fixed', right: 12, bottom: 56, zIndex: 1100 })
          return
        }
        const rect = anchor.getBoundingClientRect()
        const vw = Number(win.innerWidth) || 1024
        const vh = Number(win.innerHeight) || 768
        const popW = Math.min(360, Math.max(260, vw - 24))
        const left = Math.max(12, Math.min(rect.right - popW, vw - popW - 12))
        const placeBelow = rect.top < 240 && (vh - rect.bottom) > rect.top
        if (placeBelow) {
          setPopStyle({ position: 'fixed', left, top: Math.min(rect.bottom + 8, vh - 40), bottom: 'auto', zIndex: 1100 })
        } else {
          setPopStyle({ position: 'fixed', left, bottom: Math.max(12, vh - rect.top + 8), top: 'auto', zIndex: 1100 })
        }
      }, [])

      React.useEffect(() => {
        if (!open) return undefined
        computePosition()
        const doc = typeof document === 'undefined' ? undefined : document
        if (doc === undefined) return undefined
        const onPointerDown = (event) => {
          const root = rootRef.current
          const pop = popoverRef.current
          const inRoot = root && (typeof root.contains === 'function' ? root.contains(event.target) : root === event.target)
          const inPop = pop && (typeof pop.contains === 'function' ? pop.contains(event.target) : pop === event.target)
          if (!inRoot && !inPop) setOpen(false)
        }
        const onKeyDown = (event) => { if (event.key === 'Escape') setOpen(false) }
        const onResize = () => computePosition()
        doc.addEventListener('pointerdown', onPointerDown)
        doc.addEventListener('keydown', onKeyDown)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onResize)
          window.addEventListener('scroll', onResize, true)
        }
        return () => {
          doc.removeEventListener('pointerdown', onPointerDown)
          doc.removeEventListener('keydown', onKeyDown)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', onResize)
            window.removeEventListener('scroll', onResize, true)
          }
        }
      }, [open, computePosition])

      if (!active) return null
      const fraction = contextFraction(usage)
      const queued = !!usage && usage.queueSuspected === true
      const hasSessionCredits = !!usage && Number.isFinite(usage.totalCredits) && usage.totalCredits >= 0
      const sessionCredits = hasSessionCredits ? usage.totalCredits : undefined
      const remaining = creditsRemaining(credits)
      const remainingRatio = creditsRemainingFraction(credits)
      const creditsFailed = !!credits && credits.status === 'error'
      // Only an error snapshot that preserved previous numbers is stale; cached:true is a normal TTL cache hit.
      const quotaStale = creditsFailed && remaining !== undefined
      const staleLabel = t('Last known', '上次额度')
      const plan = creditsPlan(credits)
      const account = creditsAccount(credits)
      const groups = creditsGroups(credits)
      const cacheHit = cacheHitLabel(usage)
      const titleParts = []
      if (queued) titleParts.push(t('Qoder is likely queued (10605 / p4 queue risk control)', 'Qoder 可能正在排队（10605 / p4 排队风控）'))
      const detailParts = []
      if (remaining !== undefined) {
        detailParts.push(t(`remaining ${formatCredits(remaining)} credits${plan ? ` (${plan})` : ''}`, `剩余 ${formatCredits(remaining)} 积分${plan ? `（${plan}）` : ''}`))
      }
      if (remainingRatio !== undefined) {
        detailParts.push(t(`account quota remaining ${pct(remainingRatio)}`, `账号剩余额度 ${pct(remainingRatio)}`))
      }
      if (quotaStale) {
        detailParts.push(t('last known quota, may be stale', '上次额度，可能已过期'))
      }
      if (sessionCredits !== undefined) {
        detailParts.push(t(`session spent ${formatCredits(sessionCredits)} credits`, `本会话已消耗 ${formatCredits(sessionCredits)} 积分`))
      }
      if (usage || fraction !== undefined) {
        const ctxTitle = fraction === undefined ? contextLabel(usage) : `${contextLabel(usage)} (${pct(fraction)})`
        detailParts.push(t(`context ${ctxTitle}`, `上下文 ${ctxTitle}`))
      }
      if (detailParts.length > 0) titleParts.push(`${label}: ${detailParts.join(' · ')}`)
      if (titleParts.length > 0) {
        if (error) titleParts.push(error)
      } else if (error) {
        titleParts.push(t(`Qoder session usage unavailable: ${error}`, `Qoder 会话用量读取失败：${error}`))
      } else {
        titleParts.push(t('Qoder credits and session', 'Qoder 额度与会话'))
      }
      const title = titleParts.join(' · ')
      return h('span', { ref: rootRef, className: 'dsh-qdr-pill', ...(quotaStale ? { 'data-qdr-stale': 'true' } : {}), style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          type: 'button',
          className: 'dsh-qdr-pill-trigger',
          title,
          'aria-label': title,
          'aria-expanded': open,
          onClick: () => { setOpen(!open); if (!open) void refresh(false) },
        },
          h('span', null, label),
          h('span', { className: 'dsh-qdr-credits', style: { fontWeight: 500, opacity: 1 } }, `· ${t(`Session ${sessionCredits === undefined ? '—' : formatCredits(sessionCredits)} credits`, `本会话 ${sessionCredits === undefined ? '—' : formatCredits(sessionCredits)} 积分`)}`),
          remainingRatio === undefined ? null : usageBar(remainingRatio, 40, 'remaining'),
          quotaStale ? h('span', {
            className: 'dsh-qdr-stale',
            'data-qdr-stale': 'true',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              padding: '1px 6px',
              borderRadius: 999,
              fontSize: 11,
              lineHeight: '16px',
              fontWeight: 500,
              whiteSpace: 'nowrap',
              background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent)',
              color: 'var(--dsw-alias-state-warn-primary)',
            },
          }, staleLabel) : null,
          queued ? h('span', { className: 'dsh-qdr-queue' }, t('Queued', '排队中')) : null,
          !usage && remaining === undefined && error ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, '!') : null),
        open ? h('div', {
          ref: popoverRef,
          role: 'dialog',
          'aria-label': t(`${label} credits and session`, `${label} 额度与会话`),
          'data-menu-material': 'translucent',
          'data-composer-overlay': 'true',
          className: 'dsh-qdr-popover',
          style: {
            ...(popStyle || { position: 'fixed', right: 12, bottom: 56, zIndex: 1100 }),
            boxSizing: 'border-box',
            width: 'max-content',
            minWidth: 'min(276px, calc(100vw - 24px))',
            maxWidth: 'min(368px, calc(100vw - 24px))',
            maxHeight: 'min(460px, 70dvh)',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            padding: '12px 14px',
            borderRadius: 'var(--dsw-radius-lg)',
            background: 'var(--dsw-specific-menu)',
            backdropFilter: 'var(--dsw-menu-backdrop-filter)',
            WebkitBackdropFilter: 'var(--dsw-menu-backdrop-filter)',
            color: 'var(--dsw-alias-label-primary)',
            boxShadow: 'var(--dsw-elevation-prominent)',
            border: 0,
            fontSize: 12,
            lineHeight: 1.5,
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 6 } },
            h('span', { style: { fontWeight: 500, fontSize: 12 } },
              quotaStale
                ? t(`${label} credits · last known`, `${label} 账号额度 · 上次结果`)
                : t(`${label} credits`, `${label} 账号额度`)),
            h('button', {
              type: 'button',
              className: 'dsh-qdr-popover-refresh',
              disabled: refreshing,
              title: t('Refresh', '刷新'),
              onClick: () => void refresh(true),
            }, refreshing ? '…' : t('Refresh', '刷新'))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            account.length > 0 ? h(Row, { label: t('Account', '账号'), value: account }) : null,
            h(Row, {
              label: quotaStale ? t('Remaining credits (last known)', '剩余积分（上次结果）') : t('Remaining credits', '剩余积分'),
              value: remaining !== undefined
                ? h('span', { className: 'dsh-qdr-credits-pill' },
                  `${formatCredits(remaining)} ${creditsUnit()}`,
                  plan.length > 0 ? h('span', { className: 'dsh-qdr-plan-tag' }, plan) : null)
                : (credits === null ? t('Loading…', '读取中…') : '—'),
            }),
            ...groups.map((group) => {
              const usedFrac = group.total > 0 ? Math.max(0, Math.min(1, group.used / group.total)) : 0
              return h(Row, {
                key: group.kind,
                label: groupLabel(group),
                value: h('span', { className: 'dsh-qdr-meter' },
                  usageBar(usedFrac, 36),
                  h('span', null, t(`${formatCredits(group.remaining)} / ${formatCredits(group.total)}`, `余 ${formatCredits(group.remaining)} / ${formatCredits(group.total)}`))),
              })
            }),
            credits && credits.expiresAt ? h(Row, { label: t('Expires', '到期时间'), value: formatLocalTime(credits.expiresAt) }) : null),
          h('div', {
            style: {
              marginTop: 8,
              paddingTop: 8,
              borderTop: '0.5px solid var(--dsw-alias-border-l2)',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              opacity: 0.85,
            },
          },
            !usage && !error
              ? h('div', { style: { fontSize: 12, opacity: 0.68, padding: '2px 0' } }, t('No messages in this session yet', '本会话尚未发送消息'))
              : [
                h(Row, {
                  key: 'status',
                  label: t('Status', '状态'),
                  value: queued
                    ? h('span', { className: 'dsh-qdr-queue' }, t('Queued', '排队中'))
                    : t('Normal', '正常'),
                }),
                h(Row, { key: 'model', label: t('Model', '模型'), value: usage && (usage.modelName || usage.model) ? (usage.modelName || usage.model) : '—' }),
                h(Row, {
                  key: 'context',
                  label: t('Context', '上下文'),
                  value: fraction === undefined
                    ? contextLabel(usage)
                    : h('span', { className: 'dsh-qdr-meter' }, usageBar(fraction, 40), h('span', null, `${contextLabel(usage)} ctx (${pct(fraction)})`)),
                }),
                cacheHit !== null ? h(Row, { key: 'cache', label: t('Prompt cache', '缓存命中'), value: cacheHit }) : null,
                h(Row, {
                  key: 'credits',
                  label: t('Session credits', '本会话积分'),
                  value: sessionCredits === undefined ? '—' : `${formatCredits(sessionCredits)} ${creditsUnit()}`,
                }),
                h(Row, {
                  key: 'updated',
                  label: t('Updated', '更新时间'),
                  value: creditsFailed && !(usage && usage.updatedAt)
                    ? (credits && credits.updatedAt
                      ? t(`Last refresh failed ${formatLocalTime(credits.updatedAt)}`, `刷新失败 ${formatLocalTime(credits.updatedAt)}`)
                      : '—')
                    : (usage && usage.updatedAt ? formatLocalTime(usage.updatedAt) : (credits && credits.updatedAt ? formatLocalTime(credits.updatedAt) : '—')),
                }),
              ]),
          error ? h('div', { role: 'status', style: { marginTop: 8, color: 'var(--dsw-alias-state-error-primary)', fontSize: 11, whiteSpace: 'normal' } }, error) : null)
        : null)
    }

    const qoderAccountQuota = (client) => ({
      label: t('Quota', '额度'),
      detailTitle: t('Account credits', '账号额度'),
      load: (row, force) => client.credits({ accountId: row.id, ...(force ? { force: true } : {}) }),
      render: (snap, _row, loading) => {
        if (!snap && loading) {
          return h('div', { className: 'dsh-qdr-list' },
            h('div', { style: { fontSize: 12, opacity: 0.68 } }, t('Loading…', '读取中…')))
        }
        const remaining = creditsRemaining(snap)
        const plan = creditsPlan(snap)
        const groups = creditsGroups(snap)
        if (remaining === undefined) {
          return h('div', { className: 'dsh-qdr-list' },
            h('div', { style: { fontSize: 12, color: snap && snap.status === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'inherit', opacity: 0.85 } },
              (snap && snap.error) || t('Credits unavailable', '剩余积分暂不可用')))
        }
        return h('div', { className: 'dsh-qdr-list' },
          h(InfoRow, {
            label: t('Remaining credits', '剩余积分'),
            value: h('span', { className: 'dsh-qdr-credits-pill' },
              `${formatCredits(remaining)} ${creditsUnit()}`,
              plan.length > 0 ? h('span', { className: 'dsh-qdr-plan-tag' }, plan) : null),
          }),
          ...groups.map((group) => {
            const usedFrac = group.total > 0 ? Math.max(0, Math.min(1, group.used / group.total)) : 0
            return h(InfoRow, {
              key: group.kind,
              label: groupLabel(group),
              value: h('span', { className: 'dsh-qdr-meter' },
                usageBar(usedFrac, 44),
                h('span', null, t(`${formatCredits(group.remaining)} / ${formatCredits(group.total)}`, `余 ${formatCredits(group.remaining)} / ${formatCredits(group.total)}`))),
            })
          }),
          snap && snap.expiresAt ? h(InfoRow, { label: t('Expires', '到期时间'), value: formatLocalTime(snap.expiresAt) }) : null,
          snap && snap.status === 'error' && snap.error
            ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary)', padding: '4px 8px' } }, snap.error)
            : null)
      },
    })

    function Row(props) {
      return h('div', { style: { display: 'grid', gridTemplateColumns: '124px 1fr', gap: 12, padding: '4px 0', fontSize: 13, alignItems: 'center' } },
        h('span', { style: { opacity: 0.68 } }, props.label), h('span', null, props.value))
    }

    const CONCURRENCY_OPTIONS = [
      ...[1, 2, 4, 8].map((value) => ({ value, label: String(value) })),
      { value: 0, label: t('Off (unlimited per-account concurrency)', '关闭（不限单账号并发）') },
    ]

    function SettingsCard(props) {
      const cliName = props.cliName || 'qodercn'
      const transportOptions = [
        { value: 'auto', label: t('Auto · HTTP first', '自动 · HTTP 优先') },
        { value: 'http', label: 'Streamable HTTP' },
        { value: 'stdio', label: t('Stdio shim', 'Stdio 垫片') },
      ]
      const rotateOptions = [
        { value: false, label: t('Off (recommended)', '关闭（推荐防风控）') },
        { value: true, label: t('On · non-10605 only', '开启（仅非 10605 限流）') },
      ]
      const [status, setStatus] = React.useState(null)
      const [credits, setCredits] = React.useState(null)
      const [creditsLoading, setCreditsLoading] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [openKey, setOpenKey] = React.useState(null)
      const hasSignedInAccount = (snap) => Boolean(
        snap && Array.isArray(snap.accounts)
        && snap.accounts.some((account) => account && typeof account.email === 'string' && account.email.length > 0),
      )
      const loadCredits = React.useCallback(async (force) => {
        if (typeof props.client.credits !== 'function') return
        setCreditsLoading(true)
        try {
          const snap = await props.client.credits(force ? { force: true } : {})
          setCredits(snap)
        } catch (e) {
          setCredits({
            status: 'error',
            error: e instanceof Error ? e.message : String(e),
            groups: [],
          })
        } finally {
          setCreditsLoading(false)
        }
      }, [props.client])
      const syncStatus = React.useCallback((next, forceCredits) => {
        setStatus(next)
        rememberSettings(props.settingsStore, next)
        if (hasSignedInAccount(next)) {
          void loadCredits(forceCredits === true)
        } else {
          setCredits(null)
        }
      }, [loadCredits, props.settingsStore])
      const load = React.useCallback(async (warm) => {
        setBusy(true)
        try {
          const next = warm ? await props.client.warmup() : await props.client.status()
          syncStatus(next, warm === true)
          setError(next.error || null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client, syncStatus])
      const applyPatch = React.useCallback(async (patch) => {
        setBusy(true)
        try {
          const next = await props.client.configure(patch)
          syncStatus(next, false)
          setError(next.error || null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client, syncStatus])
      React.useEffect(() => { void load(false) }, [load])
      const signedIn = hasSignedInAccount(status)
      const rem = creditsRemaining(credits)
      const plan = creditsPlan(credits)
      const groups = creditsGroups(credits)
      const account = creditsAccount(credits)
      const creditsOpen = openKey === 'credits'
      const creditsSummaryRow = !signedIn
        ? h(InfoRow, {
          label: t('Credits', '剩余额度'),
          value: t('Not signed in', '未登录'),
        })
        : h('div', { className: 'dsh-qdr-list' },
          h('button', {
            type: 'button',
            'aria-expanded': creditsOpen,
            'aria-label': t('Credits', '剩余额度'),
            'data-interactive': 'true',
            'data-qdr-settings-credits': 'true',
            className: 'dsh-qdr-row',
            onClick: () => setOpenKey(creditsOpen ? null : 'credits'),
          },
            h('span', { className: 'dsh-qdr-label' }, t('Credits', '剩余额度')),
            h('span', { className: 'dsh-qdr-value' },
              rem !== undefined
                ? h('span', { className: 'dsh-qdr-credits-pill' },
                  `${formatCredits(rem)} ${creditsUnit()}`,
                  plan.length > 0 ? h('span', { className: 'dsh-qdr-plan-tag' }, plan) : null)
                : (creditsLoading ? t('Loading…', '读取中…') : (credits && credits.status === 'error' ? t('Unavailable', '暂不可用') : '—'))),
            chevron(creditsOpen)),
          creditsOpen ? h('div', { className: 'dsh-qdr-options', 'data-qdr-settings-credits-detail': 'true' },
            account.length > 0 ? h(InfoRow, { label: t('Account', '账号'), value: account }) : null,
            ...groups.map((group) => {
              const usedFrac = group.total > 0 ? Math.max(0, Math.min(1, group.used / group.total)) : 0
              return h(InfoRow, {
                key: group.kind,
                label: groupLabel(group),
                value: h('span', { className: 'dsh-qdr-meter' },
                  usageBar(usedFrac, 44),
                  h('span', null, t(`${formatCredits(group.remaining)} / ${formatCredits(group.total)}`, `余 ${formatCredits(group.remaining)} / ${formatCredits(group.total)}`))),
              })
            }),
            credits && credits.expiresAt ? h(InfoRow, { label: t('Expires', '到期时间'), value: formatLocalTime(credits.expiresAt) }) : null,
            credits && credits.status === 'error' && credits.error
              ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary)', padding: '4px 10px' } }, credits.error)
              : null)
            : null)
      return h('section', { className: 'dsh-qdr-settings-card' },
        h('div', { className: 'dsh-qdr-header' },
          h('h3', null, props.label || 'Qoder'),
          h('button', { type: 'button', className: 'dsh-qdr-refresh', disabled: busy, onClick: () => void load(true) },
            refreshIcon(),
            busy ? '…' : t('Refresh', '刷新'))),
        status ? h('div', { className: 'dsh-qdr-card' },
          h(InfoRow, {
            label: t('Status', '状态'),
            value: h('span', { className: 'dsh-qdr-badge' },
              h('span', { className: 'dsh-qdr-dot', style: { background: stateDotColor(status.state) } }),
              `${stateLabel(status.state)} · ${status.version && String(status.version).toLowerCase().startsWith(`${cliName.toLowerCase()} `) ? status.version : `${cliName} ${status.version || '—'}`}`),
          }),
          creditsSummaryRow,
          h(ChoiceRow, {
            label: t('MCP transport', 'MCP 传输'),
            options: transportOptions,
            value: status.mcpTransport || 'auto',
            disabled: busy,
            open: openKey === 'transport',
            onToggle: (next) => setOpenKey(next ? 'transport' : null),
            onChange: (v) => void applyPatch({ mcpTransport: v }),
          }),
          h(ChoiceRow, {
            label: t('Concurrency per account', '单账号并发上限'),
            options: CONCURRENCY_OPTIONS,
            value: status.maxConcurrentPerAccount ?? 2,
            title: t(
              'Off (0) lifts only the per-account concurrency cap; global request/process limits still apply. Default: 2.',
              '关闭（0）仅取消单账号并发上限，全局请求/进程上限仍生效；默认值为 2。',
            ),
            disabled: busy,
            open: openKey === 'concurrency',
            onToggle: (next) => setOpenKey(next ? 'concurrency' : null),
            onChange: (v) => void applyPatch({ maxConcurrentPerAccount: v }),
          }),
          h(ChoiceRow, {
            label: t('Rotate on rate limit', '限流自动换号'),
            options: rotateOptions,
            value: status.rotateOnRateLimit === true,
            disabled: busy,
            open: openKey === 'rotate',
            onToggle: (next) => setOpenKey(next ? 'rotate' : null),
            onChange: (v) => void applyPatch({ rotateOnRateLimit: v }),
          }))
          : null,
        status ? h(MS.ModelSelectionBlock, {
          adapter: qoderModelAdapter(props.client),
          disabled: busy,
          onStatus: (next) => syncStatus(next, false),
        }) : null,
        status && Array.isArray(status.accounts) ? h(AP.AccountsPanel, {
          accounts: status.accounts,
          client: props.client,
          accountAdapter: qoderAccountAdapter(props.client),
          login: qoderLogin(props.client),
          quota: qoderAccountQuota(props.client),
          headerBanner: h(RiskBanner, null),
          disabled: busy,
          onStatus: (next) => syncStatus(next, false),
        }) : null,
        status ? h('div', { className: 'dsh-qdr-section' },
          h('div', { className: 'dsh-qdr-section-head' },
            h('span', { className: 'dsh-qdr-section-title' }, t('Environment', '运行环境'))),
          h('div', { className: 'dsh-qdr-card' },
            h(InfoRow, {
              label: t('Binary', '可执行文件'),
              value: h('span', { className: 'dsh-qdr-mono', title: status.binary || '' }, status.binary || '—'),
            }),
            h(InfoRow, {
              label: t('Config root', '工作区根目录'),
              value: h('span', { className: 'dsh-qdr-mono', title: status.configDir || '' }, status.configDir || '—'),
            })))
          : null,
        error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } }, error) : null)
    }

    /**
     * Composer model-menu parameter row: lets users pick their preferred DSH
     * context-window tier (`自动 (1M)` / `900K` / `512K` / `256K`) right inside
     * the model selector while Qoder CLI stays silently unlocked at 1M.
     */
    function ModelParameterRows(props) {
      const state = useStore(props.directory.store)
      const selection = state && state.current
      const settings = useStore(props.settingsStore)
      const active = !!selection && selection.provider === props.provider
      const [busy, setBusy] = React.useState(false)
      const [openKey, setOpenKey] = React.useState(null)
      const rootRef = React.useRef(null)
      const contextButtonRef = React.useRef(null)
      React.useEffect(() => {
        if (!active || busy || typeof props.client.statusNow !== 'function') return undefined
        let live = true
        const current = props.settingsStore.current
        props.client.statusNow().then((s) => {
          if (live && current === props.settingsStore.current) rememberSettings(props.settingsStore, s)
        }).catch(() => { /* keep last observation */ })
        return () => { live = false }
      }, [active, selection && selection.model, openKey, busy, props.client, props.settingsStore])
      React.useEffect(() => {
        if (!active || props.locked) setOpenKey(null)
      }, [active, props.locked])
      const buttonRefs = React.useRef({ context: contextButtonRef }).current
      useDismissOpenKey(openKey, setOpenKey, rootRef, buttonRefs)
      if (!active) return null
      const onKeyDown = (e) => {
        if (openKey !== null && e.key === 'Escape') {
          if (typeof e.preventDefault === 'function') e.preventDefault()
          if (typeof e.stopPropagation === 'function') e.stopPropagation()
          if (contextButtonRef.current && typeof contextButtonRef.current.focus === 'function') {
            contextButtonRef.current.focus()
          }
          setOpenKey(null)
        }
      }
      const fail = (message) => { if (typeof props.reportFailure === 'function') props.reportFailure(message) }
      const apply = (patch) => {
        if (props.locked || busy) return
        setBusy(true)
        props.client.configure(patch).then((s) => {
          rememberSettings(props.settingsStore, s)
        }, (err) => {
          fail(err instanceof Error ? err.message : String(err))
        }).finally(() => setBusy(false))
      }
      const model = selection && selection.model
      return h('div', { className: 'dsh-qdr-list', ref: rootRef, onKeyDown },
        h(ChoiceRow, {
          menu: true,
          label: t('Context', '上下文'),
          options: windowOptions(settings, model),
          value: settings ? settings.configuredContextWindow : 0,
          disabled: props.locked || busy,
          open: openKey === 'context',
          onToggle: (next) => setOpenKey(next ? 'context' : null),
          buttonRef: contextButtonRef,
          onChange: (v) => apply({ contextWindow: v }),
        }))
    }

    return {
      name: PACKAGE,
      inject: ['slots', 'remote'],
      apply(ctx) {
        ctx.remote.$mount({ package: PACKAGE, descriptors: DESCRIPTORS })
        ctx.effect(() => { ensureStyles() }, 'qoder-acp: row styles')
        for (const instance of INSTANCES) {
          const client = makeClient(ctx, instance.service)
          const settingsStore = createSettingsStore(instance.provider)
          ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: instance.sectionId,
            order: instance.order,
            label: () => instance.label,
            inject: () => ({ client, label: instance.label, cliName: instance.cliName, settingsStore }),
          }, SettingsCard)), `qoder-acp: settings section ${instance.provider}`)
          ctx.effect(() => ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
            name: 'settings.models.provider-card',
            key: instance.cardKey,
            inject: () => ({ adapter: qoderModelAdapter(client) }),
          }, MS.ModelSelectionBlock)), `qoder-acp: model catalog card ${instance.provider}`)
          ctx.inject(['slots', 'modelDirectories'], (scope) => {
            scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
              name: 'conversation.input.right',
              id: instance.pillId,
              order: instance.provider === 'qoder' ? 1001 : 1002,
              inject: (sessionId) => ({
                store: scope.modelDirectories.directoryFor(sessionId).store,
                client,
                sessionId,
                provider: instance.provider,
                label: instance.label,
                settingsStore,
              }),
            }, UsagePill)), `qoder-acp: usage pill ${instance.provider}`)
            const parameters = 'conversation.input.model.parameters'
            const menuSlot = typeof scope.slots.spec === 'function' && scope.slots.spec(parameters)
              ? parameters
              : 'conversation.input.model.options'
            scope.effect(() => scope.slots.inject(menuSlot, () => scope.slots.register({
              name: menuSlot,
              id: `${instance.sectionId}-parameters`,
              order: instance.provider === 'qoder' ? 100 : 101,
              inject: (sessionId) => ({
                directory: scope.modelDirectories.directoryFor(sessionId),
                client,
                sessionId,
                provider: instance.provider,
                settingsStore,
              }),
            }, ModelParameterRows)), `qoder-acp: model parameter rows ${instance.provider}`)
          })
        }
      },
    }
  },
})
