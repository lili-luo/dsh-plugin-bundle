/**
 * TRAE CN SOLO model catalog: dual-pool `get_detail_param` discovery,
 * `work.trae.cn` pricing enrichment, disk caching, and visibility filtering.
 * @module dsh-llm-trae/catalog
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EFFORTS, type Effort } from './config.ts'
import type { AcpModelInfo } from './acp-runtime.ts'
import {
  EP_MODELS,
  EP_MODELS_PRICING,
  pricingHeaders,
  soloHeaders,
  TRAE_AGENT_HOST,
  TRAE_DIRECTORY_FUNCTIONS,
  TRAE_PRICING_FUNCTIONS,
  TRAE_WORK_HOST,
  type TraeHeaderCredential,
} from './protocol.ts'

/** One discovered TRAE SOLO model with exact wire routing metadata. */
export interface TraeModelEntry {
  id: string
  name: string
  /** Exact case-sensitive `config_name` expected by `llm_utils_chat`. */
  wireConfigName: string
  /** Directory function that owns this model (e.g. `solo_work_remote`). */
  wireFunction: string
  /** Effective context window (preferring `max` over `dev`). */
  contextWindow: number
  devContextWindow: number
  maxContextWindow: number
  maxTokens?: number
  /**
   * Whether this model accepts image input.
   *
   * Image support is per-function too: the priority routing function
   * (`solo_work_remote`) reports `display_config.multimodal:false` for models
   * that other functions (`solo_work_lite` / `solo_agent_remote` / `chat_v3`)
   * advertise as multimodal. A merge adopts the richer answer, so this is true
   * whenever any directory function claims images — the routing function's
   * `false` is a stale declaration, not a refusal (verified: those functions
   * serve the same image turn and the model reads the picture).
   */
  supportsImages: boolean
  creditMultiplier?: number
  creditsText: string
  efforts: readonly Effort[]
  defaultEffort?: Effort
  /**
   * Upstream `reasoning_effort` value to send for each offered effort.
   * TRAE names its levels `light` / `high` / `extra_high`, while DSH exposes
   * `low` / `high` / `xhigh`; this map is the only place the wire value lives.
   */
  effortLevels?: Readonly<Partial<Record<Effort, string>>>
  /**
   * TRAE "Max Mode": a long-context switch (`display_config.max_mode`) that is
   * separate from the thinking levels. When on, the same model runs against the
   * `__max` variant with the much larger `context_window_tokens.max` budget.
   */
  maxMode?: boolean
  /**
   * Directory function that advertised Max Mode for this id. Max Mode is
   * per-function, so it can differ from `wireFunction` (the routing default).
   */
  maxModeFunction?: string
  /**
   * Directory function that actually advertises this model's thinking levels.
   *
   * Thinking is per-function: `solo_work_remote` reports
   * `support_thinking:false` for most models while `solo_agent_remote` /
   * `chat_v3` publish the real `light`/`high`/`extra_high` options for the same
   * id. Routing stays on the priority function for ordinary turns, but a turn
   * that carries a thinking level is sent here so the level lands on a function
   * that declares adjustable thinking.
   */
  effortFunction?: string
  /**
   * Upstream model name of the Max Mode variant (`<id>__max`). The wire takes
   * this in `model`; `config_name` must stay the plain catalog id.
   */
  maxWireModel?: string
  /** Output-token ceiling of the Max Mode variant, when it differs. */
  maxModeMaxTokens?: number
}

/** One catalog model entry with current visibility state for the Settings picker. */
export interface TraeAvailableModel {
  id: string
  name: string
  enabled: boolean
}

