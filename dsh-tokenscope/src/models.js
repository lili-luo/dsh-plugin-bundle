// Only normalize recognizable model signatures. A shared suffix like "flash"
// is not evidence of identity, and preview, tier and size labels are significant.
export function family(id, imported = false) {
  const base = id.replace(/\[[\w.-]+=[^\[\],]+(?:,[\w.-]+=[^\[\],]+)*\]$/, '') || id
  const leaf = base.slice(base.lastIndexOf('/') + 1).toLowerCase().replace(/[ _]+/g, '-')
  if ((imported && base === 'flash') || /^(?:person-)?deepseek-?v?4[.-]?1-?flash(?:-(?:26)?1017)?$/.test(leaf)) {
    return 'DeepSeek V4.1 Flash'
  }
  const glm = /^(?:(?:zai|zhipu|zhipuai|person)-)?glm-?(\d+)[.-](\d+)(-(?:flashx?|air|plus|turbo|pro))?(?:-(?:26)?\d{4})?$/.exec(leaf)
  if (glm) return `glm-${glm[1]}.${glm[2]}${glm[3] ?? ''}`
  const versioned = /^(?:openai-|xai-)?(gpt|grok)-(\d+)[.-](\d+)(-(?:astra|sol|luna|mini|nano|fast|pro))?$/.exec(leaf)
  if (versioned) return `${versioned[1]}-${versioned[2]}.${versioned[3]}${versioned[4] ?? ''}`
  const claude = /^(?:anthropic-)?claude-(opus|sonnet|haiku|fable)-(\d+)[.-](\d+)$/.exec(leaf)
  if (claude) return `claude-${claude[1]}-${claude[2]}-${claude[3]}`
  const kimi = /^(?:(?:moonshotai|moonshot|person)-)?kimi-k(\d+)(?:(?:\.(\d+)|-(\d+)(?=-(?:flash|pro|code))))?(-(flash|pro(?:-highspeed)?|code(?:-highspeed)?))?(?:-(?:26)?\d{4})?$/.exec(leaf)
  if (kimi) return `kimi-k${kimi[1]}${kimi[2] ?? kimi[3] ? `.${kimi[2] ?? kimi[3]}` : ''}${kimi[4] ?? ''}`
  const minimax = /^(?:person-)?minimax-m(\d+(?:\.\d+)?)(-(?:flash|highspeed))?$/.exec(leaf)
  if (minimax) return `minimax-m${minimax[1]}${minimax[2] ?? ''}`
  if (/^minimax\/m\d+(?:\.\d+)?(?:-(?:flash|highspeed))?$/i.test(base)) return `minimax-${leaf}`
  if (/^(?:google-)?gemini-\d+(?:\.\d+)?-(?:flash|pro|flash-lite|argon|carbon|neon|hydrogen)$/.test(leaf)) {
    return leaf.replace(/^google-/, '')
  }
  const hy = /^(?:tencent-)?hy(\d+(?:\.\d+)?)(?:-?(flash|std))?$/.exec(leaf)
  if (hy) return `hy${hy[1]}${hy[2] === 'flash' ? '-flash' : ''}`
  return base
}

export const validLabel = name => typeof name === 'string' && name === name.trim() &&
  /^[\p{L}\p{N}][\p{L}\p{N} ._:/@+\-\[\]=,#()]{0,127}$/u.test(name) && !name.includes('://')

// A view preference, not a write to the shared ledger. Each override is final:
// two providers can intentionally map the same short id to different names.
export function decodeAliases(header) {
  if (typeof header !== 'string' || header.length > 6144) throw new RangeError('Invalid alias header')
  const entries = JSON.parse(decodeURIComponent(header))
  if (!Array.isArray(entries)) throw new RangeError('Invalid model rules')
  const seen = new Set()
  for (const rule of entries) {
    if (!Array.isArray(rule) || rule.length !== 3 || !rule.every(validLabel)) throw new RangeError('Invalid model rule')
    const key = `${rule[0]}\0${rule[1]}`
    if (seen.has(key)) throw new RangeError('Duplicate model rule')
    seen.add(key)
  }
  return entries
}

export function modelResolver({ grouping = 'auto', aliases = [] }) {
  const overrides = new Map()
  if (grouping === 'manual') {
    for (const [provider, id, name] of aliases) overrides.set(`${provider}\0${id}`, name)
  }
  const labels = new Map()
  return row => {
    if (grouping === 'raw') return row.model
    const key = `${row.provider}\0${row.model}`
    if (!labels.has(key)) labels.set(key, overrides.get(key) ?? family(row.model, row.kind === 'imported'))
    return labels.get(key)
  }
}
