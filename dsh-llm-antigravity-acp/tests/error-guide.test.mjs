// Unit and runtime tests for structured Antigravity account/login error diagnosis,
// parenthesized Google URL extraction, CLI quota verification detection,
// completeLogin diagnostic fields, and Cloud Code ineligibleTiers + onboardUser recovery.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { parseVerificationRequired } from '../lib/cloudcode.js'
import {
  diagnoseAccountError,
  extractGoogleErrorUrls,
  GOOGLE_CLOUD_SUPPORT_URL,
  isAllowedGoogleUrl,
  sanitizeExtractedUrl,
} from '../lib/error-guide.js'
import { QuotaReader } from '../lib/quota.js'
import { AntigravityRuntime, mapError } from '../lib/runtime.js'

const SCREENSHOT_URL = 'https://accounts.google.com/v3/signin/continue?plt=AKgnsbuoOjR4gnY_R_qXJmOBV5iwz12ILeW-43Kb-ekj3IsU4K0qJZli-3mgEeF9G8RJTuqyKJIP8nD2b6KM6m3-KkuiwoonrvgkkgOmShyL5HNW9O7LrPFMBIrWSA1D97-5P_n5nebO&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser'
const SCREENSHOT_STDERR = `Error: Account verification is required for your personal Antigravity plan. Verify your account to continue.Alternatively, select another available plan, or try signing in with a different personal Google account. (${SCREENSHOT_URL})`

function makeFakeLoginChild({ urlLine, exitCode = 1, stderrText = '', stdoutAfterCode = '' }) {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  let resolveExited
  const exited = new Promise((resolve) => { resolveExited = resolve })
  stdin.on('data', () => {
    if (stdoutAfterCode) stdout.write(stdoutAfterCode)
    if (stderrText) stderr.write(stderrText)
    stdout.end()
    stderr.end()
    resolveExited({ code: exitCode, signal: null })
  })
  if (urlLine) {
    queueMicrotask(() => { stdout.write(`${urlLine}\n`) })
  }
  return {
    stdout,
    stderr,
    stdin,
    exited,
    stderrTail: () => stderrText,
    terminate: () => {
      stdout.end()
      stderr.end()
      resolveExited({ code: null, signal: 'SIGTERM' })
    },
  }
}

test('sanitizeExtractedUrl and isAllowedGoogleUrl strip wrapper parens and reject non-Google phishing links', () => {
  assert.equal(sanitizeExtractedUrl(`(${SCREENSHOT_URL})`.slice(1)), SCREENSHOT_URL)
  assert.equal(sanitizeExtractedUrl(`${SCREENSHOT_URL}).`), SCREENSHOT_URL)
  assert.equal(sanitizeExtractedUrl('https://accounts.google.com/path(1)'), 'https://accounts.google.com/path(1)')
  assert.equal(sanitizeExtractedUrl('https://accounts.google.com/path(1))'), 'https://accounts.google.com/path(1)')

  assert.equal(isAllowedGoogleUrl(SCREENSHOT_URL, { excludeSupport: true }), true)
  assert.equal(isAllowedGoogleUrl('https://support.google.com/accounts?p=al_alert', { excludeSupport: true }), false)
  assert.equal(isAllowedGoogleUrl('https://support.google.com/accounts?p=al_alert', { excludeSupport: false }), true)
  assert.equal(isAllowedGoogleUrl('https://evil.example.com/phish'), false)
  assert.equal(isAllowedGoogleUrl('https://accounts.google.com@evil.example.com/phish'), false)
  assert.equal(isAllowedGoogleUrl('http://accounts.google.com/insecure'), false)
})

