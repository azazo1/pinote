// 透明避让只接管显示与鼠标交互, 不改窗口位置, 不隐藏或关闭窗口.
// 生命周期事件触发更新, 缺失事件由现有焦点轮询兜底, 不再建立动画循环.
export class AvoidanceService {
  constructor({ getTargets = () => [], platform = process.platform, logger = {} } = {}) {
    this.getTargets = getTargets;
    this.platform = platform;
    this.logger = logger;
    this.active = false;
    this.suspended = false;
    this.entries = new Map();
    this.syncTimer = null;
  }

  isActive() { return this.active; }
  isTracking(window) { return this.entries.has(window); }

  start() {
    if (this.active) return false;
    this.active = true;
    this.suspended = false;
    this.syncTargets();
    this.logger.info?.("便签透明避让已开启", { count: this.entries.size });
    return true;
  }

  finish() {
    if (!this.active) return false;
    this.active = false;
    this.suspended = false;
    this.cancelSync();
    this.restoreAll("finished");
    this.logger.info?.("便签透明避让已结束");
    return true;
  }

  suspend() {
    if (!this.active || this.suspended) return false;
    this.suspended = true;
    this.cancelSync();
    this.restoreAll("suspended");
    return true;
  }

  resume() {
    if (!this.active || !this.suspended) return false;
    this.suspended = false;
    this.syncTargets();
    return true;
  }

  dispose() {
    this.active = false;
    this.suspended = false;
    this.cancelSync();
    this.restoreAll("disposed");
  }

  // 合并同一操作内的状态变化, 等拖动/动画等阻止标志设置完毕后再判断.
  requestSync() {
    if ((!this.active && this.entries.size === 0) || this.syncTimer !== null) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncTargets();
    }, 0);
  }

  cancelSync() {
    if (this.syncTimer !== null) clearTimeout(this.syncTimer);
    this.syncTimer = null;
  }

  syncTargets() {
    if (!this.active || this.suspended) {
      this.restoreAll("inactive");
      return;
    }
    const targets = new Map(this.getTargets().map((target) => [target.window, target]));
    for (const [window, entry] of this.entries) {
      const target = targets.get(window);
      if (entry.restoring || !target || target.blocked || !available(window)) {
        this.restore(window, target?.blocked ?? "unavailable");
      }
    }
    for (const { key, window, blocked } of targets.values()) {
      if (blocked || !available(window) || this.entries.has(window)) continue;
      // Electron 没有读取鼠标穿透状态的 API. 本服务是应用内唯一的设置者,
      // 只为原本可交互的便签/侧边架设置穿透, 归还时恢复为可交互.
      const entry = {
        key,
        opacity: this.platform === "linux" ? null : window.getOpacity(),
        shadow: this.platform === "linux" ? window.hasShadow() : null,
      };
      this.entries.set(window, entry);
      try {
        window.setIgnoreMouseEvents(true);
        if (entry.opacity !== null) window.setOpacity(0);
        if (entry.shadow !== null) window.setHasShadow(false);
        this.sendRendererState(window, true);
        this.logger.debug?.("便签已透明穿透", { key, windowId: window.id });
      } catch (error) {
        this.logger.warn?.("设置便签透明穿透失败, 正在恢复", { key, message: error.message });
        this.restore(window, "failed");
      }
    }
  }

  // 获得焦点或开始操作时同步恢复. 不改变可见性, 焦点, 置顶, 尺寸或位置.
  restore(window, reason = "operation") {
    const entry = this.entries.get(window);
    if (!entry) return false;
    if (window.isDestroyed()) {
      this.entries.delete(window);
      return true;
    }
    entry.restoring = true;
    let failed = false;
    // 各项分别恢复, 一个原生调用失败也不能阻止鼠标恢复可用.
    const restore = (action) => {
      try { action(); }
      catch (error) {
        failed = true;
        this.logger.warn?.("恢复便签显示与交互失败", { key: entry.key, reason, message: error.message });
      }
    };
    restore(() => this.sendRendererState(window, false));
    if (entry.shadow !== null) restore(() => window.setHasShadow(entry.shadow));
    if (entry.opacity !== null) restore(() => window.setOpacity(entry.opacity));
    restore(() => window.setIgnoreMouseEvents(false));
    // 保留失败快照, 后续校正重试, 不能丢掉恢复所需的信息.
    if (failed) return false;
    this.entries.delete(window);
    this.logger.debug?.("便签显示与交互已恢复", { key: entry.key, windowId: window.id, reason });
    return true;
  }

  restoreAll(reason) {
    for (const window of this.entries.keys()) this.restore(window, reason);
  }

  forget(window) { this.entries.delete(window); }

  // 页面重载后重新同步临时状态, 避免 Linux 页面恢复不透明但仍穿透鼠标.
  refreshRenderer(window) {
    if (!window || window.isDestroyed()) return;
    const entry = this.entries.get(window);
    this.sendRendererState(window, Boolean(entry && !entry.restoring));
  }

  sendRendererState(window, transparent) {
    if (this.platform !== "linux") return;
    if (!window.webContents.isDestroyed()) window.webContents.send("window:avoidance", transparent);
  }
}

function available(window) {
  return Boolean(window && !window.isDestroyed() && window.isVisible());
}