/** Convert one TRAE CLI ACP model entry into the shared catalog model shape. */
export function acpModelToEntry(model: AcpModelInfo): TraeModelEntry {
  const wireName = model.configName || model.id
  const contextWindow = model.maxContextWindow || model.contextWindow || 200_000
  const devContextWindow = model.contextWindow || 200_000
  const effortSet = new Set<Effort>(model.efforts)
  if (model.supportsMaxMode && effortSet.size > 0 && !effortSet.has('max')) effortSet.add('max')
  const efforts: Effort[] = EFFORTS.filter(effort => effortSet.has(effort))
  const rate = model.consumptionRate !== undefined && Number.isFinite(model.consumptionRate) && model.consumptionRate > 0
    ? model.consumptionRate
    : undefined
  return {
    id: wireName,
    name: model.name,
    wireConfigName: wireName,
    wireFunction: 'acp',
    contextWindow,
    devContextWindow,
    maxContextWindow: contextWindow,
    supportsImages: model.supportsImages,
    ...(rate === undefined ? {} : { creditMultiplier: rate }),
    creditsText: formatMultiplier(rate),
    efforts,
    ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
  }
}

/**
 * TRAE thinking levels projected onto DSH reasoning-effort ids.
 *
 * The TRAE client renders `light` as "Low", `high` as "High" and `extra_high`
 * as "xhigh" (Extra High), so the projection keeps that meaning instead of
 * inventing a new scale. `extra_high` is deliberately NOT `max`: TRAE's own
 * labels put it one step below a hypothetical maximum.
 */
const LEVEL_TO_EFFORT: Readonly<Record<string, Effort>> = {
  minimal: 'minimal',
  light: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  extra_high: 'xhigh',
  xhigh: 'xhigh',
  max: 'max',
}

/** Upstream level to send when a catalog entry carries no explicit level map. */
const EFFORT_LEVELS: Readonly<Partial<Record<Effort, string>>> = {
  minimal: 'light',
  low: 'light',
  medium: 'high',
  high: 'high',
  xhigh: 'extra_high',
  max: 'extra_high',
}

/**
 * TRAE's thinking levels top out at `extra_high`; it never advertises `max`.
 * Its own "Max" is Max Mode — the `__max` model variant with the
 * `context_window_tokens.max` budget — so the `max` tier is offered only for
 * models that expose that switch, and it reuses `extra_high` for thinking.
 */
const MAX_MODE_LEVEL = 'extra_high'

/** Efforts assumed for entries that never advertised a thinking config. */
const DEFAULT_EFFORTS: readonly Effort[] = ['low', 'high', 'xhigh']
const DEFAULT_DEFAULT_EFFORT: Effort = 'high'