test('diagnoseAccountError and parseVerificationRequired handle exact parenthesized agy verification stderr', () => {
  const raw = `agy exited with code 1 ${SCREENSHOT_STDERR}`
  const diag = diagnoseAccountError(raw)
  assert.equal(diag.kind, 'verification_required')
  assert.equal(diag.actionUrl, SCREENSHOT_URL)
  assert.equal(diag.actionUrlKind, 'verify')
  assert.equal(diag.actionUrl?.endsWith(')'), false)

  const parsed = parseVerificationRequired(raw)
  assert.deepEqual(parsed, {
    message: 'Verify your account to continue.',
    verificationUrl: SCREENSHOT_URL,
  })

  const mapped = mapError(new Error(raw))
  assert.equal(mapped.code, 'AUTH')
  assert.match(mapped.message, /Settings → Antigravity/)
  assert.match(mapped.message, /Verify/)
})

test('diagnoseAccountError classifies TOS, region, invalid code, channel mismatch, license, ineligible, age, proxy, and network errors', () => {
  const tosWithUrl = diagnoseAccountError(
    'This service has been disabled in this account for a violation of the Terms of Service. (https://support.google.com/code/contact/appeal)',
  )
  assert.equal(tosWithUrl.kind, 'tos_violation')
  assert.equal(tosWithUrl.actionUrl, 'https://support.google.com/code/contact/appeal')
  assert.equal(tosWithUrl.actionUrlKind, 'appeal')

  const tosFallback = diagnoseAccountError('403 PERMISSION_DENIED TOS_VIOLATION')
  assert.equal(tosFallback.kind, 'tos_violation')
  assert.equal(tosFallback.actionUrl, GOOGLE_CLOUD_SUPPORT_URL)
  assert.equal(tosFallback.actionUrlIsFallback, true)

  const tosContact = diagnoseAccountError('403 PERMISSION_DENIED TOS_VIOLATION_CONTACT_SUPPORT (verify appeal status)')
  assert.equal(tosContact.kind, 'tos_violation', 'TOS ban takes priority over any verify wording')

  const escapedJsonUrl = extractGoogleErrorUrls(
    '{"error":"{\\"validation_url\\":\\"https:\\/\\/accounts.google.com\\/v3\\/signin\\/continue?plt=ESC\\u0026sarp=1&amp;authuser\\",\\"validation_learn_more_url\\":\\"https:\\/\\/support.google.com\\/accounts?p=al_alert\\"}"}',
  )
  assert.equal(escapedJsonUrl.verificationUrl, 'https://accounts.google.com/v3/signin/continue?plt=ESC&sarp=1&authuser')
  assert.equal(escapedJsonUrl.learnMoreUrl, 'https://support.google.com/accounts?p=al_alert')

  assert.equal(
    diagnoseAccountError('403 PERMISSION_DENIED: further action is required on this account').kind,
    'verification_required',
  )
  assert.equal(
    diagnoseAccountError('UNAUTHENTICATED (code 401): Request had invalid authentication credentials.').kind,
    'auth_expired',
  )
  assert.equal(
    diagnoseAccountError('Print mode: silent auth failed; triggering interactive OAuth').kind,
    'auth_expired',
  )
  assert.equal(
    diagnoseAccountError('Request had insufficient authentication scopes.').kind,
    'channel_incompatible',
  )
  assert.equal(
    diagnoseAccountError('RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.').kind,
    'quota_exhausted',
  )
  assert.equal(
    diagnoseAccountError('GEMINI_ENTERPRISE_LICENSE_REQUIRED').kind,
    'license_required',
  )
  assert.equal(
    diagnoseAccountError('ACCOUNT_NOT_ELIGIBLE_FOR_FREE_TIER').kind,
    'ineligible_account',
  )
  assert.equal(
    diagnoseAccountError('403 UNSUPPORTED_LOCATION: not currently available in your location').kind,
    'region_blocked',
  )
  assert.equal(
    diagnoseAccountError('agy exited with code 1 Error: oauth2: "invalid_grant" "Bad Request"').kind,
    'invalid_code',
  )
  assert.equal(
    diagnoseAccountError('No sign-in is pending for this account.').kind,
    'invalid_code',
  )
  assert.equal(
    diagnoseAccountError('Error: oauth2: "unauthorized_client" "Unauthorized"').kind,
    'channel_incompatible',
  )
  assert.equal(
    diagnoseAccountError('GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT').kind,
    'channel_incompatible',
  )
  assert.equal(
    diagnoseAccountError('SUBSCRIPTION_REQUIRED: you do not have a valid license of this product').kind,
    'license_required',
  )
  assert.equal(
    diagnoseAccountError('Error: Account ineligible: DASHER_USER').kind,
    'ineligible_account',
  )
  assert.equal(
    diagnoseAccountError('Error: RESTRICTED_AGE: verify your age to continue').kind,
    'age_restricted',
  )
  assert.equal(
    diagnoseAccountError('Post https://oauth2.googleapis.com/token: proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused (ECONNREFUSED)').kind,
    'proxy_unreachable',
  )
  assert.equal(
    diagnoseAccountError('The sign-in did not finish within 120 seconds.').kind,
    'network_error',
  )

  const urls = extractGoogleErrorUrls(JSON.stringify({
    error: {
      code: 403,
      message: 'Verify your account to continue.',
      details: [{
        reason: 'VALIDATION_REQUIRED',
        metadata: {
          validation_url: SCREENSHOT_URL,
          validation_learn_more_url: 'https://support.google.com/accounts?p=al_alert',
        },
      }],
    },
  }))
  assert.equal(urls.verificationUrl, SCREENSHOT_URL)
  assert.equal(urls.learnMoreUrl, 'https://support.google.com/accounts?p=al_alert')
})

