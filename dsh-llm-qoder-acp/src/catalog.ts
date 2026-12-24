/**
 * Flat model catalog built from Qoder's `session/new` payload and ACP
 * `configOptions`.
 *
 * Qoder advertises `models.availableModels` (`modelId`, `name`, `description`)
 * plus a `reasoning_effort` (`category: "thought_level"`) select option in
 * `configOptions` carrying the currently selected model's supported efforts.
 * Newer/alternate Qoder builds may also attach `_meta.effortOptions` or
 * `_meta.supportedEfforts`, `_meta.maxInputTokens`/`_meta.contextWindow`, and
 * `_meta.supportsImages` per model. Entries are plain `modelId` values with no
 * synthetic variant ids.
 * @module dsh-llm-qoder-acp/catalog
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { LlmModelBadge } from '@deepseek-ai/dsh-llm'
import type { AcpConfigOption, AcpSelectOption } from './acp-process.ts'
import { EFFORTS, type Effort } from './config.ts'

/** Fallback context window for a model id the CLI has not advertised a window for. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000

/**
 * Verified Qoder CLI 1.2.4 context windows under silent `--context-window 1000000`,
 * used ONLY when `session/new` omits `_meta.maxInputTokens` / `_meta.contextWindow`
 * (which real Qoder 1.2.4 does in `Bbd()`). Explicit `_meta` windows always take
 * precedence. On Qoder 1.2.4, 19 of 20 models natively accept 1,000,000 tokens;
 * only `efficient` caps at 200,000.
 */
export const KNOWN_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  auto: 1_000_000,
  ultimate: 1_000_000,
  fast: 1_000_000,
  efficient: 200_000,
  smodel: 1_000_000,
  cmodel: 1_000_000,
  qmodel_latest: 1_000_000,
  qmodel_38max: 1_000_000,
  qfmodel: 1_000_000,
  kmodel_latest: 1_000_000,
  kmodel: 1_000_000,
  gmodel_latest: 1_000_000,
  gmodel: 1_000_000,
  gfmodel: 1_000_000,
  mmodel_latest: 1_000_000,
  mmodel: 1_000_000,
  jmodel: 1_000_000,
  xmodel: 1_000_000,
  dmodel: 1_000_000,
  dfmodel: 1_000_000,
}

const CATALOG_CACHE_VERSION = 3

/** One advertised Qoder effort option. */
export interface EffortOption {
  value?: string
  name?: string
}

/** One advertised model in `session/new`'s `models.availableModels`. */
export interface AdvertisedModel {
  modelId?: string
  name?: string
  description?: string
  supportsReasoning?: boolean
  _meta?: {
    supportsImages?: boolean
    supportsReasoning?: boolean
    credits?: string
    maxInputTokens?: number
    contextWindow?: number
    effortOptions?: EffortOption[]
    supportedEfforts?: string[]
    retiring?: boolean
    retiringAt?: string
  }
}

/** One CLI-advertised model with current visibility for the model picker. */
export interface CatalogAvailableModel {
  id: string
  name: string
  enabled: boolean
}

/** One selectable DSH model entry. */
export interface CatalogModel {
  /** Entry id (equal to the Qoder model id). */
  id: string
  /** Display name (disambiguated when two advertised models share a label). */
  name: string
  /** The Qoder model id sent to `session/set_config_option` (`configId: 'model'`). */
  modelId: string
  /** Credit price or description shown in the picker. */
  credits: string
  contextWindow: number
  supportsImages: boolean
  /** Raw effort values this model accepts, in advertised order. */
  effortValues: string[]
  retiring?: boolean
}

/**
 * Whether a model id matches one hidden entry: exactly, or as a prefix when
 * the entry ends with `*` (series pruning).
 * @param modelId - advertised model id.
 * @param hidden - configured hidden entries.
 * @returns true when the entry is pruned from the picker.
 */
export function isHiddenModel(modelId: string, hidden: readonly string[]): boolean {
  for (const entry of hidden) {
    if (entry.length === 0) continue
    if (entry.endsWith('*')) {
      if (modelId.startsWith(entry.slice(0, -1))) return true
    } else if (modelId === entry) return true
  }
  return false
}

