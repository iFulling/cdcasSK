import { Logger } from "../core/logger.js";
import { Utils } from "../core/utils.js";
import { ConfigManager } from "../core/config-manager.js";
import { SHELL, detectShell } from "../core/shell.js";
import { LegacyState } from "./legacy-state.js";
import { createWorkerInterval } from "./background-keeper.js";

/**
 * 旧壳掉线检测与自动重登。
 *
 * - 每 5 分钟请求一次 `POST /user/online` 检测登录态；
 * - 掉线时，仅当开启「掉线自动登录」且配置了账号密码时自动处理；
 * - 同浏览器多标签同时掉线时，通过重登锁只让一个标签跳 `/user/login` 执行登录，
 *   其余标签轮询等待在线恢复后刷新续刷，避免多标签互踢或丢失视频页；
 * - 适配旧壳两种登录页款式（含或不含图形验证码），区分人工打开登录页与掉线重登。
 */

const ONLINE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const WAIT_OTHER_TAB_INTERVAL_MS = 10 * 1000;
const WAIT_OTHER_TAB_MAX_ROUNDS = 12;
const MAX_AUTO_LOGIN_ATTEMPTS = 4;

/** 覆盖受控输入框值并触发常见表单事件 */
function setInputValue(el, value) {
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) {
        setter.call(el, value);
    } else {
        el.value = value;
    }
    el.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        composed: true,
        data: value,
        inputType: "insertText",
    }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
}

export class OnlineGuard {
    constructor(ui, captchaHandler) {
        this.ui = ui;
        this.captchaHandler = captchaHandler;
        this._stopInterval = null;
        this._waitingRelogin = false;
        this._autoLoggingIn = false;
    }

    /** 启动旧壳 5 分钟在线心跳检测（登录页不启动） */
    start() {
        this.stop();
        if (detectShell() !== SHELL.LEGACY) return;
        if (window.location.href.includes("/login")) return;

        this._stopInterval = createWorkerInterval(() => {
            this.checkOnline();
        }, ONLINE_CHECK_INTERVAL_MS);
        Logger.info("已启动掉线检测（每 5 分钟检查一次在线状态）");
    }

    stop() {
        if (this._stopInterval) {
            this._stopInterval();
            this._stopInterval = null;
        }
    }

    /** 主动请求一次 /user/online，返回 true 表示在线，false 表示掉线，null 表示网络异常 */
    async probeOnline() {
        try {
            const url = new URL("/user/online", window.location.origin).toString();
            const res = await fetch(url, {
                method: "POST",
                credentials: "include",
                headers: {
                    accept: "application/json, text/javascript, */*; q=0.01",
                    "x-requested-with": "XMLHttpRequest",
                },
            });
            if (res.redirected && res.url.includes("/login")) {
                return false;
            }
            const text = await res.text();
            if (!text.trim().startsWith("{")) {
                return text.includes("loginForm") ? false : null;
            }
            const json = JSON.parse(text);
            if (json.status === false || Number(json.offline) === 1) {
                return false;
            }
            return json.status === true;
        } catch (err) {
            Logger.warn(`在线状态检测请求异常：${err.message}`);
            return null;
        }
    }

    async checkOnline() {
        if (this._waitingRelogin) return;
        if (window.location.href.includes("/login")) return;
        const online = await this.probeOnline();
        if (online === false) {
            await this.handleOffline("定时检测发现登录已超时");
        }
    }