test('QuotaReader CLI mode recognizes verification error with parenthesized Google URL', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cli-verify-quota-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const homeDir = join(root, 'home')
  const geminiDir = join(root, 'gemini')
  const appDir = join(geminiDir, 'agy')
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli')
  mkdirSync(cliDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })
  writeFileSync(join(cliDir, 'antigravity-oauth-token'), JSON.stringify({
    id_token_email: 'verify-cli@example.test',
    token: { access_token: 'tok-cli' },
  }))
  const layout = {
    id: 'acc-cli-verify',
    label: 'CLI Verify',
    system: false,
    root,
    declaredHome: '',
    homeDir,
    geminiDir,
    appDir,
    workspace: join(root, 'ws'),
    logFile: join(root, 'acp.log'),
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
    contextWindow: 0,
    visibleModels: [],
    priority: 1,
    weight: 1,
    enabled: true,
  }
  const reader = new QuotaReader(
    () => '/usr/bin/agy',
    async () => ({ code: 1, stdout: '', stderr: SCREENSHOT_STDERR }),
    60_000,
    undefined,
    () => 'cli',
    () => '1.6.3',
  )
  const snap = await reader.readFor(layout.id, layout.env, true, layout)
  assert.equal(snap.status, 'error')
  assert.equal(snap.verificationRequired, true)
  assert.equal(snap.verificationUrl, SCREENSHOT_URL)
})

