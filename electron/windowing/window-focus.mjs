// 焦点记录只描述用户操作, 不主动聚焦窗口, 不依赖避让动画维护状态.
// 最近操作窗口用于快捷键路由; 当前焦点与窗口展开状态一起决定编辑保护.
export class WindowFocusState {
  constructor({ isEditable, isAppActive, getNativeFocusedWindow = null, onChange = () => {}, onPoll = () => {}, describeWindow = (window) => ({ windowId: window.id }), logger = {} }) {
    this.onChange = onChange;
    this.onPoll = onPoll;
    this.isEditable = isEditable;
    this.isAppActive = isAppActive;
    this.getNativeFocusedWindow = getNativeFocusedWindow;
    this.describeWindow = describeWindow;
    this.logger = logger;
    this.activeWindow = null;
    this.focusedWindow = null;
    this.lastAppActive = null;
    this.timer = null;
  }

  focus(window, source = "window-focus") {
    if (!available(window)) return;
    this.activeWindow = window;
    if (this.focusedWindow === window) return;
    this.focusedWindow = window;
    this.logger.info?.("焦点窗口已更新", { source, ...this.describeWindow(window) });
    this.onChange();
  }

  clear(window = null, source = "blur") {
    if (!this.focusedWindow || (window && window !== this.focusedWindow)) return;
    const previous = this.focusedWindow;
    this.focusedWindow = null;
    this.logger.info?.("焦点窗口已清除", { source, ...this.describeWindow(previous) });
    this.onChange();
  }

  forget(window, source = "closed") {
    this.clear(window, source);
    if (this.activeWindow === window) this.activeWindow = null;
  }

  getActive() {
    if (!available(this.activeWindow)) this.activeWindow = null;
    return this.activeWindow;
  }

  getEditing() {
    if (this.getNativeFocusedWindow) this.syncNativeFocus();
    if (!available(this.focusedWindow)) this.clear(null, "unavailable");
    return this.focusedWindow && this.isEditable(this.focusedWindow) ? this.focusedWindow : null;
  }

  // Windows 按实际聚焦窗口校正, 即使焦点事件丢失或应用仍然活跃也不能保护旧窗口.
  // macOS panel 不注入此查询, 继续使用事件记录和应用失活兜底.
  syncNativeFocus() {
    const window = this.getNativeFocusedWindow();
    if (!available(window)) {
      this.clear(null, "native-blur");
      return null;
    }
    this.focus(window, "native-focus");
    return window;
  }

  poll() {
    const active = this.getNativeFocusedWindow
      ? Boolean(this.syncNativeFocus())
      : Boolean(this.isAppActive());
    if (active !== this.lastAppActive) {
      this.lastAppActive = active;
      this.logger.debug?.("应用前台状态更新", { active });
    }
    // 即使连续两次都是后台, 也要清理两次采样之间新写入的过期焦点.
    // macOS panel/Spaces 可能缺少 blur, 不能只在 active 值变化时清理.
    if (!active) this.clear(null, "poll-inactive");
    this.onPoll();
  }

  startPolling() {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.poll(), 500);
  }

  dispose() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.activeWindow = null;
    this.focusedWindow = null;
  }
}

function available(window) {
  return Boolean(window && !window.isDestroyed() && window.isVisible());
}
