;(() => {
/**
 * Browser half of `dsh-llm-dumate`:
 * 1. Settings section (`Settings -> 百度搭子`) with account & gateway status,
 *    one-click Chrome browser sign-in with live progress, verified manual Cookie
 *    import, daily check-in management, model catalog selection & rate display
 *    toggle, and collapsible advanced connection settings.
 * 2. Settings sidebar icon (`settings.section.icon`, id: `dumate`).
 * 3. Models page provider card (`settings.models.provider-card`, key: `llm-dumate`).
 * 4. Compact composer status pill (`conversation.input.right`), shown only when
 *    a `dumate` model is active.
 *
 * Self-contained React UI: imports only `react` (never host internal primitives)
 * and styles exclusively with DSH `--dsw-*` theme tokens.
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-dumate',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const PROVIDER = 'dumate'
    const PACKAGE = 'dsh-llm-dumate'
    const SERVICE = 'dumateProvider'
    const SECTION_ID = 'dumate'
    const STYLE_ID = 'dsh-llm-dumate-style'
    const INLINE_ADD_LIMIT = 8

    function createLocaleBridge(ctx) {
      let current = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
      const listeners = new Set()
      let unsubSvc = null
      const notify = () => {
        for (const fn of listeners) fn()
      }
      const attach = (svc) => {
        if (unsubSvc) { try { unsubSvc() } catch {} unsubSvc = null }
        current = svc
        if (svc && typeof svc.subscribe === 'function') {
          unsubSvc = svc.subscribe(notify)
        }
        notify()
      }
      if (current) attach(current)
      if (typeof ctx.inject === 'function') {
        ctx.inject(['locale'], (scope) => {
          const svc = scope && typeof scope.get === 'function' ? scope.get('locale') : (scope && scope.locale)
          if (svc && svc !== current) attach(svc)
          if (scope && typeof scope.effect === 'function') {
            scope.effect(() => () => {
              if (current === svc) attach(undefined)
            }, 'dsh-llm-dumate: locale sync')
          }
        })
      }
      return {
        getLocale: () => (current && typeof current.getLocale === 'function' ? current.getLocale() : undefined),
        getSnapshot: () => {
          try {
            if (current && typeof current.getSnapshot === 'function') {
              const snap = current.getSnapshot()
              if (snap) return `${snap.active || ''}:${snap.revision || 0}`
            }
          } catch { /* ignore */ }
          return typeof navigator !== 'undefined' ? (navigator.language || '') : ''
        },
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        dispose: () => {
          if (unsubSvc) { try { unsubSvc() } catch {} unsubSvc = null }
          listeners.clear()
        },
      }
    }

    function detectZh(localeBridge) {
      try {
        if (localeBridge && typeof localeBridge.getLocale === 'function') {
          const snap = localeBridge.getLocale()
          if (snap && typeof snap.active === 'string') return /^zh/i.test(snap.active)
        }
      } catch { /* fall back to navigator */ }
      return typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    }

    function createTranslator(localeBridge) {
      return (en, cn) => (detectZh(localeBridge) ? cn : en)
    }

    function useLocaleRevision(localeBridge) {
      const subscribe = React.useCallback((listener) => {
        if (localeBridge && typeof localeBridge.subscribe === 'function') {
          return localeBridge.subscribe(listener)
        }
        return () => {}
      }, [localeBridge])
      const getSnapshot = React.useCallback(() => {
        if (localeBridge && typeof localeBridge.getSnapshot === 'function') {
          return localeBridge.getSnapshot()
        }
        return typeof navigator !== 'undefined' ? (navigator.language || '') : ''
      }, [localeBridge])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    function codec(symbol, parse) {
      return { mode: 'strict', typeSymbol: `${PACKAGE}#${symbol}`, create: () => ({ parse }) }
    }

    const anyObject = (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('Invalid dumate payload')
      }
      return value
    }
    const optionalObject = (value) => (value === undefined || value === null ? undefined : anyObject(value))

    const DESCRIPTORS = [
      { id: `${PACKAGE}#${SERVICE}/status`, service: SERVICE, namespace: SERVICE, method: 'status', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/warmup`, service: SERVICE, namespace: SERVICE, method: 'warmup', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/configure`, service: SERVICE, namespace: SERVICE, method: 'configure', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ConfigureRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/beginLogin`, service: SERVICE, namespace: SERVICE, method: 'beginLogin', invocation: { kind: 'direct' }, parameters: [], result: codec('LoginState', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/loginStatus`, service: SERVICE, namespace: SERVICE, method: 'loginStatus', invocation: { kind: 'direct' }, parameters: [], result: codec('LoginState', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/cancelLogin`, service: SERVICE, namespace: SERVICE, method: 'cancelLogin', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/importCookie`, service: SERVICE, namespace: SERVICE, method: 'importCookie', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ImportCookieRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/logout`, service: SERVICE, namespace: SERVICE, method: 'logout', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/checkin`, service: SERVICE, namespace: SERVICE, method: 'checkin', invocation: { kind: 'direct' }, parameters: [], result: codec('CheckinRun', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/growthPlan`, service: SERVICE, namespace: SERVICE, method: 'growthPlan', invocation: { kind: 'direct' }, parameters: [], result: codec('GrowthPlan', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/runGrowthTasks`, service: SERVICE, namespace: SERVICE, method: 'runGrowthTasks', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('RunGrowthTasksRequest', optionalObject) }], result: codec('GrowthTaskRun', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/drawGrowthPrize`, service: SERVICE, namespace: SERVICE, method: 'drawGrowthPrize', invocation: { kind: 'direct' }, parameters: [], result: codec('GrowthDraw', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/runGrowthAuto`, service: SERVICE, namespace: SERVICE, method: 'runGrowthAuto', invocation: { kind: 'direct' }, parameters: [], result: codec('GrowthAuto', anyObject) },
    ]

    function unwrap(result) {
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok === true && 'value' in result) return result.value
        if (result.ok === false && result.error && typeof result.error === 'object') {
          throw new Error(result.error.message || 'unknown error')
        }
      }
      return result
    }

    function makeClient(scope, isStopped, t) {
      const notReady = () => new Error(t('DuMate service is not ready yet', '百度搭子服务尚未就绪'))
      const call = async (method, ...args) => {
        const deadline = Date.now() + 20_000
        for (;;) {
          if (isStopped()) throw new Error('DuMate client disposed')
          const colon = scope.get(`remote:${SERVICE}`)
          const legacy = scope.get(`remote.${SERVICE}`)
          const service = colon && typeof colon[method] === 'function' ? colon : (legacy ?? colon)
          if (service && typeof service[method] === 'function') return unwrap(await service[method](...args))
          if (service) throw notReady()
          if (Date.now() >= deadline) throw notReady()
          await new Promise((resolve) => setTimeout(resolve, 350))
        }
      }
      return {
        status: () => call('status'),
        warmup: () => call('warmup'),
        configure: (patch) => call('configure', patch),
        beginLogin: () => call('beginLogin'),
        loginStatus: () => call('loginStatus'),
        cancelLogin: () => call('cancelLogin'),
        importCookie: (cookie) => call('importCookie', { cookie }),
        logout: () => call('logout'),
        checkin: () => call('checkin'),
        growthPlan: () => call('growthPlan'),
        runGrowthTasks: (request) => call('runGrowthTasks', request ?? {}),
        drawGrowthPrize: () => call('drawGrowthPrize'),
        runGrowthAuto: () => call('runGrowthAuto'),
      }
    }

    function openSettingsSection(slots, sectionId) {
      try {
        if (slots && typeof slots.entries === 'function') {
          const entries = slots.entries('sidebar.settings')
          const entry = Array.isArray(entries) ? entries[0] : null
          const instance = entry && entry.store && typeof entry.store.create === 'function' ? entry.store.create() : null
          if (instance && instance.actions && typeof instance.actions.openSection === 'function') {
            instance.actions.openSection(sectionId)
            return true
          }
          if (instance && instance.actions && typeof instance.actions.open === 'function') {
            instance.actions.open()
            return true
          }
        }
      } catch { /* fallback below */ }
      try {
        const doc = typeof document === 'undefined' ? undefined : document
        if (doc && typeof doc.querySelector === 'function') {
          const btn = doc.querySelector('[data-settings-launcher], button[aria-label="Settings"], button[aria-label="设置"]')
          if (btn && typeof btn.click === 'function') {
            btn.click()
            return true
          }
        }
      } catch { /* non-DOM test environment */ }
      return false
    }

    const numFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
    const formatNumber = (value) => (Number.isFinite(value) ? numFormatter.format(value) : '—')

    function formatLocalTime(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return '—'
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function formatClockTime(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function formatContextSize(tokens) {
      if (!Number.isFinite(tokens) || tokens <= 0) return ''
      if (tokens >= 1_000_000) return '1M'
      if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
      return String(tokens)
    }

    function formatExpiryDay(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    }

    function thinkingChipInfo(model, t) {
      if (!model || !model.reasoning) return null
      const efforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : []
      if (model.reasoningMode === 'always') {
        return {
          label: t('Always think', '深度思考'),
          title: efforts.length > 0 ? t(`Thinking levels: ${efforts.join(' / ')}`, `支持思考档位：${efforts.join(' / ')}`) : undefined,
        }
      }
      if (efforts.length > 2) {
        return {
          label: t(`Think · ${efforts.length}`, `思考·${efforts.length}档`),
          title: t(`Thinking levels: ${efforts.join(' / ')}`, `支持思考档位：${efforts.join(' / ')}`),
        }
      }
      return {
        label: t('Think', '思考'),
        title: efforts.length > 0 ? t(`Thinking switch: ${efforts.join(' / ')}`, `思考开关：${efforts.join(' / ')}`) : undefined,
      }
    }

    function renderModelChips(model, t) {
      const think = thinkingChipInfo(model, t)
      const ctxLabel = formatContextSize(model.contextWindow)
      const backendTitle = model.realBackend
        ? t(`Request id stays ${model.id}. Live backend: ${model.realBackend}`, `请求仍用 ${model.id} · 当前实跑 ${model.realBackend}`)
        : undefined
      const rate = model.pointsPer1kOut
      const rateClass = !Number.isFinite(rate)
        ? 'dsh-dm-chip'
        : rate >= 10
          ? 'dsh-dm-chip dsh-dm-chip-err'
          : rate >= 1.5
            ? 'dsh-dm-chip dsh-dm-chip-warn'
            : 'dsh-dm-chip dsh-dm-chip-ok'
      const rateText = Number.isFinite(rate)
        ? (rate >= 10 ? `${rate} pt/k · ${t('High', '高耗')}` : `${rate} pt/k`)
        : ''
      const rateTitleParts = []
      if (Number.isFinite(model.pointsPer1kIn)) rateTitleParts.push(t(`In ${model.pointsPer1kIn}`, `输入 ${model.pointsPer1kIn}`))
      if (Number.isFinite(rate)) rateTitleParts.push(t(`Out ${rate} pt/k`, `输出 ${rate} pt/k`))
      if (model.realBackend) rateTitleParts.push(t(`Backend ${model.realBackend}`, `实跑 ${model.realBackend}`))
      const rateTitle = rateTitleParts.length > 0 ? rateTitleParts.join(' · ') : undefined
      return h('span', { className: 'dsh-dm-model-tags' },
        model.supportsImage ? h('span', { className: 'dsh-dm-chip' }, t('Vision', '视觉')) : null,
        think ? h('span', { className: 'dsh-dm-chip', title: think.title }, think.label) : null,
        model.realBackend
          ? h('span', { className: 'dsh-dm-chip', title: backendTitle }, t('Auto tier', '自动档'))
          : null,
        ctxLabel ? h('span', { className: 'dsh-dm-chip', title: t(`Context ${ctxLabel} / Output ${formatContextSize(model.maxTokens)}`, `上下文 ${ctxLabel} / 最大输出 ${formatContextSize(model.maxTokens)}`) }, ctxLabel) : null,
        rateText ? h('span', { className: rateClass, title: rateTitle }, rateText) : null)
    }

    function useStore(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    function PortalOverlay(props) {
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null
      if (typeof Portal === 'function') return h(Portal, null, props.children)
      return props.children
    }

    // ── Inline SVG icons (16x16 currentColor, generous optical clearance) ──

    function DuMateNavIcon(props) {
      const size = props && Number.isFinite(props.size) ? props.size : 16
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        'aria-hidden': 'true',
        style: { flexShrink: 0, display: 'block' },
      },
        h('rect', {
          x: 3.5, y: 4.5, width: 9.5, height: 9.5, rx: 3.5,
          stroke: 'currentColor', 'stroke-width': 1.65,
        }),
        h('rect', {
          x: 11, y: 10, width: 9.5, height: 9.5, rx: 3.5,
          stroke: 'currentColor', 'stroke-width': 1.65,
        }),
        h('circle', { cx: 7.2, cy: 8.2, r: 1.15, fill: 'currentColor' }),
        h('circle', { cx: 16.8, cy: 15.8, r: 1.15, fill: 'currentColor' }))
    }

    const refreshIcon = () => h('svg', {
      viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M20 11a8 8 0 1 0-2.4 5.7M20 5v6h-6',
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const closeIcon = () => h('svg', {
      viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M6 6l12 12M18 6L6 18',
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round',
    }))

    const plusIcon = () => h('svg', {
      viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M12 5v14M5 12h14',
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round',
    }))

    const chevronIcon = (open) => h('svg', {
      className: 'dsh-dm-chevron',
      viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true',
      style: open ? { transform: 'rotate(90deg)' } : undefined,
    }, h('path', {
      d: 'M9 6l6 6-6 6',
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    // ── Styles (100% DSH theme tokens, prefixed `.dsh-dm-*`) ──────────────

    const CSS = [
      '.dsh-dm-root{box-sizing:border-box;max-width:680px;display:flex;flex-direction:column;gap:20px;padding:4px 0 20px;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-header{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dsh-dm-header-title{display:flex;align-items:center;gap:8px;min-width:0}',
      '.dsh-dm-header h3{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-section{display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.dsh-dm-section-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 2px;min-height:28px}',
      '.dsh-dm-section-title{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-section-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-dm-desc{margin:-2px 2px 2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-card{display:flex;flex-direction:column;padding:4px 14px;border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1))}',
      '.dsh-dm-card > * + *{border-top:0.5px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-row{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:48px;padding:10px 0;min-width:0}',
      '.dsh-dm-row-compact{min-height:36px;padding:6px 0}',
      '.dsh-dm-row-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}',
      '.dsh-dm-row-label{font-size:13.5px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-row-sub{font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-dm-row-right{display:flex;align-items:center;gap:8px;flex:0 0 auto}',
      '.dsh-dm-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:400;cursor:pointer;white-space:nowrap;transition:background 120ms ease,opacity 120ms ease}',
      '@media(hover:hover){.dsh-dm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dm-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.dsh-dm-btn:disabled{opacity:.42;cursor:default}',
      '.dsh-dm-btn-sm{height:26px;padding:0 9px;font-size:12px}',
      '.dsh-dm-btn-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-label-primary));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base));font-weight:500}',
      '@media(hover:hover){.dsh-dm-btn-primary:hover:not(:disabled){opacity:.88;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-label-primary))}}',
      '.dsh-dm-btn-ghost{border-color:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent)}',
      '@media(hover:hover){.dsh-dm-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}}',
      '.dsh-dm-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 0}',
      '.dsh-dm-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;corner-shape:round;font-size:11.5px;line-height:18px;font-weight:500;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dsh-dm-badge-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.dsh-dm-badge-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-dm-badge-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.dsh-dm-badge-brand{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}',
      '.dsh-dm-dot{width:7px;height:7px;border-radius:999px;corner-shape:round;display:inline-block;flex-shrink:0}',
      '.dsh-dm-switch{position:relative;display:inline-flex;align-items:center;width:38px;height:22px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l2);cursor:pointer;transition:background 150ms ease;flex-shrink:0}',
      '.dsh-dm-switch[aria-checked="true"]{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-label-primary))}',
      '.dsh-dm-switch:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.dsh-dm-switch:disabled{opacity:.45;cursor:default}',
      '.dsh-dm-switch-thumb{width:18px;height:18px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-switch-thumb,var(--dsw-alias-bg-base));transition:transform 150ms ease,background 150ms ease;transform:translateX(0)}',
      '.dsh-dm-switch[aria-checked="true"] .dsh-dm-switch-thumb{transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base))}',
      '.dsh-dm-metric{font-size:15px;font-weight:500;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.dsh-dm-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-dm-box{display:flex;flex-direction:column;gap:10px;margin:4px 0 10px;padding:12px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-module-platform);border:0.5px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-input{box-sizing:border-box;width:100%;height:34px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none}',
      '.dsh-dm-input:focus-visible{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}',
      '.dsh-dm-progress{position:relative;height:4px;width:100%;border-radius:999px;corner-shape:round;overflow:hidden;background:var(--dsw-alias-border-l1)}',
      '.dsh-dm-progress-bar{position:absolute;inset:0;width:42%;border-radius:999px;corner-shape:round;background:var(--dsw-alias-state-business-primary);animation:dsh-dm-indet 1.3s ease-in-out infinite}',
      '@keyframes dsh-dm-indet{0%{transform:translateX(-110%)}100%{transform:translateX(260%)}}',
      '@media(prefers-reduced-motion:reduce){.dsh-dm-progress-bar{animation:none;width:100%;opacity:.55}}',
      '.dsh-dm-banner{padding:8px 11px;margin:2px 0 8px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:17px}',
      '.dsh-dm-banner-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.dsh-dm-banner-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.dsh-dm-banner-info{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}',
      '.dsh-dm-models-list{display:flex;flex-direction:column;padding:2px 6px;border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));max-height:300px;overflow-y:auto}',
      '.dsh-dm-model-row{display:flex;align-items:center;gap:8px;min-height:38px;padding:4px 6px 4px 10px;min-width:0}',
      '.dsh-dm-model-row + .dsh-dm-model-row,.dsh-dm-model-footer{border-top:0.5px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-model-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:var(--dsw-alias-label-primary);white-space:nowrap;flex-shrink:0}',
      '.dsh-dm-model-label{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1 1 auto}',
      '.dsh-dm-model-tags{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}',
      '.dsh-dm-chip{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:var(--dsw-radius-xs,4px);font-size:11px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dsh-dm-chip-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.dsh-dm-chip-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.dsh-dm-chip-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);font-weight:500}',
      '.dsh-dm-remove{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;flex:0 0 26px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);opacity:.65;cursor:pointer;transition:background 120ms ease,color 120ms ease,opacity 120ms ease}',
      '@media(hover:hover){.dsh-dm-remove:hover:not(:disabled){opacity:1;color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover-danger,color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent))}}',
      '.dsh-dm-remove:focus-visible{outline:none;opacity:1;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.dsh-dm-remove:disabled{opacity:.2;cursor:default}',
      '.dsh-dm-model-footer{display:flex;flex-direction:column;padding:3px 0}',
      '.dsh-dm-add-trigger{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:4px 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-state-business-primary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;text-align:left}',
      '@media(hover:hover){.dsh-dm-add-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dm-add-drawer{display:flex;flex-direction:column;margin:2px 4px 4px;padding:4px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-module-platform)}',
      '.dsh-dm-add-option{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;text-align:left}',
      '@media(hover:hover){.dsh-dm-add-option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dm-accordion-btn{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;min-height:44px;padding:8px 0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left}',
      '.dsh-dm-chevron{color:var(--dsw-alias-label-secondary);transition:transform 140ms ease;flex-shrink:0}',
      '.dsh-dm-field{display:flex;flex-direction:column;gap:6px;padding:10px 0}',
      '.dsh-dm-adv-body > * + *{border-top:0.5px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-field-row{display:flex;align-items:center;gap:6px}',
      '.dsh-dm-modal-backdrop{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.42));backdrop-filter:var(--dsw-mask-blur,none);-webkit-backdrop-filter:var(--dsw-mask-blur,none)}',
      '.dsh-dm-modal{--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-sizing:border-box;width:min(540px,100%);max-height:min(640px,86vh);display:flex;flex-direction:column;gap:12px;padding:18px 20px;border:0;border-radius:var(--dsw-radius-panel,28px);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent)}',
      '.dsh-dm-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dsh-dm-modal-title{margin:0;font-size:15px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-dm-modal-toolbar{display:flex;align-items:center;gap:8px}',
      '.dsh-dm-modal-list{list-style:none;margin:0;padding:2px 0;overflow-y:auto;flex:1 1 auto;display:flex;flex-direction:column;gap:2px;max-height:46vh}',
      '.dsh-dm-modal-item{display:flex;align-items:center;border-radius:var(--dsw-radius-sm,8px)}',
      '@media(hover:hover){.dsh-dm-modal-item:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dm-modal-label{display:flex;align-items:center;gap:8px;width:100%;padding:7px 8px;cursor:pointer;min-width:0;box-sizing:border-box;font-size:13px}',
      '.dsh-dm-modal-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px}',
      '.dsh-dm-pill-wrap{position:relative;display:inline-flex;align-items:center}',
      '.dsh-dm-pill-btn{display:inline-flex;align-items:center;gap:6px;flex:none;padding:2px 8px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:20px;white-space:nowrap;cursor:pointer}',
      '.dsh-dm-pill-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '@media(hover:hover){.dsh-dm-pill-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-dm-popover{--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-sizing:border-box;width:min(308px,calc(100vw - 24px));max-height:min(420px,calc(100vh - 24px));overflow-y:auto;padding:12px 14px;border:0;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-2));backdrop-filter:var(--dsw-menu-backdrop-filter,none);-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,none);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:1.5}',
      '.dsh-dm-pop-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0;min-width:0}',
      '.dsh-dm-pop-row + .dsh-dm-pop-row{border-top:0.5px solid var(--dsw-alias-border-l1)}',
      '.dsh-dm-task-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-dm-task-group{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0 4px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
    ].join('\n')

    function ensureStyles() {
      const doc = typeof document === 'undefined' ? undefined : document
      if (!doc || !doc.createElement || !doc.head || !doc.head.appendChild) return () => {}
      let style = doc.getElementById ? doc.getElementById(STYLE_ID) : null
      if (!style) {
        style = doc.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        style.__dshRefs = 1
        doc.head.appendChild(style)
      } else {
        style.textContent = CSS
        style.__dshRefs = (Number(style.__dshRefs) || 0) + 1
      }
      let removed = false
      return () => {
        if (removed) return
        removed = true
        const remaining = (Number(style.__dshRefs) || 1) - 1
        style.__dshRefs = remaining
        if (remaining <= 0) {
          if (typeof style.remove === 'function') style.remove()
          else if (style.parentNode) style.parentNode.removeChild(style)
        }
      }
    }

    // ── Reusable controls ─────────────────────────────────────────────────

    function Switch(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked === true,
        'aria-label': props.ariaLabel,
        className: 'dsh-dm-switch',
        disabled: props.disabled === true,
        onClick: () => {
          if (props.disabled !== true && typeof props.onChange === 'function') {
            props.onChange(!(props.checked === true))
          }
        },
      }, h('span', { className: 'dsh-dm-switch-thumb' }))
    }

    function stateMeta(status, t) {
      const st = status ? status.state : 'signed-out'
      if (st === 'ready') {
        return { label: t('Connected', '已连接'), dot: 'var(--dsw-alias-state-success-primary)', badge: 'dsh-dm-badge dsh-dm-badge-ok' }
      }
      if (st === 'expired') {
        return { label: t('Session expired', '登录已过期'), dot: 'var(--dsw-alias-state-error-primary)', badge: 'dsh-dm-badge dsh-dm-badge-err' }
      }
      if (st === 'error') {
        return { label: t('Error', '异常'), dot: 'var(--dsw-alias-state-error-primary)', badge: 'dsh-dm-badge dsh-dm-badge-err' }
      }
      return { label: t('Not signed in', '未登录'), dot: 'var(--dsw-alias-state-idle-primary)', badge: 'dsh-dm-badge' }
    }

    function sourceLabel(source, t) {
      return ({
        browser: t('Browser login (0600 local session)', '浏览器登录（本地 0600 凭证）'),
        desktop: t('Desktop app (read-only)', '桌面端登录态（只读）'),
        manual: t('Manual cookie (profile config)', '手动 Cookie（配置文件）'),
        env: t('Environment variable (DUMATE_COOKIE)', '环境变量 DUMATE_COOKIE'),
        none: t('No Baidu session configured yet', '尚未配置百度账号登录态'),
      }[source] || t('Not signed in', '未登录'))
    }

    // ── Model selection (Settings section + Models provider-card) ─────────

    function ModelPickerModal(props) {
      const { open, onClose, models, checkedIds, onApply, busy, error, useDocumentPortal, t } = props
      const [query, setQuery] = React.useState('')
      const [draft, setDraft] = React.useState([])
      const inputRef = React.useRef(null)
      const dialogRef = React.useRef(null)
      const prevFocusRef = React.useRef(null)

      React.useEffect(() => {
        if (!open) return undefined
        setQuery('')
        setDraft(checkedIds.slice())
        const doc = typeof document === 'undefined' ? undefined : document
        prevFocusRef.current = doc && doc.activeElement ? doc.activeElement : null
        if (inputRef.current && typeof inputRef.current.focus === 'function') {
          inputRef.current.focus()
        }
        if (!doc || typeof doc.addEventListener !== 'function') return undefined
        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation()
            onClose()
            return
          }
          if (e.key === 'Tab' && dialogRef.current && typeof dialogRef.current.querySelectorAll === 'function') {
            const focusables = Array.from(dialogRef.current.querySelectorAll(
              'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ))
            if (focusables.length === 0) return
            const first = focusables[0]
            const last = focusables[focusables.length - 1]
            if (e.shiftKey && doc.activeElement === first) {
              e.preventDefault()
              last.focus()
            } else if (!e.shiftKey && doc.activeElement === last) {
              e.preventDefault()
              first.focus()
            }
          }
        }
        doc.addEventListener('keydown', onKeyDown, true)
        return () => {
          doc.removeEventListener('keydown', onKeyDown, true)
          if (prevFocusRef.current && typeof prevFocusRef.current.focus === 'function') {
            prevFocusRef.current.focus()
          }
        }
      }, [open])

      if (!open) return null

      const q = query.trim().toLowerCase()
      const visible = models.filter((m) => (
        q.length === 0
        || m.id.toLowerCase().indexOf(q) >= 0
        || (m.rawLabel && m.rawLabel.toLowerCase().indexOf(q) >= 0)
        || (m.name && m.name.toLowerCase().indexOf(q) >= 0)
      ))
      const allVisiblePicked = visible.length > 0 && visible.every((m) => draft.indexOf(m.id) >= 0)

      const toggleOne = (id) => {
        setDraft((prev) => (prev.indexOf(id) >= 0 ? prev.filter((x) => x !== id) : prev.concat([id])))
      }

      const toggleVisible = () => {
        setDraft((prev) => {
          if (allVisiblePicked) {
            const visibleIds = visible.map((m) => m.id)
            return prev.filter((id) => visibleIds.indexOf(id) < 0)
          }
          const next = prev.slice()
          for (const m of visible) {
            if (next.indexOf(m.id) < 0) next.push(m.id)
          }
          return next
        })
      }

      const submit = () => {
        if (draft.length === 0 || busy) return
        const ordered = models.filter((m) => draft.indexOf(m.id) >= 0).map((m) => m.id)
        onApply(ordered.length >= models.length ? [] : ordered)
      }

      return h(PortalOverlay, { useDocumentPortal },
        h('div', {
          className: 'dsh-dm-modal-backdrop',
          onClick: (e) => { if (e.target === e.currentTarget && !busy) onClose() },
        },
          h('div', {
            ref: dialogRef,
            className: 'dsh-dm-modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('Select DuMate models', '选择百度搭子模型'),
          },
            h('div', { className: 'dsh-dm-modal-head' },
              h('h4', { className: 'dsh-dm-modal-title' }, t('Select models', '选择模型')),
              h('button', {
                type: 'button',
                className: 'dsh-dm-remove',
                'aria-label': t('Close', '关闭'),
                disabled: busy === true,
                onClick: onClose,
              }, closeIcon())),
            h('div', { className: 'dsh-dm-desc', style: { margin: 0 } },
              t('Checked models appear in the conversation model picker, ordered from lowest to highest measured output rate.', '勾选的模型将展示在对话模型选择器中，默认按输出积分费率从低到高排序。')),
            h('div', { className: 'dsh-dm-modal-toolbar' },
              h('input', {
                ref: inputRef,
                type: 'search',
                className: 'dsh-dm-input',
                placeholder: t('Search by model id or name', '搜索模型 ID 或名称'),
                'aria-label': t('Search models', '搜索模型'),
                value: query,
                onChange: (e) => setQuery(e.target.value),
              }),
              h('button', {
                type: 'button',
                className: 'dsh-dm-btn dsh-dm-btn-ghost',
                disabled: visible.length === 0 || busy === true,
                onClick: toggleVisible,
              }, allVisiblePicked ? t('Deselect all', '取消全选') : t('Select all', '全选'))),
            visible.length === 0
              ? h('div', { className: 'dsh-dm-desc', role: 'status', style: { padding: '12px 2px' } }, t('No matching models.', '没有匹配的模型'))
              : h('ul', { className: 'dsh-dm-modal-list' }, ...visible.map((m) =>
                h('li', { key: m.id, className: 'dsh-dm-modal-item' },
                  h('label', { className: 'dsh-dm-modal-label' },
                    h('input', {
                      type: 'checkbox',
                      checked: draft.indexOf(m.id) >= 0,
                      disabled: busy === true,
                      'aria-label': m.id,
                      onChange: () => toggleOne(m.id),
                    }),
                    h('code', { className: 'dsh-dm-model-id' }, m.id),
                    h('span', { className: 'dsh-dm-model-label' }, m.rawLabel && m.rawLabel !== m.id ? m.rawLabel : ''),
                    renderModelChips(m, t))))),
            error ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err', style: { margin: 0 } }, error) : null,
            h('div', { className: 'dsh-dm-modal-foot' },
              h('button', { type: 'button', className: 'dsh-dm-btn', disabled: busy === true, onClick: onClose }, t('Cancel', '取消')),
              h('button', {
                type: 'button',
                className: 'dsh-dm-btn dsh-dm-btn-primary',
                disabled: draft.length === 0 || busy === true,
                title: draft.length === 0 ? t('Keep at least one model checked', '请至少保留一个模型') : undefined,
                onClick: submit,
              }, busy ? t('Saving…', '保存中…') : t('Update list', '更新列表'))))))
    }

    function ModelSelectionSection(props) {
      const { client, getLocale, externalStatus, onStatus, disabled, showRateControl, onOpenSettings, useDocumentPortal } = props
      useLocaleRevision(getLocale)
      const t = createTranslator(getLocale)

      // On the Models settings page (`settings.models.provider-card`), stay collapsed until Edit is opened.
      const onModelsPage = props.provider !== undefined
      const collapsedOnModelsPage = onModelsPage && props.open === false
      const [localStatus, setLocalStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [modalOpen, setModalOpen] = React.useState(false)
      const [addingInline, setAddingInline] = React.useState(false)

      const status = externalStatus !== undefined ? externalStatus : localStatus

      React.useEffect(() => {
        if (externalStatus !== undefined || collapsedOnModelsPage) return undefined
        let alive = true
        setBusy(true)
        void client.status().then((next) => {
          if (alive) { setLocalStatus(next); setError(null) }
        }, (e) => {
          if (alive) setError(e instanceof Error ? e.message : String(e))
        }).finally(() => {
          if (alive) setBusy(false)
        })
        return () => { alive = false }
      }, [externalStatus, collapsedOnModelsPage, client])

      if (collapsedOnModelsPage) return null

      const models = status && Array.isArray(status.availableModels) ? status.availableModels : []
      const enabledModels = models.filter((m) => m.enabled !== false)
      const enabledIds = enabledModels.map((m) => m.id)
      const unpicked = models.filter((m) => m.enabled === false)
      const customized = models.length > 0 && enabledModels.length < models.length
      const isBusy = busy || disabled === true

      const patchModels = async (nextIds) => {
        setBusy(true)
        setError(null)
        try {
          const next = await client.configure({ enabledModelIds: nextIds })
          setLocalStatus(next)
          if (typeof onStatus === 'function') onStatus(next)
          return next
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
          return null
        } finally {
          setBusy(false)
        }
      }

      const removeOne = async (id) => {
        const nextIds = enabledIds.filter((item) => item !== id)
        if (nextIds.length === 0) return
        await patchModels(nextIds)
      }

      const addOne = async (id) => {
        const nextSet = enabledIds.concat([id])
        const ordered = models.filter((m) => nextSet.indexOf(m.id) >= 0).map((m) => m.id)
        const next = await patchModels(ordered.length >= models.length ? [] : ordered)
        if (next !== null && ordered.length >= models.length) setAddingInline(false)
      }

      const toggleShowRate = async (nextVal) => {
        setBusy(true)
        setError(null)
        try {
          const next = await client.configure({ showRateInModelName: nextVal })
          setLocalStatus(next)
          if (typeof onStatus === 'function') onStatus(next)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const syncCatalog = async () => {
        setBusy(true)
        setError(null)
        try {
          const next = await client.warmup()
          setLocalStatus(next)
          if (typeof onStatus === 'function') onStatus(next)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const summary = models.length === 0
        ? t('No models', '暂无模型')
        : customized
          ? t(`${enabledModels.length} of ${models.length} models`, `已选 ${enabledModels.length} / ${models.length} 个模型`)
          : t(`All ${models.length} models`, `全部 ${models.length} 个模型`)

      const catalogNote = status && status.catalogSource === 'gateway-live'
        ? (status.catalogSyncedAt
          ? t(`Catalog source: Live gateway (/v1/models, synced ${formatClockTime(status.catalogSyncedAt)})`, `目录来源：搭子网关实时同步（/v1/models · ${formatClockTime(status.catalogSyncedAt)}）`)
          : t('Catalog source: Live gateway (/v1/models)', '目录来源：搭子网关实时同步（/v1/models）'))
        : status && status.catalogSource === 'desktop-opencode'
          ? t('Catalog source: Desktop opencode.json', '目录来源：桌面端 opencode.json')
          : t('Catalog source: Built-in low-rate-first roster', '目录来源：内置低费率优先名单')

      return h('div', { className: 'dsh-dm-section' },
        h('div', { className: 'dsh-dm-section-head' },
          h('span', { className: 'dsh-dm-section-title' }, t('Exposed models', '对外可用模型')),
          h('span', { className: customized ? 'dsh-dm-badge dsh-dm-badge-brand' : 'dsh-dm-badge' }, summary),
          h('span', { className: 'dsh-dm-section-actions' },
            onModelsPage && typeof onOpenSettings === 'function'
              ? h('button', {
                type: 'button',
                className: 'dsh-dm-btn dsh-dm-btn-sm dsh-dm-btn-ghost',
                onClick: onOpenSettings,
              }, t('DuMate settings', '前往「百度搭子」设置登录与签到'))
              : null,
            customized
              ? h('button', {
                type: 'button',
                className: 'dsh-dm-btn dsh-dm-btn-sm dsh-dm-btn-ghost',
                disabled: isBusy,
                onClick: () => { setAddingInline(false); void patchModels([]) },
              }, t('Restore defaults', '恢复默认'))
              : null,
            status && status.signedIn
              ? h('button', {
                type: 'button',
                className: 'dsh-dm-btn dsh-dm-btn-sm',
                disabled: isBusy,
                onClick: () => void syncCatalog(),
              }, t('Sync catalog', '同步目录'))
              : null,
            h('button', {
              type: 'button',
              className: 'dsh-dm-btn dsh-dm-btn-sm',
              disabled: isBusy || models.length === 0,
              onClick: () => { setError(null); setModalOpen(true) },
            }, t('Select models', '选择模型')))),
        h('p', { className: 'dsh-dm-desc' },
          `${t('Controls which DuMate models appear in the conversation picker.', '控制对话模型菜单中展示的百度搭子模型。')} ${catalogNote}`),
        showRateControl && status
          ? h('div', { className: 'dsh-dm-card' },
            h('div', { className: 'dsh-dm-row' },
              h('div', { className: 'dsh-dm-row-main' },
                h('span', { className: 'dsh-dm-row-label' }, t('Show rate in model name', '模型名显示费率 (pt/k)')),
                h('span', { className: 'dsh-dm-row-sub' }, t('Append measured output points per 1k tokens beside model names', '在模型名称后附带实测输出积分费率（如 0.042pt/k）'))),
              h('div', { className: 'dsh-dm-row-right' },
                h(Switch, {
                  checked: status.showRateInModelName !== false,
                  disabled: isBusy,
                  ariaLabel: t('Show rate in model name', '模型名显示费率'),
                  onChange: (nextVal) => void toggleShowRate(nextVal),
                }))))
          : null,
        models.length > 0
          ? h('div', { className: 'dsh-dm-models-list' },
            ...enabledModels.map((m) => h('div', { key: m.id, className: 'dsh-dm-model-row' },
              h('code', { className: 'dsh-dm-model-id' }, m.id),
              h('span', { className: 'dsh-dm-model-label' }, m.rawLabel && m.rawLabel !== m.id ? m.rawLabel : ''),
              renderModelChips(m, t),
              h('button', {
                type: 'button',
                className: 'dsh-dm-remove',
                'aria-label': t(`Remove ${m.id}`, `移除 ${m.id}`),
                title: enabledModels.length <= 1
                  ? t('Keep at least one model enabled', '请至少保留一个启用的模型')
                  : t(`Remove ${m.id}`, `移除 ${m.id}`),
                disabled: isBusy || enabledModels.length <= 1,
                onClick: () => void removeOne(m.id),
              }, closeIcon()))),
            unpicked.length > 0
              ? h('div', { className: 'dsh-dm-model-footer' },
                h('button', {
                  type: 'button',
                  className: 'dsh-dm-add-trigger',
                  disabled: isBusy,
                  onClick: () => {
                    if (unpicked.length <= INLINE_ADD_LIMIT) setAddingInline(!addingInline)
                    else { setError(null); setModalOpen(true) }
                  },
                },
                  plusIcon(),
                  unpicked.length <= INLINE_ADD_LIMIT && addingInline
                    ? t('Hide available models', '收起可添加模型')
                    : t(`Add model (${unpicked.length} available)`, `添加模型（还有 ${unpicked.length} 个可选）`)),
                addingInline && unpicked.length <= INLINE_ADD_LIMIT
                  ? h('div', { className: 'dsh-dm-add-drawer' },
                    ...unpicked.map((m) => h('button', {
                      key: m.id,
                      type: 'button',
                      className: 'dsh-dm-add-option',
                      disabled: isBusy,
                      onClick: () => void addOne(m.id),
                    },
                      plusIcon(),
                      h('code', { className: 'dsh-dm-model-id' }, m.id),
                      h('span', { className: 'dsh-dm-model-label' }, m.rawLabel && m.rawLabel !== m.id ? m.rawLabel : ''),
                      renderModelChips(m, t))))
                  : null)
              : null)
          : null,
        error && !modalOpen ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err' }, error) : null,
        h(ModelPickerModal, {
          open: modalOpen,
          onClose: () => { setModalOpen(false); setError(null) },
          models,
          checkedIds: enabledIds,
          busy: isBusy,
          error,
          useDocumentPortal,
          t,
          onApply: async (nextIds) => {
            const res = await patchModels(nextIds)
            if (res !== null) setModalOpen(false)
          },
        }))
    }

    // ── Composer Status Pill (`conversation.input.right`) ─────────────────

    function StatusPill(props) {
      const { store, client, getLocale, onOpenSettings, useDocumentPortal } = props
      useLocaleRevision(getLocale)
      const t = createTranslator(getLocale)
      const dirState = useStore(store)
      const selection = dirState && dirState.current
      const active = !!selection && selection.provider === PROVIDER
      const rootRef = React.useRef(null)
      const popoverRef = React.useRef(null)
      const [status, setStatus] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [popStyle, setPopStyle] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')

      const refresh = React.useCallback(async (warm) => {
        setBusy(true)
        try {
          const next = warm ? await client.warmup() : await client.status()
          setStatus(next)
          setNote('')
          return next
        } catch (e) {
          setNote(e instanceof Error ? e.message : String(e))
          return null
        } finally {
          setBusy(false)
        }
      }, [client])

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
        const popW = Math.min(308, Math.max(220, vw - 24))
        const left = Math.max(12, Math.min(rect.right - popW, vw - popW - 12))
        const placeBelow = rect.top < 240 && (vh - rect.bottom) > rect.top
        if (placeBelow) {
          setPopStyle({ position: 'fixed', left, top: Math.min(rect.bottom + 8, vh - 40), zIndex: 1100 })
        } else {
          setPopStyle({ position: 'fixed', left, bottom: Math.max(12, vh - rect.top + 8), zIndex: 1100 })
        }
      }, [])

      React.useEffect(() => {
        if (!active) { setOpen(false); return undefined }
        let alive = true
        void refresh(false).then((snap) => {
          if (alive && snap && snap.signedIn && !snap.checkedAt) {
            void refresh(true)
          }
        })
        const timer = setInterval(() => { void refresh(false) }, 30_000)
        return () => { alive = false; clearInterval(timer) }
      }, [active, refresh])

      React.useEffect(() => {
        if (!open) return undefined
        computePosition()
        const doc = typeof document === 'undefined' ? undefined : document
        const win = typeof window === 'undefined' ? undefined : window
        const onPointerDown = (e) => {
          const root = rootRef.current
          const pop = popoverRef.current
          const inRoot = root && (typeof root.contains === 'function' ? root.contains(e.target) : root === e.target)
          const inPop = pop && (typeof pop.contains === 'function' ? pop.contains(e.target) : pop === e.target)
          if (!inRoot && !inPop) setOpen(false)
        }
        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            setOpen(false)
          }
        }
        const onResize = () => computePosition()
        if (doc && typeof doc.addEventListener === 'function') {
          doc.addEventListener('pointerdown', onPointerDown)
          doc.addEventListener('keydown', onKeyDown, true)
        }
        if (win && typeof win.addEventListener === 'function') {
          win.addEventListener('resize', onResize)
          win.addEventListener('scroll', onResize, true)
        }
        return () => {
          if (doc && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('pointerdown', onPointerDown)
            doc.removeEventListener('keydown', onKeyDown, true)
          }
          if (win && typeof win.removeEventListener === 'function') {
            win.removeEventListener('resize', onResize)
            win.removeEventListener('scroll', onResize, true)
          }
        }
      }, [open, computePosition])

      if (!active) return null

      const meta = stateMeta(status, t)
      const availPoints = status && status.points && Number.isFinite(status.points.available) ? status.points.available : null
      const summaryText = !status
        ? '…'
        : !status.signedIn
          ? t('Sign in', '未登录')
          : status.state === 'expired' || status.state === 'error'
            ? '!'
            : availPoints !== null
              ? `${formatNumber(availPoints)} ${t('pts', '积分')}`
              : (status.accountName || t('Ready', '已连接'))

      const activeModel = status && Array.isArray(status.availableModels) && selection
        ? status.availableModels.find((m) => m.id === selection.model)
        : null

      const runQuickCheckin = async () => {
        setBusy(true)
        try {
          const res = await client.checkin()
          if (res && res.status) setStatus(res.status)
          setNote((res && res.message) || '')
        } catch (e) {
          setNote(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const title = t(`DuMate: ${summaryText}`, `百度搭子：${summaryText}`)

      return h('span', { ref: rootRef, className: 'dsh-dm-pill-wrap' },
        h('button', {
          type: 'button',
          className: 'dsh-dm-pill-btn',
          title,
          'aria-label': title,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          onClick: () => {
            const nextOpen = !open
            setOpen(nextOpen)
            if (nextOpen) void refresh(true)
          },
        },
          h('span', { className: 'dsh-dm-dot', style: { background: meta.dot } }),
          h('span', null, t('DuMate', '百度搭子')),
          h('span', { style: { opacity: 0.45 } }, '·'),
          h('span', {
            style: {
              fontWeight: 500,
              color: summaryText === '!' ? 'var(--dsw-alias-state-error-primary)' : 'inherit',
            },
          }, summaryText)),
        open
          ? h(PortalOverlay, { useDocumentPortal },
            h('div', {
              ref: popoverRef,
              role: 'dialog',
              'aria-label': t('DuMate status', '百度搭子状态'),
              'data-composer-overlay': 'true',
              className: 'dsh-dm-popover',
              style: popStyle || undefined,
            },
              h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 } },
                h('span', { style: { fontWeight: 500, fontSize: 13 } }, t('DuMate', '百度搭子')),
                h('button', {
                  type: 'button',
                  className: 'dsh-dm-btn dsh-dm-btn-sm',
                  disabled: busy,
                  onClick: () => void refresh(true),
                }, refreshIcon(), busy ? '…' : t('Refresh', '刷新'))),
              h('div', { className: 'dsh-dm-pop-row' },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('Status', '状态')),
                h('span', { className: meta.badge },
                  h('span', { className: 'dsh-dm-dot', style: { background: meta.dot } }),
                  meta.label)),
              status && status.signedIn
                ? h('div', { className: 'dsh-dm-pop-row' },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('Account', '账号')),
                  h('span', { style: { fontWeight: 500 } }, status.accountName || '—'))
                : null,
              availPoints !== null
                ? h('div', { className: 'dsh-dm-pop-row' },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('Available points', '可用积分')),
                  h('span', { style: { fontWeight: 500, fontVariantNumeric: 'tabular-nums' } }, `${formatNumber(availPoints)} ${t('pts', '积分')}`))
                : null,
              status && status.signedIn
                ? h('div', { className: 'dsh-dm-pop-row' },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('Daily check-in', '每日签到')),
                  status.checkin && status.checkin.hasIssued === true
                    ? h('span', { className: 'dsh-dm-badge dsh-dm-badge-ok' },
                      status.checkin.totalTimes
                        ? t(`Done · ${status.checkin.totalTimes}d`, `已签 · 累计 ${status.checkin.totalTimes} 天`)
                        : t('Checked in', '今日已签'))
                    : h('button', {
                      type: 'button',
                      className: 'dsh-dm-btn dsh-dm-btn-sm',
                      disabled: busy,
                      onClick: () => void runQuickCheckin(),
                    }, t('Check in', '立即签到')))
                : null,
              activeModel
                ? h('div', { className: 'dsh-dm-pop-row' },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('Model', '当前模型')),
                  h('span', {
                    style: { fontVariantNumeric: 'tabular-nums' },
                    title: Number.isFinite(activeModel.pointsPer1kIn) && Number.isFinite(activeModel.pointsPer1kOut)
                      ? t(`In ${activeModel.pointsPer1kIn} / Out ${activeModel.pointsPer1kOut} pt/k`, `实测输入 ${activeModel.pointsPer1kIn} / 输出 ${activeModel.pointsPer1kOut} pt/k`)
                      : undefined,
                  },
                    Number.isFinite(activeModel.pointsPer1kOut)
                      ? (Number.isFinite(activeModel.pointsPer1kIn)
                        ? `${activeModel.rawLabel} · ${activeModel.pointsPer1kIn}/${activeModel.pointsPer1kOut} pt/k`
                        : `${activeModel.rawLabel} · ${activeModel.pointsPer1kOut} pt/k`)
                      : activeModel.rawLabel))
                : null,
              note ? h('div', { style: { marginTop: 6, fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' } }, note) : null,
              status && status.error ? h('div', { style: { marginTop: 6, fontSize: 11.5, color: 'var(--dsw-alias-state-error-primary)' } }, status.error) : null,
              h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: 8 } },
                h('button', {
                  type: 'button',
                  className: status && !status.signedIn ? 'dsh-dm-btn dsh-dm-btn-sm dsh-dm-btn-primary' : 'dsh-dm-btn dsh-dm-btn-sm',
                  onClick: () => { setOpen(false); if (typeof onOpenSettings === 'function') onOpenSettings() },
                }, status && !status.signedIn ? t('Sign in in settings', '前往设置登录') : t('Open settings', '打开设置')))))
          : null)
    }

    // ── Growth Plan Tasks & Lottery Draw Section ──────────────────────────

    function taskRewardText(task, group, t) {
      const parts = []
      if (task.rewardPoints > 0) parts.push(`+${formatNumber(task.rewardPoints)} ${t('pts', '积分')}`)
      if (task.rewardCount > 0) parts.push(`+${task.rewardCount} ${t('draw', '抽奖')}`)
      if (parts.length === 0 && group && (group.bonusRewardCount > 0 || group.bonusRewardPoints > 0)) {
        const bonus = []
        if (group.bonusRewardCount > 0) bonus.push(`+${group.bonusRewardCount} ${t('draw', '抽奖')}`)
        if (group.bonusRewardPoints > 0) bonus.push(`+${formatNumber(group.bonusRewardPoints)} ${t('pts', '积分')}`)
        parts.push(t(`Group bonus ${bonus.join(' / ')}`, `整组完成 ${bonus.join(' / ')}`))
      }
      return parts.join(' · ')
    }

    function summarizePrizes(myPrizes, t) {
      const counts = new Map()
      for (const p of myPrizes) {
        if (!p || !p.prizeName) continue
        const label = p.needContact
          ? `${p.prizeName}（${t('claim on web', '需官网填联系方式')}）`
          : p.prizeName
        counts.set(label, (counts.get(label) || 0) + 1)
      }
      return Array.from(counts.entries())
        .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
        .join(' · ')
    }

    function GrowthPlanSection(props) {
      const { client, getLocale, signedIn, growthStatus, disabled, onStatusUpdated } = props
      useLocaleRevision(getLocale)
      const t = createTranslator(getLocale)

      const [plan, setPlan] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [running, setRunning] = React.useState(false)
      const [savingSwitch, setSavingSwitch] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState('')

      const loadPlan = React.useCallback(async () => {
        if (!signedIn) return
        setLoading(true)
        setError('')
        try {
          const snap = await client.growthPlan()
          setPlan(snap)
          if (snap && !snap.ok && snap.error) setError(snap.error)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setLoading(false)
        }
      }, [client, signedIn])

      React.useEffect(() => {
        if (!signedIn) { setPlan(null); setNotice(''); setError(''); return }
        void loadPlan()
      }, [signedIn, loadPlan])

      if (!signedIn) return null

      const runAuto = async () => {
        setRunning(true)
        setNotice('')
        setError('')
        try {
          const res = await client.runGrowthAuto()
          if (res && res.snapshot) setPlan(res.snapshot)
          if (res && res.status && typeof onStatusUpdated === 'function') onStatusUpdated(res.status)
          if (res && res.ok) setNotice(res.message || t('Auto run completed.', '全自动任务与抽奖执行完成'))
          else setError((res && res.message) || t('Auto run failed.', '自动执行失败'))
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setRunning(false)
        }
      }

      const toggleAutoGrowth = async (nextVal) => {
        setSavingSwitch(true)
        setNotice('')
        setError('')
        try {
          const next = await client.configure({ autoGrowthPlan: nextVal })
          if (next && typeof onStatusUpdated === 'function') onStatusUpdated(next)
          if (nextVal) {
            setSavingSwitch(false)
            const curPending = plan && Array.isArray(plan.tasks)
              ? plan.tasks.some((item) => item.automatable && !item.done)
              : false
            const curDraws = plan ? Number(plan.remainingDraws) || 0 : 0
            if (curPending || curDraws > 0) {
              await runAuto()
            } else {
              setNotice(t('Auto tasks & draws enabled.', '已开启全自动任务与抽奖'))
            }
            return
          }
          setNotice(t('Auto tasks & draws paused.', '已关闭全自动任务与抽奖'))
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setSavingSwitch(false)
        }
      }

      const isBusy = loading || running || savingSwitch || disabled === true
      const autoGrowthPlan = !!(growthStatus && growthStatus.autoGrowthPlan)
      const lastResult = growthStatus && growthStatus.lastResult ? growthStatus.lastResult : null
      const tasks = plan && Array.isArray(plan.tasks) ? plan.tasks : []
      const groups = plan && Array.isArray(plan.groups) ? plan.groups : []
      const groupByCode = {}
      for (const g of groups) groupByCode[g.groupCode] = g
      const pendingAutoTasks = tasks.filter((item) => item.automatable && !item.done)
      const remainingDraws = plan ? Number(plan.remainingDraws) || 0 : 0
      const hasWork = pendingAutoTasks.length > 0 || remainingDraws > 0
      const myPrizes = plan && Array.isArray(plan.myPrizes) ? plan.myPrizes : []
      const prizeSummary = myPrizes.length > 0 ? summarizePrizes(myPrizes, t) : ''

      return h('div', { className: 'dsh-dm-section' },
        h('div', { className: 'dsh-dm-section-head' },
          h('span', { className: 'dsh-dm-section-title' }, t('Growth plan & draws', '成长计划与抽奖')),
          pendingAutoTasks.length > 0
            ? h('span', { className: 'dsh-dm-badge dsh-dm-badge-ok' }, t(`${pendingAutoTasks.length} auto pending`, `${pendingAutoTasks.length} 项待自动做`))
            : null,
          remainingDraws > 0
            ? h('span', { className: 'dsh-dm-badge dsh-dm-badge-brand' }, t(`${remainingDraws} draw(s)`, `剩 ${remainingDraws} 次抽奖`))
            : null,
          h('span', { className: 'dsh-dm-section-actions' },
            h('button', {
              type: 'button',
              className: hasWork ? 'dsh-dm-btn dsh-dm-btn-sm dsh-dm-btn-primary' : 'dsh-dm-btn dsh-dm-btn-sm',
              disabled: isBusy,
              onClick: () => void runAuto(),
            }, running ? t('Running…', '执行中…') : t('Run auto now', '立即全自动执行')),
            h('button', {
              type: 'button',
              className: 'dsh-dm-btn dsh-dm-btn-sm dsh-dm-btn-ghost',
              disabled: isBusy,
              onClick: () => void loadPlan(),
            }, loading ? '…' : t('Refresh', '刷新')))),
        h('p', { className: 'dsh-dm-desc' },
          t('Automatically completes web-eligible tasks (using ~0.01 pt low-cost queries) and claims all remaining draws. Client/invite manual tasks are ignored.', '自动完成网页支持的新手与技能任务（仅用约 0.01 积分超低价模型）并抽完所有剩余次数，自动忽略客户端与邀请类手动任务。')),
        h('div', { className: 'dsh-dm-card' },
          h('div', { className: 'dsh-dm-row' },
            h('div', { className: 'dsh-dm-row-main' },
              h('span', { className: 'dsh-dm-row-label' }, t('Auto-complete tasks & draws', '自动做任务并抽奖')),
              h('span', { className: 'dsh-dm-row-sub' },
                lastResult
                  ? `${lastResult.message}（${formatLocalTime(lastResult.at)}）`
                  : t('Automatically runs ~14s after DSH starts and every 6 hours', 'DSH 启动约 14 秒后及每 6 小时自动执行一轮，无需手动操作'))),
            h('div', { className: 'dsh-dm-row-right' },
              h(Switch, {
                checked: autoGrowthPlan,
                disabled: isBusy,
                ariaLabel: t('Auto-complete tasks & draws', '自动做任务并抽奖'),
                onChange: (v) => void toggleAutoGrowth(v),
              }))),
          running
            ? h('div', { className: 'dsh-dm-box', role: 'status' },
              h('div', { className: 'dsh-dm-row-sub' },
                t('Auto-completing eligible tasks and claiming remaining draws…', '正在全自动完成任务、抽完剩余次数并回读积分余额…')),
              h('div', { className: 'dsh-dm-progress', 'aria-hidden': 'true' },
                h('div', { className: 'dsh-dm-progress-bar' })))
            : null,
          !plan && loading
            ? h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
              h('span', { className: 'dsh-dm-row-sub' }, t('Loading growth-plan status…', '正在读取成长计划状态…')))
            : null,
          pendingAutoTasks.length > 0
            ? pendingAutoTasks.map((task) => {
              const reward = taskRewardText(task, groupByCode[task.groupCode], t)
              return h('div', { key: String(task.taskId), className: 'dsh-dm-row dsh-dm-row-compact' },
                h('div', { className: 'dsh-dm-row-main' },
                  h('div', { className: 'dsh-dm-task-head' },
                    h('span', { className: 'dsh-dm-row-label' }, task.title),
                    h('span', { className: 'dsh-dm-chip' }, task.groupName),
                    reward ? h('span', { className: 'dsh-dm-chip dsh-dm-chip-ok' }, reward) : null),
                  task.subTitle ? h('span', { className: 'dsh-dm-row-sub' }, task.subTitle) : null),
                h('div', { className: 'dsh-dm-row-right' },
                  h('span', { className: 'dsh-dm-badge' },
                    autoGrowthPlan ? t('Queued', '待自动') : t('Pending', '待执行'))))
            })
            : (plan && !loading && remainingDraws === 0
              ? h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
                h('span', { className: 'dsh-dm-row-sub' }, t('Automatable tasks & draws', '当前可自动任务与抽奖')),
                h('span', { className: 'dsh-dm-badge dsh-dm-badge-ok' }, t('All cleared', '已全部清空')))
              : null),
          prizeSummary
            ? h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
              h('div', { className: 'dsh-dm-row-main' },
                h('span', { className: 'dsh-dm-row-label' }, t(`My prizes (${myPrizes.length})`, `已获奖品（${myPrizes.length}）`)),
                h('span', { className: 'dsh-dm-row-sub' }, prizeSummary)))
            : null,
          notice ? h('div', { role: 'status', className: 'dsh-dm-banner dsh-dm-banner-ok' }, notice) : null,
          error ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err' }, error) : null))
    }

    // ── Settings Section (`Settings -> 百度搭子`) ──────────────────────────

    function SettingsCard(props) {
      const { client, getLocale, useDocumentPortal } = props
      useLocaleRevision(getLocale)
      const t = createTranslator(getLocale)

      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [refreshing, setRefreshing] = React.useState(false)
      const [cancelling, setCancelling] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [checkinNotice, setCheckinNotice] = React.useState('')
      const [checkinError, setCheckinError] = React.useState('')
      const [advNotice, setAdvNotice] = React.useState('')
      const [advError, setAdvError] = React.useState('')
      const [cookieOpen, setCookieOpen] = React.useState(false)
      const [cookieInput, setCookieInput] = React.useState('')
      const [cookieError, setCookieError] = React.useState('')
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const [gatewayDraft, setGatewayDraft] = React.useState('')
      const [dataDirDraft, setDataDirDraft] = React.useState('')
      const [loginState, setLoginState] = React.useState(null)
      const gatewayDirtyRef = React.useRef(false)
      const dataDirDirtyRef = React.useRef(false)

      const syncDrafts = React.useCallback((next, force) => {
        if (!next) return
        if (force || !gatewayDirtyRef.current) setGatewayDraft(next.configuredGatewayUrl || '')
        if (force || !dataDirDirtyRef.current) setDataDirDraft(next.userDataDir || '')
        if (next.login) setLoginState(next.login)
      }, [])

      const load = React.useCallback(async (warm, preserveFeedback) => {
        if (warm) setRefreshing(true)
        else setBusy(true)
        if (!preserveFeedback) setError('')
        try {
          const next = warm ? await client.warmup() : await client.status()
          setStatus(next)
          syncDrafts(next, false)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setRefreshing(false)
          setBusy(false)
        }
      }, [client, syncDrafts])

      React.useEffect(() => {
        let alive = true
        void client.status().then((snap) => {
          if (!alive) return
          setStatus(snap)
          syncDrafts(snap, true)
          if (snap && snap.signedIn) {
            setRefreshing(true)
            void client.warmup().then((warmed) => {
              if (!alive) return
              setStatus(warmed)
              syncDrafts(warmed, false)
            }, (e) => {
              if (alive) setError(e instanceof Error ? e.message : String(e))
            }).finally(() => {
              if (alive) setRefreshing(false)
            })
          }
        }, (e) => {
          if (alive) setError(e instanceof Error ? e.message : String(e))
        })
        return () => { alive = false }
      }, [client, syncDrafts])

      // Poll background Chrome login progress while pending (single-flight + failure cap).
      const loginPending = !!(loginState && loginState.state === 'pending')
      React.useEffect(() => {
        if (!loginPending) return undefined
        let alive = true
        let inFlight = false
        let consecutiveErrors = 0
        const timer = setInterval(() => {
          if (inFlight) return
          inFlight = true
          void client.loginStatus().then((ls) => {
            if (!alive || !ls) return
            consecutiveErrors = 0
            setLoginState(ls)
            if (ls.state === 'ok') {
              setNotice(ls.message || t('Signed in successfully.', '登录成功'))
              setError('')
              void load(false, true)
            } else if (ls.state === 'error') {
              setNotice('')
              setError(ls.message || t('Sign-in failed.', '登录失败'))
            } else if (ls.state === 'cancelled') {
              setNotice(ls.message || t('Sign-in cancelled.', '已取消百度账号登录'))
            }
          }).catch((e) => {
            if (!alive) return
            consecutiveErrors += 1
            if (consecutiveErrors >= 3) {
              const detail = e instanceof Error ? e.message : String(e)
              setLoginState({ state: 'error', message: detail })
              setError(t(`Unable to query login status (${detail}).`, `无法查询登录状态（${detail}），请重试`))
            }
          }).finally(() => {
            inFlight = false
          })
        }, 1_500)
        return () => { alive = false; clearInterval(timer) }
      }, [loginPending, client, load])

      const startBrowserLogin = async () => {
        setError('')
        setNotice('')
        setCookieOpen(false)
        setCookieInput('')
        setCookieError('')
        try {
          const ls = await client.beginLogin()
          setLoginState(ls)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }

      const cancelBrowserLogin = async () => {
        setCancelling(true)
        try {
          const next = await client.cancelLogin()
          setStatus(next)
          syncDrafts(next, false)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setCancelling(false)
        }
      }

      const submitCookie = async () => {
        if (!cookieInput.trim() || busy) return
        setBusy(true)
        setCookieError('')
        setNotice('')
        try {
          const next = await client.importCookie(cookieInput.trim())
          setStatus(next)
          syncDrafts(next, false)
          setCookieInput('')
          setCookieOpen(false)
          setNotice(t('Cookie verified and saved locally (0600).', 'Cookie 校验通过，已安全保存至本地（0600 权限）'))
        } catch (e) {
          setCookieError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const handleLogout = async () => {
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const next = await client.logout()
          setStatus(next)
          syncDrafts(next, false)
          if (next.signedIn) {
            setNotice(t('Saved browser session cleared. Another login source (desktop app or DUMATE_COOKIE) is still active.', '已清除本地保存的登录态；当前仍检测到其他来源（桌面端或环境变量）的凭证'))
          } else {
            setNotice(t('Signed out of DuMate.', '已清除百度搭子登录态'))
          }
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const handleCheckin = async () => {
        setBusy(true)
        setCheckinError('')
        setCheckinNotice('')
        try {
          const res = await client.checkin()
          if (res && res.status) {
            setStatus(res.status)
            syncDrafts(res.status, false)
          }
          if (res && res.ok) setCheckinNotice(res.message)
          else setCheckinError((res && res.message) || t('Check-in failed', '签到失败'))
        } catch (e) {
          setCheckinError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const applyCheckinSetting = async (patch) => {
        setBusy(true)
        setCheckinError('')
        setCheckinNotice('')
        try {
          const next = await client.configure(patch)
          setStatus(next)
          syncDrafts(next, false)
        } catch (e) {
          setCheckinError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const applyAdvancedPatch = async (patch, successMsg) => {
        setBusy(true)
        setAdvError('')
        setAdvNotice('')
        try {
          const next = await client.configure(patch)
          if (patch.gatewayUrl !== undefined) gatewayDirtyRef.current = false
          if (patch.userDataDir !== undefined) dataDirDirtyRef.current = false
          setStatus(next)
          syncDrafts(next, false)
          if (successMsg) setAdvNotice(successMsg)
        } catch (e) {
          setAdvError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const meta = stateMeta(status, t)
      const isSignedIn = !!(status && status.signedIn)
      const canLogout = !!(status && (status.hasSavedSession || status.hasManualCookie))
      const tokenClock = status && status.tokenExpiresAt ? formatClockTime(status.tokenExpiresAt) : ''
      const points = status && status.points ? status.points : null
      const checkin = status && status.checkin ? status.checkin : null
      const alreadyCheckedIn = !!(checkin && checkin.hasIssued === true)
      const checkinBadge = !isSignedIn
        ? { text: t('Not signed in', '未登录'), cls: 'dsh-dm-badge' }
        : alreadyCheckedIn
          ? {
            text: checkin.totalTimes
              ? t(`Checked in · ${checkin.totalTimes}d`, `今日已签 · 累计 ${checkin.totalTimes} 天`)
              : t('Checked in today', '今日已签'),
            cls: 'dsh-dm-badge dsh-dm-badge-ok',
          }
          : checkin && checkin.hasIssued === false
            ? { text: t('Pending today', '今日待签到'), cls: 'dsh-dm-badge dsh-dm-badge-warn' }
            : { text: t('Not checked', '未检测'), cls: 'dsh-dm-badge' }

      return h('section', { className: 'dsh-dm-root', 'aria-label': t('DuMate settings', '百度搭子设置') },
        // Header
        h('div', { className: 'dsh-dm-header' },
          h('div', { className: 'dsh-dm-header-title' },
            h('h3', null, t('DuMate', '百度搭子')),
            h('span', { className: 'dsh-dm-badge' }, 'dumate')),
          h('button', {
            type: 'button',
            className: 'dsh-dm-btn',
            disabled: busy || refreshing,
            onClick: () => void load(true, false),
          }, refreshIcon(), refreshing ? t('Verifying…', '检测中…') : t('Refresh', '刷新'))),

        // Section 1: Account & Connection
        h('div', { className: 'dsh-dm-section' },
          h('div', { className: 'dsh-dm-section-head' },
            h('span', { className: 'dsh-dm-section-title' }, t('Account and gateway', '账号与连接'))),
          h('div', { className: 'dsh-dm-card' },
            // Account status row
            h('div', { className: 'dsh-dm-row' },
              h('div', { className: 'dsh-dm-row-main' },
                h('span', { className: 'dsh-dm-row-label' },
                  !status
                    ? t('Loading status…', '正在读取状态…')
                    : isSignedIn
                      ? (status.accountName || t('Baidu account', '百度账号'))
                      : t('No Baidu account signed in', '尚未登录百度账号')),
                h('span', { className: 'dsh-dm-row-sub' },
                  status ? sourceLabel(status.credentialSource, t) : '')),
              h('div', { className: 'dsh-dm-row-right' },
                h('span', { className: meta.badge },
                  h('span', { className: 'dsh-dm-dot', style: { background: meta.dot } }),
                  meta.label))),

            // Env var precedence warning
            status && status.hasEnvCookie
              ? h('div', { className: 'dsh-dm-banner dsh-dm-banner-info', role: 'status' },
                t('DUMATE_COOKIE is set in the environment and takes precedence over browser and desktop logins. Unset it to switch accounts here.', '当前环境已设置 DUMATE_COOKIE，它会优先于浏览器登录与桌面端凭证生效；如需在此切换账号，请先取消该环境变量。'))
              : null,

            // Gateway token row (when signed in)
            isSignedIn
              ? h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
                h('div', { className: 'dsh-dm-row-main' },
                  h('span', { className: 'dsh-dm-row-label' }, t('Gateway token', '网关令牌')),
                  h('span', { className: 'dsh-dm-row-sub' },
                    status.tokenValid && tokenClock
                      ? t(`Verified, valid until ${tokenClock}`, `已通过控制台校验，有效至 ${tokenClock}`)
                      : status.checkedAt
                        ? t(`Last checked ${formatLocalTime(status.checkedAt)}`, `上次检测：${formatLocalTime(status.checkedAt)}`)
                        : t('Exchanged automatically on demand', '按需自动向百度智能云控制台换取'))),
                h('div', { className: 'dsh-dm-row-right' },
                  h('span', { className: status.tokenValid ? 'dsh-dm-badge dsh-dm-badge-ok' : 'dsh-dm-badge' },
                    status.tokenValid ? t('Active', '有效') : t('Standby', '待换取'))))
              : null,

            // Points balance row (when available from quota_overview)
            points && (Number.isFinite(points.available) || Number.isFinite(points.total))
              ? h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
                h('div', { className: 'dsh-dm-row-main' },
                  h('span', { className: 'dsh-dm-row-label' }, t('Account points', '账号积分')),
                  h('span', { className: 'dsh-dm-row-sub' }, [
                    Number.isFinite(points.total)
                      ? (Number.isFinite(points.used)
                        ? t(`Used ${formatNumber(points.used)} / Total ${formatNumber(points.total)}`, `已用 ${formatNumber(points.used)} / 总计 ${formatNumber(points.total)}`)
                        : t(`Total ${formatNumber(points.total)}`, `总计 ${formatNumber(points.total)}`))
                      : '',
                    points.soonestExpireAt && formatExpiryDay(points.soonestExpireAt)
                      ? t(`Next expiry ${formatExpiryDay(points.soonestExpireAt)}`, `最近到期 ${formatExpiryDay(points.soonestExpireAt)}`)
                      : '',
                  ].filter(Boolean).join(' · '))),
                h('div', { className: 'dsh-dm-row-right' },
                  points.throttled
                    ? h('span', { className: 'dsh-dm-badge dsh-dm-badge-warn' }, t('Throttled', '限流中'))
                    : null,
                  h('span', { className: 'dsh-dm-metric' },
                    `${formatNumber(Number.isFinite(points.available) ? points.available : points.total)} ${t('pts', '积分')}`)))
              : null,

            // Auth actions / live browser login progress
            loginPending
              ? h('div', { className: 'dsh-dm-box', role: 'status' },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
                  h('span', { style: { fontSize: 13, fontWeight: 500 } }, t('Waiting for Baidu sign-in in Chrome…', '正在等待 Chrome 窗口完成百度登录…')),
                  h('button', {
                    type: 'button',
                    className: 'dsh-dm-btn dsh-dm-btn-sm',
                    disabled: cancelling,
                    onClick: () => void cancelBrowserLogin(),
                  }, cancelling ? '…' : t('Cancel', '取消'))),
                h('div', { className: 'dsh-dm-progress', 'aria-hidden': 'true' },
                  h('div', { className: 'dsh-dm-progress-bar' })),
                h('div', { className: 'dsh-dm-row-sub' },
                  (loginState && loginState.message) || t('Complete sign-in in the temporary Chrome window; it closes automatically when verified.', '请在弹出的临时 Chrome 窗口里完成百度账号登录，校验通过后会自动关闭。')))
              : h('div', { className: 'dsh-dm-actions' },
                h('button', {
                  type: 'button',
                  className: !isSignedIn || (status && status.state === 'expired') ? 'dsh-dm-btn dsh-dm-btn-primary' : 'dsh-dm-btn',
                  disabled: busy || refreshing,
                  onClick: () => void startBrowserLogin(),
                }, isSignedIn ? t('Re-sign in with browser', '切换 / 重新登录') : t('Sign in with browser', '浏览器一键登录')),
                h('button', {
                  type: 'button',
                  className: 'dsh-dm-btn',
                  disabled: busy,
                  onClick: () => {
                    if (cookieOpen) {
                      setCookieOpen(false)
                      setCookieInput('')
                      setCookieError('')
                    } else {
                      setCookieOpen(true)
                      setCookieError('')
                    }
                  },
                }, cookieOpen ? t('Hide cookie input', '收起 Cookie') : t('Paste cookie', '粘贴 Cookie')),
                canLogout
                  ? h('button', {
                    type: 'button',
                    className: 'dsh-dm-btn dsh-dm-btn-danger',
                    style: { marginLeft: 'auto' },
                    disabled: busy,
                    onClick: () => void handleLogout(),
                  }, t('Sign out', '退出登录'))
                  : null),

            // Collapsible Paste Cookie drawer
            cookieOpen
              ? h('div', { className: 'dsh-dm-box' },
                h('div', { className: 'dsh-dm-row-sub' },
                  t('Paste a Cookie header containing bce-sessionid or BDUSS. It is verified against the DuMate gateway and saved locally with 0600 permissions.', '粘贴包含 bce-sessionid 或 BDUSS 的百度智能云 Cookie（支持直接粘贴带 Cookie: 前缀的请求头）；校验通过后仅保存在本地（0600 权限），不写入配置文件或日志。')),
                h('div', { className: 'dsh-dm-field-row' },
                  h('input', {
                    type: 'password',
                    className: 'dsh-dm-input',
                    placeholder: t('bce-sessionid=...; bce-user-info=...', '粘贴 bce-sessionid=...; bce-user-info=...'),
                    'aria-label': t('Baidu Cookie header', '百度账号 Cookie'),
                    value: cookieInput,
                    onChange: (e) => setCookieInput(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter') void submitCookie() },
                  }),
                  h('button', {
                    type: 'button',
                    className: 'dsh-dm-btn dsh-dm-btn-primary',
                    disabled: busy || !cookieInput.trim(),
                    onClick: () => void submitCookie(),
                  }, busy ? '…' : t('Verify & save', '校验并保存'))),
                cookieError ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err', style: { margin: 0 } }, cookieError) : null)
              : null,

            notice ? h('div', { role: 'status', className: 'dsh-dm-banner dsh-dm-banner-ok' }, notice) : null,
            (error || (status && status.error))
              ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err' }, error || status.error)
              : null)),

        // Section 2: Daily Check-in
        status
          ? h('div', { className: 'dsh-dm-section' },
            h('div', { className: 'dsh-dm-section-head' },
              h('span', { className: 'dsh-dm-section-title' }, t('Daily check-in', '每日签到')),
              h('span', { className: 'dsh-dm-section-actions' },
                h('button', {
                  type: 'button',
                  className: alreadyCheckedIn ? 'dsh-dm-btn dsh-dm-btn-sm dsh-dm-btn-ghost' : 'dsh-dm-btn dsh-dm-btn-sm',
                  disabled: busy || refreshing || !isSignedIn,
                  onClick: () => void handleCheckin(),
                }, alreadyCheckedIn ? t('Re-check', '重新检查') : t('Check in now', '立即签到')))),
            h('div', { className: 'dsh-dm-card' },
              h('div', { className: 'dsh-dm-row' },
                h('div', { className: 'dsh-dm-row-main' },
                  h('span', { className: 'dsh-dm-row-label' }, t("Today's bonus", '今日签到')),
                  h('span', { className: 'dsh-dm-row-sub' },
                    checkin && checkin.lastResult
                      ? `${checkin.lastResult.message}（${formatLocalTime(checkin.lastResult.at)}）`
                      : t('Claim daily login points from DuMate.', '每天可领取一次百度搭子每日登录积分'))),
                h('div', { className: 'dsh-dm-row-right' },
                  h('span', { className: checkinBadge.cls }, checkinBadge.text))),
              h('div', { className: 'dsh-dm-row' },
                h('div', { className: 'dsh-dm-row-main' },
                  h('span', { className: 'dsh-dm-row-label' }, t('Auto check-in on startup', '启动自动签到')),
                  h('span', { className: 'dsh-dm-row-sub' }, t('Automatically claim today’s login points about 8 seconds after DSH starts', 'DSH 启动约 8 秒后自动领取当日签到积分，已签过不会重复提交'))),
                h('div', { className: 'dsh-dm-row-right' },
                  h(Switch, {
                    checked: !!(checkin && checkin.autoCheckin),
                    disabled: busy,
                    ariaLabel: t('Auto check-in on startup', '启动自动签到'),
                    onChange: (v) => void applyCheckinSetting({ autoCheckin: v }),
                  }))),
              checkinNotice ? h('div', { role: 'status', className: 'dsh-dm-banner dsh-dm-banner-ok' }, checkinNotice) : null,
              checkinError ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err' }, checkinError) : null))
          : null,

        // Section 2.5: Growth Plan Tasks & Lottery Draw
        status
          ? h(GrowthPlanSection, {
            client,
            getLocale,
            signedIn: isSignedIn,
            growthStatus: status.growth,
            disabled: busy || refreshing,
            onStatusUpdated: (next) => { setStatus(next); syncDrafts(next, false) },
          })
          : null,

        // Section 3: Model Catalog & Rate Toggle
        status
          ? h(ModelSelectionSection, {
            client,
            getLocale,
            externalStatus: status,
            onStatus: (next) => { setStatus(next); syncDrafts(next, false) },
            disabled: busy || refreshing,
            showRateControl: true,
            useDocumentPortal,
          })
          : null,

        // Section 4: Advanced Connection Settings (Collapsible)
        status
          ? h('div', { className: 'dsh-dm-section' },
            h('div', { className: 'dsh-dm-card' },
              h('button', {
                type: 'button',
                className: 'dsh-dm-accordion-btn',
                'aria-expanded': advancedOpen,
                onClick: () => setAdvancedOpen(!advancedOpen),
              },
                h('div', { className: 'dsh-dm-row-main' },
                  h('span', { className: 'dsh-dm-row-label' }, t('Advanced connection', '高级连接设置')),
                  h('span', { className: 'dsh-dm-row-sub' },
                    status.configuredGatewayUrl || status.userDataDir
                      ? t('Custom gateway or desktop directory configured', '已配置自定义网关或桌面端目录')
                      : t('Gateway endpoint, desktop data directory, and local paths', '自定义网关地址、桌面端数据目录与本地凭证路径'))),
                chevronIcon(advancedOpen)),
              advancedOpen
                ? h('div', { className: 'dsh-dm-adv-body' },
                  h('div', { className: 'dsh-dm-field' },
                    h('label', { className: 'dsh-dm-row-label', htmlFor: 'dsh-dm-gateway-input' }, t('Gateway URL', '对话网关地址')),
                    h('div', { className: 'dsh-dm-field-row' },
                      h('input', {
                        id: 'dsh-dm-gateway-input',
                        type: 'url',
                        className: 'dsh-dm-input',
                        placeholder: status.defaultGatewayUrl,
                        value: gatewayDraft,
                        onChange: (e) => { gatewayDirtyRef.current = true; setGatewayDraft(e.target.value) },
                        onKeyDown: (e) => {
                          if (e.key === 'Enter' && !busy && gatewayDraft.trim() !== (status.configuredGatewayUrl || '')) {
                            void applyAdvancedPatch({ gatewayUrl: gatewayDraft.trim() }, t('Gateway URL saved.', '对话网关地址已保存'))
                          }
                        },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'dsh-dm-btn',
                        disabled: busy || gatewayDraft.trim() === (status.configuredGatewayUrl || ''),
                        onClick: () => void applyAdvancedPatch({ gatewayUrl: gatewayDraft.trim() }, t('Gateway URL saved.', '对话网关地址已保存')),
                      }, t('Save', '保存')),
                      status.configuredGatewayUrl
                        ? h('button', {
                          type: 'button',
                          className: 'dsh-dm-btn dsh-dm-btn-ghost',
                          disabled: busy,
                          onClick: () => void applyAdvancedPatch({ gatewayUrl: '' }, t('Gateway URL reset to default.', '已恢复默认网关地址')),
                        }, t('Reset', '恢复默认'))
                        : null)),
                  h('div', { className: 'dsh-dm-field' },
                    h('label', { className: 'dsh-dm-row-label', htmlFor: 'dsh-dm-datadir-input' }, t('Desktop user-data directory', '桌面端数据目录')),
                    h('div', { className: 'dsh-dm-field-row' },
                      h('input', {
                        id: 'dsh-dm-datadir-input',
                        type: 'text',
                        className: 'dsh-dm-input',
                        placeholder: status.resolvedUserDataDir,
                        value: dataDirDraft,
                        onChange: (e) => { dataDirDirtyRef.current = true; setDataDirDraft(e.target.value) },
                        onKeyDown: (e) => {
                          if (e.key === 'Enter' && !busy && dataDirDraft.trim() !== (status.userDataDir || '')) {
                            void applyAdvancedPatch({ userDataDir: dataDirDraft.trim() }, t('Desktop directory saved.', '桌面端目录已保存'))
                          }
                        },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'dsh-dm-btn',
                        disabled: busy || dataDirDraft.trim() === (status.userDataDir || ''),
                        onClick: () => void applyAdvancedPatch({ userDataDir: dataDirDraft.trim() }, t('Desktop directory saved.', '桌面端目录已保存')),
                      }, t('Save', '保存')),
                      status.userDataDir
                        ? h('button', {
                          type: 'button',
                          className: 'dsh-dm-btn dsh-dm-btn-ghost',
                          disabled: busy,
                          onClick: () => void applyAdvancedPatch({ userDataDir: '' }, t('Desktop directory reset to default.', '已恢复默认桌面端目录')),
                        }, t('Reset', '恢复默认'))
                        : null)),
                  advNotice ? h('div', { role: 'status', className: 'dsh-dm-banner dsh-dm-banner-ok' }, advNotice) : null,
                  advError ? h('div', { role: 'alert', className: 'dsh-dm-banner dsh-dm-banner-err' }, advError) : null,
                  h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
                    h('span', { className: 'dsh-dm-row-sub' }, t('Desktop auth.json', '桌面端登录文件')),
                    h('span', { className: status.desktopAuthPresent ? 'dsh-dm-badge dsh-dm-badge-ok' : 'dsh-dm-badge' },
                      status.desktopAuthPresent ? t('Detected', '已检测到') : t('Not found', '未检测到'))),
                  h('div', { className: 'dsh-dm-row dsh-dm-row-compact' },
                    h('span', { className: 'dsh-dm-row-sub' }, t('Local session file', '本地会话文件')),
                    h('code', { className: 'dsh-dm-mono', style: { textAlign: 'right' } }, status.sessionFilePath)))
                : null))
          : null)
    }

    return {
      name: PACKAGE,
      inject: ['slots', 'remote'],
      apply(ctx) {
        let stopped = false
        const getLocale = createLocaleBridge(ctx)
        const t = createTranslator(getLocale)

        try {
          const mounted = ctx.remote.$mount({ package: PACKAGE, descriptors: DESCRIPTORS })
          if (typeof mounted === 'function') ctx.effect(() => mounted, 'dsh-llm-dumate: remote mount')
        } catch (err) {
          console.error('[dsh-llm-dumate] remote mount failed:', err)
        }

        const client = makeClient(ctx, () => stopped, t)

        ctx.effect(() => {
          const removeStyles = ensureStyles()
          return () => {
            stopped = true
            getLocale.dispose()
            removeStyles()
          }
        }, 'dsh-llm-dumate: lifecycle & styles')

        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 46,
          label: () => t('DuMate', '百度搭子'),
          inject: () => ({ client, getLocale }),
        }, SettingsCard)), 'dsh-llm-dumate: settings section')

        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          inject: () => ({}),
        }, (iconProps) => h(DuMateNavIcon, { size: iconProps && iconProps.size ? iconProps.size : 16 }))), 'dsh-llm-dumate: settings section icon')

        ctx.effect(() => ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
          name: 'settings.models.provider-card',
          key: 'llm-dumate',
          inject: () => ({
            client,
            getLocale,
            showRateControl: false,
            onOpenSettings: () => openSettingsSection(ctx.slots, SECTION_ID),
          }),
        }, ModelSelectionSection)), 'dsh-llm-dumate: models provider card')

        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'dumate-status',
            order: 1006,
            inject: (sessionId) => ({
              store: scope.modelDirectories.directoryFor(sessionId).store,
              client,
              getLocale,
              sessionId,
              onOpenSettings: () => openSettingsSection(ctx.slots, SECTION_ID),
            }),
          }, StatusPill)), 'dsh-llm-dumate: composer status pill')
        })
      },
    }
  },
})

})();
