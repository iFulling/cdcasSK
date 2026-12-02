/**
 * 旧壳多标签状态管理、跨页会话持久化与同浏览器节点租约协调。
 *
 * 设计边界：
 * - 登录页若未勾「保持登录状态」，平台会在登录成功后调用 `localStorage.clear()`，
 *   因此跨登录或跨标签的持久化一律放 `GM_*`，本标签会话放 `sessionStorage`。
 * - 同浏览器多标签刷同一账号时，每个标签有独立 `tabId` 和独立运行态/已选课程，
 *   通过共享的节点租约表避免多个标签抢刷同一个视频小节。
 * - 人工进入 `/user/login` 时递增登录世代号 `epoch`，通知所有同源标签清空已选课程；
 *   脚本触发的掉线自动重登不递增 `epoch`，从而保留队列并在登录后自动续刷。
 */

const SESSION_KEYS = {
    TAB_ID: "sk_legacy_tab_id",
    STATE: "sk_legacy_tab_state",
    RELOGIN_PENDING: "sk_legacy_relogin_pending",
    NEED_GOTO_INDEX: "sk_legacy_need_goto_index",
    INDEX_SCAN: "sk_legacy_index_scan",
};

/** 租约有效时长（毫秒），窗口关闭后自动过期释放 */
const LEASE_TTL_MS = 60 * 1000;
/** 掉线重登协调锁时长（毫秒），避免同浏览器多个标签同时抢登 */
const RELOGIN_LOCK_TTL_MS = 90 * 1000;

function hostKey(suffix) {
    return `sk_legacy_${suffix}_${window.location.host}`;
}

function createDefaultTabState(epoch = 0) {
    return {
        epoch,
        running: false,
        selectedCourseIds: [],
        brushOrder: "asc", // "asc" 正序 | "desc" 倒序
        coursePages: {},   // { [courseId]: number }
        completedCourseIds: [],
        blockedNodes: [],
        retryCounts: {},       // { [nodeId]: number } 连续无增长刷新次数
        lastViewedByNode: {},  // { [nodeId]: number } 上次服务端确认的已学秒数
        currentNode: null,     // { courseId, nodeId, name, page, totalSec, viewedSec, startedAt }
    };
}

