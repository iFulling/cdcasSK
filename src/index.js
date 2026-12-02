import { ConfigManager } from "./core/config-manager.js";
import { SHELL, detectShell } from "./core/shell.js";
import { App } from "./app.js";
import {
    installVideoTimerBridge,
    installBeaconGuard,
    installBackgroundPauseGuard,
    installStudyAjaxGuard,
} from "./features/study-guard.js";

function matchUrl() {
    let iconLink = document.querySelector("link[rel='shortcut icon']");
    // 有些壳的 favicon 挂在带平台名的路径下（如 /static/favicon/taiskeji.ico、s2.yinghuaonline.com/…），
    // 拿它当学校独立域名的第二道特征。这里只判断「是不是本站」，不区分新旧壳 —— 壳的判定在 core/shell.js。
    const iconHref = iconLink?.getAttribute("href") || "";
    if (iconHref && /\/static\/favicon\/[^/]*(?:keji|kej|kj|kji)\.ico|yinghua|canghui|gyxy|ruren|xiyuweilai|hengqinlh/i.test(iconHref)) {
        return true;
    }
    const urls = ConfigManager.urls;
    const currentUrl = window.location.hostname.toLowerCase();
    for (let i = 0; i < urls.length; i++) {
        const rule = urls[i].trim().toLowerCase();
        if (rule && currentUrl.includes(rule)) {
            return true;
        }
    }
    return false;
}
function quick502Check() {
    const errorText = (document.body?.innerText || document.documentElement?.innerText || "");
    const title = document.title || "";
    if (/Internal Server Error|Service Unavailable|Bad Gateway/i.test(errorText + title)) {
        setTimeout(() => {
            location.reload();
        }, 5000);
        return true;
    }
    return false;
}

function bootstrap() {
    if (!matchUrl()) return;
    if (quick502Check()) return;

    if (detectShell() === SHELL.LEGACY && window.location.pathname.includes("/user/node")) {
        installStudyAjaxGuard();
    }

    const app = new App();
    if (document.readyState === "complete") {
        app.init();
    } else {
        window.addEventListener("load", () => app.init(), { once: true });
    }
}

(function () {
    'use strict';
    // document-start 阶段：仅在 /user/node 路径下预先桥接 video.js 定时器、sendBeacon 与后台假暂停拦截
    installVideoTimerBridge();
    installBeaconGuard();
    installBackgroundPauseGuard();

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
    } else {
        bootstrap();
    }
})();
