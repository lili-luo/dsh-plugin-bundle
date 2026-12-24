/**
 * Qoder daily 100 Credits check-in service (CN and international sites).
 *
 * Protocol references are public community implementations and contract
 * descriptions (L0NE-6/Qoder-Daily, iicookies/auto-checkin, simonsmh/pi-provider-qoder,
 * tuxinlab/credit-checkin contracts). This module is an independent implementation.
 * The community protocol is not an official public API: in particular
 * `Cosy-ClientType: 10` (campaign query / claim) and `Cosy-ClientType: 5`
 * (PAT job-token exchange) are community-observed values and should carry a
 * UI risk notice.
 *
 * Security invariants:
 * - Only fixed official origins (`openapi.qoder.com.cn` / `openapi.qoder.sh`).
 * - Credentials are imported explicitly by the user (`setCredential` or account PAT).
 * - Never decrypt `.auth`, read login cookies/keychains, or generate/fake machine ids.
 * - Only allowlisted `Cosy-*` machine headers from user input are ever forwarded.
 * - Strict JSON parsing only (never eval or execute script), 20s per-request timeout,
 *   `redirect: 'error'`, bounded response bodies, fail-closed unknown responses.
 * - Never log or surface tokens or header values in result/status messages.
 * - `checkin-credentials.json` and `checkin-state.json` are mode 0600 and written
 *   atomically via write+rename.
 * - No background timers are created: integration calls `tick()` (e.g. every 60s).
 *
 * @module dsh-llm-qoder-acp/checkin
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const DEFAULT_CONFIG = { enabled: false, time: '10:05' };
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const WINDOW_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9_]{1,48}$/;
const CHECKIN_STATES = new Set([
    'success',
    'already',
    'inactive',
    'auth_required',
    'device_required',
    'rate_limited',
    'error',
]);
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_OPEN_HOUR = 10;
const DEFAULT_TIME_MINUTES = 10 * 60 + 5;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_STATE_FILE_BYTES = 512 * 1024;
const MAX_CREDENTIAL_FILE_BYTES = 256 * 1024;
const MAX_TOKEN_LENGTH = 8192;
const MAX_HEADER_VALUE_LENGTH = 2048;
const MAX_HISTORY_RUNS = 20;
const MAX_LEDGER_ENTRIES = 200;
const MAX_FAILURE_RETRIES = 3;
const FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
const CREDENTIALS_FILE = 'checkin-credentials.json';
const STATE_FILE = 'checkin-state.json';
/** Fixed allowlist of machine headers forwarded from user-imported headers. */
export const MACHINE_HEADER_ALLOWLIST = [
    'Cosy-MachineId',
    'Cosy-MachineToken',
    'Cosy-MachineCode',
    'Cosy-MachineType',
    'Cosy-MachineOS',
    'Cosy-MachineHostname',
    'Cosy-Version',
    'Cosy-ClientType',
];
/** Machine headers required for `hasDevice` (UI diagnostics / empty-list fallback). */
export const REQUIRED_DEVICE_HEADERS = [
    'Cosy-MachineId',
    'Cosy-MachineToken',
    'Cosy-MachineCode',
    'Cosy-MachineType',
    'Cosy-MachineOS',
    'Cosy-MachineHostname',
    'Cosy-Version',
];
const CANONICAL_HEADER_NAMES = new Map(MACHINE_HEADER_ALLOWLIST.map(name => [name.toLowerCase(), name]));
const AUTH_FAILURE_CODES = new Set([
    'TOKEN_EXPIRE',
    'TOKEN_INVALID',
    'UNAUTHORIZED',
    'INVALID_TOKEN',
]);
/** Fixed official API origins; never configurable by arbitrary URLs. */
export function checkinBaseUrl(site) {
    return site === 'intl' ? 'https://openapi.qoder.sh' : 'https://openapi.qoder.com.cn';
}
function asRecord(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    return value;
}
function firstString(...values) {
    for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '')
            return value.trim();
    }
    return undefined;
}
function safeErrorCode(body) {
    if (!body)
        return '';
    const nested = asRecord(body.data);
    const candidates = [
        body.failureCode,
        body.errorCode,
        body.code,
        nested?.failureCode,
        nested?.errorCode,
        nested?.code,
    ];
    for (const value of candidates) {
        if (typeof value === 'string' && SAFE_CODE_RE.test(value) && !/^\d+$/.test(value)) {
            return ` (${value})`;
        }
    }
    return '';
}
const NUMERIC_AUTH_FAILURE_CODES = new Set([
    '105',
    '1001',
    '10019901001',
]);
function hasAuthFailureCode(body) {
    if (!body)
        return false;
    const nested = asRecord(body.data);
    const values = [
        body.code,
        body.Code,
        body.errorCode,
        body.failureCode,
        nested?.code,
        nested?.Code,
        nested?.errorCode,
        nested?.failureCode,
    ];
    return values.some(v => {
        if (typeof v === 'string') {
            const text = v.trim();
            return AUTH_FAILURE_CODES.has(text.toUpperCase()) || NUMERIC_AUTH_FAILURE_CODES.has(text);
        }
        if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)) {
            return NUMERIC_AUTH_FAILURE_CODES.has(String(v));
        }
        return false;
    });
}
/**
 * Strictly normalize persisted/config callback config. Only real booleans and
 * exact `HH:MM` (00:00–23:59) strings are accepted; otherwise default false / 10:05.
 */
export function normalizeCheckinConfig(value) {
    const obj = asRecord(value);
    if (!obj)
        return { ...DEFAULT_CONFIG };
    return {
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_CONFIG.enabled,
        time: typeof obj.time === 'string' && TIME_RE.test(obj.time) ? obj.time : DEFAULT_CONFIG.time,
    };
}
function parseTimeMinutes(time) {
    if (!TIME_RE.test(time))
        return DEFAULT_TIME_MINUTES;
    const hh = Number(time.slice(0, 2));
    const mm = Number(time.slice(3, 5));
    return hh * 60 + mm;
}
function pad2(value) {
    return value < 10 ? `0${value}` : String(value);
}
/**
 * Compute the active UTC+8 10:00 window for a timestamp. Times between 00:00 and
 * 09:59:59 UTC+8 belong to the previous calendar date's 10:00 window.
 */
