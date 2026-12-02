import { SELECTORS } from "../config.js";
import { Logger } from "../core/logger.js";
import { Utils } from "../core/utils.js";
import { createWorkerInterval } from "./background-keeper.js";
import { LegacyState } from "./legacy-state.js";

/**
 * 旧壳视频页后台计时桥接与学时上报守护（方案 B）：
 *
 * 1. Timer Bridge（document-start 阶段安装，仅作用于 `/user/node`）：
 *    识别平台 `video.js` 注册的两个核心定时器（1000ms `totalTime++` 与 10s/30s `sendTime()`），
 *    托管到 Blob Web Worker 驱动，避开 Chromium 后台标签深度节流（1 分钟/次）；
 *    同时用单调时钟门控 1000ms 节拍，防止事件积压造成连发快跑。
 *
 * 2. Study Ajax & Beacon Guard（DOMContentLoaded 安装）：
 *    监听 `POST /user/node/study`，为每个 `studyId` 维护保守的服务端墙上时间基线：
 *    - 发送前把 `studyTime` 钳位在 `已流逝秒数 - 2s` 以内，根除 `提交学时失败【1】`（快 1 秒即拒收）；
 *    - 若偶发收到 `提交学时失败【1】sid_dbTime_now_begin_elapsed`，立刻解析服务端真实耗时自动校准；
 *    - 收到 `state == 1`（平台重置 `studyId = 0` 但未清 `totalTime`）、连续拒绝、连续无增长或掉线时，
 *      立即向 `LegacyBrush` 派发事件触发刷新重连或掉线重登。
 */

const DEFAULT_MARGIN_SEC = 0;
const CALIBRATED_MARGIN_SEC = 1;
const TICK_MIN_GAP_MS = 985;
const MAX_CONSECUTIVE_REJECTS = 3;
const MAX_CONSECUTIVE_NO_GROWTH = 3;

const STUDY_URL_KEYWORD = "/user/node/study";
const REJECT_DETAIL_RE = /(\d+)_(\d+)_(\d+)_(\d+)_(\d+)/;

let timerBridgeInstalled = false;
let beaconGuardInstalled = false;
let ajaxGuardInstalled = false;
let bgPauseGuardInstalled = false;
let lastBgResumeAt = 0;
let bgPauseBlockedCount = 0;

let nextVirtualTimerId = 900000001;
const virtualTimers = new Map();

const bridgeStats = {
    tickHooked: false,
    reportHooked: false,
    tickCount: 0,
    lastTickAt: 0,
    lastReportTriggerAt: 0,
};

const session = {
    studyId: "",
    sessionStartMs: 0,
    marginSec: DEFAULT_MARGIN_SEC,
    ackedStudyTime: 0,
    lastGrowthAt: 0,
    lastResponseAt: 0,
    lastSentStudyTime: 0,
    consecutiveRejects: 0,
    consecutiveNoGrowth: 0,
    awaitingCaptcha: false,
    lastClampLogAt: 0,
};

function getPageWindow() {
    return typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
}

function isLegacyNodePath() {
    return window.location.pathname.includes("/user/node");
}

function classifyVideoTimer(fn, ms) {
    if (typeof fn !== "function") return null;
    const delay = Number(ms);
    if (!Number.isFinite(delay)) return null;

    let src = "";
    try {
        src = Function.prototype.toString.call(fn);
    } catch {
        return null;
    }

    // 平台 video.js L89-L106：1000ms，含 totalTime++ 与 node_play_
    if (delay >= 900 && delay <= 1200 && /totalTime|node_play_/.test(src)) {
        return "tick";
    }
    // 平台 video.js L301-L306：10000ms 或 30000ms，含 sendTime() 与 totalTime <= studyTime
    if (delay >= 5000 && /sendTime|studyTime/.test(src)) {
        return "report";
    }
    return null;
}

/**
 * 尽早（document-start）劫持 `/user/node` 页面的 `setInterval`，
 * 仅把 `video.js` 的计时与上报两个定时器转入 Blob Web Worker，其余定时器原样透传。
 */
