/**
 * 共享的「账号池」模块（浏览器半）——CodeBuddy / Cursor 两个 ACP 提供商共用。
 *
 * 与 `model-selection.js` 同样是**构建期拼接**进 `lib/client.js` 的工厂：本文件
 * 只能定义 `createAccountPanel(deps)`，不得引用宿主作用域的任何符号。
 *
 * ```js
 * const MS = createModelSelection({ React, h, t, Modal, Button })
 * const AP = createAccountPanel({ React, h, t, Modal, Button, MS })
 * h(AP.AccountsPanel, {
 *   accounts: status.accounts,
 *   client,
 *   accountAdapter: (row) => MS.accountAdapter({ client, accountId: row.id, submit }),
 *   windowOptions,
 *   login: { begin, complete, check, cancel },
 *   onStatus: (next) => setStatus(next),
 * })
 * ```
 *
 * 面板只负责「呈现 + 收集意图」：所有写入都走 `client.configure({ accounts })`
 * 或 `client.configure({ systemProfile })`，与设置页其它字段共用同一条通路。
 *
 * 约束：插件测试沙箱是手写 mini-React，**没有 Set / Map / useMemo**，故一律用数组。
 */
function createAccountPanel(deps) {
  const ACCOUNT_PANEL_VERSION = 1
  const { React, h, t, Modal, MS } = deps
  const renderModal = (modalProps, body) => (typeof Modal === 'function'
    ? h(Modal, modalProps, body)
    : (modalProps && modalProps.open
      ? h('div', { role: 'dialog', 'aria-label': modalProps.title || '', className: 'dsh-acct-modal-fallback' },
        modalProps.title ? h('h4', null, modalProps.title) : null,
        body,
        modalProps.footer ? h('div', { className: 'dsh-acct-modal-footer' }, ...(Array.isArray(modalProps.footer) ? modalProps.footer : [modalProps.footer])) : null)
      : null))

  /** 面板样式，对齐原生 DSH 设置卡片与主题令牌（font-weight <= 500）。 */
  const CSS = `
.dsh-acct { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dsh-acct-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px; min-height: 28px; }
.dsh-acct-head-right { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.dsh-acct-title { font-size: 14px; font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.dsh-acct-count { font-size: 11px; line-height: 18px; padding: 2px 9px; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent)); color: var(--dsw-alias-label-tertiary, currentColor); font-variant-numeric: tabular-nums; }
.dsh-acct-list { display: flex; flex-direction: column; gap: 10px; }
.dsh-acct-card { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent)); border-radius: var(--dsw-radius-xl, 20px); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent)); }
.dsh-acct-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dsh-acct-identity { display: flex; align-items: center; gap: 12px; min-width: 0; }
.dsh-acct-avatar { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; flex: 0 0 36px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent)); color: var(--dsw-alias-state-business-primary); font-size: 13px; font-weight: 500; }
.dsh-acct-meta { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dsh-acct-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dsh-acct-name { font-size: 14px; font-weight: 500; color: var(--dsw-alias-label-primary, inherit); cursor: text; }
.dsh-acct-sub { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; font-size: 12px; color: var(--dsw-alias-label-tertiary, currentColor); font-variant-numeric: tabular-nums; }
.dsh-acct-badge { font-size: 11px; line-height: 18px; padding: 1px 8px; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent)); color: var(--dsw-alias-label-primary, inherit); display: inline-flex; align-items: center; gap: 5px; font-weight: 500; }
.dsh-acct-badge-system { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); color: var(--dsw-alias-state-business-primary); }
.dsh-acct-dot { width: 6px; height: 6px; border-radius: 50%; corner-shape: round; background: currentColor; flex: 0 0 auto; }
.dsh-acct-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-acct-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; font: inherit; font-size: 12px; line-height: 18px; height: 30px; padding: 0 11px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent)); background: transparent; color: var(--dsw-alias-label-primary, inherit); cursor: pointer; white-space: nowrap; transition: background 120ms ease, border-color 120ms ease; }
@media (hover: hover) { .dsh-acct-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)); } }
.dsh-acct-btn[aria-pressed="true"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent); color: var(--dsw-alias-state-business-primary); font-weight: 500; }
.dsh-acct-quota { display: flex; flex-direction: column; gap: 8px; padding: 10px 14px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent)); border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent)); font-size: 12.5px; }
.dsh-acct-quota-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-acct-quota-title { font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit)); }
.dsh-acct-quota-refresh { box-sizing: border-box; display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 16%, transparent)); background: transparent; color: var(--dsw-alias-label-secondary, inherit); font: inherit; font-size: 11px; cursor: pointer; }
@media (hover: hover) { .dsh-acct-quota-refresh:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)); } }
.dsh-acct-quota-refresh:disabled { opacity: .45; cursor: default; }
.dsh-acct-btn:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-acct-btn:disabled { opacity: .45; cursor: default; }
.dsh-acct-btn-primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); font-weight: 500; }
@media (hover: hover) { .dsh-acct-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); border-color: transparent; } }
.dsh-acct-btn-add { height: 34px; padding: 0 14px; }
.dsh-acct-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, transparent); }
@media (hover: hover) { .dsh-acct-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent); } }
.dsh-acct-input { box-sizing: border-box; font: inherit; font-size: 13px; height: 34px; padding: 0 11px; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 18%, transparent)); background: var(--dsw-alias-bg-layer-3, transparent); color: var(--dsw-alias-label-primary, inherit); outline: none; min-width: 0; transition: border-color 120ms ease, box-shadow 120ms ease; }
.dsh-acct-input::placeholder { color: var(--dsw-alias-label-tertiary, currentColor); }
.dsh-acct-input:focus-visible { border-color: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent); }
.dsh-acct-modal { width: min(540px, calc(100vw - 32px)) !important; max-width: 540px !important; }
.dsh-acct-editor { display: flex; flex-direction: column; gap: 14px; padding: 4px 0; width: 100%; min-width: 0; box-sizing: border-box; }
.dsh-acct-modal-section { display: flex; flex-direction: column; gap: 8px; }
.dsh-acct-grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.dsh-acct-stat-box { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent)); border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent)); }
.dsh-acct-stat-label { font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.dsh-acct-stat-hint { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 0; }
.dsh-acct-stepper { display: inline-flex; align-items: center; gap: 6px; }
.dsh-acct-step-btn { box-sizing: border-box; width: 30px; height: 30px; padding: 0; border-radius: var(--dsw-radius-sm, 8px); border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent)); background: var(--dsw-alias-bg-layer-3, transparent); color: var(--dsw-alias-label-primary, inherit); font: inherit; font-size: 14px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
@media (hover: hover) { .dsh-acct-step-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)); } }
.dsh-acct-step-btn:disabled { opacity: .4; cursor: default; }
.dsh-acct-step-input { width: 64px; height: 30px; text-align: center; font-variant-numeric: tabular-nums; padding: 0 6px; }
.dsh-acct-sched-badge { font-size: 11px; line-height: 18px; padding: 1px 7px; border-radius: 999px; corner-shape: round; font-variant-numeric: tabular-nums; font-weight: 500; background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent)); color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, currentColor)); }
.dsh-acct-field { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-acct-label { flex: 0 0 72px; font-size: 12px; color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit)); }
.dsh-acct-login { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent)); border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent)); font-size: 12px; }
.dsh-acct-login a { color: var(--dsw-alias-link); overflow-wrap: anywhere; }
.dsh-acct-login pre { margin: 6px 0 0; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 8px); background: color-mix(in srgb, currentColor 7%, transparent); overflow-x: auto; }
.dsh-acct-login code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
.dsh-acct-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; margin: 0; padding: 4px 8px; border-radius: var(--dsw-radius-sm, 8px); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.dsh-acct-notice { color: var(--dsw-alias-state-success-primary); font-size: 12px; margin: 0; padding: 4px 8px; border-radius: var(--dsw-radius-sm, 8px); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.dsh-acct-empty { font-size: 12px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 0; }
@media (pointer: coarse) {
  .dsh-acct-btn, .dsh-acct-btn-add, .dsh-acct-quota-refresh { min-height: 36px; height: auto; padding-top: 6px; padding-bottom: 6px; }
  .dsh-acct-step-btn { width: 36px; height: 36px; }
  .dsh-acct-input, .dsh-acct-step-input { font-size: 16px; min-height: 38px; }
}
`

  const isCoarsePointer = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

  const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1'

  // ── 纯函数（可在 vm 里直接单测）────────────────────────────────────────

  /** 代理字段写回 `env`：空值清除全部代理变量；非空时豁免本地回环地址，保护 MCP 桥接直连。 */
  function envWithProxy(env, proxyUrl) {
    const next = { ...(env || {}) }
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy']) delete next[key]
    const url = String(proxyUrl || '').trim()
    if (url.length === 0) return next
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) next[key] = url
    next.NO_PROXY = LOOPBACK_NO_PROXY
    next.no_proxy = LOOPBACK_NO_PROXY
    return next
  }

  /** 从 `env` 里读回代理 URL（大写优先）。 */
  function proxyOf(env) {
    const record = env && typeof env === 'object' ? env : {}
    return record.HTTPS_PROXY || record.https_proxy || record.ALL_PROXY || record.all_proxy || record.HTTP_PROXY || record.http_proxy || ''
  }

  /**
   * 把一个账号行还原成 `configure({ accounts })` 里的 profile。
   * `home` / `env` / `visibleModels` 原样带过，避免改一个账号时抹掉别的账号的绑定。
   */
  function clampInt(value, min, max, fallback) {
    const num = Number(value)
    if (!Number.isFinite(num)) return fallback
    return Math.min(max, Math.max(min, Math.round(num)))
  }

  function profileOf(row, patch) {
    const merged = { ...row, ...(patch || {}) }
    return {
      id: merged.id,
      displayName: merged.label,
      home: merged.home || '',
      enabled: merged.enabled !== false,
      env: { ...(merged.env || {}) },
      contextWindow: Number(merged.contextWindow) || 0,
      visibleModels: [...(merged.visibleModels || [])],
      priority: clampInt(merged.priority, 1, 999, 1),
      weight: clampInt(merged.weight, 1, 100, 1),
    }
  }

  /** 账号列表 → 声明用的 profile 数组（系统账号不在其中）。 */
  function declaredProfiles(rows) {
    return (Array.isArray(rows) ? rows : []).filter((row) => row && row.system !== true).map((row) => profileOf(row))
  }

  /** 用一个新 profile 覆盖对应 id，其余保持原样。 */
  function replaceProfile(profiles, id, next) {
    return profiles.map((profile) => (profile.id === id ? next : profile))
  }

  /** 头像里的字符：系统账号用星号，其余优先取备注或邮箱首字符。 */
  function accountGlyph(row) {
    if (row && row.system === true) return '★'
    const label = String((row && (row.label || row.email || row.id)) || '').trim()
    return label.length === 0 ? '·' : label.slice(0, 1).toUpperCase()
  }

  /** 视觉头像图标（装饰性 `aria-hidden`，不污染文本提取）。 */
  const avatarIcon = (row) => {
    if (row && row.system === true) {
      return h('svg', { viewBox: '0 0 24 24', width: 19, height: 19, fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3 5.5h18v11H3zM8 20h8M12 16.5V20M7 9.5l2 2-2 2M12 13.5h4',
          stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }))
    }
    return accountGlyph(row)
  }

  /** 状态点颜色。 */
  function stateColor(state) {
    if (state === 'ready') return 'var(--dsw-alias-state-success-primary)'
    if (state === 'starting') return 'var(--dsw-alias-state-warn-primary)'
    if (state === 'error') return 'var(--dsw-alias-state-error-primary)'
    return 'var(--dsw-alias-state-idle-primary)'
  }

  /** 状态文案。 */
  const stateText = (state) => {
    if (state === 'ready') return t('Ready', '就绪')
    if (state === 'starting') return t('Starting', '启动中')
    if (state === 'error') return t('Error', '出错')
    return t('Idle', '待命')
  }

  // ── 面板 ──────────────────────────────────────────────────────────────

  /**
   * 账号池面板：每个账号一行，可增删、启停、登录、并展开编辑器。
   * @param props.accounts - `status().accounts`。
   * @param props.client - 插件 remote 客户端（configure / status）。
   * @param props.accountAdapter - `(row) => adapter`，通常由 `MS.accountAdapter` 构造。
   * @param props.windowOptions - `[{ value, label }]`，上下文窗口候选。
   * @param props.login - `{ begin, complete, check, cancel }`，缺省表示该提供商不支持按账号登录。
   * @param props.onStatus - `(status) => void`，写入后的新状态。
   */
  function AccountsPanel(props) {
    const rows = Array.isArray(props.accounts) ? props.accounts : []
    const login = props.login
    const supportsLogin = login !== undefined && login !== null && typeof login.begin === 'function'
    const quotaSpec = props.quota && typeof props.quota.load === 'function' && typeof props.quota.render === 'function' ? props.quota : null
    const busy = props.disabled === true

    const [draftRemark, setDraftRemark] = React.useState('')
    const [draftError, setDraftError] = React.useState(null)
    const [panelError, setPanelError] = React.useState(null)
    const [pending, setPending] = React.useState(null)
    const [editingId, setEditingId] = React.useState(null)
    const [editValue, setEditValue] = React.useState('')
    const [editorId, setEditorId] = React.useState(null)
    const [openQuotas, setOpenQuotas] = React.useState({})
    const [quotaData, setQuotaData] = React.useState({})
    const [quotaLoading, setQuotaLoading] = React.useState({})
    const [drafts, setDrafts] = React.useState({})
    const [tickets, setTickets] = React.useState({})
    const [codes, setCodes] = React.useState({})
    const [copiedLinks, setCopiedLinks] = React.useState({})
    const [rowErrors, setRowErrors] = React.useState({})
    const [rowNotices, setRowNotices] = React.useState({})

    const pendingId = pending === null ? null : pending.id
    const running = (id, kind) => pendingId === id && pending.kind === kind
    const remember = (setter, id, value) => setter((prev) => ({ ...prev, [id]: value }))
    const messageOf = (error) => (error instanceof Error ? error.message : String(error))

    /** 写入整份账号数组；系统账号的字段走 `systemProfile`。 */
    const writeAccounts = async (next, patch) => {
      setPanelError(null)
      try {
        const status = await props.client.configure(patch === undefined ? { accounts: next } : patch)
        if (typeof props.onStatus === 'function' && status !== null && typeof status === 'object') props.onStatus(status)
        return status
      } catch (error) {
        setPanelError(messageOf(error))
        return null
      }
    }

    const addAccount = async () => {
      const remark = draftRemark.trim()
      if ([...remark].length > 64) {
        setDraftError(t('Use at most 64 characters', '备注最多 64 个字符'))
        return
      }
      setDraftError(null)
      setPending({ id: '__add__', kind: 'add' })
      const next = declaredProfiles(rows).concat([{
        id: '',
        displayName: remark,
        home: '',
        enabled: true,
        env: {},
        contextWindow: 0,
        visibleModels: [],
      }])
      const status = await writeAccounts(next)
      if (status !== null) setDraftRemark('')
      setPending(null)
    }

    const removeAccount = async (row) => {
      setPending({ id: row.id, kind: 'remove' })
      const next = declaredProfiles(rows).filter((profile) => profile.id !== row.id)
      await writeAccounts(next)
      setPending(null)
    }

    const toggleAccount = async (row) => {
      setPending({ id: row.id, kind: 'toggle' })
      const next = replaceProfile(declaredProfiles(rows), row.id, profileOf(row, { enabled: row.enabled === false }))
      await writeAccounts(next)
      setPending(null)
    }

    const beginRename = (row) => {
      setEditingId(row.id)
      setEditValue(row.label || '')
    }

    const commitRename = async (row) => {
      if (editingId !== row.id) return
      const remark = editValue.trim()
      setEditingId(null)
      if (remark === (row.label || '')) return
      const next = replaceProfile(declaredProfiles(rows), row.id, profileOf(row, { label: remark }))
      await writeAccounts(next)
    }

    /** 编辑器的草稿：备注、优先级、权重、代理、上下文窗口、账号调度模型（点击保存统一原子提交）。 */
    const baseDraft = (row) => ({
      remark: row.label || '',
      priority: clampInt(row.priority, 1, 999, 1),
      weight: clampInt(row.weight, 1, 100, 1),
      proxy: proxyOf(row.env),
      contextWindow: Number(row.contextWindow) || 0,
      visibleModels: Array.isArray(row.visibleModels) ? [...row.visibleModels] : [],
    })
    const draftFor = (row) => drafts[row.id] || baseDraft(row)
    const setDraft = (row, patch) => setDrafts((prev) => ({
      ...prev,
      [row.id]: { ...(prev[row.id] || baseDraft(row)), ...patch },
    }))

    const openEditor = (row) => {
      remember(setRowErrors, row.id, null)
      setEditorId(row.id)
      setDrafts((prev) => ({ ...prev, [row.id]: baseDraft(row) }))
    }

    const loadAccountQuota = async (row, force) => {
      if (quotaSpec === null) return
      remember(setQuotaLoading, row.id, true)
      try {
        const snap = await quotaSpec.load(row, force === true)
        remember(setQuotaData, row.id, snap)
      } catch (error) {
        remember(setQuotaData, row.id, { status: 'error', state: 'unavailable', error: messageOf(error), reason: messageOf(error) })
      } finally {
        remember(setQuotaLoading, row.id, false)
      }
    }

    const toggleAccountQuota = (row) => {
      if (quotaSpec === null) return
      const nextOpen = !openQuotas[row.id]
      remember(setOpenQuotas, row.id, nextOpen)
      if (nextOpen && quotaData[row.id] === undefined) {
        void loadAccountQuota(row, false)
      }
    }

    const miniChevron = (open) => h('svg', {
      viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', 'aria-hidden': 'true',
      style: { flexShrink: 0, transition: 'transform 120ms ease', transform: open ? 'rotate(180deg)' : undefined },
    }, h('path', {
      d: 'M6 9l6 6 6-6', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const saveEditor = async (row) => {
      const draft = draftFor(row)
      const remark = String(draft.remark || '').trim()
      if (remark.length > 64) {
        remember(setRowErrors, row.id, t('A remark must be at most 64 characters', '备注名称最多 64 个字符'))
        return
      }
      if (String(draft.proxy || '').trim().toLowerCase().startsWith('socks5h://')) {
        remember(setRowErrors, row.id, t('Qoder CLI does not support socks5h:// proxies; use http:// instead', 'Qoder CLI 不支持 socks5h:// 代理，请改用 http://'))
        return
      }
      const env = envWithProxy(row.env, draft.proxy)
      const contextWindow = Number(draft.contextWindow) || 0
      const priority = clampInt(draft.priority, 1, 999, 1)
      const weight = clampInt(draft.weight, 1, 100, 1)
      const visibleModels = Array.isArray(draft.visibleModels) ? [...draft.visibleModels] : []
      remember(setRowErrors, row.id, null)
      setPending({ id: row.id, kind: 'save' })
      let status
      if (row.system === true) {
        status = await writeAccounts(declaredProfiles(rows), {
          systemProfile: {
            env,
            contextWindow,
            visibleModels,
            priority,
            weight,
          },
        })
      } else {
        const next = replaceProfile(declaredProfiles(rows), row.id, profileOf(row, { label: remark, env, contextWindow, visibleModels, priority, weight }))
        status = await writeAccounts(next)
      }
      setPending(null)
      if (status !== null) setEditorId(null)
    }

    /** 登录：`begin` 返回 `{ url }`，`complete` 收验证码/回调，`check` 轮询浏览器授权登录态。 */
    const beginLogin = async (row) => {
      if (!supportsLogin) return
      setPending({ id: row.id, kind: 'login' })
      remember(setRowErrors, row.id, null)
      remember(setRowNotices, row.id, null)
      remember(setCopiedLinks, row.id, false)
      try {
        const ticket = await login.begin(row)
        remember(setTickets, row.id, ticket && typeof ticket === 'object' ? ticket : { error: t('The sign-in did not start', '登录未启动') })
        if (ticket && typeof ticket === 'object' && ticket.error) remember(setRowErrors, row.id, String(ticket.error))
      } catch (error) {
        remember(setRowErrors, row.id, messageOf(error))
      } finally {
        setPending(null)
      }
    }

    const copyLoginUrl = async (row, url) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(url)
          remember(setCopiedLinks, row.id, true)
          setTimeout(() => remember(setCopiedLinks, row.id, false), 2000)
        }
      } catch { /* ignore clipboard permission denials */ }
    }

    const submitCode = async (row) => {
      if (!supportsLogin || typeof login.complete !== 'function') return
      const code = String(codes[row.id] || '').trim()
      if (code.length === 0) {
        remember(setRowErrors, row.id, t('Paste the authorization code first', '请先粘贴授权码'))
        return
      }
      setPending({ id: row.id, kind: 'code' })
      remember(setRowErrors, row.id, null)
      try {
        const result = await login.complete(row, code)
        if (result !== null && typeof result === 'object' && result.ok === true) {
          remember(setTickets, row.id, null)
          remember(setCodes, row.id, '')
          remember(setRowNotices, row.id, result.email
            ? t(`Signed in as ${result.email}`, `已登录 ${result.email}`)
            : t('Signed in', '已登录'))
          const status = await props.client.status()
          if (typeof props.onStatus === 'function') props.onStatus(status)
        } else {
          remember(setRowErrors, row.id, (result && result.error) || t('The sign-in did not finish', '登录未完成'))
        }
      } catch (error) {
        remember(setRowErrors, row.id, messageOf(error))
      } finally {
        setPending(null)
      }
    }

    const checkLogin = async (row) => {
      if (!supportsLogin || typeof login.check !== 'function') return
      setPending({ id: row.id, kind: 'check' })
      remember(setRowErrors, row.id, null)
      try {
        const result = await login.check(row)
        const status = result && typeof result === 'object' && Array.isArray(result.accounts)
          ? result
          : (result && typeof result === 'object' && result.status ? result.status : null)
        if (typeof props.onStatus === 'function' && status !== null) props.onStatus(status)
        const list = status && Array.isArray(status.accounts) ? status.accounts : []
        const updated = list.filter((entry) => entry && entry.id === row.id)[0]
        const email = (result && typeof result.email === 'string' && result.email.length > 0)
          ? result.email
          : (updated && typeof updated.email === 'string' && updated.email.length > 0 ? updated.email : '')
        if (email.length > 0) {
          remember(setTickets, row.id, null)
          remember(setCodes, row.id, '')
          remember(setRowNotices, row.id, t(`Signed in as ${email}`, `已登录 ${email}`))
        } else if (result && result.terminal === true) {
          remember(setTickets, row.id, null)
          remember(setCodes, row.id, '')
          remember(setRowErrors, row.id, (result && result.error) || t('Sign-in failed or expired', '登录失败或已过期'))
        } else {
          remember(setRowErrors, row.id, t('Not signed in yet — finish authorizing in your browser first', '尚未检测到登录态，请先在浏览器打开授权链接完成登录'))
        }
      } catch (error) {
        remember(setRowErrors, row.id, messageOf(error))
      } finally {
        setPending(null)
      }
    }

    const cancelLogin = async (row) => {
      if (!supportsLogin) return
      setPending({ id: row.id, kind: 'cancel' })
      try {
        if (typeof login.cancel === 'function') await login.cancel(row)
        remember(setTickets, row.id, null)
        remember(setCodes, row.id, '')
      } catch (error) {
        remember(setRowErrors, row.id, messageOf(error))
      } finally {
        setPending(null)
      }
    }

    const signedIn = (row) => typeof row.email === 'string' && row.email.length > 0
    const remarkOf = (row) => String((row && row.label) || '').trim()
    /**
     * Title of one account card: custom remark first; when empty, defaults to
     * the signed-in email/identity, or `Untitled` before sign-in.
     */
    const accountTitle = (row) => {
      const remark = remarkOf(row)
      if (row && row.system === true) {
        const isDefault = remark === '' || remark === 'This Mac' || remark === 'This PC'
        return isDefault ? t(remark || 'This Mac', '本机') : remark
      }
      return remark || (signedIn(row) ? row.email : t('Untitled', '未命名'))
    }
    /**
     * Secondary identity line. When a sandboxed account has no custom remark
     * and is signed in, its email is already the card title above, so avoid
     * repeating it on the subtitle line.
     */
    const identityText = (row) => {
      if (signedIn(row)) {
        return (row && row.system !== true && remarkOf(row).length === 0) ? null : row.email
      }
      if (row.email === '') return t('Not signed in', '未登录')
      return t('Sign-in state unknown', '登录状态未知')
    }

    // 浏览器授权登录面板打开期间，后台每 2.5s 自动轮询一次登录态，一旦完成即自动回填邮箱并收起面板。
    const openTicketIds = Object.keys(tickets).filter((key) => tickets[key] !== null && tickets[key] !== undefined).join(',')
    React.useEffect(() => {
      if (openTicketIds.length === 0 || !supportsLogin || typeof login.check !== 'function') return undefined
      let live = true
      const poll = async () => {
        for (const id of openTicketIds.split(',')) {
          if (!id || !live) continue
          const target = rows.filter((entry) => entry && entry.id === id)[0] || { id }
          try {
            const result = await login.check(target)
            if (!live) return
            const status = result && typeof result === 'object' && Array.isArray(result.accounts)
              ? result
              : (result && typeof result === 'object' && result.status ? result.status : null)
            const list = status && Array.isArray(status.accounts) ? status.accounts : []
            const updated = list.filter((entry) => entry && entry.id === id)[0]
            const email = (result && typeof result.email === 'string' && result.email.length > 0)
              ? result.email
              : (updated && typeof updated.email === 'string' && updated.email.length > 0 ? updated.email : '')
            if (email.length > 0) {
              if (typeof props.onStatus === 'function' && status !== null) props.onStatus(status)
              remember(setTickets, id, null)
              remember(setCodes, id, '')
              remember(setRowNotices, id, t(`Signed in as ${email}`, `已登录 ${email}`))
            } else if (result && result.terminal === true) {
              if (typeof props.onStatus === 'function' && status !== null) props.onStatus(status)
              remember(setTickets, id, null)
              remember(setCodes, id, '')
              remember(setRowErrors, id, (result && result.error) || t('Sign-in failed or expired', '登录失败或已过期'))
            }
          } catch { /* ignore transient poll errors */ }
        }
      }
      const handle = setInterval(() => { void poll() }, 2500)
      if (typeof handle?.unref === 'function') handle.unref()
      return () => {
        live = false
        clearInterval(handle)
      }
    }, [openTicketIds])
    const windowOptions = Array.isArray(props.windowOptions) ? props.windowOptions : []

    const schedBadge = (row) => {
      const p = clampInt(row.priority, 1, 999, 1)
      const w = clampInt(row.weight, 1, 100, 1)
      const label = w > 1 ? `P${p} · ×${w}` : `P${p}`
      return h('span', {
        className: 'dsh-acct-sched-badge',
        'data-acct-sched': `${p}:${w}`,
        title: t(`Priority ${p} · Weight ${w}`, `优先级 ${p} · 权重 ${w}`),
      }, label)
    }

    /** 弹窗编辑器：备注 + 优先级/权重 + 代理 + 上下文窗口 + 该账号的模型子集。 */
    const activeEditorRow = editorId === null ? null : (rows.filter((entry) => entry && entry.id === editorId)[0] || null)
    const accountEditorModal = () => {
      const row = activeEditorRow
      if (row === null) {
        return renderModal({ open: false, onClose: () => setEditorId(null), title: '' }, null)
      }
      const draft = draftFor(row)
      const pVal = clampInt(draft.priority, 1, 999, 1)
      const wVal = clampInt(draft.weight, 1, 100, 1)
      const footerNodes = [
        supportsLogin
          ? h('button', {
            key: 'relogin',
            type: 'button',
            className: 'dsh-acct-btn',
            disabled: busy,
            style: { marginRight: 'auto' },
            onClick: () => { setEditorId(null); void beginLogin(row) },
          }, running(row.id, 'login') ? '…' : t('Sign in again', '重新登录'))
          : null,
        h('button', {
          key: 'cancel',
          type: 'button',
          className: 'dsh-acct-btn',
          disabled: busy,
          onClick: () => setEditorId(null),
        }, t('Cancel', '取消')),
        h('button', {
          key: 'save',
          type: 'button',
          className: 'dsh-acct-btn dsh-acct-btn-primary',
          disabled: busy,
          onClick: () => void saveEditor(row),
        }, running(row.id, 'save') ? '…' : t('Save', '保存')),
      ].filter(Boolean)

      return renderModal({
        open: true,
        onClose: () => { if (!busy) setEditorId(null) },
        title: t(`Edit account · ${accountTitle(row)}`, `编辑账号 · ${accountTitle(row)}`),
        closeLabel: t('Close', '关闭'),
        className: 'dsh-acct-modal',
        footer: footerNodes,
      },
      h('div', { className: 'dsh-acct-editor', 'data-acct-editor-modal': row.id },
        row.system === true ? null : h('label', { className: 'dsh-acct-field' },
          h('span', { className: 'dsh-acct-label' }, t('Remark', '备注名称')),
          h('input', {
            type: 'text',
            className: 'dsh-acct-input',
            value: draft.remark,
            'aria-label': t('Account remark', '账号备注'),
            placeholder: signedIn(row) ? row.email : t('Optional display name', '可选，留空默认显示邮箱'),
            disabled: busy,
            onChange: (event) => setDraft(row, { remark: event.target.value ?? '' }),
            style: { flex: '1 1 200px' },
          })),
        h('div', { className: 'dsh-acct-grid2' },
          h('div', { className: 'dsh-acct-stat-box' },
            h('span', { className: 'dsh-acct-stat-label' }, t('Priority', '优先级')),
            h('div', { className: 'dsh-acct-stepper' },
              h('button', {
                type: 'button',
                className: 'dsh-acct-step-btn',
                'aria-label': t('Raise priority', '提高优先级'),
                disabled: busy || pVal <= 1,
                onClick: () => setDraft(row, { priority: Math.max(1, pVal - 1) }),
              }, '−'),
              h('input', {
                type: 'number',
                min: 1,
                max: 999,
                className: 'dsh-acct-input dsh-acct-step-input',
                'aria-label': t('Priority', '优先级'),
                value: String(draft.priority),
                disabled: busy,
                onChange: (event) => setDraft(row, { priority: event.target.value === '' ? 1 : clampInt(event.target.value, 1, 999, pVal) }),
              }),
              h('button', {
                type: 'button',
                className: 'dsh-acct-step-btn',
                'aria-label': t('Lower priority', '降低优先级'),
                disabled: busy || pVal >= 999,
                onClick: () => setDraft(row, { priority: Math.min(999, pVal + 1) }),
              }, '+')),
            h('p', { className: 'dsh-acct-stat-hint' }, t('Smaller runs first (1 > 2)', '数值越小越优先调度（1 优先于 2）'))),
          h('div', { className: 'dsh-acct-stat-box' },
            h('span', { className: 'dsh-acct-stat-label' }, t('Weight', '权重')),
            h('div', { className: 'dsh-acct-stepper' },
              h('button', {
                type: 'button',
                className: 'dsh-acct-step-btn',
                'aria-label': t('Decrease weight', '减小权重'),
                disabled: busy || wVal <= 1,
                onClick: () => setDraft(row, { weight: Math.max(1, wVal - 1) }),
              }, '−'),
              h('input', {
                type: 'number',
                min: 1,
                max: 100,
                className: 'dsh-acct-input dsh-acct-step-input',
                'aria-label': t('Weight', '权重'),
                value: String(draft.weight),
                disabled: busy,
                onChange: (event) => setDraft(row, { weight: event.target.value === '' ? 1 : clampInt(event.target.value, 1, 100, wVal) }),
              }),
              h('button', {
                type: 'button',
                className: 'dsh-acct-step-btn',
                'aria-label': t('Increase weight', '增大权重'),
                disabled: busy || wVal >= 100,
                onClick: () => setDraft(row, { weight: Math.min(100, wVal + 1) }),
              }, '+')),
            h('p', { className: 'dsh-acct-stat-hint' }, t('Load share within same priority', '同优先级下按权重比例分配会话')))),
        h('label', { className: 'dsh-acct-field' },
          h('span', { className: 'dsh-acct-label' }, t('Proxy', '代理')),
          h('input', {
            type: 'text',
            className: 'dsh-acct-input',
            value: draft.proxy,
            'aria-label': t('Proxy', '代理'),
            placeholder: t('http://host:port (socks5h:// unsupported)', 'http://主机:端口（不支持 socks5h://）'),
            disabled: busy,
            onChange: (event) => setDraft(row, { proxy: event.target.value ?? '' }),
            style: { flex: '1 1 160px' },
          })),
        windowOptions.length === 0 ? null : h('div', { className: 'dsh-acct-field' },
          h('span', { className: 'dsh-acct-label' }, t('Window', '上下文')),
          ...windowOptions.map((option) => h('button', {
            key: String(option.value),
            type: 'button',
            className: draft.contextWindow === option.value ? 'dsh-acct-btn dsh-acct-btn-primary' : 'dsh-acct-btn',
            'aria-pressed': draft.contextWindow === option.value,
            disabled: busy,
            onClick: () => setDraft(row, { contextWindow: option.value }),
          }, option.label))),
        typeof props.accountAdapter === 'function'
          ? h(MS.ModelSelectionBlock, {
            adapter: props.accountAdapter(row),
            disabled: busy,
            compact: true,
            draftIds: draft.visibleModels,
            onDraftChange: (nextIds) => setDraft(row, { visibleModels: nextIds }),
          })
          : null,
        rowErrors[row.id] ? h('p', { role: 'alert', className: 'dsh-acct-error' }, rowErrors[row.id]) : null))
    }

    /** 登录交接面板：浏览器授权链接 + 验证码输入（可选）+ 自动轮询检测。 */
    const loginPanel = (row) => {
      const ticket = tickets[row.id]
      if (ticket === undefined || ticket === null) return null
      const hasCodeStep = typeof login.complete === 'function'
      const hasCheckStep = typeof login.check === 'function'
      return h('div', { className: 'dsh-acct-login' },
        ticket.url === undefined ? null : h('div', null,
          h('span', null, t('Open this page in any browser to finish signing in: ', '在任意浏览器打开下方授权链接完成登录：')),
          h('a', { href: ticket.url, target: '_blank', rel: 'noreferrer' }, ticket.url)),
        !hasCodeStep ? null : h('div', { className: 'dsh-acct-field' },
          h('input', {
            type: 'text',
            className: 'dsh-acct-input',
            value: codes[row.id] || '',
            'aria-label': t('Authorization code', '授权码'),
            placeholder: t('Authorization code', '授权码'),
            disabled: busy,
            onChange: (event) => remember(setCodes, row.id, event.target.value ?? ''),
            style: { flex: '1 1 160px' },
          }),
          h('button', {
            type: 'button',
            className: 'dsh-acct-btn dsh-acct-btn-primary dsh-acct-btn-add',
            disabled: busy,
            onClick: () => void submitCode(row),
          }, running(row.id, 'code') ? '…' : t('Submit', '提交'))),
        h('div', { className: 'dsh-acct-actions', style: { justifyContent: 'flex-end' } },
          ticket.url !== undefined ? h('button', {
            type: 'button',
            className: 'dsh-acct-btn',
            disabled: busy,
            onClick: () => void copyLoginUrl(row, ticket.url),
          }, copiedLinks[row.id] ? t('Copied', '已复制') : t('Copy link', '复制链接')) : null,
          hasCheckStep ? h('button', {
            type: 'button',
            className: 'dsh-acct-btn dsh-acct-btn-primary',
            disabled: busy,
            onClick: () => void checkLogin(row),
          }, running(row.id, 'check') ? '…' : t('Check sign-in', '检测登录')) : null,
          h('button', {
            type: 'button',
            className: 'dsh-acct-btn',
            disabled: busy,
            onClick: () => void cancelLogin(row),
          }, t('Cancel', '取消'))))
    }

    const accountCard = (row) =>
      h('div', { key: row.id, className: 'dsh-acct-card', 'data-acct-row': row.id, style: row.enabled === false ? { opacity: 0.68 } : undefined },
        h('div', { className: 'dsh-acct-row' },
          h('div', { className: 'dsh-acct-identity' },
            h('span', { className: 'dsh-acct-avatar' }, avatarIcon(row)),
            h('div', { className: 'dsh-acct-meta' },
              h('div', { className: 'dsh-acct-line' },
                editingId === row.id
                  ? h('input', {
                    type: 'text',
                    className: 'dsh-acct-input',
                    value: editValue,
                    autoFocus: !isCoarsePointer(),
                    'aria-label': t('Remark', '备注名称'),
                    disabled: busy,
                    onChange: (event) => setEditValue(event.target.value ?? ''),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') { event.preventDefault(); void commitRename(row) }
                      if (event.key === 'Escape') setEditingId(null)
                    },
                    onBlur: () => void commitRename(row),
                    style: { fontWeight: 500, flex: '1 1 180px' },
                  })
                  : h('span', {
                    className: 'dsh-acct-name',
                    title: row.system === true ? undefined : t('Click to rename', '点击修改备注'),
                    onClick: row.system === true ? undefined : () => beginRename(row),
                  }, accountTitle(row)),
                row.system === true ? h('span', { className: 'dsh-acct-badge dsh-acct-badge-system' }, t('Machine', '本机')) : null,
                schedBadge(row),
                h('span', { className: 'dsh-acct-badge' },
                  h('span', { className: 'dsh-acct-dot', style: { background: stateColor(row.state) } }),
                  stateText(row.state))),
              h('div', { className: 'dsh-acct-sub' },
                identityText(row) === null ? null : h('span', null, identityText(row)),
                h('span', null, t(`${Number(row.sessions) || 0} sessions`, `${Number(row.sessions) || 0} 会话`)),
                Array.isArray(row.visibleModels) && row.visibleModels.length > 0
                  ? h('span', null, t(`Routes ${row.visibleModels.length} models`, `限 ${row.visibleModels.length} 个模型`))
                  : (row.system === true || signedIn(row)
                    ? h('span', null, t('All global models', '跟随全局模型'))
                    : null)))),
          h('div', { className: 'dsh-acct-actions' },
            quotaSpec !== null && (row.system === true || signedIn(row))
              ? h('button', {
                type: 'button',
                className: 'dsh-acct-btn',
                'aria-pressed': !!openQuotas[row.id],
                disabled: busy,
                onClick: () => toggleAccountQuota(row),
              }, quotaSpec.label || t('Quota', '额度'), miniChevron(!!openQuotas[row.id]))
              : null,
            row.system === true ? null : h('button', {
              type: 'button',
              className: 'dsh-acct-btn',
              disabled: busy,
              onClick: () => void toggleAccount(row),
            }, running(row.id, 'toggle') ? '…' : row.enabled === false ? t('Enable', '启用') : t('Disable', '停用')),
            h('button', {
              type: 'button',
              className: 'dsh-acct-btn',
              disabled: busy,
              onClick: () => openEditor(row),
            }, t('Edit', '编辑')),
            supportsLogin && !signedIn(row) ? h('button', {
              type: 'button',
              className: 'dsh-acct-btn',
              disabled: busy,
              onClick: () => void beginLogin(row),
            }, running(row.id, 'login') ? '…' : t('Sign in', '登录')) : null,
            row.system === true ? null : h('button', {
              type: 'button',
              className: 'dsh-acct-btn dsh-acct-btn-danger',
              disabled: busy,
              onClick: () => void removeAccount(row),
            }, running(row.id, 'remove') ? '…' : t('Remove', '删除')))),
        quotaSpec !== null && openQuotas[row.id]
          ? h('div', { className: 'dsh-acct-quota', 'data-acct-quota': row.id },
            h('div', { className: 'dsh-acct-quota-head' },
              h('span', { className: 'dsh-acct-quota-title' }, quotaSpec.detailTitle || t('Account quota', '账号额度')),
              h('button', {
                type: 'button',
                className: 'dsh-acct-quota-refresh',
                disabled: busy || !!quotaLoading[row.id],
                onClick: () => void loadAccountQuota(row, true),
              }, quotaLoading[row.id] ? '…' : t('Refresh', '刷新'))),
            quotaSpec.render(quotaData[row.id], row, !!quotaLoading[row.id]))
          : null,
        loginPanel(row),
        rowErrors[row.id] && editorId !== row.id ? h('p', { role: 'alert', className: 'dsh-acct-error' }, rowErrors[row.id]) : null,
        rowNotices[row.id] ? h('p', { role: 'status', className: 'dsh-acct-notice' }, rowNotices[row.id]) : null,
        row.error ? h('p', { role: 'alert', className: 'dsh-acct-error' }, row.error) : null)

    const hasHeaderActions = props.headerActions !== undefined && props.headerActions !== null && props.headerActions !== false
    const hasHeaderBanner = props.headerBanner !== undefined && props.headerBanner !== null && props.headerBanner !== false

    return h('section', { className: 'dsh-acct', 'aria-label': t('Accounts', '账号') },
      h('div', { className: 'dsh-acct-head' },
        h('span', { className: 'dsh-acct-title' }, t('Accounts', '账号')),
        hasHeaderActions
          ? h('div', { className: 'dsh-acct-head-right' },
            props.headerActions,
            h('span', { className: 'dsh-acct-count' }, t(`${rows.length} configured`, `共 ${rows.length} 个`)))
          : h('span', { className: 'dsh-acct-count' }, t(`${rows.length} configured`, `共 ${rows.length} 个`))),
      hasHeaderBanner ? props.headerBanner : null,
      rows.length === 0
        ? h('p', { className: 'dsh-acct-empty' }, t('No account is configured yet.', '还没有配置账号'))
        : h('div', { className: 'dsh-acct-list' }, ...rows.map(accountCard)),
      // 输入框与添加按钮严格等高（34px），视觉收口对齐。
      h('div', { className: 'dsh-acct-field' },
        h('input', {
          type: 'text',
          className: 'dsh-acct-input',
          value: draftRemark,
          'aria-label': t('Remark (optional)', '备注名称（可选）'),
          placeholder: t('Remark (optional)', '备注名称（可选）'),
          disabled: busy,
          onChange: (event) => { setDraftRemark(event.target.value ?? ''); setDraftError(null) },
          onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); void addAccount() } },
          style: { flex: '1 1 200px' },
        }),
        h('button', {
          type: 'button',
          className: 'dsh-acct-btn dsh-acct-btn-primary dsh-acct-btn-add',
          disabled: busy,
          onClick: () => void addAccount(),
        }, pendingId === '__add__' ? '…' : t('Add account', '添加账号'))),
      draftError ? h('p', { role: 'alert', className: 'dsh-acct-error' }, draftError) : null,
      panelError ? h('p', { role: 'alert', className: 'dsh-acct-error' }, panelError) : null,
      accountEditorModal())
  }

  return {
    version: ACCOUNT_PANEL_VERSION,
    CSS,
    AccountsPanel,
    // 纯函数导出，供单元测试直接覆盖归一化逻辑。
    util: { envWithProxy, proxyOf, profileOf, declaredProfiles, replaceProfile, accountGlyph, stateColor },
  }
}