export function checkinWindowFor(nowMs, time = DEFAULT_CONFIG.time) {
    const shifted = new Date(nowMs + UTC8_OFFSET_MS);
    const minutesUtc8 = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
    const openMinutes = WINDOW_OPEN_HOUR * 60;
    let y = shifted.getUTCFullYear();
    let m = shifted.getUTCMonth();
    let d = shifted.getUTCDate();
    if (minutesUtc8 < openMinutes) {
        const prev = new Date(Date.UTC(y, m, d - 1, 0, 0, 0, 0));
        y = prev.getUTCFullYear();
        m = prev.getUTCMonth();
        d = prev.getUTCDate();
    }
    const window = `${y}-${pad2(m + 1)}-${pad2(d)}`;
    // 10:00 UTC+8 is 02:00 UTC on the window date.
    const startMs = Date.UTC(y, m, d, WINDOW_OPEN_HOUR - 8, 0, 0, 0);
    const endMs = startMs + DAY_MS;
    // Automatic runs never fire before the 10:00 (UTC+8) window opens, even if a
    // configured HH:MM string is earlier than 10:00.
    const scheduledMs = Math.max(startMs, startMs + (parseTimeMinutes(time) - openMinutes) * 60_000);
    return { window, startMs, endMs, scheduledMs };
}
/** True between 00:00 and 09:59:59 UTC+8 (previous reward instance not refreshed). */
export function isBeforeCheckinOpenUtc8(nowMs) {
    return new Date(nowMs + UTC8_OFFSET_MS).getUTCHours() < WINDOW_OPEN_HOUR;
}
/** Next automatic run timestamp (never before the 10:00 UTC+8 window open). */
export function nextScheduledRunMs(nowMs, time) {
    const win = checkinWindowFor(nowMs, time);
    return nowMs < win.scheduledMs ? win.scheduledMs : win.scheduledMs + DAY_MS;
}
/**
 * Parse campaign timestamps from seconds, milliseconds, numeric strings or ISO
 * strings. Naive ISO strings without a zone suffix are interpreted as UTC+8.
 */
export function parseCampaignTimeMs(value) {
    if (typeof value === 'boolean' || value === null || value === undefined)
        return undefined;
    let num;
    if (typeof value === 'number') {
        num = value;
    }
    else if (typeof value === 'string') {
        const text = value.trim();
        if (!text)
            return undefined;
        if (/^-?\d+(?:\.\d+)?$/.test(text)) {
            num = Number(text);
        }
        else {
            const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
            const ms = Date.parse(hasZone ? text : `${text}+08:00`);
            return Number.isFinite(ms) && ms > 0 ? ms : undefined;
        }
    }
    else {
        return undefined;
    }
    if (!Number.isFinite(num) || num <= 0)
        return undefined;
    return num < 100_000_000_000 ? Math.round(num * 1000) : Math.round(num);
}
function collectCampaignTitle(row) {
    const parts = [];
    for (const key of ['title', 'name', 'campaignName']) {
        const value = row[key];
        if (typeof value === 'string')
            parts.push(value);
    }
    const placements = row.placements;
    if (Array.isArray(placements)) {
        for (const item of placements) {
            const rec = asRecord(item);
            const content = rec ? asRecord(rec.content) : undefined;
            if (!content)
                continue;
            if (typeof content.title === 'string')
                parts.push(content.title);
            for (const locale of Object.values(content)) {
                const locRec = asRecord(locale);
                if (locRec && typeof locRec.title === 'string')
                    parts.push(locRec.title);
            }
        }
    }
    return parts.join(' ').toLowerCase();
}
function isLimitedModelScope(benefit) {
    const scope = benefit.modelScope;
    if (scope === undefined || scope === null)
        return false;
    const scopeRec = asRecord(scope);
    if (!scopeRec)
        return true;
    if (Object.keys(scopeRec).length === 0)
        return false;
    const series = asRecord(scopeRec.modelSeries);
    if (series && series.key === 'ALL_MODELS')
        return false;
    return true;
}
/**
 * Pure daily 100 Credits identity check (independent of `claimStatus`).
 * Strict `CLAIM_BENEFIT` + `CREDITS` + `amount === 100`, excludes restricted
 * model scopes and `sonus`/`sota` promos, and requires a daily title marker or
 * the `100 credits + 30-day validity + <=24h window` structural signature.
 */
export function isDailyCreditCampaign(row) {
    const rec = asRecord(row);
    if (!rec || rec.actionType !== 'CLAIM_BENEFIT')
        return false;
    const benefit = asRecord(rec.benefit);
    if (!benefit || benefit.kind !== 'CREDITS' || benefit.amount !== 100)
        return false;
    if (typeof rec.campaignId !== 'string' || rec.campaignId.trim() === '' || rec.campaignId.length > 512) {
        return false;
    }
    if (isLimitedModelScope(benefit))
        return false;
    const title = collectCampaignTitle(rec);
    if (title.includes('sonus') || title.includes('sota'))
        return false;
    for (const key of ['startAt', 'endAt']) {
        if (rec[key] !== undefined && rec[key] !== null && parseCampaignTimeMs(rec[key]) === undefined) {
            return false;
        }
    }
    if (['每日', '每天', 'daily', 'every day'].some(word => title.includes(word)))
        return true;
    const startMs = rec.startAt !== undefined && rec.startAt !== null ? parseCampaignTimeMs(rec.startAt) : undefined;
    const endMs = rec.endAt !== undefined && rec.endAt !== null ? parseCampaignTimeMs(rec.endAt) : undefined;
    const validity = asRecord(benefit.validity);
    const days = validity ? validity.days : undefined;
    return (startMs !== undefined
        && endMs !== undefined
        && startMs < endMs
        && endMs - startMs <= DAY_MS
        && days === 30);
}
/**
 * Pure selection of strict claimable and already-claimed active daily campaigns
 * from a campaigns response body.
 */
export function selectDailyCampaigns(body, nowMs) {
    const root = asRecord(body);
    const rows = root && Array.isArray(root.campaigns) ? root.campaigns : undefined;
    if (!rows)
        return { validList: false, total: 0, claimable: [], claimed: [] };
    const claimable = [];
    const claimed = [];
    for (const row of rows) {
        const rec = asRecord(row);
        if (!rec || !isDailyCreditCampaign(rec))
            continue;
        const startMs = parseCampaignTimeMs(rec.startAt);
        const endMs = parseCampaignTimeMs(rec.endAt);
        if (startMs !== undefined && startMs > nowMs)
            continue;
        if (endMs !== undefined && endMs <= nowMs)
            continue;
        const campaignId = rec.campaignId.trim();
        const status = typeof rec.claimStatus === 'string' ? rec.claimStatus : '';
        if (status === 'CLAIMABLE')
            claimable.push({ campaignId, amount: 100 });
        else if (status === 'CLAIMED' || status === 'ALREADY_CLAIMED')
            claimed.push({ campaignId, amount: 100 });
    }
    return { validList: true, total: rows.length, claimable, claimed };
}
/**
 * Pure fail-closed classifier for a claim response. Only `CLAIMED`, `GRANTED`,
 * `SUCCESS` count as success. `replayed: true` maps to `already` with `credits: 0`,
 * `SAME_PERSON_ALREADY_CLAIMED` maps to `already`, and `BLOCKED` / `device_limited`
 * map to `error` (device restriction, never already/success).
 */