export function installVideoTimerBridge() {
    if (timerBridgeInstalled || !isLegacyNodePath()) return;
    const scope = getPageWindow();
    if (!scope || typeof scope.setInterval !== "function" || typeof scope.clearInterval !== "function") {
        return;
    }

    const origSetInterval = scope.setInterval.bind(scope);
    const origClearInterval = scope.clearInterval.bind(scope);

    scope.setInterval = function (fn, ms, ...args) {
        const kind = classifyVideoTimer(fn, ms);
        if (!kind) {
            return origSetInterval(fn, ms, ...args);
        }

        const id = nextVirtualTimerId++;
        const intervalMs = Math.max(100, Number(ms) || 1000);
        let lastTickPerf = 0;

        const stop = createWorkerInterval(() => {
            if (!virtualTimers.has(id)) return;
            if (kind === "tick") {
                const nowPerf = performance.now();
                // 严格限制相邻两次 totalTime++ 间隔不少于 985ms，防止事件堆积连发快跑
                if (lastTickPerf > 0 && nowPerf - lastTickPerf < TICK_MIN_GAP_MS) {
                    return;
                }
                lastTickPerf = nowPerf;
                bridgeStats.tickCount++;
                bridgeStats.lastTickAt = Date.now();
            } else if (kind === "report") {
                bridgeStats.lastReportTriggerAt = Date.now();
            }
            try {
                fn.apply(scope, args);
            } catch {
                // 透传平台自身执行期错误而不打断定时器生命周期
            }
        }, intervalMs);

        virtualTimers.set(id, stop);
        if (kind === "tick") bridgeStats.tickHooked = true;
        if (kind === "report") bridgeStats.reportHooked = true;
        return id;
    };

    scope.clearInterval = function (id) {
        const stop = virtualTimers.get(id);
        if (stop) {
            virtualTimers.delete(id);
            stop();
            return;
        }
        return origClearInterval(id);
    };

    timerBridgeInstalled = true;
}

/** 计算给定 studyId 当前允许上报的最大安全 studyTime；无法判定时返回 null */
function computeSafeMaxStudyTime(studyId, nowMs) {
    if (!studyId || studyId === "0") return null;
    if (session.studyId !== studyId || session.sessionStartMs <= 0) return null;
    const elapsedSec = Math.floor((nowMs - session.sessionStartMs) / 1000);
    return Math.max(session.ackedStudyTime, elapsedSec - session.marginSec);
}

/** 拦截页面 unload 时的 navigator.sendBeacon('/user/node/study', form)，防止最后一包超前 */
export function installBeaconGuard() {
    if (beaconGuardInstalled || !isLegacyNodePath()) return;
    const scope = getPageWindow();
    const nav = scope?.navigator;
    if (!nav || typeof nav.sendBeacon !== "function") return;

    const origSendBeacon = nav.sendBeacon.bind(nav);
    nav.sendBeacon = function (url, data) {
        try {
            if (String(url || "").includes(STUDY_URL_KEYWORD) && data instanceof FormData) {
                const studyId = String(data.get("studyId") ?? "0").trim();
                const rawStudyTime = parseInt(String(data.get("studyTime") ?? "0"), 10);
                if (!Number.isNaN(rawStudyTime)) {
                    if (studyId === "0" && rawStudyTime > 5) {
                        data.set("studyTime", "1");
                    } else {
                        const safeMax = computeSafeMaxStudyTime(studyId, Date.now());
                        if (safeMax !== null && rawStudyTime > safeMax) {
                            data.set("studyTime", String(Math.max(1, safeMax)));
                        }
                    }
                }
            }
        } catch {
            // 任何异常不阻断原生 sendBeacon
        }
        return origSendBeacon(url, data);
    };

    beaconGuardInstalled = true;
}

function readStudyPayload(options) {
    const raw = options.data;
    if (typeof raw === "string") {
        const params = new URLSearchParams(raw);
        return {
            kind: "string",
            params,
            studyId: String(params.get("studyId") ?? "0").trim(),
            studyTime: parseInt(String(params.get("studyTime") ?? "0"), 10) || 0,
            hasCode: !!(params.get("code") || "").trim(),
        };
    }
    if (raw && typeof raw === "object" && !(raw instanceof FormData)) {
        return {
            kind: "object",
            obj: raw,
            studyId: String(raw.studyId ?? "0").trim(),
            studyTime: parseInt(String(raw.studyTime ?? "0"), 10) || 0,
            hasCode: !!(raw.code && String(raw.code).trim()),
        };
    }
    return null;
}

