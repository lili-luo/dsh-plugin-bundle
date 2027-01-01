/**
 * TRAE CN SOLO wire endpoints, client fingerprint constants, and header builders.
 * @module dsh-llm-trae/protocol
 */

import { randomUUID } from 'node:crypto'

export const TRAE_AGENT_HOST = 'https://trae-api-cn.mchost.guru'
export const TRAE_UG_HOST = 'https://api.trae.cn'
export const TRAE_OAUTH_HOST = 'https://api.trae.com.cn'
export const TRAE_CONSOLE_HOST = 'https://www.trae.cn'
export const TRAE_WORK_HOST = 'https://work.trae.cn'

export const TRAE_CLIENT_ID = 'en1oxy7wnw8j9n'
export const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
export const TRAE_IDE_VERSION = '0.1.52'
export const TRAE_IDE_VERSION_CODE = '20260811'
export const TRAE_PLUGIN_VERSION = '2.3.73734'
export const TRAE_DEVICE_BRAND = '20Y5A002XX'
export const TRAE_OS_VERSION = 'Windows 10 Pro'

export const TRAE_CLIENT_UA = `Trae/${TRAE_IDE_VERSION}`

/** Priority order of SOLO directory functions accepted by `llm_utils_chat`. */
export const TRAE_DIRECTORY_FUNCTIONS = [
  'solo_work_remote',
  'solo_work_lite',
  'solo_agent_remote',
  'solo_coder',
  'chat_v3',
] as const

export const TRAE_PRICING_FUNCTIONS = 'solo_agent,solo_agent_remote,solo_work_remote,solo_design_remote'

export const EP_CHAT = '/api/agent/v3/llm_utils_chat'
export const EP_MODELS = '/api/ide/v1/get_detail_param'
export const EP_MODELS_PRICING = '/api/remote/v1/models'
export const EP_SESSION_USAGE = '/api/v1/commercial/get_session_usage'
export const EP_AUTHCODE_EXCHANGE = '/trae/api/v3/oauth/ExchangeToken'
export const EP_REFRESH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
export const EP_USER_INFO = '/cloudide/api/v3/trae/GetUserInfo'
export const EP_ENT_USAGE = '/trae/api/v2/pay/web_user_ent_usage'
export const EP_IDE_ENT_USAGE = '/trae/api/v1/pay/ide_user_ent_usage'
export const EP_PAY_STATUS = '/trae/api/v2/pay/ide_user_pay_status'
export const EP_CHECKIN_STATUS = '/trae/api/v2/ug/checkin_credits/status'
export const EP_CHECKIN_CLAIM = '/trae/api/v2/ug/checkin_credits/claim'

/** Minimal credential identity needed to sign TRAE upstream requests. */
export interface TraeHeaderCredential {
  accessToken: string
  uid?: string
  machineId?: string
  deviceId?: string
}

/**
 * Build headers for `trae-api-cn.mchost.guru` (`get_detail_param` and `llm_utils_chat`).
 * @param cred - account credential and device fingerprint.
 * @param options - stream mode and optional request id.
 * @returns HTTP headers map.
 */
export function soloHeaders(
  cred: TraeHeaderCredential,
  options: { stream: boolean; requestId?: string },
): Record<string, string> {
  const requestId = options.requestId ?? randomUUID()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': options.stream ? 'text/event-stream' : 'application/json',
    'User-Agent': TRAE_CLIENT_UA,
    'Authorization': `Cloud-IDE-JWT ${cred.accessToken}`,
    'X-Cloudide-Token': cred.accessToken,
    'X-Ide-Token': cred.accessToken,
    'X-App-Id': TRAE_APP_ID,
    'X-App-Version': 'default',
    'X-Ide-Version': TRAE_IDE_VERSION,
    'X-Ide-Version-Code': TRAE_IDE_VERSION_CODE,
    'X-App-Version-Code': TRAE_IDE_VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Device-Type': 'windows',
    'X-OS-Version': TRAE_OS_VERSION,
    'X-Device-Brand': TRAE_DEVICE_BRAND,
    'Request-Traffic-Type': 'prod',
    'x-request-id': requestId,
    'x-trae-request-id': requestId,
  }
  if (cred.uid !== undefined && cred.uid.length > 0) headers['X-Uid'] = cred.uid
  if (cred.machineId !== undefined && cred.machineId.length > 0) headers['X-Machine-Id'] = cred.machineId
  if (cred.deviceId !== undefined && cred.deviceId.length > 0) headers['x-device-id'] = cred.deviceId
  return headers
}

/**
 * Build headers for `api.trae.cn` UG / billing endpoints.
 * @param cred - account credential and registered device id.
 * @returns HTTP headers map.
 */
export function ugHeaders(cred: TraeHeaderCredential): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': TRAE_CLIENT_UA,
    'Authorization': `Cloud-IDE-JWT ${cred.accessToken}`,
    'X-User-Region': 'CN',
    'x-device-brand': TRAE_DEVICE_BRAND,
    'x-device-type': 'windows',
    'x-os-version': TRAE_OS_VERSION,
    'x-app-version': TRAE_IDE_VERSION,
  }
  if (cred.deviceId !== undefined && cred.deviceId.length > 0) headers['x-device-id'] = cred.deviceId
  return headers
}

/**
 * Build headers for OAuth ExchangeToken / GetUserInfo endpoints.
 * @param accessToken - optional access token for `X-Cloudide-Token`.
 * @returns HTTP headers map.
 */
export function oauthHeaders(accessToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': TRAE_CLIENT_UA,
  }
  if (accessToken !== undefined && accessToken.length > 0) headers['X-Cloudide-Token'] = accessToken
  return headers
}

/**
 * Build headers for `work.trae.cn/api/remote/v1/models` pricing endpoint.
 * @param accessToken - account access token.
 * @returns HTTP headers map.
 */
export function pricingHeaders(accessToken: string): Record<string, string> {
  return {
    'Authorization': `Cloud-IDE-JWT ${accessToken}`,
    'X-Trae-Client-Type': 'web',
    'X-Trae-User-Timezone': 'Asia/Shanghai',
    'X-Preferenced-Language': 'zh-cn',
    'Accept': 'application/json',
    'User-Agent': 'Mozilla/5.0',
    'Referer': `${TRAE_WORK_HOST}/`,
  }
}