const STATIC_FALLBACK_MODELS: readonly TraeModelEntry[] = [
  {
    id: 'DeepSeek-V4.1-Flash',
    name: 'DeepSeek-V4.1-Flash',
    wireConfigName: 'DeepSeek-V4.1-Flash',
    wireFunction: 'solo_work_remote',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'DeepSeek-V4-Pro',
    name: 'DeepSeek-V4-Pro',
    wireConfigName: 'DeepSeek-V4-Pro',
    wireFunction: 'solo_coder',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'GLM-5.3',
    name: 'GLM-5.3',
    wireConfigName: 'GLM-5.3',
    wireFunction: 'solo_work_remote',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 64_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    wireConfigName: 'glm-5.3-flash',
    wireFunction: 'solo_work_remote',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'glm-5.2',
    name: 'GLM-5.2',
    wireConfigName: 'glm-5.2',
    wireFunction: 'solo_work_lite',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 64_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'Kimi-K3',
    name: 'Kimi-K3',
    wireConfigName: 'Kimi-K3',
    wireFunction: 'solo_work_remote',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 32_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'MiniMax-M3',
    name: 'MiniMax-M3',
    wireConfigName: 'MiniMax-M3',
    wireFunction: 'solo_agent_remote',
    contextWindow: 1_000_000,
    devContextWindow: 200_000,
    maxContextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
  {
    id: 'Doubao-Seed-Code',
    name: 'Doubao-Seed-Code',
    wireConfigName: 'Doubao-Seed-Code',
    wireFunction: 'solo_agent_remote',
    contextWindow: 256_000,
    devContextWindow: 256_000,
    maxContextWindow: 256_000,
    maxTokens: 64_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: 'high',
  },
]

function parsePositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function parsePositiveFloat(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function parseJsonString(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* ignore */ }
  return undefined
}

function formatMultiplier(rate: number | undefined): string {
  if (rate === undefined) return ''
  return `x${rate % 1 === 0 ? rate.toFixed(0) : rate.toFixed(2).replace(/0$/, '')} credits`
}

/** Parsed thinking configuration of one catalog entry. */
interface ReasoningSupport {
  efforts: Effort[]
  defaultEffort?: Effort
  levels: Partial<Record<Effort, string>>
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
}

/**
 * Read the thinking configuration TRAE advertises for one model.
 *
 * The live gateway sends the modern shape `reasoning_effort_config:
 * { support_thinking, options, default_level }`; `get_detail_param` fixtures and
 * older builds send the flat legacy shape
 * `display_config.reasoning_effort_options` + `default_reasoning_effort`.
 * Both are accepted, and a model that explicitly disables thinking yields no
 * efforts so the picker never offers a level the wire would ignore.
 * @param rec - raw `config_info_list` entry.
 * @param displayCfg - its `display_config` object.
 * @returns efforts in escalation order plus the upstream value per effort.
 */
function parseReasoningSupport(rec: Record<string, unknown>, displayCfg: Record<string, unknown>): ReasoningSupport | undefined {
  const modern = asRecord(rec.reasoning_effort_config)
  const modernOptions = Array.isArray(modern?.options) ? modern.options : undefined
  const legacyOptions = Array.isArray(displayCfg.reasoning_effort_options) ? displayCfg.reasoning_effort_options : undefined
  const rawOptions = modernOptions ?? legacyOptions ?? []

  // An explicit `support_thinking: false` wins over any options an older field still carries.
  if (modern?.support_thinking === false) return undefined
  if (modernOptions === undefined && modern?.support_thinking !== true && legacyOptions === undefined) return undefined

  const levels: Partial<Record<Effort, string>> = {}
  for (const raw of rawOptions) {
    if (typeof raw !== 'string') continue
    const level = raw.trim()
    if (level === '') continue
    const effort = LEVEL_TO_EFFORT[level.toLowerCase()]
    if (effort === undefined) continue
    // Keep the first (most specific) spelling per effort; exact ids still win below.
    levels[effort] ??= level
  }
  const efforts = EFFORTS.filter(effort => levels[effort] !== undefined)
  if (efforts.length === 0) return undefined

  const rawDefault = modern?.default_level ?? displayCfg.default_reasoning_effort
  const mappedDefault = typeof rawDefault === 'string' ? LEVEL_TO_EFFORT[rawDefault.trim().toLowerCase()] : undefined
  const defaultEffort: Effort = mappedDefault !== undefined && efforts.includes(mappedDefault)
    ? mappedDefault
    : efforts.includes(DEFAULT_DEFAULT_EFFORT) ? DEFAULT_DEFAULT_EFFORT : efforts[0]!

  return { efforts, defaultEffort, levels }
}

/**
 * Append TRAE's Max Mode tier to a model's advertised thinking levels.
 *
 * The gateway's `reasoning_effort_config.options` stop at `extra_high`, so a
 * model with `display_config.max_mode` would otherwise never show a top tier.
 * Max Mode is a different axis (a 1M-token context variant, not a thinking
 * level), so the tier is labelled `max`, sends `extra_high` as the thinking
 * level, and the client additionally flips the context switch on the wire.
 *
 * A model that disables thinking keeps an empty list: the picker row is a
 * thinking-strength control, and Max Mode alone does not justify inventing a
 * level the wire would ignore. Its `contextWindow` already reports the max
 * budget, so nothing is lost by staying silent there.
 * @param reasoning - levels parsed from `reasoning_effort_config`.
 * @param maxMode - whether the model advertised the Max Mode switch.
 * @returns efforts with `max` appended, or the input when not applicable.
 */
function withMaxTier(reasoning: ReasoningSupport | undefined, maxMode: boolean): ReasoningSupport | undefined {
  if (!maxMode || reasoning === undefined || reasoning.efforts.length === 0) return reasoning
  if (reasoning.efforts.includes('max')) return reasoning
  const levels: Partial<Record<Effort, string>> = { ...reasoning.levels, max: MAX_MODE_LEVEL }
  return {
    efforts: EFFORTS.filter(effort => effort === 'max' || reasoning.efforts.includes(effort)),
    ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
    levels,
  }
}

function parseEntry(raw: unknown, fn: string): TraeModelEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const configName = typeof rec.config_name === 'string' ? rec.config_name.trim() : ''
  if (configName === '' || configName.startsWith('custom_model_')) return undefined

  const usage = typeof rec.usage === 'string' ? rec.usage.trim() : ''
  if (usage !== '' && usage !== 'chat_completion') return undefined

  const displayCfg = typeof rec.display_config === 'object' && rec.display_config !== null && !Array.isArray(rec.display_config)
    ? rec.display_config as Record<string, unknown>
    : {}
  if (displayCfg.is_custom_model === true) return undefined

  const rawDisplayName = typeof displayCfg.display_name === 'string' ? displayCfg.display_name.trim() : ''
  const displayName = rawDisplayName !== '' && rawDisplayName !== '-' ? rawDisplayName : configName
  const supportsImages = displayCfg.multimodal === true

  const ctxObj = typeof rec.context_window_tokens === 'object' && rec.context_window_tokens !== null && !Array.isArray(rec.context_window_tokens)
    ? rec.context_window_tokens as Record<string, unknown>
    : {}
  const devCtx = parsePositiveInt(ctxObj.dev)
  const maxCtx = parsePositiveInt(ctxObj.max)
  const contextWindow = maxCtx || devCtx || 200_000

  // Max Mode is TRAE's own top tier: a long-context switch, advertised per
  // model as `display_config.max_mode` and backed by the `__max` variant whose
  // budget is `context_window_tokens.max`. It only means something when the max
  // budget is actually larger than the dev budget — otherwise switching to the
  // variant buys nothing, and offering the tier would be a no-op knob.
  const maxMode = (displayCfg.max_mode === true || displayCfg.is_max_mode === true) && maxCtx > devCtx

  // `model_detail_list` carries one entry per variant: `__dev` is what ordinary
  // turns use, `__max` is the Max Mode variant. Keep the dev ceiling as the
  // default and remember the max variant's own name/ceiling separately, so the
  // default request is never silently upgraded to the long-context variant.
  let maxTokens: number | undefined
  let maxVariantName: string | undefined
  let maxVariantTokens: number | undefined
  if (Array.isArray(rec.model_detail_list)) {
    for (const detail of rec.model_detail_list) {
      if (typeof detail !== 'object' || detail === null) continue
      const dRec = detail as Record<string, unknown>
      const name = typeof dRec.model_name === 'string' ? dRec.model_name.trim() : ''
      const tokens = parsePositiveInt(dRec.max_tokens)
      if (name.endsWith('__max')) {
        if (name !== '') maxVariantName = name
        if (tokens > 0) maxVariantTokens = tokens
      } else if (tokens > 0 && maxTokens === undefined) {
        maxTokens = tokens
      }
    }
  }

  const reasoning = parseReasoningSupport(rec, displayCfg)
  const tiers = withMaxTier(reasoning, maxMode)

  const contact = parseJsonString(rec.display_contact_config)
  let creditMultiplier: number | undefined
  if (contact !== undefined) {
    const consumption = contact.consumption_rate
    if (typeof consumption === 'object' && consumption !== null && !Array.isArray(consumption)) {
      const cRec = consumption as Record<string, unknown>
      if (cRec.enable === true && typeof cRec.data === 'object' && cRec.data !== null) {
        creditMultiplier = parsePositiveFloat((cRec.data as Record<string, unknown>).rate)
      }
    }
  }

  return {
    id: configName,
    name: displayName,
    wireConfigName: configName,
    wireFunction: fn,
    contextWindow,
    devContextWindow: devCtx || contextWindow,
    maxContextWindow: maxCtx || contextWindow,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    supportsImages,
    ...(creditMultiplier === undefined ? {} : { creditMultiplier }),
    creditsText: formatMultiplier(creditMultiplier),
    efforts: tiers?.efforts ?? [],
    ...(tiers?.defaultEffort === undefined ? {} : { defaultEffort: tiers.defaultEffort }),
    ...(tiers === undefined ? {} : { effortLevels: tiers.levels }),
    ...(maxMode ? { maxMode: true, maxModeFunction: fn } : {}),
    // When this very function publishes the levels, routing and thinking agree.
    ...(tiers === undefined ? {} : { effortFunction: fn }),
    ...(maxVariantName === undefined ? {} : { maxWireModel: maxVariantName }),
    ...(maxVariantTokens === undefined ? {} : { maxModeMaxTokens: maxVariantTokens }),
  }
}

