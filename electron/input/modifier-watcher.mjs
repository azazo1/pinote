import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import readline from "node:readline";
import {
  AVOIDANCE_MODIFIER_SIDES,
  avoidanceModifierLabel,
  normalizeAvoidanceModifier,
} from "../avoidance-settings.mjs";

// 按住多久才算真的想避让, 过滤掉 Cmd + C 这类快速组合键造成的闪烁.
export const AVOIDANCE_HOLD_DELAY_MS = 60;
// 松开后等一下再恢复, 抖动轮询偶尔读到的瞬时"抬起"不会让便签来回闪.
export const AVOIDANCE_RELEASE_DEBOUNCE_MS = 90;
// 两次按下之间的最小间隔, 过滤抖动.
export const AVOIDANCE_MIN_TAP_GAP_MS = 100;
const AVOIDANCE_HOOK_MIN_TAP_GAP_MS = 35;
// 普通键按住时会重复上报. Windows 漏掉松开事件时, 不能一直阻止后续双击.
const WINDOWS_STALE_KEY_MS = 2000;
export const AVOIDANCE_DOUBLE_TAP_MS = 300;
// 双击进入"保持避让"后, 这么久没有再次双击就自动取消.
export const AVOIDANCE_LATCH_TIMEOUT_MS = 30_000;
// 与 macOS helper 的输出一致, 只标记是否有其他键按住, 不传输具体键值.
const OTHER_KEY_DOWN = 256;

// 监听"按住/双击某个修饰键"的后端:
// - macOS: 常驻 native/mac-modifier-state 子进程轮询修饰键状态, 只读状态, 不需要辅助功能权限.
// - Windows: 用 GetAsyncKeyState 读取当前状态, 辅助程序不可用时回退到 uiohook.
// - Linux X11: 用 uiohook 的全局键盘钩子.
// 两种后端都只用按键活动判断手势, 不拦截按键, 也不改变焦点.
//
// 交互: 按住 = 临时避让, 松开恢复; 同一侧独立短按两次 = 切换保持, 第二次松开后确认.
// 期间出现普通按键或其他修饰键就取消双击候选, 避免把组合快捷键当成双击.
// 左右两侧分开判定, 左一次右一次不算双击. 保持期间按住 = 反向, 临时取消避让.
// 双击进入保持后, 默认 30 秒没有再次双击会自动取消.
export class ModifierWatcher {
  constructor({
    platform = process.platform,
    wayland = false,
    modifier,
    helperPath = null,
    onPress,
    onRelease,
    onSuspend,
    onResume,
    logger = { info() {}, warn() {} },
    holdDelayMs = AVOIDANCE_HOLD_DELAY_MS,
    releaseDebounceMs = AVOIDANCE_RELEASE_DEBOUNCE_MS,
    minTapGapMs = platform === "darwin" ? AVOIDANCE_MIN_TAP_GAP_MS : AVOIDANCE_HOOK_MIN_TAP_GAP_MS,
    doubleTapMs = AVOIDANCE_DOUBLE_TAP_MS,
    latchTimeoutMs = AVOIDANCE_LATCH_TIMEOUT_MS,
    latchTimeoutEnabled = true,
    spawnProcess = spawn,
    fileExists = existsSync,
    loadUiohook = () => import("uiohook-napi"),
    now = () => Date.now(),
  } = {}) {
    this.platform = platform;
    this.wayland = wayland;
    this.modifier = normalizeAvoidanceModifier(modifier, platform);
    this.helperPath = helperPath;
    this.onPress = onPress;
    this.onRelease = onRelease;
    this.onSuspend = onSuspend;
    this.onResume = onResume;
    this.logger = logger;
    this.holdDelayMs = holdDelayMs;
    this.releaseDebounceMs = releaseDebounceMs;
    this.minTapGapMs = minTapGapMs;
    this.doubleTapMs = doubleTapMs;
    this.latchTimeoutMs = latchTimeoutMs;
    this.latchTimeoutEnabled = latchTimeoutEnabled;
    this.spawnProcess = spawnProcess;
    this.fileExists = fileExists;
    this.loadUiohook = loadUiohook;
    this.now = now;
    this.child = null;
    this.reader = null;
    this.uiohook = null;
    this.keycodeMap = null;
    this.mask = 0;
    this.pressed = false;
    this.holdTimer = null;
    this.releaseTimer = null;
    this.latchTimer = null;
    this.lastTap = null;
    this.currentPressAt = null;
    this.currentPressSide = null;
    this.doubleTapPending = false;
    this.keyDownCount = null;
    this.otherKeysDown = new Map();
    this.deviceSidesAvailable = true;
    this.fired = false;
    this.latched = false;
    this.suppress = false;
    this.suspended = false;
    this.started = false;
    this.disposed = false;
    this.inputMonitoringGranted = null;
  }