    /** 处理掉线事件：支持被定时器或 study_record.json 接口异常触发 */
    async handleOffline(reason = "登录已失效") {
        if (this._waitingRelogin) return;
        if (window.location.href.includes("/login")) return;

        Logger.warn(`${reason}`);
        if (!ConfigManager.autoRelogin) {
            Logger.warn("未开启「掉线自动登录」，请手动重新登录");
            this.ui.updateStatus("登录已掉线，请手动重新登录");
            return;
        }
        if (!ConfigManager.loginAccount || !ConfigManager.loginPassword) {
            Logger.warn("已开启「掉线自动登录」，但未在自动化配置中填写账号和密码");
            this.ui.updateStatus("掉线自动登录失败：未填账号密码");
            return;
        }

        // 同浏览器多标签协调：仅由抢到锁的标签跳登录页，其余标签原地等待恢复
        if (LegacyState.acquireReloginLock()) {
            LegacyState.setReloginPending(true);
            Logger.info("准备跳转登录页执行掉线自动重登（将保留已选课程并自动续刷）...");
            this.ui.updateStatus("掉线，正在自动重新登录...");
            window.location.href = "/user/login";
            return;
        }

        this._waitingRelogin = true;
        Logger.info("检测到同浏览器其他标签正在自动重登，当前页面等待登录恢复...");
        this.ui.updateStatus("等待其他标签完成自动重登...");

        try {
            for (let i = 0; i < WAIT_OTHER_TAB_MAX_ROUNDS; i++) {
                await Utils.pause(WAIT_OTHER_TAB_INTERVAL_MS / 1000);
                const online = await this.probeOnline();
                if (online === true) {
                    Logger.info("登录态已恢复，刷新页面继续当前任务");
                    window.location.reload();
                    return;
                }
                if (!LegacyState.getReloginLock()) {
                    // 之前负责重登的标签锁已过期/释放，接手重登
                    break;
                }
            }
            if (LegacyState.acquireReloginLock()) {
                LegacyState.setReloginPending(true);
                Logger.warn("等待其他标签重登超时，由当前标签接手跳转登录页");
                window.location.href = "/user/login";
            }
        } finally {
            this._waitingRelogin = false;
        }
    }

    /**
     * 旧壳登录页处理：
     * - 人工进入登录页：清空已选课程列表（广播到同浏览器全部标签），并标记登录后去个人中心；
     * - 脚本触发掉线自动重登：保留已选课程和运行态，自动填账密、按需识验证码并提交登录。
     * @returns {boolean} 返回 true 表示已由掉线自动重登接管（调用方无需重复跑人工填表/验证码）
     */
    handleLoginPage() {
        if (detectShell() !== SHELL.LEGACY) return false;

        if (!LegacyState.isReloginPending()) {
            LegacyState.onManualLoginVisit();
            Logger.info("进入登录页：已清空已选课程列表，登录后将自动前往个人中心读取课程");
            return false;
        }

        if (!ConfigManager.autoRelogin || !ConfigManager.loginAccount || !ConfigManager.loginPassword) {
            LegacyState.setReloginPending(false);
            LegacyState.releaseReloginLock();
            Logger.warn("掉线自动重登条件不满足（开关关闭或缺少账号密码），已取消自动提交");
            return false;
        }

        this._runAutoLogin();
        return true;
    }

    async _runAutoLogin() {
        if (this._autoLoggingIn) return;
        this._autoLoggingIn = true;
        LegacyState.acquireReloginLock();
        Logger.info("掉线自动重登：正在填写账号密码并提交登录...");
        this.ui.updateStatus("掉线自动重登中...");

        try {
            const formReady = await this._waitForLoginForm();
            if (!formReady) {
                throw new Error("未找到登录表单（#loginForm / #username / #password）");
            }
            // 等平台自己的 $(function(){...}) 从 localStorage 回填完再覆盖，防止值被覆盖回去
            await Utils.pause(0.6);

            for (let attempt = 1; attempt <= MAX_AUTO_LOGIN_ATTEMPTS; attempt++) {
                if (!window.location.href.includes("/login")) return;

                const { userInput, passInput, submitBtn } = this._queryFormElements();
                if (!userInput || !passInput || !submitBtn) {
                    throw new Error("登录表单元素缺失");
                }

                setInputValue(userInput, ConfigManager.loginAccount);
                setInputValue(passInput, ConfigManager.loginPassword);

                const captchaReady = await this._fillCaptchaIfPresent(attempt > 1);
                if (!captchaReady) {
                    Logger.warn(`自动登录第 ${attempt}/${MAX_AUTO_LOGIN_ATTEMPTS} 次：验证码识别失败，准备重试`);
                    await Utils.pause(1);
                    continue;
                }

                Logger.info(`正在提交自动登录（第 ${attempt}/${MAX_AUTO_LOGIN_ATTEMPTS} 次）...`);
                submitBtn.click();

                const outcome = await this._waitLoginOutcome();
                if (outcome.status === "navigated") {
                    return;
                }
                if (outcome.status === "fatal") {
                    Logger.error(`自动登录中止：${outcome.message}`);
                    this.ui.updateStatus("自动登录失败（请检查账密）");
                    this.ui.notify("掉线自动登录失败", outcome.message);
                    LegacyState.setReloginPending(false);
                    LegacyState.releaseReloginLock();
                    return;
                }
                Logger.warn(`自动登录第 ${attempt} 次未通过：${outcome.message || "页面未跳转"}`);
                await Utils.pause(1.2);
            }

            Logger.error("自动登录多次重试仍未成功，请手动登录");
            this.ui.updateStatus("自动登录失败，请手动登录");
            this.ui.notify("掉线自动登录失败", "已达到最大重试次数，请检查登录页面");
            LegacyState.setReloginPending(false);
            LegacyState.releaseReloginLock();
        } catch (err) {
            Logger.error(`掉线自动登录异常：${err.message}`);
            this.ui.updateStatus("掉线自动登录异常");
            LegacyState.setReloginPending(false);
            LegacyState.releaseReloginLock();
        } finally {
            this._autoLoggingIn = false;
        }
    }