/**
 * Whether one model id is named by a `hiddenModels`/`visibleModels` list:
 * exact id or `*`-suffix series prefix. An empty list names nothing.
 * @param modelId - model id from the CLI.
 * @param list - configured entries.
 * @returns true when the list names the id.
 */
export function isListedModel(modelId: string, list: readonly string[]): boolean {
  return isHiddenModel(modelId, list)
}

/**
 * DSH effort encoded by one raw Qoder value. `xhigh` and `max` both map to
 * `max`; `minimal` maps to `low`; `none`/`disabled`/`enabled` expose no effort.
 * @param raw - advertised effort value.
 * @returns the effort, or undefined for on/off sentinels and unknown values.
 */
export function effortFromRaw(raw: string): Effort | undefined {
  const value = raw.trim().toLowerCase()
  if (value === 'none' || value === 'disabled' || value === 'enabled') return undefined
  if (value === 'xhigh' || value === 'max') return 'max'
  if (value === 'minimal') return 'low'
  return (EFFORTS as readonly string[]).includes(value) ? value as Effort : undefined
}

/**
 * Efforts one model exposes, in escalation order, from its advertised values.
 * @param values - raw effort values.
 * @returns offered efforts in escalation order.
 */
export function effortsFromValues(values: readonly string[]): Effort[] {
  const present = new Set<Effort>()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const effort = effortFromRaw(raw)
    if (effort !== undefined) present.add(effort)
  }
  return EFFORTS.filter(effort => present.has(effort))
}

/**
 * Raw value to send for one DSH effort. Exact matches win over aliases
 * (`max` over `xhigh`, `low` over `minimal`) so a model advertising both stays
 * on its named level.
 * @param values - raw effort values the model accepts.
 * @param effort - requested DSH effort.
 * @returns the raw value, or undefined when the model offers nothing for it.
 */
export function effortValueFor(values: readonly string[], effort: Effort): string | undefined {
  let fallback: string | undefined
  for (const raw of values) {
    if (typeof raw !== 'string' || effortFromRaw(raw) !== effort) continue
    if (raw === effort || (effort === 'max' && raw === 'max')) return raw
    fallback ??= raw
  }
  return fallback
}

/**
 * Parsed credit multiplier extracted from Qoder's model description or `_meta.credits`
 * (e.g. `"Reasoning · Vision · New · 4.00x Credit"` -> `{ value: 4, label: '4x' }`,
 * `"Vision · 0.00x Credit"` -> `{ value: 0, label: '0x' }`, `"x1.20 credits"` -> `{ value: 1.2, label: '1.2x' }`).
 */
export interface CreditMultiplier {
  value: number
  label: string
}

/**
 * Extract the credit multiplier from Qoder's advertised `description` or `_meta.credits`.
 * @param creditsText - model credits / description text.
 * @returns parsed numeric multiplier and compact `Nx` label, or undefined when absent.
 */
export function parseCreditMultiplier(creditsText: string | undefined): CreditMultiplier | undefined {
  if (typeof creditsText !== 'string' || creditsText.trim().length === 0) return undefined
  const suffixMatch = /(?:^|[\s·,(])(\d+(?:\.\d+)?)\s*x(?=\s|$|[·,)])/i.exec(creditsText)
  const prefixMatch = suffixMatch === null
    ? /(?:^|[\s·,(])x\s*(\d+(?:\.\d+)?)(?=\s|$|[·,)])/i.exec(creditsText)
    : null
  const rawNumber = suffixMatch?.[1] ?? prefixMatch?.[1]
  if (rawNumber !== undefined) {
    const value = Number(rawNumber)
    if (!Number.isFinite(value) || value < 0) return undefined
    const compact = Number(value.toFixed(2)).toString()
    return { value, label: `${compact}x` }
  }
  if (/\bfree\b|免费/i.test(creditsText)) return { value: 0, label: '0x' }
  return undefined
}

/**
 * Build a native DSH model-selector badge from Qoder's credit multiplier:
 * - `0x` / free -> green (`success`, `免费` / `Free`)
 * - `< 0.8x` -> neutral (`0.1x`, `0.3x`, `0.6x`)
 * - `0.8x .. < 2x` -> info (`0.8x`, `1x`)
 * - `>= 2x` -> warning (`2x`, `4x`, `8x`)
 * @param creditsText - model credits / description text.
 * @returns native `LlmModelBadge`, or undefined when no multiplier is advertised.
 */