function writeStudyTime(options, parsed, nextStudyTime) {
    const val = String(Math.max(1, Math.floor(nextStudyTime)));
    if (parsed.kind === "string") {
        parsed.params.set("studyTime", val);
        options.data = parsed.params.toString();
    } else if (parsed.kind === "object") {
        parsed.obj.studyTime = Number(val);
    }
}

function dispatchStudyEvent(name, detail = {}) {
    document.dispatchEvent(new CustomEvent(name, { detail }));
}

function handleStudyResponse(rawRet, sentStudyId, sentStudyTime, reqSentAt, respAt) {
    let ret = rawRet;
    if (typeof ret === "string") {
        try {
            ret = JSON.parse(ret);
        } catch {
            return;
        }
    }
    if (!ret || typeof ret !== "object") return;
    session.lastResponseAt = respAt;

    const msg = String(ret.msg || "");
    const isOffline = Number(ret.offline) === 1
        || (ret.status === false && /登录|超时|异地|下线/.test(msg));
    if (isOffline) {
        dispatchStudyEvent("sk:study_offline", { message: msg || "学时上报接口提示登录失效" });
        return;
    }

    if (ret.status === false) {
        const needCode = Number(ret.need_code);
        if (needCode === 1 || needCode === 2) {
            session.awaitingCaptcha = true;
            session.consecutiveNoGrowth = 0;
            return;
        }
        session.consecutiveRejects++;
        Logger.warn(`学时上报返回失败（${session.consecutiveRejects}/${MAX_CONSECUTIVE_REJECTS}）：${msg || "未知原因"}`);
        if (session.consecutiveRejects >= MAX_CONSECUTIVE_REJECTS) {
            dispatchStudyEvent("sk:study_stalled", { reason: `学时上报连续失败：${msg || "未知原因"}` });
        }
        return;
    }

    // ret.status === true
    session.awaitingCaptcha = false;

    // 平台 video.js L201：ret.state == 1 时会把 studyId 置 0，但不会重置 totalTime，需刷新重开
    if (Number(ret.state) === 1) {
        Logger.warn(`服务端要求重置学习会话（state=1${msg ? "：" + msg : ""}），准备刷新页面重建会话`);
        session.studyId = "";
        session.sessionStartMs = 0;
        session.marginSec = DEFAULT_MARGIN_SEC;
        session.ackedStudyTime = 0;
        dispatchStudyEvent("sk:study_session_reset", { message: msg || "state=1" });
        return;
    }

    // 服务端防加速拒收：status 为 true、state 为 0，但 msg 含“提交学时失败【1】sid_dbTime_now_begin_elapsed”
    if (/提交学时失败|失败【\d+】|超时|异常/.test(msg)) {
        session.consecutiveRejects++;
        const match = msg.match(REJECT_DETAIL_RE);
        if (match) {
            const sid = String(ret.studyId || match[1]);
            const dbTime = parseInt(match[2], 10) || 0;
            const serverElapsed = parseInt(match[5], 10) || 0;
            session.studyId = sid;
            session.ackedStudyTime = Math.max(session.ackedStudyTime, dbTime);
            // 仅在实际撞到【1】时切换为 1 秒自适应安全余量，并按服务端真实耗时精准对齐起点
            session.marginSec = CALIBRATED_MARGIN_SEC;
            session.sessionStartMs = respAt - Math.max(0, serverElapsed) * 1000;
            Logger.warn(
                `学时上报被拒（${sentStudyTime}s > 服务端耗时 ${serverElapsed}s），已自动对齐时间基线（库内 ${dbTime}s）`
            );
        } else {
            Logger.warn(`学时上报被服务端拒绝：${msg}`);
        }

        if (session.consecutiveRejects >= MAX_CONSECUTIVE_REJECTS) {
            dispatchStudyEvent("sk:study_stalled", { reason: `连续 ${session.consecutiveRejects} 次学时上报被服务端拒绝` });
        }
        return;
    }

    // 正常入库成功
    session.consecutiveRejects = 0;
    const retSid = String(ret.studyId || sentStudyId || "");

    if (sentStudyId === "0" || !session.studyId || session.studyId !== retSid) {
        session.studyId = retSid;
        session.marginSec = DEFAULT_MARGIN_SEC;
        // 首次建会话：取请求发出与响应到达中点作为服务端 beginTime 估计，避免人为多扣秒数导致播完差几秒
        const rtt = Math.max(0, Math.min(2000, respAt - reqSentAt));
        const estimatedServerNow = reqSentAt + Math.floor(rtt / 2);
        session.sessionStartMs = sentStudyId === "0"
            ? estimatedServerNow
            : estimatedServerNow - Math.max(0, sentStudyTime) * 1000;
        session.ackedStudyTime = Math.max(0, sentStudyTime);
        session.lastGrowthAt = respAt;
        session.consecutiveNoGrowth = 0;
        return;
    }

    if (sentStudyTime > session.ackedStudyTime) {
        session.ackedStudyTime = sentStudyTime;
        session.lastGrowthAt = respAt;
        session.consecutiveNoGrowth = 0;
    } else {
        session.consecutiveNoGrowth++;
        if (session.consecutiveNoGrowth >= MAX_CONSECUTIVE_NO_GROWTH) {
            Logger.warn(`检测到连续 ${session.consecutiveNoGrowth} 次上报学时停留在 ${sentStudyTime}s 未增长`);
            dispatchStudyEvent("sk:study_stalled", { reason: `连续 ${session.consecutiveNoGrowth} 次上报学时无增长` });
        }
    }
}

