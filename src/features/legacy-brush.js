import { CONFIG, SELECTORS } from "../config.js";
import { Logger } from "../core/logger.js";
import { Utils } from "../core/utils.js";
import { ConfigManager } from "../core/config-manager.js";
import { SHELL, detectShell } from "../core/shell.js";
import { LegacyState } from "./legacy-state.js";
import { BackgroundKeeper, createWorkerInterval } from "./background-keeper.js";
import {
    installStudyAjaxGuard,
    installBackgroundPauseGuard,
    topUpTailStudyTime,
    getStudyGuardSnapshot,
} from "./study-guard.js";

/**
 * 旧壳（英华）新刷课流程引擎：
 * 1. 登录后自动跳转个人中心 `/user/index`，静默采集所有进度 < 100% 的课程；
 * 2. 完全由工具栏「开始刷课 / 停止刷课」控制，不再进视频页就盲播；
 * 3. 按需分页请求 `/user/study_record.json`（保留每门课页码游标，命中即停，不一次拉全页）；
 * 4. 后台稳定上报与完成核验：配合 StudyGuard（Worker 计时桥接 + studyTime 防超前校准）与
 *    45s 服务端 `viewedDuration >= videoDuration` 核对；只要学时仍在增长就不误打断，
 *    停滞或播完未满时刷新页面重建干净会话补刷，绝不轻易跳过未满章节；
 * 5. 刷完当前课程自动切换勾选队列中的下一门课程，直至全部完成。
 */

const LEASE_RENEW_MS = 15 * 1000;
const PROGRESS_PROBE_MS = 45 * 1000;
const LEASE_WAIT_RETRY_MS = 30 * 1000;
const PAGE_FETCH_DELAY_MS = 450;
const ENDED_SETTLE_SEC = 5;
const TAIL_TOPUP_MAX_GAP_SEC = 15;
const STUDY_GUARD_RECENT_GROWTH_MS = 75 * 1000;
const MAX_STALL_PROBES = 3;
const MAX_NO_GROWTH_RELOADS = 5;

class OfflineError extends Error {
    constructor(message = "接口提示登录已失效") {
        super(message);
        this.name = "OfflineError";
    }
}

function stripHtml(html) {
    return String(html || "").replace(/<[^>]+>/g, "").trim();
}

