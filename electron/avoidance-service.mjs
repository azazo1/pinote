import {
  AVOIDANCE_FOLLOW_MS,
  AVOIDANCE_RELEASE_MARGIN,
  AVOIDANCE_SMOOTH_TAU_MS,
  approachBounds,
  avoidanceField,
  avoidancePushCandidates,
  boundsSettled,
  rectIntersectsCircle,
} from "./windowing/avoidance.mjs";

// 松开后的还原超时: 万一某个窗口卡住, 直接吸附回原位.
const SETTLE_TIMEOUT_MS = 1_500;

// 便签避让: 按住修饰键时形成一个跟着鼠标走的圆形立场, 与立场相交的便签被推开;
// 鼠标继续追, 便签就继续让; 鼠标离开后回到原位. 松开修饰键后全部回原位.
// 窗口位置只在内存中记录, 避让全程不写回配置.
export class AvoidanceService {
  constructor({
    getTargets,
    getCursor,
    displayFor,
    logger = { info() {}, warn() {} },
    smoothTauMs = AVOIDANCE_SMOOTH_TAU_MS,
    followMs = AVOIDANCE_FOLLOW_MS,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    now = () => performance.now(),
  } = {}) {
    this.getTargets = getTargets ?? (() => []);
    this.getCursor = getCursor ?? (() => null);
    this.displayFor = displayFor ?? (() => null);
    this.logger = logger;
    this.smoothTauMs = smoothTauMs;
    this.followMs = followMs;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.now = now;
    this.phase = "idle";
    this.suspended = false;
    this.entries = new Map();
    // 这里只保存受托管窗口的原位. 是否可避让由 getTargets 的实时状态决定.
    this.loopTimer = null;
    this.settleDeadline = 0;
    this.lastTickAt = null;
  }

  isActive() {
    return this.phase !== "idle";
  }

  isTracking(window) {
    if (!window || this.phase === "idle") return false;
    for (const entry of this.entries.values()) {
      if (entry.window === window) return true;
    }
    return false;
  }

  // 进入立场模式: 记住所有可避让便签的当前位置, 之后跟着鼠标实时推开.
  start() {
    if (this.phase === "field") return false;
    this.phase = "field";
    this.suspended = false;
    this.syncTargets();
    // 没有可参与窗口时也保持运行, 操作结束或新窗口出现后自动加入.
    this.lastTickAt = null;
    this.ensureLoop();
    this.logger.info("便签避让立场已开启", { count: this.entries.size });
    return true;
  }

  // 松开修饰键: 所有便签回到原位, 平滑结束后退出.
  finish() {
    if (this.phase !== "field") return false;
    this.phase = "returning";
    this.suspended = false;
    this.settleDeadline = this.now() + SETTLE_TIMEOUT_MS;
    this.logger.info("便签正在回到原位", { count: this.entries.size });
    return true;
  }

  forget(window) {
    for (const [key, entry] of this.entries) {
      if (entry.window !== window) continue;
      this.entries.delete(key);
    }
    // 关闭最后一个窗口也不能取消仍按住/保持的避让意图.
  }

  // 保持模式下按住修饰键: 临时取消避让, 便签回到原位; 松开后恢复.
  suspend() {
    if (this.phase !== "field" || this.suspended) return false;
    this.suspended = true;
    return true;
  }

  resume() {
    if (!this.suspended) return false;
    this.suspended = false;
    return true;
  }

  // 退出或被禁用时立刻还原, 不做动画.
  dispose() {
    this.snapToOrigins();
    this.exit();
  }

  tick() {
    if (this.phase === "idle") {
      this.stopLoop();
      return;
    }
    this.syncTargets();

    const nowMs = this.now();
    const elapsed = this.lastTickAt === null ? this.followMs : Math.max(1, nowMs - this.lastTickAt);
    this.lastTickAt = nowMs;
    // 与帧率无关的指数靠近: 60Hz 和 30Hz 下移动速度一致.
    const factor = 1 - Math.exp(-Math.min(elapsed, 64) / this.smoothTauMs);
    const field = this.phase === "field" ? avoidanceField(this.getCursor()) : null;
    let moving = false;

    for (const entry of [...this.entries.values()]) {
      const { window } = entry;
      if (window.isDestroyed?.()) {
        this.entries.delete(entry.key);
        continue;
      }
      const current = window.getBounds();
      // 临时取消避让时不推, 直接回原位.
      const target = this.suspended || !field ? entry.origin : this.targetFor(entry, current, field);
      const settled = boundsSettled(current, target);
      const interactive = settled && isSamePosition(target, entry.origin);
      this.setInteractive(entry, interactive);

      if (settled) {
        if (!isSamePosition(current, target)) window.setBounds?.(target, false);
        continue;
      }
      const next = approachBounds(current, target, factor);
      if (isSamePosition(next, current)) continue;
      moving = true;
      window.setBounds?.(next, false);
    }

    if (this.phase === "returning") {
      const overdue = nowMs >= this.settleDeadline;
      if (!moving || overdue) {
        this.snapToOrigins();
        this.exit();
      }
    }
  }