/** 安装 jQuery.ajaxPrefilter 守护 `/user/node/study`（支持重复调用，幂等） */
export function installStudyAjaxGuard() {
    if (ajaxGuardInstalled || !isLegacyNodePath()) return false;
    const scope = getPageWindow();
    const jq = scope?.jQuery || scope?.$;
    if (!jq || typeof jq.ajaxPrefilter !== "function") {
        return false;
    }

    jq.ajaxPrefilter((options, _originalOptions, jqXHR) => {
        if (!String(options.url || "").includes(STUDY_URL_KEYWORD)) return;

        const parsed = readStudyPayload(options);
        if (!parsed) return;

        const nowMs = Date.now();
        let effectiveStudyTime = parsed.studyTime;

        if (parsed.studyId === "0") {
            // 若旧会话失效后 studyId 被置 0，强制把首包 studyTime 压回 1，避免带旧大值新建会话触发【1】
            if (effectiveStudyTime > 5) {
                effectiveStudyTime = 1;
                writeStudyTime(options, parsed, effectiveStudyTime);
            }
        } else {
            const safeMax = computeSafeMaxStudyTime(parsed.studyId, nowMs);
            if (safeMax !== null && effectiveStudyTime > safeMax) {
                const clamped = Math.max(1, safeMax);
                writeStudyTime(options, parsed, clamped);
                if (nowMs - session.lastClampLogAt > 60 * 1000) {
                    session.lastClampLogAt = nowMs;
                    Logger.info(`防超前校准：学时上报 ${effectiveStudyTime}s → ${clamped}s（对齐服务端墙上时间）`);
                }
                effectiveStudyTime = clamped;
            }
        }

        session.lastSentStudyTime = effectiveStudyTime;
        const sentSid = parsed.studyId;
        const sentTime = effectiveStudyTime;

        if (jqXHR && typeof jqXHR.done === "function") {
            jqXHR.done((ret) => {
                handleStudyResponse(ret, sentSid, sentTime, nowMs, Date.now());
            });
        }
    });

    ajaxGuardInstalled = true;
    return true;
}

/**
 * 拦截后台标签被 Chromium 内核自动暂停静音视频触发的假 `pause` 事件：
 * - 仅在 `/user/node`、刷课运行中、`document.hidden === true`、未播完、无可见验证码/系统弹窗时生效；
 * - 在捕获阶段阻断事件传给 `ckplayer` / `video.js`，避免把 `playState` 置为 `'pause'` 和高频乱发 `study`；
 * - 前台手动暂停、停止刷课、视频播完（ended）、验证码弹窗触发暂停均正常放行。
 */
