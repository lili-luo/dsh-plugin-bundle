/**
 * TRAE CN daily check-in service (Beijing date boundary, UID deduplication,
 * stable per-account device id, `9095`/`9074` handling, and 0600 state store).
 * @module dsh-llm-trae/checkin
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parseClock } from "./config.js";
import { EP_CHECKIN_CLAIM, EP_CHECKIN_STATUS, TRAE_UG_HOST, ugHeaders } from "./protocol.js";
/** Return `YYYY-MM-DD` in Beijing time (`Asia/Shanghai`). */
export function beijingDateString(nowMs = Date.now()) {
    const bj = new Date(nowMs + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}`;
}
/** Return Beijing hour and minute. */
function beijingHourMinute(nowMs = Date.now()) {
    const bj = new Date(nowMs + 8 * 3600 * 1000);
    return { hour: bj.getUTCHours(), minute: bj.getUTCMinutes() };
}
/** Manages TRAE daily check-in execution, deduplication, and schedule tracking. */
export class TraeCheckinService {
    stateFile;
    ugHost;
    fetchImpl;
    targets;
    schedule;
    log;
    state = { version: 1, byUid: {} };
    runningPromise;
    constructor(options) {
        this.stateFile = join(options.configDir, 'checkin-state.json');
        this.ugHost = (options.ugHost ?? TRAE_UG_HOST).replace(/\/$/, '');
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.targets = options.targets;
        this.schedule = options.schedule;
        if (options.log !== undefined)
            this.log = options.log;
        this.load();
    }
    load() {
        if (!existsSync(this.stateFile))
            return;
        try {
            const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
            if (typeof parsed !== 'object' || parsed === null)
                return;
            const rec = parsed;
            if (typeof rec.byUid === 'object' && rec.byUid !== null && !Array.isArray(rec.byUid)) {
                this.state = {
                    version: 1,
                    byUid: rec.byUid,
                    ...(rec.lastRun === undefined ? {} : { lastRun: rec.lastRun }),
                };
            }
        }
        catch { /* ignore corrupt state */ }
    }
    save() {
        try {
            const dir = dirname(this.stateFile);
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const tmp = `${this.stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
            writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
            renameSync(tmp, this.stateFile);
            try {
                chmodSync(this.stateFile, 0o600);
            }
            catch { /* ignore */ }
        }
        catch { /* ignore */ }
    }
    /** Return read-only check-in schedule and per-account status snapshot. */
    status(nowMs = Date.now()) {
        const sched = this.schedule();
        const today = beijingDateString(nowMs);
        const clock = parseClock(sched.time) ?? { hour: 9, minute: 0 };
        const bjNow = beijingHourMinute(nowMs);
        const pastToday = bjNow.hour > clock.hour || (bjNow.hour === clock.hour && bjNow.minute >= clock.minute);
        const bjMidnightUtcMs = Date.UTC(new Date(nowMs + 8 * 3600 * 1000).getUTCFullYear(), new Date(nowMs + 8 * 3600 * 1000).getUTCMonth(), new Date(nowMs + 8 * 3600 * 1000).getUTCDate() + (pastToday ? 1 : 0), clock.hour - 8, clock.minute, 0);
        const targets = this.targets();
        return {
            enabled: sched.enabled,
            time: sched.time,
            today,
            nextRun: new Date(bjMidnightUtcMs).toISOString(),
            ...(this.state.lastRun === undefined ? {} : { lastRun: this.state.lastRun }),
            accounts: targets.map((t) => {
                const key = t.uid || t.id;
                const rec = this.state.byUid[key];
                return {
                    accountId: t.id,
                    ...(rec === undefined ? {} : { lastAttemptDate: rec.lastAttemptDate, lastResult: rec.lastResult }),
                };
            }),
        };
    }
    /** Trigger scheduled daily check-in when enabled and past today's Beijing schedule time. */
    async tick(nowMs = Date.now()) {
        const sched = this.schedule();
        if (!sched.enabled)
            return undefined;
        const clock = parseClock(sched.time) ?? { hour: 9, minute: 0 };
        const bjNow = beijingHourMinute(nowMs);
        if (bjNow.hour < clock.hour || (bjNow.hour === clock.hour && bjNow.minute < clock.minute)) {
            return undefined;
        }
        const today = beijingDateString(nowMs);
        const pendingTargets = this.targets().filter((t) => {
            const key = t.uid || t.id;
            const rec = this.state.byUid[key];
            return rec === undefined || rec.lastAttemptDate !== today;
        });
        if (pendingTargets.length === 0)
            return undefined;
        return await this.run({ trigger: 'timer' });
    }
    /** Execute check-in for a specific `accountId` or all signed-in targets. */
    async run(options = {}) {
        if (this.runningPromise !== undefined)
            return await this.runningPromise;
        const work = this.executeRun(options).finally(() => {
            this.runningPromise = undefined;
        });
        this.runningPromise = work;
        return await work;
    }
    async executeRun(options) {
        const trigger = options.trigger ?? 'manual';
        const today = beijingDateString();
        const allTargets = this.targets();
        const selected = options.accountId !== undefined
            ? allTargets.filter(t => t.id === options.accountId)
            : allTargets;
        if (options.accountId !== undefined && selected.length === 0) {
            throw new Error(`Unknown TRAE account "${options.accountId}"`);
        }
        const seenUids = new Set();
        const results = [];
        for (const target of selected) {
            const dedupeKey = target.uid || target.id;
            if (seenUids.has(dedupeKey))
                continue;
            seenUids.add(dedupeKey);
            const res = await this.checkinOne(target, today);
            results.push(res);
            if (res.outcome !== 'rate_limited' && res.outcome !== 'failed') {
                this.state.byUid[dedupeKey] = { lastAttemptDate: today, lastResult: res };
            }
        }
        let claimed = 0;
        let already = 0;
        let failed = 0;
        for (const r of results) {
            if (r.outcome === 'claimed')
                claimed += 1;
            else if (r.outcome === 'already' || r.outcome === 'already_device')
                already += 1;
            else if (r.outcome === 'failed' || r.outcome === 'rate_limited')
                failed += 1;
        }
        const report = results.length === 0
            ? '无已登录 TRAE 账号'
            : results.map(r => `${r.accountLabel}：${r.report}`).join('；');
        const summary = {
            ok: failed === 0,
            trigger,
            date: today,
            at: new Date().toISOString(),
            claimed,
            already,
            failed,
            results,
            report,
        };
        this.state.lastRun = summary;
        this.save();
        return summary;
    }
    async checkinOne(target, today) {
        const at = new Date().toISOString();
        try {
            const cred = await target.credential();
            const pre = await this.queryStatus(cred);
            if (pre.checkedIn) {
                return {
                    accountId: target.id,
                    accountLabel: target.label,
                    uid: target.uid,
                    outcome: 'already',
                    report: `今日已签到（${pre.credits > 0 ? `+${String(pre.credits)} 积分` : '已领'}）`,
                    date: today,
                    at,
                };
            }
            if (!pre.enable) {
                return {
                    accountId: target.id,
                    accountLabel: target.label,
                    uid: target.uid,
                    outcome: 'disabled',
                    report: '当前账号无可用签到活动',
                    date: today,
                    at,
                };
            }
            const claimRes = await this.fetchImpl(`${this.ugHost}${EP_CHECKIN_CLAIM}`, {
                method: 'POST',
                headers: ugHeaders(cred),
                body: '{}',
            });
            const claimText = await claimRes.text();
            if (!claimRes.ok) {
                throw new Error(`HTTP ${String(claimRes.status)}: ${claimText.slice(0, 120)}`);
            }
            const claimData = JSON.parse(claimText);
            const code = typeof claimData.code === 'number' ? claimData.code : 0;
            const msg = (claimData.message ?? claimData.msg ?? '').trim();
            if (code === 9095) {
                return {
                    accountId: target.id,
                    accountLabel: target.label,
                    uid: target.uid,
                    outcome: 'already_device',
                    report: '本机设备号今日已领过签到名额（9095）',
                    date: today,
                    at,
                };
            }
            if (code === 9074) {
                return {
                    accountId: target.id,
                    accountLabel: target.label,
                    uid: target.uid,
                    outcome: 'rate_limited',
                    report: `触发签到设备频控（9074）：${msg || '当前参与用户太多'}`,
                    date: today,
                    at,
                };
            }
            if (code !== 0 || claimData.success === false) {
                throw new Error(`code=${String(code)} ${msg}`);
            }
            const post = await this.queryStatus(cred);
            if (!post.checkedIn) {
                throw new Error('签到提交后状态仍显示未签到');
            }
            return {
                accountId: target.id,
                accountLabel: target.label,
                uid: target.uid,
                outcome: 'claimed',
                ...(post.credits > 0 ? { creditsAdded: post.credits } : {}),
                report: post.credits > 0 ? `签到成功 +${String(post.credits)} 积分` : '签到成功',
                date: today,
                at,
            };
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.log?.warn(`dsh-llm-trae: check-in failed for "${target.id}": ${msg}`);
            return {
                accountId: target.id,
                accountLabel: target.label,
                uid: target.uid,
                outcome: 'failed',
                report: `签到失败：${msg}`,
                date: today,
                at,
            };
        }
    }
    async queryStatus(cred) {
        const response = await this.fetchImpl(`${this.ugHost}${EP_CHECKIN_STATUS}`, {
            method: 'POST',
            headers: ugHeaders(cred),
            body: '{}',
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(`status HTTP ${String(response.status)}: ${text.slice(0, 120)}`);
        }
        const data = JSON.parse(text);
        if (typeof data.code === 'number' && data.code !== 0) {
            throw new Error(`status code=${String(data.code)} ${(data.message ?? data.msg ?? '').trim()}`);
        }
        if (data.success === false) {
            throw new Error((data.message ?? data.msg ?? 'status failed').trim());
        }
        return {
            checkedIn: data.checked_in === true,
            credits: typeof data.credits === 'number' && Number.isFinite(data.credits) ? data.credits : 0,
            enable: data.enable !== false,
        };
    }
}
