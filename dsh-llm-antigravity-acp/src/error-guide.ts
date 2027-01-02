/**
 * Structured classification and safe Google action-URL extraction for
 * Antigravity CLI (`agy`) login, quota, and Cloud Code PA errors.
 *
 * Keeps raw upstream strings intact for diagnostics while giving both host
 * callers (`completeLogin`, `QuotaReader`, `mapError`) and the settings UI a
 * single reliable taxonomy for account verification, TOS appeals, region
 * blocks, expired auth codes, channel mismatches, license/eligibility denials,
 * and proxy/network failures.
 * @module dsh-llm-antigravity-acp/error-guide
 */

/** Canonical diagnostic category for an Antigravity account or sign-in failure. */
export type AccountErrorKind =
  | 'verification_required'
  | 'tos_violation'
  | 'region_blocked'
  | 'age_restricted'
  | 'license_required'
  | 'ineligible_account'
  | 'channel_incompatible'
  | 'invalid_code'
  | 'auth_expired'
  | 'quota_exhausted'
  | 'proxy_unreachable'
  | 'network_error'
  | 'unknown'

/** Purpose of an extracted Google action URL. */
export type AccountActionUrlKind = 'verify' | 'appeal' | 'help'

/** Structured diagnosis derived from a CLI error, HTTP 403 body, or exception. */
export interface AccountErrorDiagnosis {
  kind: AccountErrorKind
  /** Sanitized HTTPS Google URL the user can open to resolve the issue, when available. */
  actionUrl?: string
  /** Whether `actionUrl` is a verification page, appeal/support page, or help page. */
  actionUrlKind?: AccountActionUrlKind
  /** True when `actionUrl` fell back to a generic Google support entry rather than an upstream direct link. */
  actionUrlIsFallback?: boolean
  /** Secondary learn-more URL when upstream included one separately. */
  learnMoreUrl?: string
  /** Short English diagnostic summary suitable for logs and fallback copy. */
  summary: string
  /** Original raw error text (trimmed). */
  raw: string
}

/** Fallback Google Cloud Support entry used when a TOS suspension omits an explicit appeal link. */
export const GOOGLE_CLOUD_SUPPORT_URL = 'https://console.cloud.google.com/support'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Decode common JSON / HTML escape sequences inside raw error blobs so nested
 * stringified 403 JSON (e.g. `https:\/\/...`, `\u0026`, `\u003d`, `&amp;`)
 * preserves the complete query string during URL extraction.
 * @param raw - raw error text or candidate URL.
 * @returns unescaped text.
 */
function unescapeErrorUrls(raw: string): string {
  return raw
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u003f/gi, '?')
    .replace(/&amp;/gi, '&')
}

/**
 * Trim wrapper punctuation that CLI error messages place around embedded URLs,
 * such as `... (https://accounts.google.com/v3/signin/continue?...&authuser)`.
 * Balanced parentheses inside a URL are preserved; unmatched trailing closing
 * delimiters and sentence punctuation are stripped.
 * @param candidate - raw matched URL substring.
 * @returns cleaned URL string.
 */
export function sanitizeExtractedUrl(candidate: string): string {
  let out = unescapeErrorUrls(candidate).trim()
  for (;;) {
    if (out.length === 0) return ''
    const last = out[out.length - 1]
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{'
      let opens = 0
      let closes = 0
      for (const ch of out) {
        if (ch === open) opens += 1
        else if (ch === last) closes += 1
      }
      if (closes > opens) {
        out = out.slice(0, -1)
        continue
      }
      break
    }
    if (last === '.' || last === ',' || last === ';' || last === '"' || last === "'" || last === '>' || last === '\\') {
      out = out.slice(0, -1)
      continue
    }
    break
  }
  return out
}

/**
 * Validate that a candidate link is an HTTPS Google URL safe to expose in the UI.
 * @param value - candidate URL string.
 * @param options - host filtering flags.
 * @returns true when the URL passes the HTTPS Google host check.
 */