function matchesPattern(id: string, patterns: readonly string[]): boolean {
  const lower = id.toLowerCase()
  for (const pat of patterns) {
    const p = pat.trim().toLowerCase()
    if (p === '') continue
    if (p.endsWith('*')) {
      if (lower.startsWith(p.slice(0, -1))) return true
    } else if (lower === p) {
      return true
    }
  }
  return false
}

/** Filter catalog entries by `hiddenModels` and optional `visibleModels` allowlist. */
export function filterModelEntries(
  entries: readonly TraeModelEntry[],
  options: { hiddenModels?: readonly string[]; visibleModels?: readonly string[] } = {},
): TraeModelEntry[] {
  const hidden = options.hiddenModels ?? []
  const visible = options.visibleModels ?? []
  return entries.filter((entry) => {
    if (hidden.length > 0 && matchesPattern(entry.id, hidden)) return false
    if (visible.length > 0 && !matchesPattern(entry.id, visible)) return false
    return true
  })
}

/** Build `MS.ModelSelectionBlock` rows from arbitrary catalog entries with the shared visibility rules. */
export function availableModelRows(
  entries: readonly TraeModelEntry[],
  options: { hiddenModels?: readonly string[]; visibleModels?: readonly string[] } = {},
): TraeAvailableModel[] {
  const hidden = options.hiddenModels ?? []
  const visible = options.visibleModels ?? []
  const out: TraeAvailableModel[] = []
  for (const entry of entries) {
    if (hidden.length > 0 && matchesPattern(entry.id, hidden)) continue
    const rawName = entry.name.trim()
    const baseName = rawName === '' || rawName === '-' ? entry.id : rawName
    const display = entry.creditsText !== '' ? entry.creditsText : baseName
    const enabled = visible.length === 0 || matchesPattern(entry.id, visible)
    out.push({ id: entry.id, name: display, enabled })
  }
  return out
}