function safeParse(raw, fallback) {
    if (!raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

export class LegacyState {
    /** 当前标签页唯一 ID，同标签跨页跳转保持不变，新标签独立生成 */
    static getTabId() {
        let id = sessionStorage.getItem(SESSION_KEYS.TAB_ID);
        if (!id) {
            id = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            sessionStorage.setItem(SESSION_KEYS.TAB_ID, id);
        }
        return id;
    }

    static getLoginEpoch() {
        return Number(GM_getValue(hostKey("login_epoch"), 0)) || 0;
    }

    static bumpLoginEpoch() {
        const next = this.getLoginEpoch() + 1;
        GM_setValue(hostKey("login_epoch"), next);
        return next;
    }

    /** 读取当前标签页状态；若登录世代已更新（人工重登/切号），自动清空已选与运行态 */
    static getTabState() {
        const latestEpoch = this.getLoginEpoch();
        const saved = safeParse(sessionStorage.getItem(SESSION_KEYS.STATE), null);
        if (!saved || saved.epoch !== latestEpoch) {
            const fresh = createDefaultTabState(latestEpoch);
            this._saveTabState(fresh);
            return fresh;
        }
        return {
            ...createDefaultTabState(latestEpoch),
            ...saved,
            coursePages: { ...(saved.coursePages || {}) },
            retryCounts: { ...(saved.retryCounts || {}) },
            lastViewedByNode: { ...(saved.lastViewedByNode || {}) },
            selectedCourseIds: Array.isArray(saved.selectedCourseIds) ? [...saved.selectedCourseIds] : [],
            completedCourseIds: Array.isArray(saved.completedCourseIds) ? [...saved.completedCourseIds] : [],
            blockedNodes: Array.isArray(saved.blockedNodes) ? [...saved.blockedNodes] : [],
        };
    }

    static _saveTabState(state) {
        sessionStorage.setItem(SESSION_KEYS.STATE, JSON.stringify(state));
        return state;
    }

    static updateTabState(updater) {
        const current = this.getTabState();
        const next = typeof updater === "function" ? updater(current) : { ...current, ...updater };
        return this._saveTabState(next);
    }

    /** 人工进入登录页：清空全局缓存与本标签已选课程，并递增世代号通知其他标签 */
    static onManualLoginVisit() {
        const nextEpoch = this.bumpLoginEpoch();
        GM_setValue(hostKey("courses"), { accountId: "", updatedAt: 0, courses: [] });
        GM_deleteValue(hostKey("leases"));
        this._saveTabState(createDefaultTabState(nextEpoch));
        this.clearIndexScan();
        this.setNeedGotoIndex(true);
    }

    /** 当前页面学号变化（例如手动切换了账号）时清空旧缓存与已选课程 */
    static syncAccountId(accountId) {
        if (!accountId) return false;
        const stored = this.getCoursesStore();
        if (stored.accountId && stored.accountId !== accountId) {
            const nextEpoch = this.bumpLoginEpoch();
            GM_setValue(hostKey("courses"), { accountId, updatedAt: 0, courses: [] });
            GM_deleteValue(hostKey("leases"));
            this._saveTabState(createDefaultTabState(nextEpoch));
            return true;
        }
        return false;
    }

    static getCoursesStore() {
        const raw = GM_getValue(hostKey("courses"), null);
        if (!raw || typeof raw !== "object") {
            return { accountId: "", updatedAt: 0, courses: [] };
        }
        return {
            accountId: raw.accountId || "",
            updatedAt: Number(raw.updatedAt) || 0,
            courses: Array.isArray(raw.courses) ? raw.courses : [],
        };
    }

    /** 是否已经完成过个人中心课程扫描（用于区分“未获取”与“该账号课程已全部完成”） */
    static hasScannedCourses() {
        return this.getCoursesStore().updatedAt > 0;
    }

    /** 获取当前站点已采集到的未完成课程列表 */
    static getAvailableCourses() {
        return this.getCoursesStore().courses;
    }

    /** 保存完整未完成课程列表：保留用户已调整的顺序，并过滤掉已不在列表中的勾选课程 */
    static saveAvailableCourses(courses, accountId = "") {
        const incoming = Array.isArray(courses) ? courses : [];
        const prevStore = this.getCoursesStore();
        const incomingById = new Map(incoming.map(c => [String(c.courseId), c]));
        const ordered = [];
        const seen = new Set();

        // 先按旧列表顺序保留仍存在的课程，避免用户手动排好的顺序被刷新打乱
        for (const prev of prevStore.courses) {
            const cid = String(prev.courseId);
            if (incomingById.has(cid) && !seen.has(cid)) {
                ordered.push(incomingById.get(cid));
                seen.add(cid);
            }
        }
        for (const item of incoming) {
            const cid = String(item.courseId);
            if (!seen.has(cid)) {
                ordered.push(item);
                seen.add(cid);
            }
        }

        const finalAccountId = accountId || prevStore.accountId || "";
        GM_setValue(hostKey("courses"), {
            accountId: finalAccountId,
            updatedAt: Date.now(),
            courses: ordered,
        });
        const orderIndex = new Map(ordered.map((c, idx) => [String(c.courseId), idx]));
        this.updateTabState(state => ({
            ...state,
            selectedCourseIds: state.selectedCourseIds
                .filter(id => orderIndex.has(String(id)))
                .sort((a, b) => orderIndex.get(String(a)) - orderIndex.get(String(b))),
        }));
    }

    /** 增量合并当前页采集到的课程（用于用户手动访问个人中心任意页时实时刷新） */
    static mergeAvailableCourses(pageCourses, completedIdsOnPage = [], accountId = "") {
        const store = this.getCoursesStore();
        const map = new Map();
        for (const item of store.courses) {
            map.set(String(item.courseId), item);
        }
        for (const doneId of completedIdsOnPage) {
            map.delete(String(doneId));
        }
        for (const item of pageCourses) {
            map.set(String(item.courseId), item);
        }
        this.saveAvailableCourses(Array.from(map.values()), accountId);
    }

    /** 仅在点击上下按钮时调整界面课程顺序，并同步更新已选课程的刷课执行顺序 */
    static moveAvailableCourse(courseId, delta) {
        const store = this.getCoursesStore();
        const list = [...store.courses];
        const cid = String(courseId);
        const idx = list.findIndex(c => String(c.courseId) === cid);
        const targetIdx = idx + delta;
        if (idx === -1 || targetIdx < 0 || targetIdx >= list.length) return false;

        [list[idx], list[targetIdx]] = [list[targetIdx], list[idx]];
        GM_setValue(hostKey("courses"), {
            ...store,
            courses: list,
        });

        const orderIndex = new Map(list.map((c, i) => [String(c.courseId), i]));
        this.updateTabState(state => ({
            ...state,
            selectedCourseIds: [...state.selectedCourseIds]
                .filter(id => orderIndex.has(String(id)))
                .sort((a, b) => orderIndex.get(String(a)) - orderIndex.get(String(b))),
        }));
        return true;
    }

    static getSelectedCourseIds() {
        return this.getTabState().selectedCourseIds;
    }

    static getSelectedCourses() {
        const ids = this.getSelectedCourseIds();
        const byId = new Map(this.getAvailableCourses().map(c => [String(c.courseId), c]));
        return ids.map(id => byId.get(String(id)) || { courseId: String(id), name: `课程 ${id}`, progress: 0 });
    }

    static setSelectedCourseIds(ids) {
        const available = this.getAvailableCourses();
        const orderIndex = new Map(available.map((c, i) => [String(c.courseId), i]));
        const normalized = Array.from(new Set((ids || []).map(id => String(id)).filter(Boolean)))
            .sort((a, b) => {
                const ia = orderIndex.has(a) ? orderIndex.get(a) : Number.MAX_SAFE_INTEGER;
                const ib = orderIndex.has(b) ? orderIndex.get(b) : Number.MAX_SAFE_INTEGER;
                return ia - ib;
            });
        this.updateTabState(state => ({
            ...state,
            selectedCourseIds: normalized,
            completedCourseIds: state.completedCourseIds.filter(id => normalized.includes(String(id))),
        }));
    }

    static getBrushOrder() {
        return this.getTabState().brushOrder === "desc" ? "desc" : "asc";
    }

    static setBrushOrder(order) {
        const normalized = order === "desc" ? "desc" : "asc";
        this.updateTabState(state => {
            if (state.brushOrder === normalized) return state;
            return {
                ...state,
                brushOrder: normalized,
                // 切换遍历方向后重置页码游标，避免沿用反方向残留页码
                coursePages: {},
            };
        });
    }

    static isRunning() {
        return !!this.getTabState().running;
    }

    static setRunning(running) {
        this.updateTabState(state => ({
            ...state,
            running: !!running,
        }));
    }

    static getCoursePage(courseId) {
        const page = this.getTabState().coursePages[String(courseId)];
        return Number.isInteger(page) && page >= 1 ? page : null;
    }

    static setCoursePage(courseId, page) {
        this.updateTabState(state => ({
            ...state,
            coursePages: {
                ...state.coursePages,
                [String(courseId)]: page,
            },
        }));
    }

    static markCourseCompleted(courseId) {
        const cid = String(courseId);
        this.updateTabState(state => {
            const completed = state.completedCourseIds.includes(cid)
                ? state.completedCourseIds
                : [...state.completedCourseIds, cid];
            return {
                ...state,
                completedCourseIds: completed,
                currentNode: state.currentNode?.courseId === cid ? null : state.currentNode,
            };
        });
    }

    static isCourseCompleted(courseId) {
        return this.getTabState().completedCourseIds.includes(String(courseId));
    }

    static resetCompletedCourses() {
        this.updateTabState(state => ({
            ...state,
            completedCourseIds: [],
            coursePages: {},
            blockedNodes: [],
            retryCounts: {},
            lastViewedByNode: {},
        }));
    }

    static addBlockedNode(nodeId) {
        const nid = String(nodeId);
        if (!nid) return;
        this.updateTabState(state => ({
            ...state,
            blockedNodes: state.blockedNodes.includes(nid) ? state.blockedNodes : [...state.blockedNodes, nid],
        }));
    }

    static isBlockedNode(nodeId) {
        return this.getTabState().blockedNodes.includes(String(nodeId));
    }

    static incrementNodeRetry(nodeId) {
        const nid = String(nodeId);
        let count = 0;
        this.updateTabState(state => {
            count = (Number(state.retryCounts[nid]) || 0) + 1;
            return {
                ...state,
                retryCounts: { ...state.retryCounts, [nid]: count },
            };
        });
        return count;
    }

    static clearNodeRetry(nodeId) {
        const nid = String(nodeId);
        this.updateTabState(state => {
            const next = { ...state.retryCounts };
            delete next[nid];
            return { ...state, retryCounts: next };
        });
    }

    static getNodeLastViewed(nodeId) {
        return Number(this.getTabState().lastViewedByNode[String(nodeId)]) || 0;
    }

    static setNodeLastViewed(nodeId, sec) {
        const nid = String(nodeId);
        const val = Math.max(0, Number(sec) || 0);
        this.updateTabState(state => ({
            ...state,
            lastViewedByNode: {
                ...state.lastViewedByNode,
                [nid]: Math.max(Number(state.lastViewedByNode[nid]) || 0, val),
            },
        }));
    }

    static clearNodeProgressTrack(nodeId) {
        const nid = String(nodeId);
        this.updateTabState(state => {
            const nextRetry = { ...state.retryCounts };
            const nextViewed = { ...state.lastViewedByNode };
            delete nextRetry[nid];
            delete nextViewed[nid];
            return { ...state, retryCounts: nextRetry, lastViewedByNode: nextViewed };
        });
    }

    static getCurrentNode() {
        return this.getTabState().currentNode;
    }

    static setCurrentNode(meta) {
        this.updateTabState(state => ({
            ...state,
            currentNode: meta ? { ...meta } : null,
        }));
    }

    /* ==================== 登录后跳转与自动翻页采课标记 ==================== */

    static isNeedGotoIndex() {
        return sessionStorage.getItem(SESSION_KEYS.NEED_GOTO_INDEX) === "1";
    }

    static setNeedGotoIndex(val) {
        if (val) {
            sessionStorage.setItem(SESSION_KEYS.NEED_GOTO_INDEX, "1");
        } else {
            sessionStorage.removeItem(SESSION_KEYS.NEED_GOTO_INDEX);
        }
    }

    static getIndexScan() {
        return safeParse(sessionStorage.getItem(SESSION_KEYS.INDEX_SCAN), null);
    }

    static setIndexScan(scan) {
        if (scan) {
            sessionStorage.setItem(SESSION_KEYS.INDEX_SCAN, JSON.stringify(scan));
        } else {
            sessionStorage.removeItem(SESSION_KEYS.INDEX_SCAN);
        }
    }

    static clearIndexScan() {
        sessionStorage.removeItem(SESSION_KEYS.INDEX_SCAN);
    }

    /* ==================== 掉线自动重登的一次性标记与多标签协调锁 ==================== */

    static isReloginPending() {
        return sessionStorage.getItem(SESSION_KEYS.RELOGIN_PENDING) === "1";
    }

    static setReloginPending(val) {
        if (val) {
            sessionStorage.setItem(SESSION_KEYS.RELOGIN_PENDING, "1");
        } else {
            sessionStorage.removeItem(SESSION_KEYS.RELOGIN_PENDING);
        }
    }

    static getReloginLock() {
        const lock = GM_getValue(hostKey("relogin_lock"), null);
        if (!lock || typeof lock !== "object") return null;
        if (Date.now() > Number(lock.expiresAt || 0)) {
            GM_deleteValue(hostKey("relogin_lock"));
            return null;
        }
        return lock;
    }

    /** 抢占同浏览器掉线重登锁，避免多标签同时跳登录页互踢 */
    static acquireReloginLock() {
        const tabId = this.getTabId();
        const existing = this.getReloginLock();
        if (existing && existing.tabId !== tabId) {
            return false;
        }
        GM_setValue(hostKey("relogin_lock"), {
            tabId,
            expiresAt: Date.now() + RELOGIN_LOCK_TTL_MS,
        });
        return true;
    }

    static releaseReloginLock() {
        const tabId = this.getTabId();
        const existing = this.getReloginLock();
        if (!existing || existing.tabId === tabId) {
            GM_deleteValue(hostKey("relogin_lock"));
        }
    }

    /* ==================== 同浏览器多标签节点租约锁 ==================== */

    static _readCleanLeases() {
        const raw = GM_getValue(hostKey("leases"), {});
        const now = Date.now();
        const cleaned = {};
        let changed = false;
        if (raw && typeof raw === "object") {
            for (const [nodeId, lease] of Object.entries(raw)) {
                if (lease && Number(lease.expiresAt) > now) {
                    cleaned[nodeId] = lease;
                } else {
                    changed = true;
                }
            }
        }
        if (changed) {
            GM_setValue(hostKey("leases"), cleaned);
        }
        return cleaned;
    }

    static isLeasedByOtherTab(nodeId) {
        const nid = String(nodeId);
        const tabId = this.getTabId();
        const leases = this._readCleanLeases();
        const lease = leases[nid];
        return !!(lease && lease.tabId !== tabId);
    }

    static claimNodeLease(nodeId, courseId = "") {
        const nid = String(nodeId);
        if (!nid) return false;
        const tabId = this.getTabId();
        const leases = this._readCleanLeases();
        const existing = leases[nid];
        if (existing && existing.tabId !== tabId) {
            return false;
        }
        // 先释放本标签之前持有的旧节点租约，避免跨节残留
        for (const [key, value] of Object.entries(leases)) {
            if (value.tabId === tabId && key !== nid) {
                delete leases[key];
            }
        }
        leases[nid] = {
            tabId,
            courseId: String(courseId || ""),
            expiresAt: Date.now() + LEASE_TTL_MS,
        };
        GM_setValue(hostKey("leases"), leases);
        return true;
    }

    static renewNodeLease(nodeId, courseId = "") {
        const nid = String(nodeId);
        if (!nid) return;
        const tabId = this.getTabId();
        const leases = this._readCleanLeases();
        const existing = leases[nid];
        if (existing && existing.tabId !== tabId) return;
        leases[nid] = {
            tabId,
            courseId: String(courseId || existing?.courseId || ""),
            expiresAt: Date.now() + LEASE_TTL_MS,
        };
        GM_setValue(hostKey("leases"), leases);
    }

    static releaseTabLeases() {
        const tabId = this.getTabId();
        const leases = this._readCleanLeases();
        let changed = false;
        for (const [key, value] of Object.entries(leases)) {
            if (value.tabId === tabId) {
                delete leases[key];
                changed = true;
            }
        }
        if (changed) {
            GM_setValue(hostKey("leases"), leases);
        }
    }
}