export function isAllowedGoogleUrl(
  value: unknown,
  options?: { excludeSupport?: boolean; allowAntigravity?: boolean },
): value is string {
  if (typeof value !== 'string') return false
  const cleaned = sanitizeExtractedUrl(value)
  if (cleaned.length === 0) return false
  try {
    const parsed = new URL(cleaned)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (options?.excludeSupport === true && host === 'support.google.com') return false
    if (options?.allowAntigravity === true && (host === 'antigravity.google' || host.endsWith('.antigravity.google'))) {
      return true
    }
    return host === 'google.com' || host.endsWith('.google.com')
  } catch {
    return false
  }
}

/**
 * Extract safe HTTPS Google URLs from a raw error string or parsed JSON body.
 * Recognizes `google.rpc.ErrorInfo` metadata (`validation_url`, `appeal_url`,
 * `validation_learn_more_url`), `google.rpc.Help` links, and inline URLs
 * wrapped in parentheses or quotes inside `agy` stderr output.
 * @param body - parsed JSON error payload or raw text.
 * @returns extracted primary verification/appeal URL and optional learn-more URL.
 */
export function extractGoogleErrorUrls(body: unknown): {
  verificationUrl?: string
  appealUrl?: string
  learnMoreUrl?: string
} {
  let verificationUrl: string | undefined
  let appealUrl: string | undefined
  let learnMoreUrl: string | undefined

  const recordCandidate = (raw: unknown, hint?: 'verify' | 'appeal' | 'learn_more'): void => {
    if (typeof raw !== 'string') return
    const cleaned = sanitizeExtractedUrl(raw)
    if (!isAllowedGoogleUrl(cleaned, { allowAntigravity: hint === 'learn_more' })) return
    let host = ''
    try { host = new URL(cleaned).hostname.toLowerCase() } catch { return }
    if (hint === 'learn_more') {
      learnMoreUrl ??= cleaned
      return
    }
    if (hint === 'appeal') {
      appealUrl ??= cleaned
      return
    }
    if (hint === 'verify') {
      if (host !== 'support.google.com') verificationUrl ??= cleaned
      else learnMoreUrl ??= cleaned
      return
    }
    if (host === 'accounts.google.com') {
      verificationUrl ??= cleaned
    } else if (host === 'console.cloud.google.com' || /appeal|suspension|contact/i.test(cleaned)) {
      appealUrl ??= cleaned
    } else if (host === 'support.google.com') {
      learnMoreUrl ??= cleaned
    } else {
      verificationUrl ??= cleaned
    }
  }

  let data: unknown = body
  let text = ''
  if (typeof body === 'string') {
    text = body
    const trimmed = body.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { data = JSON.parse(trimmed) } catch { /* scan text below */ }
    } else {
      const jsonStart = trimmed.indexOf('{')
      if (jsonStart >= 0) {
        try { data = JSON.parse(trimmed.slice(jsonStart)) } catch { /* scan text below */ }
      }
    }
  }

  const record = asRecord(data)
  if (record !== undefined) {
    const error = asRecord(record.error) ?? record
    const rawDetails = Array.isArray(error.details) ? error.details : []
    const details = rawDetails.map(asRecord).filter((d): d is Record<string, unknown> => d !== undefined)
    for (const detail of details) {
      const metadata = asRecord(detail.metadata)
      if (metadata !== undefined) {
        recordCandidate(metadata.validation_url, 'verify')
        recordCandidate(metadata.appeal_url, 'appeal')
        recordCandidate(metadata.validation_learn_more_url, 'learn_more')
      }
      if (Array.isArray(detail.links)) {
        for (const link of detail.links) {
          const item = asRecord(link)
          if (item === undefined) continue
          const desc = String(item.description ?? '')
          if (/verify/i.test(desc)) recordCandidate(item.url, 'verify')
          else if (/appeal|support|contact/i.test(desc)) recordCandidate(item.url, 'appeal')
          else if (/learn more/i.test(desc)) recordCandidate(item.url, 'learn_more')
          else recordCandidate(item.url)
        }
      }
    }
  }

  if (text.length > 0) {
    const normalizedText = unescapeErrorUrls(text)
    const matches = normalizedText.match(/https:\/\/[^\s"'<>\\]+/g) ?? []
    for (const match of matches) {
      recordCandidate(match)
    }
  }

  return {
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
    ...(appealUrl !== undefined ? { appealUrl } : {}),
    ...(learnMoreUrl !== undefined ? { learnMoreUrl } : {}),
  }
}

/**
 * Classify an Antigravity login, quota, or Cloud Code error into a structured
 * diagnosis with a sanitized Google action URL when applicable.
 *
 * Priority follows Antigravity Tools' anti-misclassification hierarchy:
 * `tos_violation` > `verification_required` > `region_blocked` > `age_restricted`
 * > `license_required` > `ineligible_account` > `channel_incompatible`
 * > `invalid_code` > `auth_expired` > `proxy_unreachable` > `network_error`
 * > `quota_exhausted` > `unknown`.
 * @param rawError - raw error object, JSON payload, or stderr string.
 * @returns structured diagnosis.
 */
export function diagnoseAccountError(rawError: unknown): AccountErrorDiagnosis {
  const raw = rawError instanceof Error
    ? rawError.message.trim()
    : typeof rawError === 'string'
      ? rawError.trim()
      : JSON.stringify(rawError ?? '')
  const urls = extractGoogleErrorUrls(rawError)

  if (/\bTOS_VIOLATION(?:_CONTACT_SUPPORT)?\b|\bTERMS_OF_SERVICE_VIOLATION\b|\bPOLICY_VIOLATION\b|\bABUSE_DETECTED\b|\bACCOUNT_SUSPENDED\b|\bACCOUNT_BANNED\b|\bACCOUNT_DISABLED\b|\bUSER_DISABLED\b|violation of (?:the )?terms of service|service has been disabled in this account|account (?:has been |is )?(?:banned|suspended|disabled)/i.test(raw)) {
    const directUrl = urls.appealUrl ?? urls.learnMoreUrl
    const actionUrl = directUrl ?? GOOGLE_CLOUD_SUPPORT_URL
    return {
      kind: 'tos_violation',
      actionUrl,
      actionUrlKind: 'appeal',
      ...(directUrl === undefined ? { actionUrlIsFallback: true } : {}),
      ...(urls.learnMoreUrl !== undefined && urls.learnMoreUrl !== actionUrl ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'This account has been suspended or disabled by Google for a Terms of Service violation.',
      raw,
    }
  }

  if (/\bVALIDATION_REQUIRED\b|account verification is required|verify your account|further action is required/i.test(raw)) {
    const actionUrl = urls.verificationUrl
    return {
      kind: 'verification_required',
      ...(actionUrl !== undefined ? { actionUrl, actionUrlKind: 'verify' as const } : {}),
      ...(urls.learnMoreUrl !== undefined ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'Google requires account verification before this Antigravity plan can be used.',
      raw,
    }
  }

  if (/\bUNSUPPORTED_LOCATION\b|\bLOCATION_NOT_ELIGIBLE\b|\bRESTRICTED_NETWORK\b|not (?:currently )?available in your location|region unsupported|location is not supported|location is not eligible/i.test(raw)) {
    return {
      kind: 'region_blocked',
      ...(urls.learnMoreUrl !== undefined ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'Antigravity is not available in the current proxy or network region.',
      raw,
    }
  }

  if (/\bRESTRICTED_AGE\b|verify your age|age verification|age requirement/i.test(raw)) {
    const actionUrl = urls.verificationUrl ?? urls.learnMoreUrl
    return {
      kind: 'age_restricted',
      ...(actionUrl !== undefined ? { actionUrl, actionUrlKind: urls.verificationUrl !== undefined ? 'verify' as const : 'help' as const } : {}),
      ...(urls.learnMoreUrl !== undefined && urls.learnMoreUrl !== actionUrl ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'Google requires age verification before this account can use Antigravity.',
      raw,
    }
  }

  if (/\bSUBSCRIPTION_REQUIRED\b|\bGEMINI_ENTERPRISE_LICENSE_REQUIRED\b|you do not have a valid license of this product/i.test(raw)) {
    return {
      kind: 'license_required',
      ...(urls.learnMoreUrl !== undefined ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'This account does not have an active Antigravity license.',
      raw,
    }
  }

  if (/\bINELIGIBLE_ACCOUNT\b|\bACCOUNT_NOT_ELIGIBLE_FOR_FREE_TIER\b|\bUSER_PROJECT_DENIED\b|\bDASHER_USER\b|\bRESTRICTED_DASHER_USER\b|\bNON_USER_ACCOUNT\b|\bBYOID_USER\b|account ineligible|not eligible for|no available plan|select another available plan/i.test(raw)) {
    const actionUrl = urls.verificationUrl ?? urls.learnMoreUrl
    return {
      kind: 'ineligible_account',
      ...(actionUrl !== undefined ? { actionUrl, actionUrlKind: urls.verificationUrl !== undefined ? 'verify' as const : 'help' as const } : {}),
      ...(urls.learnMoreUrl !== undefined && urls.learnMoreUrl !== actionUrl ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'This Google account is not eligible for the selected Antigravity plan.',
      raw,
    }
  }

  if (/\bunauthorized_client\b|\binvalid_client\b|\bGOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT\b|\bUNSUPPORTED_CLIENT\b|\bPLAN_SCOPES_REFUSED\b|\binvalid_scope\b|insufficient authentication scopes/i.test(raw)) {
    return {
      kind: 'channel_incompatible',
      ...(urls.learnMoreUrl !== undefined ? { learnMoreUrl: urls.learnMoreUrl } : {}),
      summary: 'The OAuth client channel or granted scopes were rejected by Google.',
      raw,
    }
  }

  if (/\binvalid_grant\b|malformed auth code|invalid or missing state parameter|oauth state mismatch|token exchange failed|failed to exchange code for token|oauth callback error|no sign-in is pending|(?:auth(?:orization)?\s+code|\bcode\s+(?:is|was|has)\b)[^\n]{0,30}(?:expired|already(?:\s+been)?\s+used|invalid)|bad request/i.test(raw)) {
    return {
      kind: 'invalid_code',
      summary: 'The authorization code is invalid, already used, or expired.',
      raw,
    }
  }

  if (/\bUNAUTHENTICATED\b|invalid authentication credentials|token.*(?:expired|revoked)|not logged into antigravity|account is not signed in|silent auth failed|triggering interactive oauth|please sign in to view account usage/i.test(raw)) {
    return {
      kind: 'auth_expired',
      summary: 'This account credential is missing, expired, or revoked and needs a fresh sign-in.',
      raw,
    }
  }

  if (/proxyconnect|could(?:n't| not) connect to (?:proxy|server)|failed to connect to .* port|ECONNREFUSED|proxy.*unreachable/i.test(raw)) {
    return {
      kind: 'proxy_unreachable',
      summary: 'The configured proxy could not be reached.',
      raw,
    }
  }

  if (/ETIMEDOUT|ENOTFOUND|ECONNRESET|connection reset|dial tcp|tls:|x509:|unexpected eof|did not finish within|returned no sign-in url|timed out|network error/i.test(raw)) {
    return {
      kind: 'network_error',
      summary: 'Network request to Google timed out or failed.',
      raw,
    }
  }

  if (/\bRESOURCE_EXHAUSTED\b|\bINSUFFICIENT_G1_CREDITS_BALANCE\b|\bGEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED\b|\bBILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED\b|exhausted your capacity|quota (?:reached|exceeded)|rate.?limit|too many requests|\bHTTP 429\b|\(code 429\)/i.test(raw)) {
    return {
      kind: 'quota_exhausted',
      summary: 'Model quota or capacity is temporarily exhausted (HTTP 429).',
      raw,
    }
  }

  const fallbackUrl = urls.verificationUrl ?? urls.appealUrl ?? urls.learnMoreUrl
  return {
    kind: 'unknown',
    ...(fallbackUrl !== undefined ? {
      actionUrl: fallbackUrl,
      actionUrlKind: urls.verificationUrl !== undefined ? 'verify' as const : urls.appealUrl !== undefined ? 'appeal' as const : 'help' as const,
    } : {}),
    ...(urls.learnMoreUrl !== undefined && urls.learnMoreUrl !== fallbackUrl ? { learnMoreUrl: urls.learnMoreUrl } : {}),
    summary: raw || 'Antigravity sign-in or request failed.',
    raw,
  }
}