/** 将 "00:27:20" 或 "27:20" 解析为秒数 */
function parseDurationToSeconds(text) {
    const raw = String(text || "").trim();
    if (!raw) return 0;
    const parts = raw.split(":").map(n => parseInt(n, 10));
    if (parts.some(n => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
    return 0;
}

function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = String(m).padStart(2, "0");
    const rr = String(r).padStart(2, "0");
    return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${rr}` : `${mm}:${rr}`;
}

function isItemMarkedLearned(item) {
    const text = stripHtml(item?.state);
    return text.includes("已学") || text.includes("已完成");
}

/**
 * 章节视频完成判据：
 * - 优先比较服务端 `viewedDuration >= videoDuration`（仅当总时长 > 0），确保学时真正刷满 100%，
 *   避免 92% 被标「已学」或漏秒导致整门课进度停在 99%；
 * - 若接口未给出有效总时长（为 0 或缺失），再回退到「已学」/ `progress >= 1`。
 */
function isItemCompleted(item) {
    const totalSec = parseDurationToSeconds(item?.videoDuration);
    const viewedSec = parseDurationToSeconds(item?.viewedDuration);
    if (totalSec > 0) {
        return viewedSec >= totalSec;
    }
    const progress = parseFloat(item?.progress);
    return isItemMarkedLearned(item) || (!Number.isNaN(progress) && progress >= 1);
}

function isItemLocked(item) {
    const text = stripHtml(item?.state);
    return String(item?.lock) === "1"
        || Number(item?.error) === 1
        || /未开放|尚未开放|锁定|未开启/.test(text);
}

function isItemNonVideo(item) {
    return item?.tabVideo !== undefined && String(item.tabVideo) === "0";
}

function isLoggedInDom() {
    if (window.location.href.includes("/login")) return false;
    if (document.querySelector(".topbar .user")
        || document.querySelector(".user-head")
        || document.querySelector('a[href*="/user/logout"]')) {
        return true;
    }
    return window.location.pathname.startsWith("/user/");
}

export class LegacyBrush {
    constructor(ui, videoPlayer, captchaHandler, onlineGuard) {
        this.ui = ui;
        this.videoPlayer = videoPlayer;
        this.captchaHandler = captchaHandler;
        this.onlineGuard = onlineGuard;
        this.keeper = new BackgroundKeeper();

        this._stopPlayLoop = null;
        this._stopLeaseLoop = null;
        this._stopProbeLoop = null;
        this._waitTimer = null;
        this._advancing = false;
        this._scanningIndex = false;
        this._endedHandling = false;
        this._nonVideoSkipping = false;
        this._recovering = false;
        this._nodeStartedAt = 0;
        this._nodeTotalSec = 0;
        this._nodeViewedSec = 0;
        this._lastObservedViewedSec = 0;
        this._stallProbes = 0;
        this._nodePage = 1;
        this._nodeCourseId = "";
        this._nodeId = "";

        this._bindEvents();
    }

    _bindEvents() {
        document.addEventListener("sk:legacy_brush_toggle", () => {
            if (LegacyState.isRunning()) {
                this.stop("用户手动停止刷课");
            } else {
                this.start();
            }
        });
        document.addEventListener("sk:video_ended", () => {
            if (detectShell() !== SHELL.LEGACY) return;
            if (!LegacyState.isRunning()) return;
            this._onVideoEnded();
        });
        document.addEventListener("sk:study_session_reset", (ev) => {
            if (detectShell() !== SHELL.LEGACY || !LegacyState.isRunning()) return;
            const reason = ev?.detail?.message || "服务端重置学习会话";
            this._handleStudyAnomaly(`服务端重置会话（${reason}）`, true);
        });
        document.addEventListener("sk:study_stalled", (ev) => {
            if (detectShell() !== SHELL.LEGACY || !LegacyState.isRunning()) return;
            const reason = ev?.detail?.reason || "学时上报连续异常";
            this._handleStudyAnomaly(reason, false);
        });
        document.addEventListener("sk:study_offline", (ev) => {
            if (detectShell() !== SHELL.LEGACY) return;
            const msg = ev?.detail?.message || "学时上报提示登录失效";
            this.onlineGuard.handleOffline(msg);
        });
        window.addEventListener("pagehide", () => {
            if (detectShell() === SHELL.LEGACY) {
                LegacyState.releaseTabLeases();
                this.keeper.stop();
            }
        });
    }

    /** 页面初始化后由 App 调用，处理登录回流、个人中心自动翻页采课、视频页续刷 */
    async handlePageEnter() {
        if (detectShell() !== SHELL.LEGACY) return;

        const pathname = window.location.pathname;
        if (pathname.includes("/login")) return;

        // 1. 掉线自动重登成功后回到站点：保留已选课程并自动恢复刷课
        if (LegacyState.isReloginPending() && isLoggedInDom()) {
            LegacyState.setReloginPending(false);
            LegacyState.releaseReloginLock();
            Logger.info("掉线自动重登成功，保留已选课程列表");
            this.ui.syncLegacyControls();

            if (LegacyState.isRunning() && LegacyState.getSelectedCourseIds().length > 0) {
                Logger.info("正在恢复掉线前的刷课任务...");
                if (pathname.includes("/node")) {
                    await this._startNodeSession();
                } else {
                    await this._advanceToNextNode();
                }
                return;
            }
        }

        // 2. 人工登录后自动跳去个人中心 /user/index 采集未完成课程
        if (LegacyState.isNeedGotoIndex() && isLoggedInDom()) {
            if (pathname !== "/user/index") {
                Logger.info("检测到登录完成，正在前往个人中心获取未完成课程...");
                this.ui.updateStatus("前往个人中心采集课程...");
                window.location.href = "/user/index?kind=run";
                return;
            }
            await this._handleUserIndexPage(true);
            return;
        }

        // 3. 个人中心页：继续自动翻页采集，或增量同步当前页未完成课程
        if (pathname === "/user/index") {
            await this._handleUserIndexPage(false);
            this.ui.syncLegacyControls();
            return;
        }

        // 4. 错误页（如章节未开放/锁定）：运行态直接拉黑当前节点并切下一节
        if (document.getElementById("error-main") || document.querySelector(".errormain")) {
            await this._handleErrorPage();
            return;
        }

        // 5. 视频章节页：仅当处于刷课运行态时自动播放
        if (pathname.includes("/node")) {
            this.ui.syncLegacyControls();
            if (LegacyState.isRunning()) {
                await this._startNodeSession();
            } else {
                this.ui.updateStatus("已进入章节页，点击「开始刷课」启动");
                Logger.info("当前未启动刷课，如需刷课请点击工具栏的「开始刷课」按钮");
            }
            return;
        }

        // 6. 其他旧壳已登录页面（如首页、课程详情、成绩页等）
        this.ui.syncLegacyControls();
        if (LegacyState.isRunning()) {
            Logger.info("检测到刷课处于运行状态，正在寻找下一个未完成章节...");
            await this._advanceToNextNode();
        } else {
            const selectedCount = LegacyState.getSelectedCourseIds().length;
            const availableCount = LegacyState.getAvailableCourses().length;
            if (selectedCount > 0) {
                this.ui.updateStatus(`已选 ${selectedCount} 门课程，点击「开始刷课」`);
            } else if (availableCount > 0) {
                this.ui.updateStatus(`已发现 ${availableCount} 门未完成课程，请先选择课程`);
            } else {
                this.ui.updateStatus("请前往个人中心获取课程，或进入考试/作业页");
            }
        }
    }

    /** 点击「开始刷课」 */
    async start() {
        if (detectShell() !== SHELL.LEGACY) return;
        const selectedIds = LegacyState.getSelectedCourseIds();
        if (!selectedIds.length) {
            Logger.warn("请先点击「选择课程」勾选至少一门未完成课程");
            this.ui.updateStatus("请先选择要刷的课程");
            this.ui.openCoursePicker();
            return;
        }

        // 若之前勾选的课程全已标完成，重新点击开始刷课时允许重新复核一轮
        const pendingIds = selectedIds.filter(id => !LegacyState.isCourseCompleted(id));
        if (!pendingIds.length) {
            LegacyState.resetCompletedCourses();
        }

        LegacyState.setRunning(true);
        this.ui.syncLegacyControls();
        Logger.info(`开始刷课：共勾选 ${selectedIds.length} 门课程（顺序：${LegacyState.getBrushOrder() === "desc" ? "倒序" : "正序"}）`);

        // 无论当前在个人中心还是某个章节页，都按队列从勾选的第一个未完成课程查询未学章节
        await this._advanceToNextNode();
    }

    /** 点击「停止刷课」 */
    stop(reason = "已停止刷课") {
        LegacyState.setRunning(false);
        this._clearRuntimeTimers();
        LegacyState.releaseTabLeases();
        this.keeper.stop();
        this.videoPlayer._stopStuckCheck();

        const video = document.querySelector(SELECTORS.VIDEO);
        if (video && typeof video.pause === "function" && !video.paused) {
            try { video.pause(); } catch { }
        }

        this.ui.syncLegacyControls();
        this.ui.updateStatus("刷课已停止");
        Logger.info(reason);
    }

    _clearRuntimeTimers() {
        if (this._stopPlayLoop) {
            this._stopPlayLoop();
            this._stopPlayLoop = null;
        }
        if (this._stopLeaseLoop) {
            this._stopLeaseLoop();
            this._stopLeaseLoop = null;
        }
        if (this._stopProbeLoop) {
            this._stopProbeLoop();
            this._stopProbeLoop = null;
        }
        if (this._waitTimer) {
            clearTimeout(this._waitTimer);
            this._waitTimer = null;
        }
    }

    /* ==================== 个人中心课程采集（第 1 页读 DOM，其余页后台静默解析不跳转） ==================== */

    async _handleUserIndexPage(forceFullScan) {
        if (this._scanningIndex) return;
        const params = new URLSearchParams(window.location.search);
        const kind = params.get("kind");
        if (kind && kind !== "run") {
            return;
        }
        const activeTab = document.querySelector(".user-tabs .item a.on");
        if (activeTab && /已结束|报名中/.test(activeTab.textContent || "")) {
            return;
        }

        const accountId = document.querySelector(".user-head .con .name span")?.textContent?.trim() || "";
        const accountChanged = LegacyState.syncAccountId(accountId);
        if (accountChanged) {
            Logger.info(`检测到账号切换（${accountId}），已清空旧课程缓存与已选课程`);
        }

        const { unfinished, completedIds } = this._parseIndexCoursesDom(document);
        const pageInfo = this._parseIndexPageInfo();
        const currentPage = pageInfo?.current || 1;
        const totalPages = pageInfo?.total || 1;

        // 仅在“刚登录强制全扫”或“本次登录尚未扫描过”时静默读取其余分页，绝不自动跳转页面
        const needFullScan = forceFullScan || !LegacyState.hasScannedCourses();

        if (!needFullScan) {
            if (totalPages === 1) {
                LegacyState.saveAvailableCourses(unfinished, accountId);
            } else {
                LegacyState.mergeAvailableCourses(unfinished, completedIds, accountId);
            }
            const totalUnfinished = LegacyState.getAvailableCourses().length;
            Logger.info(`个人中心第 ${currentPage}/${totalPages} 页课程已同步，当前共记录 ${totalUnfinished} 门未完成课程`);
            this.ui.syncLegacyControls();
            return;
        }

        this._scanningIndex = true;
        try {
            const pageMap = new Map();
            pageMap.set(currentPage, { unfinished, completedIds });

            if (totalPages > 1) {
                Logger.info(`正在读取其余分页课程（共 ${totalPages} 页）...`);
                this.ui.updateStatus(`读取课程中 (1/${totalPages} 页)...`);
                let fetched = 1;
                for (let page = 1; page <= totalPages; page++) {
                    if (page === currentPage) continue;
                    await Utils.pause(0.3);
                    try {
                        const pageResult = await this._fetchUserIndexPageCourses(page);
                        pageMap.set(page, pageResult);
                        fetched++;
                        this.ui.updateStatus(`读取课程中 (${fetched}/${totalPages} 页)...`);
                    } catch (err) {
                        if (err instanceof OfflineError) {
                            await this.onlineGuard.handleOffline(err.message);
                            return;
                        }
                        Logger.warn(`后台读取个人中心第 ${page} 页失败：${err.message}`);
                    }
                }
            }

            // 按 1..totalPages 的顺序合并所有未完成课程并去重
            const map = new Map();
            for (let page = 1; page <= totalPages; page++) {
                const entry = pageMap.get(page);
                if (!entry) continue;
                for (const doneId of entry.completedIds) {
                    map.delete(String(doneId));
                }
                for (const item of entry.unfinished) {
                    map.set(String(item.courseId), item);
                }
            }

            const courses = Array.from(map.values());
            LegacyState.saveAvailableCourses(courses, accountId);
            LegacyState.clearIndexScan();
            LegacyState.setNeedGotoIndex(false);
            this.ui.syncLegacyControls();

            if (courses.length > 0) {
                Logger.notice(`课程采集完成（共 ${totalPages} 页），发现 ${courses.length} 门未完成课程，请点击「选择课程」勾选并开始刷课`);
                this.ui.updateStatus(`已发现 ${courses.length} 门未完成课程，请选择课程`);
            } else {
                Logger.info(`课程采集完成（共 ${totalPages} 页），该账号的课程已全部完成`);
                this.ui.updateStatus("该账号的课程已全部完成");
            }
        } finally {
            this._scanningIndex = false;
        }
    }

    async _fetchUserIndexPageCourses(page) {
        const url = new URL("/user/index", window.location.origin);
        url.searchParams.set("kind", "run");
        if (page > 1) {
            url.searchParams.set("page", String(page));
        }
        const res = await fetch(url.toString(), {
            method: "GET",
            credentials: "include",
            headers: {
                accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        });
        if (res.redirected && res.url.includes("/login")) {
            throw new OfflineError("读取个人中心分页被重定向至登录页");
        }
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const html = await res.text();
        if (html.includes("id=\"loginForm\"") || html.includes("id='loginForm'")) {
            throw new OfflineError("个人中心分页返回登录页，登录已失效");
        }
        const doc = new DOMParser().parseFromString(html, "text/html");
        return this._parseIndexCoursesDom(doc);
    }

    _parseIndexCoursesDom(root = document) {
        const items = root.querySelectorAll(".user-course .item");
        const unfinished = [];
        const completedIds = [];

        items.forEach(item => {
            const nameLink = item.querySelector(".name a");
            const recordLink = item.querySelector(".status a");
            const href = nameLink?.getAttribute("href") || recordLink?.getAttribute("href") || "";
            const match = href.match(/courseId=(\d+)/);
            if (!match) return;

            const courseId = match[1];
            const name = (nameLink?.textContent || item.querySelector(".name")?.textContent || `课程 ${courseId}`).trim();
            const progressText = item.querySelector(".progress .txt")?.textContent?.trim() || "";
            const progress = parseFloat(progressText);

            if (!Number.isNaN(progress) && progress >= 100) {
                completedIds.push(courseId);
            } else {
                unfinished.push({
                    courseId,
                    name,
                    progress: Number.isNaN(progress) ? 0 : progress,
                });
            }
        });
        return { unfinished, completedIds };
    }

    _parseIndexPageInfo() {
        const totalEl = document.querySelector(".pagebar-bbs .total");
        if (!totalEl) return null;
        const match = (totalEl.textContent || "").match(/页次：\s*(\d+)\s*\/\s*(\d+)/)
            || (totalEl.textContent || "").match(/(\d+)\s*\/\s*(\d+)/);
        if (!match) return null;
        return {
            current: parseInt(match[1], 10),
            total: parseInt(match[2], 10),
        };
    }

    /* ==================== 分页按需查询 /user/study_record.json ==================== */

    async _fetchStudyRecordPage(courseId, page = 1) {
        const url = new URL("/user/study_record.json", window.location.origin);
        url.searchParams.set("courseId", String(courseId));
        if (page > 1) {
            url.searchParams.set("page", String(page));
        }
        url.searchParams.set("_", String(Date.now()));

        const res = await fetch(url.toString(), {
            method: "GET",
            credentials: "include",
            headers: {
                accept: "application/json, text/javascript, */*; q=0.01",
                "x-requested-with": "XMLHttpRequest",
            },
        });
        if (res.redirected && res.url.includes("/login")) {
            throw new OfflineError("请求章节列表被重定向至登录页");
        }
        if (!res.ok) {
            throw new Error(`study_record.json 请求失败，HTTP ${res.status}`);
        }
        const text = await res.text();
        if (!text.trim().startsWith("{")) {
            if (text.includes("loginForm") || text.includes("/user/login")) {
                throw new OfflineError("章节列表接口返回登录页，登录已失效");
            }
            throw new Error("章节列表返回非 JSON 内容");
        }
        const json = JSON.parse(text);
        if (Number(json.offline) === 1 || (json.status === false && /登录|超时/.test(json.msg || ""))) {
            throw new OfflineError(json.msg || "登录超时");
        }
        if (json.status === false) {
            throw new Error(json.msg || "获取章节列表失败");
        }

        const pageInfo = json.pageInfo || {};
        return {
            list: Array.isArray(json.list) ? json.list : [],
            page: Number(pageInfo.page) || page,
            pageCount: Math.max(1, Number(pageInfo.pageCount) || 1),
            recordsCount: Number(pageInfo.recordsCount) || 0,
        };
    }

    /**
     * 按需逐页查找指定课程的下一个可刷未完成章节：
     * - 绝不一次性拉取所有页，命中当前页第一个未学节点立即停止；
     * - 自动跳过已学、锁定、非视频、黑名单与被同浏览器其他标签认领的节点。
     */
    async _findNextNodeInCourse(courseId) {
        const order = LegacyState.getBrushOrder();
        const savedPage = LegacyState.getCoursePage(courseId);
        const visited = new Set();
        let skippedByLease = false;

        const inspectList = (list, page) => {
            const ordered = order === "desc" ? [...list].reverse() : list;
            for (const item of ordered) {
                if (!item || !item.id || !item.url) continue;
                if (isItemCompleted(item)) continue;
                if (isItemNonVideo(item)) continue;
                if (isItemLocked(item)) {
                    Logger.warn(`跳过锁定/异常章节：${item.name}`);
                    continue;
                }
                if (LegacyState.isBlockedNode(item.id)) continue;
                if (LegacyState.isLeasedByOtherTab(item.id)) {
                    skippedByLease = true;
                    continue;
                }
                return { status: "found", node: item, page };
            }
            return null;
        };

        const fetchAndInspect = async (page) => {
            visited.add(page);
            const data = await this._fetchStudyRecordPage(courseId, page);
            const hit = inspectList(data.list, data.page);
            return { hit, data };
        };

        // 计算首查页码：倒序且首次查询时，先查第 1 页拿总页数，再直接跳末页
        let pageCount = 1;
        let firstPage = savedPage || 1;
        if (order === "desc" && !savedPage) {
            const firstRes = await fetchAndInspect(1);
            pageCount = firstRes.data.pageCount;
            if (pageCount === 1) {
                if (firstRes.hit) return firstRes.hit;
                return { status: skippedByLease ? "all_leased" : "completed" };
            }
            firstPage = pageCount;
            await Utils.pause(PAGE_FETCH_DELAY_MS / 1000);
        }

        // 主方向扫描
        let cursor = firstPage;
        while (cursor >= 1 && (visited.size === 0 || cursor <= pageCount)) {
            if (!visited.has(cursor)) {
                const { hit, data } = await fetchAndInspect(cursor);
                pageCount = data.pageCount;
                if (hit) {
                    LegacyState.setCoursePage(courseId, hit.page);
                    return hit;
                }
                if (cursor > pageCount) {
                    cursor = pageCount;
                    continue;
                }
                const nextCursor = order === "desc" ? cursor - 1 : cursor + 1;
                if (nextCursor >= 1 && nextCursor <= pageCount && !visited.has(nextCursor)) {
                    await Utils.pause(PAGE_FETCH_DELAY_MS / 1000);
                }
                cursor = nextCursor;
            } else {
                cursor = order === "desc" ? cursor - 1 : cursor + 1;
            }
        }

        // 回扫兜底：从起始页的另一侧补查一遍未访问页（防止之前有节回退为未学）
        const remainPages = [];
        if (order === "desc") {
            for (let p = pageCount; p >= 1; p--) {
                if (!visited.has(p)) remainPages.push(p);
            }
        } else {
            for (let p = 1; p <= pageCount; p++) {
                if (!visited.has(p)) remainPages.push(p);
            }
        }

        for (const p of remainPages) {
            await Utils.pause(PAGE_FETCH_DELAY_MS / 1000);
            const { hit } = await fetchAndInspect(p);
            if (hit) {
                LegacyState.setCoursePage(courseId, hit.page);
                return hit;
            }
        }

        return { status: skippedByLease ? "all_leased" : "completed" };
    }

    /** 在已勾选课程队列中依次寻找下一个未完成章节并跳转 */
    async _advanceToNextNode() {
        if (this._advancing || !LegacyState.isRunning()) return;
        this._advancing = true;
        this._clearRuntimeTimers();
        LegacyState.releaseTabLeases();

        try {
            const selectedCourses = LegacyState.getSelectedCourses();
            if (!selectedCourses.length) {
                this.stop("没有已勾选的课程，刷课结束");
                return;
            }

            let hasLeasedCourse = false;

            for (const course of selectedCourses) {
                if (!LegacyState.isRunning()) return;
                if (LegacyState.isCourseCompleted(course.courseId)) continue;

                this.ui.updateStatus(`查询章节：${course.name}`);
                Logger.info(`正在按页查询课程【${course.name}】的未完成章节...`);

                const result = await this._findNextNodeInCourse(course.courseId);
                if (!LegacyState.isRunning()) return;

                if (result.status === "found") {
                    const item = result.node;
                    const claimed = LegacyState.claimNodeLease(item.id, course.courseId);
                    if (!claimed) {
                        hasLeasedCourse = true;
                        continue;
                    }

                    const totalSec = parseDurationToSeconds(item.videoDuration);
                    const viewedSec = parseDurationToSeconds(item.viewedDuration);
                    LegacyState.setCurrentNode({
                        courseId: String(course.courseId),
                        courseName: course.name,
                        nodeId: String(item.id),
                        name: (item.name || "").trim(),
                        page: result.page,
                        totalSec,
                        viewedSec,
                        startedAt: Date.now(),
                    });

                    Logger.info(`命中未完成章节（第 ${result.page} 页）：${(item.name || "").trim()}，准备跳转...`);
                    this.ui.updateStatus(`跳转：${(item.name || "").trim()}`);

                    const targetUrl = new URL(item.url, window.location.origin);
                    const currentUrl = new URL(window.location.href);
                    if (targetUrl.pathname === currentUrl.pathname
                        && targetUrl.searchParams.get("nodeId") === currentUrl.searchParams.get("nodeId")) {
                        // 已在目标章节页，直接启动本页播放
                        this._advancing = false;
                        await this._startNodeSession();
                        return;
                    }

                    await Utils.pause(0.5);
                    window.location.href = targetUrl.pathname + targetUrl.search;
                    return;
                }

                if (result.status === "all_leased") {
                    hasLeasedCourse = true;
                    Logger.info(`课程【${course.name}】剩余未学章节正由其他标签刷课，先查看下一门课`);
                    continue;
                }

                // 该课程全部完成
                LegacyState.markCourseCompleted(course.courseId);
                Logger.notice(`课程【${course.name}】所有可刷视频已完成！`);
            }

            if (hasLeasedCourse) {
                Logger.info("勾选课程中剩余未学章节正由同浏览器其他标签学习，30 秒后复查...");
                this.ui.updateStatus("等待其他标签完成剩余章节 (30s 后复查)...");
                this._waitTimer = setTimeout(() => {
                    this._waitTimer = null;
                    if (LegacyState.isRunning()) {
                        this._advanceToNextNode();
                    }
                }, LEASE_WAIT_RETRY_MS);
                return;
            }

            // 全部勾选课程刷完
            LegacyState.setRunning(false);
            LegacyState.setCurrentNode(null);
            this.keeper.stop();
            this.ui.syncLegacyControls();
            this.ui.updateStatus("全部勾选课程已刷完！");
            Logger.notice("所有已勾选课程的视频全部刷课完成！");
            this.ui.notify("刷课完成", "所有已勾选课程均已学习完成！");
        } catch (err) {
            if (err instanceof OfflineError) {
                await this.onlineGuard.handleOffline(err.message);
                return;
            }
            Logger.error(`查询下一章节失败：${err.message}，10 秒后重试`);
            this.ui.updateStatus("章节查询异常，10 秒后重试...");
            this._waitTimer = setTimeout(() => {
                this._waitTimer = null;
                if (LegacyState.isRunning()) {
                    this._advanceToNextNode();
                }
            }, 10000);
        } finally {
            this._advancing = false;
        }
    }

    /* ==================== 视频章节页播放、租约续期、进度核对与停滞重连 ==================== */

    async _startNodeSession() {
        if (!LegacyState.isRunning()) return;
        this._clearRuntimeTimers();
        this._endedHandling = false;
        this._nonVideoSkipping = false;
        this._recovering = false;

        // 兜底确保旧壳视频页的 jQuery.ajaxPrefilter 上报守护与后台防假暂停已挂载
        installStudyAjaxGuard();
        installBackgroundPauseGuard();

        const urlParams = new URLSearchParams(window.location.search);
        const nodeId = urlParams.get("nodeId") || document.querySelector("#video-nodeId")?.value?.trim() || "";
        const savedMeta = LegacyState.getCurrentNode();
        const courseId = urlParams.get("courseId")
            || savedMeta?.courseId
            || LegacyState.getSelectedCourseIds()[0]
            || "";

        if (!nodeId || !courseId) {
            Logger.warn("当前章节页缺少 courseId 或 nodeId，重新查询队列...");
            await this._advanceToNextNode();
            return;
        }

        // 同浏览器多标签防撞节：若当前节已被其他活跃标签认领，直接切换下一节
        if (LegacyState.isLeasedByOtherTab(nodeId)) {
            Logger.warn(`当前章节（${nodeId}）正由其他标签学习，自动切换至其他未完成章节`);
            await this._advanceToNextNode();
            return;
        }
        LegacyState.claimNodeLease(nodeId, courseId);

        this._nodeId = String(nodeId);
        this._nodeCourseId = String(courseId);
        this._nodePage = (savedMeta && savedMeta.nodeId === this._nodeId && savedMeta.page)
            ? savedMeta.page
            : (LegacyState.getCoursePage(courseId) || 1);
        this._nodeTotalSec = (savedMeta && savedMeta.nodeId === this._nodeId) ? (Number(savedMeta.totalSec) || 0) : 0;
        this._nodeViewedSec = (savedMeta && savedMeta.nodeId === this._nodeId) ? (Number(savedMeta.viewedSec) || 0) : 0;
        this._nodeStartedAt = Date.now();
        this._stallProbes = 0;

        const prevSavedViewed = LegacyState.getNodeLastViewed(this._nodeId);
        if (this._nodeViewedSec > prevSavedViewed) {
            LegacyState.setNodeLastViewed(this._nodeId, this._nodeViewedSec);
            LegacyState.clearNodeRetry(this._nodeId);
        }
        this._lastObservedViewedSec = Math.max(this._nodeViewedSec, prevSavedViewed);

        const title = (savedMeta && savedMeta.nodeId === this._nodeId && savedMeta.name)
            || document.querySelector("h1")?.innerText?.trim()
            || `章节 ${nodeId}`;
        const progressLabel = this._nodeTotalSec > 0
            ? `已学 ${formatDuration(this._lastObservedViewedSec)} / ${formatDuration(this._nodeTotalSec)}`
            : "时长检测中";
        Logger.info(`开始刷课：${title}（第 ${this._nodePage} 页，${progressLabel}）`);

        const guard = getStudyGuardSnapshot();
        const guardParts = [];
        if (guard.tickHooked || guard.reportHooked) guardParts.push("Worker 后台计时");
        if (guard.ajaxGuardInstalled) guardParts.push("上报防超前校准");
        if (guard.bgPauseGuardInstalled) guardParts.push("后台防假暂停");
        if (guardParts.length > 0) {
            Logger.info(`后台学时守护已生效：${guardParts.join(" + ")}`);
        }
        this.ui.updateStatus(`刷课中：${title}`);

        // 开启后台防降频保活（作为 Web Worker 之外的 Tab Discarding 辅助防线）
        this.keeper.start();

        // 1. 每 15 秒续约当前节点租约（Worker 定时器）
        this._stopLeaseLoop = createWorkerInterval(() => {
            if (!LegacyState.isRunning()) return;
            LegacyState.renewNodeLease(this._nodeId, this._nodeCourseId);
        }, LEASE_RENEW_MS);

        // 2. 每 45 秒只查本节所在单页：viewedDuration >= videoDuration 立即切下一节，连续无增长则刷新重建会话
        this._stopProbeLoop = createWorkerInterval(() => {
            this._probeCurrentNodeProgress();
        }, PROGRESS_PROBE_MS);

        // 3. 每秒检查验证码弹窗、锁定弹窗、视频暂停拉起与用户显式设置的全局最长停留时间
        await Utils.pause(2);
        if (!LegacyState.isRunning()) return;

        this._stopPlayLoop = createWorkerInterval(() => {
            this._tickVideoPlayLoop();
        }, CONFIG.THRESHOLDS.CAPTCHA_CHECK_INTERVAL);
    }

    async _tickVideoPlayLoop() {
        if (!LegacyState.isRunning() || this._endedHandling || this._advancing || this._recovering) return;
        if (this.captchaHandler.isRecognizing) return;

        // 仅尊重用户主动配置的全局最大停留时间（设为 0 则不限制，全由学时停滞检测与完成判定控制）
        if (this._isGlobalTimeoutReached()) {
            await this._handleGlobalTimeout();
            return;
        }

        const layer = document.querySelector(SELECTORS.CAPTCHA_LAYER);
        const isRealCaptcha = layer && layer.querySelector("img") && layer.querySelector("input");
        if (isRealCaptcha && layer.offsetParent !== null) {
            await this.captchaHandler.checkAndSolve();
            return;
        }

        if (layer && !isRealCaptcha && layer.offsetParent !== null) {
            const content = layer.innerText || "";
            const confirmBtn = layer.parentNode?.querySelector(".layui-layer-btn0");
            if (/未开放|尚未开放|锁定|请先学习|未开启/.test(content)) {
                Logger.warn(`检测到章节锁定弹窗：${content}，跳过该章节`);
                if (confirmBtn) confirmBtn.click();
                LegacyState.addBlockedNode(this._nodeId);
                await Utils.pause(1);
                await this._advanceToNextNode();
                return;
            }
            if (/登录超时|请重新登录|异地登录|已下线/.test(content)) {
                if (confirmBtn) confirmBtn.click();
                await this.onlineGuard.handleOffline(`弹窗提示：${content}`);
                return;
            }
            if (confirmBtn) {
                Logger.info("拦截到系统提示弹窗，自动确认关闭");
                confirmBtn.click();
            }
            return;
        }

        const video = document.querySelector(SELECTORS.VIDEO);
        if (video) {
            if (!this._nodeTotalSec && Number.isFinite(video.duration) && video.duration > 0) {
                this._nodeTotalSec = Math.ceil(video.duration);
            }
            if (video.paused && !video.ended) {
                await this.videoPlayer.start();
            } else if (this.ui.panel && this.ui.panel.textContent.includes("验证码")) {
                this.ui.updateStatus("视频播放中...");
            }
            return;
        }

        // 无视频元素：检测是否为作业/考试/非视频页并跳过
        const isNonVideo = !document.querySelector(".detmain-tabs .ico1") && (
            Array.from(document.querySelectorAll("button span, .detmain-tabs .item span")).some(el =>
                /考试|作业|练习|测验|资料/.test(el.innerText || "")
            ) || !!document.querySelector(".ico3, .ico4")
        );
        if (isNonVideo && !this._nonVideoSkipping) {
            this._nonVideoSkipping = true;
            Logger.warn("当前页面为非视频章节，自动跳过...");
            LegacyState.addBlockedNode(this._nodeId);
            await Utils.pause(2);
            await this._advanceToNextNode();
        }
    }

    _isGlobalTimeoutReached() {
        const globalMin = ConfigManager.timeoutMinutes;
        if (!globalMin || globalMin <= 0 || !this._nodeStartedAt) return false;
        return (Date.now() - this._nodeStartedAt) / 1000 >= globalMin * 60;
    }

    /** 定时只查本节所在单页：学时满（viewedDuration >= videoDuration）即切下一节；连续停滞则刷新重连 */
    async _probeCurrentNodeProgress() {
        if (!LegacyState.isRunning() || this._endedHandling || this._advancing || this._recovering) return;
        try {
            const item = await this._querySingleNodeState(this._nodeCourseId, this._nodeId, this._nodePage);
            if (!item || !LegacyState.isRunning()) return;

            const total = parseDurationToSeconds(item.videoDuration);
            const viewed = parseDurationToSeconds(item.viewedDuration);
            if (total > 0) this._nodeTotalSec = total;
            if (viewed > this._nodeViewedSec) this._nodeViewedSec = viewed;

            if (isItemCompleted(item)) {
                const detail = total > 0
                    ? `${formatDuration(viewed)} / ${formatDuration(total)}`
                    : "已完成";
                Logger.info(`进度核对：本节【${(item.name || "").trim()}】学时已满（${detail}），切换下一节`);
                LegacyState.clearNodeProgressTrack(this._nodeId);
                await this._advanceToNextNode();
                return;
            }

            // 只要服务端已学秒数有推进，就重置停滞与无增长计数，绝不打断正在正常涨学时的视频
            if (viewed > this._lastObservedViewedSec) {
                this._lastObservedViewedSec = viewed;
                this._stallProbes = 0;
                LegacyState.setNodeLastViewed(this._nodeId, viewed);
                LegacyState.clearNodeRetry(this._nodeId);
                return;
            }

            // 验证码处理期间或前端刚完成有效上报时，不计入停滞
            const guard = getStudyGuardSnapshot();
            if (this.captchaHandler.isRecognizing || guard.awaitingCaptcha) {
                return;
            }
            if (guard.lastGrowthAt > 0 && Date.now() - guard.lastGrowthAt < STUDY_GUARD_RECENT_GROWTH_MS) {
                return;
            }

            this._stallProbes++;
            const remainText = total > 0
                ? `${formatDuration(viewed)} / ${formatDuration(total)}`
                : `${formatDuration(viewed)}`;
            Logger.warn(`进度探测：学时暂未增长（${remainText}，连续 ${this._stallProbes}/${MAX_STALL_PROBES} 次）`);
            if (this._stallProbes >= MAX_STALL_PROBES) {
                await this._handleStudyAnomaly(`已学时长连续 ${MAX_STALL_PROBES} 轮探测未增长`, false);
            }
        } catch (err) {
            if (err instanceof OfflineError) {
                await this.onlineGuard.handleOffline(err.message);
            }
        }
    }

    /** 响应 StudyGuard 上报异常或探测停滞：先核对一次服务端进度，未满则刷新重建干净会话 */
    async _handleStudyAnomaly(reason, forceImmediateReload = false) {
        if (this._endedHandling || this._advancing || this._recovering || !LegacyState.isRunning()) return;
        this._recovering = true;
        this._clearRuntimeTimers();

        Logger.warn(`${reason}，正在核对服务端学时并准备重建会话...`);
        try {
            const item = await this._querySingleNodeState(this._nodeCourseId, this._nodeId, this._nodePage);
            if (!LegacyState.isRunning()) return;
            if (item && isItemCompleted(item)) {
                Logger.info("核对结果：本节学时已满，直接切换下一节");
                LegacyState.clearNodeProgressTrack(this._nodeId);
                this._recovering = false;
                await this._advanceToNextNode();
                return;
            }
            await this._reloadForSupplement(reason, item, forceImmediateReload);
        } catch (err) {
            if (err instanceof OfflineError) {
                await this.onlineGuard.handleOffline(err.message);
                return;
            }
            Logger.warn(`异常核对失败（${err.message}），刷新页面重连...`);
            await Utils.pause(1.5);
            window.location.reload();
        } finally {
            this._recovering = false;
        }
    }

    /** 用户配置的全局页面最长停留时间到达：核对服务端进度，未满刷新补刷，绝不跳过未满章节 */
    async _handleGlobalTimeout() {
        const mins = ConfigManager.timeoutMinutes;
        await this._handleStudyAnomaly(`当前页停留已达设置的 ${mins} 分钟上限`, true);
    }

    /**
     * 统一刷新补刷逻辑：
     * - 补刷一律整页 reload，重新获取干净的 studyId / beginTime / totalTime / playState；
     * - 只要本轮学时较上一轮有实打实增长，就清零无增长计数，一直补到 viewedDuration >= videoDuration；
     * - 仅当连续 MAX_NO_GROWTH_RELOADS 次刷新完全 0 增长时停止刷课并告警，绝不静默跳过漏刷。
     */
    async _reloadForSupplement(reason, item, ignoreNoGrowthLimit = false) {
        const total = parseDurationToSeconds(item?.videoDuration) || this._nodeTotalSec;
        const viewed = parseDurationToSeconds(item?.viewedDuration);
        const prevSaved = LegacyState.getNodeLastViewed(this._nodeId);
        const progressText = total > 0
            ? `${formatDuration(viewed)} / ${formatDuration(total)}`
            : `${formatDuration(viewed)}`;

        if (viewed > prevSaved) {
            LegacyState.setNodeLastViewed(this._nodeId, viewed);
            LegacyState.clearNodeRetry(this._nodeId);
            Logger.info(`${reason}（当前 ${progressText}，较上轮已增长），刷新页面继续补刷至学时满...`);
            this.ui.updateStatus(`学时未满（${progressText}），刷新补刷...`);
            await Utils.pause(1.5);
            window.location.reload();
            return;
        }

        if (ignoreNoGrowthLimit) {
            Logger.warn(`${reason}（当前 ${progressText}），刷新页面重建干净会话...`);
            this.ui.updateStatus("刷新页面重建学时会话...");
            await Utils.pause(1.5);
            window.location.reload();
            return;
        }

        const noGrowthReloads = LegacyState.incrementNodeRetry(this._nodeId);
        if (noGrowthReloads < MAX_NO_GROWTH_RELOADS) {
            Logger.warn(
                `${reason}（当前 ${progressText}，连续无增长 ${noGrowthReloads}/${MAX_NO_GROWTH_RELOADS}），刷新页面重新补刷...`
            );
            this.ui.updateStatus(`学时未增长，刷新重连 (${noGrowthReloads}/${MAX_NO_GROWTH_RELOADS})...`);
            await Utils.pause(1.5);
            window.location.reload();
            return;
        }

        Logger.error(
            `本节连续 ${MAX_NO_GROWTH_RELOADS} 次刷新后学时仍未增长（${progressText}），为防漏刷已暂停，请检查该章节或网络状态`
        );
        this.ui.notify("刷课暂停提醒", `当前章节连续多次刷新学时无增长（${progressText}），请检查页面状态`);
        this.stop("连续多次刷新学时无增长，已暂停等待人工确认");
    }

    /** 视频播完：等待 5 秒让末次学时上报落库，核对 viewedDuration >= videoDuration，未满则刷新补刷 */
    async _onVideoEnded() {
        if (this._endedHandling || this._advancing || this._recovering || !LegacyState.isRunning()) return;
        this._endedHandling = true;
        this._clearRuntimeTimers();

        this.ui.updateStatus(`本节播放结束，等待 ${ENDED_SETTLE_SEC} 秒确认学时落库...`);
        Logger.info(`本节视频播放结束，等待 ${ENDED_SETTLE_SEC} 秒确认服务端进度...`);
        await Utils.pause(ENDED_SETTLE_SEC);
        if (!LegacyState.isRunning()) {
            this._endedHandling = false;
            return;
        }

        try {
            const item = await this._querySingleNodeState(this._nodeCourseId, this._nodeId, this._nodePage);
            if (item && isItemCompleted(item)) {
                const total = parseDurationToSeconds(item.videoDuration);
                const viewed = parseDurationToSeconds(item.viewedDuration);
                const detail = total > 0
                    ? `${formatDuration(viewed)} / ${formatDuration(total)}`
                    : "已完成";
                Logger.info(`服务端已确认本节学时达标（${detail}），继续获取下一个未完成章节`);
                LegacyState.clearNodeProgressTrack(this._nodeId);
                this._endedHandling = false;
                await this._advanceToNextNode();
                return;
            }

            if (!item) {
                Logger.warn("播完核对未在当前页接口中找到该节记录，刷新页面重新确认...");
                await Utils.pause(1.5);
                window.location.reload();
                return;
            }

            // 小缺口收尾（如 06:05 / 06:07 只差几秒，且服务端已标「已学」）：真实等待足额墙上时间补齐尾秒，免去刷新重播
            const total = parseDurationToSeconds(item.videoDuration);
            const viewed = parseDurationToSeconds(item.viewedDuration);
            const gap = total > 0 ? Math.max(0, total - viewed) : 0;
            if (gap > 0 && gap <= TAIL_TOPUP_MAX_GAP_SEC && isItemMarkedLearned(item)) {
                this.ui.updateStatus(`本节仅差 ${gap} 秒，补齐尾段学时中...`);
                const toppedUp = await topUpTailStudyTime(this._nodeId, gap);
                if (!LegacyState.isRunning()) return;
                if (toppedUp) {
                    await Utils.pause(2);
                    if (!LegacyState.isRunning()) return;
                    const recheck = await this._querySingleNodeState(this._nodeCourseId, this._nodeId, this._nodePage);
                    if (recheck && isItemCompleted(recheck)) {
                        const rTotal = parseDurationToSeconds(recheck.videoDuration);
                        const rViewed = parseDurationToSeconds(recheck.viewedDuration);
                        Logger.info(
                            `尾段学时补齐成功（${formatDuration(rViewed)} / ${formatDuration(rTotal)}），切换下一节`
                        );
                        LegacyState.clearNodeProgressTrack(this._nodeId);
                        this._endedHandling = false;
                        await this._advanceToNextNode();
                        return;
                    }
                    if (recheck) {
                        await this._reloadForSupplement("尾段补齐后仍未满学时", recheck, false);
                        return;
                    }
                }
            }

            await this._reloadForSupplement("本节播放结束但学时未满", item, false);
        } catch (err) {
            if (err instanceof OfflineError) {
                await this.onlineGuard.handleOffline(err.message);
                return;
            }
            Logger.warn(`播完核对失败（${err.message}），刷新页面重新确认本节进度...`);
            await Utils.pause(2);
            window.location.reload();
        } finally {
            this._endedHandling = false;
        }
    }

    async _querySingleNodeState(courseId, nodeId, page) {
        const data = await this._fetchStudyRecordPage(courseId, page);
        const found = data.list.find(it => String(it.id) === String(nodeId));
        return found || null;
    }

    async _handleErrorPage() {
        const errorMsg = document.querySelector("#error-main .name")?.innerText
            || document.querySelector(".name")?.innerText
            || "";
        if (!LegacyState.isRunning()) {
            this.ui.updateStatus(`页面提示：${errorMsg || "遇到错误页"}`);
            return;
        }

        const currentNodeId = new URLSearchParams(window.location.search).get("nodeId")
            || LegacyState.getCurrentNode()?.nodeId;
        if (currentNodeId) {
            Logger.warn(`遇到错误页（${errorMsg}），跳过章节 ${currentNodeId}`);
            LegacyState.addBlockedNode(currentNodeId);
        }
        this.ui.updateStatus("章节异常，切换下一未完成章节...");
        await Utils.pause(2);
        await this._advanceToNextNode();
    }
}
