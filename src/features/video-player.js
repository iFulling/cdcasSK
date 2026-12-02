import { Logger } from "../core/logger.js";
import { CONFIG } from "../config.js";
import { SELECTORS } from "../config.js";

export class VideoPlayer {
    constructor(ui) {
        this.ui = ui;
        this.video = null;
        this.stuckTimer = null;
        this.lastTime = 0;
        this.stuckCount = 0;
        this._muteGuardTarget = null;
        this._muteGuardHandler = null;
    }
    async start() {
        this.video = document.querySelector(SELECTORS.VIDEO);
        if (!this.video) return false;
        this._setupVideo();
        this._startStuckCheck();
        try {
            await this.video.play();
            this.ui.updateStatus("视频播放中...");
            Logger.info("视频开始播放");
        } catch (e) {
            Logger.error("播放失败: " + e.message);
        }
        return true;
    }
    _forceMute(video) {
        if (!video) return;
        try {
            if (!video.muted) video.muted = true;
            if (typeof video.volume === "number" && video.volume !== 0) {
                video.volume = 0;
            }
        } catch { }
    }
    _setupVideo() {
        this._forceMute(this.video);
        this._bindMuteGuard(this.video);
        this.video.playbackRate = 1.0;
        this.video.onended = () => this._onEnded();
    }
    /** 防止平台 ckplayer 在播放/切集时按记忆音量取消静音 */
    _bindMuteGuard(video) {
        if (this._muteGuardTarget === video) return;
        this._unbindMuteGuard();
        if (!video || typeof video.addEventListener !== "function") return;
        this._muteGuardTarget = video;
        this._muteGuardHandler = () => this._forceMute(video);
        video.addEventListener("volumechange", this._muteGuardHandler);
    }
    _unbindMuteGuard() {
        if (this._muteGuardTarget && this._muteGuardHandler) {
            this._muteGuardTarget.removeEventListener("volumechange", this._muteGuardHandler);
        }
        this._muteGuardTarget = null;
        this._muteGuardHandler = null;
    }
    _onEnded() {
        Logger.info("当前视频播放结束");
        this.ui.updateStatus("视频播放结束，准备切换...");
        this._stopStuckCheck();
        document.dispatchEvent(new CustomEvent("sk:video_ended"));
    }
    _startStuckCheck() {
        if (this.stuckTimer) {
            clearInterval(this.stuckTimer);
            this.stuckTimer = null;
        }
        this.lastTime = this.video.currentTime;
        this.stuckCount = 0;
        this.stuckTimer = setInterval(() => {
            if (!this.video) return;
            const currentTime = this.video.currentTime;
            const diff = Math.abs(currentTime - this.lastTime);
            if (diff < CONFIG.THRESHOLDS.VIDEO_STUCK_MIN_DIFF && !this.video.paused) {
                this.stuckCount++;
                this.ui.updateStatus(`视频卡顿检测 (${this.stuckCount})`);
                if (this.stuckCount > 3) {
                    this.ui.notify("警告", "视频卡死，尝试刷新页面");
                    setTimeout(() => location.reload(), 2000);
                }
            } else {
                this.stuckCount = 0;
            }
            this.lastTime = currentTime;
        }, CONFIG.THRESHOLDS.VIDEO_STUCK_CHECK_INTERVAL);
    }
    _stopStuckCheck() {
        if (this.stuckTimer) {
            clearInterval(this.stuckTimer);
            this.stuckTimer = null;
        }
        this._unbindMuteGuard();
    }
}
