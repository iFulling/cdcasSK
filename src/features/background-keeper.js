import { Logger } from "../core/logger.js";

/**
 * 后台标签抗降频与 Worker 时钟工具。
 *
 * 多开场景下，非前台标签页的原生 `setInterval` 会被 Chromium 降频至 1 分钟/次，
 * 进而导致平台 `video.js` 里的 `totalTime++` 计时严重落后于视频播放时长。
 * 这里提供两层能力：
 * 1. Blob Web Worker 定时器：供脚本自身轮询使用，不受页面后台深度节流影响；
 * 2. 极微弱静音 AudioContext：在刷课运行期让浏览器将当前标签视为活跃音频流，
 *    保持页面侧 1:1 正常计时频率（绝不加速），停止刷课后立即释放。
 */

let sharedWorker = null;
let workerUnavailable = false;
let nextTimerId = 1;
const callbacks = new Map();

function ensureWorker() {
    if (workerUnavailable) return null;
    if (sharedWorker) return sharedWorker;
    try {
        const source = `
            const timers = new Map();
            self.onmessage = (e) => {
                const { cmd, id, ms } = e.data || {};
                if (cmd === "start") {
                    if (timers.has(id)) clearInterval(timers.get(id));
                    timers.set(id, setInterval(() => self.postMessage({ id }), ms));
                } else if (cmd === "stop") {
                    if (timers.has(id)) {
                        clearInterval(timers.get(id));
                        timers.delete(id);
                    }
                }
            };
        `;
        const blob = new Blob([source], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        const worker = new Worker(url);
        URL.revokeObjectURL(url);
        worker.onmessage = (e) => {
            const cb = callbacks.get(e.data?.id);
            if (cb) {
                try {
                    cb();
                } catch (err) {
                    Logger.warn(`Worker 定时回调异常：${err.message}`);
                }
            }
        };
        worker.onerror = () => {
            workerUnavailable = true;
        };
        sharedWorker = worker;
        return sharedWorker;
    } catch {
        workerUnavailable = true;
        return null;
    }
}

/**
 * 创建优先走 Web Worker 的周期定时器，返回停止函数。
 * 若站点 CSP 禁止 Blob Worker，自动回退到原生 setInterval。
 */
export function createWorkerInterval(fn, ms) {
    const worker = ensureWorker();
    if (!worker) {
        const nativeId = setInterval(fn, ms);
        return () => clearInterval(nativeId);
    }
    const id = nextTimerId++;
    callbacks.set(id, fn);
    worker.postMessage({ cmd: "start", id, ms });
    return () => {
        callbacks.delete(id);
        try {
            worker.postMessage({ cmd: "stop", id });
        } catch { }
    };
}

export class BackgroundKeeper {
    constructor() {
        this._ctx = null;
        this._osc = null;
        this._gain = null;
        this._active = false;
        this._resumeBound = null;
    }

    /** 开启极微弱静音音频流，减少多开后台标签被 Chromium 深度节流的概率 */
    start() {
        if (this._active) return;
        this._active = true;
        this._startAudio();
    }

    stop() {
        this._active = false;
        this._unbindResume();
        if (this._osc) {
            try { this._osc.stop(); } catch { }
            try { this._osc.disconnect(); } catch { }
            this._osc = null;
        }
        if (this._gain) {
            try { this._gain.disconnect(); } catch { }
            this._gain = null;
        }
        if (this._ctx) {
            try { this._ctx.close(); } catch { }
            this._ctx = null;
        }
    }

    _startAudio() {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        try {
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            // 极低频极微弱增益，人耳无感知，避免被浏览器当作完全静音优化掉
            osc.type = "sine";
            osc.frequency.value = 20;
            gain.gain.value = 0.00001;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();

            this._ctx = ctx;
            this._osc = osc;
            this._gain = gain;

            if (ctx.state === "suspended") {
                ctx.resume().catch(() => {
                    this._bindResume();
                });
            }
        } catch {
            // 不支持或策略拦截时静默降级，不影响主流程
        }
    }

    _bindResume() {
        if (this._resumeBound) return;
        this._resumeBound = () => {
            if (!this._active || !this._ctx) {
                this._unbindResume();
                return;
            }
            if (this._ctx.state === "suspended") {
                this._ctx.resume().catch(() => { });
            }
            if (this._ctx.state === "running") {
                this._unbindResume();
            }
        };
        document.addEventListener("pointerdown", this._resumeBound, { passive: true });
        document.addEventListener("keydown", this._resumeBound, { passive: true });
    }

    _unbindResume() {
        if (!this._resumeBound) return;
        document.removeEventListener("pointerdown", this._resumeBound);
        document.removeEventListener("keydown", this._resumeBound);
        this._resumeBound = null;
    }
}