  get modifierLabel() {
    return avoidanceModifierLabel(this.modifier, this.platform);
  }

  async start() {
    if (this.disposed) return false;
    if (this.started) return true;
    if (this.platform === "linux" && this.wayland) {
      this.logger.info("Wayland 会话不支持全局按键监听, 已跳过便签避让");
      return false;
    }
    const poller = (this.platform === "darwin" || this.platform === "win32") && this.startPoller();
    const started = poller || (this.platform !== "darwin" && await this.startUiohook());
    this.started = started;
    if (started) {
      this.logger.info("便签避让按键监听已启动", {
        platform: this.platform,
        modifier: this.modifierLabel,
        backend: poller ? "poller" : "uiohook",
      });
    }
    return started;
  }

  // 开关"30 秒自动取消": 关闭时保持状态一直有效, 直到再次双击.
  setLatchTimeout(enabled) {
    const next = Boolean(enabled);
    if (next === this.latchTimeoutEnabled) return;
    this.latchTimeoutEnabled = next;
    if (!next) {
      this.clearLatchTimer();
      return;
    }
    if (this.latched) this.armLatchTimer();
  }

  setModifier(modifier) {
    const next = normalizeAvoidanceModifier(modifier, this.platform);
    if (next === this.modifier) return;
    this.modifier = next;
    // 换键时清掉旧按键的按下与保持状态, 避免残留一次"按住"或"保持".
    this.resetPressState();
    this.logger.info("便签避让按键已切换", { modifier: this.modifierLabel });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // 与换键/监听异常共用清理路径, 通知窗口恢复, 不只清掉监听器自身的标志.
    this.resetPressState();
    const reader = this.reader;
    this.reader = null;
    try {
      reader?.close?.();
    } catch {
      // 关闭读取流失败不影响退出.
    }
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.kill?.();
      } catch {
        // 子进程可能已退出.
      }
    }
    const uiohook = this.uiohook;
    this.uiohook = null;
    if (uiohook) {
      try {
        uiohook.off?.("keydown", this.handleHookKeyDown);
        uiohook.off?.("keyup", this.handleHookKeyUp);
        uiohook.stop?.();
      } catch (error) {
        this.logger.warn("停止便签避让按键监听失败", {
          message: error instanceof Error ? error.message : "未知错误",
        });
      }
    }
    this.started = false;
  }

  startPoller() {
    if (!this.helperPath || !this.fileExists(this.helperPath)) {
      this.logger.warn("未找到便签避让 helper, 请先运行 bun run native");
      return false;
    }
    try {
      const windows = this.platform === "win32";
      const child = this.spawnProcess(this.helperPath, [], {
        stdio: [windows ? "pipe" : "ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      this.child = child;
      let receivedSample = false;
      this.reader = readline.createInterface({ input: child.stdout });
      this.reader.on("line", (line) => {
        const text = String(line).trim();
        if (text === "e1") {
          // helper 检测到当前系统版本/键盘不提供左右设备位.
          this.deviceSidesAvailable = false;
          this.logger.warn("当前 macOS 版本或键盘不提供左右修饰键区分, 双击无法保证同一侧");
          return;
        }
        if (text.startsWith("p")) {
          // helper 的权限预检: p1 表示已授予输入监控, p0 表示未授予.
          this.inputMonitoringGranted = text === "p1";
          if (!this.inputMonitoringGranted) {
            this.logger.warn("输入监控权限预检未通过; 若按住避让键没有反应, 请到 系统设置 > 隐私与安全性 > 输入监控 允许 Pinote");
          }
          return;
        }
        // 第二列在 Windows 是采样时间, 在 macOS 是两次轮询间用来检测组合键的累计计数.
        const parts = text.split(/\s+/);
        if (parts.length !== 2) return;
        const [mask, value] = parts.map(Number);
        if (Number.isInteger(mask) && mask >= 0 && mask <= 511
          && Number.isSafeInteger(value) && value >= 0) {
          if (windows) {
            if (!receivedSample) {
              receivedSample = true;
              this.logger.info("Windows 避让按键轮询已返回首个状态", { modifier: this.modifierLabel });
            }
            this.handleMask(mask, null, value);
          } else {
            this.handleMask(mask, value);
          }
        }
      });
      child.on("error", (error) => {
        this.logger.warn("便签避让 helper 运行失败", { message: errorMessage(error) });
      });
      // 创建进程失败时可能只有 error 和 close, 不会有 exit.
      child.on("close", async (code, signal) => {
        if (this.child !== child) return;
        this.child = null;
        try {
          this.reader?.close?.();
        } catch {
          // 退出时读取流可能已关闭.
        }
        this.reader = null;
        if (this.disposed) return;
        this.started = false;
        this.resetPressState();
        this.logger.warn("便签避让 helper 已退出", { code, signal });
        if (windows && await this.startUiohook()) {
          this.started = true;
          this.logger.info("便签避让已切换到 uiohook", { modifier: this.modifierLabel });
        }
      });
      return true;
    } catch (error) {
      this.logger.warn("启动便签避让 helper 失败", { message: errorMessage(error) });
      return false;
    }
  }

  async startUiohook() {
    try {
      const loaded = await this.loadUiohook();
      if (this.disposed) return false;
      const uiohook = loaded?.uIOhook ?? loaded?.default?.uIOhook;
      const keycodes = loaded?.UiohookKey ?? loaded?.default?.UiohookKey;
      if (!uiohook || !keycodes) throw new Error("uiohook 模块缺少导出");
      this.keycodeMap = buildKeycodeMap(keycodes);
      if (this.keycodeMap.size === 0) throw new Error("修饰键码不可用");
      this.mask = 0;
      uiohook.on("keydown", this.handleHookKeyDown);
      uiohook.on("keyup", this.handleHookKeyUp);
      try {
        uiohook.start();
      } catch (error) {
        uiohook.off?.("keydown", this.handleHookKeyDown);
        uiohook.off?.("keyup", this.handleHookKeyUp);
        throw error;
      }
      this.uiohook = uiohook;
      return true;
    } catch (error) {
      this.logger.warn("便签避让按键监听不可用", { platform: this.platform, message: errorMessage(error) });
      return false;
    }
  }

  // Windows 钩子提供按键发生时的毫秒数. 主进程排队处理时, 回调间隔可能接近零.
  hookTime(event) {
    return this.platform === "win32" && Number.isFinite(event.time) ? event.time : this.now();
  }

  elapsed(now, start) {
    // Windows 的原生时间戳是 32 位无符号数, 约 49.7 天回绕一次.
    return this.platform === "win32" ? (now - start) >>> 0 : now - start;
  }

  refreshWindowsChord(event, now) {
    // 只在钩子明确报告已松开时清除残留的修饰键, 左右侧仍由键码区分.
    const { control, alt, meta, shift } = AVOIDANCE_MODIFIER_SIDES;
    if (event.ctrlKey === false) this.mask &= ~(control.left | control.right);
    if (event.altKey === false) this.mask &= ~(alt.left | alt.right);
    if (event.metaKey === false) this.mask &= ~(meta.left | meta.right);
    if (event.shiftKey === false) this.mask &= ~(shift.left | shift.right);
    for (const [code, at] of this.otherKeysDown) {
      if (this.elapsed(now, at) > WINDOWS_STALE_KEY_MS) this.otherKeysDown.delete(code);
    }
    if (!this.otherKeysDown.size) this.mask &= ~OTHER_KEY_DOWN;
  }

  handleHookKeyDown = (event) => {
    if (!Number.isFinite(event?.keycode)) return;
    // uiohook 用 0 表示无法映射的虚拟键, 没有可跟踪的独立键码.
    if (this.platform === "win32" && event.keycode === 0) return;
    const now = this.hookTime(event);
    const bit = this.keycodeMap?.get(event.keycode);
    if (!bit) {
      this.otherKeysDown.set(event.keycode, now);
      this.mask |= OTHER_KEY_DOWN;
    } else {
      if ((this.mask & bit) !== 0) return;
      if (this.platform === "win32") this.refreshWindowsChord(event, now);
      this.mask |= bit;
    }
    this.handleMask(this.mask, null, now);
  };

  handleHookKeyUp = (event) => {
    if (!Number.isFinite(event?.keycode)) return;
    const bit = this.keycodeMap?.get(event.keycode);
    if (bit) this.mask &= ~bit;
    else {
      if (!this.otherKeysDown.delete(event.keycode)) return;
      if (this.otherKeysDown.size === 0) this.mask &= ~OTHER_KEY_DOWN;
    }
    this.handleMask(this.mask, null, this.hookTime(event));
  };

  invalidateTap() {
    this.lastTap = null;
    this.currentPressSide = null;
    this.doubleTapPending = false;
  }

  handleMask(mask, keyDownCount = null, now = this.now()) {
    if (this.disposed) return;
    const sides = AVOIDANCE_MODIFIER_SIDES[this.modifier];
    if (!sides) return;
    const left = (mask & sides.left) !== 0;
    const right = (mask & sides.right) !== 0;
    const down = left || right;
    const keyActivity = keyDownCount !== null && this.keyDownCount !== null && keyDownCount !== this.keyDownCount;
    if (keyDownCount !== null) this.keyDownCount = keyDownCount;
    const chord = (mask & ~(sides.left | sides.right)) !== 0 || (left && right) || keyActivity;
    // 必须在处理松开之前取消候选, 普通键可能在同一次轮询中已经按下并松开.
    if (chord) this.invalidateTap();

    if (down) {
      this.cancelRelease();
      if (this.pressed) return;
      this.pressed = true;
      if (this.suppress) {
        this.invalidateTap();
        return;
      }
      const side = chord ? null : left ? "left" : "right";
      const last = this.lastTap;
      // Windows 从第一次松开开始等第二次按下, 两次短按的时长各自判断.
      this.doubleTapPending = side !== null && last?.side === side
        && this.elapsed(now, last.down) >= this.minTapGapMs
        && this.elapsed(now, this.platform === "win32" ? last.up : last.down) <= this.doubleTapMs;
      this.currentPressAt = now;
      this.currentPressSide = side;
      this.lastTap = null;
      // 保持模式下按住: 反向, 临时取消避让.
      if (this.latched) {
        if (!this.suspended) {
          this.suspended = true;
          this.onSuspend?.();
        }
        return;
      }
      if (!this.fired) this.schedulePress();
      return;
    }

    if (!this.pressed) return;
    this.pressed = false;
    this.suppress = false;
    const tap = this.currentPressSide !== null && this.currentPressAt !== null
      && this.elapsed(now, this.currentPressAt) <= this.doubleTapMs;
    const toggle = tap && this.doubleTapPending;
    if (tap && !toggle) {
      this.lastTap = { down: this.currentPressAt, up: now, side: this.currentPressSide };
    }
    this.currentPressAt = null;
    this.currentPressSide = null;
    this.doubleTapPending = false;
    if (toggle) {
      this.toggleLatched();
      return;
    }
    if (this.suspended) {
      this.suspended = false;
      this.onResume?.();
    }
    if (this.latched) {
      this.cancelHold();
      return;
    }
    if (!this.fired) {
      this.cancelHold();
      return;
    }
    this.scheduleRelease();
  }

  toggleLatched() {
    if (this.latched) {
      // 保持中再次完成独立双击: 解除保持.
      this.latched = false;
      this.suppress = this.pressed;
      this.suspended = false;
      this.clearLatchTimer();
      this.releaseHold();
      this.logger.info("便签避让保持已解除");
      return;
    }
    this.latched = true;
    this.cancelRelease();
    this.armLatchTimer();
    if (!this.fired) {
      this.cancelHold();
      this.fired = true;
      this.onPress?.();
    }
    this.logger.info("便签避让切换为保持", { timeoutMs: this.latchTimeoutEnabled ? this.latchTimeoutMs : null });
  }

  armLatchTimer() {
    this.clearLatchTimer();
    if (!this.latchTimeoutEnabled) return;
    this.latchTimer = setTimeout(() => {
      this.latchTimer = null;
      if (!this.latched || this.disposed) return;
      // 30 秒内没有再次双击, 自动取消保持.
      this.latched = false;
      this.suppress = this.pressed;
      this.invalidateTap();
      this.releaseHold();
      this.logger.info("便签避让保持已超时自动取消");
    }, this.latchTimeoutMs);
  }

  clearLatchTimer() {
    if (this.latchTimer === null) return;
    clearTimeout(this.latchTimer);
    this.latchTimer = null;
  }

  resetPressState() {
    this.pressed = false;
    this.invalidateTap();
    this.currentPressAt = null;
    this.latched = false;
    this.suppress = false;
    this.suspended = false;
    this.clearLatchTimer();
    this.releaseHold();
  }

  schedulePress() {
    this.cancelHold();
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (!this.pressed || this.fired || this.latched || this.disposed) return;
      this.fired = true;
      this.onPress?.();
    }, this.holdDelayMs);
  }

  // 轮询偶尔会在鼠标移动时读到瞬时松开, 用去抖把这些毛刺吞掉.
  scheduleRelease() {
    this.cancelRelease();
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (this.pressed || this.latched || !this.fired || this.disposed) return;
      this.fired = false;
      this.onRelease?.();
    }, this.releaseDebounceMs);
  }

  releaseHold() {
    this.cancelHold();
    this.cancelRelease();
    if (!this.fired) return;
    this.fired = false;
    this.onRelease?.();
  }

  cancelHold() {
    if (this.holdTimer === null) return;
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }

  cancelRelease() {
    if (this.releaseTimer === null) return;
    clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
  }
}

function buildKeycodeMap(keys) {
  const map = new Map();
  const pairs = [
    [keys.Shift, 8],
    [keys.ShiftRight, 128],
    [keys.Ctrl, 4],
    [keys.CtrlRight, 64],
    [keys.Alt, 2],
    [keys.AltRight, 32],
    [keys.Meta, 1],
    [keys.MetaRight, 16],
  ];
  for (const [code, bit] of pairs) {
    if (Number.isFinite(code)) map.set(code, bit);
  }
  return map;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : "未知错误";
}
