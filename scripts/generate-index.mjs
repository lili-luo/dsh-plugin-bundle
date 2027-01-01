#!/usr/bin/env node
// Generate the root DSH plugin market index (format 1) for this repository.
// Reads each DSH bundle subdirectory's package.json, locale/*.json, icon, and
// latest Git commit SHA + Unix timestamp, preserving older published versions
// from an existing index.json.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_WEB_URL = 'https://github.com/lili-luo/dsh-plugin-bundle'
const RAW_BASE_URL = 'https://raw.githubusercontent.com/lili-luo/dsh-plugin-bundle/main'
const DEFAULT_AUTHOR = 'lili-luo'
const MAX_INLINE_ICON_BYTES = 32 * 1024

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const indexPath = join(root, 'index.json')

const INDEX_HEADER = {
  format: 1,
  title: {
    en: 'DSH Plugin Bundle (lili-luo)',
    zh: 'DSH 插件合集（lili-luo）',
  },
  description: {
    en: 'DeepSeek Harness community plugins for local usage analytics, model providers, account pools and native ACP integration.',
    zh: 'DeepSeek Harness 社区插件合集，提供本地用量分析、模型接入、多账号池与原生 ACP 集成。',
  },
  metadata: {
    categories: {
      analytics: { title: { en: 'Usage analytics', zh: '用量分析' } },
      'llm-provider': {
        title: {
          en: 'Model providers',
          zh: '模型接入',
        },
      },
    },
    labels: {
      offline: { title: { en: 'Offline by default', zh: '默认离线' } },
      acp: {
        title: {
          en: 'ACP',
          zh: 'ACP',
        },
      },
      'multi-account': {
        title: {
          en: 'Multi-account',
          zh: '多账号池',
        },
      },
      quota: {
        title: {
          en: 'Quota monitor',
          zh: '额度监控',
        },
      },
      proxy: {
        title: {
          en: 'Direct proxy',
          zh: '直连反代',
        },
      },
    },
    sortKeys: {},
  },
}

const PREFERRED_ORDER = [
  'dsh-llm-antigravity-acp',
  'dsh-llm-devin-acp',
  'dsh-llm-dumate',
  'dsh-mistral-pool',
  'dsh-llm-qoder-acp',
  'dsh-llm-trae',
]

const PLUGIN_TAXONOMY = {
  'dsh-tokenscope': { category: 'analytics', labels: ['offline'] },
  'dsh-llm-antigravity-acp': {
    category: 'llm-provider',
    labels: ['acp', 'multi-account', 'quota'],
  },
  'dsh-llm-devin-acp': {
    category: 'llm-provider',
    labels: ['acp', 'multi-account', 'quota', 'proxy'],
  },
  'dsh-llm-dumate': {
    category: 'llm-provider',
    labels: ['quota'],
  },
  'dsh-mistral-pool': {
    category: 'llm-provider',
    labels: ['acp', 'multi-account', 'proxy'],
  },
  'dsh-llm-qoder-acp': { category: 'llm-provider', labels: ['acp', 'multi-account', 'quota'] },
  'dsh-llm-trae': { category: 'llm-provider', labels: ['acp', 'multi-account', 'quota', 'proxy'] },
}

const MIME_BY_EXT = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function discoverBundleDirs() {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'scripts' && entry.name !== 'node_modules')
    .map(entry => entry.name)
    .filter((dir) => {
      const pkgFile = join(root, dir, 'package.json')
      if (!existsSync(pkgFile)) return false
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
      return Boolean(pkg?.dsh?.bundle?.patch)
    })

  return dirs.sort((a, b) => {
    const ia = PREFERRED_ORDER.indexOf(a)
    const ib = PREFERRED_ORDER.indexOf(b)
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    return a.localeCompare(b)
  })
}

function readLocalizedMeta(dir, pkg) {
  const localeDir = join(root, dir, 'locale')
  const title = {}
  const description = {}
  if (existsSync(localeDir)) {
    const files = readdirSync(localeDir).filter(file => file.endsWith('.json')).sort()
    for (const file of files) {
      const lang = file.slice(0, -5).toLowerCase()
      const data = JSON.parse(readFileSync(join(localeDir, file), 'utf8'))
      if (typeof data?.meta?.title === 'string' && data.meta.title.trim()) {
        title[lang] = data.meta.title.trim()
      }
      if (typeof data?.meta?.description === 'string' && data.meta.description.trim()) {
        description[lang] = data.meta.description.trim()
      }
    }
  }
  if (!title.en) title.en = pkg.name
  if (!description.en && typeof pkg.description === 'string' && pkg.description.trim()) {
    description.en = pkg.description.trim()
  }
  return {
    title,
    ...(Object.keys(description).length > 0 ? { description } : {}),
  }
}