  // 目标位置: 始终按"原位"算出立场外的最小旁位, 不按当前位置累加, 因此不会一路往下推.
  targetFor(entry, current, field) {
    if (this.phase !== "field" || !field) return entry.origin;
    const releaseCircle = { ...field, radius: field.radius + AVOIDANCE_RELEASE_MARGIN };
    const originBlocked = rectIntersectsCircle(entry.origin, field);
    const currentBlocked = rectIntersectsCircle(current, field);

    if (!entry.avoiding) {
      if (!originBlocked && !currentBlocked) return entry.origin;
      entry.avoiding = true;
    }
    // 回位只看原位: 原位已离开立场 (含去抖圈) 就必须回原位.
    // 之前要求"当前位置也不在立场内"才回位, 推位若被边缘挡在立场边上, 便签会一直停在那里.
    const originInRelease = rectIntersectsCircle(entry.origin, releaseCircle);
    if (!originInRelease) {
      entry.avoiding = false;
      entry.target = entry.origin;
      return entry.origin;
    }
    // 原位仍在立场/去抖圈内: 推开; 推位若还压在立场里, 也重新按原位推.
    if (originBlocked || currentBlocked) {
      const pushed = this.pushFrom(entry, entry.origin, field);
      if (pushed) return pushed;
    }
    return entry.target ?? entry.origin;
  }

  pushFrom(entry, bounds, field) {
    // 系统 UI (菜单栏/任务栏/Dock) 占用的那一侧会被顶住, 排序里已降到后面.
    const candidates = avoidancePushCandidates(bounds, field, this.displayFor(bounds));
    if (candidates.length === 0) return null;
    entry.target = candidates[0].target;
    return entry.target;
  }

  // 每帧核对当前窗口及其阻止原因, 不保留跨操作的排除名单.
  // 回位阶段也必须让出已开始编辑/拖动的窗口, 但不再接管新窗口.
  syncTargets() {
    const targets = new Map(this.getTargets().map((target) => [target.key, target]));
    for (const entry of [...this.entries.values()]) {
      const target = targets.get(entry.key);
      if (!target || target.window !== entry.window || target.blocked || !isVisible(entry.window)) {
        this.restore(entry.window, target?.blocked ?? "unavailable");
      }
    }
    if (this.phase !== "field") return;
    for (const { key, window, blocked } of targets.values()) {
      if (!key || !window || blocked || !isVisible(window) || this.entries.has(key)) continue;
      const origin = window.getBounds();
      this.entries.set(key, { key, window, origin, target: origin, avoiding: false, interactive: true });
      this.logger.debug?.("便签加入避让", { key, windowId: window.id });
    }
  }

  setInteractive(entry, interactive) {
    if (entry.interactive === interactive) return;
    entry.interactive = interactive;
    entry.window.setIgnoreMouseEvents?.(!interactive);
  }

  // 交出位置控制权前同步还原. 调用者可马上拖动/缩放/做动画;
  // 后续是否重新接管仅由实时窗口状态决定, 不需要配对 include 调用.
  restore(window, reason = "operation") {
    if (!window) return false;
    for (const [key, entry] of this.entries) {
      if (entry.window !== window) continue;
      // 还原期间仍标记为托管, 避免 move/resize 事件把临时位置持久化.
      this.snapEntry(entry);
      this.entries.delete(key);
      this.logger.debug?.("便签退出避让托管", { key, windowId: window.id, reason });
      return true;
    }
    return false;
  }

  // 显示器布局变化时重新采集原位, 不改变按住/保持模式的启用状态.
  resetOrigins() {
    this.snapToOrigins();
    this.entries.clear();
  }

  snapEntry(entry) {
    const { window, origin } = entry;
    if (!window || window.isDestroyed?.()) return;
    window.setBounds?.(origin, false);
    window.setIgnoreMouseEvents?.(false);
    entry.interactive = true;
    entry.target = origin;
    entry.avoiding = false;
  }

  snapToOrigins() {
    for (const entry of this.entries.values()) this.snapEntry(entry);
  }

  ensureLoop() {
    if (this.loopTimer !== null) return;
    this.loopTimer = this.setIntervalFn(() => this.tick(), this.followMs);
  }

  stopLoop() {
    if (this.loopTimer === null) return;
    this.clearIntervalFn(this.loopTimer);
    this.loopTimer = null;
  }

  exit() {
    this.phase = "idle";
    this.suspended = false;
    this.stopLoop();
    this.lastTickAt = null;
    this.entries.clear();
    this.logger.info("便签避让已结束");
  }
}

function isVisible(window) {
  if (!window || window.isDestroyed?.()) return false;
  return typeof window.isVisible === "function" ? window.isVisible() : true;
}

function isSamePosition(left, right) {
  return left.x === right.x && left.y === right.y;
}