test('AntigravityRuntime.completeLogin returns structured errorKind, sanitized actionUrl, and ticketExpired on stderr or stdout failures', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-complete-login-diag-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pluginHomeDir = join(root, 'plugin-home')
  const fakeBin = join(root, 'fake-agy')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)

  let nextChildSpec = {
    urlLine: 'https://accounts.google.com/o/oauth2/auth?client_id=884',
    exitCode: 1,
    stderrText: SCREENSHOT_STDERR,
  }
  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeBin,
      home: pluginHomeDir,
      quotaSource: 'cli',
      accounts: [{ id: 'acc-1', displayName: 'New Account', home: '', enabled: true, env: {}, contextWindow: 0, system: false, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(root, 'missing.py'),
      maxLiveSessions: 16,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 80,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      warmup: false,
      quotaTtlMs: 60_000,
      engineMode: 'bridge',
    },
    log: { info: () => {}, warn: () => {} },
    onModelsChanged: () => {},
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    runCommand: async (argv) => {
      if (argv[1] === '--version') return { code: 0, stdout: 'Antigravity CLI 1.6.3\n', stderr: '' }
      if (argv[0] === 'security' && (argv[1] === 'create-keychain' || argv[1] === 'unlock-keychain' || argv[1] === 'set-keychain-settings')) {
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    },
    spawnAcp: () => makeFakeLoginChild(nextChildSpec),
  })
  t.after(() => runtime.dispose())

  // 1. Account verification required on stderr (exact screenshot format)
  await runtime.beginLogin('acc-1', 'unified')
  const verifyResult = await runtime.completeLogin('acc-1', '4/0Abco6Test')
  assert.equal(verifyResult.ok, false)
  assert.equal(verifyResult.errorKind, 'verification_required')
  assert.equal(verifyResult.actionUrl, SCREENSHOT_URL)
  assert.equal(verifyResult.ticketExpired, true)
  assert.match(verifyResult.error ?? '', /agy exited with code 1/)

  // 2. Submitting again after process exited reports invalid_code + ticketExpired
  const staleResult = await runtime.completeLogin('acc-1', '4/0Abco6Test')
  assert.equal(staleResult.ok, false)
  assert.equal(staleResult.errorKind, 'invalid_code')
  assert.equal(staleResult.ticketExpired, true)

  // 3. Error written to stdout instead of stderr is still captured & diagnosed,
  // even when stderr contains a benign GeminiDir warning.
  nextChildSpec = {
    urlLine: 'https://accounts.google.com/o/oauth2/auth?client_id=884',
    exitCode: 1,
    stderrText: 'Failed to resolve GeminiDir ".gemini": path is not absolute, falling back to default\n',
    stdoutAfterCode: `${SCREENSHOT_STDERR}\n`,
  }
  await runtime.beginLogin('acc-1', 'unified')
  const mixedResult = await runtime.completeLogin('acc-1', '4/0MixedStream')
  assert.equal(mixedResult.ok, false)
  assert.equal(mixedResult.errorKind, 'verification_required')
  assert.equal(mixedResult.actionUrl, SCREENSHOT_URL)
  assert.equal(mixedResult.ticketExpired, true)
  assert.equal(runtime.accounts().find(a => a.id === 'acc-1')?.verificationRequired, undefined)

  // 4. Plain stdout invalid_grant error is diagnosed cleanly
  nextChildSpec = {
    urlLine: 'https://accounts.google.com/o/oauth2/auth?client_id=884',
    exitCode: 1,
    stderrText: '',
    stdoutAfterCode: 'Error: oauth2: "invalid_grant" "Bad Request"\n',
  }
  await runtime.beginLogin('acc-1', 'unified')
  const stdoutResult = await runtime.completeLogin('acc-1', '4/0ExpiredCode')
  assert.equal(stdoutResult.ok, false)
  assert.equal(stdoutResult.errorKind, 'invalid_code')
  assert.equal(stdoutResult.ticketExpired, true)
  assert.match(stdoutResult.error ?? '', /invalid_grant/)
})