export function classifyClaimResponse(httpStatus, body) {
    const root = asRecord(body);
    const nested = root ? asRecord(root.data) : undefined;
    const codeSuffix = safeErrorCode(root);
    if (httpStatus === 401 || hasAuthFailureCode(root)) {
        return { state: 'auth_required', message: '领取时鉴权失败或凭据已过期，请更新凭据' };
    }
    if (httpStatus === 429) {
        return { state: 'rate_limited', message: '领取请求过于频繁（HTTP 429）' };
    }
    const replayed = root?.replayed === true || nested?.replayed === true;
    const resultText = firstString(nested?.result, root?.result)?.toUpperCase();
    const failureRaw = firstString(nested?.failureCode, root?.failureCode, nested?.errorCode, root?.errorCode, nested?.code, root?.code);
    const failureUpper = failureRaw?.toUpperCase();
    const statusText = firstString(root?.status, nested?.status)?.toUpperCase();
    // BLOCKED takes priority over failure/result codes such as SAME_PERSON_ALREADY_CLAIMED
    // or replayed hints: a blocked claim is a device restriction error, never already/success.
    if (statusText === 'BLOCKED' || failureUpper === 'DEVICE_LIMITED') {
        return { state: 'error', message: `设备限制或风控拦截（BLOCKED / device_limited），不计为已领取${codeSuffix}` };
    }
    if (replayed || (resultText !== undefined && (resultText.includes('ALREADY') || resultText.includes('REPLAYED')))) {
        return { state: 'already', credits: 0, message: '活动已领取（幂等回放，未重复发放）' };
    }
    if (httpStatus === 409) {
        if (failureUpper?.includes('ALREADY') || failureUpper?.includes('REPLAYED')) {
            return { state: 'already', credits: 0, message: '活动已领取（重复领取冲突）' };
        }
        return { state: 'error', message: `领取冲突未确认（HTTP 409）${codeSuffix}` };
    }
    if (failureUpper === 'SAME_PERSON_ALREADY_CLAIMED' || resultText === 'SAME_PERSON_ALREADY_CLAIMED') {
        return { state: 'already', credits: 0, message: '同一用户身份今日已领取（SAME_PERSON_ALREADY_CLAIMED）' };
    }
    if (httpStatus >= 200
        && httpStatus < 300
        && statusText !== undefined
        && (statusText === 'CLAIMED' || statusText === 'GRANTED' || statusText === 'SUCCESS')) {
        const benefitRoot = root ? asRecord(root.benefit) : undefined;
        const benefitNested = nested ? asRecord(nested.benefit) : undefined;
        const amount = firstNumber(benefitRoot?.amount, benefitNested?.amount);
        return {
            state: 'success',
            credits: amount !== undefined && amount >= 0 ? amount : 100,
            message: 'Qoder 每日 Credits 领取成功',
        };
    }
    if (httpStatus === 403) {
        return { state: 'error', message: `领取被服务端拒绝（HTTP 403），请检查账号资格或设备风控${codeSuffix}` };
    }
    if (httpStatus < 200 || httpStatus >= 300) {
        return { state: 'error', message: `领取请求失败（HTTP ${httpStatus}）${codeSuffix}` };
    }
    return { state: 'error', message: `领取响应未确认成功，失败关闭${codeSuffix}` };
}
function firstNumber(...values) {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value))
            return value;
    }
    return undefined;
}
function isValidToken(value) {
    return (typeof value === 'string'
        && value.trim().length > 0
        && value.trim().length <= MAX_TOKEN_LENGTH
        && !CONTROL_OR_SPACE_RE.test(value.trim()));
}
function assertTokenField(value, fieldName) {
    if (value === undefined || value === null)
        return undefined;
    if (!isValidToken(value)) {
        throw new Error(`凭据 ${fieldName} 无效：长度超限或含空白/换行/控制字符`);
    }
    return value.trim();
}
function validateAndFilterHeaders(input) {
    if (input === undefined || input === null)
        return {};
    const rec = asRecord(input);
    if (!rec)
        throw new Error('凭据 headers 必须是普通对象');
    const entries = Object.entries(rec);
    if (entries.length > 64)
        throw new Error('凭据 headers 字段数量超限');
    const out = {};
    for (const [key, value] of entries) {
        if (!HEADER_NAME_RE.test(key))
            throw new Error('凭据 headers 包含非法请求头名称');
        if (typeof value !== 'string' || value.length > MAX_HEADER_VALUE_LENGTH || CONTROL_RE.test(value)) {
            throw new Error('凭据 headers 值长度超限或含 CR/LF/控制字符');
        }
        const canonical = CANONICAL_HEADER_NAMES.get(key.toLowerCase());
        if (!canonical) {
            throw new Error(`凭据 headers 包含非白名单请求头（仅允许设备 Cosy-* 头）：${key}`);
        }
        const trimmed = value.trim();
        if (!trimmed)
            throw new Error(`设备请求头 ${canonical} 不能为空`);
        out[canonical] = trimmed;
    }
    // ClientType 10 is fixed by the community protocol and controlled by the service.
    delete out['Cosy-ClientType'];
    return out;
}
function validateCredential(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error('凭据必须是普通对象或 null');
    const accessToken = assertTokenField(rec.accessToken, 'accessToken');
    const personalToken = assertTokenField(rec.personalToken, 'personalToken');
    const headers = validateAndFilterHeaders(rec.headers);
    return {
        ...(accessToken !== undefined ? { accessToken } : {}),
        ...(personalToken !== undefined ? { personalToken } : {}),
        headers,
    };
}
/**
 * Validate and normalize machine headers against the fixed allowlist. Throws on
 * non-allowlisted headers (Authorization, Cookie, custom headers, etc.).
 */
export function filterMachineHeaders(headers) {
    return validateAndFilterHeaders(headers);
}
function cloneResult(result) {
    return {
        accountId: result.accountId,
        label: result.label,
        state: result.state,
        ...(result.credits !== undefined ? { credits: result.credits } : {}),
        message: result.message,
        window: result.window,
        at: result.at,
    };
}
function cloneRun(run) {
    return {
        results: run.results.map(cloneResult),
        at: run.at,
        trigger: run.trigger,
    };
}
function isValidIsoDate(value) {
    return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}