/** Case-insensitive id-then-name lookup with safe fallback for unknown ids. */
export function findModelEntry(entries: readonly TraeModelEntry[], modelId: string): TraeModelEntry {
  const key = modelId.trim().toLowerCase()
  const byId = entries.find(entry => entry.id.toLowerCase() === key)
  if (byId !== undefined) return byId
  const byName = entries.find(entry => entry.name.toLowerCase() === key)
  if (byName !== undefined) return byName
  return {
    id: modelId,
    name: modelId,
    wireConfigName: modelId,
    wireFunction: 'solo_work_remote',
    contextWindow: 200_000,
    devContextWindow: 200_000,
    maxContextWindow: 200_000,
    supportsImages: true,
    creditsText: '',
    efforts: DEFAULT_EFFORTS,
    defaultEffort: DEFAULT_DEFAULT_EFFORT,
    effortLevels: EFFORT_LEVELS,
  }
}

/**
 * Pick the nearest supported effort to `preferred`.
 * @param preferred - configured default effort.
 * @param available - model's advertised efforts.
 * @returns matching effort or undefined.
 */
export function nearestEffort(preferred: Effort, available: readonly Effort[]): Effort | undefined {
  if (available.length === 0) return undefined
  if (available.includes(preferred)) return preferred
  const targetIdx = EFFORTS.indexOf(preferred)
  let best = available[0]!
  let bestDist = Math.abs(EFFORTS.indexOf(best) - targetIdx)
  for (const cand of available.slice(1)) {
    const dist = Math.abs(EFFORTS.indexOf(cand) - targetIdx)
    if (dist < bestDist) {
      best = cand
      bestDist = dist
    }
  }
  return best
}