test('Cloud Code quota recheck surfaces HTTP 200 ineligibleTiers VALIDATION_REQUIRED and auto-onboards after verification clears', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-recheck-onboard-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pluginHomeDir = join(root, 'plugin-home')
  const fakeBin = join(root, 'fake-agy')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)

  const accRoot = join(pluginHomeDir, 'accounts', 'acc-onboard')
  const cliDir = join(accRoot, 'home', '.gemini', 'antigravity-cli')
  mkdirSync(cliDir, { recursive: true })
  writeFileSync(join(cliDir, 'antigravity-oauth-token-unified'), JSON.stringify({
    id_token_email: 'verify-onboard@example.test',
    unified: true,
    token: { access_token: 'tok-onboard', refresh_token: 'ref-onboard', expiry: new Date(Date.now() + 3_600_000).toISOString() },
  }))
  writeFileSync(join(cliDir, 'antigravity-oauth-token-unified-session'), '')

  let verified = false
  let onboardCalls = 0
  const cloudCodeTransport = async (url, _headers, body) => {
    if (url.endsWith('/v1internal:loadCodeAssist')) {
      if (!verified) {
        return {
          status: 200,
          body: {
            ineligibleTiers: [{
              reasonCode: 'VALIDATION_REQUIRED',
              reasonMessage: 'Verify your account to continue.',
              validationUrl: SCREENSHOT_URL,
            }],
          },
        }
      }
      if (onboardCalls === 0) {
        return {
          status: 200,
          body: {
            allowedTiers: [{ id: 'free-tier', isDefault: true }],
          },
        }
      }
      return {
        status: 200,
        body: {
          cloudaicompanionProject: 'aicode-consumers',
          paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          currentTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        },
      }
    }
    if (url.endsWith('/v1internal:onboardUser')) {
      onboardCalls += 1
      return {
        status: 200,
        body: { done: true, response: { cloudaicompanionProject: { id: 'aicode-consumers' } } },
      }
    }
    if (url.endsWith('/v1internal:retrieveUserQuotaSummary')) {
      return {
        status: 200,
        body: {
          quotaGroups: [{
            displayName: 'Gemini Models',
            buckets: [{ id: 'gemini-weekly', remainingFraction: 1, resetTime: new Date(Date.now() + 86_400_000).toISOString() }],
          }],
        },
      }
    }
    if (url.endsWith('/v1internal:fetchAvailableModels')) {
      return {
        status: 200,
        body: {
          models: {
            'gemini-4-neon': { displayName: 'Gemini Neon', maxTokens: 1_000_000 },
          },
        },
      }
    }
    return { status: 404, body: { error: `unexpected ${url} ${body}` } }
  }

  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeBin,
      home: pluginHomeDir,
      quotaSource: 'cloudcode',
      accounts: [{
        id: 'acc-onboard',
        displayName: 'Onboard Account',
        home: '',
        enabled: true,
        env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
        contextWindow: 0,
        system: false,
        visibleModels: [],
        priority: 1,
        weight: 1,
      }],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(root, 'missing.py'),
      maxLiveSessions: 16,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 80,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      warmup: false,
      quotaTtlMs: 60_000,
      engineMode: 'bridge',
    },
    log: { info: () => {}, warn: () => {} },
    onModelsChanged: () => {},
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    cloudCodeTransport,
    runCommand: async (argv) => {
      if (argv[1] === '--version') return { code: 0, stdout: 'Antigravity CLI 1.6.7\n', stderr: '' }
      return { code: 1, stdout: '', stderr: '' }
    },
    spawnAcp: () => { throw new Error('quota recheck must not spawn agy acp') },
  })
  t.after(() => runtime.dispose())

  // 1. Before browser verification completes, recheck flags verificationRequired with sanitized URL.
  const blocked = await runtime.quotaFor('acc-onboard', true, { recheck: true })
  assert.equal(blocked.status, 'error')
  assert.equal(blocked.verificationRequired, true)
  assert.equal(blocked.verificationUrl, SCREENSHOT_URL)
  assert.equal(runtime.accounts().find(a => a.id === 'acc-onboard')?.verificationRequired, true)

  // 2. After browser verification completes, recheck auto-onboards and clears verificationRequired.
  verified = true
  const recovered = await runtime.quotaFor('acc-onboard', true, { recheck: true })
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.subscriptionTier, 'PRO')
  assert.equal(onboardCalls, 1)

  const readyRow = runtime.accounts().find(a => a.id === 'acc-onboard')
  assert.equal(readyRow?.email, 'verify-onboard@example.test')
  assert.equal(readyRow?.verificationRequired, undefined)
  assert.equal(readyRow?.subscriptionTier, 'PRO')
})
