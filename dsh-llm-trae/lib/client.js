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
 * Browser half of `dsh-llm-trae`:
 * 1. Compact provider pill beside the composer model selector showing usable TRAE
 *    credits and active account; hidden unless a `trae` model is selected.
 * 2. Settings section (`Settings -> TRAE`) for model selection, account pool
 *    management (browser PKCE OAuth, manual callback URL paste, token import),
 *    credit-expiry scheduling, and optional daily check-in.
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-trae',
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
    const PROVIDER = 'trae'
    const PACKAGE = 'dsh-llm-trae'
    const SERVICE = 'traeProvider'

    const isZh = () => typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = (en, cn) => (isZh() ? cn : en)
    const MS = createModelSelection({ React, h, t, Modal, Button, IconCloseOutlineRegular, IconPlusOutlineRegular })
    const traeModelAdapter = (client) => MS.providerAdapter({ client, field: 'visibleModels' })

    function codec(symbol, parse) {
      return { mode: 'strict', typeSymbol: `${PACKAGE}#${symbol}`, create: () => ({ parse }) }
    }
    const anyObject = (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid trae payload')
      return value
    }
    const optionalObject = (value) => (value === undefined || value === null ? undefined : anyObject(value))

    const DESCRIPTORS = [
      { id: `${PACKAGE}#${SERVICE}/status`, service: SERVICE, namespace: SERVICE, method: 'status', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/warmup`, service: SERVICE, namespace: SERVICE, method: 'warmup', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/credits`, service: SERVICE, namespace: SERVICE, method: 'credits', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('CreditsRequest', optionalObject) }], result: codec('Credits', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/creditExpiry`, service: SERVICE, namespace: SERVICE, method: 'creditExpiry', invocation: { kind: 'direct' }, parameters: [], result: codec('CreditExpiry', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/usage`, service: SERVICE, namespace: SERVICE, method: 'usage', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('UsageRequest', anyObject) }], result: codec('Usage', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/configure`, service: SERVICE, namespace: SERVICE, method: 'configure', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ConfigureRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/configureCreditPolicy`, service: SERVICE, namespace: SERVICE, method: 'configureCreditPolicy', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('CreditPolicyRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/beginLogin`, service: SERVICE, namespace: SERVICE, method: 'beginLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('OptionalAccountRequest', optionalObject) }], result: codec('BeginLogin', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/submitCallback`, service: SERVICE, namespace: SERVICE, method: 'submitCallback', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('SubmitCallbackRequest', anyObject) }], result: codec('PollLogin', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/pollLogin`, service: SERVICE, namespace: SERVICE, method: 'pollLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('PollLogin', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/cancelLogin`, service: SERVICE, namespace: SERVICE, method: 'cancelLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/importToken`, service: SERVICE, namespace: SERVICE, method: 'importToken', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('ImportTokenRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/deleteAccount`, service: SERVICE, namespace: SERVICE, method: 'deleteAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/refreshAccount`, service: SERVICE, namespace: SERVICE, method: 'refreshAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('AccountRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/checkinStatus`, service: SERVICE, namespace: SERVICE, method: 'checkinStatus', invocation: { kind: 'direct' }, parameters: [], result: codec('CheckinStatus', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/checkin`, service: SERVICE, namespace: SERVICE, method: 'checkin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('CheckinRequest', optionalObject) }], result: codec('CheckinRun', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/configureCheckin`, service: SERVICE, namespace: SERVICE, method: 'configureCheckin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('CheckinConfigRequest', anyObject) }], result: codec('CheckinStatus', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/testModel`, service: SERVICE, namespace: SERVICE, method: 'testModel', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('TestModelRequest', anyObject) }], result: codec('TestModelResult', anyObject) },
    ]

    function unwrap(result) {
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok) return result.value
        throw new Error((result.error && result.error.message) || 'unknown error')
      }
      return result
    }

    function makeClient(scope, isStopped = () => false) {
      const notReady = () => new Error(t('TRAE service is not ready', 'TRAE 服务尚未就绪'))
      const call = async (method, ...args) => {
        const deadline = Date.now() + 20_000
        for (;;) {
          if (isStopped()) throw new Error('TRAE client disposed')
          const service = scope.get(`remote:${SERVICE}`) ?? scope.get(`remote.${SERVICE}`)
          if (service && typeof service[method] === 'function') return unwrap(await service[method](...args))
          if (service) throw notReady()
          if (Date.now() >= deadline) throw notReady()
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
      }
      return {
        status: () => call('status'),
        warmup: () => call('warmup'),
        credits: (request) => call('credits', request),
        creditExpiry: () => call('creditExpiry'),
        usage: (sessionId) => call('usage', { sessionId }),
        configure: (patch) => call('configure', patch),
        configureCreditPolicy: (patch) => call('configureCreditPolicy', patch),
        beginLogin: (request) => call('beginLogin', request),
        submitCallback: (request) => call('submitCallback', request),
        pollLogin: (request) => call('pollLogin', request),
        cancelLogin: (request) => call('cancelLogin', request),
        importToken: (request) => call('importToken', request),
        deleteAccount: (request) => call('deleteAccount', request),
        refreshAccount: (request) => call('refreshAccount', request),
        checkinStatus: () => call('checkinStatus'),
        checkin: (request) => call('checkin', request),
        configureCheckin: (request) => call('configureCheckin', request),
        testModel: (request) => call('testModel', request),
      }
    }

    const creditsFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
    const formatCredits = (value) => creditsFormatter.format(value)
    const creditsUnit = () => t('credits', '积分')
    const creditsOk = (snap) => (snap && snap.status === 'ok' && Number.isFinite(snap.usable) ? snap : null)

    const stateLabel = (state) => ({
      idle: t('Idle', '待命'),
      ready: t('Connected', '已连接'),
      error: t('Error', '异常'),
    }[state] || '…')

    const stateDotColor = (state) => ({
      ready: 'var(--dsw-alias-state-success-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }[state] || 'var(--dsw-alias-state-idle-primary)')

    const ENGINE_MODES = ['solo', 'acp_native', 'acp_bridge']
    const DEFAULT_CONTEXT_OPTIONS = [
      { value: 0, label: 'Auto (per model)' },
      { value: 1048576, label: '1M' },
      { value: 500000, label: '500K' },
      { value: 200000, label: '200K' },
    ]

    const engineModeLabel = (mode) => ({
      solo: t('Proxy mode', '反代模式'),
      acp_native: t('CLI ACP · native tools', 'CLI ACP · 原生工具'),
      acp_bridge: t('CLI ACP · DSH bridge', 'CLI ACP · DSH 桥接'),
    }[mode] || String(mode || 'solo'))

    const engineModeBadgeLabel = (mode) => ({
      solo: t('Proxy mode', '反代模式'),
      acp_native: t('CLI ACP (native)', 'CLI ACP (原生)'),
      acp_bridge: t('CLI ACP (DSH bridge)', 'CLI ACP (DSH 桥接)'),
    }[mode] || String(mode || 'solo'))

    const normalizeEngineModes = (value) => {
      if (!Array.isArray(value)) return null
      const out = []
      for (const item of value) {
        if (typeof item === 'string' && ENGINE_MODES.indexOf(item) >= 0 && out.indexOf(item) < 0) out.push(item)
      }
      return out.length > 0 ? out : null
    }

    const normalizeContextOptions = (value) => {
      if (!Array.isArray(value)) return undefined
      const out = []
      for (const item of value) {
        if (!item || typeof item !== 'object') continue
        const num = Number(item.value)
        if (!Number.isFinite(num)) continue
        const label = typeof item.label === 'string' && item.label.length > 0
          ? item.label
          : (num === 0 ? 'Auto (per model)' : String(num))
        out.push({ value: num, label })
      }
      return out.length > 0 ? out : undefined
    }

    const contextChoicesOf = (status) => {
      const raw = status && Array.isArray(status.contextOptions) && status.contextOptions.length > 0
        ? normalizeContextOptions(status.contextOptions) || DEFAULT_CONTEXT_OPTIONS
        : DEFAULT_CONTEXT_OPTIONS
      return raw.map((option) => ({
        value: Number(option.value) || 0,
        label: Number(option.value) === 0 ? t('Auto (per model)', '满血·按模型') : option.label,
      }))
    }

    const formatCliVersion = (raw) => {
      const text = String(raw || '').trim()
      if (text.length === 0) return ''
      if (/^traecli\s+v/i.test(text)) return text
      if (/^v?\d/.test(text)) return `traecli v${text.replace(/^v/i, '')}`
      return `traecli ${text}`
    }

    const SETTINGS_STORAGE_KEY = 'dsh.trae.settings.v1'
    const readStoredSettings = () => {
      try {
        const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(SETTINGS_STORAGE_KEY)
        const parsed = raw === null ? null : JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    const pickSettingsSnapshot = (source) => {
      if (!source || typeof source !== 'object' || Array.isArray(source)) return null
      const out = {}
      if (Number.isFinite(source.configuredContextWindow)) out.configuredContextWindow = source.configuredContextWindow
      const contextOptions = normalizeContextOptions(source.contextOptions)
      if (contextOptions !== undefined) out.contextOptions = contextOptions
      if (typeof source.engineMode === 'string' && ENGINE_MODES.indexOf(source.engineMode) >= 0) out.engineMode = source.engineMode
      if (typeof source.configuredEngineMode === 'string' && ENGINE_MODES.indexOf(source.configuredEngineMode) >= 0) out.configuredEngineMode = source.configuredEngineMode
      const engineModes = normalizeEngineModes(source.engineModes)
      if (engineModes !== null) out.engineModes = engineModes
      if (source.acpGate && typeof source.acpGate === 'object' && !Array.isArray(source.acpGate)) {
        const gate = source.acpGate
        const normalized = { unlocked: gate.unlocked === true }
        if (typeof gate.gateState === 'string') normalized.gateState = gate.gateState
        if (typeof gate.effectiveEngineMode === 'string') normalized.effectiveEngineMode = gate.effectiveEngineMode
        if (typeof gate.configuredEngineMode === 'string') normalized.configuredEngineMode = gate.configuredEngineMode
        const available = normalizeEngineModes(gate.availableEngineModes)
        if (available !== null) normalized.availableEngineModes = available
        if (Number.isFinite(gate.eligibleAccountCount)) normalized.eligibleAccountCount = gate.eligibleAccountCount
        if (Number.isFinite(gate.signedInAccountCount)) normalized.signedInAccountCount = gate.signedInAccountCount
        if (typeof gate.reason === 'string') normalized.reason = gate.reason
        if (typeof gate.cliVersion === 'string') normalized.cliVersion = gate.cliVersion
        if (typeof gate.cliPath === 'string') normalized.cliPath = gate.cliPath
        out.acpGate = normalized
      }
      for (const key of ['acpPermissionMode', 'acpPermissionPolicy', 'mcpTransport']) {
        if (typeof source[key] === 'string' && source[key].length > 0) out[key] = source[key]
      }
      return Object.keys(out).length > 0 ? out : null
    }
    const createSettingsStore = () => {
      const stored = readStoredSettings()
      return { current: stored === null ? null : pickSettingsSnapshot(stored) }
    }
    const rememberSettings = (settingsStore, status) => {
      if (!settingsStore || typeof settingsStore !== 'object') return
      const picked = pickSettingsSnapshot(status)
      if (picked === null) return
      settingsStore.current = { ...(settingsStore.current || {}), ...picked }
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settingsStore.current))
      } catch { /* storage unavailable */ }
    }
    // Status reads (menu refresh, page warm-up, settings refresh) can resolve
    // after a user save. Track the latest read and every authoritative write so
    // an older read never overwrites a freshly saved value.
    const nextSettingsRead = (settingsStore) => {
      if (!settingsStore || typeof settingsStore !== 'object') return null
      const seq = (Number(settingsStore.readSeq) || 0) + 1
      settingsStore.readSeq = seq
      return { seq, writeSeq: Number(settingsStore.writeSeq) || 0 }
    }
    const commitSettingsRead = (settingsStore, read, status) => {
      if (!settingsStore || !read || !status || typeof status !== 'object') return 'ignored'
      if ((Number(settingsStore.writeSeq) || 0) !== read.writeSeq) return 'stale'
      if (read.seq <= (Number(settingsStore.appliedReadSeq) || 0)) return 'superseded'
      settingsStore.appliedReadSeq = read.seq
      rememberSettings(settingsStore, status)
      return 'applied'
    }
    const commitSettingsWrite = (settingsStore, status) => {
      if (!settingsStore || !status || typeof status !== 'object') return false
      settingsStore.writeSeq = (Number(settingsStore.writeSeq) || 0) + 1
      rememberSettings(settingsStore, status)
      return true
    }
    const mergeRememberedSettings = (settingsStore, status) => {
      const base = status && typeof status === 'object' ? status : {}
      const remembered = settingsStore && settingsStore.current
      return remembered && typeof remembered === 'object' ? { ...base, ...remembered } : { ...base }
    }

    function useStore(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    const EMPTY_DIRECTORY_STORE = {
      subscribe: () => () => {},
      getSnapshot: () => null,
    }

    function useDismissOpenKey(openKey, setOpenKey, rootRef) {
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
            setOpenKey(null)
          }
        }
        doc.addEventListener('pointerdown', onPointerDown)
        doc.addEventListener('keydown', onDocKeyDown, true)
        return () => {
          if (typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('pointerdown', onPointerDown)
            doc.removeEventListener('keydown', onDocKeyDown, true)
          }
        }
      }, [openKey])
    }

    const refreshIcon = () => (typeof IconRefreshOutlineRegular === 'function'
      ? h(IconRefreshOutlineRegular, { size: 13 })
      : h('svg', { viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 } },
        h('path', { d: 'M20 11a8 8 0 1 0-2.4 5.7M20 5v6h-6', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })))

    const chevron = (open) => h('svg', {
      className: 'dsh-trae-chevron',
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
      style: open ? { transform: 'rotate(90deg)' } : undefined,
    }, h('path', {
      d: 'M9 6l6 6-6 6',
      stroke: 'currentColor',
      'stroke-width': 2,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }))

    const checkMark = () => h('span', { className: 'dsh-trae-check', 'aria-hidden': 'true' },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none' },
        h('path', { d: 'M5 13l4 4L19 7', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })))

    const CSS = [
      '.trae-settings-card{box-sizing:border-box;max-width:680px;display:flex;flex-direction:column;gap:20px;padding:4px 0 16px;color:var(--dsw-alias-label-primary)}',
      '.dsh-trae-header{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dsh-trae-header h3{margin:0;font-size:16px;font-weight:500;line-height:24px}',
      '.dsh-trae-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;padding:0 11px;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 18%,transparent));background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '@media(hover:hover){.dsh-trae-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-trae-btn:disabled{opacity:.45;cursor:default}',
      '.dsh-trae-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);font-weight:500}',
      '.dsh-trae-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent)}',
      '.dsh-trae-section{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.dsh-trae-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px}',
      '.dsh-trae-section-title{font-size:14px;font-weight:500}',
      '.dsh-trae-card{display:flex;flex-direction:column;padding:2px 6px;border:0.5px solid var(--dsw-alias-settings-card-stroke,color-mix(in srgb,currentColor 14%,transparent));border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,transparent)}',
      '.dsh-trae-card > * + *{border-top:0.5px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 9%,transparent))}',
      '.dsh-trae-list{display:flex;flex-direction:column}',
      '.dsh-trae-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:38px;padding:6px 10px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left}',
      'button.dsh-trae-row{cursor:pointer;outline:none;border-radius:var(--dsw-radius-md,8px)}',
      '@media(hover:hover){button.dsh-trae-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-trae-label{flex:0 0 auto;white-space:nowrap;font-weight:500}',
      '.dsh-trae-value{flex:1 1 auto;min-width:0;text-align:right;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-trae-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--dsw-alias-menu-icon);transition:transform 120ms ease}',
      '.dsh-trae-options{display:flex;flex-direction:column;margin:2px 4px 6px 10px;padding:4px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}',
      '.dsh-trae-options-menu{max-height:min(200px,40vh);overflow-y:auto}',
      '.dsh-trae-option{min-height:32px;padding:0 10px}',
      '.dsh-trae-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px}',
      '.dsh-trae-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:11px;line-height:18px;font-weight:500;background:var(--dsw-alias-bg-module-platform)}',
      '.dsh-trae-badge-success{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.dsh-trae-dot{width:7px;height:7px;border-radius:999px;display:inline-block}',
      '.dsh-trae-row-top{align-items:flex-start;padding-top:8px;padding-bottom:8px}',
      '.dsh-trae-gate{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;align-items:flex-end;gap:4px;text-align:right}',
      '.dsh-trae-gate-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);text-align:right;overflow-wrap:anywhere}',
      '.dsh-trae-cmd{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;max-width:100%}',
      '.dsh-trae-cmd code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:17px;padding:2px 6px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-trae-acct-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border:0.5px solid var(--dsw-alias-settings-card-stroke,color-mix(in srgb,currentColor 14%,transparent));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,transparent)}',
      '.dsh-trae-acct-top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.dsh-trae-acct-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-trae-input{box-sizing:border-box;width:100%;font:inherit;font-size:12.5px;height:34px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l4,color-mix(in srgb,currentColor 18%,transparent));background:var(--dsw-alias-bg-layer-3,transparent);color:var(--dsw-alias-label-primary);outline:none}',
      '.dsh-trae-login-box{display:flex;flex-direction:column;gap:10px;padding:12px 14px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-module-platform,color-mix(in srgb,currentColor 4%,transparent));border:0.5px solid var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 10%,transparent));font-size:12px}',
      '.dsh-trae-login-box a{color:var(--dsw-alias-link);overflow-wrap:anywhere}',
      '.dsh-trae-pill-trigger{display:inline-flex;align-items:center;gap:6px;flex:none;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer}',
      '.dsh-trae-pill-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '@media(hover:hover){.dsh-trae-pill-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
      '.dsh-trae-popover{position:fixed;right:12px;bottom:56px;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(260px,calc(100vw - 24px));max-width:min(360px,calc(100vw - 24px));max-height:min(420px,65dvh);overflow-y:auto;overscroll-behavior:contain;padding:12px 14px;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:1.5}',
      '.dsh-trae-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '@media(pointer:coarse){'
        + '.dsh-trae-pill-trigger{min-height:36px;padding:6px 10px}'
        + '.dsh-trae-btn{min-height:36px;height:auto;padding:6px 12px}'
        + '.dsh-trae-row{min-height:44px}'
        + '.dsh-trae-input,.trae-settings-card input,.trae-settings-card select,.trae-settings-card textarea{font-size:16px}'
        + '.dsh-trae-input{min-height:38px}'
      + '}',
    ].join('\n')

    const STYLE_ID = 'dsh-llm-trae-style'
    function ensureStyles() {
      const doc = typeof document === 'undefined' ? undefined : document
      if (!doc || !doc.createElement || !doc.head || !doc.head.appendChild) return
      const fullCss = `${CSS}\n${MS.CSS}`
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
      const currentOpt = props.options.find((opt) => opt.value === props.value)
      const isMenu = props.menu === true
      return h('div', { className: 'dsh-trae-list' },
        h('button', {
          type: 'button',
          ...(isMenu ? { role: 'menuitem' } : {}),
          'aria-expanded': isOpen,
          'aria-label': `${props.label} ${currentOpt ? currentOpt.label : ''}`.trim(),
          ...(props.hint ? { 'aria-description': props.hint } : {}),
          disabled: props.disabled,
          'data-interactive': 'true',
          className: 'dsh-trae-row',
          onClick: () => { if (!props.disabled) toggle(!isOpen) },
        },
          h('span', { className: 'dsh-trae-label' }, props.label),
          h('span', { className: 'dsh-trae-value' }, currentOpt ? currentOpt.label : '—'),
          chevron(isOpen)),
        isOpen ? h('div', { className: isMenu ? 'dsh-trae-options dsh-trae-options-menu' : 'dsh-trae-options' },
          ...props.options.map((opt) => h('button', {
            key: String(opt.value),
            type: 'button',
            ...(isMenu ? { role: 'menuitemradio' } : {}),
            'aria-checked': opt.value === props.value,
            disabled: props.disabled,
            className: 'dsh-trae-row dsh-trae-option',
            onClick: () => {
              if (props.disabled) return
              toggle(false)
              props.onChange(opt.value)
            },
          },
            h('span', { className: 'dsh-trae-label' }, opt.label),
            h('span', { className: 'dsh-trae-value' }, opt.value === props.value ? checkMark() : null)))) : null)
    }

    function InfoRow(props) {
      return h('div', { className: 'dsh-trae-row' },
        h('span', { className: 'dsh-trae-label' }, props.label),
        h('span', { className: 'dsh-trae-value' }, props.children ?? props.value))
    }

    /** Place text on the clipboard; returns whether it succeeded. */
    async function copyText(text) {
      const value = String(text ?? '')
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* fallback below */ }
      try {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) return false
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy') === true
        area.remove()
        return ok
      } catch {
        return false
      }
    }

    function CopyableCommand(props) {
      const [copied, setCopied] = React.useState(false)
      const copy = () => {
        if (copied) return
        void copyText(props.command).then((ok) => {
          if (!ok) return
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }
      return h('div', { className: 'dsh-trae-cmd' },
        h('code', { 'data-trae-install-hint': props.kind || 'command' }, props.command),
        h('button', {
          type: 'button',
          className: 'dsh-trae-btn',
          style: { height: 22, padding: '0 8px', fontSize: 11 },
          title: copied ? t('Copied', '已复制') : t('Copy command', '复制命令'),
          'aria-label': `${t('Copy', '复制')} ${props.command}`,
          onClick: copy,
        }, copied ? t('Copied', '已复制') : t('Copy', '复制')))
    }

    function expiryDay(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    }

    function formatLocalTime(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return '—'
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return '—'
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function planExpiryDay(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const d = new Date(ms)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    }

    function UsagePill(props) {
      const state = useStore(props.store)
      const selection = state && state.current
      const active = !!selection && selection.provider === PROVIDER
      const rootRef = React.useRef(null)
      const popoverRef = React.useRef(null)
      const [credits, setCredits] = React.useState(null)
      const [usage, setUsage] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [popStyle, setPopStyle] = React.useState(null)

      const refresh = React.useCallback(async (force) => {
        let nextError = null
        try {
          const req = {}
          if (typeof props.sessionId === 'string' && props.sessionId.length > 0) req.sessionId = props.sessionId
          if (force) req.force = true
          const snap = await props.client.credits(Object.keys(req).length > 0 ? req : undefined)
          setCredits(snap)
          nextError = snap && snap.status === 'error' ? snap.error : null
        } catch (e) {
          nextError = e instanceof Error ? e.message : String(e)
        }
        try {
          const u = await props.client.usage(props.sessionId)
          setUsage(u ? u.session : null)
        } catch { /* optional */ }
        try {
          if (typeof props.client.status === 'function') {
            const s = await props.client.status()
            setStatus(s && typeof s === 'object' ? s : null)
          }
        } catch { /* optional */ }
        setError(nextError)
      }, [props.client, props.sessionId])

      React.useEffect(() => {
        if (!active) { setOpen(false); return undefined }
        void refresh(false)
        const timer = setInterval(() => { void refresh(false) }, 30_000)
        return () => clearInterval(timer)
      }, [active, refresh])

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
      const ok = creditsOk(credits)
      const main = ok ? `${formatCredits(ok.usable)} ${creditsUnit()}` : (error ? '!' : '…')
      const acct = (credits && (credits.accountLabel || credits.accountId)) || ''
      const usageEngineMode = (usage && typeof usage.engineMode === 'string' && usage.engineMode)
        || (status && typeof status.engineMode === 'string' && status.engineMode) || ''
      const usagePlanLabel = (usage && typeof usage.planLabel === 'string' && usage.planLabel)
        || (() => {
          if (!status || !Array.isArray(status.accounts)) return ''
          const accountId = credits && credits.accountId
          const accountLabel = credits && credits.accountLabel
          const match = status.accounts.find((row) => row && (
            (accountId && row.id === accountId)
            || (accountLabel && (row.label || row.id) === accountLabel)
          ))
          return match && typeof match.planLabel === 'string' ? match.planLabel : ''
        })()
      const title = ok
        ? t(`TRAE remaining credits (${acct || 'default'}): ${formatCredits(ok.usable)}`, `TRAE 剩余积分（${acct || '默认'}）：${formatCredits(ok.usable)}`)
        : (error ? t(`TRAE credits unavailable: ${error}`, `TRAE 积分读取失败：${error}`) : t('TRAE remaining credits: loading', 'TRAE 剩余积分读取中'))

      return h('span', { ref: rootRef, className: 'trae-usage-pill', style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          type: 'button',
          className: 'dsh-trae-pill-trigger',
          title,
          'aria-label': title,
          'aria-expanded': open,
          onClick: () => { setOpen(!open); if (!open) void refresh(true) },
        },
          h('span', null, 'TRAE CN'),
          acct ? h('span', { style: { opacity: 0.55 } }, ` · ${acct}`) : null,
          ' ',
          h('span', { style: { fontWeight: 500, color: main === '!' ? 'var(--dsw-alias-state-error-primary)' : 'inherit' } }, main)),
        open ? h('div', {
          ref: popoverRef,
          role: 'dialog',
          'aria-label': t('TRAE credits', 'TRAE 积分明细'),
          'data-composer-overlay': 'true',
          className: 'dsh-trae-popover',
          style: popStyle || undefined,
        },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 } },
            h('span', { style: { fontWeight: 500 } }, t('TRAE remaining credits', 'TRAE 剩余积分')),
            h('button', { type: 'button', className: 'dsh-trae-btn', style: { height: 22, padding: '0 8px', fontSize: 11 }, onClick: () => void refresh(true) }, t('Refresh', '刷新'))),
          acct ? h(InfoRow, { label: t('Account', '账号'), value: acct }) : null,
          h(InfoRow, { label: t('Usable credits', '可用积分'), value: ok ? `${formatCredits(ok.usable)} ${creditsUnit()}` : (error ? '!' : '…') }),
          ok && ok.unusable > 0 ? h(InfoRow, { label: t('Client-only', '客户端专用'), value: `${formatCredits(ok.unusable)} ${creditsUnit()}` }) : null,
          ...(ok && Array.isArray(ok.packages) ? ok.packages.map((pkg) => {
            // Same-named packs are merged server-side (`每日签到` arrives once per
            // check-in), so one row can stand for several packs. Show the count
            // and, when the expiries differ, the span instead of a single day.
            const many = Number(pkg.count) > 1
            const label = many ? `${pkg.name} ×${pkg.count}` : pkg.name
            const expiry = pkg.expiresSpan && pkg.earliestExpireAt && pkg.latestExpireAt
              ? `${expiryDay(pkg.earliestExpireAt)} → ${expiryDay(pkg.latestExpireAt)}`
              : pkg.expireAt ? expiryDay(pkg.expireAt) : ''
            return h(InfoRow, {
              key: pkg.key,
              label,
              value: `${formatCredits(pkg.remain)} / ${formatCredits(pkg.total)}${expiry ? ` (${expiry})` : ''}`,
            })
          }) : []),
          usage ? h(InfoRow, { label: t('Model', '模型'), value: usage.model || '—' }) : null,
          usageEngineMode ? h(InfoRow, { label: t('Engine mode', '运行模式'), value: engineModeLabel(usageEngineMode) }) : null,
          usagePlanLabel ? h(InfoRow, { label: t('Plan', '套餐'), value: usagePlanLabel }) : null,
          error ? h('div', { role: 'status', style: { marginTop: 6, color: 'var(--dsw-alias-state-error-primary)', fontSize: 11 } }, error) : null) : null)
    }

    function AddAccountBox(props) {
      const [mode, setMode] = React.useState('oauth')
      const [ticket, setTicket] = React.useState(null)
      const [callbackInput, setCallbackInput] = React.useState('')
      const [tokenInput, setTokenInput] = React.useState('')
      const [statusMsg, setStatusMsg] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        if (!ticket || mode !== 'oauth') return undefined
        const timer = setInterval(() => {
          void props.client.pollLogin({ accountId: ticket.accountId }).then((res) => {
            if (!res) return
            if (res.state === 'ok') {
              setTicket(null)
              setStatusMsg('')
              void props.onDone()
            } else if (res.state === 'error' || res.state === 'expired') {
              setError(res.error || t('Login failed', '登录失败'))
              setTicket(null)
            }
          }).catch(() => {})
        }, 2_000)
        return () => clearInterval(timer)
      }, [ticket, mode, props.client, props.onDone])

      const startOAuth = React.useCallback(async () => {
        setBusy(true)
        setError('')
        setStatusMsg('')
        try {
          const next = await props.client.beginLogin({})
          setTicket(next)
          setStatusMsg(t('Authorize in browser, or paste the final 127.0.0.1 callback URL below.', '请在浏览器完成授权；远程/无回调时可把地址栏最终的 127.0.0.1 跳转链接粘到下方提交。'))
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client])

      const submitCallback = React.useCallback(async () => {
        if (!ticket || !callbackInput.trim()) return
        setBusy(true)
        setError('')
        try {
          const res = await props.client.submitCallback({ accountId: ticket.accountId, callbackUrl: callbackInput.trim() })
          if (res && res.state === 'ok') {
            setTicket(null)
            setCallbackInput('')
            await props.onDone()
          } else {
            setError((res && res.error) || t('Callback exchange failed', '回调兑换失败'))
          }
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [ticket, callbackInput, props.client, props.onDone])

      const submitToken = React.useCallback(async () => {
        if (!tokenInput.trim()) return
        setBusy(true)
        setError('')
        try {
          await props.client.importToken({ token: tokenInput.trim() })
          setTokenInput('')
          await props.onDone()
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [tokenInput, props.client, props.onDone])

      return h('div', { className: 'dsh-trae-login-box' },
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            className: `dsh-trae-btn${mode === 'oauth' ? ' dsh-trae-btn-primary' : ''}`,
            onClick: () => { setMode('oauth'); setError('') },
          }, t('Browser OAuth', '浏览器 OAuth 登录')),
          h('button', {
            type: 'button',
            className: `dsh-trae-btn${mode === 'token' ? ' dsh-trae-btn-primary' : ''}`,
            onClick: () => { setMode('token'); setError('') },
          }, t('Paste Token / JSON', '粘贴 Token / JSON')),
          h('button', {
            type: 'button',
            className: 'dsh-trae-btn',
            style: { marginLeft: 'auto' },
            onClick: () => {
              if (ticket) void props.client.cancelLogin({ accountId: ticket.accountId }).catch(() => {})
              props.onClose()
            },
          }, t('Close', '收起'))),
        mode === 'oauth' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          !ticket
            ? h('button', { type: 'button', className: 'dsh-trae-btn dsh-trae-btn-primary', disabled: busy, onClick: () => void startOAuth() },
              busy ? '…' : t('Generate TRAE Login Link', '生成 TRAE 登录链接'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('a', { href: ticket.url, target: '_blank', rel: 'noreferrer' }, ticket.url),
              h('div', { style: { opacity: 0.8 } }, statusMsg),
              h('div', { style: { display: 'flex', gap: 6 } },
                h('input', {
                  type: 'text',
                  className: 'dsh-trae-input',
                  placeholder: t('Optional: paste http://127.0.0.1:.../authorize?... callback URL', '可选：粘贴跳转后的 http://127.0.0.1:.../authorize?... 链接'),
                  value: callbackInput,
                  onChange: (e) => setCallbackInput(e.target.value),
                }),
                h('button', { type: 'button', className: 'dsh-trae-btn dsh-trae-btn-primary', disabled: busy || !callbackInput.trim(), onClick: () => void submitCallback() },
                  t('Submit', '提交回调')))))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h('input', {
              type: 'password',
              className: 'dsh-trae-input',
              placeholder: t('Paste Cloud-IDE-JWT token or JSON { accessToken, refreshToken, deviceId }', '粘贴 JWT 令牌或 JSON（含 accessToken / refreshToken）'),
              value: tokenInput,
              onChange: (e) => setTokenInput(e.target.value),
            }),
            h('button', { type: 'button', className: 'dsh-trae-btn dsh-trae-btn-primary', disabled: busy || !tokenInput.trim(), onClick: () => void submitToken() },
              busy ? '…' : t('Verify & Add Account', '验证并添加账号'))),
        error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error) : null)
    }

    function AccountRow(props) {
      const { row } = props
      const [checkinNote, setCheckinNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const runCheckin = React.useCallback(async () => {
        setBusy(true)
        try {
          const res = await props.client.checkin({ accountId: row.id })
          const first = res && Array.isArray(res.results) ? res.results[0] : null
          setCheckinNote((first && first.report) || (res && res.report) || '')
          await props.onReload()
        } catch (e) {
          setCheckinNote(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client, row.id, props.onReload])

      const planBadge = (() => {
        if (!row.signedIn) return null
        if (row.acpAllowed === true) {
          const label = row.planLabel || 'Pro'
          const until = planExpiryDay(row.planValidUntil)
          return h('span', { className: 'dsh-trae-badge dsh-trae-badge-success', 'data-trae-plan-badge': 'acp' },
            h('span', { className: 'dsh-trae-dot', style: { background: 'var(--dsw-alias-state-success-primary)' } }),
            `${label} · ${t('ACP available', 'ACP 可用')}${until ? ` · ${t('until', '到期')} ${until}` : ''}`)
        }
        if (row.acpEligibility === 'denied') {
          return h('span', { className: 'dsh-trae-badge', 'data-trae-plan-badge': 'solo' },
            `${row.planLabel || 'Free'} · ${t('Proxy only', '仅反代')}`)
        }
        return h('span', { className: 'dsh-trae-badge', 'data-trae-plan-badge': 'pending' }, t('Plan pending', '套餐待检测'))
      })()
      const entitlementReason = typeof row.entitlementReason === 'string' && row.entitlementReason.length > 0
        && (row.entitlementSource === 'runtime_rejection' || row.planStatus === 'expired')
        ? row.entitlementReason
        : ''

      return h('div', { className: 'dsh-trae-acct-card' },
        h('div', { className: 'dsh-trae-acct-top' },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontWeight: 500, fontSize: 14 } }, row.label || row.id),
              h('span', { className: 'dsh-trae-badge' },
                h('span', { className: 'dsh-trae-dot', style: { background: row.signedIn && row.enabled ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-idle-primary)' } }),
                row.signedIn ? (row.enabled ? t('Active', '启用') : t('Disabled', '已停用')) : t('Signed out', '未登录')),
              Number.isFinite(row.usableCredits)
                ? h('span', { className: 'dsh-trae-badge' }, `${formatCredits(row.usableCredits)} ${creditsUnit()}${row.soonestExpireAt ? ` · ${t('exp', '到期')} ${expiryDay(row.soonestExpireAt)}` : ''}`)
                : null,
              planBadge),
            h('div', { className: 'dsh-trae-mono' },
              `${row.id}${row.uid ? ` · uid ${row.uid}` : ''}${row.cooldownReason ? ` · ${row.cooldownReason}` : ''}`),
            entitlementReason
              ? h('div', { className: 'dsh-trae-mono', style: { color: 'var(--dsw-alias-state-error-primary)' }, 'data-trae-entitlement-reason': 'true' }, entitlementReason)
              : null),
          h('div', { className: 'dsh-trae-acct-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-trae-btn',
              disabled: busy,
              onClick: () => void props.onToggleEnabled(row),
            }, row.enabled ? t('Disable', '停用') : t('Enable', '启用')),
            h('button', {
              type: 'button',
              className: 'dsh-trae-btn',
              disabled: busy || !row.signedIn,
              onClick: () => void runCheckin(),
            }, t('Check in', '签到')),
            h('button', {
              type: 'button',
              className: 'dsh-trae-btn',
              disabled: busy || !row.signedIn,
              onClick: () => void props.onRefreshAccount(row.id),
            }, t('Refresh', '刷新')),
            h('button', {
              type: 'button',
              className: 'dsh-trae-btn dsh-trae-btn-danger',
              disabled: busy,
              onClick: () => void props.onDelete(row.id),
            }, t('Remove', '删除')))),
        checkinNote ? h('div', { style: { fontSize: 12, opacity: 0.8 } }, checkinNote) : null)
    }

    function AcpGateField(props) {
      const status = props && props.status && typeof props.status === 'object' ? props.status : {}
      const gate = status.acpGate && typeof status.acpGate === 'object' ? status.acpGate : null
      const cli = status.acpCli && typeof status.acpCli === 'object' ? status.acpCli : null
      if (!gate) {
        return h(InfoRow, { label: t('ACP gate', 'ACP 门控'), value: t('Pending detection', '待检测') })
      }
      const state = typeof gate.gateState === 'string'
        ? gate.gateState
        : (gate.unlocked === true ? 'unlocked' : 'locked_unknown_plan')
      const version = gate.cliVersion || (cli && cli.version)
      const installHint = (cli && cli.installHint)
        || t('Install traecli from https://trae.cn/trae-cli', '请安装 TRAE CLI（traecli）')
      const badge = (tone, text) => h('span', {
        className: `dsh-trae-badge${tone === 'success' ? ' dsh-trae-badge-success' : ''}`,
      },
        h('span', {
          className: 'dsh-trae-dot',
          style: {
            background: tone === 'success'
              ? 'var(--dsw-alias-state-success-primary)'
              : tone === 'warn'
                ? 'var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-idle-primary))'
                : 'var(--dsw-alias-state-idle-primary)',
          },
        }),
        text)
      let content = null
      if (state === 'unlocked') {
        const count = Number.isFinite(gate.eligibleAccountCount) ? gate.eligibleAccountCount : 0
        content = [
          badge('success', t(`Auto-unlocked (${count} member/enterprise ${count === 1 ? 'account' : 'accounts'})`, `已自动解锁（${count} 个会员/企业账号）`)),
          version ? h('span', { className: 'dsh-trae-mono' }, formatCliVersion(version)) : null,
        ]
      } else if (state === 'locked_free_only') {
        content = [
          badge('idle', t('Auto-locked (Free plan)', '已自动锁定（免费版）')),
          h('span', { className: 'dsh-trae-gate-note' }, gate.reason || t('Free accounts are limited to Proxy mode. TRAE CLI (ACP) requires Lite or above / Enterprise; upgrade and refresh to unlock automatically.', '当前账号为免费版（Free），TRAE CLI (ACP) 需 Lite 及以上会员或企业版；升级后点击刷新将自动开放')),
        ]
      } else if (state === 'locked_missing_cli') {
        content = [
          badge('warn', t('Plan eligible · traecli not found', '套餐已支持 · 未找到 traecli')),
          h(CopyableCommand, { command: installHint, kind: 'install' }),
          h('span', { className: 'dsh-trae-gate-note' }, gate.reason || t('Install the TRAE CLI, then click Refresh to enable ACP automatically.', '请先安装 TRAE CLI，安装完成后点击右上角「刷新」，ACP 将自动开放')),
        ]
      } else if (state === 'locked_no_account') {
        content = [
          badge('idle', t('Sign in to detect plan', '待登录检测')),
          gate.reason ? h('span', { className: 'dsh-trae-gate-note' }, gate.reason) : null,
        ]
      } else if (state === 'locked_unknown_plan') {
        content = [
          badge('idle', t('Plan unconfirmed (locked conservatively)', '套餐未确认（已保守锁定）')),
          gate.reason ? h('span', { className: 'dsh-trae-gate-note' }, gate.reason) : null,
        ]
      } else {
        content = [badge('idle', t('ACP locked', 'ACP 未解锁'))]
      }
      return h('div', { className: 'dsh-trae-row dsh-trae-row-top', 'data-trae-acp-gate': state },
        h('span', { className: 'dsh-trae-label' }, t('ACP gate', 'ACP 门控')),
        h('div', { className: 'dsh-trae-gate' }, ...content.filter(Boolean)))
    }

    // Composer model-menu rows: Context always, plus Engine mode only after
    // automatic plan detection unlocks ACP with traecli installed.
    function ModelParameterRows(props) {
      const fallbackRef = React.useRef(null)
      if (!props.settingsStore && fallbackRef.current === null) fallbackRef.current = createSettingsStore()
      const settingsStore = props.settingsStore || fallbackRef.current
      const directory = props.directory && props.directory.store ? props.directory.store : EMPTY_DIRECTORY_STORE
      const state = useStore(directory)
      const selection = state && state.current
      const active = !!selection && selection.provider === PROVIDER
      const [status, setStatus] = React.useState(() => settingsStore.current)
      const [busy, setBusy] = React.useState(false)
      const [openKey, setOpenKey] = React.useState(null)
      const rootRef = React.useRef(null)
      const mountedRef = React.useRef(true)
      React.useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])
      React.useEffect(() => {
        if (!active || busy) return undefined
        let live = true
        const read = nextSettingsRead(settingsStore)
        props.client.status().then((s) => {
          if (!live || !s || typeof s !== 'object') return
          commitSettingsRead(settingsStore, read, s)
          setStatus(mergeRememberedSettings(settingsStore, s))
        }).catch(() => { /* keep cached observation */ })
        return () => { live = false }
      }, [active, busy, openKey, selection && selection.model, props.client, settingsStore])
      React.useEffect(() => {
        if (!active || props.locked) setOpenKey(null)
      }, [active, props.locked])
      useDismissOpenKey(openKey, setOpenKey, rootRef)
      if (!active) return null
      const fail = (message) => { if (typeof props.reportFailure === 'function') props.reportFailure(message) }
      const apply = (patch) => {
        if (props.locked || busy) return
        setBusy(true)
        const run = async () => {
          try {
            const next = await props.client.configure(patch)
            commitSettingsWrite(settingsStore, next)
            if (mountedRef.current) setStatus(mergeRememberedSettings(settingsStore, next))
          } catch (error) {
            if (mountedRef.current) fail(error instanceof Error ? error.message : String(error))
          } finally {
            if (mountedRef.current) setBusy(false)
          }
        }
        void run()
      }
      const gate = status && status.acpGate && typeof status.acpGate === 'object' ? status.acpGate : null
      const unlocked = !!gate && gate.unlocked === true
      let engineValues = unlocked
        ? (normalizeEngineModes(gate.availableEngineModes) || normalizeEngineModes(status.engineModes))
        : null
      if (unlocked && (engineValues === null || engineValues.length <= 1)) engineValues = ENGINE_MODES.slice()
      const engineChoices = unlocked && engineValues !== null
        ? engineValues.map((mode) => ({ value: mode, label: engineModeLabel(mode) }))
        : null
      const contextChoices = contextChoicesOf(status)
      const currentEngine = (status && (status.engineMode || status.configuredEngineMode))
        || (gate && gate.effectiveEngineMode) || 'solo'
      return h('div', { className: 'dsh-trae-list', ref: rootRef, 'data-trae-model-options': 'true' },
        engineChoices ? h(ChoiceRow, {
          menu: true,
          label: t('Engine mode', '运行模式'),
          options: engineChoices,
          value: currentEngine,
          disabled: props.locked || busy,
          open: openKey === 'engine',
          onToggle: (next) => setOpenKey(next ? 'engine' : null),
          onChange: (v) => apply({ engineMode: v }),
        }) : null,
        contextChoices.length > 0 ? h(ChoiceRow, {
          menu: true,
          label: t('Context', '上下文'),
          options: contextChoices,
          value: status ? status.configuredContextWindow ?? 0 : 0,
          disabled: props.locked || busy,
          open: openKey === 'context',
          onToggle: (next) => setOpenKey(next ? 'context' : null),
          onChange: (v) => apply({ contextWindow: v }),
        }) : null)
    }

    function SettingsCard(props) {
      const fallbackStoreRef = React.useRef(null)
      if (!props.settingsStore && fallbackStoreRef.current === null) fallbackStoreRef.current = createSettingsStore()
      const settingsStore = props.settingsStore || fallbackStoreRef.current
      const horizonOptions = [7, 14, 30, 60, 90].map((d) => ({ value: d, label: `${d} ${t('days', '天')}` }))
      const mcpTransportOptions = [
        { value: 'auto', label: t('Auto (auto)', '自动（auto）') },
        { value: 'http', label: t('HTTP (http)', 'HTTP（http）') },
        { value: 'stdio', label: t('STDIO relay (stdio)', 'STDIO 中转（stdio）') },
      ]
      const acpPermissionModeOptions = [
        { value: 'auto', label: t('Auto (auto)', '自动（auto）') },
        { value: 'default', label: t('Default (default)', '默认（default）') },
        { value: 'ask_risky', label: t('Ask on risky (ask_risky)', '风险操作询问（ask_risky）') },
        { value: 'plan', label: t('Plan only (plan)', '仅规划（plan）') },
        { value: 'bypass_permissions', label: t('Bypass permissions (bypass_permissions)', '跳过权限（bypass_permissions）') },
      ]
      const acpPermissionPolicyOptions = [
        { value: 'ask-dsh', label: t('Ask DSH (ask-dsh)', '询问 DSH（ask-dsh）') },
        { value: 'auto-allow', label: t('Auto-allow (auto-allow)', '自动允许（auto-allow）') },
        { value: 'auto-deny', label: t('Auto-deny (auto-deny)', '自动拒绝（auto-deny）') },
      ]

      const [status, setStatus] = React.useState(null)
      const [catalogRev, setCatalogRev] = React.useState(0)
      const [checkin, setCheckin] = React.useState(null)
      const [adding, setAdding] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [openKey, setOpenKey] = React.useState(null)
      const [error, setError] = React.useState(null)
      const rootRef = React.useRef(null)
      const mountedRef = React.useRef(true)
      React.useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      const adoptStatus = React.useCallback((next) => {
        if (!next || typeof next !== 'object') return
        commitSettingsWrite(settingsStore, next)
        if (mountedRef.current) {
          setStatus(next)
          setError(next.error || null)
        }
      }, [settingsStore])

      const load = React.useCallback(async (warm) => {
        setBusy(true)
        const read = nextSettingsRead(settingsStore)
        try {
          const next = warm ? await props.client.warmup() : await props.client.status()
          if (mountedRef.current && next && typeof next === 'object') {
            const outcome = commitSettingsRead(settingsStore, read, next)
            if (outcome === 'applied') {
              setStatus(next)
              setError(next.error || null)
            }
          }
          if (warm === true) setCatalogRev((n) => n + 1)
          try { setCheckin(await props.client.checkinStatus()) } catch { /* ignore */ }
        } catch (e) {
          if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [props.client, settingsStore])

      React.useEffect(() => { void load(false) }, [load])

      const applyPatch = React.useCallback(async (patch) => {
        setBusy(true)
        try {
          const next = await props.client.configure(patch)
          adoptStatus(next)
        } catch (e) {
          if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [props.client, adoptStatus])

      const toggleAccountEnabled = React.useCallback(async (row) => {
        const accounts = status && Array.isArray(status.accounts) ? status.accounts : []
        const nextProfiles = accounts.map((entry) => ({
          id: entry.id,
          displayName: entry.label || '',
          enabled: entry.id === row.id ? !entry.enabled : entry.enabled !== false,
          contextWindow: Number(entry.contextWindow) || 0,
          visibleModels: Array.isArray(entry.visibleModels) ? entry.visibleModels : [],
          priority: Number(entry.priority) || 1,
          weight: Number(entry.weight) || 1,
        }))
        await applyPatch({ accounts: nextProfiles })
      }, [status, applyPatch])

      const deleteAccount = React.useCallback(async (accountId) => {
        setBusy(true)
        try {
          const next = await props.client.deleteAccount({ accountId })
          adoptStatus(next)
        } catch (e) {
          if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [props.client, adoptStatus])

      const refreshAccount = React.useCallback(async (accountId) => {
        setBusy(true)
        try {
          const next = await props.client.refreshAccount({ accountId })
          adoptStatus(next)
        } catch (e) {
          if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [props.client, adoptStatus])

      const applyCheckin = React.useCallback(async (patch) => {
        setBusy(true)
        try {
          setCheckin(await props.client.configureCheckin(patch))
        } catch (e) {
          if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [props.client])

      const checkAll = React.useCallback(async () => {
        setBusy(true)
        try {
          await props.client.checkin()
          setCheckin(await props.client.checkinStatus())
          await load(false)
        } catch (e) {
          if (mountedRef.current) setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }, [props.client, load])

      useDismissOpenKey(openKey, setOpenKey, rootRef)
      const policy = status && status.creditPolicy ? status.creditPolicy : { enabled: true, horizonDays: 30 }
      const gate = status && status.acpGate && typeof status.acpGate === 'object' ? status.acpGate : null
      const gateUnlocked = !!gate && gate.unlocked === true
      const effectiveEngine = (status && typeof status.engineMode === 'string' && ENGINE_MODES.indexOf(status.engineMode) >= 0 ? status.engineMode : null)
        || (gate && typeof gate.effectiveEngineMode === 'string' ? gate.effectiveEngineMode : null)
        || 'solo'
      const configuredEngine = (status && typeof status.configuredEngineMode === 'string' && ENGINE_MODES.indexOf(status.configuredEngineMode) >= 0 ? status.configuredEngineMode : null)
        || effectiveEngine
      let engineValues = gateUnlocked
        ? (normalizeEngineModes(gate.availableEngineModes) || normalizeEngineModes(status.engineModes))
        : null
      if (gateUnlocked && (engineValues === null || engineValues.length <= 1)) engineValues = ENGINE_MODES.slice()
      const engineOptions = (engineValues || ['solo']).map((mode) => ({ value: mode, label: engineModeLabel(mode) }))
      const showAcpConfig = gateUnlocked && (effectiveEngine === 'acp_native' || effectiveEngine === 'acp_bridge')
      const cliPath = (gate && typeof gate.cliPath === 'string' && gate.cliPath)
        || (status && status.acpCli && typeof status.acpCli.path === 'string' && status.acpCli.path)
        || ''

      return h('section', { className: 'trae-settings-card', ref: rootRef },
        h('div', { className: 'dsh-trae-header' },
          h('h3', null, 'TRAE CN'),
          h('button', { type: 'button', className: 'dsh-trae-btn', disabled: busy, onClick: () => void load(true) },
            refreshIcon(),
            busy ? '…' : t('Refresh', '刷新'))),
        status ? h('div', { className: 'dsh-trae-card' },
          h(InfoRow, {
            label: t('Status', '状态'),
            value: h('span', { className: 'dsh-trae-badge' },
              h('span', { className: 'dsh-trae-dot', style: { background: stateDotColor(status.state) } }),
              `${stateLabel(status.state)} · ${engineModeBadgeLabel(effectiveEngine)}`),
          }),
          h(AcpGateField, { status }),
          gateUnlocked ? h(ChoiceRow, {
            label: t('Engine mode', '运行模式'),
            options: engineOptions,
            value: configuredEngine,
            disabled: busy,
            open: openKey === 'engine',
            onToggle: (next) => setOpenKey(next ? 'engine' : null),
            onChange: (v) => void applyPatch({ engineMode: v }),
          }) : h(InfoRow, {
            label: t('Engine mode', '运行模式'),
            value: t('Proxy mode (ACP locked)', '反代模式（ACP 未解锁）'),
          })) : null,
        showAcpConfig ? h('div', { className: 'dsh-trae-card', 'data-trae-acp-config': 'true' },
          h(ChoiceRow, {
            label: t('MCP transport', 'MCP 传输'),
            options: mcpTransportOptions,
            value: status.mcpTransport || 'auto',
            disabled: busy,
            open: openKey === 'mcpTransport',
            onToggle: (next) => setOpenKey(next ? 'mcpTransport' : null),
            onChange: (v) => void applyPatch({ mcpTransport: v }),
          }),
          effectiveEngine === 'acp_native' ? h(ChoiceRow, {
            label: t('Native permission mode', '原生权限模式'),
            options: acpPermissionModeOptions,
            value: status.acpPermissionMode || 'auto',
            disabled: busy,
            open: openKey === 'acpPermissionMode',
            onToggle: (next) => setOpenKey(next ? 'acpPermissionMode' : null),
            onChange: (v) => void applyPatch({ acpPermissionMode: v }),
          }) : null,
          effectiveEngine === 'acp_native' ? h(ChoiceRow, {
            label: t('Native approval policy', '原生审批策略'),
            options: acpPermissionPolicyOptions,
            value: status.acpPermissionPolicy || 'ask-dsh',
            disabled: busy,
            open: openKey === 'acpPermissionPolicy',
            onToggle: (next) => setOpenKey(next ? 'acpPermissionPolicy' : null),
            onChange: (v) => void applyPatch({ acpPermissionPolicy: v }),
          }) : null,
          h(InfoRow, {
            label: t('CLI path', 'CLI 路径'),
            value: h('span', { className: 'dsh-trae-mono', title: cliPath }, cliPath || '—'),
          })) : null,
        status ? h(MS.ModelSelectionBlock, {
          key: catalogRev,
          adapter: traeModelAdapter(props.client),
          disabled: busy,
          onStatus: (next) => adoptStatus(next),
        }) : null,
        h('div', { className: 'dsh-trae-section' },
          h('div', { className: 'dsh-trae-section-head' },
            h('span', { className: 'dsh-trae-section-title' }, t('Accounts', '账号池')),
            h('button', {
              type: 'button',
              className: 'dsh-trae-btn dsh-trae-btn-primary',
              onClick: () => setAdding(!adding),
            }, t('Add account', '添加账号'))),
          adding ? h(AddAccountBox, {
            client: props.client,
            onClose: () => setAdding(false),
            onDone: async () => { setAdding(false); await load(true) },
          }) : null,
          status && Array.isArray(status.accounts) && status.accounts.length > 0
            ? status.accounts.map((row) => h(AccountRow, {
              key: row.id,
              row,
              client: props.client,
              onReload: () => load(false),
              onToggleEnabled: toggleAccountEnabled,
              onRefreshAccount: refreshAccount,
              onDelete: deleteAccount,
            }))
            : h('div', { style: { fontSize: 12, opacity: 0.72 } },
              t('No TRAE account added yet. Click "Add account" to sign in.', '尚未添加 TRAE 账号，点击右上角「添加账号」完成登录。'))),
        status ? h('div', { className: 'dsh-trae-section' },
          h('div', { className: 'dsh-trae-section-head' },
            h('span', { className: 'dsh-trae-section-title' }, t('Account scheduling', '账号调度'))),
          h('div', { className: 'dsh-trae-card' },
            h(ChoiceRow, {
              label: t('Spend expiring credits first', '优先消耗快过期积分'),
              options: [{ value: true, label: t('On', '开') }, { value: false, label: t('Off', '关') }],
              value: policy.enabled !== false,
              disabled: busy,
              open: openKey === 'creditPolicy',
              onToggle: (next) => setOpenKey(next ? 'creditPolicy' : null),
              onChange: (v) => void props.client.configureCreditPolicy({ enabled: v === true, horizonDays: policy.horizonDays }).then(setStatus),
            }),
            h(ChoiceRow, {
              label: t('Expiry horizon', '到期窗口'),
              options: horizonOptions,
              value: policy.horizonDays || 30,
              disabled: busy || policy.enabled === false,
              open: openKey === 'horizon',
              onToggle: (next) => setOpenKey(next ? 'horizon' : null),
              onChange: (v) => void props.client.configureCreditPolicy({ enabled: policy.enabled !== false, horizonDays: v }).then(setStatus),
            }))) : null,
        checkin ? h('div', { className: 'dsh-trae-section' },
          h('div', { className: 'dsh-trae-section-head' },
            h('span', { className: 'dsh-trae-section-title' }, t('Daily check-in', '每日签到')),
            h('button', { type: 'button', className: 'dsh-trae-btn', disabled: busy, onClick: () => void checkAll() },
              t('Check in all', '全部签到'))),
          h('div', { className: 'dsh-trae-card' },
            h(ChoiceRow, {
              label: t('Auto check-in', '自动签到'),
              options: [{ value: true, label: t('On', '开启') }, { value: false, label: t('Off', '关闭') }],
              value: checkin.enabled === true,
              disabled: busy,
              open: openKey === 'checkinEnabled',
              onToggle: (next) => setOpenKey(next ? 'checkinEnabled' : null),
              onChange: (v) => void applyCheckin({ enabled: v === true }),
            }),
            h(InfoRow, { label: t('Next run', '下次运行'), value: formatLocalTime(checkin.nextRun) }),
            h(InfoRow, {
              label: t('Last result', '上次结果'),
              value: checkin.lastRun && checkin.lastRun.report ? checkin.lastRun.report : '—',
            }))) : null,
        error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } }, error) : null)
    }
    return {
      name: PACKAGE,
      inject: ['slots', 'remote'],
      apply(ctx) {
        let stopped = false
        ctx.effect(() => () => { stopped = true }, 'dsh-llm-trae: client lifecycle')
        ctx.remote.$mount({ package: PACKAGE, descriptors: DESCRIPTORS })
        const client = makeClient(ctx, () => stopped)
        const settingsStore = createSettingsStore()
        ctx.effect(() => { ensureStyles() }, 'dsh-llm-trae: styles')
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'trae',
          order: 44,
          label: () => 'TRAE CN',
          inject: () => ({ client, settingsStore }),
        }, SettingsCard)), 'dsh-llm-trae: settings section')
        ctx.effect(() => ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
          name: 'settings.models.provider-card',
          key: 'llm-trae',
          inject: () => ({ adapter: traeModelAdapter(client) }),
        }, MS.ModelSelectionBlock)), 'dsh-llm-trae: model catalog card')
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'trae-usage',
            order: 1004,
            inject: (sessionId) => ({ store: scope.modelDirectories.directoryFor(sessionId).store, client, sessionId }),
          }, UsagePill)), 'dsh-llm-trae: usage pill')
          // DSH 0.4 renamed the model-menu parameter list slot to
          // `conversation.input.model.options`; legacy 0.2.x declares
          // `conversation.input.model.parameters`. Bind on declaration and claim
          // a single slot so the two siblings never double-register.
          const menuSlots = ['conversation.input.model.parameters', 'conversation.input.model.options']
          const hasSlot = (key) => (typeof scope.slots.specDynamic === 'function' && scope.slots.specDynamic(key) !== undefined)
            || (typeof scope.slots.spec === 'function' && scope.slots.spec(key) !== undefined)
          let claimedSlot = null
          for (const menuSlot of menuSlots) {
            scope.effect(() => scope.slots.inject(menuSlot, () => {
              if (claimedSlot !== null && claimedSlot !== menuSlot) return undefined
              if (menuSlot === menuSlots[1] && claimedSlot === null && hasSlot(menuSlots[0])) return undefined
              claimedSlot = menuSlot
              const dispose = scope.slots.register({
                name: menuSlot,
                id: 'trae-parameters',
                order: 100,
                inject: (sessionId) => ({ directory: scope.modelDirectories.directoryFor(sessionId), client, sessionId, settingsStore }),
              }, ModelParameterRows)
              return () => {
                if (claimedSlot === menuSlot) claimedSlot = null
                if (typeof dispose === 'function') dispose()
              }
            }), 'dsh-llm-trae: model parameter rows')
          }
        })
      },
    }
  },
})

})();