export function creditBadgeFor(creditsText: string | undefined): LlmModelBadge | undefined {
  const parsed = parseCreditMultiplier(creditsText)
  if (parsed === undefined) return undefined
  if (parsed.value === 0) {
    return { text: { en: 'Free', zh: '免费' }, tone: 'success' }
  }
  if (parsed.value >= 2) {
    return { text: parsed.label, tone: 'warning' }
  }
  if (parsed.value >= 0.8) {
    return { text: parsed.label, tone: 'info' }
  }
  return { text: parsed.label, tone: 'neutral' }
}

/** Display names of the efforts (used by the adapter's reasoning block). */
export const EFFORT_NAMES: Record<Effort, string> = { low: 'Low', medium: 'Medium', high: 'High', max: 'Max' }

/**
 * Extract raw reasoning effort option values from ACP `configOptions` (flat
 * select options and grouped select options both supported).
 * @param options - `configOptions` from `session/new` or `config_option_update`.
 * @returns raw `value` strings in option order, deduplicated.
 */
export function extractEffortsFromConfigOptions(options: readonly AcpConfigOption[] | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (value: unknown): void => {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  for (const option of options ?? []) {
    if (option === undefined || (option.id !== 'reasoning_effort' && option.category !== 'thought_level')) continue
    for (const entry of option.options ?? []) {
      if (entry === null || typeof entry !== 'object') continue
      if ('options' in entry && Array.isArray(entry.options)) {
        for (const child of entry.options as AcpSelectOption[]) {
          if (child !== null && typeof child === 'object') push((child as { value?: unknown }).value)
        }
      } else {
        push((entry as { value?: unknown }).value)
      }
    }
  }
  return out
}

function uniqueNonEmpty(values: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Build one catalog entry from an advertised model.
 * @param model - the advertised payload.
 * @param fallbackEfforts - effort values to use when the model itself advertises
 * no `effortOptions`/`supportedEfforts` (typically extracted from `configOptions`).
 * @returns the entry, or undefined for a payload without a usable id.
 */
export function catalogEntryOf(model: AdvertisedModel, fallbackEfforts?: readonly string[]): CatalogModel | undefined {
  const modelId = typeof model.modelId === 'string' ? model.modelId.trim() : ''
  if (modelId.length === 0) return undefined
  const meta = model._meta ?? {}

  const ownValues = uniqueNonEmpty([
    ...(Array.isArray(meta.effortOptions) ? meta.effortOptions.map(option => option?.value) : []),
    ...(Array.isArray(meta.supportedEfforts) ? meta.supportedEfforts : []),
  ])
  const supportsReasoning = meta.supportsReasoning ?? model.supportsReasoning
  const descriptionMentionsReasoning = typeof model.description === 'string' && /\breasoning\b/i.test(model.description)
  const effortValues = ownValues.length > 0
    ? ownValues
    : (supportsReasoning !== false && fallbackEfforts !== undefined && fallbackEfforts.length > 0
      ? uniqueNonEmpty(fallbackEfforts)
      : (supportsReasoning !== false && descriptionMentionsReasoning ? [...EFFORTS] : []))

  const maxInputTokens = typeof meta.maxInputTokens === 'number' && Number.isFinite(meta.maxInputTokens) && meta.maxInputTokens > 0
    ? meta.maxInputTokens
    : undefined
  const metaWindow = typeof meta.contextWindow === 'number' && Number.isFinite(meta.contextWindow) && meta.contextWindow > 0
    ? meta.contextWindow
    : undefined
  const description = typeof model.description === 'string' ? model.description : ''
  const inferredWindow = /\b1M\b/i.test(description)
    ? 1_000_000
    : KNOWN_MODEL_CONTEXT_WINDOWS[modelId]
  const contextWindow = maxInputTokens ?? metaWindow ?? inferredWindow ?? DEFAULT_CONTEXT_WINDOW

  // Qoder CLI 1.2.4 encodes vision capability as `"Vision"` in `description`
  // (`Ibd()`). Explicit boolean `_meta.supportsImages` still takes precedence;
  // bare models with no capability tags default to `true`.
  const hasCapabilityTags = /\b(?:Vision|Reasoning|Free)\b|\bx\s*Credit\b/i.test(description)
  const supportsImages = typeof meta.supportsImages === 'boolean'
    ? meta.supportsImages
    : (hasCapabilityTags ? /\bVision\b/i.test(description) : true)

  return {
    id: modelId,
    name: typeof model.name === 'string' && model.name.trim().length > 0 ? model.name.trim() : modelId,
    modelId,
    credits: typeof meta.credits === 'string' && meta.credits.trim().length > 0
      ? meta.credits.trim()
      : (typeof model.description === 'string' ? model.description : ''),
    contextWindow,
    supportsImages,
    effortValues,
    ...meta.retiring === true ? { retiring: true } : {},
  }
}

/**
 * Whether one model id may be offered and served.
 * @param modelId - model id from the CLI.
 * @param advertised - ids the CLI advertises; empty means unobserved.
 * @param hidden - configured `hiddenModels` entries; always wins.
 * @param visible - configured `visibleModels` allowlist; empty allows every
 * advertised id, non-empty restricts to the listed ids.
 * @returns true when the picker may offer and the runtime may serve the id.
 */
export function isVisibleModel(modelId: string, advertised: readonly string[], hidden: readonly string[] = [], visible: readonly string[] = []): boolean {
  if (isHiddenModel(modelId, hidden)) return false
  if (visible.length > 0 && !isListedModel(modelId, visible)) return false
  if (advertised.length === 0) return true
  return advertised.includes(modelId)
}

/**
 * Picker label for one model among several that share a display name.
 * Examples: `('Qwen', 'qwen-plus')` -> `'Qwen · Qwen-plus'`,
 * `('Hy4', 'hy4free')` -> `'Hy4 · free'`, `('Hy4', 'hy4')` -> `'Hy4'`.
 * @param name - advertised display name.
 * @param modelId - Qoder model id.
 * @returns the picker label.
 */
export function disambiguatedModelName(name: string, modelId: string): string {
  const lowerId = modelId.toLowerCase()
  const lowerName = name.toLowerCase()
  if (lowerId === lowerName) return name
  if (lowerName.length > 0 && lowerId.startsWith(lowerName)) {
    const rest = modelId.slice(name.length)
    if (rest.length === 0) return name
    if (/^[-_.\s]/.test(rest)) return `${name} · ${name}${rest}`
    return `${name} · ${rest}`
  }
  return `${name} · ${modelId}`
}

/**
 * Give each shared display name a unique picker label.
 * @param entries - catalog rows that already carry the advertised name.
 * @param modelIdOf - model id for one row.
 * @returns the same rows, with duplicate names rewritten.
 */
function withDisambiguatedNames<T extends { name: string }>(entries: readonly T[], modelIdOf: (entry: T) => string): T[] {
  const counts = new Map<string, number>()
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1)
  const proposed = entries.map(entry => (counts.get(entry.name) ?? 0) > 1
    ? disambiguatedModelName(entry.name, modelIdOf(entry))
    : entry.name)
  const proposedCounts = new Map<string, number>()
  for (const label of proposed) proposedCounts.set(label, (proposedCounts.get(label) ?? 0) + 1)
  return entries.map((entry, index) => {
    const label = proposed[index] ?? entry.name
    const name = (proposedCounts.get(label) ?? 0) > 1 ? `${entry.name} · ${modelIdOf(entry)}` : label
    return name === entry.name ? entry : { ...entry, name }
  })
}

/**
 * Observed catalog: the flat list the most recent ACP session reported.
 * Entries are replaced wholesale on every observation, so a model the CLI
 * stops advertising disappears from the picker at once.
 */
export class ModelCatalog {
  private entries: CatalogModel[] = []
  private rawIds: string[] = []
  private advertised: CatalogAvailableModel[] = []
  private lastModels: readonly AdvertisedModel[] | undefined
  private lastConfigOptions: readonly AcpConfigOption[] | undefined
  private cachedFallbackEfforts: readonly string[] | undefined
  private cachedBinarySignature: string | undefined
  private cachedVersion: string | undefined
  private binarySignature: string | undefined
  private binaryVersion: string | undefined
  /** Whether a live ACP session has reported the catalog. */
  observed = false

  /**
   * @param cachePath - optional JSON cache file for cold-start display before live warmup completes.
   * @param initialHidden - initial `hiddenModels` applied to cached entries.
   * @param initialVisible - initial `visibleModels` applied to cached entries.
   */
  constructor(
    private readonly cachePath?: string,
    initialHidden: readonly string[] = [],
    initialVisible: readonly string[] = [],
  ) {
    const cached = this.loadCache()
    if (cached !== undefined) {
      this.applyPayload(cached, initialHidden, initialVisible)
    }
  }

  /**
   * Merge one `session/new` (or `session/load`) models payload with optional
   * `configOptions` supplying thought-level effort values.
   * @param models - advertised models, in CLI order.
   * @param hidden - configured hidden entries.
   * @param visible - configured visible allowlist.
   * @param configOptions - ACP session config options (`reasoning_effort` / `thought_level`).
   * @returns whether the visible entry list changed.
   */
  observe(
    models: readonly AdvertisedModel[] | undefined,
    hidden: readonly string[],
    visible: readonly string[] = [],
    configOptions?: readonly AcpConfigOption[],
  ): boolean {
    if (models === undefined) return false
    if (configOptions !== undefined) this.lastConfigOptions = configOptions
    const changed = this.applyPayload(models, hidden, visible)
    this.observed = true
    this.saveCache(models)
    return changed
  }

  private applyPayload(models: readonly AdvertisedModel[], hidden: readonly string[], visible: readonly string[]): boolean {
    this.lastModels = models
    const fallbackEfforts = this.lastConfigOptions !== undefined
      ? extractEffortsFromConfigOptions(this.lastConfigOptions)
      : (this.cachedFallbackEfforts ?? [])
    this.cachedFallbackEfforts = fallbackEfforts
    const rawIds = models
      .map(model => typeof model?.modelId === 'string' ? model.modelId.trim() : '')
      .filter(id => id.length > 0)
    const parsed = models
      .map(model => catalogEntryOf(model, fallbackEfforts))
      .filter((entry): entry is CatalogModel => entry !== undefined)
    const entries = parsed.filter(entry => isVisibleModel(entry.modelId, rawIds, hidden, visible))
    const named = withDisambiguatedNames(entries, entry => entry.modelId)
    const candidates = parsed.filter(entry => !isHiddenModel(entry.modelId, hidden))
    this.advertised = withDisambiguatedNames(candidates.map(entry => ({
      id: entry.modelId,
      name: entry.name,
      enabled: isVisibleModel(entry.modelId, rawIds, hidden, visible),
    })), entry => entry.id)
    const before = JSON.stringify(this.entries)
    this.entries = named
    this.rawIds = rawIds
    return before !== JSON.stringify(named)
  }

  /** Record the CLI binary signature persisted alongside future catalog writes. */
  setBinarySignature(sig: string): void {
    this.binarySignature = sig
  }

  /** Record the CLI version persisted alongside future catalog writes. */
  setBinaryVersion(version: string): void {
    if (version.trim().length > 0 && version !== 'unknown') this.binaryVersion = version
  }

  /** Cached CLI version matching the last persisted binary signature, when known. */
  cachedBinaryVersion(): string | undefined {
    return this.cachedVersion
  }

  /** Whether a persisted catalog loaded at startup matches the resolved binary signature. */
  hasFreshCacheFor(sig: string): boolean {
    return this.entries.length > 0 && this.cachedBinarySignature === sig
  }

  private loadCache(): readonly AdvertisedModel[] | undefined {
    if (this.cachePath === undefined || !existsSync(this.cachePath)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as {
        version?: unknown
        models?: unknown
        binarySignature?: unknown
        binaryVersion?: unknown
        fallbackEfforts?: unknown
      }
      if (parsed?.version !== CATALOG_CACHE_VERSION) return undefined
      if (typeof parsed?.binarySignature === 'string') this.cachedBinarySignature = parsed.binarySignature
      if (typeof parsed?.binaryVersion === 'string' && parsed.binaryVersion.trim().length > 0) {
        this.cachedVersion = parsed.binaryVersion
      }
      if (Array.isArray(parsed?.fallbackEfforts)) {
        this.cachedFallbackEfforts = parsed.fallbackEfforts.filter((item): item is string => typeof item === 'string')
      }
      return Array.isArray(parsed?.models) ? parsed.models as AdvertisedModel[] : undefined
    } catch {
      return undefined
    }
  }

  private saveCache(models: readonly AdvertisedModel[]): void {
    if (this.cachePath === undefined) return
    const staging = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`
    try {
      const versionToSave = this.binaryVersion ?? this.cachedVersion
      const payload = {
        version: CATALOG_CACHE_VERSION,
        ...this.binarySignature === undefined ? {} : { binarySignature: this.binarySignature },
        ...versionToSave === undefined ? {} : { binaryVersion: versionToSave },
        ...this.cachedFallbackEfforts !== undefined && this.cachedFallbackEfforts.length > 0
          ? { fallbackEfforts: this.cachedFallbackEfforts }
          : {},
        models,
      }
      writeFileSync(staging, `${JSON.stringify(payload, null, 2)}\n`)
      renameSync(staging, this.cachePath)
    } catch {
      try { rmSync(staging, { force: true }) } catch { /* ignore */ }
    }
  }

  /** Entries the picker offers, in advertised order. */
  list(): readonly CatalogModel[] {
    return this.entries
  }

  /** CLI-advertised models for the model picker (hidden entries omitted). */
  available(): readonly CatalogAvailableModel[] {
    return this.advertised
  }

  /** Models from the most recent `observe()` call, for re-deriving visibility. */
  lastObservedModels(): readonly AdvertisedModel[] | undefined {
    return this.lastModels
  }

  /** Ids the CLI currently advertises, before hidden pruning. */
  advertisedIds(): readonly string[] {
    return this.rawIds
  }

  /**
   * Find one entry, synthesizing it for an id the CLI has not advertised.
   * @param id - model id from a request or the picker.
   * @returns the catalog entry.
   */
  find(id: string): CatalogModel {
    const listed = this.entries.find(model => model.modelId === id)
    if (listed !== undefined) return listed
    return {
      id,
      name: id,
      modelId: id,
      credits: '',
      contextWindow: KNOWN_MODEL_CONTEXT_WINDOWS[id] ?? DEFAULT_CONTEXT_WINDOW,
      supportsImages: true,
      effortValues: [],
    }
  }

  /**
   * Whether a model id belongs to the advertised catalog and is not pruned.
   * @param id - model id from a request.
   * @param hidden - configured `hiddenModels` entries.
   * @param visible - configured `visibleModels` allowlist.
   * @returns true when the runtime may serve the id.
   */
  allows(id: string, hidden: readonly string[], visible: readonly string[] = []): boolean {
    return isVisibleModel(id, this.observed ? this.rawIds : [], hidden, visible)
  }

  /** Efforts one model exposes, in escalation order. */
  effortsFor(id: string): readonly Effort[] {
    return effortsFromValues(this.find(id).effortValues)
  }

  /** Raw effort option value to send for one effort. */
  effortValueFor(id: string, effort: Effort): string | undefined {
    return effortValueFor(this.find(id).effortValues, effort)
  }

  /** Declared context window of one entry in tokens. */
  contextWindowFor(id: string): number {
    return this.find(id).contextWindow
  }

  /**
   * Largest window the CLI has advertised for any model; {@link DEFAULT_CONTEXT_WINDOW}
   * before the first observation or when no window was advertised.
   */
  maxAdvertisedContextWindow(): number {
    let max = 0
    for (const model of this.entries) if (model.contextWindow > max) max = model.contextWindow
    return max > 0 ? max : DEFAULT_CONTEXT_WINDOW
  }
}

/**
 * Pick the offered effort closest to the requested one.
 * @param wanted - requested effort.
 * @param offered - efforts the model exposes.
 * @returns one of `offered` (or `wanted` when `offered` is empty).
 */
export function nearestEffort(wanted: Effort, offered: readonly Effort[]): Effort {
  if (offered.includes(wanted)) return wanted
  if (offered.length === 0) return wanted
  const distance = (effort: Effort): number => Math.abs(EFFORTS.indexOf(effort) - EFFORTS.indexOf(wanted))
  let best = offered[0] as Effort
  for (const effort of offered) {
    if (distance(effort) < distance(best)) best = effort
  }
  return best
}
