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
      { provider: 'qoder', service: 'qoderAcp', sectionId: 'qoder-acp', pillId: 'qoder-acp-usage', cardKey: 'llm-qoder-acp', label: 'Qoder CN', cliName: 'qodercn', order: 45 },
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
      { id: `${PACKAGE}#${service}/checkinStatus`, service, namespace: service, method: 'checkinStatus', invocation: { kind: 'direct' }, parameters: [], result: codec('CheckinStatus', anyObject) },
      { id: `${PACKAGE}#${service}/checkin`, service, namespace: service, method: 'checkin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('CheckinRequest', anyObject) }], result: codec('CheckinRun', anyObject) },
      { id: `${PACKAGE}#${service}/configureCheckin`, service, namespace: service, method: 'configureCheckin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('CheckinConfigureRequest', anyObject) }], result: codec('CheckinStatus', anyObject) },
      { id: `${PACKAGE}#${service}/checkinCredential`, service, namespace: service, method: 'checkinCredential', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('CheckinCredentialRequest', anyObject) }], result: codec('CheckinStatus', anyObject) },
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
      // Check-in calls fail fast when the host exposes no check-in method
      // (older host builds) so the panel can report "not provided" instead of
      // spinning until a service that will never appear.
      const checkinNotProvided = () => {
        const error = new Error(t('Daily check-in is not provided by this host', '当前宿主未提供签到服务'))
        error.code = 'CHECKIN_NOT_PROVIDED'
        return error
      }
      const checkinCall = async (method, ...args) => {
        const service = resolveRemoteService(scope, serviceName, method)
        if (!service) throw checkinNotProvided()
        return unwrap(await service[method](...args))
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
        checkinStatus: () => checkinCall('checkinStatus'),
        checkin: (request) => checkinCall('checkin', request && typeof request === 'object' ? request : {}),
        configureCheckin: (request) => checkinCall('configureCheckin', request),
        checkinCredential: (request) => checkinCall('checkinCredential', request),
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
      '.dsh-qdr-notice-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}',
      '.dsh-qdr-notice-dismiss{box-sizing:border-box;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;height:22px;padding:0 8px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap;transition:background 120ms ease,color 120ms ease}',
      '@media(hover:hover){.dsh-qdr-notice-dismiss:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-qdr-notice-dismiss:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}',
      '.dsh-qdr-notice-restore{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:30px;padding:0 11px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background 120ms ease}',
      '@media(hover:hover){.dsh-qdr-notice-restore:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-qdr-notice-restore:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}',
      '@media(pointer:coarse){'
        + '.dsh-qdr-pill-trigger{min-height:36px;padding:6px 10px}'
        + '.dsh-qdr-popover-refresh,.dsh-qdr-refresh{min-height:36px;height:auto;padding:6px 11px}'
        + '.dsh-qdr-notice-dismiss{min-height:32px;height:auto;padding:4px 10px}'
        + '.dsh-qdr-notice-restore{min-height:36px;height:auto;padding-top:6px;padding-bottom:6px}'
        + '.dsh-qdr-settings-card .dsh-qdr-card > .dsh-qdr-row{min-height:44px}'
        + '.dsh-qdr-settings-card input,.dsh-qdr-settings-card select,.dsh-qdr-settings-card textarea{font-size:16px}'
        + '}',
      '.dsh-qdr-checkin{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.dsh-qdr-checkin-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px;flex-wrap:wrap}',
      '.dsh-qdr-checkin-title{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-checkin-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-qdr-checkin-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:30px;padding:0 11px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background 120ms ease}',
      '@media(hover:hover){.dsh-qdr-checkin-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-qdr-checkin-btn:disabled{opacity:.45;cursor:default}',
      '.dsh-qdr-checkin-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}',
      '.dsh-qdr-checkin-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);font-weight:500}',
      '@media(hover:hover){.dsh-qdr-checkin-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:transparent}}',
      '.dsh-qdr-checkin-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent)}',
      '@media(hover:hover){.dsh-qdr-checkin-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}',
      '.dsh-qdr-checkin-card{display:flex;flex-direction:column;padding:2px 6px;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}',
      '.dsh-qdr-checkin-card > * + *{border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-qdr-checkin-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:38px;padding:6px 10px;flex-wrap:wrap}',
      '.dsh-qdr-checkin-row-label{display:flex;flex-direction:column;gap:2px;min-width:0;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-checkin-row-value{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);min-width:0;overflow-wrap:anywhere}',
      '.dsh-qdr-checkin-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin:0}',
      '.dsh-qdr-checkin-risk{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:var(--dsw-radius-md,12px);border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-qdr-checkin-risk strong{font-weight:500;color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-qdr-checkin-badge{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:999px;corner-shape:round;font-size:11px;line-height:18px;font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}',
      '.dsh-qdr-checkin-dot{display:inline-block;width:6px;height:6px;border-radius:999px;corner-shape:round;flex:0 0 auto}',
      '.dsh-qdr-checkin-results{display:flex;flex-direction:column;gap:6px;padding:8px 10px}',
      '.dsh-qdr-checkin-result{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);min-width:0}',
      '.dsh-qdr-checkin-result strong{font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.dsh-qdr-checkin-result-message{flex:1 1 100%;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-qdr-checkin-account{display:flex;flex-direction:column;gap:8px;padding:10px;min-width:0}',
      '.dsh-qdr-checkin-account-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.dsh-qdr-checkin-account-meta{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.dsh-qdr-checkin-account-name{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.dsh-qdr-checkin-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-qdr-checkin-form{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);border:0.5px solid var(--dsw-alias-border-l2);min-width:0}',
      '.dsh-qdr-checkin-form-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-qdr-checkin-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.dsh-qdr-checkin-field > span{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-qdr-checkin-input{box-sizing:border-box;width:100%;font:inherit;font-size:13px;padding:7px 10px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 18%, transparent));background:var(--dsw-alias-bg-layer-3, transparent);color:var(--dsw-alias-label-primary);outline:none;min-width:0}',
      '.dsh-qdr-checkin-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-qdr-checkin-input:focus-visible{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}',
      '.dsh-qdr-checkin-input:disabled{opacity:.55}',
      '.dsh-qdr-checkin-time{width:112px;flex:0 0 auto}',
      '.dsh-qdr-checkin-textarea{resize:vertical;min-height:64px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px}',
      '.dsh-qdr-checkin-error{color:var(--dsw-alias-state-error-primary);font-size:12px;margin:0;padding:4px 8px;border-radius:var(--dsw-radius-sm);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);overflow-wrap:anywhere}',
      '.dsh-qdr-checkin-notice{color:var(--dsw-alias-state-success-primary);font-size:12px;margin:0;padding:4px 8px;border-radius:var(--dsw-radius-sm);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}',
      '.dsh-qdr-checkin-switch{box-sizing:border-box;display:inline-flex;align-items:center;width:36px;height:20px;padding:2px;border-radius:999px;corner-shape:round;background:color-mix(in srgb,currentColor 18%,transparent);cursor:pointer;transition:background 120ms ease;flex:0 0 auto}',
      '.dsh-qdr-checkin-switch[aria-checked="true"]{background:var(--dsw-alias-state-business-primary)}',
      '.dsh-qdr-checkin-switch:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary)}',
      '.dsh-qdr-checkin-switch[data-disabled="true"]{opacity:.45;cursor:default}',
      '.dsh-qdr-checkin-switch-knob{display:block;width:16px;height:16px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}',
      '.dsh-qdr-checkin-switch[aria-checked="true"] .dsh-qdr-checkin-switch-knob{transform:translateX(16px)}',
      '@media(pointer:coarse){'
        + '.dsh-qdr-checkin-btn{min-height:36px;height:auto;padding-top:6px;padding-bottom:6px}'
        + '.dsh-qdr-checkin-input{font-size:16px}'
        + '.dsh-qdr-checkin-switch{width:44px;height:26px;padding:3px}'
        + '.dsh-qdr-checkin-switch-knob{width:20px;height:20px}'
        + '.dsh-qdr-checkin-switch[aria-checked="true"] .dsh-qdr-checkin-switch-knob{transform:translateX(18px)}'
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

    /** Dismissible notices persisted per realm + notice type; visible by default. */
    const NOTICE_STORAGE_KEY = 'dsh.qoder-acp.notices.v1'
    const noticeRealmOf = (value) => (value === 'qoder-intl' ? 'qoder-intl' : 'qoder')
    const noticeStorageKey = (realm, notice) => `${noticeRealmOf(realm)}:${notice}`
    const readNoticeDismissals = () => {
      try {
        if (typeof localStorage === 'undefined') return {}
        const raw = localStorage.getItem(NOTICE_STORAGE_KEY)
        const parsed = raw === null ? null : JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch {
        return {}
      }
    }
    const isNoticeDismissed = (realm, notice) => readNoticeDismissals()[noticeStorageKey(realm, notice)] === true
    const persistNoticeDismissal = (realm, notice, dismissed) => {
      const stored = readNoticeDismissals()
      const key = noticeStorageKey(realm, notice)
      if (dismissed) stored[key] = true
      else delete stored[key]
      try {
        if (typeof localStorage === 'undefined') return
        if (Object.keys(stored).length === 0 && typeof localStorage.removeItem === 'function') {
          localStorage.removeItem(NOTICE_STORAGE_KEY)
        } else {
          localStorage.setItem(NOTICE_STORAGE_KEY, JSON.stringify(stored))
        }
      } catch {
        // Storage unavailable: the in-memory dismiss state still applies.
      }
    }
    function useNoticeDismissed(realm, notice) {
      const [dismissed, setDismissed] = React.useState(() => isNoticeDismissed(realm, notice))
      const dismiss = React.useCallback(() => {
        setDismissed(true)
        persistNoticeDismissal(realm, notice, true)
      }, [realm, notice])
      const restore = React.useCallback(() => {
        setDismissed(false)
        persistNoticeDismissal(realm, notice, false)
      }, [realm, notice])
      return [dismissed, dismiss, restore]
    }

    /** Plain-language notice above the account list about shared hardware fingerprint. */
    function RiskBanner(props) {
      return h('div', { className: 'dsh-qdr-risk-banner', role: 'note', 'data-qdr-risk-banner': 'true' },
        h('div', { className: 'dsh-qdr-notice-head' },
          h('strong', null, t('Multi-account notice', '多账号提醒')),
          h('button', {
            type: 'button',
            className: 'dsh-qdr-notice-dismiss',
            'data-qdr-risk-dismiss': 'true',
            'aria-label': t('Dismiss multi-account notice', '不再提示多账号提醒'),
            onClick: () => { if (props && typeof props.onDismiss === 'function') props.onDismiss() },
          }, t("Don't show again", '不再提示'))),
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

    const CHECKIN_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

    /** UI label for one check-in result state (server messages stay verbatim). */
    const checkinStateLabel = (state) => ({
      success: t('Checked in', '签到成功'),
      already: t('Already checked in', '今日已签到'),
      inactive: t('No active campaign', '暂无可领活动'),
      auth_required: t('Credential required', '需要签到凭据'),
      device_required: t('Device info required', '需要设备信息'),
      rate_limited: t('Rate limited', '请求过于频繁'),
      error: t('Failed', '签到失败'),
    }[state] || (typeof state === 'string' && state.length > 0 ? state : t('Unknown', '未知')))

    const checkinStateColor = (state) => ({
      success: 'var(--dsw-alias-state-success-primary)',
      already: 'var(--dsw-alias-state-success-primary)',
      inactive: 'var(--dsw-alias-label-tertiary)',
      auth_required: 'var(--dsw-alias-state-warn-primary)',
      device_required: 'var(--dsw-alias-state-warn-primary)',
      rate_limited: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }[state] || 'var(--dsw-alias-label-secondary)')

    const checkinTriggerLabel = (trigger) => {
      if (trigger === 'timer') return t('Timer', '定时')
      if (trigger === 'manual') return t('Manual', '手动')
      return typeof trigger === 'string' && trigger.length > 0 ? trigger : '—'
    }

    /** Error text that never echoes a token or device-headers draft. */
    const scrubCheckinText = (error, secrets) => {
      let text = error && typeof error === 'object' && typeof error.message === 'string'
        ? error.message
        : (typeof error === 'string' ? error : 'Request failed')
      const list = Array.isArray(secrets) ? secrets : []
      for (let i = 0; i < list.length; i += 1) {
        const secret = typeof list[i] === 'string' ? list[i].trim() : ''
        if (secret.length >= 4 && text.indexOf(secret) !== -1) text = text.split(secret).join('••••')
      }
      return text.length > 320 ? `${text.slice(0, 320)}…` : text
    }

    const pickLatestCheckinRun = (status, override) => {
      const fromStatus = status && status.lastRun && typeof status.lastRun === 'object' ? status.lastRun : null
      const local = override && typeof override === 'object' ? override : null
      if (!fromStatus) return local
      if (!local) return fromStatus
      const a = Date.parse(fromStatus.at || '') || 0
      const b = Date.parse(local.at || '') || 0
      return b >= a ? local : fromStatus
    }

    const latestAccountCheckinResult = (account, run) => {
      const direct = account && account.lastResult && typeof account.lastResult === 'object' ? account.lastResult : null
      const fromRun = run && Array.isArray(run.results) && account
        ? run.results.filter((item) => item && item.accountId === account.accountId)[0]
        : null
      if (!direct) return fromRun || null
      if (!fromRun) return direct
      const a = Date.parse(direct.at || '') || 0
      const b = Date.parse(fromRun.at || '') || 0
      return b >= a ? fromRun : direct
    }

    const mergeCheckinStatus = (prev, next) => {
      if (!next || typeof next !== 'object') return prev
      if (!prev || typeof prev !== 'object') return next
      const out = { ...next }
      if (!out.lastRun && prev.lastRun) out.lastRun = prev.lastRun
      const prevAccounts = Array.isArray(prev.accounts) ? prev.accounts : []
      const nextAccounts = Array.isArray(next.accounts) ? next.accounts : prevAccounts
      out.accounts = nextAccounts.map((account) => {
        const before = account ? prevAccounts.filter((item) => item && item.accountId === account.accountId)[0] : undefined
        return before && before.lastResult && account && !account.lastResult ? { ...account, lastResult: before.lastResult } : account
      })
      return out
    }

    /**
     * Independent daily check-in card (community API): schedule, manual runs,
     * per-account latest results and explicit PAT/Bearer/device credential import.
     * Every write is user-triggered; no timer or background request runs here.
     */
    function CheckinPanel(props) {
      const client = props.client || {}
      const notProvided = () => t('Daily check-in is not provided by this host', '当前宿主未提供签到服务')
      const realm = noticeRealmOf(props.realm)
      const [status, setStatus] = React.useState(null)
      const [lastRunOverride, setLastRunOverride] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [runningAll, setRunningAll] = React.useState(false)
      const [runningAccount, setRunningAccount] = React.useState(null)
      const [draftEnabled, setDraftEnabled] = React.useState(false)
      const [draftTime, setDraftTime] = React.useState('10:05')
      const [savingConfig, setSavingConfig] = React.useState(false)
      const [editorId, setEditorId] = React.useState(null)
      const [draftToken, setDraftToken] = React.useState('')
      const [draftHeaders, setDraftHeaders] = React.useState('')
      const [draftError, setDraftError] = React.useState(null)
      const [savingCred, setSavingCred] = React.useState(false)
      const [deletingCred, setDeletingCred] = React.useState(false)
      const [riskDismissed, dismissRiskNotice, restoreRiskNotice] = useNoticeDismissed(realm, 'checkin-risk')

      const applyConfigDrafts = (next) => {
        const cfg = next && typeof next === 'object' && next.config && typeof next.config === 'object' ? next.config : null
        setDraftEnabled(Boolean(cfg && cfg.enabled === true))
        setDraftTime(cfg && typeof cfg.time === 'string' && CHECKIN_TIME_RE.test(cfg.time) ? cfg.time : '10:05')
      }

      const acceptStatus = (next) => {
        if (next && typeof next === 'object' && (next.config || Array.isArray(next.accounts))) setStatus(next)
      }

      const loadStatus = React.useCallback(async (syncDraft) => {
        if (typeof client.checkinStatus !== 'function') {
          setStatus(null)
          setError(notProvided())
          return
        }
        setLoading(true)
        try {
          const next = await client.checkinStatus()
          if (next && typeof next === 'object') {
            setStatus(next)
            if (syncDraft) applyConfigDrafts(next)
            setError(null)
          }
        } catch (e) {
          setError(scrubCheckinText(e))
        } finally {
          setLoading(false)
        }
      }, [client])

      React.useEffect(() => { void loadStatus(true) }, [loadStatus])

      const refreshStatus = async () => {
        if (loading) return
        setError(null)
        setNotice(null)
        await loadStatus(false)
      }

      const syncAfterRun = async () => {
        if (typeof client.checkinStatus !== 'function') return
        try {
          const next = await client.checkinStatus()
          if (next && typeof next === 'object') setStatus((prev) => mergeCheckinStatus(prev, next))
        } catch {
          // Keep the run result already merged locally.
        }
      }

      const applyRun = (run) => {
        if (!run || typeof run !== 'object') return
        setLastRunOverride(run)
        setStatus((prev) => {
          if (!prev || typeof prev !== 'object') return prev
          const results = Array.isArray(run.results) ? run.results : []
          const accounts = Array.isArray(prev.accounts) ? prev.accounts.map((account) => {
            const hit = results.filter((item) => item && item.accountId === account.accountId)[0]
            return hit ? { ...account, lastResult: hit } : account
          }) : prev.accounts
          return { ...prev, lastRun: run, accounts }
        })
      }

      const runAll = async () => {
        if (runningAll || runningAccount !== null) return
        if (typeof client.checkin !== 'function') {
          setError(notProvided())
          return
        }
        setError(null)
        setNotice(null)
        setRunningAll(true)
        try {
          const run = await client.checkin({})
          applyRun(run)
          await syncAfterRun()
        } catch (e) {
          setError(scrubCheckinText(e))
        } finally {
          setRunningAll(false)
        }
      }

      const runOne = async (accountId) => {
        if (runningAll || runningAccount !== null) return
        if (typeof client.checkin !== 'function') {
          setError(notProvided())
          return
        }
        setError(null)
        setNotice(null)
        setRunningAccount(accountId)
        try {
          const run = await client.checkin({ accountId })
          applyRun(run)
          await syncAfterRun()
        } catch (e) {
          setError(scrubCheckinText(e))
        } finally {
          setRunningAccount(null)
        }
      }

      const saveConfig = async () => {
        if (savingConfig) return
        const time = typeof draftTime === 'string' ? draftTime.trim() : ''
        if (!CHECKIN_TIME_RE.test(time)) {
          setNotice(null)
          setError(t('Time must be HH:MM (00:00–23:59)', '时间格式需为 HH:MM（00:00–23:59）'))
          return
        }
        if (typeof client.configureCheckin !== 'function') {
          setNotice(null)
          setError(notProvided())
          return
        }
        const enabled = draftEnabled === true
        setSavingConfig(true)
        setError(null)
        setNotice(null)
        try {
          const next = await client.configureCheckin({ enabled, time })
          if (next && typeof next === 'object' && next.config) {
            setStatus(next)
            applyConfigDrafts(next)
          } else {
            setStatus((prev) => (prev && typeof prev === 'object' ? { ...prev, config: { enabled, time } } : prev))
          }
          setNotice(t('Check-in schedule saved', '签到设置已保存'))
        } catch (e) {
          setError(scrubCheckinText(e))
        } finally {
          setSavingConfig(false)
        }
      }

      const toggleEditor = (accountId) => {
        setDraftError(null)
        if (editorId === accountId) {
          setEditorId(null)
          setDraftToken('')
          setDraftHeaders('')
          return
        }
        setEditorId(accountId)
        setDraftToken('')
        setDraftHeaders('')
      }

      const closeEditor = () => {
        setEditorId(null)
        setDraftToken('')
        setDraftHeaders('')
        setDraftError(null)
      }

      const saveCredential = async (account) => {
        if (savingCred || deletingCred) return
        if (typeof client.checkinCredential !== 'function') {
          setDraftError(notProvided())
          return
        }
        const accountId = String(account && account.accountId ? account.accountId : '')
        const rawToken = typeof draftToken === 'string' ? draftToken.trim() : ''
        const rawHeaders = typeof draftHeaders === 'string' ? draftHeaders.trim() : ''
        let headers = {}
        if (rawHeaders.length > 0) {
          let parsed
          try {
            parsed = JSON.parse(rawHeaders)
          } catch {
            setDraftError(t('Device headers must be valid JSON', '设备 headers 需为合法 JSON 对象'))
            return
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setDraftError(t('Device headers must be a JSON object of strings', '设备 headers 需为 JSON 对象且值为字符串'))
            return
          }
          const keys = Object.keys(parsed)
          for (let i = 0; i < keys.length; i += 1) {
            if (typeof parsed[keys[i]] !== 'string') {
              setDraftError(t('Device headers values must be strings', '设备 headers 的值需为字符串'))
              return
            }
          }
          headers = parsed
        }
        let accessToken
        let personalToken
        if (rawToken.length > 0) {
          if (/^Bearer\s+/i.test(rawToken)) {
            accessToken = rawToken.replace(/^Bearer\s+/i, '').trim()
            if (accessToken.length === 0) {
              setDraftError(t('Bearer token is missing after the prefix', 'Bearer 后缺少访问令牌'))
              return
            }
          } else {
            personalToken = rawToken
          }
        }
        if (!accessToken && !personalToken && Object.keys(headers).length === 0) {
          setDraftError(t('Enter a PAT/Bearer credential or device headers JSON', '请填写 PAT/Bearer 凭据或设备 headers JSON'))
          return
        }
        const credential = {
          headers,
          ...(accessToken ? { accessToken } : {}),
          ...(personalToken ? { personalToken } : {}),
        }
        const secrets = [draftToken, rawToken, accessToken, personalToken, draftHeaders, rawHeaders]
        setSavingCred(true)
        setDraftError(null)
        setError(null)
        setNotice(null)
        try {
          const next = await client.checkinCredential({ accountId, credential })
          acceptStatus(next)
          setDraftToken('')
          setDraftHeaders('')
          setNotice(t('Credential saved', '签到凭据已保存'))
        } catch (e) {
          setDraftError(scrubCheckinText(e, secrets))
        } finally {
          setSavingCred(false)
        }
      }

      const deleteCredential = async (account) => {
        if (savingCred || deletingCred) return
        if (typeof client.checkinCredential !== 'function') {
          setDraftError(notProvided())
          return
        }
        const accountId = String(account && account.accountId ? account.accountId : '')
        setDeletingCred(true)
        setDraftError(null)
        setError(null)
        setNotice(null)
        try {
          const next = await client.checkinCredential({ accountId, credential: null })
          acceptStatus(next)
          setDraftToken('')
          setDraftHeaders('')
          setNotice(t('Credential removed', '签到凭据已删除'))
        } catch (e) {
          setDraftError(scrubCheckinText(e, [draftToken, draftHeaders]))
        } finally {
          setDeletingCred(false)
        }
      }

      const latestRun = pickLatestCheckinRun(status, lastRunOverride)
      const accounts = status && Array.isArray(status.accounts) ? status.accounts : []
      const allBusy = runningAll || runningAccount !== null
      const credBusy = savingCred || deletingCred
      const savedEnabled = Boolean(status && status.config && status.config.enabled === true)
      const savedTime = status && status.config && typeof status.config.time === 'string' ? status.config.time : '10:05'
      const nextRunValue = !status
        ? '—'
        : (savedEnabled
          ? (status.nextRun ? formatLocalTime(status.nextRun) : t(`Scheduled ${savedTime} (UTC+8)`, `已排定 ${savedTime}（UTC+8）`))
          : t('Not enabled', '未开启'))
      const statusRunning = Boolean((status && status.running) || runningAll)

      const resultNode = (result, key) => {
        if (!result || typeof result !== 'object') return null
        const tone = checkinStateColor(result.state)
        const credits = Number(result.credits)
        const accountId = String(result.accountId || '')
        return h('div', { key, className: 'dsh-qdr-checkin-result', 'data-qdr-checkin-result': accountId },
          h('span', { className: 'dsh-qdr-checkin-badge', style: { color: tone } },
            h('span', { className: 'dsh-qdr-checkin-dot', style: { background: tone } }),
            checkinStateLabel(result.state)),
          h('strong', null, result.label || accountId || '—'),
          Number.isFinite(credits) && credits > 0 ? h('span', null, `+${formatCredits(credits)} ${creditsUnit()}`) : null,
          typeof result.message === 'string' && result.message.length > 0
            ? h('span', { className: 'dsh-qdr-checkin-result-message' }, result.message)
            : null,
          result.at ? h('span', { className: 'dsh-qdr-checkin-hint' }, formatLocalTime(result.at)) : null)
      }

      const credentialForm = (account, accountId) => h('div', {
        className: 'dsh-qdr-checkin-form',
        'data-qdr-checkin-credential-form': accountId,
      },
        h('label', { className: 'dsh-qdr-checkin-field' },
          h('span', null, t('Credential (PAT or Bearer)', '签到凭据（PAT 或 Bearer）')),
          h('input', {
            type: 'password',
            className: 'dsh-qdr-checkin-input',
            value: draftToken,
            placeholder: t('PAT, or Bearer <token>', 'PAT，或以 Bearer 开头的访问令牌'),
            'aria-label': t('Check-in credential (PAT or Bearer)', '签到凭据（PAT 或 Bearer）'),
            'data-qdr-checkin-token': 'true',
            autoComplete: 'off',
            spellCheck: false,
            disabled: credBusy,
            onChange: (event) => {
              setDraftToken(event && event.target ? String(event.target.value ?? '') : '')
              setDraftError(null)
            },
          }),
          h('span', { className: 'dsh-qdr-checkin-hint' }, t(
            'Starts with "Bearer " → used directly as the access token; otherwise treated as a PAT and exchanged. Saving clears these fields; stored secrets are never shown again.',
            '以 Bearer 开头按访问令牌直接使用，其余按 PAT 兑换；保存后清空输入框，已存凭据不会回显。'))),
        h('label', { className: 'dsh-qdr-checkin-field' },
          h('span', null, t('Device headers JSON (own real device)', '设备 headers JSON（真实本人设备）')),
          h('textarea', {
            className: 'dsh-qdr-checkin-input dsh-qdr-checkin-textarea',
            rows: 3,
            value: draftHeaders,
            placeholder: '{"Cosy-MachineId":"…","Cosy-MachineToken":"…"}',
            'aria-label': t('Device headers JSON', '设备 headers JSON'),
            'data-qdr-checkin-headers': 'true',
            spellCheck: false,
            disabled: credBusy,
            onChange: (event) => {
              setDraftHeaders(event && event.target ? String(event.target.value ?? '') : '')
              setDraftError(null)
            },
          }),
          h('span', { className: 'dsh-qdr-checkin-hint' }, t(
            'Optional. Only your own real Cosy-* device headers; missing or mismatched device info may be risk-controlled or report device required. Nothing is generated or decrypted automatically.',
            '可选，仅限本人对应站点的真实 Cosy-* 设备头；缺少时可能被风控降级或提示需配置设备，不会自动生成或解密设备信息。'))),
        draftError ? h('p', { role: 'alert', className: 'dsh-qdr-checkin-error', 'data-qdr-checkin-credential-error': 'true' }, draftError) : null,
        h('div', { className: 'dsh-qdr-checkin-form-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-qdr-checkin-btn dsh-qdr-checkin-btn-primary',
            'data-qdr-checkin-save-credential': 'true',
            disabled: credBusy,
            onClick: () => void saveCredential(account),
          }, savingCred ? t('Saving…', '保存中…') : t('Save credential', '保存凭据')),
          account && account.hasCredential ? h('button', {
            type: 'button',
            className: 'dsh-qdr-checkin-btn dsh-qdr-checkin-btn-danger',
            'data-qdr-checkin-delete-credential': 'true',
            disabled: credBusy,
            onClick: () => void deleteCredential(account),
          }, deletingCred ? t('Deleting…', '删除中…') : t('Delete credential', '删除凭据')) : null,
          h('button', {
            type: 'button',
            className: 'dsh-qdr-checkin-btn',
            'data-qdr-checkin-cancel-credential': 'true',
            disabled: credBusy,
            onClick: closeEditor,
          }, t('Cancel', '取消'))))

      const accountCard = (account, index) => {
        const accountId = String(account && account.accountId ? account.accountId : `account-${index}`)
        const editing = editorId === accountId
        const lastResult = latestAccountCheckinResult(account, latestRun)
        const rowRunning = runningAccount === accountId
        const rowBusy = allBusy || savingConfig || credBusy || rowRunning
        return h('div', { key: accountId, className: 'dsh-qdr-checkin-account', 'data-qdr-checkin-account': accountId },
          h('div', { className: 'dsh-qdr-checkin-account-head' },
            h('div', { className: 'dsh-qdr-checkin-account-meta' },
              h('span', { className: 'dsh-qdr-checkin-account-name' }, (account && (account.label || account.accountId)) || accountId),
              h('div', { className: 'dsh-qdr-checkin-badges' },
                h('span', { className: 'dsh-qdr-checkin-badge' }, account && account.hasCredential ? t('Credential configured', '凭据已配置') : t('Credential missing', '凭据未配置')),
                h('span', { className: 'dsh-qdr-checkin-badge' }, account && account.hasDevice ? t('Device configured', '设备已配置') : t('Device missing', '设备未配置')),
                account && account.enabled === false ? h('span', { className: 'dsh-qdr-checkin-badge' }, t('Disabled', '已停用')) : null)),
            h('div', { className: 'dsh-qdr-checkin-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-qdr-checkin-btn dsh-qdr-checkin-btn-primary',
                'data-qdr-checkin-one': 'true',
                'data-account-id': accountId,
                disabled: rowBusy || !status,
                onClick: () => void runOne(accountId),
              }, rowRunning ? t('Checking in…', '签到中…') : t('Check in', '签到')),
              h('button', {
                type: 'button',
                className: 'dsh-qdr-checkin-btn',
                'data-qdr-checkin-credential': 'true',
                'aria-expanded': editing,
                disabled: credBusy,
                onClick: () => toggleEditor(accountId),
              }, editing ? t('Close credential', '收起凭据配置') : t('Configure credential', '配置凭据')))),
          lastResult
            ? resultNode(lastResult, `${accountId}-last`)
            : h('span', { className: 'dsh-qdr-checkin-hint' }, t('No check-in result yet', '暂无签到记录')),
          editing ? credentialForm(account, accountId) : null)
      }

      return h('section', {
        className: 'dsh-qdr-checkin',
        'data-qdr-checkin-panel': 'true',
        'aria-label': t('Daily check-in (community API)', '每日签到（社区接口）'),
      },
        h('div', { className: 'dsh-qdr-checkin-head' },
          h('span', { className: 'dsh-qdr-checkin-title' }, t('Daily check-in (community API)', '每日签到（社区接口）')),
          h('div', { className: 'dsh-qdr-checkin-actions' },
            riskDismissed ? h('button', {
              type: 'button',
              className: 'dsh-qdr-notice-restore',
              'data-qdr-checkin-risk-restore': 'true',
              'aria-label': t('Show community API risk notice', '显示社区接口风险提示'),
              onClick: restoreRiskNotice,
            }, t('Show notice', '显示提醒')) : null,
            h('button', {
              type: 'button',
              className: 'dsh-qdr-checkin-btn',
              'data-qdr-checkin-refresh': 'true',
              disabled: loading || allBusy,
              onClick: () => void refreshStatus(),
            }, loading ? '…' : t('Refresh status', '刷新状态')),
            h('button', {
              type: 'button',
              className: 'dsh-qdr-checkin-btn dsh-qdr-checkin-btn-primary',
              'data-qdr-checkin-now': 'true',
              disabled: !status || loading || allBusy,
              onClick: () => void runAll(),
            }, runningAll ? t('Checking in…', '签到中…') : t('Check in all', '一键全部签到')))),
        riskDismissed ? null : h('div', { className: 'dsh-qdr-checkin-risk', role: 'note', 'data-qdr-checkin-risk': 'true' },
          h('div', { className: 'dsh-qdr-notice-head' },
            h('strong', null, t('Community API risk notice', '社区接口风险提示')),
            h('button', {
              type: 'button',
              className: 'dsh-qdr-notice-dismiss',
              'data-qdr-checkin-risk-dismiss': 'true',
              'aria-label': t('Dismiss community API risk notice', '不再提示社区接口风险提示'),
              onClick: dismissRiskNotice,
            }, t("Don't show again", '不再提示'))),
          h('span', null, t(
            'Uses an unofficial community API; endpoints may change or stop working at any time. The daily campaign refreshes at 10:00 UTC+8 and is limited to eligible paid/trial personal accounts; rewards are not guaranteed.',
            '使用非官方公开API，接口随时可能变更或失效；活动每日UTC+8 10:00刷新，仅个人付费/试用等符合资格的账号适用，不保证领取到账。')),
          h('span', null, t(
            'Check-in needs its own PAT/Bearer credential and never reads or decrypts the encrypted CLI sign-in state. Automatic check-in is off by default and only runs after you enable and save it.',
            '签到需单独配置PAT/Bearer；不会读取加密CLI登录态。自动签到默认关闭，需手动开启并保存后生效。'))),
        error ? h('p', { role: 'alert', className: 'dsh-qdr-checkin-error', 'data-qdr-checkin-error': 'true' }, error) : null,
        notice ? h('p', { role: 'status', className: 'dsh-qdr-checkin-notice', 'data-qdr-checkin-notice': 'true' }, notice) : null,
        h('div', { className: 'dsh-qdr-checkin-card', 'data-qdr-checkin-status': 'true' },
          h('div', { className: 'dsh-qdr-checkin-row' },
            h('span', { className: 'dsh-qdr-checkin-row-label' }, h('span', null, t('Current window', '当前窗口'))),
            h('span', { className: 'dsh-qdr-checkin-row-value' }, status && status.window ? String(status.window) : '—')),
          h('div', { className: 'dsh-qdr-checkin-row' },
            h('span', { className: 'dsh-qdr-checkin-row-label' }, h('span', null, t('Next automatic run', '下次自动签到'))),
            h('span', { className: 'dsh-qdr-checkin-row-value' }, nextRunValue)),
          h('div', { className: 'dsh-qdr-checkin-row' },
            h('span', { className: 'dsh-qdr-checkin-row-label' }, h('span', null, t('Run state', '运行状态'))),
            h('span', { className: 'dsh-qdr-checkin-row-value' }, statusRunning ? t('Checking in…', '签到中…') : t('Idle', '空闲'))),
          h('div', { className: 'dsh-qdr-checkin-row', 'data-qdr-checkin-last': 'true' },
            h('span', { className: 'dsh-qdr-checkin-row-label' },
              h('span', null, t('Last result', '上次结果')),
              latestRun ? h('span', { className: 'dsh-qdr-checkin-hint' }, `${formatLocalTime(latestRun.at)} · ${checkinTriggerLabel(latestRun.trigger)}`) : null),
            latestRun && Array.isArray(latestRun.results) && latestRun.results.length > 0
              ? null
              : h('span', { className: 'dsh-qdr-checkin-row-value' }, latestRun ? t('No account results', '无账号结果') : t('No runs yet', '暂无记录'))),
          latestRun && Array.isArray(latestRun.results) && latestRun.results.length > 0
            ? h('div', { className: 'dsh-qdr-checkin-results' }, ...latestRun.results.map((result, i) => resultNode(result, `${result && result.accountId}-${i}`)))
            : null),
        h('div', { className: 'dsh-qdr-checkin-card', 'data-qdr-checkin-config': 'true' },
          h('div', { className: 'dsh-qdr-checkin-row' },
            h('div', { className: 'dsh-qdr-checkin-row-label' },
              h('span', null, t('Automatic check-in', '自动签到')),
              h('span', { className: 'dsh-qdr-checkin-hint' },
                draftEnabled
                  ? t('On — runs once per window at the time below', '已开启 · 每个窗口到点自动执行一次')
                  : t('Off by default', '默认关闭，手动开启并保存后生效'))),
            h('span', {
              role: 'switch',
              'aria-checked': draftEnabled,
              'aria-label': t('Automatic check-in', '自动签到'),
              tabIndex: status ? 0 : -1,
              'data-qdr-checkin-automatic': 'true',
              'data-disabled': !status || savingConfig ? 'true' : undefined,
              className: 'dsh-qdr-checkin-switch',
              onClick: () => {
                if (!status || savingConfig) return
                setDraftEnabled(!draftEnabled)
                setNotice(null)
              },
              onKeyDown: (event) => {
                if (event.key !== ' ' && event.key !== 'Enter') return
                if (typeof event.preventDefault === 'function') event.preventDefault()
                if (!status || savingConfig) return
                setDraftEnabled(!draftEnabled)
                setNotice(null)
              },
            }, h('span', { className: 'dsh-qdr-checkin-switch-knob', 'aria-hidden': 'true' }))),
          h('div', { className: 'dsh-qdr-checkin-row' },
            h('div', { className: 'dsh-qdr-checkin-row-label' },
              h('span', null, t('Automatic time (UTC+8)', '自动签到时间（UTC+8）')),
              h('span', { className: 'dsh-qdr-checkin-hint' }, t('HH:MM, default 10:05', 'HH:MM，默认 10:05'))),
            h('input', {
              type: 'time',
              className: 'dsh-qdr-checkin-input dsh-qdr-checkin-time',
              value: draftTime,
              placeholder: '10:05',
              'aria-label': t('Automatic check-in time (HH:MM)', '自动签到时间（HH:MM）'),
              'data-qdr-checkin-time': 'true',
              disabled: !status || savingConfig,
              onChange: (event) => {
                setDraftTime(event && event.target ? String(event.target.value ?? '') : '')
                setNotice(null)
              },
            })),
          h('div', { className: 'dsh-qdr-checkin-row' },
            h('span', { className: 'dsh-qdr-checkin-row-label' },
              h('span', { className: 'dsh-qdr-checkin-hint' }, t('The timer only runs while the host is running; saving applies the schedule.', '定时任务只在宿主运行期间执行；保存后生效。'))),
            h('button', {
              type: 'button',
              className: 'dsh-qdr-checkin-btn dsh-qdr-checkin-btn-primary',
              'data-qdr-checkin-save-config': 'true',
              disabled: !status || savingConfig,
              onClick: () => void saveConfig(),
            }, savingConfig ? t('Saving…', '保存中…') : t('Save settings', '保存设置')))),
        h('div', { className: 'dsh-qdr-checkin-card', 'data-qdr-checkin-accounts': 'true' },
          accounts.length === 0
            ? h('div', { className: 'dsh-qdr-checkin-row' },
              h('span', { className: 'dsh-qdr-checkin-hint' }, status ? t('No accounts available for check-in', '暂无可用签到账号') : t('Check-in status unavailable', '签到状态暂不可用')))
            : accounts.map((account, index) => accountCard(account, index))))
    }

    function SettingsCard(props) {
      const cliName = props.cliName || 'qodercn'
      const realm = noticeRealmOf(
        props.realm
        || (props.settingsStore && props.settingsStore.current && props.settingsStore.current.provider),
      )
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
      const [riskDismissed, dismissRiskNotice, restoreRiskNotice] = useNoticeDismissed(realm, 'multi-account')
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
          headerBanner: riskDismissed ? null : h(RiskBanner, { onDismiss: dismissRiskNotice }),
          headerActions: riskDismissed ? h('button', {
            type: 'button',
            className: 'dsh-qdr-notice-restore',
            'data-qdr-risk-restore': 'true',
            'aria-label': t('Show multi-account notice', '显示多账号提醒'),
            onClick: restoreRiskNotice,
          }, t('Show notice', '显示提醒')) : undefined,
          disabled: busy,
          onStatus: (next) => syncStatus(next, false),
        }) : null,
        h(CheckinPanel, { client: props.client, realm }),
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
            inject: () => ({ client, label: instance.label, cliName: instance.cliName, realm: instance.provider, settingsStore }),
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
