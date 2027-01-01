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
.dsh-modelselection-list { list-style: none; margin: 0; padding: 2px 0; max-height: 46dvh; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
.dsh-modelselection-item { display: flex; align-items: center; border-radius: var(--dsw-radius-sm); font-size: 13px; }
@media (hover: hover) { .dsh-modelselection-item:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); } }
.dsh-modelselection-item-label { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; cursor: pointer; min-width: 0; box-sizing: border-box; }
.dsh-modelselection-item code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; white-space: nowrap; flex-shrink: 0; }
.dsh-modelselection-item .dsh-modelselection-name { margin-left: auto; }
.dsh-modelselection-nomatch { font-size: 13px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 12px 0; }
@media (pointer: coarse) {
  .dsh-modelselection-remove { width: 36px; height: 36px; flex: 0 0 36px; }
  .dsh-modelselection-add-trigger { min-height: 40px; }
  .dsh-modelselection-add-option { min-height: 40px; }
  .dsh-modelselection-item-label { min-height: 44px; }
  .dsh-modelselection-search { font-size: 16px; height: 40px; }
}
`

  const isCoarsePointer = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

  const INLINE_ADD_LIMIT = 8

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
              h('span', { className: 'dsh-modelselection-name' }, model && model.name && model.name !== id ? model.name : ''),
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
                    candidate.name && candidate.name !== candidate.id
                      ? h('span', { className: 'dsh-modelselection-name' }, candidate.name)
                      : null)))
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
          ...(isCoarsePointer() ? {} : { 'data-modal-autofocus': '' }),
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
              candidate.name && candidate.name !== candidate.id
                ? h('span', { className: 'dsh-modelselection-name' }, candidate.name)
                : null)))))
    )
  }

  return {
    version: MODEL_SELECTION_VERSION,
    CSS,
    ModelSelectionBlock,
    providerAdapter,
    accountAdapter,
    // 纯函数导出，供单元测试直接覆盖选择代数。
    algebra: { candidatesOf, checkedOf, isPicked, pickedIdsOf, matchesQuery, toggleId, toggleVisible, subsetOf },
  }
}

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

})();