function resolveIcon(dir, pkg) {
  const rel = typeof pkg.icon === 'string' && pkg.icon.trim()
    ? pkg.icon.trim().replace(/^\.\//, '')
    : 'icon.svg'
  const iconFile = join(root, dir, rel)
  if (!existsSync(iconFile)) return undefined
  const bytes = readFileSync(iconFile)
  const mime = MIME_BY_EXT[extname(iconFile).toLowerCase()]
  if (mime && bytes.length > 0 && bytes.length <= MAX_INLINE_ICON_BYTES) {
    return `data:${mime};base64,${bytes.toString('base64')}`
  }
  return `${RAW_BASE_URL}/${dir}/${rel}`
}

function compareSemverDesc(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = v.split('-', 2)
    const parts = core.split('+')[0].split('.').map(n => Number(n))
    return { parts, pre }
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i++) {
    if (pa.parts[i] !== pb.parts[i]) return pb.parts[i] - pa.parts[i]
  }
  if (pa.pre === pb.pre) return 0
  if (pa.pre === '') return -1
  if (pb.pre === '') return 1
  return pb.pre.localeCompare(pa.pre)
}

function loadExistingVersionsByPlugin() {
  const map = new Map()
  if (!existsSync(indexPath)) return map
  try {
    const existing = JSON.parse(readFileSync(indexPath, 'utf8'))
    for (const entry of existing?.plugins ?? []) {
      if (typeof entry?.name === 'string' && Array.isArray(entry.versions)) {
        map.set(entry.name, entry.versions)
      }
    }
  } catch {
    // Ignore unreadable existing index and rebuild cleanly.
  }
  return map
}

function buildPluginEntry(dir, priorVersions) {
  const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
  // Storefront-only screenshots are not shipped. Adding a gallery must not
  // move the pinned source of a package people have already installed.
  const commit = git('log', '-1', '--format=%H', '--', dir, `:(exclude)${dir}/screenshots.json`)
  const timestamp = Number(git('show', '-s', '--format=%ct', commit))
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`Could not resolve 40-char commit SHA for ${dir}: ${JSON.stringify(commit)}`)
  }
  if (!Number.isInteger(timestamp) || timestamp < 0) {
    throw new Error(`Could not resolve commit timestamp for ${dir}: ${String(timestamp)}`)
  }

  const localized = readLocalizedMeta(dir, pkg)
  const icon = resolveIcon(dir, pkg)
  const taxonomy = PLUGIN_TAXONOMY[pkg.name] ?? { category: 'llm-provider', labels: [] }
  const keywords = Array.isArray(pkg.keywords)
    ? pkg.keywords.filter(k => typeof k === 'string' && k.trim().length > 0)
    : []

  const currentVersion = {
    version: pkg.version,
    publishTimestamp: timestamp,
    ...(typeof pkg?.engines?.dsh === 'string' && pkg.engines.dsh.trim()
      ? { engines: { dsh: pkg.engines.dsh.trim() } }
      : {}),
    source: {
      type: 'git',
      url: REPO_WEB_URL,
      commit,
      path: dir,
    },
  }

  const mergedVersions = new Map()
  for (const prev of priorVersions ?? []) {
    if (typeof prev?.version === 'string' && prev.version !== currentVersion.version) {
      mergedVersions.set(prev.version, prev)
    }
  }
  mergedVersions.set(currentVersion.version, currentVersion)
  const versions = [...mergedVersions.values()].sort((a, b) => compareSemverDesc(a.version, b.version))

  return {
    name: pkg.name,
    title: localized.title,
    ...(localized.description ? { description: localized.description } : {}),
    ...(icon ? { icon } : {}),
    author: typeof pkg.author === 'string' && pkg.author.trim() ? pkg.author.trim() : DEFAULT_AUTHOR,
    homepage: typeof pkg.homepage === 'string' && pkg.homepage.trim()
      ? pkg.homepage.trim()
      : `${REPO_WEB_URL}/tree/main/${dir}#readme`,
    repository: {
      url: REPO_WEB_URL,
      directory: dir,
    },
    metadata: {
      category: taxonomy.category,
      keywords,
      labels: taxonomy.labels,
    },
    versions,
  }
}

const existingByPlugin = loadExistingVersionsByPlugin()
const dirs = discoverBundleDirs()
const plugins = dirs.map(dir => {
  const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
  return buildPluginEntry(dir, existingByPlugin.get(pkg.name))
})

const document = {
  ...INDEX_HEADER,
  plugins,
}

const serialized = `${JSON.stringify(document, null, 2)}\n`
if (process.argv.includes('--check')) {
  const current = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : ''
  if (current !== serialized) {
    console.error('index.json is out of date; run `node scripts/generate-index.mjs`')
    process.exit(1)
  }
  console.log(`index.json is up to date (${plugins.length} plugins)`)
} else {
  writeFileSync(indexPath, serialized, 'utf8')
  console.log(`Wrote index.json (${plugins.length} plugins: ${plugins.map(p => `${p.name}@${p.versions[0].version}`).join(', ')})`)
}
