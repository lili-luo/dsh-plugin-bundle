/**
 * Per-account isolated `$TRAE_HOME` layout and CLI credential file sync.
 *
 * `traecli` requires `TRAE_HOME` to exist on disk before startup and reads its
 * persisted login from `$TRAE_HOME/cli/auth.json`. Keeping one isolated home
 * per account lets the pool run concurrent accounts without touching `~/.trae`.
 * @module dsh-llm-trae/acp-auth-sync
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { StoredTraeCredential } from './auth.ts'

/** Paths of an account's isolated TRAE CLI home directory. */
export interface SyncedTraeCliHome {
  traeHome: string
  cliDir: string
  authPath: string
}

function safeAccountSegment(accountId: string): string {
  const trimmed = accountId.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || /[\\/\0]/.test(trimmed)) {
    throw new Error(`dsh-llm-trae: invalid account id for CLI home: "${accountId}"`)
  }
  return trimmed.replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * Resolve the isolated `$TRAE_HOME` directory path for `accountId`.
 * @param configDir - plugin persistent directory.
 * @param accountId - pool account identifier.
 * @returns absolute `$TRAE_HOME` path.
 */
export function traeCliHomeForAccount(configDir: string, accountId: string): string {
  const root = resolve(configDir, 'acp-homes')
  const home = resolve(root, safeAccountSegment(accountId), '.trae')
  if (!home.startsWith(`${root}/`) && !home.startsWith(`${root}\\`)) {
    throw new Error(`dsh-llm-trae: account home escapes plugin root: "${accountId}"`)
  }
  return home
}

/**
 * Ensure the account's isolated `$TRAE_HOME` exists and sync its CLI auth file
 * from the plugin's stored OAuth credential.
 * @param configDir - plugin persistent directory.
 * @param accountId - pool account identifier.
 * @param cred - fresh stored TRAE credential.
 * @returns synced directory and file paths.
 */
export function syncTraeCliAuth(
  configDir: string,
  accountId: string,
  cred: StoredTraeCredential,
): SyncedTraeCliHome {
  const traeHome = traeCliHomeForAccount(configDir, accountId)
  const cliDir = join(traeHome, 'cli')
  const authPath = join(cliDir, 'auth.json')
  mkdirSync(cliDir, { recursive: true, mode: 0o700 })

  const traeRecord: Record<string, unknown> = {
    access_token: cred.accessToken,
    user_id: cred.uid,
    user_name: cred.nickname,
    region: 'CN',
    version: 2,
    login_method: 'trae_personal_browser',
    credential_kind: 'cloud_ide_jwt',
  }
  if (cred.refreshToken.trim() !== '') {
    traeRecord.refresh_token = cred.refreshToken
  }
  if (Number.isFinite(cred.expiresAt) && cred.expiresAt > 0) {
    traeRecord.expires_at = new Date(cred.expiresAt).toISOString()
  }

  const payload = `${JSON.stringify({ auth_mode: 'trae', trae: traeRecord }, null, 2)}\n`
  let unchanged = false
  if (existsSync(authPath)) {
    try {
      unchanged = readFileSync(authPath, 'utf8') === payload
    } catch {
      unchanged = false
    }
  }
  if (!unchanged) {
    const tmp = `${authPath}.${String(process.pid)}.${String(Date.now())}.tmp`
    writeFileSync(tmp, payload, { mode: 0o600 })
    renameSync(tmp, authPath)
  }

  return { traeHome, cliDir, authPath }
}

/**
 * Remove the isolated `$TRAE_HOME` directory for a deleted account.
 * @param configDir - plugin persistent directory.
 * @param accountId - pool account identifier.
 */
export function removeTraeCliHome(configDir: string, accountId: string): void {
  const root = resolve(configDir, 'acp-homes')
  const accountDir = resolve(root, safeAccountSegment(accountId))
  if (!accountDir.startsWith(`${root}/`) && !accountDir.startsWith(`${root}\\`)) return
  rmSync(accountDir, { recursive: true, force: true })
}