/**
 * Upstream `reasoning_effort` value to send for one DSH effort.
 * @param entry - resolved catalog entry (owns the advertised levels).
 * @param effort - requested DSH effort, or undefined for the model default.
 * @returns the level string TRAE accepts, or undefined when the model has no thinking control.
 */
export function effortLevelFor(entry: TraeModelEntry, effort: Effort | undefined): string | undefined {
  if (entry.efforts.length === 0) return undefined
  const target = effort ?? entry.defaultEffort ?? DEFAULT_DEFAULT_EFFORT
  const chosen = (entry.efforts as readonly string[]).includes(target)
    ? target
    : nearestEffort(target, entry.efforts) ?? entry.efforts[0]!
  const levels = entry.effortLevels ?? EFFORT_LEVELS
  return levels[chosen] ?? EFFORT_LEVELS[chosen]
}

/** Human-readable effort display names. */
export const EFFORT_NAMES: Readonly<Record<Effort, string>> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

/** Manages TRAE model metadata, disk cache, and visibility filtering. */
export class TraeCatalog {
  private readonly cachePath: string
  private readonly agentHost: string
  private readonly workHost: string
  private entries: TraeModelEntry[] = [...STATIC_FALLBACK_MODELS]
  observed = false

  constructor(configDir: string, options: { agentHost?: string; workHost?: string } = {}) {
    this.cachePath = join(configDir, 'catalog.json')
    this.agentHost = (options.agentHost ?? TRAE_AGENT_HOST).replace(/\/$/, '')
    this.workHost = (options.workHost ?? TRAE_WORK_HOST).replace(/\/$/, '')
    this.loadCache()
  }

  private loadCache(): void {
    if (!existsSync(this.cachePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null) return
      const models = (parsed as { models?: unknown }).models
      if (!Array.isArray(models) || models.length === 0) return
      const loaded: TraeModelEntry[] = []
      for (const item of models) {
        if (typeof item !== 'object' || item === null) continue
        const rec = item as Record<string, unknown>
        if (typeof rec.id !== 'string' || typeof rec.wireConfigName !== 'string' || typeof rec.wireFunction !== 'string') continue
        loaded.push(item as TraeModelEntry)
      }
      if (loaded.length > 0) {
        this.entries = loaded
        this.observed = true
      }
    } catch { /* ignore corrupt cache */ }
  }