    _queryFormElements() {
        const form = document.querySelector("#loginForm") || document.querySelector("form");
        const userInput = document.querySelector("#username") || form?.querySelector('input[name="username"]');
        const passInput = document.querySelector("#password") || form?.querySelector('input[name="password"]');
        const submitBtn = form?.querySelector('input[type="submit"], button[type="submit"], .btn');
        return { form, userInput, passInput, submitBtn };
    }

    async _waitForLoginForm() {
        for (let i = 0; i < 30; i++) {
            const { userInput, passInput, submitBtn } = this._queryFormElements();
            if (userInput && passInput && submitBtn) return true;
            await Utils.pause(0.25);
        }
        return false;
    }

    /** 若登录页存在可见图形验证码则自动识别填入；无验证码款式直接返回 true */
    async _fillCaptchaIfPresent(refreshFirst) {
        const img = document.querySelector("#codeImg") || document.querySelector(".captcha-image img");
        const input = document.querySelector("#code") || document.querySelector('input[placeholder*="验证码"]');
        if (!img || !input || img.offsetParent === null || input.offsetParent === null) {
            return true;
        }
        if (refreshFirst) {
            img.click();
            await Utils.pause(1.5);
        }
        this.ui.updateStatus("自动登录：识别验证码...");
        const code = await this.captchaHandler.ocrEngine.recognize(img);
        if (!code) return false;
        Logger.info(`自动登录验证码识别结果：${code}`);
        setInputValue(input, code);
        return true;
    }

    /** 提交后等待最多 4 秒，识别是否跳转或弹出错误提示 */
    async _waitLoginOutcome() {
        for (let i = 0; i < 8; i++) {
            await Utils.pause(0.5);
            if (!window.location.href.includes("/login")) {
                return { status: "navigated" };
            }
            const layer = document.querySelector(".layui-layer-content");
            if (layer && layer.offsetParent !== null) {
                const msg = (layer.innerText || "").trim();
                const confirmBtn = layer.parentNode?.querySelector(".layui-layer-btn0");
                if (confirmBtn) confirmBtn.click();
                if (/密码错误|账号错误|用户名或密码|不存在|禁用|锁定|冻结/.test(msg)) {
                    return { status: "fatal", message: msg };
                }
                return { status: "retry", message: msg };
            }
            const inlineErr = document.querySelector(".input-error, .field-error, .error-msg, .yee-err");
            if (inlineErr && inlineErr.offsetParent !== null && inlineErr.innerText?.trim()) {
                const msg = inlineErr.innerText.trim();
                if (/密码错误|账号错误|用户名或密码|不存在|禁用|锁定/.test(msg)) {
                    return { status: "fatal", message: msg };
                }
                return { status: "retry", message: msg };
            }
        }
        return { status: "retry", message: "等待页面跳转超时" };
    }
}
