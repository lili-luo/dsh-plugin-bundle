;(() => {
/**
 * 共享的「模型选择」模块（浏览器半）——CodeBuddy / Cursor / Antigravity 三个 ACP
 * 提供商共用。
 *
 * 用法（各插件 build 会把本文件拼在 `src/client.js` 前面，因此这里**只能**定义
 * 工厂函数，不得引用宿主作用域的任何符号）：
 *
 * ```js
 * const { Modal, Button } = require('@deepseek-ai/dsh-client-ui-primitives')
 * const MS = createModelSelection({ React, h, t, Modal, Button })
 * // 供应商级
 * h(MS.ModelSelectionBlock, {
 *   adapter: MS.providerAdapter({ client, field: 'visibleModels' }),
 *   onStatus: (next) => setStatus(next),
 * })
 * // 账号级（子集：候选只来自供应商已启用的模型）
 * h(MS.ModelSelectionBlock, {
 *   adapter: MS.accountAdapter({ client, accountId, providerVisible }),
 * })
 * ```
 *
 * 交互分两层：
 *   · 卡片行内直接操作：每行右侧带一键移除按钮（保留至少 1 个模型），卡片底部支持
 *     本地零网络展开/添加未选模型，日常删改无需先点「获取可用模型」弹窗；
 *   · 弹窗批量选择与远程同步：「获取可用模型」用于向端点同步目录并批量搜索勾选。
 *
 * 约束：插件测试沙箱是手写 mini-React，**没有 Set / Map / useMemo**，故一律用数组。
 */
function createModelSelection(deps) {
  const MODEL_SELECTION_VERSION = 1
  const { React, h, t, Modal, Button, IconCloseOutlineRegular, IconPlusOutlineRegular } = deps

  /** 区块与弹窗的样式，由宿主插件拼进自己的样式表。 */
  const CSS = `
.dsh-modelselection { display: flex; flex-direction: column; gap: 8px; padding: 0; min-width: 0; }
.dsh-modelselection-compact { gap: 6px; }
.dsh-modelselection-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 0 2px; min-height: 26px; }
.dsh-modelselection-title { font-size: 14px; font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.dsh-modelselection-compact .dsh-modelselection-title { font-size: 13px; }
.dsh-modelselection-desc { margin: -2px 2px 2px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-tertiary, currentColor); }
.dsh-modelselection-compact .dsh-modelselection-desc { font-size: 11.5px; line-height: 16px; margin: -2px 2px 0; }
.dsh-modelselection-meta { font-size: 11px; line-height: 18px; padding: 2px 9px; border-radius: 999px; corner-shape: round; background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent)); color: var(--dsw-alias-label-tertiary, currentColor); font-variant-numeric: tabular-nums; }
.dsh-modelselection-meta-custom { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent) !important; color: var(--dsw-alias-state-business-primary) !important; font-weight: 500; }
.dsh-modelselection-actions { margin-left: auto; display: flex; gap: 6px; align-items: center; }
.dsh-modelselection-rows { display: flex; flex-direction: column; padding: 2px 6px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent)); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent)); max-height: 296px; overflow-y: auto; }
.dsh-modelselection-compact .dsh-modelselection-rows { max-height: 220px; border-radius: var(--dsw-radius-md); }
.dsh-modelselection-row { display: flex; align-items: center; gap: 10px; font-size: 13px; min-height: 36px; padding: 3px 6px 3px 10px; min-width: 0; }
.dsh-modelselection-row + .dsh-modelselection-row, .dsh-modelselection-footer { border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent)); }
.dsh-modelselection-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; color: var(--dsw-alias-label-primary, inherit); white-space: nowrap; flex-shrink: 0; }
.dsh-modelselection-name { margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-tertiary, currentColor); text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.dsh-modelselection-effort { margin-left: 8px; font-size: 11px; color: var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary, currentColor)); font-variant-numeric: tabular-nums; }
.dsh-modelselection-remove { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; flex: 0 0 26px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary, currentColor); opacity: .62; cursor: pointer; transition: background 120ms ease, color 120ms ease, opacity 120ms ease; }
@media (hover: hover) { .dsh-modelselection-remove:hover:not(:disabled) { opacity: 1; color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-interactive-bg-hover-danger); } }
.dsh-modelselection-remove:focus-visible { outline: none; opacity: 1; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-modelselection-remove:disabled { opacity: .2; cursor: default; }
.dsh-modelselection-footer { display: flex; flex-direction: column; padding: 2px 0; }
.dsh-modelselection-add-trigger { box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px; padding: 4px 10px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-state-business-primary); font: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer; text-align: left; transition: background 120ms ease; }
.dsh-modelselection-add-trigger > svg, .dsh-modelselection-add-option > svg { flex-shrink: 0; }
@media (hover: hover) { .dsh-modelselection-add-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); } }
.dsh-modelselection-add-trigger:disabled { opacity: .45; cursor: default; }
.dsh-modelselection-add-drawer { display: flex; flex-direction: column; margin: 2px 4px 4px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent)); }
.dsh-modelselection-add-option { box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 2px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary, inherit); font: inherit; font-size: 12.5px; cursor: pointer; text-align: left; }
@media (hover: hover) { .dsh-modelselection-add-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)); } }
.dsh-modelselection-add-option:disabled { opacity: .45; cursor: default; }
.dsh-modelselection-global-off { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 4px; border-top: 0.5px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent)); font-size: 11px; color: var(--dsw-alias-label-tertiary, currentColor); }
.dsh-modelselection-global-off-chip { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, currentColor 5%, transparent); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; opacity: .72; }
.dsh-modelselection-empty { font-size: 12px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 0; padding: 12px 14px; border-radius: var(--dsw-radius-lg); border: 0.5px dashed var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent)); }
.dsh-modelselection-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; margin: 0; padding: 0 2px; }
.dsh-modelselection-toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.dsh-modelselection-search { flex: 1; font: inherit; font-size: 13px; height: 34px; box-sizing: border-box; padding: 0 10px; border-radius: var(--dsw-radius-sm); border: 0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 20%, transparent)); background: var(--dsw-alias-bg-layer-3, transparent); color: inherit; outline: none; }
.dsh-modelselection-search:focus-visible { border-color: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent); }
.dsh-modelselection-list { list-style: none; margin: 0; padding: 2px 0; max-height: 46vh; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
.dsh-modelselection-item { display: flex; align-items: center; border-radius: var(--dsw-radius-sm); font-size: 13px; }
@media (hover: hover) { .dsh-modelselection-item:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); } }
.dsh-modelselection-item-label { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; cursor: pointer; min-width: 0; box-sizing: border-box; }
.dsh-modelselection-item code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; white-space: nowrap; flex-shrink: 0; }
.dsh-modelselection-item .dsh-modelselection-name { margin-left: auto; }
.dsh-modelselection-nomatch { font-size: 13px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 12px 0; }
`

  const INLINE_ADD_LIMIT = 8

  /** 思考强度（DSH effort id）的本地化名称。 */
  const EFFORT_LABELS = {
    off: () => t('Off', '关'),
    minimal: () => t('Minimal', '极低'),
    low: () => t('Low', '低'),
    medium: () => t('Medium', '中'),
    high: () => t('High', '高'),
    xhigh: () => t('Extra high', '超高'),
    max: () => t('Max', '最大'),
  }

  /** 候选声明的思考强度（升序）→ 区间文字「思考 低–最大」与完整列表；未声明时为 null。 */
  function effortSummaryOf(candidate) {
    const efforts = candidate && Array.isArray(candidate.efforts)
      ? candidate.efforts.filter((effort) => Object.prototype.hasOwnProperty.call(EFFORT_LABELS, effort))
      : []
    if (efforts.length === 0) return null
    const names = efforts.map((effort) => EFFORT_LABELS[effort]())
    const range = names.length === 1 ? names[0] : `${names[0]}–${names[names.length - 1]}`
    return {
      text: t(`Thinking ${range}`, `思考 ${range}`),
      title: t(`Thinking levels: ${names.join(' / ')}`, `思考强度：${names.join(' / ')}`),
    }
  }

  /** 行右侧的名称列：显示名（与 id 相同时省略）加思考强度区间。 */
  function nameCell(candidate, id) {
    const name = candidate && candidate.name && candidate.name !== id ? candidate.name : ''
    const effort = effortSummaryOf(candidate)
    return h('span', {
      className: 'dsh-modelselection-name',
      title: effort === null ? (name || undefined) : (name ? `${name} · ${effort.title}` : effort.title),
    }, name, effort === null ? null : h('span', { className: 'dsh-modelselection-effort' }, effort.text))
  }

  const closeIcon = () => (typeof IconCloseOutlineRegular === 'function'
    ? h(IconCloseOutlineRegular, { size: 14 })
    : h('svg', {
      viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M6 6l12 12M18 6L6 18',
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round',
    })))

  const plusIcon = () => (typeof IconPlusOutlineRegular === 'function'
    ? h(IconPlusOutlineRegular, { size: 14 })
    : h('svg', {
      viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M12 5v14M5 12h14',
      stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round',
    })))

  // ── 选择代数（纯函数：三个插件共用同一份行为，测试只测这一份）─────────────

  /** 候选列表：数据源没给就是空。 */
  function candidatesOf(adapter, status) {
    if (!adapter || typeof adapter.candidates !== 'function') return []
    const list = adapter.candidates(status)
    return Array.isArray(list) ? list : []
  }

  /** 基线勾选集合（数据源默认值，通常是「已启用」的 id）。 */
  function checkedOf(adapter, status, candidates) {
    if (adapter && typeof adapter.checked === 'function') {
      const list = adapter.checked(status)
      return Array.isArray(list) ? list : []
    }
    return candidates.filter((candidate) => candidate.enabled !== false).map((candidate) => candidate.id)
  }

  /** 当前是否勾选：基线 XOR 本次翻动。 */
  function isPicked(id, checked, flipped) {
    return (checked.indexOf(id) >= 0) !== (flipped.indexOf(id) >= 0)
  }

  /** 当前勾选的全部 id。 */
  function pickedIdsOf(candidates, checked, flipped) {
    return candidates.filter((candidate) => isPicked(candidate.id, checked, flipped)).map((candidate) => candidate.id)
  }

  /** 搜索匹配 id 或显示名（大小写无关的子串）。 */
  function matchesQuery(candidate, normalizedQuery) {
    if (normalizedQuery.length === 0) return true
    if (String(candidate.id).toLowerCase().indexOf(normalizedQuery) >= 0) return true
    return typeof candidate.name === 'string' && candidate.name.toLowerCase().indexOf(normalizedQuery) >= 0
  }

  /** 翻转一个 id。 */
  function toggleId(flipped, id) {
    return flipped.indexOf(id) >= 0 ? flipped.filter((item) => item !== id) : flipped.concat([id])
  }

  /** 全选 / 取消全选：只作用于可见项。 */
  function toggleVisible(flipped, visible, checked) {
    const allVisiblePicked = visible.length > 0 && visible.every((candidate) => isPicked(candidate.id, checked, flipped))
    const target = !allVisiblePicked
    let next = flipped.slice()
    for (const candidate of visible) {
      const has = next.indexOf(candidate.id) >= 0
      if ((checked.indexOf(candidate.id) >= 0) === target) {
        if (has) next = next.filter((item) => item !== candidate.id)
      } else if (!has) {
        next = next.concat([candidate.id])
      }
    }
    return next
  }

  /** 账号级子集：候选只保留供应商已启用的 id（供应商空清单 = 全部启用）。 */
  function subsetOf(candidates, providerVisible) {
    if (!Array.isArray(providerVisible) || providerVisible.length === 0) {
      return candidates.filter((candidate) => candidate.enabled !== false)
    }
    return candidates.filter((candidate) => providerVisible.indexOf(candidate.id) >= 0)
  }

  // ── 数据源适配 ────────────────────────────────────────────────────────

  /**
   * 供应商级：读写插件自身的一个可见性字段。
   * @param options.client - 插件 remote 客户端（status / warmup / configure）。
   * @param options.field - 写入的配置字段（`visibleModels` 或 `enabledModels`）。
   * @param options.resetPatch - 「恢复默认」写入的补丁，缺省为 `{ [field]: [] }`。
   * @param options.title - 区块标题，缺省「模型」。
   * @param options.subtitle - 标题旁的补充说明。
   */
  function providerAdapter(options) {
    const client = options.client
    const field = options.field
    const candidates = (status) => (status && Array.isArray(status.availableModels) ? status.availableModels : [])
    return {
      title: options.title || t('Exposed models', '对外可用模型'),
      subtitle: options.subtitle,
      description: options.description !== undefined
        ? options.description
        : t(
          'Controls which models appear in the composer picker; turning a model off hides it across all accounts.',
          '控制对话模型菜单中展示的模型；在此关闭后全局隐藏，所有账号均不再对外提供。',
        ),
      candidates,
      checked: (status) => candidates(status).filter((model) => model.enabled !== false).map((model) => model.id),
      load: () => client.status(),
      fetch: () => client.warmup(),
      apply: (ids) => client.configure({ [field]: ids }),
      reset: () => client.configure(options.resetPatch || { [field]: [] }),
    }
  }

  /**
   * 账号级：候选来自「该账号真实支持的模型 ∩ 全局已启用模型」，写回该账号自己的清单。
   * 空数组表示「跟随全局（不额外限制）」。
   */
  function accountAdapter(options) {
    const client = options.client
    const accountId = options.accountId
    const field = options.accountField || 'visibleModels'
    const accountsOf = (status) => (status && Array.isArray(status.accounts) ? status.accounts : [])
    const rawAccountBase = (status) => {
      const account = accountsOf(status).filter((entry) => entry && entry.id === accountId)[0]
      return account && Array.isArray(account.availableModels) && account.availableModels.length > 0
        ? account.availableModels
        : (status && Array.isArray(status.availableModels) ? status.availableModels : [])
    }
    const candidates = (status) => subsetOf(
      rawAccountBase(status),
      status && Array.isArray(status.visibleModels) ? status.visibleModels : [],
    )
    const globallyHidden = (status) => {
      const activeIds = candidates(status).map((c) => c.id)
      return rawAccountBase(status).filter((item) => activeIds.indexOf(item.id) < 0)
    }
    const submit = (status, ids) => {
      if (typeof options.submit === 'function') return options.submit(status, ids)
      if (typeof options.writeAccounts !== 'function') return Promise.resolve(status)
      return client.configure({ accounts: options.writeAccounts(status, accountId, ids) })
    }
    return {
      title: options.title || t('Routable models', '账号调度模型'),
      description: options.description !== undefined
        ? options.description
        : t(
          'Limits which models the scheduler routes to this account; unchecked models route to other accounts.',
          '限定调度器允许分派给该账号的模型；未勾选的模型自动交由池内其他账号承接。',
        ),
      candidates,
      globallyHidden,
      checked: (status) => {
        const account = accountsOf(status).filter((entry) => entry && entry.id === accountId)[0]
        const own = account && Array.isArray(account[field]) ? account[field] : []
        const offeredIds = candidates(status).map((candidate) => candidate.id)
        if (own.length === 0) return offeredIds
        return own.filter((id) => offeredIds.indexOf(id) >= 0)
      },
      load: () => client.status(),
      fetch: () => (typeof options.fetch === 'function' ? options.fetch() : client.warmup()),
      apply: (ids, status) => submit(status, ids),
      reset: (status) => submit(status, []),
    }
  }

  // ── 区块 ──────────────────────────────────────────────────────────────

  /**
   * 模型选择区块：
   *   1. 已启用模型直接在卡片内每行展示，右侧带一键移除按钮（无需弹窗）；
   *   2. 有未启用模型时，卡片底部提供本地零延迟「+ 添加模型」（候选较少时原地展开即点即加，候选较多时秒开搜索弹窗）；
   *   3. 顶部「获取可用模型」用于向服务端同步最新目录并打开批量选择弹窗。
   * @param props.adapter - 见 {@link providerAdapter} / {@link accountAdapter}。
   * @param props.disabled - 额外禁用（父级写入中、只读部署等）。
   * @param props.compact - 紧凑版：账号编辑器内使用。
   * @param props.onStatus - 可选回调，状态更新后同步通知父组件。
   */
  function ModelSelectionBlock(props) {
    const adapter = props.adapter
    const adapterRef = React.useRef(adapter)
    adapterRef.current = adapter
    const seqRef = React.useRef(0)
    const [status, setStatus] = React.useState(null)
    const [busy, setBusy] = React.useState(false)
    const [failure, setFailure] = React.useState(null)
    const [open, setOpen] = React.useState(false)
    const [addingInline, setAddingInline] = React.useState(false)
    const [query, setQuery] = React.useState('')
    const [flipped, setFlipped] = React.useState([])
    const externalDisabled = props.disabled === true
    const isCompact = props.compact === true
    const isDraftControlled = Array.isArray(props.draftIds) && typeof props.onDraftChange === 'function'
    // On the Models settings page (`settings.models.provider-card`), stay
    // collapsed like DeepSeek / AxonHub until the user clicks Edit (`open === true`).
    const collapsedOnModelsPage = props.provider !== undefined && props.open === false

    const publishStatus = (next) => {
      setStatus(next)
      setFailure(next && next.error ? String(next.error) : null)
      if (typeof props.onStatus === 'function' && next !== null && typeof next === 'object') {
        props.onStatus(next)
      }
    }

    const run = async (kind) => {
      const target = adapterRef.current
      const seq = ++seqRef.current
      setBusy(true)
      try {
        const next = kind === 'fetch' ? await target.fetch() : await target.load()
        if (seq === seqRef.current) publishStatus(next)
        return next || null
      } catch (error) {
        if (seq === seqRef.current) setFailure(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (seq === seqRef.current) setBusy(false)
      }
    }

    React.useEffect(() => {
      if (!collapsedOnModelsPage) void run('load')
    }, [collapsedOnModelsPage])

    const candidates = candidatesOf(adapter, status)
    const candidateIds = candidates.map((c) => c.id)
    const globallyHidden = adapter && typeof adapter.globallyHidden === 'function' ? adapter.globallyHidden(status) : []
    const checked = isDraftControlled
      ? (props.draftIds.length === 0
        ? candidateIds
        : candidateIds.filter((id) => props.draftIds.indexOf(id) >= 0))
      : checkedOf(adapter, status, candidates)
    const picked = pickedIdsOf(candidates, checked, flipped)
    const unpicked = candidates.filter((candidate) => checked.indexOf(candidate.id) < 0)
    const customized = isDraftControlled
      ? (props.draftIds.length > 0 && checked.length < candidates.length)
      : ((adapter && typeof adapter.checked === 'function')
        ? checked.length !== candidates.length
        : candidates.some((model) => model.enabled === false))

    const close = () => { setOpen(false); setQuery(''); setFlipped([]) }

    const applyIds = async (nextIds) => {
      if (nextIds.length === 0) return null
      const target = adapterRef.current
      const seq = ++seqRef.current
      setBusy(true)
      try {
        const next = await target.apply(nextIds, status)
        if (seq === seqRef.current) publishStatus(next)
        return next
      } catch (error) {
        if (seq === seqRef.current) setFailure(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (seq === seqRef.current) setBusy(false)
      }
    }

    const resetModels = async () => {
      if (isDraftControlled) {
        setAddingInline(false)
        props.onDraftChange([])
        return null
      }
      const target = adapterRef.current
      const seq = ++seqRef.current
      setBusy(true)
      try {
        const next = await target.reset(status)
        if (seq === seqRef.current) {
          setAddingInline(false)
          publishStatus(next)
        }
        return next
      } catch (error) {
        if (seq === seqRef.current) setFailure(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (seq === seqRef.current) setBusy(false)
      }
    }

    /** 行内直接移除单个模型（保留至少 1 个启用项）。 */
    const removeInline = async (id) => {
      const nextIds = checked.filter((item) => item !== id)
      if (nextIds.length === 0) return
      if (isDraftControlled) {
        props.onDraftChange(nextIds)
        return
      }
      await applyIds(nextIds)
    }

    /** 行内直接加回单个模型，按原候选顺序排列。 */
    const addInline = async (id) => {
      if (checked.indexOf(id) >= 0) return
      const nextSet = checked.concat([id])
      const ordered = candidates.filter((candidate) => nextSet.indexOf(candidate.id) >= 0).map((candidate) => candidate.id)
      if (isDraftControlled) {
        props.onDraftChange(ordered.length >= candidates.length ? [] : ordered)
        if (ordered.length >= candidates.length) setAddingInline(false)
        return
      }
      const next = await applyIds(ordered)
      if (next !== null && ordered.length >= candidates.length) {
        setAddingInline(false)
      }
    }

    /** 本地零网络打开选择弹窗（用于候选较多时的批量增删）。 */
    const openLocalPicker = () => {
      setQuery('')
      setFlipped([])
      setOpen(true)
    }

    /** 同步远程端点目录并打开选择模型弹窗（供应商级与账号级统一交互）。 */
    const fetchModels = async () => {
      if (candidates.length > 0) {
        setQuery('')
        setFlipped([])
        setOpen(true)
        void run('fetch')
        return
      }
      const next = await run('fetch')
      if (next === null) return
      const list = candidatesOf(adapter, next)
      if (list.length === 0) {
        setFailure(t('This provider reported no models; try again later.', '该提供商没有上报任何模型，请稍后再试'))
        return
      }
      setQuery('')
      setFlipped([])
      setOpen(true)
    }

    const adopt = async () => {
      if (picked.length === 0) return
      if (isDraftControlled) {
        const ordered = candidateIds.filter((cid) => picked.indexOf(cid) >= 0)
        props.onDraftChange(ordered.length >= candidates.length ? [] : ordered)
        setAddingInline(false)
        close()
        return
      }
      if (await applyIds(picked) !== null) close()
    }

    const normalized = query.trim().toLowerCase()
    const visible = candidates.filter((candidate) => matchesQuery(candidate, normalized))
    const allVisiblePicked = visible.length > 0 && visible.every((candidate) => isPicked(candidate.id, checked, flipped))

    const summary = busy && !open
      ? t('Updating…', '正在更新…')
      : candidates.length === 0
        ? t('No catalog fetched yet', '尚未获取模型目录')
        : customized
          ? t(`${checked.length} of ${candidates.length} models selected`, `已选 ${checked.length} / ${candidates.length} 个模型`)
          : t(`All ${candidates.length} models`, `全部 ${candidates.length} 个模型`)

    const canRemoveRow = checked.length > 1 && !busy && !externalDisabled
    if (collapsedOnModelsPage) return null

    return h('section', {
      className: isCompact ? 'dsh-modelselection dsh-modelselection-compact' : 'dsh-modelselection',
      'aria-label': adapter.title || t('Models', '模型'),
    },
      h('div', { className: 'dsh-modelselection-head' },
        h('span', { className: 'dsh-modelselection-title' }, adapter.title || t('Models', '模型')),
        h('span', {
          className: customized ? 'dsh-modelselection-meta dsh-modelselection-meta-custom' : 'dsh-modelselection-meta',
        }, summary),
        adapter.subtitle === undefined ? null : h('span', { className: 'dsh-modelselection-name' }, adapter.subtitle),
        h('span', { className: 'dsh-modelselection-actions' },
          customized
            ? h(Button, {
              variant: 'ghost',
              size: 'sm',
              disabled: busy || externalDisabled,
              onClick: () => void resetModels(),
            }, t('Restore defaults', '恢复默认'))
            : null,
          h(Button, {
            variant: 'outline',
            size: 'sm',
            disabled: busy || externalDisabled,
            onClick: () => void fetchModels(),
          }, t('Fetch models', '获取可用模型')))),
      adapter.description ? h('p', { className: 'dsh-modelselection-desc' }, adapter.description) : null,
      candidates.length === 0
        ? h('p', { className: 'dsh-modelselection-empty' }, t('Use “Fetch models” to read this provider’s catalog.', '点击「获取可用模型」读取该提供商的实时模型目录'))
        : h('div', { className: 'dsh-modelselection-rows' },
          ...checked.map((id) => {
            const model = candidates.filter((candidate) => candidate.id === id)[0]
            return h('div', { key: id, className: 'dsh-modelselection-row' },
              h('code', { className: 'dsh-modelselection-id' }, id),
              nameCell(model, id),
              h('button', {
                type: 'button',
                className: 'dsh-modelselection-remove',
                'aria-label': t(`Remove ${id}`, `移除 ${id}`),
                title: checked.length <= 1
                  ? t('Keep at least one model enabled', '请至少保留一个启用的模型')
                  : t(`Remove ${id}`, `移除 ${id}`),
                disabled: !canRemoveRow,
                onClick: () => void removeInline(id),
              }, closeIcon()))
          }),
          unpicked.length > 0
            ? h('div', { className: 'dsh-modelselection-footer' },
              h('button', {
                type: 'button',
                className: 'dsh-modelselection-add-trigger',
                disabled: busy || externalDisabled,
                onClick: () => {
                  if (unpicked.length <= INLINE_ADD_LIMIT) setAddingInline(!addingInline)
                  else openLocalPicker()
                },
              },
                plusIcon(),
                unpicked.length <= INLINE_ADD_LIMIT && addingInline
                  ? t('Hide available models', '收起可添加模型')
                  : t(`Add model (${unpicked.length} available)`, `添加模型（还有 ${unpicked.length} 个可选）`)),
              addingInline && unpicked.length <= INLINE_ADD_LIMIT
                ? h('div', { className: 'dsh-modelselection-add-drawer' }, ...unpicked.map((candidate) =>
                  h('button', {
                    key: candidate.id,
                    type: 'button',
                    className: 'dsh-modelselection-add-option',
                    disabled: busy || externalDisabled,
                    onClick: () => void addInline(candidate.id),
                  },
                    plusIcon(),
                    h('code', { className: 'dsh-modelselection-id' }, candidate.id),
                    nameCell(candidate, candidate.id))))
                : null)
            : null),
      globallyHidden.length > 0
        ? h('div', { className: 'dsh-modelselection-global-off' },
          h('span', null, t('Turned off in Exposed models:', '全局已关闭（不参与调度）：')),
          ...globallyHidden.slice(0, 3).map((item) => h('span', {
            key: item.id,
            className: 'dsh-modelselection-global-off-chip',
            title: t('Enable this model in Exposed models on the main page first', '需先在外部「对外可用模型」中开启该模型'),
          }, item.id)),
          globallyHidden.length > 3
            ? h('span', {
              className: 'dsh-modelselection-global-off-chip',
              title: globallyHidden.slice(3).map((item) => item.id).join(', '),
            }, t(`+${globallyHidden.length - 3} more`, `等共 ${globallyHidden.length} 个`))
            : null)
        : null,
      failure ? h('p', { role: 'alert', className: 'dsh-modelselection-error' }, failure) : null,
      h(Modal, {
        open,
        onClose: close,
        backdropBlur: !isCompact,
        title: t('Select models', '选择模型'),
        closeLabel: t('Close', '关闭'),
        description: t('These are the models this provider offers; the checked ones become the model list.', '以下是模型提供商的可用模型，勾选的模型即为模型列表。'),
        footer: [
          h(Button, { key: 'cancel', variant: 'outline', onClick: close }, t('Cancel', '取消')),
          h(Button, {
            key: 'adopt',
            variant: 'outline',
            disabled: picked.length === 0,
            title: picked.length === 0 ? t('Keep at least one model checked.', '请至少保留一个勾选的模型') : undefined,
            onClick: () => void adopt(),
          }, t('Update list', '更新列表')),
        ],
      },
      h('div', { className: 'dsh-modelselection-toolbar' },
        h('input', {
          className: 'dsh-modelselection-search',
          type: 'search',
          value: query,
          placeholder: t('Search models', '搜索模型'),
          'aria-label': t('Search models', '搜索模型'),
          'data-modal-autofocus': '',
          onChange: (event) => setQuery(event.target.value),
        }),
        h(Button, {
          variant: 'ghost',
          size: 'sm',
          disabled: visible.length === 0,
          onClick: () => setFlipped(toggleVisible(flipped, visible, checked)),
        }, allVisiblePicked ? t('Deselect all', '取消全选') : t('Select all', '全选'))),
      visible.length === 0
        ? h('p', { className: 'dsh-modelselection-nomatch', role: 'status' }, t('No matching models.', '没有匹配的模型'))
        : h('ul', { className: 'dsh-modelselection-list' }, ...visible.map((candidate) =>
          h('li', { key: candidate.id, className: 'dsh-modelselection-item' },
            h('label', { className: 'dsh-modelselection-item-label' },
              h('input', {
                type: 'checkbox',
                checked: isPicked(candidate.id, checked, flipped),
                'aria-label': candidate.id,
                onChange: () => setFlipped(toggleId(flipped, candidate.id)),
              }),
              h('code', { title: candidate.name || candidate.id }, candidate.id),
              nameCell(candidate, candidate.id))))))
    )
  }

  return {
    version: MODEL_SELECTION_VERSION,
    CSS,
    ModelSelectionBlock,
    providerAdapter,
    accountAdapter,
    // 纯函数导出，供单元测试直接覆盖选择代数。
    algebra: { candidatesOf, checkedOf, isPicked, pickedIdsOf, matchesQuery, toggleId, toggleVisible, subsetOf, effortSummaryOf },
  }
}

/**
 * Browser half of dsh-llm-devin-acp:
 * 1. Compact status & session-token pill beside the composer model seat
 *    (`conversation.input.right`), strictly hidden unless a Devin model is
 *    active.
 * 2. Settings section (`settings.section`) and Models page provider card
 *    (`settings.models.provider-card`) with live CLI preflight, runtime
 *    configuration controls, the shared model allowlist selector, and the
 *    account pool (browser sign-in, API key, or this machine's login;
 *    priority, weight, and per-account models).
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-devin-acp',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const PROVIDER = 'devin'
    const PACKAGE = 'dsh-llm-devin-acp'
    const SERVICE = 'devinAcp'

    const isZh = () => typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = (en, cn) => (isZh() ? cn : en)

    function loadOptional(requireFn, id, reactMod) {
      try {
        const mod = requireFn(id)
        return mod && mod !== reactMod && typeof mod === 'object' ? mod : {}
      } catch {
        return {}
      }
    }

    const ReactDOM = loadOptional(require, 'react-dom', React)
    const createPortal = typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null

    function FallbackButton(props) {
      return h('button', {
        type: 'button',
        className: 'dsh-dv-btn',
        disabled: props.disabled,
        title: props.title,
        onClick: props.onClick,
      }, props.children)
    }

    function FallbackModal(props) {
      if (props.open !== true) return null
      return h('div', {
        role: 'dialog',
        'aria-label': props.title,
      },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 } },
          h('strong', { style: { fontWeight: 500 } }, props.title),
          h('button', { type: 'button', className: 'dsh-dv-btn', onClick: props.onClose }, props.closeLabel || t('Close', '关闭'))),
        props.description ? h('p', { className: 'dsh-dv-muted' }, props.description) : null,
        props.children,
        Array.isArray(props.footer) ? h('div', { className: 'dsh-dv-stack' }, ...props.footer) : null)
    }

    const P = loadOptional(require, '@deepseek-ai/dsh-client-ui-primitives', React)
    const Modal = typeof P.Modal === 'function' ? P.Modal : FallbackModal
    const Button = typeof P.Button === 'function' ? P.Button : FallbackButton
    const Tooltip = P.Tooltip
    const IconCloseOutlineRegular = P.IconCloseOutlineRegular
    const IconPlusOutlineRegular = P.IconPlusOutlineRegular
    const IconRefreshOutlineRegular = P.IconRefreshOutlineRegular
    const IconGaugeOutlineRegular = P.IconGaugeOutlineRegular
    const IconDatabaseOutlineRegular = P.IconDatabaseOutlineRegular
    const useDismissOnOutsidePointer = typeof P.useDismissOnOutsidePointer === 'function' ? P.useDismissOnOutsidePointer : null

    const MS = typeof createModelSelection === 'function'
      ? createModelSelection({ React, h, t, Modal, Button, IconCloseOutlineRegular, IconPlusOutlineRegular })
      : null

    const devinModelAdapter = (client) => (MS ? MS.providerAdapter({
      client,
      field: 'visibleModels',
      description: t(
        'Choose which Devin models appear in the model picker.',
        '选择在模型选择器中展示的 Devin 模型',
      ),
    }) : null)

    function codec(symbol, parse) {
      return { mode: 'strict', typeSymbol: `${PACKAGE}#${symbol}`, create: () => ({ parse }) }
    }
    const anyObject = (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid devin payload')
      return value
    }
    const anyArray = (value) => {
      if (!Array.isArray(value)) throw new TypeError('Invalid devin payload')
      return value
    }
    const DESCRIPTORS = [
      { id: `${PACKAGE}#${SERVICE}/status`, service: SERVICE, namespace: SERVICE, method: 'status', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/usage`, service: SERVICE, namespace: SERVICE, method: 'usage', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('UsageRequest', anyObject) }], result: codec('Usage', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/quota`, service: SERVICE, namespace: SERVICE, method: 'quota', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('QuotaRequest', (value) => (value === undefined ? value : anyObject(value))) }], result: codec('Quota', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/warmup`, service: SERVICE, namespace: SERVICE, method: 'warmup', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('WarmupRequest', (value) => (value === undefined ? value : anyObject(value))) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/configure`, service: SERVICE, namespace: SERVICE, method: 'configure', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ConfigureRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/accounts`, service: SERVICE, namespace: SERVICE, method: 'accounts', invocation: { kind: 'direct' }, parameters: [], result: codec('Accounts', anyArray) },
      { id: `${PACKAGE}#${SERVICE}/login`, service: SERVICE, namespace: SERVICE, method: 'login', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('LoginTicket', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/loginCode`, service: SERVICE, namespace: SERVICE, method: 'loginCode', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('LoginCodeRequest', anyObject) }], result: codec('LoginResult', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/cancelLogin`, service: SERVICE, namespace: SERVICE, method: 'cancelLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/apiKey`, service: SERVICE, namespace: SERVICE, method: 'apiKey', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ApiKeyRequest', anyObject) }], result: codec('LoginResult', anyObject) },
    ]

    function unwrap(result) {
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok) return result.value
        throw new Error((result.error && result.error.message) || 'unknown error')
      }
      return result
    }

    function makeClient(scope, isStopped = () => false) {
      const call = async (method, ...args) => {
        const deadline = Date.now() + 20_000
        for (;;) {
          if (isStopped()) throw new Error('Devin client disposed')
          const colon = scope.get(`remote:${SERVICE}`)
          const service = colon && typeof colon[method] === 'function' ? colon : scope.get(`remote.${SERVICE}`)
          if (service && typeof service[method] === 'function') return unwrap(await service[method](...args))
          if (Date.now() >= deadline) throw new Error(t('Devin service is not ready', 'Devin 服务尚未就绪'))
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
      }
      return {
        status: () => call('status'),
        usage: (sessionId, hints) => call('usage', { sessionId, ...(Array.isArray(hints) && hints.length > 0 ? { hints } : {}) }),
        quota: (request) => call('quota', request),
        warmup: (request) => call('warmup', request),
        configure: (patch) => call('configure', patch),
        accounts: () => call('accounts'),
        login: (request) => call('login', request),
        loginCode: (request) => call('loginCode', request),
        cancelLogin: (request) => call('cancelLogin', request),
        apiKey: (request) => call('apiKey', request),
      }
    }

    const tokens = (n) => {
      const num = Number(n) || 0
      const scaled = (value) => (value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10))
      if (num < 1000) return String(Math.round(num))
      if (num < 1_000_000) return `${scaled(num / 1000)}K`
      return `${scaled(num / 1_000_000)}M`
    }

    const stateLabel = (state) => ({
      idle: t('Idle', '待命'),
      starting: t('Starting', '启动中'),
      ready: t('Connected', '已连接'),
      ok: t('Connected', '已连接'),
      'started-unverified': t('Connected', '已连接'),
      'signed-out': t('Sign-in required', '未登录'),
      'missing-cli': t('CLI not found', '未安装 CLI'),
      error: t('Error', '异常'),
    }[state] || '…')

    const stateDotColor = (state) => ({
      ready: 'var(--dsw-alias-state-success-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      'started-unverified': 'var(--dsw-alias-state-success-primary)',
      starting: 'var(--dsw-alias-state-warn-primary)',
      'signed-out': 'var(--dsw-alias-state-warn-primary)',
      'missing-cli': 'var(--dsw-alias-state-error-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }[state] || 'var(--dsw-alias-state-idle-primary)')

    const pct = (value) => `${Math.round(Number(value) || 0)}%`
    const percentColor = (value) => (value >= 90
      ? 'var(--dsw-alias-state-error-primary)'
      : value >= 70 ? 'var(--dsw-alias-state-warn-primary)' : 'inherit')
    const quotaBar = (value, width = 64) => h('span', {
      'aria-hidden': 'true',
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
      style: {
        display: 'block',
        height: '100%',
        width: `${Math.min(100, Math.max(0, Number(value) || 0))}%`,
        borderRadius: 999,
        background: percentColor(value),
      },
    }))
    const quotaMoney = (micros) => {
      const dollars = Number(micros || 0) / 1e6
      return `${dollars < 0 ? '-' : ''}$${Math.abs(dollars).toFixed(2)}`
    }
    const shortDate = (value) => {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    }
    const resetDistance = (value) => {
      const ms = new Date(value).getTime() - Date.now()
      if (!Number.isFinite(ms)) return '—'
      if (ms <= 0) return t('now', '现在')
      const hours = Math.floor(ms / 3_600_000)
      if (hours >= 48) return t(`${Math.floor(hours / 24)} days`, `${Math.floor(hours / 24)} 天`)
      if (hours >= 1) return t(`${hours} hours`, `${hours} 小时`)
      return t(`${Math.max(1, Math.floor(ms / 60_000))} min`, `${Math.max(1, Math.floor(ms / 60_000))} 分钟`)
    }
    const quotaAccountLabel = (status, quota) => {
      if (!quota || !quota.accountId || !status || !Array.isArray(status.accounts)) return null
      const row = status.accounts.filter((entry) => entry && entry.id === quota.accountId)[0]
      return row ? accountTitle(row) : quota.accountId
    }
    const quotaValue = (remainingPercent) => {
      const remaining = Math.min(100, Math.max(0, Number(remainingPercent) || 0))
      const used = 100 - remaining
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
        quotaBar(used, 64),
        h('span', { style: { color: percentColor(used), fontWeight: 500 } },
          remaining <= 0 ? t('Exhausted', '已用尽') : `${pct(used)} ${t('used', '已用')}`))
    }

    /**
     * Plan quota rows for the settings card and the status pill popover.
     * @param props - snapshot, row component, and optional account caption.
     */
    function QuotaRows(props) {
      const snapshot = props.snapshot
      const Row = props.row
      const rows = []
      const cycle = snapshot.cycleStart && snapshot.cycleEnd
        ? `${shortDate(snapshot.cycleStart)} – ${shortDate(snapshot.cycleEnd)}`
        : ''
      rows.push(h(Row, {
        key: 'plan',
        label: t('Plan', '套餐'),
        value: cycle.length > 0 ? `${snapshot.planName} · ${cycle}` : snapshot.planName,
      }))
      if (props.caption) rows.push(h(Row, { key: 'account', label: t('Account', '账号'), value: props.caption }))
      const dailyVisible = snapshot.hideDailyQuota !== true && snapshot.dailyRemainingPercent !== undefined
      const weeklyVisible = snapshot.hideWeeklyQuota !== true && snapshot.weeklyRemainingPercent !== undefined
      if (weeklyVisible) {
        rows.push(h(Row, { key: 'weekly', label: t('Weekly quota', '周配额'), value: quotaValue(snapshot.weeklyRemainingPercent) }))
        if (snapshot.weeklyResetAt) {
          rows.push(h(Row, { key: 'weekly-reset', label: t('Weekly reset', '周配额重置'), value: `${resetDistance(snapshot.weeklyResetAt)} (${shortDate(snapshot.weeklyResetAt)})` }))
        }
      }
      if (dailyVisible) {
        rows.push(h(Row, { key: 'daily', label: t('Daily quota', '日配额'), value: quotaValue(snapshot.dailyRemainingPercent) }))
        if (snapshot.dailyResetAt) {
          rows.push(h(Row, { key: 'daily-reset', label: t('Daily reset', '日配额重置'), value: `${resetDistance(snapshot.dailyResetAt)} (${shortDate(snapshot.dailyResetAt)})` }))
        }
      }
      if (Number.isFinite(snapshot.acuConsumed) || Number.isFinite(snapshot.acuLimit)) {
        rows.push(h(Row, {
          key: 'acu',
          label: 'ACU',
          value: Number.isFinite(snapshot.acuLimit) && Number(snapshot.acuLimit) > 0
            ? `${Number(snapshot.acuConsumed || 0)} / ${snapshot.acuLimit}`
            : `${Number(snapshot.acuConsumed || 0)} ${t('used', '已用')}`,
        }))
      }
      if (Number.isFinite(snapshot.dollarsConsumed) || Number.isFinite(snapshot.dollarsLimit)) {
        rows.push(h(Row, {
          key: 'dollars',
          label: t('Usage', '用量'),
          value: Number.isFinite(snapshot.dollarsLimit) && Number(snapshot.dollarsLimit) > 0
            ? `$${Number(snapshot.dollarsConsumed || 0).toFixed(2)} / $${Number(snapshot.dollarsLimit).toFixed(2)}`
            : `$${Number(snapshot.dollarsConsumed || 0).toFixed(2)}`,
        }))
      }
      if (!dailyVisible && !weeklyVisible && !Number.isFinite(snapshot.acuConsumed) && !Number.isFinite(snapshot.dollarsConsumed)) {
        if (Number.isFinite(snapshot.availablePromptCredits)) {
          const credits = Number(snapshot.availablePromptCredits)
          rows.push(h(Row, {
            key: 'credits',
            label: t('Prompt credits', '提示词额度'),
            value: credits < 0 ? t('Unlimited', '无限') : `${credits}`,
          }))
        } else {
          rows.push(h(Row, {
            key: 'none',
            label: t('Quota', '额度'),
            value: h('span', { style: { opacity: 0.68, whiteSpace: 'normal' } }, t('Not reported by the server', '服务端未返回额度窗口')),
          }))
        }
      }
      if (Number(snapshot.overageBalanceMicros || 0) !== 0) {
        rows.push(h(Row, { key: 'on-demand', label: t('On-demand balance', '按量余额'), value: quotaMoney(snapshot.overageBalanceMicros) }))
      }
      return h(React.Fragment, null, ...rows)
    }

    const engineOptions = () => [
      { value: 'native', label: 'ACP' },
      { value: 'proxy', label: t('Proxy', '反代') },
    ]

    const keepaliveOptions = () => [
      { value: 'off', label: t('Off', '关闭') },
      { value: '30m', label: t('30 min', '30 分钟') },
      { value: '2h', label: t('2 hours', '2 小时') },
      { value: 'always', label: t('Always', '一直保活') },
    ]

    function useStore(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    const ROW_CSS = [
      '.dsh-dv-list{display:flex;flex-direction:column}',
      '.dsh-dv-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left}',
      'button.dsh-dv-row{cursor:pointer;outline:none}',
      'button.dsh-dv-row:disabled{cursor:default;opacity:.55}',
      'button.dsh-dv-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-dv-row[aria-expanded="true"]{background:color-mix(in srgb, currentColor 4%, transparent)}',
      '@media(hover:hover){button.dsh-dv-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dv-label{flex:0 0 auto;display:inline-flex;align-items:center;white-space:nowrap;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-dv-hint{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:18px;height:18px;margin:-2px -3px -2px 3px;border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-tertiary);cursor:help}',
      '.dsh-dv-hint>svg{display:block}',
      '@media(hover:hover){.dsh-dv-hint:hover{background:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,currentColor 6%,transparent));color:var(--dsw-alias-label-secondary)}}',
      '.dsh-dv-value{flex:1 1 auto;min-width:0;text-align:right;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-dv-row[data-interactive="true"] .dsh-dv-value{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-dv-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--dsw-alias-menu-icon);transition:transform 120ms ease}',
      '.dsh-dv-options{display:flex;flex-direction:column;margin:2px 0 4px 10px;padding-left:6px;border-left:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent))}',
      '.dsh-dv-option{min-height:30px;padding-left:10px}',
      '.dsh-dv-option .dsh-dv-value{display:inline-flex;justify-content:flex-end;align-items:center}',
      '.dsh-dv-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-stack{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;align-items:center}',
      '.dsh-dv-pill-trigger{display:inline-flex;align-items:center;gap:6px;flex:none;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer}',
      '.dsh-dv-pill-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '@media(hover:hover){.dsh-dv-pill-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.dsh-dv-popover{--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu, var(--dsw-alias-surface-overlay, Canvas));backdrop-filter:var(--dsw-menu-backdrop-filter, blur(20px) saturate(140%));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter, blur(20px) saturate(140%));color:var(--dsw-alias-label-primary, CanvasText);box-shadow:var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,.18))}',
      '.dsh-dv-popover-refresh{border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:18px;padding:1px 8px;cursor:pointer}',
      '@media(hover:hover){.dsh-dv-popover-refresh:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-dv-popover-refresh:disabled{opacity:.45;cursor:default}',
      '.devin-settings-card{box-sizing:border-box;max-width:680px;display:flex;flex-direction:column;gap:16px;padding:4px 0 12px;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-header{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dsh-dv-header-title{display:inline-flex;align-items:center;gap:10px;min-width:0}',
      '.dsh-dv-header h3{font-size:16px;font-weight:500;line-height:24px;margin:0;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-settings-body{display:flex;flex-direction:column;gap:16px;min-width:0}',
      '.dsh-dv-card{display:flex;flex-direction:column;padding:2px 6px;border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent));border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent))}',
      '.dsh-dv-muted{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.devin-settings-card .dsh-dv-card > .dsh-dv-row{min-height:42px;padding:8px 10px;border-radius:0}',
      '.devin-settings-card .dsh-dv-card > .dsh-dv-list{padding:2px 0}',
      '.devin-settings-card .dsh-dv-card > .dsh-dv-list > .dsh-dv-row{min-height:38px;padding:6px 10px;border-radius:var(--dsw-radius-md)}',
      '.devin-settings-card .dsh-dv-card > * + *{border-top:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent))}',
      '.devin-settings-card .dsh-dv-options{margin:2px 4px 6px 10px;padding:4px;border-left:0;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent))}',
      '.devin-settings-card .dsh-dv-options .dsh-dv-option{min-height:32px;padding:0 10px;border-radius:var(--dsw-radius-sm)}',
      '.devin-settings-card .dsh-dv-options .dsh-dv-option[aria-checked="true"]{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-dv-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;font:inherit;font-size:11px;line-height:18px;padding:3px 10px;border-radius:var(--dsw-radius-sm);white-space:nowrap;border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 20%, transparent));background:transparent;color:var(--dsw-alias-label-primary);outline:none;cursor:pointer;transition:background 120ms ease,border-color 120ms ease,box-shadow 120ms ease}',
      '.dsh-dv-btn > svg{flex-shrink:0}',
      '@media(hover:hover){.dsh-dv-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-dv-btn:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}',
      '.dsh-dv-btn:disabled{opacity:.45;cursor:default}',
      '.dsh-dv-input{box-sizing:border-box;font:inherit;font-size:12px;line-height:20px;min-width:0;padding:4px 8px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 22%, transparent));background:var(--dsw-alias-bg-layer-3, transparent);color:var(--dsw-alias-label-primary);outline:none;transition:border-color 120ms ease,box-shadow 120ms ease}',
      '.dsh-dv-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dv-input:focus-visible{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent)}',
      '.dsh-dv-dot{display:inline-block;width:7px;height:7px;border-radius:999px;corner-shape:round;flex:0 0 auto}',
      '.dsh-dv-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;corner-shape:round;font-size:11px;line-height:18px;font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-tag{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;corner-shape:round;font-size:11px;line-height:18px;white-space:nowrap;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-secondary)}',
      '.dsh-dv-onboard{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:var(--dsw-radius-xl);border:0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 35%, var(--dsw-alias-settings-card-stroke, transparent));background:color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 7%, var(--dsw-alias-settings-card-fill, transparent))}',
      '.dsh-dv-onboard-title{display:inline-flex;align-items:center;gap:7px;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-cmd-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))}',
      '.dsh-dv-cmd-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.dsh-dv-copy{box-sizing:border-box;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent));border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;outline:none}',
      '@media(hover:hover){.dsh-dv-copy:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-dv-copy[data-copied="true"]{color:var(--dsw-alias-state-success-primary)}',
      // Account pool.
      '.dsh-dv-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);font-weight:500}',
      '@media(hover:hover){.dsh-dv-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:transparent}}',
      '.dsh-dv-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, transparent)}',
      '@media(hover:hover){.dsh-dv-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent)}}',
      '.dsh-dv-btn-tall{height:34px;padding:0 14px;font-size:12px}',
      '.dsh-dv-acc{display:flex;flex-direction:column;gap:10px}',
      '.dsh-dv-acc-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px}',
      '.dsh-dv-acc-section-title{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-acc-list{display:flex;flex-direction:column;gap:10px}',
      '.dsh-dv-acc-card{display:flex;flex-direction:column;gap:10px;padding:12px 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent));border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill, transparent)}',
      '.dsh-dv-acc-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.dsh-dv-acc-identity{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 auto}',
      '.dsh-dv-acc-avatar{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:0 0 36px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-state-business-primary)}',
      '.dsh-dv-acc-meta{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.dsh-dv-acc-line{display:flex;align-items:center;flex-wrap:wrap;gap:5px;min-width:0}',
      '.dsh-dv-acc-title{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}',
      '.dsh-dv-acc-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;corner-shape:round;font-size:11px;line-height:18px;font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-secondary)}',
      '.dsh-dv-acc-badge-on{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);color:var(--dsw-alias-state-business-primary)}',
      '.dsh-dv-acc-sub{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;font-size:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dsh-dv-acc-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}',
      '.dsh-dv-acc-actions{display:flex;align-items:center;gap:5px;flex:0 0 auto;flex-wrap:wrap;justify-content:flex-end;max-width:100%}',
      '.dsh-dv-acc-actions .dsh-dv-btn{padding:4px 10px}',
      '.dsh-dv-acc-panel{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 12%, transparent))}',
      '.dsh-dv-acc-copyrow{display:flex;align-items:flex-start;gap:6px;min-width:0}',
      '.dsh-dv-acc-copyrow > .dsh-dv-acc-link,.dsh-dv-acc-copyrow > .dsh-dv-acc-command{flex:1 1 auto;min-width:0}',
      '.dsh-dv-acc-link{color:var(--dsw-alias-link);font-size:12.5px;overflow-wrap:anywhere}',
      '.dsh-dv-acc-command{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;white-space:pre-wrap;overflow-wrap:anywhere;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:color-mix(in srgb, currentColor 8%, transparent)}',
      '.dsh-dv-acc-copy{box-sizing:border-box;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent));border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;outline:none}',
      '@media(hover:hover){.dsh-dv-acc-copy:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-dv-acc-copy[data-copied="true"]{color:var(--dsw-alias-state-success-primary)}',
      '.dsh-dv-acc-inline{display:flex;align-items:center;flex-wrap:wrap;gap:8px}',
      '.dsh-dv-acc-field{flex:1 1 180px;height:34px;padding:4px 10px}',
      '.dsh-dv-acc-label{flex:0 0 72px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-acc-alert{color:var(--dsw-alias-state-error-primary);font-size:12px;padding:4px 8px;background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);border-radius:var(--dsw-radius-sm);white-space:normal;overflow-wrap:anywhere}',
      '.dsh-dv-acc-notice{color:var(--dsw-alias-state-success-primary);font-size:12px;padding:4px 8px;background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);border-radius:var(--dsw-radius-sm);white-space:normal}',
      '.dsh-dv-acc-cooldown{font-size:12px;color:var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);padding:6px 10px;border-radius:var(--dsw-radius-sm);overflow-wrap:anywhere}',
      '.dsh-dv-acc-empty{margin:0;padding:12px 14px;font-size:12px;color:var(--dsw-alias-label-tertiary);border-radius:var(--dsw-radius-lg);border:0.5px dashed var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent))}',
      '.dsh-dv-acc-modal{width:min(540px, calc(100vw - 32px)) !important;max-width:540px !important}',
      '.dsh-dv-acc-editor{display:flex;flex-direction:column;gap:14px;padding:4px 0;min-width:0}',
      '.dsh-dv-acc-grid2{display:grid;grid-template-columns:repeat(2, minmax(0, 1fr));gap:12px}',
      '.dsh-dv-acc-stat{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))}',
      '.dsh-dv-acc-stat-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-acc-hint{margin:0;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dv-acc-stepper{display:inline-flex;align-items:center;gap:6px}',
      '.dsh-dv-acc-step{box-sizing:border-box;width:30px;height:30px;padding:0;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent));background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;cursor:pointer}',
      '.dsh-dv-acc-step:disabled{opacity:.4;cursor:default}',
      '.dsh-dv-acc-number{width:64px;height:30px;text-align:center;font-variant-numeric:tabular-nums}',
      '.dsh-dv-acc-start{margin-right:auto}',
      '.dsh-dv-select{box-sizing:border-box;width:100%;height:32px;min-width:0;padding:4px 8px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 22%, transparent));background:var(--dsw-alias-bg-layer-3, transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:20px;outline:none}',
      '.dsh-dv-select:focus-visible{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent)}',
      '.dsh-dv-fusion{display:flex;flex-direction:column;gap:10px}',
      '.dsh-dv-fusion-card{display:flex;flex-direction:column;gap:8px;padding:12px 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent));border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill, transparent)}',
      '.dsh-dv-fusion-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.dsh-dv-fusion-name{width:100%;height:34px;padding:4px 10px;flex:none}',
      '.dsh-dv-fusion-textarea{width:100%;min-height:66px;resize:vertical;padding:6px 8px;font-family:inherit;line-height:1.45}',
      '.dsh-dv-fusion-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.dsh-dv-fusion-chip{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:11px;line-height:18px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-primary)}',
      '.dsh-dv-fusion-chip-rm{border:0;padding:0 2px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;font-size:13px;line-height:1}',
      '@media(hover:hover){.dsh-dv-fusion-chip-rm:hover{color:var(--dsw-alias-state-error-primary)}}',
      '.dsh-dv-dock-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px))}',
      '.dsh-dv-dock-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm, 6px);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap}',
      '.dsh-dv-dock-pill svg{width:14px;height:14px;flex:none}',
      'button.dsh-dv-dock-pill{cursor:pointer}',
      'button.dsh-dv-dock-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '@media(hover:hover){button.dsh-dv-dock-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.dsh-dv-dock-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-dv-dock-sep{color:var(--dsw-alias-separator-primary);margin:0 6px}',
      '.dsh-dv-stat-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(300px, calc(100vw - 24px));max-width:min(440px, calc(100vw - 24px));padding:16px;border:0;border-radius:var(--dsw-radius-lg, 14px);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;max-height:calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px)));overflow-x:hidden;overflow-y:auto;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);position-area:none;top:max(12px, var(--dsh-frame-overlay-top, 12px));bottom:max(12px, calc(anchor(top) + 8px));left:max(12px, anchor(left));right:12px;position-try-fallbacks:--dsh-dv-stat-window, --dsh-dv-stat-opposite, --dsh-dv-stat-wide-opposite, --dsh-dv-stat-tall, --dsh-dv-stat-viewport;align-self:end;justify-self:start;height:fit-content;min-height:0;margin:0}',
      '.dsh-dv-stat-title{display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-dv-stat-title-label{display:inline-flex;align-items:center;gap:6px;min-width:0}',
      '.dsh-dv-stat-title-label svg{width:14px;height:14px;flex:none}',
      '.dsh-dv-stat-title-value{font-variant-numeric:tabular-nums}',
      '.dsh-dv-stat-rule{margin-bottom:10px;border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-dv-stat-details{display:grid;grid-template-columns:minmax(76px, auto) minmax(0, 1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-dv-stat-details dt,.dsh-dv-stat-details dd{min-width:0;margin:0}',
      '.dsh-dv-stat-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}',
      '@position-try --dsh-dv-stat-window{position-area:none;top:max(12px, var(--dsh-frame-overlay-top, 12px));bottom:max(12px, calc(anchor(top) + 8px));left:12px;right:12px;margin:0;align-self:safe end;justify-self:safe end}',
      '@position-try --dsh-dv-stat-opposite{top:max(12px, calc(anchor(bottom) + 8px));bottom:12px;align-self:start}',
      '@position-try --dsh-dv-stat-wide-opposite{top:max(12px, calc(anchor(bottom) + 8px));bottom:12px;left:12px;right:12px;align-self:start;justify-self:safe end}',
      '@position-try --dsh-dv-stat-tall{position-area:none;top:max(12px, var(--dsh-frame-overlay-top, 12px));bottom:12px;left:max(12px, anchor(left));right:12px;margin:0;align-self:safe start;justify-self:start}',
      '@position-try --dsh-dv-stat-viewport{position-area:none;inset:max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;margin:0;align-self:safe start;justify-self:safe end}',
    ].join('\n') + (MS ? `\n${MS.CSS}` : '')

    const STYLE_ID = 'devin-acp-rows-style'
    function ensureStyles() {
      const doc = typeof document === 'undefined' ? undefined : document
      if (!doc || !doc.createElement || !doc.head || !doc.head.appendChild) return () => {}
      let style = doc.getElementById ? doc.getElementById(STYLE_ID) : null
      if (style) {
        style.textContent = ROW_CSS
      } else {
        style = doc.createElement('style')
        style.id = STYLE_ID
        style.textContent = ROW_CSS
        doc.head.appendChild(style)
      }
      const nextRefs = (Number(style.__dshRefs) || 0) + 1
      style.__dshRefs = nextRefs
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

    function useDismissOpenKey(openKey, setOpenKey, rootRef) {
      React.useEffect(() => {
        if (openKey === null) return undefined
        const doc = typeof document === 'undefined' ? undefined : document
        if (!doc || !doc.addEventListener) return undefined
        const onPointerDown = (e) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(e.target) : root === e.target
          if (!inside) setOpenKey(null)
        }
        const onDocKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault?.()
            e.stopPropagation?.()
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

    const chevron = (open) => h('svg', {
      className: 'dsh-dv-chevron',
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
      style: open ? { transform: 'rotate(90deg)' } : undefined,
    }, h('path', {
      d: 'M9 6l6 6-6 6', stroke: 'currentColor', 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const checkMark = () => h('span', { className: 'dsh-dv-check', 'aria-hidden': 'true' },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none' },
        h('path', {
          d: 'M5 13l4 4L19 7', stroke: 'currentColor', 'stroke-width': 2,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        })))

    const refreshIcon = () => (typeof IconRefreshOutlineRegular === 'function'
      ? h(IconRefreshOutlineRegular, { size: 13 })
      : h('svg', {
        viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none',
        'aria-hidden': 'true', style: { flexShrink: 0 },
      }, h('path', {
        d: 'M20 11a8 8 0 1 0-2.4 5.7M20 5v6h-6',
        stroke: 'currentColor', 'stroke-width': 2,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      })))

    const devinGlyph = (size = 18) => h('svg', {
      viewBox: '0 0 64 64',
      width: size,
      height: size,
      fill: 'none',
      'aria-hidden': 'true',
      style: { flexShrink: 0, borderRadius: 4 },
    },
      h('rect', { x: 4, y: 4, width: 56, height: 56, rx: 14, fill: '#1E3A8A' }),
      h('path', {
        d: 'M17 16.5C17 15.12 18.12 14 19.5 14H31.5C41.72 14 49.5 21.61 49.5 32C49.5 42.39 41.72 50 31.5 50H19.5C18.12 50 17 48.88 17 47.5V16.5ZM23.5 20.2V43.8H31.2C38.1 43.8 43 38.96 43 32C43 25.04 38.1 20.2 31.2 20.2H23.5Z',
        fill: '#FFFFFF',
      }),
      h('path', {
        d: 'M27.5 26.5L33.5 32L27.5 37.5',
        stroke: '#38BDF8',
        'stroke-width': 3.4,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
      h('circle', { cx: 45.5, cy: 18.5, r: 3.2, fill: '#38BDF8' }))

    const Hint = (props) => {
      const glyph = h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 6.25, stroke: 'currentColor', 'stroke-width': 1.2 }),
        h('path', {
          d: 'M8 11.3v.15M6.55 6.35a1.45 1.45 0 1 1 2.15 1.25c-.45.3-.7.6-.7 1.15V9.1',
          stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linecap': 'round',
        }))
      const mark = h('span', { className: 'dsh-dv-hint', onClick: (event) => { event.stopPropagation() } }, glyph)
      if (typeof Tooltip !== 'function') return h('span', { className: 'dsh-dv-hint', title: props.text, onClick: (event) => { event.stopPropagation() } }, glyph)
      return h(Tooltip, {
        label: props.text,
        side: 'top',
        delayMs: 120,
        portal: true,
        maxWidth: 340,
        openOnClick: true,
      }, mark)
    }

    function ChoiceRow(props) {
      const [innerOpen, setInnerOpen] = React.useState(false)
      const isControlled = typeof props.open === 'boolean'
      const isOpen = isControlled ? props.open : innerOpen
      const toggle = (next) => {
        if (isControlled) {
          if (typeof props.onToggle === 'function') props.onToggle(next)
        } else {
          setInnerOpen(next)
        }
      }
      const current = props.options.find((option) => option.value === props.value)
      const isMenu = props.menu === true
      return h('div', { className: 'dsh-dv-list' },
        h('button', {
          type: 'button',
          ...(isMenu ? { role: 'menuitem' } : {}),
          'aria-expanded': isOpen,
          'aria-label': `${props.label} ${current ? current.label : ''}`.trim(),
          disabled: props.disabled,
          'data-interactive': 'true',
          className: 'dsh-dv-row',
          onClick: () => { if (!props.disabled) toggle(!isOpen) },
        },
          h('span', { className: 'dsh-dv-label' },
            props.label,
            props.hint ? h(Hint, { text: props.hint }) : null),
          h('span', { className: 'dsh-dv-value' }, current ? current.label : '—'),
          chevron(isOpen)),
        isOpen ? h('div', { className: 'dsh-dv-options' },
          ...props.options.map((option) => h('button', {
            key: String(option.value),
            type: 'button',
            ...(isMenu ? { role: 'menuitemradio' } : {}),
            'aria-checked': option.value === props.value,
            disabled: props.disabled,
            className: 'dsh-dv-row dsh-dv-option',
            onClick: () => {
              if (props.disabled) return
              toggle(false)
              props.onChange(option.value)
            },
          },
            h('span', { className: 'dsh-dv-label' }, option.label),
            h('span', { className: 'dsh-dv-value' }, option.value === props.value ? checkMark() : null)))) : null)
    }

    function InfoRow(props) {
      return h('div', {
        className: 'dsh-dv-row',
        ...(props.title ? { title: props.title } : {}),
      },
        h('span', { className: 'dsh-dv-label' }, props.label),
        h('span', { className: 'dsh-dv-value' }, props.children ?? props.value))
    }

    function PopoverRow(props) {
      return h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, padding: '3px 0', fontSize: 12 } },
        h('span', { style: { opacity: 0.68, flexShrink: 0, whiteSpace: 'nowrap' } }, props.label),
        h('span', { style: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } }, props.value))
    }

    function CopyableCommand(props) {
      const [copied, setCopied] = React.useState(false)
      const copy = () => {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            void navigator.clipboard.writeText(props.command)
          }
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          setCopied(false)
        }
      }
      return h('div', { className: 'dsh-dv-cmd-row' },
        h('code', { className: 'dsh-dv-cmd-code' }, props.command),
        h('button', {
          type: 'button',
          className: 'dsh-dv-copy',
          'data-copied': copied ? 'true' : 'false',
          title: t('Copy command', '复制命令'),
          'aria-label': `${t('Copy', '复制')} ${props.command}`,
          onClick: copy,
        }, copied ? t('Copied', '已复制') : t('Copy', '复制')))
    }

    function OnboardingBanner(props) {
      const status = props.status
      if (!status) return null
      const proxyEngine = status.engineMode === 'proxy'
      const missingCli = !proxyEngine && (status.cliFound === false || status.state === 'missing-cli')
      const signedOut = !missingCli && (status.state === 'signed-out' || (status.auth && status.auth.authenticated === false))
      if (!missingCli && !signedOut) return null
      return h('div', { className: 'dsh-dv-onboard', role: 'status' },
        h('span', { className: 'dsh-dv-onboard-title' },
          h('span', { className: 'dsh-dv-dot', style: { background: stateDotColor(missingCli ? 'missing-cli' : 'signed-out') } }),
          missingCli
            ? t('Install the Devin CLI', '安装官方 Devin CLI')
            : t('Add a Devin account', '添加 Devin 账号')),
        missingCli ? h(CopyableCommand, { command: 'curl -fsSL https://cli.devin.ai/install.sh | bash' }) : null,
        h('div', { className: 'dsh-dv-muted' },
          missingCli
            ? t('Then click Refresh above', '完成后点击右上角「刷新」')
            : t('Add an account under Accounts below: sign in with a browser, paste an API key, or reuse this machine\'s login.', '在下方「账号」中添加：浏览器登录、粘贴 API Key，或使用本机登录。')))
    }

    function formatCacheCompact(remainingMs) {
      const totalSec = Math.max(1, Math.ceil(remainingMs / 1_000))
      if (totalSec >= 3_600) {
        const hours = Math.floor(totalSec / 3_600)
        const mins = Math.floor((totalSec % 3_600) / 60)
        return `${hours}h${String(mins).padStart(2, '0')}m`
      }
      if (totalSec >= 600) return `${Math.floor(totalSec / 60)}m`
      if (totalSec >= 60) {
        const mins = Math.floor(totalSec / 60)
        const secs = totalSec % 60
        return `${mins}:${String(secs).padStart(2, '0')}`
      }
      return `${totalSec}s`
    }

    function formatCacheDetailed(remainingMs) {
      const totalSec = Math.max(1, Math.ceil(remainingMs / 1_000))
      if (totalSec >= 3_600) {
        const hours = Math.floor(totalSec / 3_600)
        const mins = Math.floor((totalSec % 3_600) / 60)
        return isZh()
          ? (mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`)
          : (mins > 0 ? `${hours}h ${mins}m` : `${hours}h`)
      }
      if (totalSec >= 60) {
        const mins = Math.floor(totalSec / 60)
        const secs = totalSec % 60
        return isZh()
          ? (secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分`)
          : (secs > 0 ? `${mins}m ${secs}s` : `${mins}m`)
      }
      return isZh() ? `${totalSec} 秒` : `${totalSec}s`
    }

    function StatusPill(props) {
      const state = useStore(props.store)
      const selection = state && state.current
      const active = !!selection && selection.provider === PROVIDER
      const rootRef = React.useRef(null)
      const [usage, setUsage] = React.useState(null)
      const [telemetry, setTelemetry] = React.useState(null)
      const [cache, setCache] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [quota, setQuota] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [now, setNow] = React.useState(() => Date.now())

      const refresh = React.useCallback(async (warm) => {
        setBusy(true)
        try {
          const usagePayload = await props.client.usage(props.sessionId)
          const accountId = usagePayload && usagePayload.session ? usagePayload.session.accountId : undefined
          const [statusPayload, quotaPayload] = await Promise.all([
            warm ? props.client.warmup() : props.client.status(),
            props.client.quota({ ...(accountId ? { accountId } : {}), ...(warm === true ? { force: true } : {}) }),
          ])
          setUsage(usagePayload ? usagePayload.session : null)
          setTelemetry(usagePayload && usagePayload.telemetry ? usagePayload.telemetry : null)
          setCache(usagePayload && usagePayload.cache ? usagePayload.cache : null)
          setNow(Date.now())
          setStatus(statusPayload || (usagePayload ? usagePayload.status : null))
          setQuota(quotaPayload || (usagePayload ? usagePayload.quota : null))
          setError(null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client, props.sessionId])

      React.useEffect(() => {
        if (!active) { setOpen(false); return undefined }
        void refresh(false)
        const timer = setInterval(() => { void refresh(false) }, 10_000)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return () => clearInterval(timer)
      }, [active, refresh])

      const cacheExpiresMs = cache && typeof cache.expiresAt === 'string' ? Date.parse(cache.expiresAt) : NaN
      const hasCacheInfo = Number.isFinite(cacheExpiresMs)
      const cacheRemainingMs = hasCacheInfo ? cacheExpiresMs - now : null
      const cacheActive = cacheRemainingMs !== null && cacheRemainingMs > 0
      const cacheLow = cacheActive && cacheRemainingMs < 60_000

      React.useEffect(() => {
        if (!active || !cacheActive) return undefined
        const timer = setInterval(() => { setNow(Date.now()) }, 1_000)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return () => clearInterval(timer)
      }, [active, cacheActive])

      React.useEffect(() => {
        if (!open) return undefined
        const doc = typeof document === 'undefined' ? undefined : document
        if (doc === undefined || !doc.addEventListener) return undefined
        const onPointerDown = (event) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(event.target) : root === event.target
          if (!inside) setOpen(false)
        }
        const onKeyDown = (event) => { if (event.key === 'Escape') setOpen(false) }
        doc.addEventListener('pointerdown', onPointerDown)
        doc.addEventListener('keydown', onKeyDown)
        return () => {
          doc.removeEventListener('pointerdown', onPointerDown)
          doc.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      if (!active) return null
      const missingCli = status && (status.cliFound === false || status.state === 'missing-cli')
      const signedOut = !missingCli && status && (status.state === 'signed-out' || (status.auth && status.auth.authenticated === false))
      const effectiveState = missingCli ? 'missing-cli' : signedOut ? 'signed-out' : (status ? status.state : 'idle')
      const latest = telemetry && telemetry.latestPrompt
      const derivedContext = latest && typeof latest.inputTokens === 'number' && latest.inputTokens >= 0
        ? latest.inputTokens + (Number(latest.cacheReadTokens) || 0) + (Number(latest.cacheWriteTokens) || 0)
        : 0
      const derivedBilled = telemetry && telemetry.steps > 0
        ? (Number(telemetry.uncachedInputTokens) || 0) + (Number(telemetry.cacheReadTokens) || 0) + (Number(telemetry.cacheWriteTokens) || 0) + (Number(telemetry.outputTokens) || 0)
        : 0
      const contextTokens = usage && Number(usage.contextTokens) > 0 ? Number(usage.contextTokens) : derivedContext
      const billedTokens = usage && Number(usage.billedTokens) > 0 ? Number(usage.billedTokens) : derivedBilled
      const internalCalls = usage && Number(usage.internalCalls) > 0
        ? Number(usage.internalCalls)
        : (telemetry && Number(telemetry.steps) > 0 ? Number(telemetry.steps) : 0)
      const hasContext = contextTokens > 0
      const hasSessionTotal = usage && Number(usage.totalTokens) > 0
      const hasTokens = hasContext || billedTokens > 0 || hasSessionTotal
      const showBilling = billedTokens > 0 && (internalCalls > 1 || (hasContext && billedTokens > contextTokens))
      const fusionUsage = usage && usage.fusion && typeof usage.fusion === 'object' ? usage.fusion : null
      const fusionLeadTokens = fusionUsage
        ? ((Number(fusionUsage.leadInputTokens) || 0) + (Number(fusionUsage.leadOutputTokens) || 0) + (Number(fusionUsage.leadCacheReadTokens) || 0))
        : 0
      const fusionSidekickTokens = fusionUsage
        ? ((Number(fusionUsage.sidekickInputTokens) || 0) + (Number(fusionUsage.sidekickOutputTokens) || 0) + (Number(fusionUsage.sidekickCacheReadTokens) || 0))
        : 0
      const fusionTotalTokens = fusionLeadTokens + fusionSidekickTokens
      const fusionSidekickPct = fusionTotalTokens > 0 ? Math.round((fusionSidekickTokens / fusionTotalTokens) * 100) : 0
      const servingAccount = usage && status && Array.isArray(status.accounts)
        ? (status.accounts.filter((row) => row && row.id === usage.accountId)[0] || null)
        : null
      const quotaPill = quota && quota.state === 'ok' && quota.quota
        ? (quota.quota.hideWeeklyQuota !== true && quota.quota.weeklyRemainingPercent !== undefined
          ? `${t('W', '周')} ${Math.round(quota.quota.weeklyRemainingPercent)}%`
          : (quota.quota.hideDailyQuota !== true && quota.quota.dailyRemainingPercent !== undefined
            ? `${Math.round(quota.quota.dailyRemainingPercent)}%`
            : null))
        : null
      const pillMetric = error
        ? '!'
        : missingCli
          ? t('No CLI', '无 CLI')
          : signedOut
            ? t('Sign in', '未登录')
            : hasContext
              ? tokens(contextTokens)
              : hasSessionTotal
                ? tokens(usage.totalTokens)
                : (quotaPill || t('Ready', '待命'))

      const cachePings = cache && Number(cache.pings) > 0 ? Number(cache.pings) : 0
      const keepaliveNote = cacheActive && cache
        ? (cachePings > 0
          ? t(`Kept alive ×${cachePings}`, `已续期 ${cachePings} 次`)
          : (cache.keepalive === true ? t('Keepalive', '保活中') : null))
        : null
      const titleParts = [
        `Devin (${stateLabel(effectiveState)})`,
        hasContext
          ? `${t('Context now', '当前上下文')}: ${tokens(contextTokens)}`
          : hasSessionTotal
            ? `${t('Session tokens', '本会话用量')}: ${tokens(usage.totalTokens)}`
            : null,
        !error && !missingCli && !signedOut && cacheActive
          ? `${t('Prompt cache', '缓存有效')}: ${formatCacheDetailed(cacheRemainingMs)}${keepaliveNote ? ` · ${keepaliveNote}` : ''}`
          : null,
        signedOut ? t('Add an account in Settings → Devin', '请在「设置 → Devin」添加账号') : null,
        error ? error : null,
      ].filter(Boolean)
      const title = titleParts.join(' · ')
      const showCapsuleCache = !error && !missingCli && !signedOut && cacheActive
      const cacheRowValue = hasCacheInfo
        ? (cacheActive
          ? h('span', {
            style: cacheLow ? { color: 'var(--dsw-alias-state-warn-primary)', fontWeight: 500 } : undefined,
          }, `${formatCacheDetailed(cacheRemainingMs)}${keepaliveNote ? ` · ${keepaliveNote}` : ''}`)
          : h('span', { style: { opacity: 0.68 } }, t('Expired', '已过期')))
        : null

      return h('span', { ref: rootRef, className: 'devin-status-pill', style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          type: 'button',
          className: 'dsh-dv-pill-trigger',
          title,
          'aria-label': title,
          'aria-expanded': open,
          onClick: () => { setOpen(!open); if (!open) void refresh(false) },
        },
          h('span', { className: 'dsh-dv-dot', style: { background: stateDotColor(effectiveState) } }),
          h('span', {
            style: {
              fontWeight: 500,
              color: error || missingCli ? 'var(--dsw-alias-state-error-primary)' : signedOut ? 'var(--dsw-alias-state-warn-primary)' : 'inherit',
            },
          }, pillMetric),
          showCapsuleCache ? h('span', {
            className: 'dsh-dv-cache-pill',
            style: {
              fontWeight: 400,
              marginLeft: -2,
              opacity: cacheLow ? 1 : 0.78,
              color: cacheLow ? 'var(--dsw-alias-state-warn-primary)' : 'inherit',
            },
          }, `· ${formatCacheCompact(cacheRemainingMs)}`) : null),
        open ? h('div', {
          role: 'dialog',
          'aria-label': t('Devin ACP status', 'Devin ACP 状态'),
          className: 'dsh-dv-popover',
          style: {
            position: 'absolute',
            bottom: 'calc(100% + 8px)',
            right: 0,
            zIndex: 50,
            boxSizing: 'border-box',
            width: 'max-content',
            minWidth: 260,
            maxWidth: 'min(340px, calc(100vw - 24px))',
            padding: '12px 14px',
            fontSize: 12,
            lineHeight: 1.5,
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 8 } },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500, fontSize: 12 } },
              devinGlyph(15),
              t('Devin ACP', 'Devin ACP')),
            h('button', {
              type: 'button',
              className: 'dsh-dv-popover-refresh',
              disabled: busy,
              title: t('Refresh', '刷新'),
              onClick: () => void refresh(true),
            }, busy ? '…' : t('Refresh', '刷新'))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
            h(PopoverRow, {
              label: t('Status', '状态'),
              value: `${stateLabel(effectiveState)}${status && status.shortVersion && status.shortVersion !== 'unknown' ? ` · v${status.shortVersion}` : ''}`,
            }),
            servingAccount ? h(PopoverRow, { label: t('Account', '账号'), value: accountTitle(servingAccount) }) : null,
            !hasTokens && cacheRowValue !== null ? h(PopoverRow, { label: t('Prompt cache', '缓存有效'), value: cacheRowValue }) : null),
          quota ? h('div', {
            style: {
              marginTop: 8,
              paddingTop: 8,
              borderTop: '0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            },
          },
            quota.state === 'ok' && quota.quota
              ? h(QuotaRows, { snapshot: quota.quota, row: PopoverRow })
              : h(PopoverRow, {
                label: t('Quota', '额度'),
                value: h('span', { style: { opacity: 0.68, whiteSpace: 'normal' } }, quota.reason ? quota.reason : t('Loading…', '读取中…')),
              })) : null,
          hasTokens ? h('div', {
            style: {
              marginTop: 8,
              paddingTop: 8,
              borderTop: '0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            },
          },
            h(PopoverRow, {
              label: t('In / Out', '输入 / 输出'),
              value: `${tokens(usage.inputTokens)} / ${tokens(usage.outputTokens)}${usage.reasoningTokens > 0 ? ` · ${t('Thinking', '思考')} ${tokens(usage.reasoningTokens)}` : ''}`,
            }),
            hasContext ? h(PopoverRow, {
              label: t('Context now', '当前上下文'),
              value: tokens(contextTokens),
            }) : null,
            showBilling ? h(PopoverRow, {
              label: t('Billed total', '累计计费'),
              value: `${tokens(billedTokens)}${internalCalls > 1 ? ` (${internalCalls} ${t('internal calls', '次内部调用')})` : ''}`,
            }) : h(PopoverRow, {
              label: t('Session total', '本会话合计'),
              value: `${tokens(usage.totalTokens)} (${usage.turns || 1} ${t('turns', '轮')})`,
            }),
            fusionUsage ? h(PopoverRow, {
              label: t('Lead', '主模型'),
              value: `${fusionUsage.leadModel} · ${tokens(fusionLeadTokens)} (${Number(fusionUsage.leadTurns) || 0} ${t('calls', '次')})`,
            }) : null,
            fusionUsage ? h(PopoverRow, {
              label: t('Sidekick', '副手'),
              value: `${fusionUsage.sidekickModel} · ${tokens(fusionSidekickTokens)} (${Number(fusionUsage.sidekickTurns) || 0} ${t('calls', '次')}${fusionSidekickPct > 0 ? ` · ${fusionSidekickPct}%` : ''})`,
            }) : null,
            telemetry && telemetry.decodeMs > 0 && telemetry.decodeTokens > 0 ? h(PopoverRow, {
              label: t('Speed', '输出速度'),
              value: `${formatTpsNumber(telemetry.decodeTokens / (telemetry.decodeMs / 1_000))} tok/s`,
            }) : null,
            cacheRowValue !== null ? h(PopoverRow, {
              label: t('Prompt cache', '缓存有效'),
              value: cacheRowValue,
            }) : null) : null,
          signedOut ? h('div', {
            style: {
              marginTop: 8,
              paddingTop: 8,
              borderTop: '0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))',
            },
          }, t('Add an account in Settings → Devin', '请在「设置 → Devin」添加账号')) : null,
          error ? h('div', { role: 'status', style: { marginTop: 8, color: 'var(--dsw-alias-state-error-primary)', fontSize: 11, whiteSpace: 'normal' } }, error) : null)
          : null)
    }

    // ── Account pool ──────────────────────────────────────────────────────────

    /** Display label the Host gives the machine account when it has no remark. */
    const SYSTEM_ACCOUNT_LABEL = 'This Mac'
    /** Key the Host gives the machine account. */
    const SYSTEM_ACCOUNT_ID = 'default'
    /** Longest remark the Host accepts. Matches `MAX_ACCOUNT_REMARK`. */
    const REMARK_LIMIT = 64
    /** Pending marker for the add row, which has no account key yet. */
    const ADD_PENDING = '__draft__'
    /** Pending marker for the "use this machine's login" action. */
    const USE_SYSTEM_PENDING = '__system__'

    /** An unreported account list is never mistaken for an empty one: saving it would drop every account. */
    const accountsLoaded = (source) => Array.isArray(source)
    const clampInt = (value, min, max, fallback) => {
      const num = Number(value)
      if (!Number.isFinite(num)) return fallback
      return Math.min(max, Math.max(min, Math.round(num)))
    }
    const cleanRemark = (value) => String(value ?? '').trim().replace(/\s+/g, ' ')
    const messageOf = (error) => (error instanceof Error ? error.message : String(error))

    /** A row's remark as stored: the machine row's default label is never frozen in as a remark. */
    const storedDisplayName = (row) => {
      const label = typeof row.label === 'string' ? row.label.trim() : ''
      return row.system === true && label === SYSTEM_ACCOUNT_LABEL ? '' : label
    }

    /** One account profile as the configure request spells it. */
    const accountProfileOf = (row, visibleModels) => ({
      id: row.id,
      displayName: storedDisplayName(row),
      enabled: row.system === true ? true : row.enabled !== false,
      ...(row.system === true ? { system: true } : {}),
      visibleModels: (Array.isArray(visibleModels) ? visibleModels : []).filter((id) => typeof id === 'string'),
      priority: clampInt(row.priority, 1, 999, 1),
      weight: clampInt(row.weight, 1, 100, 1),
    })

    /** Directory key for a new account; fresh so a removed account's sandbox is never reused. */
    const freshAccountId = (existing) => {
      const used = existing.map((row) => (row && typeof row.id === 'string' ? row.id : ''))
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
      for (;;) {
        let suffix = ''
        for (let i = 0; i < 8; i += 1) suffix += alphabet[Math.floor(Math.random() * alphabet.length)]
        const id = `acc-${suffix}`
        if (used.indexOf(id) < 0) return id
      }
    }

    const accountTitle = (row) => {
      const remark = storedDisplayName(row)
      if (remark) return remark
      if (row.system === true) return t('This Mac', '本机')
      return row.identity || (row.source === 'api-key' ? `API Key ${row.keyHint || ''}`.trim() : t('Untitled', '未命名'))
    }

    const sourceLabel = (row) => {
      if (!row.signedIn) return t('Not signed in', '未登录')
      if (row.source === 'api-key') return 'API Key'
      if (row.source === 'system') return t('Local login', '本机登录')
      return t('Browser sign-in', '浏览器登录')
    }

    const cooldownLabel = (until) => {
      const ms = Date.parse(until) - Date.now()
      if (!Number.isFinite(ms) || ms <= 0) return t('ending', '即将结束')
      const minutes = Math.ceil(ms / 60_000)
      return minutes >= 60 ? t(`${Math.ceil(minutes / 60)} h`, `${Math.ceil(minutes / 60)} 小时`) : t(`${minutes} min`, `${minutes} 分钟`)
    }

    /** Account-level model subset: candidates come from what the account reported, narrowed by the provider list. */
    const devinAccountAdapter = (client, accountId, title) => (MS ? MS.accountAdapter({
      client,
      accountId,
      title,
      fetch: () => client.warmup({ accountId }),
      submit: (status, ids) => client.configure({
        accounts: (status && Array.isArray(status.accounts) ? status.accounts : [])
          .map((row) => accountProfileOf(row, row.id === accountId ? ids : row.visibleModels)),
      }),
    }) : null)

    const accountGlyph = (system) => h('svg', {
      viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: system
        ? 'M3 5.5h18v11H3zM8 20h8M12 16.5V20M7 9.5l2 2-2 2M12 13.5h4'
        : 'M12 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM5 20c0-3.6 3.1-6 7-6s7 2.4 7 6',
      stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const copyIcon = () => h('svg', {
      viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M9.5 9.5h7a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 8 18v-7a1.5 1.5 0 0 1 1.5-1.5zM5 15h-.5A1.5 1.5 0 0 1 3 13.5v-7A1.5 1.5 0 0 1 4.5 5h7A1.5 1.5 0 0 1 13 6.5V7',
      stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    function SmallButton(props) {
      const variant = props.variant || 'default'
      const className = ['dsh-dv-btn', variant === 'primary' ? 'dsh-dv-btn-primary' : variant === 'danger' ? 'dsh-dv-btn-danger' : '', props.className || '']
        .filter(Boolean).join(' ')
      return h('button', {
        type: 'button',
        className,
        disabled: props.disabled === true,
        title: props.title,
        'aria-label': props.ariaLabel,
        onClick: props.onClick,
        style: props.style,
      }, props.children)
    }

    /** Place text on the clipboard; returns whether it succeeded. */
    async function copyText(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(String(text ?? ''))
          return true
        }
      } catch { /* an explicit denial reports failure */ }
      return false
    }

    /** One copy action for a read-only line of the sign-in hand-off. */
    function CopyButton(props) {
      const [copied, setCopied] = React.useState(false)
      const label = copied ? t('Copied', '已复制') : props.label
      return h('button', {
        type: 'button',
        className: 'dsh-dv-acc-copy',
        'data-dv-copy': props.kind,
        'data-copied': copied ? 'true' : undefined,
        title: label,
        'aria-label': label,
        onClick: () => {
          if (copied) return
          void copyText(props.text).then((ok) => {
            if (!ok) return
            setCopied(true)
            setTimeout(() => setCopied(false), 1400)
          })
        },
      }, copied ? checkMark() : copyIcon())
    }

    function AccountCard(props) {
      const row = props.row
      const system = row.system === true
      const busy = props.busy === true
      const running = (kind) => props.runningKind === kind
      const ticket = props.ticket
      const signedIn = row.signedIn === true
      const modelNote = Array.isArray(row.visibleModels) && row.visibleModels.length > 0
        ? t(`Routes ${row.visibleModels.length} models`, `限 ${row.visibleModels.length} 个模型`)
        : (signedIn ? t(`Follows global models · ${(row.availableModels || []).length} available`, `跟随全局模型 · 可用 ${(row.availableModels || []).length} 个`) : null)
      const subtitle = row.identity && storedDisplayName(row) ? row.identity : (row.keyHint && storedDisplayName(row) ? `API Key ${row.keyHint}` : null)
      return h('div', { className: 'dsh-dv-acc-card', 'data-dv-account': row.id, style: row.enabled === false ? { opacity: 0.68 } : undefined },
        h('div', { className: 'dsh-dv-acc-head' },
          h('div', { className: 'dsh-dv-acc-identity' },
            h('span', { className: 'dsh-dv-acc-avatar' }, accountGlyph(system)),
            h('div', { className: 'dsh-dv-acc-meta' },
              h('div', { className: 'dsh-dv-acc-line' },
                h('span', { className: 'dsh-dv-acc-title', title: accountTitle(row) }, accountTitle(row)),
                h('span', { className: signedIn ? 'dsh-dv-acc-badge dsh-dv-acc-badge-on' : 'dsh-dv-acc-badge' }, sourceLabel(row)),
                h('span', { className: 'dsh-dv-acc-badge', title: t(`Priority ${row.priority} · Weight ${row.weight}`, `优先级 ${row.priority} · 权重 ${row.weight}`) },
                  Number(row.weight) > 1 ? `P${row.priority} · ×${row.weight}` : `P${row.priority}`)),
              h('div', { className: 'dsh-dv-acc-sub' },
                subtitle ? h('span', { className: 'dsh-dv-acc-ellipsis' }, subtitle) : null,
                h('span', null, t(`${Number(row.sessions) || 0} sessions`, `${Number(row.sessions) || 0} 会话`)),
                modelNote ? h('span', null, modelNote) : null))),
          h('div', { className: 'dsh-dv-acc-actions' },
            system || !signedIn ? null : h(SmallButton, { disabled: busy, onClick: props.onToggleEnabled }, running('toggle') ? '…' : row.enabled === false ? t('Enable', '启用') : t('Disable', '停用')),
            signedIn ? h(SmallButton, { disabled: busy, onClick: props.onEdit }, t('Edit', '编辑')) : null,
            !signedIn && !system ? h(SmallButton, { variant: 'primary', disabled: busy || !props.terminalLogin, title: props.terminalLogin ? undefined : t('Browser sign-in is unavailable here; use an API key', '当前环境不支持浏览器登录，请使用 API Key'), onClick: props.onLogin }, running('login') ? '…' : t('Browser sign-in', '浏览器登录')) : null,
            !signedIn && !system ? h(SmallButton, { disabled: busy, onClick: props.onToggleKey }, t('API key', 'API Key')) : null,
            props.confirmingRemove
              ? h('span', { className: 'dsh-dv-stack' },
                h(SmallButton, { variant: 'danger', disabled: busy, onClick: props.onConfirmRemove }, running('remove') ? '…' : t('Confirm remove', '确认删除')),
                h(SmallButton, { disabled: busy, onClick: props.onCancelRemove }, t('Cancel', '取消')))
              : h(SmallButton, { variant: 'danger', disabled: busy, onClick: props.onAskRemove }, t('Remove', '删除')))),
        system && !signedIn ? h('div', { className: 'dsh-dv-acc-panel' },
          h('div', { className: 'dsh-dv-muted' }, t('This machine has no Devin login yet. Sign in once in a terminal, then click Refresh.', '这台机器还没有登录 Devin。在终端登录一次后点击右上角「刷新」。')),
          h(CopyableCommand, { command: 'devin auth login' })) : null,
        row.cooldown ? h('div', { className: 'dsh-dv-acc-cooldown', title: row.cooldown.reason },
          t(`Paused for ${cooldownLabel(row.cooldown.until)}: ${row.cooldown.reason}`, `冷却 ${cooldownLabel(row.cooldown.until)}：${row.cooldown.reason}`)) : null,
        row.error && !row.cooldown ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, row.error) : null,
        ticket ? h('div', { className: 'dsh-dv-acc-panel', 'data-dv-ticket': row.id },
          h('div', { className: 'dsh-dv-muted' }, t('Open the link, sign in with the Devin account to add, then paste the code shown on the page.', '打开链接，用要添加的 Devin 账号登录，再把页面上显示的授权码粘贴到下方。')),
          h('div', { className: 'dsh-dv-acc-copyrow' },
            h('a', { href: ticket.url, target: '_blank', rel: 'noreferrer', className: 'dsh-dv-acc-link' }, ticket.url),
            h(CopyButton, { kind: 'link', text: ticket.url, label: t('Copy sign-in link', '复制登录链接') })),
          ticket.command ? h('div', { className: 'dsh-dv-acc-copyrow' },
            h('code', { className: 'dsh-dv-acc-command' }, ticket.command),
            h(CopyButton, { kind: 'command', text: ticket.command, label: t('Copy terminal command', '复制终端命令') })) : null,
          h('div', { className: 'dsh-dv-acc-inline' },
            h('input', {
              type: 'text',
              className: 'dsh-dv-input dsh-dv-acc-field',
              value: props.code,
              placeholder: t('Paste the authorization code', '粘贴授权码'),
              'aria-label': t('Authorization code', '授权码'),
              disabled: busy,
              onChange: (e) => props.onChangeCode(e.target.value ?? ''),
              onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); props.onSubmitCode() } },
            }),
            h(SmallButton, { variant: 'primary', className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onSubmitCode }, running('code') ? '…' : t('Submit', '提交')),
            h(SmallButton, { className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onCancelLogin }, running('cancel') ? '…' : t('Cancel', '取消')))) : null,
        props.keyOpen ? h('div', { className: 'dsh-dv-acc-panel', 'data-dv-apikey': row.id },
          h('div', { className: 'dsh-dv-muted' }, t('The key is verified with devin acp before it is saved in this account\'s private directory (mode 600).', '保存前先用 devin acp 校验；校验通过后存入该账号的私有目录（权限 600）。')),
          h('div', { className: 'dsh-dv-acc-inline' },
            h('input', {
              type: 'password',
              autoComplete: 'off',
              className: 'dsh-dv-input dsh-dv-acc-field',
              value: props.apiKey,
              placeholder: t('Paste a Devin / Windsurf API key', '粘贴 Devin / Windsurf API Key'),
              'aria-label': t('API key', 'API Key'),
              disabled: busy,
              onChange: (e) => props.onChangeKey(e.target.value ?? ''),
              onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); props.onSubmitKey() } },
            }),
            h(SmallButton, { variant: 'primary', className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onSubmitKey }, running('key') ? t('Verifying…', '校验中…') : t('Save', '保存')),
            h(SmallButton, { className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onToggleKey }, t('Cancel', '取消')))) : null,
        props.error ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, props.error) : null,
        props.notice ? h('div', { role: 'status', className: 'dsh-dv-acc-notice' }, props.notice) : null)
    }

    function Stepper(props) {
      const value = clampInt(props.value, 1, props.max, 1)
      return h('div', { className: 'dsh-dv-acc-stat' },
        h('span', { className: 'dsh-dv-acc-stat-label' }, props.label),
        h('div', { className: 'dsh-dv-acc-stepper' },
          h('button', { type: 'button', className: 'dsh-dv-acc-step', 'aria-label': props.decLabel, disabled: props.disabled || value <= 1, onClick: () => props.onChange(value - 1) }, '−'),
          h('input', {
            type: 'number', min: 1, max: props.max, className: 'dsh-dv-input dsh-dv-acc-number', 'aria-label': props.label,
            value: String(value), disabled: props.disabled,
            onChange: (e) => props.onChange(clampInt(e.target.value, 1, props.max, value)),
          }),
          h('button', { type: 'button', className: 'dsh-dv-acc-step', 'aria-label': props.incLabel, disabled: props.disabled || value >= props.max, onClick: () => props.onChange(value + 1) }, '+')),
        h('p', { className: 'dsh-dv-acc-hint' }, props.hint))
    }

    function AccountEditorModal(props) {
      const row = props.row
      if (row === null) return h(Modal, { open: false, onClose: props.onClose, title: '' })
      const draft = props.draft
      const busy = props.busy === true
      const usage = row.usage && typeof row.usage === 'object' ? row.usage : { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      const footer = [
        row.system === true ? null : h(SmallButton, { key: 'relogin', className: 'dsh-dv-btn-tall dsh-dv-acc-start', disabled: busy, onClick: props.onRelogin }, t('Sign in again', '重新登录')),
        h(SmallButton, { key: 'cancel', className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onClose }, t('Cancel', '取消')),
        h(SmallButton, { key: 'save', variant: 'primary', className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onSave }, props.saving ? '…' : t('Save', '保存')),
      ].filter(Boolean)
      return h(Modal, {
        open: true,
        onClose: () => { if (!busy) props.onClose() },
        title: t(`Edit account · ${accountTitle(row)}`, `编辑账号 · ${accountTitle(row)}`),
        closeLabel: t('Close', '关闭'),
        className: 'dsh-dv-acc-modal',
        footer,
      },
      h('div', { className: 'dsh-dv-acc-editor', 'data-dv-editor': row.id },
        h('label', { className: 'dsh-dv-acc-inline' },
          h('span', { className: 'dsh-dv-acc-label' }, t('Remark', '备注名称')),
          h('input', {
            type: 'text', className: 'dsh-dv-input dsh-dv-acc-field', value: draft.remark, maxLength: REMARK_LIMIT,
            'aria-label': t('Account remark', '账号备注'),
            placeholder: row.identity || t('Optional display name', '可选，留空显示登录邮箱'),
            disabled: busy,
            onChange: (e) => props.onDraftChange({ remark: e.target.value ?? '' }),
          })),
        h('div', { className: 'dsh-dv-acc-grid2' },
          h(Stepper, {
            label: t('Priority', '优先级'), max: 999, value: draft.priority, disabled: busy,
            decLabel: t('Raise priority', '提高优先级'), incLabel: t('Lower priority', '降低优先级'),
            hint: t('Smaller runs first (1 > 2)', '数值越小越优先调度（1 优先于 2）'),
            onChange: (priority) => props.onDraftChange({ priority }),
          }),
          h(Stepper, {
            label: t('Weight', '权重'), max: 100, value: draft.weight, disabled: busy,
            decLabel: t('Decrease weight', '减小权重'), incLabel: t('Increase weight', '增大权重'),
            hint: t('Load share within the same priority', '同优先级下按权重比例分配会话'),
            onChange: (weight) => props.onDraftChange({ weight }),
          })),
        MS ? h(MS.ModelSelectionBlock, {
          adapter: devinAccountAdapter(props.client, row.id, t('Routable models', '账号调度模型')),
          disabled: busy,
          compact: true,
          draftIds: draft.visibleModels,
          onDraftChange: (ids) => props.onDraftChange({ visibleModels: ids }),
        }) : null,
        h('div', { className: 'dsh-dv-acc-sub' },
          h('span', null, t(`Input ${tokens(usage.inputTokens)}`, `输入 ${tokens(usage.inputTokens)}`)),
          h('span', null, t(`Output ${tokens(usage.outputTokens)}`, `输出 ${tokens(usage.outputTokens)}`)),
          h('span', null, t(`Total ${tokens(usage.totalTokens)} this run`, `本次运行合计 ${tokens(usage.totalTokens)}`))),
        props.error ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, props.error) : null))
    }

    /**
     * Account pool panel. The Host replaces the whole list on every save, so
     * each mutation rebuilds every profile from the reported rows, the machine
     * row included.
     */
    function AccountsPanel(props) {
      const status = props.status
      const listLoaded = accountsLoaded(status && status.accounts)
      const rows = listLoaded ? status.accounts : []
      const terminalLogin = !!(status && status.terminalLogin)
      const [draftRemark, setDraftRemark] = React.useState('')
      const [pending, setPending] = React.useState(null)
      const [panelError, setPanelError] = React.useState(null)
      const [tickets, setTickets] = React.useState({})
      const [codes, setCodes] = React.useState({})
      const [keyOpen, setKeyOpen] = React.useState({})
      const [keys, setKeys] = React.useState({})
      const [rowErrors, setRowErrors] = React.useState({})
      const [rowNotices, setRowNotices] = React.useState({})
      const [editorId, setEditorId] = React.useState(null)
      const [drafts, setDrafts] = React.useState({})
      const [confirmRemoveId, setConfirmRemoveId] = React.useState(null)

      const busyId = pending === null ? null : pending.id
      const busy = busyId !== null
      const running = (id, kind) => busyId === id && pending.kind === kind
      const remember = (setter, id, value) => setter((prev) => ({ ...prev, [id]: value }))
      const report = (next) => { if (next && typeof next === 'object' && typeof props.onStatus === 'function') props.onStatus(next) }
      const refreshStatus = async () => report(await props.client.status())
      const profiles = () => rows.filter((row) => row && typeof row === 'object').map((row) => accountProfileOf(row, row.visibleModels))

      const apply = async (id, kind, accounts) => {
        if (!listLoaded) {
          setPanelError(t('Account list not loaded yet, try again shortly', '账号列表尚未加载，请稍后重试'))
          return null
        }
        setPending({ id, kind })
        setPanelError(null)
        try {
          const next = await props.client.configure({ accounts })
          report(next)
          return next
        } catch (error) {
          setPanelError(messageOf(error))
          return null
        } finally {
          setPending(null)
        }
      }

      const beginLogin = async (id) => {
        setPending({ id, kind: 'login' })
        remember(setRowErrors, id, null)
        remember(setRowNotices, id, null)
        remember(setKeyOpen, id, false)
        try {
          const ticket = await props.client.login({ accountId: id })
          remember(setTickets, id, { url: ticket.url, command: ticket.command })
        } catch (error) {
          remember(setRowErrors, id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const addRow = async () => {
        const remark = cleanRemark(draftRemark)
        if ([...remark].length > REMARK_LIMIT) {
          setPanelError(t(`Use at most ${REMARK_LIMIT} characters`, `备注最多 ${REMARK_LIMIT} 个字符`))
          return
        }
        const id = freshAccountId(rows)
        const next = await apply(ADD_PENDING, 'add', [...profiles(), { id, displayName: remark, enabled: true, visibleModels: [], priority: 1, weight: 1 }])
        if (next === null) return
        setDraftRemark('')
        if (next.terminalLogin) await beginLogin(id)
        else remember(setKeyOpen, id, true)
      }

      const addSystemRow = () => void apply(USE_SYSTEM_PENDING, 'add-system', [
        { id: SYSTEM_ACCOUNT_ID, system: true, displayName: '', enabled: true, visibleModels: [], priority: 1, weight: 1 },
        ...profiles(),
      ]).then((next) => { if (next !== null) return props.client.warmup({ accountId: SYSTEM_ACCOUNT_ID }).then(report, () => undefined) })

      const toggleRow = (row) => void apply(row.id, 'toggle', profiles().map((profile) => (profile.id === row.id ? { ...profile, enabled: row.enabled === false } : profile)))

      const removeRow = (row) => {
        setConfirmRemoveId(null)
        if (tickets[row.id]) void props.client.cancelLogin({ accountId: row.id }).catch(() => undefined)
        void apply(row.id, 'remove', profiles().filter((profile) => profile.id !== row.id))
      }

      const submitCode = async (row) => {
        const code = (codes[row.id] || '').trim()
        if (code.length === 0) {
          remember(setRowErrors, row.id, t('Paste the authorization code first', '请先粘贴授权码'))
          return
        }
        setPending({ id: row.id, kind: 'code' })
        remember(setRowErrors, row.id, null)
        try {
          const result = await props.client.loginCode({ accountId: row.id, code })
          if (result && result.success === true) {
            remember(setTickets, row.id, null)
            remember(setCodes, row.id, '')
            remember(setRowNotices, row.id, result.identity
              ? t(`Signed in as ${result.identity} · ${result.models} models`, `已登录 ${result.identity} · 读取到 ${result.models} 个模型`)
              : t(`Signed in · ${result.models} models`, `已登录 · 读取到 ${result.models} 个模型`))
          } else {
            remember(setRowErrors, row.id, (result && result.error) || t('The sign-in did not finish', '登录未完成'))
            remember(setTickets, row.id, null)
          }
          await refreshStatus()
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const cancelLogin = async (row) => {
        setPending({ id: row.id, kind: 'cancel' })
        try {
          report(await props.client.cancelLogin({ accountId: row.id }))
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          remember(setTickets, row.id, null)
          remember(setCodes, row.id, '')
          setPending(null)
        }
      }

      const toggleKey = (row) => {
        remember(setKeyOpen, row.id, !keyOpen[row.id])
        remember(setKeys, row.id, '')
        remember(setRowErrors, row.id, null)
      }

      const submitKey = async (row) => {
        const apiKey = (keys[row.id] || '').trim()
        if (apiKey.length === 0) {
          remember(setRowErrors, row.id, t('Paste the API key first', '请先粘贴 API Key'))
          return
        }
        setPending({ id: row.id, kind: 'key' })
        remember(setRowErrors, row.id, null)
        try {
          const result = await props.client.apiKey({ accountId: row.id, apiKey })
          if (result && result.success === true) {
            remember(setKeyOpen, row.id, false)
            remember(setKeys, row.id, '')
            remember(setRowNotices, row.id, t(`API key saved · ${result.models} models`, `API Key 已保存 · 读取到 ${result.models} 个模型`))
            await refreshStatus()
          } else {
            remember(setRowErrors, row.id, (result && result.error) || t('The key was not accepted', 'API Key 未通过校验'))
          }
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const baseDraft = (row) => ({
        remark: storedDisplayName(row),
        priority: clampInt(row.priority, 1, 999, 1),
        weight: clampInt(row.weight, 1, 100, 1),
        visibleModels: Array.isArray(row.visibleModels) ? [...row.visibleModels] : [],
      })
      const openEditor = (row) => {
        remember(setRowErrors, row.id, null)
        remember(setDrafts, row.id, baseDraft(row))
        setEditorId(row.id)
      }
      const saveEditor = async (row) => {
        const draft = drafts[row.id] || baseDraft(row)
        const remark = cleanRemark(draft.remark)
        if ([...remark].length > REMARK_LIMIT) {
          remember(setRowErrors, row.id, t(`Use at most ${REMARK_LIMIT} characters`, `备注最多 ${REMARK_LIMIT} 个字符`))
          return
        }
        const next = await apply(row.id, 'save', profiles().map((profile) => (profile.id === row.id
          ? { ...profile, displayName: row.system === true && remark === SYSTEM_ACCOUNT_LABEL ? '' : remark, priority: clampInt(draft.priority, 1, 999, 1), weight: clampInt(draft.weight, 1, 100, 1), visibleModels: [...draft.visibleModels] }
          : profile)))
        if (next !== null) setEditorId(null)
      }

      // While a browser sign-in waits for its code, notice a sign-in finished in a terminal instead.
      const openTickets = Object.keys(tickets).filter((id) => tickets[id]).join(',')
      React.useEffect(() => {
        if (openTickets.length === 0 || typeof props.client.accounts !== 'function') return undefined
        let live = true
        const handle = setInterval(() => {
          props.client.accounts().then((fresh) => {
            if (!live || !Array.isArray(fresh)) return
            const done = fresh.filter((row) => row && tickets[row.id] && row.signedIn === true)
            if (done.length === 0) return
            for (const row of done) {
              remember(setTickets, row.id, null)
              remember(setRowNotices, row.id, t('Signed in', '已登录'))
            }
            return refreshStatus()
          }).catch(() => undefined)
        }, 3000)
        return () => {
          live = false
          clearInterval(handle)
        }
      }, [openTickets])

      const editorRow = editorId === null ? null : (rows.filter((row) => row && row.id === editorId)[0] || null)
      const hasSystem = rows.some((row) => row && row.system === true)
      const signedInCount = rows.filter((row) => row && row.signedIn === true && row.enabled !== false).length

      return h('div', { className: 'dsh-dv-acc' },
        h('div', { className: 'dsh-dv-acc-section-head' },
          h('span', { className: 'dsh-dv-acc-section-title' }, t('Accounts', '账号')),
          h('span', { className: 'dsh-dv-tag' }, listLoaded ? t(`${signedInCount} ready · ${rows.length} total`, `可用 ${signedInCount} · 共 ${rows.length} 个`) : '—')),
        rows.length > 0 ? h('div', { className: 'dsh-dv-acc-list' }, ...rows.map((row) => h(AccountCard, {
          key: row.id,
          row,
          busy,
          terminalLogin,
          runningKind: busyId === row.id ? pending.kind : null,
          ticket: tickets[row.id] || null,
          code: codes[row.id] || '',
          keyOpen: !!keyOpen[row.id],
          apiKey: keys[row.id] || '',
          error: editorId === row.id ? null : (rowErrors[row.id] || null),
          notice: rowNotices[row.id] || null,
          confirmingRemove: confirmRemoveId === row.id,
          onToggleEnabled: () => toggleRow(row),
          onEdit: () => openEditor(row),
          onLogin: () => void beginLogin(row.id),
          onToggleKey: () => toggleKey(row),
          onChangeKey: (value) => remember(setKeys, row.id, value),
          onSubmitKey: () => void submitKey(row),
          onChangeCode: (value) => remember(setCodes, row.id, value),
          onSubmitCode: () => void submitCode(row),
          onCancelLogin: () => void cancelLogin(row),
          onAskRemove: () => { if (!busy) setConfirmRemoveId(row.id) },
          onConfirmRemove: () => removeRow(row),
          onCancelRemove: () => setConfirmRemoveId(null),
        }))) : h('p', { className: 'dsh-dv-acc-empty' }, t('No Devin account yet. Add one with a browser sign-in or an API key, or reuse this machine\'s login.', '还没有 Devin 账号。可以用浏览器登录或 API Key 添加账号，也可以直接使用本机登录。')),
        h('div', { className: 'dsh-dv-acc-inline' },
          h('input', {
            type: 'text',
            className: 'dsh-dv-input dsh-dv-acc-field',
            value: draftRemark,
            maxLength: REMARK_LIMIT,
            placeholder: t('Remark (optional)', '备注名称（可选）'),
            'aria-label': t('Remark (optional)', '备注名称（可选）'),
            disabled: busy || !listLoaded,
            onChange: (e) => setDraftRemark(e.target.value ?? ''),
            onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void addRow() } },
          }),
          h(SmallButton, { variant: 'primary', className: 'dsh-dv-btn-tall', disabled: busy || !listLoaded, onClick: () => void addRow() }, running(ADD_PENDING, 'add') ? '…' : t('Add account', '添加账号')),
          listLoaded && !hasSystem ? h(SmallButton, { className: 'dsh-dv-btn-tall', disabled: busy, onClick: addSystemRow }, running(USE_SYSTEM_PENDING, 'add-system') ? '…' : t('Use this machine\'s login', '使用本机登录')) : null),
        panelError ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, panelError) : null,
        h(AccountEditorModal, {
          row: editorRow,
          draft: editorRow === null ? null : (drafts[editorRow.id] || baseDraft(editorRow)),
          busy,
          saving: editorRow !== null && running(editorRow.id, 'save'),
          client: props.client,
          error: editorRow === null ? null : (rowErrors[editorRow.id] || null),
          onClose: () => setEditorId(null),
          onSave: () => void saveEditor(editorRow),
          onRelogin: () => {
            setEditorId(null)
            if (terminalLogin) void beginLogin(editorRow.id)
            else remember(setKeyOpen, editorRow.id, true)
          },
          onDraftChange: (patch) => setDrafts((prev) => ({ ...prev, [editorRow.id]: { ...(prev[editorRow.id] || baseDraft(editorRow)), ...patch } })),
        }))
    }

    const parseOfficialFusionId = (id) => {
      if (typeof id !== 'string' || !id.startsWith('fusion-')) return null
      const marker = '-sidekick-'
      const idx = id.indexOf(marker, 'fusion-'.length)
      if (idx <= 'fusion-'.length) return null
      const lead = id.slice('fusion-'.length, idx).trim()
      const sidekick = id.slice(idx + marker.length).trim()
      return lead && sidekick ? { lead, sidekick } : null
    }

    const EFFORT_CHOICES = () => [
      { value: '', label: t('Auto / default', '自动 / 默认') },
      { value: 'off', label: t('Off', '关闭') },
      { value: 'minimal', label: t('Minimal', '极简') },
      { value: 'low', label: t('Low', '低') },
      { value: 'medium', label: t('Medium', '中') },
      { value: 'high', label: t('High', '高') },
      { value: 'xhigh', label: t('Extra High', '超高') },
      { value: 'max', label: t('Max', '最大') },
    ]

    function FusionPresetModal(props) {
      if (!props.open || !props.draft) return h(Modal, { open: false, onClose: props.onClose, title: '' })
      const draft = props.draft
      const busy = props.busy === true
      const models = props.models
      const footer = [
        h(SmallButton, { key: 'cancel', className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onClose }, t('Cancel', '取消')),
        h(SmallButton, { key: 'save', variant: 'primary', className: 'dsh-dv-btn-tall', disabled: busy, onClick: props.onSave }, busy ? '…' : t('Save preset', '保存组合')),
      ]
      return h(Modal, {
        open: true,
        onClose: () => { if (!busy) props.onClose() },
        title: draft.id ? t(`Edit Fusion preset · ${draft.name || draft.id}`, `编辑 Fusion 组合 · ${draft.name || draft.id}`) : t('New Proxy Fusion preset', '新建 Proxy Fusion 自定义组合'),
        closeLabel: t('Close', '关闭'),
        className: 'dsh-dv-acc-modal',
        footer,
      },
      h('div', { className: 'dsh-dv-acc-editor', 'data-dv-fusion-modal': 'true' },
        h('div', { className: 'dsh-dv-fusion-field' },
          h('span', { className: 'dsh-dv-acc-stat-label' }, t('Display name', '组合名称')),
          h('input', {
            type: 'text',
            className: 'dsh-dv-input dsh-dv-fusion-name',
            value: draft.name,
            maxLength: 80,
            'aria-label': t('Fusion preset name', '组合名称'),
            placeholder: t('Optional (auto-named from Lead + Sidekick)', '可选，留空自动按主副模型命名'),
            disabled: busy,
            onChange: (e) => props.onChange({ name: e && e.target ? e.target.value : '' }),
          })),
        h('div', { className: 'dsh-dv-acc-grid2' },
          h('div', { className: 'dsh-dv-acc-stat' },
            h('span', { className: 'dsh-dv-acc-stat-label' }, t('Lead planner', '主模型（规划 / 审校）')),
            h('select', {
              className: 'dsh-dv-select',
              'aria-label': t('Lead model', '主模型'),
              value: draft.leadModel,
              disabled: busy,
              onChange: (e) => props.onChange({ leadModel: e && e.target ? e.target.value : '' }),
            }, ...models.map((m) => h('option', { key: m.id, value: m.id }, `${m.name || m.id} (${m.id})`))),
            h('select', {
              className: 'dsh-dv-select',
              'aria-label': t('Lead effort', '主模型思考强度'),
              value: draft.leadEffort || '',
              disabled: busy,
              onChange: (e) => props.onChange({ leadEffort: e && e.target ? e.target.value : '' }),
            }, ...EFFORT_CHOICES().map((opt) => h('option', { key: opt.value, value: opt.value }, `${t('Effort', '思考')}: ${opt.label}`)))),
          h('div', { className: 'dsh-dv-acc-stat' },
            h('span', { className: 'dsh-dv-acc-stat-label' }, t('Sidekick executor', '副手模型（工具执行）')),
            h('select', {
              className: 'dsh-dv-select',
              'aria-label': t('Sidekick model', '副手模型'),
              value: draft.sidekickModel,
              disabled: busy,
              onChange: (e) => props.onChange({ sidekickModel: e && e.target ? e.target.value : '' }),
            }, ...models.map((m) => h('option', { key: m.id, value: m.id }, `${m.name || m.id} (${m.id})`))),
            h('select', {
              className: 'dsh-dv-select',
              'aria-label': t('Sidekick effort', '副手思考强度'),
              value: draft.sidekickEffort || '',
              disabled: busy,
              onChange: (e) => props.onChange({ sidekickEffort: e && e.target ? e.target.value : '' }),
            }, ...EFFORT_CHOICES().map((opt) => h('option', { key: opt.value, value: opt.value }, `${t('Effort', '思考')}: ${opt.label}`))))),
        h('div', { className: 'dsh-dv-fusion-field' },
          h('span', { className: 'dsh-dv-acc-stat-label' }, t('Extra Sidekick instructions (optional)', '副手补充提示词（可选）')),
          h('textarea', {
            className: 'dsh-dv-input dsh-dv-fusion-textarea',
            rows: 3,
            maxLength: 1000,
            'aria-label': t('Sidekick prompt', '副手补充提示词'),
            placeholder: t('e.g. Always run unit tests before summarizing.', '例如：修改后先运行相关单测再返回摘要。'),
            value: draft.sidekickPrompt || '',
            disabled: busy,
            onChange: (e) => props.onChange({ sidekickPrompt: e && e.target ? e.target.value : '' }),
          })),
        props.error ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, props.error) : null))
    }

    function FusionPanel(props) {
      const status = props.status
      const isProxy = status && status.engineMode === 'proxy'
      const available = status && Array.isArray(status.availableModels) ? status.availableModels : []
      const [modalOpen, setModalOpen] = React.useState(false)
      const [draft, setDraft] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [panelError, setPanelError] = React.useState(null)
      const [selectedLead, setSelectedLead] = React.useState('')
      const [selectedSidekick, setSelectedSidekick] = React.useState('')

      const report = (next) => { if (next && typeof next === 'object' && typeof props.onStatus === 'function') props.onStatus(next) }
      const busy = props.disabled === true || saving

      if (isProxy) {
        const presets = Array.isArray(status.fusionPresets) ? status.fusionPresets : []
        const candidateModels = available.filter((m) => m && m.family !== 'fusion' && typeof m.id === 'string')
        const modelPool = candidateModels.length > 0 ? candidateModels : [
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
          { id: 'gpt-6-2-astra', name: 'GPT-6.2 Astra' },
          { id: 'swe-2-1', name: 'SWE-2.1' },
          { id: 'swe-2', name: 'SWE-2' },
        ]
        const defaultLead = (modelPool.find((m) => /opus|fable|gpt-6/i.test(m.id)) || modelPool[0]).id
        const defaultSidekick = (modelPool.find((m) => /^swe-2-1|^swe-2/i.test(m.id)) || modelPool[modelPool.length - 1]).id

        const savePresets = async (nextPresets) => {
          setSaving(true)
          setPanelError(null)
          try {
            const updated = await props.client.configure({ fusionPresets: nextPresets })
            report(updated)
            return updated
          } catch (error) {
            setPanelError(messageOf(error))
            return null
          } finally {
            setSaving(false)
          }
        }

        const openNew = () => {
          setPanelError(null)
          setDraft({
            id: '',
            name: '',
            leadModel: defaultLead,
            leadEffort: '',
            sidekickModel: defaultSidekick,
            sidekickEffort: '',
            sidekickPrompt: '',
            enabled: true,
          })
          setModalOpen(true)
        }

        const openEdit = (preset) => {
          setPanelError(null)
          setDraft({
            id: preset.id,
            name: preset.name || '',
            leadModel: preset.leadModel || defaultLead,
            leadEffort: preset.leadEffort || '',
            sidekickModel: preset.sidekickModel || defaultSidekick,
            sidekickEffort: preset.sidekickEffort || '',
            ...(preset.maxSidekickSteps > 0 ? { maxSidekickSteps: preset.maxSidekickSteps } : {}),
            sidekickPrompt: preset.sidekickPrompt || '',
            enabled: preset.enabled !== false,
          })
          setModalOpen(true)
        }

        const submitModal = async () => {
          if (!draft) return
          const clean = {
            id: draft.id || '',
            name: String(draft.name || '').trim(),
            leadModel: draft.leadModel,
            ...(draft.leadEffort ? { leadEffort: draft.leadEffort } : {}),
            sidekickModel: draft.sidekickModel,
            ...(draft.sidekickEffort ? { sidekickEffort: draft.sidekickEffort } : {}),
            ...(draft.maxSidekickSteps > 0 ? { maxSidekickSteps: clampInt(draft.maxSidekickSteps, 1, 100, 12) } : {}),
            ...(String(draft.sidekickPrompt || '').trim() ? { sidekickPrompt: String(draft.sidekickPrompt).trim() } : {}),
            enabled: draft.enabled !== false,
          }
          const nextList = draft.id
            ? presets.map((p) => (p.id === draft.id ? clean : p))
            : [...presets, clean]
          const updated = await savePresets(nextList)
          if (updated !== null) {
            setModalOpen(false)
            setDraft(null)
          }
        }

        return h('div', { className: 'dsh-dv-fusion', 'data-dv-fusion-panel': 'proxy' },
          h('div', { className: 'dsh-dv-acc-section-head' },
            h('span', { className: 'dsh-dv-acc-section-title' }, t('Proxy Fusion presets', 'Proxy Fusion 自定义组合')),
            h('span', { className: 'dsh-dv-stack' },
              h('span', { className: 'dsh-dv-tag' }, `${presets.length}`),
              h(SmallButton, { variant: 'primary', disabled: busy, onClick: openNew }, t('New preset', '新建组合')))),
          presets.length > 0
            ? h('div', { className: 'dsh-dv-acc-list' }, ...presets.map((preset) => h('div', {
              key: preset.id,
              className: 'dsh-dv-fusion-card',
              'data-dv-fusion': preset.id,
              style: preset.enabled === false ? { opacity: 0.68 } : undefined,
            },
            h('div', { className: 'dsh-dv-acc-head' },
              h('div', { className: 'dsh-dv-acc-meta' },
                h('div', { className: 'dsh-dv-acc-line' },
                  h('span', { className: 'dsh-dv-acc-title', title: preset.name || preset.id }, preset.name || preset.id),
                  h('span', { className: preset.enabled === false ? 'dsh-dv-acc-badge' : 'dsh-dv-acc-badge dsh-dv-acc-badge-on' },
                    preset.enabled === false ? t('Disabled', '已停用') : t('Active', '已启用'))),
                h('div', { className: 'dsh-dv-acc-sub' },
                  h('span', null, `${preset.leadModel}${preset.leadEffort ? ` (${preset.leadEffort})` : ''} + ${preset.sidekickModel}${preset.sidekickEffort ? ` (${preset.sidekickEffort})` : ''}`))),
              h('div', { className: 'dsh-dv-acc-actions' },
                h(SmallButton, {
                  disabled: busy,
                  onClick: () => void savePresets(presets.map((p) => (p.id === preset.id ? { ...p, enabled: p.enabled === false } : p))),
                }, preset.enabled === false ? t('Enable', '启用') : t('Disable', '停用')),
                h(SmallButton, { disabled: busy, onClick: () => openEdit(preset) }, t('Edit', '编辑')),
                h(SmallButton, {
                  variant: 'danger',
                  disabled: busy,
                  onClick: () => void savePresets(presets.filter((p) => p.id !== preset.id)),
                }, t('Remove', '删除')))))))
            : h('p', { className: 'dsh-dv-acc-empty' }, t('No custom Fusion preset yet. Pair any Lead model with an economical Sidekick while keeping all DSH tools and MCP servers.', '尚未添加自定义组合。可将任意主模型与经济/免费副手自由配对，并完整保留 DSH 工具与 MCP 能力。')),
          panelError && !modalOpen ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, panelError) : null,
          h(FusionPresetModal, {
            open: modalOpen,
            draft,
            models: modelPool,
            busy,
            error: modalOpen ? panelError : null,
            onClose: () => { if (!busy) { setModalOpen(false); setDraft(null); setPanelError(null) } },
            onChange: (patch) => setDraft((prev) => ({ ...(prev || {}), ...patch })),
            onSave: () => void submitModal(),
          }))
      }

      const officialEntries = []
      for (const m of available) {
        if (!m || m.family !== 'fusion') continue
        const pair = parseOfficialFusionId(m.id)
        if (!pair) continue
        officialEntries.push({ model: m, lead: pair.lead, sidekick: pair.sidekick })
      }
      if (officialEntries.length === 0) return null

      const leads = []
      for (const item of officialEntries) {
        if (leads.indexOf(item.lead) < 0) leads.push(item.lead)
      }
      const activeLead = selectedLead && leads.includes(selectedLead) ? selectedLead : leads[0]
      const sidekicksForLead = officialEntries.filter((item) => item.lead === activeLead)
      const activeSidekickEntry = (selectedSidekick && sidekicksForLead.find((item) => item.sidekick === selectedSidekick))
        || sidekicksForLead.find((item) => item.sidekick === 'swe-2-1-medium' || item.sidekick === 'swe-2-medium')
        || sidekicksForLead[0]
      const currentAllow = Array.isArray(status.visibleModels) ? status.visibleModels : []
      const matchedOfficial = activeSidekickEntry ? activeSidekickEntry.model : null
      const alreadyEnabled = matchedOfficial ? (currentAllow.length === 0 || currentAllow.includes(matchedOfficial.id)) : true
      const enabledOfficial = currentAllow.length > 0
        ? officialEntries.filter((item) => currentAllow.includes(item.model.id))
        : []

      const updateVisibleModels = async (nextList) => {
        setSaving(true)
        setPanelError(null)
        try {
          report(await props.client.configure({ visibleModels: nextList }))
        } catch (error) {
          setPanelError(messageOf(error))
        } finally {
          setSaving(false)
        }
      }

      return h('div', { className: 'dsh-dv-fusion', 'data-dv-fusion-panel': 'native' },
        h('div', { className: 'dsh-dv-acc-section-head' },
          h('span', { className: 'dsh-dv-acc-section-title' }, t('Official Fusion pairings (ACP)', '官方 Fusion 组合（ACP）')),
          h('span', { className: 'dsh-dv-tag' },
            currentAllow.length > 0
              ? t(`${enabledOfficial.length} selected · ${officialEntries.length} total`, `已选 ${enabledOfficial.length} · 共 ${officialEntries.length} 个`)
              : t(`All ${officialEntries.length} visible`, `全部 ${officialEntries.length} 个可用`))),
        h('div', { className: 'dsh-dv-fusion-card' },
          h('div', { className: 'dsh-dv-acc-grid2' },
            h('div', { className: 'dsh-dv-fusion-field' },
              h('span', { className: 'dsh-dv-acc-stat-label' }, t('Lead', '主模型')),
              h('select', {
                className: 'dsh-dv-select',
                'aria-label': t('Official Fusion Lead', '官方 Fusion 主模型'),
                value: activeLead,
                disabled: busy,
                onChange: (e) => { setSelectedLead(e && e.target ? e.target.value : '') },
              }, ...leads.map((lead) => h('option', { key: lead, value: lead }, lead)))),
            h('div', { className: 'dsh-dv-fusion-field' },
              h('span', { className: 'dsh-dv-acc-stat-label' }, t('Official Sidekick', '官方副手')),
              h('select', {
                className: 'dsh-dv-select',
                'aria-label': t('Official Fusion Sidekick', '官方 Fusion 副手'),
                value: activeSidekickEntry ? activeSidekickEntry.sidekick : '',
                disabled: busy,
                onChange: (e) => { setSelectedSidekick(e && e.target ? e.target.value : '') },
              }, ...sidekicksForLead.map((entry) => h('option', { key: entry.sidekick, value: entry.sidekick }, entry.sidekick))))),
          h('div', { className: 'dsh-dv-acc-head' },
            h('span', { className: 'dsh-dv-muted' },
              currentAllow.length === 0
                ? t('Model allowlist is unrestricted; all official pairings are available.', '模型列表当前未设白名单限制，全部官方组合均已可用。')
                : (matchedOfficial ? matchedOfficial.name || matchedOfficial.id : '')),
            h(SmallButton, {
              variant: 'primary',
              disabled: busy || !matchedOfficial || alreadyEnabled,
              onClick: () => { if (matchedOfficial && !alreadyEnabled) void updateVisibleModels([...currentAllow, matchedOfficial.id]) },
            }, alreadyEnabled ? t('Added', '已在列表') : t('Add to models', '添加到模型列表'))),
          enabledOfficial.length > 0 ? h('div', { className: 'dsh-dv-fusion-chips' }, ...enabledOfficial.map((item) => h('span', {
            key: item.model.id,
            className: 'dsh-dv-fusion-chip',
            title: item.model.id,
          },
          h('span', null, `${item.lead} + ${item.sidekick}`),
          h('button', {
            type: 'button',
            className: 'dsh-dv-fusion-chip-rm',
            disabled: busy,
            'aria-label': t(`Remove ${item.model.id}`, `移除 ${item.model.id}`),
            onClick: () => void updateVisibleModels(currentAllow.filter((id) => id !== item.model.id)),
          }, '×')))) : null,
          panelError ? h('div', { role: 'alert', className: 'dsh-dv-acc-alert' }, panelError) : null))
    }

    function SettingsCard(props) {
      const [status, setStatus] = React.useState(null)
      const [quota, setQuota] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [openKey, setOpenKey] = React.useState(null)
      const rootRef = React.useRef(null)

      const adoptStatus = React.useCallback((s) => {
        if (s === null || typeof s !== 'object') return
        setStatus(s)
        setError(s.error || null)
        if (s.quota && typeof s.quota === 'object') setQuota((prev) => (prev && prev.state === 'ok' && s.quota.state !== 'ok' ? prev : s.quota))
      }, [])

      const load = React.useCallback(async (warm) => {
        setRefreshing(true)
        try {
          const next = warm ? await props.client.warmup() : await props.client.status()
          adoptStatus(next)
          setQuota(await props.client.quota(warm === true ? { force: true } : undefined))
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setRefreshing(false)
        }
      }, [props.client, adoptStatus])

      const applyPatch = React.useCallback(async (patch) => {
        setBusy(true)
        try {
          const next = await props.client.configure(patch)
          adoptStatus(next)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client, adoptStatus])

      React.useEffect(() => { void load(false) }, [load])
      useDismissOpenKey(openKey, setOpenKey, rootRef)

      const proxyEngine = status && status.engineMode === 'proxy'
      const missingCli = !proxyEngine && status && (status.cliFound === false || status.state === 'missing-cli')
      const signedOut = !missingCli && status && (status.state === 'signed-out' || (status.auth && status.auth.authenticated === false))
      const effectiveState = missingCli ? 'missing-cli' : signedOut ? 'signed-out' : (status ? status.state : 'idle')

      const statusBadges = status ? h('span', { className: 'dsh-dv-stack' },
        h('span', { className: 'dsh-dv-badge' },
          h('span', { className: 'dsh-dv-dot', style: { background: stateDotColor(effectiveState) } }),
          stateLabel(effectiveState)),
        status.shortVersion && status.shortVersion !== 'unknown'
          ? h('span', { className: 'dsh-dv-tag' }, `v${status.shortVersion}`)
          : null) : null

      const accountRows = status && Array.isArray(status.accounts) ? status.accounts : []
      const readyAccounts = accountRows.filter((row) => row && row.signedIn === true && row.enabled !== false).length
      const accountSummaryText = accountRows.length === 0
        ? t('None yet', '尚未添加')
        : t(`${readyAccounts} ready · ${accountRows.length} total`, `${readyAccounts} 个可用 · 共 ${accountRows.length} 个`)

      return h('section', { className: 'devin-settings-card' },
        h('div', { className: 'dsh-dv-header' },
          h('div', { className: 'dsh-dv-header-title' },
            devinGlyph(22),
            h('h3', null, (status && status.displayName) || 'Devin')),
          h('button', {
            type: 'button',
            className: 'dsh-dv-btn',
            disabled: refreshing || busy,
            onClick: () => void load(true),
          }, refreshIcon(), refreshing || busy ? '…' : t('Refresh', '刷新'))),
        h('div', { className: 'dsh-dv-settings-body', ref: rootRef },
          h(OnboardingBanner, { status }),
          status ? h('div', { className: 'dsh-dv-card' },
            h(InfoRow, { label: t('Status', '状态') }, statusBadges),
            !missingCli ? h(InfoRow, {
              label: t('Accounts', '账号'),
              value: accountSummaryText,
            }) : null,
            !missingCli ? (
              quota && quota.state === 'ok' && quota.quota
                ? h(QuotaRows, { snapshot: quota.quota, row: InfoRow, caption: quotaAccountLabel(status, quota) })
                : h(InfoRow, {
                  label: t('Quota', '额度'),
                  value: h('span', { className: 'dsh-dv-muted' }, quota && quota.reason ? quota.reason : t('Quota is unavailable', '额度不可用')),
                })
            ) : null,
            h(ChoiceRow, {
              label: t('Engine', '引擎'),
              options: engineOptions(),
              value: status.engineMode === 'proxy' ? 'proxy' : 'native',
              disabled: busy,
              open: openKey === 'engine',
              onToggle: (next) => setOpenKey(next ? 'engine' : null),
              onChange: (v) => void applyPatch({ engineMode: v }),
            }),
            proxyEngine ? h(ChoiceRow, {
              label: t('Cache keepalive', '缓存保活'),
              options: keepaliveOptions(),
              value: status.cacheKeepalive || '30m',
              disabled: busy,
              open: openKey === 'keepalive',
              onToggle: (next) => setOpenKey(next ? 'keepalive' : null),
              onChange: (v) => void applyPatch({ cacheKeepalive: v }),
            }) : null)
            : null,
          status && MS ? h(MS.ModelSelectionBlock, {
            adapter: devinModelAdapter(props.client),
            disabled: busy,
            onStatus: adoptStatus,
          }) : null,
          status && !missingCli ? h(FusionPanel, { status, client: props.client, disabled: busy, onStatus: adoptStatus }) : null,
          status && !missingCli ? h(AccountsPanel, { status, client: props.client, onStatus: adoptStatus }) : null),
        error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } }, error) : null)
    }

    const formatTpsNumber = (tps) => {
      const clamped = Math.max(0, Number(tps) || 0)
      return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
    }

    const formatStatDuration = (ms, tr) => {
      const s = (Number(ms) || 0) / 1_000
      if (s < 60) return tr('duration.compactSeconds', { seconds: Math.round(s * 10) / 10 }, `${Math.round(s * 10) / 10}${t('s', '秒')}`)
      const whole = Math.round(s)
      const minutes = Math.floor(whole / 60)
      const seconds = whole % 60
      return tr('duration.compactMinutes', { minutes, seconds }, `${minutes}${t('m ', '分')}${seconds}${t('s', '秒')}`)
    }

    const formatCompactTokenCount = (value, tr) => {
      const n = Math.max(0, Number(value) || 0)
      const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10))
      if (n < 1_000) return String(Math.round(n))
      if (n < 1_000_000) return tr('number.thousand', { value: scaled(n / 1_000) }, `${scaled(n / 1_000)}K`)
      return tr('number.million', { value: scaled(n / 1_000_000) }, `${scaled(n / 1_000_000)}M`)
    }

    const formatGroupedTokens = (value, tr) => {
      const digits = String(Math.max(0, Math.round(Number(value) || 0)))
      const sep = tr('number.groupSeparator', undefined, ',')
      const groups = []
      for (let end = digits.length; end > 0; end -= 3) {
        groups.unshift(digits.slice(Math.max(0, end - 3), end))
      }
      return groups.join(sep)
    }

    const formatCacheHitPct = (cacheRead, promptTotal) => {
      const denom = Math.max(0, Math.round(Number(promptTotal) || 0))
      const hit = Math.max(0, Math.round(Number(cacheRead) || 0))
      if (denom === 0) return null
      if (hit >= denom) return '100'
      const pctInt = Math.round((hit / denom) * 100)
      if (pctInt < 100) return String(pctInt)
      const miss = denom - hit
      let places = 1
      let scaled = miss * 200
      while (scaled <= denom / 10 && places < 5) {
        scaled *= 10
        places += 1
      }
      return (100 - (miss / denom) * 100).toFixed(places)
    }

    const makeChatTranslator = (slotT) => (key, params, fallback) => {
      if (typeof slotT === 'function') {
        try {
          const out = params === undefined ? slotT(key) : slotT(key, params)
          if (typeof out === 'string' && out.length > 0 && out !== key) return out
        } catch { /* fallback below */ }
      }
      return fallback
    }

    const gaugeIcon = () => (typeof IconGaugeOutlineRegular === 'function'
      ? h(IconGaugeOutlineRegular, null)
      : h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M3 11.5a5.5 5.5 0 1 1 10 0', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round' }),
        h('path', { d: 'M8 8.5l2.6-2.6', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round' })))

    const databaseIcon = () => (typeof IconDatabaseOutlineRegular === 'function'
      ? h(IconDatabaseOutlineRegular, null)
      : h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
        h('ellipse', { cx: 8, cy: 4, rx: 4.5, ry: 1.8, stroke: 'currentColor', 'stroke-width': 1.3 }),
        h('path', { d: 'M3.5 4v8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4', stroke: 'currentColor', 'stroke-width': 1.3 })))

    function isDevinAssistantNode(node) {
      if (!node || node.kind !== 'assistant') return false
      if (node.requestConfig && node.requestConfig.provider === PROVIDER) return true
      if (Array.isArray(node.blocks)) {
        for (const block of node.blocks) {
          if (block && block.kind === 'reasoning' && typeof block.text === 'string' && block.text.includes('[devin] ')) {
            return true
          }
        }
      }
      return false
    }

    function cleanJsonSafeSnippet(raw) {
      if (typeof raw !== 'string') return ''
      const lines = raw.split(/\r?\n/)
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length < 12) continue
        // Pick a contiguous slice free of JSON-escaped characters (`"`, `\`) so SQLite `instr(chat_message, snippet)` matches verbatim.
        const segs = trimmed.split(/["\\]+/)
        let best = ''
        for (const seg of segs) {
          const s = seg.trim()
          if (s.length > best.length) best = s
        }
        if (best.length >= 12) return best.slice(0, 40)
      }
      return ''
    }

    function extractStepHints(nodes) {
      if (!Array.isArray(nodes) || nodes.length === 0) return []
      const hints = []
      for (const node of nodes) {
        if (!node || node.kind !== 'assistant' || !node.timing) continue
        const startMs = node.timing.stepStartTime
        const endMs = node.timing.completedTime
        if (typeof startMs !== 'number' || typeof endMs !== 'number' || startMs <= 0 || endMs < startMs) continue
        let snippet = ''
        if (Array.isArray(node.blocks)) {
          for (let i = node.blocks.length - 1; i >= 0; i -= 1) {
            const b = node.blocks[i]
            if (b && b.kind === 'text' && typeof b.text === 'string') {
              snippet = cleanJsonSafeSnippet(b.text)
              if (snippet.length >= 12) break
            }
          }
          if (snippet.length < 12) {
            for (let i = node.blocks.length - 1; i >= 0; i -= 1) {
              const b = node.blocks[i]
              if (b && b.kind === 'reasoning' && typeof b.text === 'string') {
                const candidate = b.text.replace(/^\[devin\]\s*/gm, '')
                snippet = cleanJsonSafeSnippet(candidate)
                if (snippet.length >= 12) break
              }
            }
          }
        }
        hints.push({ startMs, endMs, ...(snippet.length >= 12 ? { snippet } : {}) })
      }
      return hints.slice(-32)
    }

    function deriveWindowStats(nodes, filterFn) {
      const turns = new Set()
      let steps = 0
      let llmMs = 0
      let toolMs = 0
      let ttftMs = 0
      let ttftSteps = 0
      let decodeMs = 0
      let decodeTokens = 0
      for (const node of nodes || []) {
        if (!node) continue
        if (node.kind === 'tool-result') {
          if (!filterFn && node.callTime !== null && typeof node.callTime === 'number') {
            toolMs += Math.max(0, node.time - node.callTime)
          }
          continue
        }
        if (node.kind !== 'assistant') continue
        if (filterFn && !filterFn(node)) continue
        turns.add(node.turn)
        steps += 1
        const timing = node.timing
        if (timing && timing.stepStartTime !== null && typeof timing.stepStartTime === 'number') {
          llmMs += Math.max(0, timing.completedTime - timing.stepStartTime)
          if (timing.firstTokenTime !== null && typeof timing.firstTokenTime === 'number') {
            ttftMs += Math.max(0, timing.firstTokenTime - timing.stepStartTime)
            ttftSteps += 1
            const out = node.usage && typeof node.usage === 'object' && typeof node.usage.outputTokens === 'number' && Number.isFinite(node.usage.outputTokens) && node.usage.outputTokens >= 0
              ? node.usage.outputTokens
              : null
            if (out !== null) {
              decodeMs += Math.max(0, timing.completedTime - timing.firstTokenTime)
              decodeTokens += out
            }
          }
        }
      }
      return { turns: turns.size, steps, llmMs, toolMs, ttftMs, ttftSteps, decodeMs, decodeTokens }
    }

    function resolveDevinNodePredicate(nodes, modelSelection) {
      const assistantNodes = (nodes || []).filter((n) => n && n.kind === 'assistant')
      const anyExplicit = assistantNodes.some((n) => n.requestConfig && typeof n.requestConfig.provider === 'string')
      if (anyExplicit) return isDevinAssistantNode
      if (assistantNodes.some(isDevinAssistantNode) || (modelSelection && modelSelection.lastUsed && modelSelection.lastUsed.provider === PROVIDER)) {
        return () => true
      }
      return isDevinAssistantNode
    }

    function mergeSessionStats(projectedStats, settledNodes, telemetry, modelSelection, running) {
      const base = projectedStats || deriveWindowStats(settledNodes)
      if (!telemetry || !(telemetry.steps > 0)) return base
      const predicate = resolveDevinNodePredicate(settledNodes, modelSelection)
      const assistantNodes = (settledNodes || []).filter((n) => n && n.kind === 'assistant')
      const devinNodes = assistantNodes.filter(predicate)
      const allDevin = assistantNodes.length === 0 || devinNodes.length === assistantNodes.length
      // telemetry.steps is Devin's internal inference-call count. The face keeps
      // DSH's own step count: one Devin turn is one DSH step.
      const steps = Math.max(base.steps, running ? 1 : 0)
      const internalCalls = telemetry.steps
      if (allDevin) {
        return {
          turns: Math.max(base.turns, running ? 1 : 0, 1),
          steps,
          internalCalls,
          llmMs: telemetry.llmMs,
          toolMs: telemetry.toolMs,
          ttftMs: telemetry.ttftMs,
          ttftSteps: telemetry.ttftSteps,
          decodeMs: telemetry.decodeMs,
          decodeTokens: telemetry.decodeTokens,
        }
      }
      const coarse = deriveWindowStats(settledNodes, predicate)
      return {
        turns: Math.max(base.turns, running ? 1 : 0, 1),
        steps,
        internalCalls,
        llmMs: Math.max(0, base.llmMs - coarse.llmMs) + telemetry.llmMs,
        toolMs: base.toolMs + telemetry.toolMs,
        ttftMs: Math.max(0, base.ttftMs - coarse.ttftMs) + telemetry.ttftMs,
        ttftSteps: Math.max(0, base.ttftSteps - coarse.ttftSteps) + telemetry.ttftSteps,
        decodeMs: Math.max(0, base.decodeMs - coarse.decodeMs) + telemetry.decodeMs,
        decodeTokens: Math.max(0, base.decodeTokens - coarse.decodeTokens) + telemetry.decodeTokens,
      }
    }

    function promptBuckets(usage) {
      return (usage.uncachedInputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
    }

    /** Latest internal call, the one-request sample DSH's context meter uses. */
    function requestUsageFromTelemetry(telemetry) {
      const latest = telemetry && telemetry.latestPrompt
      if (!latest || typeof latest.inputTokens !== 'number' || !Number.isFinite(latest.inputTokens) || latest.inputTokens < 0) return null
      const outputTokens = typeof latest.outputTokens === 'number' && Number.isFinite(latest.outputTokens) && latest.outputTokens >= 0
        ? latest.outputTokens
        : 0
      return {
        uncachedInputTokens: latest.inputTokens,
        outputTokens,
        cacheReadTokens: typeof latest.cacheReadTokens === 'number' && latest.cacheReadTokens >= 0 ? latest.cacheReadTokens : 0,
        cacheWriteTokens: typeof latest.cacheWriteTokens === 'number' && latest.cacheWriteTokens >= 0 ? latest.cacheWriteTokens : 0,
      }
    }

    /** Summed billing across the internal loop. Not a context size. */
    function billingUsageFromTelemetry(telemetry) {
      if (!telemetry || !(telemetry.steps > 0)) return null
      return {
        uncachedInputTokens: telemetry.uncachedInputTokens || 0,
        outputTokens: telemetry.outputTokens || 0,
        cacheReadTokens: telemetry.cacheReadTokens || 0,
        cacheWriteTokens: telemetry.cacheWriteTokens || 0,
      }
    }

    /** Shared per-session telemetry hub so ActivityPill and UsagePill share one RPC stream. */
    function createTelemetryHub(client) {
      const entries = new Map()
      const entryFor = (sessionId) => {
        let entry = entries.get(sessionId)
        if (!entry) {
          entry = {
            snapshot: { telemetry: null, session: null },
            listeners: new Set(),
            inflight: null,
            lastHintsKey: '',
            lastFetchAt: 0,
            subscribe(listener) {
              entry.listeners.add(listener)
              return () => { entry.listeners.delete(listener) }
            },
            getSnapshot() {
              return entry.snapshot
            },
            publish(next) {
              const prev = entry.snapshot
              if (JSON.stringify(prev.telemetry) === JSON.stringify(next.telemetry)
                && JSON.stringify(prev.session) === JSON.stringify(next.session)) return
              entry.snapshot = next
              for (const fn of [...entry.listeners]) fn()
            },
            refresh(hints, force) {
              const hintsKey = JSON.stringify(hints || [])
              const now = Date.now()
              if (entry.inflight) return entry.inflight
              if (!force && hintsKey === entry.lastHintsKey && now - entry.lastFetchAt < 1_500) {
                return Promise.resolve(entry.snapshot)
              }
              entry.lastHintsKey = hintsKey
              entry.lastFetchAt = now
              const task = client.usage(sessionId, hints).then((res) => {
                if (res && typeof res === 'object') {
                  entry.publish({
                    telemetry: res.telemetry || null,
                    session: res.session || null,
                  })
                }
                return entry.snapshot
              }).catch(() => entry.snapshot).finally(() => {
                if (entry.inflight === task) entry.inflight = null
              })
              entry.inflight = task
              return task
            },
          }
          entries.set(sessionId, entry)
        }
        return entry
      }
      return { entryFor }
    }

    function createPerformanceUsageStore(ctx) {
      let mode = 'detailed'
      const listeners = new Set()
      const readFrom = (form) => {
        const snap = form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : null
        const val = snap && snap.value && snap.value.performanceUsage
        return val === 'compact' ? 'compact' : 'detailed'
      }
      let unsub = null
      try {
        const forms = typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
        const form = forms && typeof forms.get === 'function' ? forms.get('ui-chat') : undefined
        if (form) {
          mode = readFrom(form)
          if (typeof form.subscribe === 'function') {
            unsub = form.subscribe(() => {
              const next = readFrom(form)
              if (next !== mode) {
                mode = next
                for (const fn of [...listeners]) fn()
              }
            })
          }
        }
      } catch { /* default detailed */ }
      return {
        getSnapshot: () => mode,
        subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        dispose: () => { if (typeof unsub === 'function') unsub() },
      }
    }

    let dockAnchorSeq = 0

    function useDockDialog() {
      const [open, setOpen] = React.useState(false)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const anchorRef = React.useRef(null)
      if (anchorRef.current === null) {
        dockAnchorSeq += 1
        anchorRef.current = `--dsh-dv-stat-${dockAnchorSeq}`
      }
      if (useDismissOnOutsidePointer) {
        useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)
      }
      React.useEffect(() => {
        if (!open) return undefined
        const doc = typeof document === 'undefined' ? undefined : document
        if (!doc || !doc.addEventListener) return undefined
        const onKeyDown = (e) => { if (e.key === 'Escape') setOpen(false) }
        const onClick = (e) => {
          const insideRoot = rootRef.current && typeof rootRef.current.contains === 'function' && rootRef.current.contains(e.target)
          const insidePanel = panelRef.current && typeof panelRef.current.contains === 'function' && panelRef.current.contains(e.target)
          if (!insideRoot && !insidePanel) setOpen(false)
        }
        const onPointerDown = (e) => {
          if (useDismissOnOutsidePointer) return
          onClick(e)
        }
        doc.addEventListener('keydown', onKeyDown)
        doc.addEventListener('click', onClick, true)
        if (!useDismissOnOutsidePointer) doc.addEventListener('pointerdown', onPointerDown)
        return () => {
          doc.removeEventListener('keydown', onKeyDown)
          doc.removeEventListener('click', onClick, true)
          if (!useDismissOnOutsidePointer) doc.removeEventListener('pointerdown', onPointerDown)
        }
      }, [open])
      return { open, setOpen, rootRef, panelRef, anchorName: anchorRef.current }
    }

    const FULL_READING_TOOLTIP = { side: 'top', portal: true, delayMs: 200, onlyWhenClipped: true }

    function wrapTooltip(label, extraProps, child) {
      if (typeof Tooltip === 'function') {
        return h(Tooltip, { label, ...FULL_READING_TOOLTIP, ...(extraProps || {}) }, child)
      }
      return child
    }

    function dockReading(first, second) {
      if (second === null) return { label: first, text: first }
      return {
        label: h(React.Fragment || 'span', null,
          first,
          h('span', { className: 'dsh-dv-dock-sep', 'aria-hidden': 'true' }, '·'),
          second),
        text: `${first} · ${second}`,
      }
    }

    function DockPlainPill(props) {
      return h('span', { className: 'dsh-dv-dock-anchor', 'data-composer-stat': props.stat },
        wrapTooltip(props.text, { openOnClick: true },
          h('span', { className: 'dsh-dv-dock-pill' },
            props.icon,
            h('span', { className: 'dsh-dv-dock-label' }, props.label))))
    }

    function DockDialogPill(props) {
      const seat = useDockDialog()
      const dialogNode = seat.open ? h('div', {
        ref: seat.panelRef,
        className: 'dsh-dv-stat-panel',
        role: 'dialog',
        'aria-label': props.title,
        style: { positionAnchor: seat.anchorName },
      },
        h('div', { className: 'dsh-dv-stat-title' },
          h('span', { className: 'dsh-dv-stat-title-label' }, props.icon, props.title),
          props.titleValue !== undefined ? h('span', { className: 'dsh-dv-stat-title-value' }, props.titleValue) : null),
        h('div', { className: 'dsh-dv-stat-rule', 'aria-hidden': 'true' }),
        props.children) : null
      const docBody = typeof document !== 'undefined' && document.body ? document.body : null
      const portaled = dialogNode && createPortal && docBody ? createPortal(dialogNode, docBody) : dialogNode
      return h('span', {
        ref: seat.rootRef,
        className: 'dsh-dv-dock-anchor',
        style: { anchorName: seat.anchorName },
        'data-composer-stat': props.stat,
      },
        wrapTooltip(props.text, { disabled: seat.open },
          h('button', {
            type: 'button',
            className: 'dsh-dv-dock-pill',
            'aria-haspopup': 'dialog',
            'aria-expanded': seat.open,
            'aria-label': props.text,
            onClick: () => seat.setOpen(!seat.open),
          },
            props.icon,
            h('span', { className: 'dsh-dv-dock-label' }, props.label))),
        portaled)
    }

    function useDevinSessionTelemetry(props) {
      const sessionId = props.sessionId
      const settledNodes = typeof props.useChat === 'function' ? props.useChat((s) => (s && s.legacy ? s.legacy.nodes : [])) : []
      const projectedStats = typeof props.useProjection === 'function' ? props.useProjection('sessionStats') : undefined
      const modelSelection = typeof props.useProjection === 'function' ? props.useProjection('modelSelection') : undefined
      const running = typeof props.useSession === 'function' ? Boolean(props.useSession((s) => Boolean(s && s.running))) : false
      const dirState = props.directoryStore ? useStore(props.directoryStore) : null
      const selectedProvider = dirState && dirState.current ? dirState.current.provider : undefined

      const involvesDevin = Boolean(
        selectedProvider === PROVIDER
        || (modelSelection && modelSelection.lastUsed && modelSelection.lastUsed.provider === PROVIDER)
        || (modelSelection && modelSelection.pending && modelSelection.pending.provider === PROVIDER)
        || (Array.isArray(settledNodes) && settledNodes.some(isDevinAssistantNode)),
      )

      const entry = sessionId && props.telemetryHub ? props.telemetryHub.entryFor(sessionId) : null
      const snap = entry ? useStore(entry) : { telemetry: null, session: null }
      const stepsCount = projectedStats ? projectedStats.steps : (Array.isArray(settledNodes) ? settledNodes.length : 0)
      const hintsRef = React.useRef([])
      hintsRef.current = involvesDevin ? extractStepHints(settledNodes) : []
      const hintsSig = hintsRef.current.map((item) => `${item.startMs}:${item.endMs}:${item.snippet || ''}`).join('|')

      React.useEffect(() => {
        if (!involvesDevin || !entry) return undefined
        void entry.refresh(hintsRef.current, true)
        if (!running) return undefined
        const timer = setInterval(() => {
          void entry.refresh(hintsRef.current, true)
        }, 3_000)
        return () => clearInterval(timer)
      }, [involvesDevin, entry, running, stepsCount, hintsSig])

      return {
        telemetry: involvesDevin ? snap.telemetry : null,
        settledNodes,
        projectedStats,
        modelSelection,
        running,
      }
    }

    function DevinActivityPill(props) {
      const mode = props.performanceUsageStore ? useStore(props.performanceUsageStore) : 'detailed'
      const { telemetry, settledNodes, projectedStats, modelSelection, running } = useDevinSessionTelemetry(props)
      const tr = makeChatTranslator(props.t)
      const stats = mergeSessionStats(projectedStats, settledNodes, telemetry, modelSelection, running)
      const speed = stats.decodeMs > 0 && stats.decodeTokens > 0
        ? tr('message.tokensPerSecond', { tps: formatTpsNumber(stats.decodeTokens / (stats.decodeMs / 1_000)) }, `${formatTpsNumber(stats.decodeTokens / (stats.decodeMs / 1_000))} tok/s`)
        : null
      const icon = gaugeIcon()
      if (mode === 'compact') {
        return speed === null ? null : h(DockPlainPill, { stat: 'activity', icon, ...dockReading(speed, null) })
      }
      if (stats.steps === 0) return null
      const counts = tr('stats.counts', { turns: stats.turns, steps: stats.steps }, t(`${stats.turns} turns ${stats.steps} steps`, `${stats.turns} 轮 ${stats.steps} 步`))
      const content = { stat: 'activity', icon, ...dockReading(counts, speed) }
      const hasInternalCalls = stats.internalCalls > 0 && stats.internalCalls !== stats.steps
      if (stats.llmMs <= 0 && stats.toolMs <= 0 && stats.ttftSteps <= 0 && speed === null && !hasInternalCalls) {
        return h(DockPlainPill, content)
      }
      const rows = []
      if (stats.internalCalls > 0 && stats.internalCalls !== stats.steps) {
        rows.push(h('dt', { key: 'calls-dt' }, t('Internal calls', '内部调用')))
        rows.push(h('dd', { key: 'calls-dd' }, String(stats.internalCalls)))
      }
      if (stats.llmMs > 0) {
        rows.push(h('dt', { key: 'llm-dt' }, tr('stats.dialog.llmTime', undefined, t('Model time', '模型用时'))))
        rows.push(h('dd', { key: 'llm-dd' }, formatStatDuration(stats.llmMs, tr)))
      }
      if (stats.toolMs > 0) {
        rows.push(h('dt', { key: 'tool-dt' }, tr('stats.dialog.toolTime', undefined, t('Tool time', '工具用时'))))
        rows.push(h('dd', { key: 'tool-dd' }, formatStatDuration(stats.toolMs, tr)))
      }
      if (stats.ttftSteps > 0) {
        rows.push(h('dt', { key: 'ttft-dt' }, tr('stats.dialog.ttft', undefined, t('Avg TTFT', '首 token 平均（TTFT）'))))
        rows.push(h('dd', { key: 'ttft-dd' }, formatStatDuration(stats.ttftMs / stats.ttftSteps, tr)))
      }
      if (speed !== null) {
        rows.push(h('dt', { key: 'tps-dt' }, tr('stats.dialog.speed', undefined, t('Output speed (TPS)', '输出速度（TPS）'))))
        rows.push(h('dd', { key: 'tps-dd' }, speed))
      }
      return h(DockDialogPill, {
        ...content,
        title: tr('stats.dialog.title', undefined, t('Session statistics', '会话统计')),
        titleValue: counts,
      }, h('dl', { className: 'dsh-dv-stat-details', 'data-session-stats-details': '' }, ...rows))
    }

    function DevinUsagePill(props) {
      const mode = props.performanceUsageStore ? useStore(props.performanceUsageStore) : 'detailed'
      const { telemetry } = useDevinSessionTelemetry(props)
      const projectedUsage = typeof props.useProjection === 'function' ? props.useProjection('tokenUsage') : undefined
      const tr = makeChatTranslator(props.t)
      // Face and cache-hit follow one request (latest internal call, else the
      // durable projection). The internal-loop sum is billing and stays in the dialog.
      const usage = requestUsageFromTelemetry(telemetry) || projectedUsage || null
      if (!usage) return null
      const billedInput = promptBuckets(usage)
      const outputTokens = usage.outputTokens || 0
      if (billedInput === 0 && outputTokens === 0) return null
      const cacheHit = formatCacheHitPct(usage.cacheReadTokens || 0, billedInput)
      const cacheHitText = cacheHit !== null
        ? tr('stats.cacheHit', { percent: cacheHit }, t(`Cache hit ${cacheHit}%`, `缓存命中 ${cacheHit}%`))
        : null
      const icon = databaseIcon()
      if (mode === 'compact') {
        return cacheHitText === null ? null : h(DockPlainPill, { stat: 'usage', icon, ...dockReading(cacheHitText, null) })
      }
      const total = billedInput + outputTokens
      const totalText = tr('message.turnUsage.count', { count: formatCompactTokenCount(total, tr) }, `${formatCompactTokenCount(total, tr)} tok`)
      const exact = (n) => tr('message.turnUsage.count', { count: formatGroupedTokens(n, tr) }, `${formatGroupedTokens(n, tr)} tok`)
      const rows = []
      if (cacheHit !== null) {
        rows.push(h('dt', { key: 'hit-dt' }, tr('message.turnUsage.cacheHit', undefined, t('Cache hit', '缓存命中'))))
        rows.push(h('dd', { key: 'hit-dd' }, `${cacheHit}%`))
      }
      rows.push(h('dt', { key: 'in-dt' }, tr('message.turnUsage.input', undefined, t('Input', '输入'))))
      rows.push(h('dd', { key: 'in-dd' }, exact(usage.uncachedInputTokens || 0)))
      rows.push(h('dt', { key: 'cr-dt' }, tr('message.turnUsage.cacheRead', undefined, t('Cache read', '缓存读取'))))
      rows.push(h('dd', { key: 'cr-dd' }, exact(usage.cacheReadTokens || 0)))
      if ((usage.cacheWriteTokens || 0) !== 0) {
        rows.push(h('dt', { key: 'cw-dt' }, tr('message.turnUsage.cacheWrite', undefined, t('Cache write', '缓存写入'))))
        rows.push(h('dd', { key: 'cw-dd' }, exact(usage.cacheWriteTokens || 0)))
      }
      rows.push(h('dt', { key: 'out-dt' }, tr('message.turnUsage.output', undefined, t('Output', '输出'))))
      rows.push(h('dd', { key: 'out-dd' }, exact(outputTokens)))
      const billing = billingUsageFromTelemetry(telemetry)
      if (billing) {
        const billingTotal = promptBuckets(billing) + (billing.outputTokens || 0)
        const calls = telemetry.steps || 0
        if (billingTotal !== total || calls > 1) {
          const callNote = calls > 1 ? ` · ${calls} ${t('internal calls', '次内部调用')}` : ''
          rows.push(h('dt', { key: 'bill-dt' }, t('Billed total', '累计计费')))
          rows.push(h('dd', { key: 'bill-dd' }, `${exact(billingTotal)}${callNote}`))
        }
      }
      return h(DockDialogPill, {
        stat: 'usage',
        icon,
        ...dockReading(totalText, cacheHitText),
        title: tr('stats.dialog.usageTitle', undefined, t('Token usage', 'Token 用量')),
        titleValue: exact(total),
      }, h('dl', { className: 'dsh-dv-stat-details', 'data-session-stats-usage': '' }, ...rows))
    }

    return {
      name: PACKAGE,
      inject: ['slots', 'remote'],
      apply(ctx) {
        let stopped = false
        try {
          const mounted = ctx.remote.$mount({ package: PACKAGE, descriptors: DESCRIPTORS })
          if (typeof mounted === 'function') ctx.effect(() => mounted, 'devin-acp: mount remote')
        } catch (error) {
          console.error('[dsh-llm-devin-acp] remote mount failed:', error)
        }
        const client = makeClient(ctx, () => stopped)
        const telemetryHub = createTelemetryHub(client)
        const performanceUsageStore = createPerformanceUsageStore(ctx)
        ctx.effect(() => {
          const removeStyles = ensureStyles()
          return () => {
            stopped = true
            performanceUsageStore.dispose()
            removeStyles()
          }
        }, 'devin-acp: row styles')
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'devin-acp',
          order: 44,
          label: () => 'Devin',
          inject: () => ({ client }),
        }, SettingsCard)), 'devin-acp: settings section')
        if (MS) {
          ctx.effect(() => ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
            name: 'settings.models.provider-card',
            key: 'llm-devin-acp',
            inject: () => ({ adapter: devinModelAdapter(client) }),
          }, MS.ModelSelectionBlock)), 'devin-acp: model catalog card')
        }
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'devin-acp-status',
            order: 1004,
            inject: (sessionId) => ({ store: scope.modelDirectories.directoryFor(sessionId).store, client, sessionId }),
          }, StatusPill)), 'devin-acp: status pill')
          scope.effect(() => scope.slots.inject('conversation.composer.dock', () => scope.slots.register({
            name: 'conversation.composer.dock',
            id: 'activity',
            order: 0,
            priority: -10,
            locale: 'chat',
            inject: (sessionId) => ({
              sessionId,
              telemetryHub,
              performanceUsageStore,
              directoryStore: scope.modelDirectories.directoryFor(sessionId).store,
            }),
          }, DevinActivityPill)), 'devin-acp: composer activity stats')
          scope.effect(() => scope.slots.inject('conversation.composer.dock', () => scope.slots.register({
            name: 'conversation.composer.dock',
            id: 'usage',
            order: 1,
            priority: -10,
            locale: 'chat',
            inject: (sessionId) => ({
              sessionId,
              telemetryHub,
              performanceUsageStore,
              directoryStore: scope.modelDirectories.directoryFor(sessionId).store,
            }),
          }, DevinUsagePill)), 'devin-acp: composer usage stats')
        })
      },
    }
  },
})

})();