  private saveCache(models: TraeModelEntry[]): void {
    try {
      mkdirSync(join(this.cachePath, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(this.cachePath, `${JSON.stringify({ version: 1, updatedAt: Date.now(), models }, null, 2)}\n`, { mode: 0o600 })
    } catch { /* best-effort cache */ }
  }

  /**
   * Fetch all SOLO directory functions in priority order, merge first-win,
   * and enrich missing credit multipliers from `work.trae.cn`.
   */
  async refreshFromAccount(cred: TraeHeaderCredential, fetchImpl: typeof fetch = fetch): Promise<TraeModelEntry[]> {
    const merged = new Map<string, TraeModelEntry>()
    let anySuccess = false
    let firstError: Error | undefined

    for (const fn of TRAE_DIRECTORY_FUNCTIONS) {
      try {
        const response = await fetchImpl(`${this.agentHost}${EP_MODELS}`, {
          method: 'POST',
          headers: soloHeaders(cred, { stream: false }),
          body: JSON.stringify({
            function: fn,
            config_names: null,
            need_prompt: false,
            current_config_info: null,
            poly_prompt: true,
            mode_type: null,
            agent_type: null,
          }),
        })
        if (!response.ok) {
          const text = await response.text()
          throw new Error(`TRAE get_detail_param (${fn}) HTTP ${String(response.status)}: ${text.slice(0, 160)}`)
        }
        const data = await response.json() as { config_info_list?: unknown }
        anySuccess = true
        const list = Array.isArray(data.config_info_list) ? data.config_info_list : []
        for (const item of list) {
          const entry = parseEntry(item, fn)
          if (entry === undefined) continue
          const key = entry.id.toLowerCase()
          const existing = merged.get(key)
          if (existing === undefined) {
            merged.set(key, entry)
            continue
          }
          // First function wins the wire routing, but thinking is per-function:
          // `solo_work_remote` reports `support_thinking:false` for most models
          // while `solo_agent_remote` / `chat_v3` advertise the real levels for
          // the same id, so adopt the richer config instead of dropping it.
          const needsLevels = existing.efforts.length === 0 && entry.efforts.length > 0
          // Max Mode is per-function too: `deepseek-v4.1-flash` reports
          // `max_mode:false` on `solo_work_remote` but `max_mode:true` with a 1M
          // budget on `solo_agent_remote`. Remember the advertising function so
          // the client can route the Max request there.
          const needsMaxMode = existing.maxMode !== true && entry.maxMode === true
          // Image support is per-function the same way: `minimax-m4` and
          // `minimax-m3.1-flash` report `multimodal:false` on `solo_work_remote`
          // while `solo_work_lite` / `solo_agent_remote` / `chat_v3` advertise
          // `multimodal:true` for the same id. The routing function still serves
          // an image turn and the model reads the picture, so the false is a
          // stale declaration — adopt the richer answer and keep routing as is.
          const needsImages = existing.supportsImages !== true && entry.supportsImages === true
          if (!needsLevels && !needsMaxMode && !needsImages) continue
          // Adopting Max Mode also has to publish its `max` tier, but only for a
          // model that actually exposes thinking levels: the picker row is a
          // thinking-strength control, so a level-less model must stay empty.
          const baseEfforts = needsLevels ? entry.efforts : existing.efforts
          const mergedEfforts = needsMaxMode && baseEfforts.length > 0 && !baseEfforts.includes('max')
            ? EFFORTS.filter(effort => baseEfforts.includes(effort) || effort === 'max')
            : baseEfforts
          const mergedLevels = {
            ...(needsLevels ? entry.effortLevels ?? {} : existing.effortLevels ?? {}),
            ...(mergedEfforts.includes('max') ? { max: MAX_MODE_LEVEL } : {}),
          }
          // Remember which function actually published these levels. When that is
          // not the routing function, a turn carrying a thinking level has to be
          // sent there instead — routing to a function that reports
          // `support_thinking:false` would make the picker claim a strength the
          // request never applies.
          const effortFunction = needsLevels ? entry.wireFunction : existing.effortFunction
          merged.set(key, {
            ...existing,
            efforts: mergedEfforts,
            // Adopt the richer image claim; routing stays on the priority
            // function, which serves the image turn regardless.
            ...(needsImages ? { supportsImages: true } : {}),
            ...(needsLevels
              ? (entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort })
              : (existing.defaultEffort === undefined ? {} : { defaultEffort: existing.defaultEffort })),
            effortLevels: mergedLevels,
            ...(effortFunction === undefined ? {} : { effortFunction }),
            ...(needsMaxMode ? {
              maxMode: true,
              maxModeFunction: entry.maxModeFunction ?? entry.wireFunction,
              ...(entry.maxWireModel === undefined ? {} : { maxWireModel: entry.maxWireModel }),
              ...(entry.maxModeMaxTokens === undefined ? {} : { maxModeMaxTokens: entry.maxModeMaxTokens }),
            } : {}),
            maxContextWindow: Math.max(existing.maxContextWindow, entry.maxContextWindow),
            // The advertised window is the Max Mode budget when the model offers
            // it: DSH resolves one static window per route, so reporting the dev
            // budget would cap the `max` tier at the dev size and make it moot.
            contextWindow: Math.max(existing.contextWindow, entry.contextWindow),
          })
        }
      } catch (err) {
        if (firstError === undefined) firstError = err instanceof Error ? err : new Error(String(err))
      }
    }

    if (!anySuccess) {
      throw firstError ?? new Error('TRAE model discovery failed across all directory functions')
    }
    if (merged.size === 0) {
      throw new Error('TRAE get_detail_param returned zero models')
    }

    // Best-effort pricing enrichment for models without inline consumption_rate.
    try {
      const rates = await this.fetchPricingMap(cred.accessToken, fetchImpl)
      for (const entry of merged.values()) {
        if (entry.creditMultiplier === undefined) {
          const rate = rates.get(entry.id.toLowerCase())
          if (rate !== undefined) {
            entry.creditMultiplier = rate
            entry.creditsText = formatMultiplier(rate)
          }
        }
      }
    } catch { /* pricing enrichment is optional */ }

    const result = [...merged.values()]
    this.entries = result
    this.observed = true
    this.saveCache(result)
    return result
  }

  private async fetchPricingMap(accessToken: string, fetchImpl: typeof fetch): Promise<Map<string, number>> {
    const url = `${this.workHost}${EP_MODELS_PRICING}?functions=${encodeURIComponent(TRAE_PRICING_FUNCTIONS)}&show_custom_model=true`
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: pricingHeaders(accessToken),
    })
    const rates = new Map<string, number>()
    if (!response.ok) return rates
    const payload = await response.json() as {
      code?: number
      data?: { list?: Array<{ function?: string; models?: Array<{ name?: string; features?: string }> }> }
    }
    if (payload.code !== 0 || !Array.isArray(payload.data?.list)) return rates
    for (const group of payload.data.list) {
      const isPrimary = group.function === 'solo_work_remote' || group.function === 'solo_agent'
      for (const m of group.models ?? []) {
        if (typeof m.name !== 'string' || typeof m.features !== 'string') continue
        const feat = parseJsonString(m.features)
        if (feat === undefined) continue
        let rate: number | undefined
        const disc = feat.discount
        if (typeof disc === 'object' && disc !== null && !Array.isArray(disc)) {
          const dRec = disc as Record<string, unknown>
          if (dRec.enable === true && typeof dRec.data === 'object' && dRec.data !== null) {
            rate = parsePositiveFloat((dRec.data as Record<string, unknown>).consumption_rate)
          }
        }
        if (rate === undefined) {
          const cons = feat.consumption_rate
          if (typeof cons === 'object' && cons !== null && !Array.isArray(cons)) {
            const cRec = cons as Record<string, unknown>
            if (cRec.enable === true && typeof cRec.data === 'object' && cRec.data !== null) {
              rate = parsePositiveFloat((cRec.data as Record<string, unknown>).rate)
            }
          }
        }
        if (rate === undefined) continue
        const key = m.name.trim().toLowerCase()
        if (!rates.has(key) || isPrimary) rates.set(key, rate)
      }
    }
    return rates
  }

  /** Return all discovered (or fallback) models without visibility filtering. */
  all(): readonly TraeModelEntry[] {
    return this.entries
  }

  /** Return catalog entries shaped for `MS.ModelSelectionBlock` (`{ id, name, enabled }`). */
  available(options: { hiddenModels?: readonly string[]; visibleModels?: readonly string[] } = {}): TraeAvailableModel[] {
    return availableModelRows(this.entries, options)
  }

  /** Return models filtered by `hiddenModels` and optional `visibleModels` allowlist. */
  list(options: { hiddenModels?: readonly string[]; visibleModels?: readonly string[] } = {}): TraeModelEntry[] {
    return filterModelEntries(this.entries, options)
  }

  /**
   * Case-insensitive lookup for exact wire routing metadata.
   * An id match wins over a display-name match: TRAE reuses one model's id as another model's display name
   * (`seed-code-pro-0430` is shown as `Doubao-Seed-2.1-Pro`). Falling through to the name would resolve the wrong entry.
   * Unknown ids fall back to safe defaults.
   */
  find(modelId: string): TraeModelEntry {
    return findModelEntry(this.entries, modelId)
  }
}
