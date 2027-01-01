/**
 * TRAE CLI (`traecli` / `traex`) binary discovery and `--version` probing.
 *
 * Discovery order:
 *   1. Explicit `acpCommand` (`configured`)
 *   2. Official managed install (`~/.local/share/traecli/current/traex`, Windows `%LOCALAPPDATA%\\traecli\\current\\traex.exe`)
 *   3. `~/.local/bin/{traecli,traex,trae-cli}` (`local-bin`)
 *   4. `PATH` entries (`path`)
 *   5. `/opt/homebrew/bin` and `/usr/local/bin` (`homebrew`)
 * @module dsh-llm-trae/preflight
 */

import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

/** Outcome of locating and optionally probing the TRAE CLI executable. */
export interface TraeBinaryProbe {
  found: boolean
  path?: string
  version?: string
  source?: 'configured' | 'managed' | 'local-bin' | 'path' | 'homebrew'
  error?: string
  installHint: string
}

const MANAGED_NAMES = ['traecli', 'traex', 'trae-cli'] as const

/** Official installation command for the current platform. */
export function traeInstallHint(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? 'irm https://trae.cn/trae-cli/install_v2.ps1 | iex'
    : 'sh -c "$(curl -fsSL https://trae.cn/trae-cli/install_v2.sh)"'
}

/** Parse the numeric version out of `traecli 0.228.0\ninstallation: public`. */
export function parseTraeVersion(output: string): string | undefined {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/.exec(output)
  return match?.[1]
}

function isExecutableFile(path: string): boolean {
  try {
    if (!existsSync(path)) return false
    return statSync(path).isFile() || statSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function expandHome(input: string, home: string): string {
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2))
  return input
}

function namesFor(platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [...MANAGED_NAMES]
  return [...MANAGED_NAMES.map(name => `${name}.exe`), ...MANAGED_NAMES]
}

function pathDirs(env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs: string[] = []
  for (const part of raw.split(sep)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, '$1')
    if (cleaned.length > 0) dirs.push(cleaned)
  }
  return dirs
}

/**
 * Locate the TRAE CLI executable by priority order without executing it.
 * @param configured - explicit `acpCommand` path, or undefined/empty to auto-discover.
 * @param env - environment used for `HOME`, `LOCALAPPDATA`, and `PATH`.
 */
export function resolveTraeBinary(
  configured?: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): TraeBinaryProbe {
  const installHint = traeInstallHint(process.platform)
  const isWin = process.platform === 'win32'
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const trimmed = configured?.trim() ?? ''

  if (trimmed.length > 0) {
    const expanded = expandHome(trimmed, home)
    const candidate = isAbsolute(expanded) ? expanded : (trimmed.includes('/') || trimmed.includes('\\') ? resolve(expanded) : expanded)
    if (isExecutableFile(candidate)) {
      return { found: true, path: candidate, source: 'configured', installHint }
    }
    return {
      found: false,
      path: candidate,
      source: 'configured',
      error: `Configured TRAE CLI path does not exist or is not a file: ${candidate}`,
      installHint,
    }
  }

  // 1. Official managed directory.
  const managed: string[] = []
  if (isWin) {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    managed.push(join(localAppData, 'traecli', 'current', 'traex.exe'))
  } else {
    if (env.XDG_DATA_HOME?.trim()) managed.push(join(env.XDG_DATA_HOME.trim(), 'traecli', 'current', 'traex'))
    managed.push(join(home, '.local', 'share', 'traecli', 'current', 'traex'))
  }
  for (const candidate of managed) {
    if (isExecutableFile(candidate)) return { found: true, path: candidate, source: 'managed', installHint }
  }

  const names = namesFor(process.platform)

  // 2. ~/.local/bin/{traecli,traex,trae-cli}.
  const localBin = join(home, '.local', 'bin')
  for (const name of names) {
    const candidate = join(localBin, name)
    if (isExecutableFile(candidate)) return { found: true, path: candidate, source: 'local-bin', installHint }
  }

  // 3. PATH entries.
  for (const dir of pathDirs(env, process.platform)) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutableFile(candidate)) return { found: true, path: candidate, source: 'path', installHint }
    }
  }

  // 4. Common Homebrew / manual prefix bins.
  if (!isWin) {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
      for (const name of names) {
        const candidate = join(dir, name)
        if (isExecutableFile(candidate)) return { found: true, path: candidate, source: 'homebrew', installHint }
      }
    }
  }

  return { found: false, error: 'TRAE CLI (traecli / traex) was not found on this machine', installHint }
}

/**
 * Resolve the TRAE CLI binary and run `<bin> --version` to verify it runs and read its version.
 * @param configured - explicit `acpCommand` path, or undefined/empty to auto-discover.
 * @param env - environment used for discovery and passed to the version probe.
 */
export function probeTraeBinary(
  configured?: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): TraeBinaryProbe {
  const resolved = resolveTraeBinary(configured, env)
  if (!resolved.found || resolved.path === undefined) return resolved
  try {
    const stdout = execFileSync(resolved.path, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      env: { ...process.env, ...env } as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const version = parseTraeVersion(String(stdout))
    if (version === undefined) {
      return { ...resolved, error: `Unrecognized traecli --version output: ${String(stdout).trim().slice(0, 160)}` }
    }
    return { ...resolved, version }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ...resolved, found: false, error: `Failed to run ${resolved.path} --version: ${detail}` }
  }
}
