#!/usr/bin/env node
// Always build from the indexed Git objects, not installed plugins or the
// caller's working tree. No install scripts, secrets or credentials are needed.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, lstatSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const [kind, destination, only] = process.argv.slice(2)
if (!['release', 'npm', 'publish'].includes(kind) || !destination) {
  throw Error('Usage: node scripts/distribute.mjs release|npm|publish NEW_OUTPUT_DIRECTORY [plugin]')
}
const output = resolve(destination)
const scope = '@lili-luo'
const registry = 'https://registry.npmjs.org/'
const homepage = 'https://github.com/lili-luo/dsh-plugin-bundle'
const expected = ['dsh-llm-antigravity-acp', 'dsh-llm-devin-acp', 'dsh-llm-dumate', 'dsh-mistral-pool', 'dsh-tokenscope', 'dsh-llm-qoder-acp', 'dsh-llm-trae']
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })
const files = JSON.parse(git('show', 'HEAD:index.json')).plugins
assert.deepEqual(files.map(p => p.name).sort(), expected.toSorted())
if (only) assert.ok(expected.includes(only), 'Unknown package')
const scoped = kind !== 'release'
const npm = (args, options) => execFileSync('npm', args, { encoding: 'utf8', ...options })
if (kind === 'publish') {
  // A GitHub login is not proof of npm namespace ownership.
  assert.equal(npm(['whoami', `--registry=${registry}`, '--fetch-retries=0']).trim(), scope.slice(1), 'Check npm login')
}
mkdirSync(output, { recursive: true })
assert.equal(readdirSync(output).length, 0, 'Use a new empty output directory')
const checksums = [], records = []

function replaceOnce(text, pattern, value) {
  assert.equal([...text.matchAll(pattern)].length, 1, `Expected one match for ${pattern}`)
  return text.replace(pattern, value)
}

function replaceEvery(text, pattern, value) {
  assert.ok([...text.matchAll(pattern)].length > 0, `Expected at least one match for ${pattern}`)
  return text.replace(pattern, value)
}

function adapt(dir, pkg) {
  const id = pkg.name, name = `${scope}/${id}`
  const replace = (file, pattern, replacement) => {
    const path = join(dir, file)
    writeFileSync(path, replaceOnce(readFileSync(path, 'utf8'), pattern, replacement))
  }
  const replaceMany = (file, pattern, replacement) => {
    const path = join(dir, file)
    writeFileSync(path, replaceEvery(readFileSync(path, 'utf8'), pattern, replacement))
  }
  // Only distribution identities change. Preserve loader row ids, service
  // names, account storage and the original Git package's upgrade path.
  replaceMany('cordis.patch.yml', new RegExp(`^( +name: )${id}$`, 'gm'), `$1'${name}'`)
  const client = pkg.exports['./client']
  replace(client, new RegExp(`(__ModuleLoader__\\.load\\(\\{\\s*id:\\s*)['"]${id}['"]`, 'g'), `$1'${name}'`)
  if (id.startsWith('dsh-llm-')) {
    replace(client, new RegExp(`const PACKAGE = '${id}'`, 'g'), `const PACKAGE = '${name}'`)
    replace('lib/remote.js', new RegExp(`const PACKAGE_NAME = '${id}'`, 'g'), `const PACKAGE_NAME = '${name}'`)
  }
  pkg.name = name
  pkg.author = 'lili-luo'
  pkg.publishConfig = { access: 'public', registry }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
}