export function installBackgroundPauseGuard() {
    if (bgPauseGuardInstalled || !isLegacyNodePath()) return;

    document.addEventListener("pause", (event) => {
        const video = event.target;
        if (!video || video.tagName !== "VIDEO") return;
        if (!document.hidden) return;
        if (!LegacyState.isRunning()) return;
        if (session.awaitingCaptcha) return;
        if (video.ended) return;
        if (Number.isFinite(video.duration) && video.duration > 0 && video.currentTime >= video.duration - 0.5) {
            return;
        }

        // 若页面出现可见弹窗（验证码或平台系统提示），放行暂停
        const layer = document.querySelector(SELECTORS.CAPTCHA_LAYER);
        if (layer && layer.offsetParent !== null) return;

        event.stopImmediatePropagation();
        event.stopPropagation();
        bgPauseBlockedCount++;

        const now = Date.now();
        if (now - lastBgResumeAt >= 500) {
            lastBgResumeAt = now;
            setTimeout(() => {
                if (!LegacyState.isRunning() || session.awaitingCaptcha || video.ended) return;
                const activeLayer = document.querySelector(SELECTORS.CAPTCHA_LAYER);
                if (activeLayer && activeLayer.offsetParent !== null) return;
                if (video.paused) {
                    video.play().catch(() => { });
                }
            }, 80);
        }
    }, true);

    bgPauseGuardInstalled = true;
}

/**
 * 视频播完后若服务端已学时长仅差几秒（如 06:05 / 06:07）：
 * 实打实等待足够墙上时间（确保不超前服务端 beginTime），用当前有效 studyId 补发一次最终学时，
 * 避免为最后 1~15 秒的尾差刷新整页重新播放。
 */
export async function topUpTailStudyTime(nodeId, gapSec) {
    const gap = Math.ceil(Number(gapSec) || 0);
    if (!nodeId || gap <= 0 || gap > 15) return false;
    if (!session.studyId || session.studyId === "0" || session.ackedStudyTime <= 0 || session.awaitingCaptcha) {
        return false;
    }

    const targetStudyTime = session.ackedStudyTime + gap;
    let waitMs = (gap + 1) * 1000;
    if (session.sessionStartMs > 0) {
        const minWallMs = session.sessionStartMs + (targetStudyTime + Math.max(1, session.marginSec)) * 1000;
        waitMs = Math.max(1000, Math.min((gap + 4) * 1000, minWallMs - Date.now()));
    }

    Logger.info(`本节仅差 ${gap} 秒达标，等待 ${(waitMs / 1000).toFixed(1)} 秒后补齐尾段学时（无需重播）...`);
    await Utils.pause(waitMs / 1000);
    if (!LegacyState.isRunning() || session.awaitingCaptcha) return false;

    const reqSentAt = Date.now();
    const sid = session.studyId;
    const body = new URLSearchParams({
        nodeId: String(nodeId),
        studyId: String(sid),
        studyTime: String(targetStudyTime),
    });

    try {
        const res = await fetch(STUDY_URL_KEYWORD, {
            method: "POST",
            credentials: "include",
            headers: {
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
                accept: "application/json, text/javascript, */*; q=0.01",
                "x-requested-with": "XMLHttpRequest",
            },
            body: body.toString(),
        });
        if (!res.ok) return false;
        const text = await res.text();
        let ret = null;
        try {
            ret = JSON.parse(text);
        } catch {
            return false;
        }
        handleStudyResponse(ret, sid, targetStudyTime, reqSentAt, Date.now());
        const msg = String(ret?.msg || "");
        return ret?.status === true
            && Number(ret?.state) !== 1
            && !/提交学时失败|失败【\d+】/.test(msg);
    } catch {
        return false;
    }
}

/** 供 LegacyBrush 诊断与停滞检测读取当前页守护快照 */
export function getStudyGuardSnapshot() {
    return {
        timerBridgeInstalled,
        ajaxGuardInstalled,
        bgPauseGuardInstalled,
        bgPauseBlockedCount,
        tickHooked: bridgeStats.tickHooked,
        reportHooked: bridgeStats.reportHooked,
        tickCount: bridgeStats.tickCount,
        lastTickAt: bridgeStats.lastTickAt,
        lastReportTriggerAt: bridgeStats.lastReportTriggerAt,
        studyId: session.studyId,
        ackedStudyTime: session.ackedStudyTime,
        lastGrowthAt: session.lastGrowthAt,
        lastResponseAt: session.lastResponseAt,
        lastSentStudyTime: session.lastSentStudyTime,
        consecutiveRejects: session.consecutiveRejects,
        consecutiveNoGrowth: session.consecutiveNoGrowth,
        awaitingCaptcha: session.awaitingCaptcha,
    };
}