function parseStoredResult(value) {
    const rec = asRecord(value);
    if (!rec)
        return undefined;
    if (typeof rec.accountId !== 'string' || rec.accountId.length > 256)
        return undefined;
    if (typeof rec.label !== 'string' || rec.label.length > 256)
        return undefined;
    if (typeof rec.state !== 'string' || !CHECKIN_STATES.has(rec.state))
        return undefined;
    if (typeof rec.message !== 'string' || rec.message.length > 600)
        return undefined;
    if (typeof rec.window !== 'string' || !WINDOW_DATE_RE.test(rec.window))
        return undefined;
    if (!isValidIsoDate(rec.at))
        return undefined;
    if (rec.credits !== undefined && (typeof rec.credits !== 'number' || !Number.isFinite(rec.credits)))
        return undefined;
    return {
        accountId: rec.accountId,
        label: rec.label,
        state: rec.state,
        ...(rec.credits !== undefined ? { credits: rec.credits } : {}),
        message: rec.message,
        window: rec.window,
        at: rec.at,
    };
}
function parseStoredRun(value) {
    const rec = asRecord(value);
    if (!rec || !Array.isArray(rec.results) || rec.results.length > 1000)
        return undefined;
    if (rec.trigger !== 'manual' && rec.trigger !== 'timer')
        return undefined;
    if (!isValidIsoDate(rec.at))
        return undefined;
    const results = [];
    for (const item of rec.results) {
        const parsed = parseStoredResult(item);
        if (!parsed)
            return undefined;
        results.push(parsed);
    }
    return { results, at: rec.at, trigger: rec.trigger };
}
function readPrivateJson(filePath, maxBytes) {
    try {
        if (!existsSync(filePath))
            return undefined;
        const st = statSync(filePath);
        if (!st.isFile() || st.size > maxBytes)
            return undefined;
        const text = readFileSync(filePath, 'utf8');
        if (text.length > maxBytes)
            return undefined;
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
function atomicWritePrivate(filePath, payload) {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        chmodSync(tmpPath, 0o600);
        renameSync(tmpPath, filePath);
        chmodSync(filePath, 0o600);
    }
    catch (err) {
        try {
            if (existsSync(tmpPath))
                unlinkSync(tmpPath);
        }
        catch {
            // Best-effort temp cleanup.
        }
        throw err;
    }
}
function sha256Hex(input) {
    return createHash('sha256').update(input, 'utf8').digest('hex');
}
function ledgerKey(accountId, window, credentialHash) {
    return `${accountId}|${window}|${credentialHash}`;
}
/**
 * Local check-in service with strict scheduling, ledger idempotency, serial
 * account execution, per-account singleflight, and 0600 atomic persistence.
 */
export class QoderCheckinService {
    site;
    stateDir;
    accountsFn;
    configFn;
    fetchImpl;
    nowFn;
    onClaim;
    disposeController = new AbortController();
    credentials = new Map();
    accountStates = new Map();
    ledger = new Map();
    patTokenCache = new Map();
    accountInflight = new Map();
    activeBatches = new Set();
    execTail = Promise.resolve();
    tickPromise = null;
    lastRun;
    history = [];
    rateLimitedUntil;
    disposed = false;
    runningCount = 0;
    constructor(options) {
        this.site = options.site === 'intl' ? 'intl' : 'cn';
        this.stateDir = options.stateDir;
        this.accountsFn = options.accounts;
        this.configFn = options.config;
        this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.nowFn = options.now ?? (() => Date.now());
        this.onClaim = options.onClaim;
        this.loadFromDisk();
    }
    safeAccounts() {
        try {
            const raw = this.accountsFn();
            if (!Array.isArray(raw))
                return [];
            const out = [];
            const seen = new Set();
            for (const item of raw) {
                const rec = asRecord(item);
                if (!rec || typeof rec.accountId !== 'string' || !rec.accountId || rec.accountId.length > 256)
                    continue;
                if (CONTROL_RE.test(rec.accountId) || seen.has(rec.accountId))
                    continue;
                seen.add(rec.accountId);
                const label = typeof rec.label === 'string' && rec.label ? rec.label.slice(0, 200) : rec.accountId;
                out.push({
                    accountId: rec.accountId,
                    label,
                    enabled: rec.enabled === true,
                    ...(isValidToken(rec.personalToken) ? { personalToken: rec.personalToken.trim() } : {}),
                });
            }
            return out;
        }
        catch {
            return [];
        }
    }
    safeConfig() {
        try {
            return normalizeCheckinConfig(this.configFn());
        }
        catch {
            return { ...DEFAULT_CONFIG };
        }
    }
    now() {
        try {
            const value = this.nowFn();
            return Number.isFinite(value) ? value : Date.now();
        }
        catch {
            return Date.now();
        }
    }
    effectiveCredential(account) {
        const stored = this.credentials.get(account.accountId);
        const accessToken = stored?.accessToken ?? '';
        const personalToken = accessToken
            ? ''
            : (stored?.personalToken ?? (account.personalToken ?? ''));
        const headers = { ...(stored?.headers ?? {}) };
        delete headers['Cosy-ClientType'];
        const hasDevice = REQUIRED_DEVICE_HEADERS.every(name => typeof headers[name] === 'string' && headers[name].length > 0);
        const hash = sha256Hex(JSON.stringify({
            accessToken,
            personalToken: accessToken ? '' : personalToken,
            headers: Object.fromEntries(Object.entries(headers).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))),
        }));
        return { accessToken, personalToken, headers, hasDevice, hash };
    }
    loadFromDisk() {
        const credJson = readPrivateJson(join(this.stateDir, CREDENTIALS_FILE), MAX_CREDENTIAL_FILE_BYTES);
        const credRoot = asRecord(credJson);
        const credMap = credRoot ? asRecord(credRoot.accounts) : undefined;
        if (credMap) {
            for (const [accountId, rawCred] of Object.entries(credMap)) {
                if (!accountId || accountId.length > 256 || CONTROL_RE.test(accountId))
                    continue;
                try {
                    this.credentials.set(accountId, validateCredential(rawCred));
                }
                catch {
                    // Skip malformed credential records; never crash on untrusted local JSON.
                }
            }
        }
        const stateJson = readPrivateJson(join(this.stateDir, STATE_FILE), MAX_STATE_FILE_BYTES);
        const stateRoot = asRecord(stateJson);
        if (!stateRoot || stateRoot.version !== 1)
            return;
        if (stateRoot.lastRun !== undefined) {
            this.lastRun = parseStoredRun(stateRoot.lastRun);
        }
        if (Array.isArray(stateRoot.history)) {
            for (const item of stateRoot.history.slice(-MAX_HISTORY_RUNS)) {
                const run = parseStoredRun(item);
                if (run)
                    this.history.push(run);
            }
        }
        if (typeof stateRoot.rateLimitedUntil === 'number' && Number.isFinite(stateRoot.rateLimitedUntil)) {
            this.rateLimitedUntil = stateRoot.rateLimitedUntil;
        }
        const accountsMap = asRecord(stateRoot.accounts);
        if (accountsMap) {
            for (const [accountId, rawState] of Object.entries(accountsMap).slice(0, 300)) {
                const rec = asRecord(rawState);
                if (!rec)
                    continue;
                const st = {};
                if (typeof rec.window === 'string' && WINDOW_DATE_RE.test(rec.window))
                    st.window = rec.window;
                if (typeof rec.credentialHash === 'string' && /^[0-9a-f]{64}$/.test(rec.credentialHash)) {
                    st.credentialHash = rec.credentialHash;
                }
                if (typeof rec.failures === 'number' && Number.isInteger(rec.failures) && rec.failures >= 0 && rec.failures <= 100) {
                    st.failures = rec.failures;
                }
                if (typeof rec.nextRetryAt === 'number' && Number.isFinite(rec.nextRetryAt))
                    st.nextRetryAt = rec.nextRetryAt;
                if (typeof rec.authBlockedHash === 'string' && /^[0-9a-f]{64}$/.test(rec.authBlockedHash)) {
                    st.authBlockedHash = rec.authBlockedHash;
                }
                if (rec.lastResult !== undefined) {
                    const lastResult = parseStoredResult(rec.lastResult);
                    if (lastResult)
                        st.lastResult = lastResult;
                }
                this.accountStates.set(accountId, st);
            }
        }
        const ledgerMap = asRecord(stateRoot.ledger);
        if (ledgerMap) {
            for (const [, rawEntry] of Object.entries(ledgerMap).slice(0, MAX_LEDGER_ENTRIES * 2)) {
                const rec = asRecord(rawEntry);
                if (!rec)
                    continue;
                if (typeof rec.accountId !== 'string'
                    || typeof rec.window !== 'string'
                    || !WINDOW_DATE_RE.test(rec.window)
                    || typeof rec.credentialHash !== 'string'
                    || !/^[0-9a-f]{64}$/.test(rec.credentialHash)
                    || (rec.state !== 'success' && rec.state !== 'already')
                    || typeof rec.message !== 'string'
                    || rec.message.length > 600
                    || !isValidIsoDate(rec.at)) {
                    continue;
                }
                const entry = {
                    accountId: rec.accountId,
                    window: rec.window,
                    credentialHash: rec.credentialHash,
                    state: rec.state,
                    ...(typeof rec.credits === 'number' && Number.isFinite(rec.credits) ? { credits: rec.credits } : {}),
                    message: rec.message,
                    at: rec.at,
                };
                this.ledger.set(ledgerKey(entry.accountId, entry.window, entry.credentialHash), entry);
            }
        }
    }
    persistCredentials(source = this.credentials) {
        const accounts = Object.fromEntries([...source.entries()].map(([id, cred]) => [
            id,
            {
                ...(cred.accessToken !== undefined ? { accessToken: cred.accessToken } : {}),
                ...(cred.personalToken !== undefined ? { personalToken: cred.personalToken } : {}),
                headers: { ...cred.headers },
            },
        ]));
        atomicWritePrivate(join(this.stateDir, CREDENTIALS_FILE), { version: 1, accounts });
    }
    persistState() {
        const knownIds = new Set(this.safeAccounts().map(a => a.accountId));
        const stateAccounts = [];
        for (const [id, st] of this.accountStates) {
            if (knownIds.size > 0 && !knownIds.has(id))
                continue;
            stateAccounts.push([id, {
                    ...(st.window !== undefined ? { window: st.window } : {}),
                    ...(st.credentialHash !== undefined ? { credentialHash: st.credentialHash } : {}),
                    ...(st.failures !== undefined ? { failures: st.failures } : {}),
                    ...(st.nextRetryAt !== undefined ? { nextRetryAt: st.nextRetryAt } : {}),
                    ...(st.authBlockedHash !== undefined ? { authBlockedHash: st.authBlockedHash } : {}),
                    ...(st.lastResult !== undefined ? { lastResult: cloneResult(st.lastResult) } : {}),
                }]);
        }
        const currentWindow = checkinWindowFor(this.now()).window;
        const prevWindow = checkinWindowFor(checkinWindowFor(this.now()).startMs - 1).window;
        const sortedLedger = [...this.ledger.entries()]
            .filter(([, entry]) => entry.window === currentWindow || entry.window === prevWindow)
            .sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0))
            .slice(0, MAX_LEDGER_ENTRIES);
        const payload = {
            version: 1,
            ...(this.lastRun !== undefined ? { lastRun: cloneRun(this.lastRun) } : {}),
            history: this.history.slice(-MAX_HISTORY_RUNS).map(cloneRun),
            accounts: Object.fromEntries(stateAccounts.slice(0, 300)),
            ledger: Object.fromEntries(sortedLedger.map(([k, entry]) => [k, {
                    accountId: entry.accountId,
                    window: entry.window,
                    credentialHash: entry.credentialHash,
                    state: entry.state,
                    ...(entry.credits !== undefined ? { credits: entry.credits } : {}),
                    message: entry.message,
                    at: entry.at,
                }])),
            ...(this.rateLimitedUntil !== undefined ? { rateLimitedUntil: this.rateLimitedUntil } : {}),
        };
        atomicWritePrivate(join(this.stateDir, STATE_FILE), payload);
    }
    tryPersistState() {
        try {
            this.persistState();
        }
        catch {
            // State persistence failure must not flip a successful claim into an error.
        }
    }
    /** Local read-only status; performs no network or file writes. */
    status() {
        const nowMs = this.now();
        const cfg = this.safeConfig();
        const win = checkinWindowFor(nowMs, cfg.time);
        const accounts = this.safeAccounts().map(account => {
            const eff = this.effectiveCredential(account);
            const lastResult = this.accountStates.get(account.accountId)?.lastResult;
            return {
                accountId: account.accountId,
                label: account.label,
                enabled: account.enabled,
                hasCredential: Boolean(eff.accessToken || eff.personalToken),
                hasDevice: eff.hasDevice,
                ...(lastResult !== undefined ? { lastResult: cloneResult(lastResult) } : {}),
            };
        });
        return {
            site: this.site,
            config: cfg,
            window: win.window,
            ...(cfg.enabled ? { nextRun: new Date(nextScheduledRunMs(nowMs, cfg.time)).toISOString() } : {}),
            running: this.runningCount > 0,
            ...(this.lastRun !== undefined ? { lastRun: cloneRun(this.lastRun) } : {}),
            accounts,
        };
    }
    /** Store or clear imported credentials for one known account (0600 atomic write). */
    setCredential(accountId, credential) {
        if (typeof accountId !== 'string' || !accountId || accountId.length > 256 || CONTROL_RE.test(accountId)) {
            throw new Error('accountId 无效');
        }
        if (!this.safeAccounts().some(account => account.accountId === accountId)) {
            throw new Error(`未找到指定账号（${accountId.slice(0, 64)}），无法设置凭据`);
        }
        const validated = credential === null ? null : validateCredential(credential);
        // Persist the candidate map first so an I/O failure never mutates memory.
        const candidate = new Map(this.credentials);
        if (validated === null)
            candidate.delete(accountId);
        else
            candidate.set(accountId, validated);
        try {
            this.persistCredentials(candidate);
        }
        catch {
            throw new Error('凭据持久化失败，请检查存储目录权限');
        }
        this.credentials.clear();
        for (const [id, cred] of candidate)
            this.credentials.set(id, cred);
        // Clear cached PAT job tokens so new credentials never reuse stale exchanges.
        this.patTokenCache.clear();
        // Credential change clears error/retry/auth-block state; window ledger keyed by
        // credential hash keeps same-identity success records intact.
        const st = this.accountStates.get(accountId);
        if (st) {
            delete st.failures;
            delete st.nextRetryAt;
            delete st.authBlockedHash;
            delete st.credentialHash;
            delete st.window;
            if (st.lastResult
                && st.lastResult.state !== 'success'
                && st.lastResult.state !== 'already'
                && st.lastResult.state !== 'inactive') {
                delete st.lastResult;
            }
        }
        this.tryPersistState();
        return this.status();
    }
    /** Run a manual (default) or timer batch. Same-account calls are singleflight. */
    async run(request = {}, signal) {
        const trigger = request.trigger === 'timer' ? 'timer' : 'manual';
        if (this.disposed || (trigger === 'timer' && isBeforeCheckinOpenUtc8(this.now()))) {
            return { results: [], at: new Date(this.now()).toISOString(), trigger };
        }
        const track = this.trackBatch(async () => {
            const nowMs = this.now();
            const win = checkinWindowFor(nowMs, this.safeConfig().time);
            const allAccounts = this.safeAccounts();
            let targets;
            if (typeof request.accountId === 'string' && request.accountId.length > 0) {
                const found = allAccounts.find(a => a.accountId === request.accountId);
                if (!found) {
                    return {
                        results: [this.makeResult(request.accountId, request.accountId, win.window, 'error', '未找到指定账号')],
                        at: new Date(this.now()).toISOString(),
                        trigger,
                    };
                }
                if (!found.enabled) {
                    return {
                        results: [this.makeResult(found.accountId, found.label, win.window, 'inactive', '账号已停用，未执行签到')],
                        at: new Date(this.now()).toISOString(),
                        trigger,
                    };
                }
                targets = [found];
            }
            else {
                targets = allAccounts.filter(a => a.enabled);
            }
            const results = [];
            for (const account of targets) {
                if (this.disposed || signal?.aborted)
                    break;
                if (trigger === 'timer' && this.rateLimitedUntil !== undefined && this.now() < this.rateLimitedUntil)
                    break;
                const result = await this.executeShared(account, win, signal, trigger);
                results.push(result);
                // 429 stops the current batch without rotating accounts.
                if (result.state === 'rate_limited')
                    break;
            }
            const run = { results, at: new Date(this.now()).toISOString(), trigger };
            this.lastRun = cloneRun(run);
            this.history.push(cloneRun(run));
            if (this.history.length > MAX_HISTORY_RUNS)
                this.history = this.history.slice(-MAX_HISTORY_RUNS);
            this.tryPersistState();
            return run;
        });
        return track;
    }
    /** Invoked by the integration's 60s timer; no internal timers are created. */
    async tick() {
        if (this.disposed)
            return;
        if (this.tickPromise)
            return this.tickPromise;
        this.tickPromise = this.doTick().finally(() => {
            this.tickPromise = null;
        });
        return this.tickPromise;
    }
    async doTick() {
        const cfg = this.safeConfig();
        if (!cfg.enabled || this.disposed)
            return;
        const nowMs = this.now();
        // Before 10:00 UTC+8 (00:00–09:59) never claim the previous window.
        if (isBeforeCheckinOpenUtc8(nowMs))
            return;
        const win = checkinWindowFor(nowMs, cfg.time);
        if (nowMs < win.scheduledMs || nowMs >= win.endMs)
            return;
        if (this.rateLimitedUntil !== undefined && nowMs < this.rateLimitedUntil)
            return;
        await this.run({ trigger: 'timer' });
    }
    /** Cancel shared in-flight requests and await all real work and batches. Idempotent. */
    async dispose() {
        this.disposed = true;
        this.disposeController.abort();
        while (this.activeBatches.size > 0 || this.accountInflight.size > 0) {
            await Promise.allSettled([...this.activeBatches, ...this.accountInflight.values()]);
        }
    }
    trackBatch(work) {
        this.runningCount += 1;
        const promise = work().finally(() => {
            this.runningCount -= 1;
            this.activeBatches.delete(promise);
        });
        this.activeBatches.add(promise);
        return promise;
    }
    runExclusive(fn) {
        const next = this.execTail.then(fn, fn);
        this.execTail = next.then(() => undefined, () => undefined);
        return next;
    }
    /**
     * Singleflight per account: one underlying shared operation (bound only to
     * the service dispose signal) plus per-caller independent abort waiting.
     * A caller aborting only stops waiting; the already-submitted shared claim
     * keeps running and records its real outcome once.
     */
    executeShared(account, win, signal, trigger) {
        let shared = this.accountInflight.get(account.accountId);
        if (!shared) {
            shared = this.runExclusive(async () => {
                if (this.disposed || this.disposeController.signal.aborted) {
                    return this.makeResult(account.accountId, account.label, win.window, 'error', '请求已取消');
                }
                const eff = this.effectiveCredential(account);
                const key = ledgerKey(account.accountId, win.window, eff.hash);
                const ledgerEntry = this.ledger.get(key);
                if (ledgerEntry) {
                    const cached = this.makeResult(account.accountId, account.label, win.window, ledgerEntry.state, `${ledgerEntry.message}（窗口账本已记录）`);
                    if (ledgerEntry.credits !== undefined)
                        cached.credits = ledgerEntry.credits;
                    return cached;
                }
                const st = this.accountStates.get(account.accountId);
                if (trigger === 'timer' && st) {
                    const sameCredWindow = st.credentialHash === eff.hash && st.window === win.window;
                    if (st.authBlockedHash === eff.hash) {
                        return this.makeResult(account.accountId, account.label, win.window, st.lastResult?.state === 'device_required' ? 'device_required' : 'auth_required', '凭据或设备未就绪，凭据变更后再自动重试');
                    }
                    if (sameCredWindow && st.failures !== undefined && st.failures >= MAX_FAILURE_RETRIES) {
                        return this.makeResult(account.accountId, account.label, win.window, 'error', '本窗口自动重试已达上限（3 次）');
                    }
                    if (sameCredWindow && st.nextRetryAt !== undefined && this.now() < st.nextRetryAt) {
                        return this.makeResult(account.accountId, account.label, win.window, 'error', '失败后冷却中（至少 30 分钟）');
                    }
                }
                // Only the service dispose signal aborts HTTP work; caller signals never do.
                const result = await this.performCheckin(account, eff, win, undefined);
                if (this.disposeController.signal.aborted || result.message.startsWith('请求已取消')) {
                    return result;
                }
                return this.recordOutcome(account.accountId, win, eff.hash, result, eff.personalToken);
            }).finally(() => {
                if (shared && this.accountInflight.get(account.accountId) === shared) {
                    this.accountInflight.delete(account.accountId);
                }
            });
            this.accountInflight.set(account.accountId, shared);
        }
        if (!signal)
            return shared;
        if (signal.aborted)
            return Promise.resolve(this.callerCancelledResult(account, win));
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                cleanup();
                resolve(this.callerCancelledResult(account, win));
            };
            const cleanup = () => {
                signal.removeEventListener('abort', onAbort);
            };
            signal.addEventListener('abort', onAbort, { once: true });
            shared.then(value => {
                cleanup();
                resolve(value);
            }, err => {
                cleanup();
                reject(err);
            });
        });
    }
    callerCancelledResult(account, win) {
        return this.makeResult(account.accountId, account.label, win.window, 'error', '请求已取消（已提交操作不可取消，仍会继续执行）');
    }
    recordOutcome(accountId, win, credHash, result, effectivePat) {
        if (result.message.startsWith('请求已取消'))
            return result;
        const prev = this.accountStates.get(accountId);
        const next = { ...(prev ?? {}) };
        next.lastResult = cloneResult(result);
        const sameCounter = prev?.credentialHash === credHash && prev?.window === win.window;
        if (result.state === 'success' || result.state === 'already') {
            // Only success/already are terminal for the window ledger.
            this.ledger.set(ledgerKey(accountId, win.window, credHash), {
                accountId,
                window: win.window,
                credentialHash: credHash,
                state: result.state,
                ...(result.credits !== undefined ? { credits: result.credits } : {}),
                message: result.message,
                at: result.at,
            });
            next.window = win.window;
            next.credentialHash = credHash;
            next.failures = 0;
            delete next.nextRetryAt;
            delete next.authBlockedHash;
        }
        else if (result.state === 'auth_required' || result.state === 'device_required') {
            next.window = win.window;
            next.credentialHash = credHash;
            next.authBlockedHash = credHash;
            delete next.nextRetryAt;
            if (result.state === 'auth_required') {
                // Force fresh PAT exchange on next explicit attempt (stored or account PAT).
                if (effectivePat)
                    this.patTokenCache.delete(`${this.site}:pat:${sha256Hex(effectivePat)}`);
            }
        }
        else if (result.state === 'rate_limited') {
            next.window = win.window;
            next.credentialHash = credHash;
            next.failures = (sameCounter ? prev?.failures ?? 0 : 0) + 1;
            // Day cooldown until end of the current UTC+8 10:00 window; no rotation.
            this.rateLimitedUntil = win.endMs;
            next.nextRetryAt = win.endMs;
        }
        else {
            // Includes inactive (not in terminal ledger): auto waits 30min and retries at
            // most 3 times per window; manual runs bypass these counters and can re-query.
            next.window = win.window;
            next.credentialHash = credHash;
            next.failures = (sameCounter ? prev?.failures ?? 0 : 0) + 1;
            next.nextRetryAt = this.now() + FAILURE_COOLDOWN_MS;
            delete next.authBlockedHash;
        }
        this.accountStates.set(accountId, next);
        this.tryPersistState();
        return result;
    }
    makeResult(accountId, label, window, state, message) {
        return {
            accountId,
            label,
            state,
            message: message.slice(0, 500),
            window,
            at: new Date(this.now()).toISOString(),
        };
    }
    async performCheckin(account, eff, win, signal) {
        let bearerToken = eff.accessToken;
        if (!bearerToken) {
            if (!eff.personalToken) {
                return this.makeResult(account.accountId, account.label, win.window, 'auth_required', '未设置 Bearer accessToken 或 PAT personalToken，请先导入凭据');
            }
            const exchanged = await this.exchangePat(eff.personalToken, signal);
            if (!exchanged.ok) {
                const r = this.makeResult(account.accountId, account.label, win.window, exchanged.state, exchanged.message);
                return r;
            }
            bearerToken = exchanged.token;
        }
        const baseUrl = checkinBaseUrl(this.site);
        const queryHeaders = {
            Accept: 'application/json',
            'User-Agent': 'Qoder',
            ...eff.headers,
            'Cosy-ClientType': '10',
            Authorization: `Bearer ${bearerToken}`,
        };
        const campaignsHttp = await this.httpJson(`${baseUrl}/sash/api/v1/me/campaigns`, {
            method: 'GET',
            headers: queryHeaders,
        }, signal);
        if (campaignsHttp.failed) {
            const state = campaignsHttp.aborted ? 'error' : campaignsHttp.status === 429 ? 'rate_limited' : 'error';
            return this.makeResult(account.accountId, account.label, win.window, state, campaignsHttp.failureMessage);
        }
        const campaignBody = campaignsHttp.json;
        const campaignObj = asRecord(campaignBody);
        if (campaignsHttp.status === 401 || hasAuthFailureCode(campaignObj)) {
            return this.makeResult(account.accountId, account.label, win.window, 'auth_required', '查询活动鉴权失败，凭据无效或已过期');
        }
        if (campaignsHttp.status === 429) {
            return this.makeResult(account.accountId, account.label, win.window, 'rate_limited', '查询活动请求过于频繁（HTTP 429）');
        }
        if (campaignsHttp.status < 200 || campaignsHttp.status >= 300) {
            return this.makeResult(account.accountId, account.label, win.window, 'error', `查询活动失败（HTTP ${campaignsHttp.status}）${safeErrorCode(campaignObj)}`);
        }
        const selection = selectDailyCampaigns(campaignBody, this.now());
        if (!selection.validList) {
            return this.makeResult(account.accountId, account.label, win.window, 'error', '活动列表响应结构未知，失败关闭');
        }
        const target = selection.claimable[0];
        if (!target) {
            if (selection.claimed.length > 0) {
                return this.makeResult(account.accountId, account.label, win.window, 'already', '今日每日 100 Credits 活动已领取');
            }
            if (!eff.hasDevice) {
                return this.makeResult(account.accountId, account.label, win.window, 'device_required', '未导入完整设备 Cosy-* 头且未查到可领活动（可能风控空列表降级），请导入设备头后重试');
            }
            return this.makeResult(account.accountId, account.label, win.window, 'inactive', '当前无可领取的每日 100 Credits 活动（未开窗、资格不符或活动已结束）');
        }
        const claimUrl = `${baseUrl}/sash/api/v1/me/campaigns/${encodeURIComponent(target.campaignId)}/claim`;
        const claimHeaders = this.site === 'cn'
            ? {
                Authorization: `Bearer ${bearerToken}`,
                'User-Agent': 'Qoder',
                'Cosy-ClientType': '10',
                Accept: 'application/json',
            }
            : {
                Accept: 'application/json',
                'User-Agent': 'Qoder',
                ...eff.headers,
                'Cosy-ClientType': '10',
                Authorization: `Bearer ${bearerToken}`,
                'Content-Type': 'application/json',
            };
        const claimHttp = await this.httpJson(claimUrl, {
            method: 'POST',
            headers: claimHeaders,
            // CN minimal claim omits JSON body to avoid upstream 503 risk control;
            // international requires explicit JSON `{}` plus full user device headers.
            ...(this.site === 'intl' ? { body: '{}' } : {}),
        }, signal);
        if (claimHttp.failed) {
            const state = claimHttp.status === 429 ? 'rate_limited' : 'error';
            return this.makeResult(account.accountId, account.label, win.window, state, claimHttp.failureMessage);
        }
        const verdict = classifyClaimResponse(claimHttp.status, claimHttp.json);
        const result = {
            accountId: account.accountId,
            label: account.label,
            state: verdict.state,
            ...(verdict.credits !== undefined ? { credits: verdict.credits } : {}),
            message: verdict.message,
            window: win.window,
            at: new Date(this.now()).toISOString(),
        };
        if (result.state === 'success' && this.onClaim) {
            try {
                await this.onClaim(account.accountId);
            }
            catch {
                result.message = `${result.message}（提示：缓存刷新回调失败，请稍后手动刷新）`;
            }
        }
        return result;
    }
    async exchangePat(pat, signal) {
        const cacheKey = `${this.site}:pat:${sha256Hex(pat)}`;
        const cached = this.patTokenCache.get(cacheKey);
        if (cached && this.now() + 60_000 < cached.expiresAtMs) {
            return { ok: true, token: cached.token };
        }
        const url = `${checkinBaseUrl(this.site)}/api/v1/jobToken/exchange`;
        const headers = {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': 'dsh-qoder-acp-checkin',
            'Cosy-Version': '1.0.1',
            'Cosy-ClientType': '5',
        };
        const fields = ['personal_token', 'personal_access_token'];
        let lastState = 'error';
        let lastMessage = 'PAT 兑换 job token 失败';
        for (let i = 0; i < fields.length; i += 1) {
            if (this.disposed || signal?.aborted) {
                return { ok: false, state: 'error', message: 'PAT 兑换请求已取消' };
            }
            const field = fields[i];
            const http = await this.httpJson(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ [field]: pat }),
            }, signal);
            if (http.failed) {
                if (http.status === 429) {
                    return { ok: false, state: 'rate_limited', message: 'PAT 兑换请求过于频繁（HTTP 429）' };
                }
                // Never blind-retry network/auth failures; only field-incompatible 400/422 falls back.
                return { ok: false, state: 'error', message: http.failureMessage };
            }
            const obj = asRecord(http.json);
            if (http.status === 401 || http.status === 403 || hasAuthFailureCode(obj)) {
                return { ok: false, state: 'auth_required', message: `PAT 无效或已过期（HTTP ${http.status}），请更新凭据` };
            }
            if (http.status === 429) {
                return { ok: false, state: 'rate_limited', message: 'PAT 兑换请求过于频繁（HTTP 429）' };
            }
            const token = obj ? firstString(obj.token, obj.job_token, obj.jobToken) : undefined;
            if (http.status >= 200 && http.status < 300 && token && isValidToken(token)) {
                let expiresAtMs = this.now() + 20 * 60 * 60 * 1000;
                if (typeof obj?.expires_at === 'string') {
                    const parsed = Date.parse(obj.expires_at);
                    if (Number.isFinite(parsed))
                        expiresAtMs = parsed;
                }
                else if (typeof obj?.expires_in === 'number' && Number.isFinite(obj.expires_in) && obj.expires_in > 0) {
                    const ms = obj.expires_in > 86_400 ? obj.expires_in : obj.expires_in * 1000;
                    expiresAtMs = this.now() + ms;
                }
                this.patTokenCache.set(cacheKey, { token, expiresAtMs });
                return { ok: true, token };
            }
            if (http.status === 400 || http.status === 422) {
                lastState = 'auth_required';
                lastMessage = `PAT 无效或已过期（HTTP ${http.status}），请重新导入 PAT`;
                // Allow at most one fallback to personal_access_token on field mismatch status.
                continue;
            }
            lastState = 'error';
            lastMessage = `PAT 兑换返回未知响应（HTTP ${http.status}），失败关闭`;
            break;
        }
        return { ok: false, state: lastState, message: lastMessage };
    }
    async httpJson(url, init, externalSignal) {
        const timeoutCtrl = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            timeoutCtrl.abort();
        }, REQUEST_TIMEOUT_MS);
        timer.unref?.();
        const signals = [
            this.disposeController.signal,
            timeoutCtrl.signal,
        ];
        if (externalSignal)
            signals.push(externalSignal);
        try {
            const response = await this.fetchImpl(url, {
                method: init.method,
                headers: init.headers,
                ...(init.body !== undefined ? { body: init.body } : {}),
                redirect: 'error',
                signal: AbortSignal.any(signals),
            });
            let total = 0;
            const chunks = [];
            if (response.body) {
                const reader = response.body.getReader();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done)
                            break;
                        if (value && value.byteLength > 0) {
                            total += value.byteLength;
                            if (total > MAX_BODY_BYTES) {
                                try {
                                    await reader.cancel();
                                }
                                catch { /* ignore */ }
                                return {
                                    status: response.status,
                                    failed: true,
                                    failureMessage: '响应体超过大小限制，失败关闭',
                                    aborted: false,
                                };
                            }
                            chunks.push(Buffer.from(value));
                        }
                    }
                }
                finally {
                    try {
                        reader.releaseLock();
                    }
                    catch { /* ignore */ }
                }
            }
            else {
                const text = await response.text();
                total = Buffer.byteLength(text, 'utf8');
                if (total > MAX_BODY_BYTES) {
                    return {
                        status: response.status,
                        failed: true,
                        failureMessage: '响应体超过大小限制，失败关闭',
                        aborted: false,
                    };
                }
                if (text.trim())
                    chunks.push(Buffer.from(text, 'utf8'));
            }
            const rawText = Buffer.concat(chunks).toString('utf8');
            let json;
            if (rawText.trim()) {
                try {
                    json = JSON.parse(rawText);
                }
                catch {
                    return {
                        status: response.status,
                        failed: true,
                        failureMessage: '响应不是有效 JSON，失败关闭',
                        aborted: false,
                    };
                }
            }
            return { status: response.status, ...(json !== undefined ? { json } : {}), failed: false, failureMessage: '', aborted: false };
        }
        catch {
            const aborted = this.disposeController.signal.aborted || (externalSignal?.aborted ?? false);
            if (timedOut) {
                return { status: 0, failed: true, failureMessage: '请求超时（20s）', aborted: false };
            }
            if (aborted) {
                return { status: 0, failed: true, failureMessage: '请求已取消', aborted: true };
            }
            return { status: 0, failed: true, failureMessage: '网络请求失败或重定向被拒绝', aborted: false };
        }
        finally {
            clearTimeout(timer);
        }
    }
}