function build(entry, dir) {
  const { name } = entry, { version, source, engines } = entry.versions[0]
  assert.equal(source.type, 'git'); assert.equal(source.url, homepage); assert.equal(source.path, name)
  assert.match(source.commit, /^[a-f0-9]{40}$/)
  git('merge-base', '--is-ancestor', source.commit, 'HEAD')
  const tree = git('ls-tree', '-r', '-z', source.commit, '--', name).toString().split('\0').filter(Boolean)
  assert.ok(tree.length && tree.every(file => /^100(?:644|755) blob /.test(file)), `Unexpected Git entry: ${name}`)
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: git('archive', '--format=tar', source.commit, name) })
  const cwd = join(dir, name)
  const read = path => readFileSync(join(cwd, path), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, name); assert.equal(pkg.repository.directory, name); assert.equal(pkg.version, version)
  assert.equal(pkg.engines.dsh, engines.dsh); assert.equal(pkg.license, 'MIT'); assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.keywords.includes('dsh-plugin') && !pkg.private)
  assert.ok(!Object.keys(pkg.scripts ?? {}).some(k => /install|prepare|pack|publish/.test(k)), 'Lifecycle scripts require review')
  if (scoped) adapt(cwd, pkg)
  const patchNames = [...read('cordis.patch.yml').matchAll(/^ +name: ['"]?([^'"\s]+)['"]?$/gm)].map(m => m[1])
  assert.ok(patchNames.length > 0 && patchNames.every(n => n === pkg.name))
  assert.equal(read(pkg.exports['./client']).match(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/)?.[1], pkg.name)
  const [pack] = JSON.parse(npm(['pack', '--workspaces=false', '--ignore-scripts', '--offline', '--json', '--pack-destination', dir], { cwd }))
  assert.equal(pack.name, pkg.name); assert.equal(pack.version, version)
  const members = new Set(pack.files.map(f => f.path))
  for (const file of [pkg.main, pkg.exports['./client'], 'package.json', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE', 'locale/en.json', 'locale/zh.json']) {
    assert.ok(members.has(file.replace(/^\.\//, '')), `${name}: missing ${file}`)
  }
  for (const file of members) {
    assert.match(file, /^(?:(?:lib|src)\/(?:[\w-]+\/)*[\w-]+\.js|tools\/(?:reconcile\.mjs|README\.md)|locale\/(?:en|zh)\.json|(?:README|THIRD_PARTY)\.md|LICENSE|package\.json|cordis\.patch\.yml|icon\.svg)$/)
    const text = read(file)
    assert.ok(!/GOCSPX-[\w-]{10,}|(?:ghp_|npm_)[a-zA-Z0-9]{24,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\/Users\/[^/\s]+\//.test(text), `${name}: review ${file}`)
    if (file.endsWith('.js') || file.endsWith('.mjs')) execFileSync(process.execPath, ['--check', join(cwd, file)])
  }
  const archive = readFileSync(join(dir, pack.filename))
  assert.equal('sha512-' + createHash('sha512').update(archive).digest('base64'), pack.integrity)
  const filename = scoped ? pack.filename : `${name}.tgz`
  writeFileSync(join(output, filename), archive, { flag: 'wx' })
  const sha256 = createHash('sha256').update(archive).digest('hex')
  checksums.push(`${sha256}  ${filename}`)
  records.push({ name: pkg.name, version, commit: source.commit, filename, sha256, integrity: pack.integrity })
  console.log(`${pkg.name}@${version}: ${members.size} files, ${archive.length} bytes`)
}

for (const entry of files.filter(p => !only || p.name === only)) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pack-'))
  try { build(entry, dir) } finally {
    // Only this invocation's private, freshly-created staging directory.
    assert.equal(dirname(dir), resolve(tmpdir())); assert.ok(lstatSync(dir).isDirectory())
    rmSync(dir, { recursive: true, maxRetries: 3 })
  }
}
writeFileSync(join(output, 'SHA256SUMS'), checksums.join('\n') + '\n', { flag: 'wx' })
writeFileSync(join(output, 'manifest.json'), JSON.stringify(records, null, 2) + '\n', { flag: 'wx' })

if (kind === 'publish') {
  for (const r of records) {
    const url = `${registry}${encodeURIComponent(r.name)}/${r.version}`
    const old = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (old.ok) {
      assert.equal((await old.json()).dist.integrity, r.integrity, `${r.name} exists with different content`)
      console.log('Already published:', r.name, r.version); continue
    }
    assert.equal(old.status, 404, 'Could not determine npm publication state')
    npm(['publish', join(output, r.filename), '--workspaces=false', '--ignore-scripts', '--access=public', `--registry=${registry}`], { stdio: 'inherit' })
    const check = await fetch(url, { signal: AbortSignal.timeout(15000) })
    assert.ok(check.ok, `Verify ${r.name}@${r.version} after npm propagation before retrying`)
    assert.equal((await check.json()).dist.integrity, r.integrity)
  }
}
