import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AVOIDANCE_HOLD_DELAY_MS,
  AVOIDANCE_LATCH_TIMEOUT_MS,
  AVOIDANCE_RELEASE_DEBOUNCE_MS,
  ModifierWatcher,
} from "./modifier-watcher.mjs";

let clock = 0;

function createWatcher(overrides: Record<string, unknown> = {}) {
  const onPress = vi.fn();
  const onRelease = vi.fn();
  const watcher = new ModifierWatcher({
    platform: "darwin",
    modifier: "meta",
    helperPath: overrides.platform === "win32" ? null : "/fake/mac-modifier-state",
    fileExists: () => true,
    spawnProcess: () => ({ stdout: null, on: vi.fn(), kill: vi.fn() }),
    onPress,
    onRelease,
    logger: { info: vi.fn(), warn: vi.fn() },
    now: () => clock,
    ...overrides,
  });
  return { watcher, onPress, onRelease };
}

const winKeys = { Ctrl: 29, CtrlRight: 3613, Shift: 42, A: 30 };

async function watchWindowsCtrl() {
  const hook = Object.assign(new EventEmitter(), { start() {}, stop() {} });
  const result = createWatcher({
    platform: "win32",
    modifier: "control",
    now: () => Date.now(),
    loadUiohook: async () => ({ uIOhook: hook, UiohookKey: winKeys }),
  });
  expect(await result.watcher.start()).toBe(true);
  const down = (time: number, keycode = winKeys.Ctrl, flags = {}) => hook.emit("keydown", { time, keycode, ...flags });
  const up = (time: number, keycode = winKeys.Ctrl) => hook.emit("keyup", { time, keycode });
  return { ...result, down, up };
}

beforeEach(() => {
  vi.useFakeTimers();
  clock = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ModifierWatcher", () => {
  it("销毁监听器会结束已启用的避让并清空所有计时器", () => {
    const { watcher, onRelease } = createWatcher();
    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    watcher.dispose();
    watcher.dispose();
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("异步加载后端期间退出不会在退出后注册全局钩子", async () => {
    let loaded: (value: unknown) => void;
    const load = new Promise((resolve) => { loaded = resolve; });
    const hook = { on: vi.fn(), start: vi.fn() };
    const { watcher } = createWatcher({ platform: "win32", loadUiohook: () => load });
    const starting = watcher.start();
    watcher.dispose();
    loaded!({ uIOhook: hook, UiohookKey: { Meta: 1 } });
    expect(await starting).toBe(false);
    expect(hook.on).not.toHaveBeenCalled();
    expect(hook.start).not.toHaveBeenCalled();
    expect(await watcher.start()).toBe(false);
  });
  it("fires press only after the hold delay", () => {
    const { watcher, onPress } = createWatcher();

    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS - 20);
    expect(onPress).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("does not fire for a quick tap", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(1);
    vi.advanceTimersByTime(20);
    watcher.handleMask(0);
    vi.advanceTimersByTime(400);

    expect(onPress).not.toHaveBeenCalled();
    expect(onRelease).not.toHaveBeenCalled();
  });

  it("releases after the debounce once the modifier goes up", () => {
    const { watcher, onRelease } = createWatcher();

    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    watcher.handleMask(0);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS - 10);
    expect(onRelease).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10);
    expect(onRelease).toHaveBeenCalledTimes(1);
  });

  it("ignores a momentary release blip while the key is still down", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    expect(onPress).toHaveBeenCalledTimes(1);

    watcher.handleMask(0);
    vi.advanceTimersByTime(20);
    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS * 2);

    expect(onRelease).not.toHaveBeenCalled();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("latches avoidance on a double tap and clears it on the next double tap", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    // 第一次按下并松开: 普通临时避让.
    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    expect(onPress).toHaveBeenCalledTimes(1);
    watcher.handleMask(0);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS);
    expect(onRelease).toHaveBeenCalledTimes(1);

    // 双击: 第二次松开后才确认保持, 留出检测组合键的机会.
    clock += 150;
    watcher.handleMask(1);
    expect(onPress).toHaveBeenCalledTimes(1);
    watcher.handleMask(0);
    expect(onPress).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS * 3);
    expect(onRelease).toHaveBeenCalledTimes(1);

    // 再次双击解除保持.
    clock += 400;
    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    expect(onRelease).toHaveBeenCalledTimes(1);
    watcher.handleMask(0);
    expect(onRelease).toHaveBeenCalledTimes(2);
  });

  it("does not latch when the second press is too late", () => {
    const { watcher, onPress } = createWatcher();

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 500;
    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);

    expect(onPress).toHaveBeenCalledTimes(1);
    watcher.handleMask(0);
  });

  it("reverses while the key is held in latch mode", () => {
    const onSuspend = vi.fn();
    const onResume = vi.fn();
    const { watcher } = createWatcher({ onSuspend, onResume });

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    watcher.handleMask(0);

    // 保持模式下再按住: 反向, 临时取消避让.
    clock += 400;
    watcher.handleMask(1);
    expect(onSuspend).toHaveBeenCalledTimes(1);

    watcher.handleMask(0);
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("does not latch when the two presses are on different sides", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(16);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    expect(onPress).toHaveBeenCalledTimes(1);

    // 不是保持: 松开后正常恢复.
    watcher.handleMask(0);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS * 2);
    expect(onRelease).toHaveBeenCalledTimes(1);
  });

  it("latches when the same side is pressed twice", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(16);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(16);
    expect(onPress).not.toHaveBeenCalled();

    watcher.handleMask(0);
    expect(onPress).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS * 2);
    expect(onRelease).not.toHaveBeenCalled();
  });

  it("cancels a latch automatically after the timeout", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    watcher.handleMask(0);
    expect(onPress).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(AVOIDANCE_LATCH_TIMEOUT_MS - 100);
    expect(onRelease).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onRelease).toHaveBeenCalledTimes(1);
  });

  it("等待第二次松开期间超时, 不会在松开时重新进入保持", () => {
    const { watcher } = createWatcher({ latchTimeoutMs: 250 });
    watcher.handleMask(1);
    watcher.handleMask(0);
    clock = 150;
    watcher.handleMask(1);
    watcher.handleMask(0);
    expect(watcher.latched).toBe(true);
    clock = 400;
    watcher.handleMask(1);
    watcher.handleMask(0);
    vi.advanceTimersByTime(200);
    clock = 550;
    watcher.handleMask(1);
    vi.advanceTimersByTime(50);
    expect(watcher.latched).toBe(false);
    clock = 580;
    watcher.handleMask(0);
    expect(watcher.latched).toBe(false);
  });

  it("keeps the latch forever when the timeout is turned off", () => {
    const { watcher, onPress, onRelease } = createWatcher({ latchTimeoutEnabled: false });

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    watcher.handleMask(0);
    expect(onPress).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(AVOIDANCE_LATCH_TIMEOUT_MS * 2);
    expect(onRelease).not.toHaveBeenCalled();
  });

  it("cancels a pending timeout when the option is turned off", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    watcher.handleMask(0);
    expect(onPress).toHaveBeenCalledTimes(1);

    watcher.setLatchTimeout(false);
    vi.advanceTimersByTime(AVOIDANCE_LATCH_TIMEOUT_MS * 2);
    expect(onRelease).not.toHaveBeenCalled();
  });

  it("第二次松开前保持有效, 松开后解除且不再触发临时避让", () => {
    const { watcher, onPress, onRelease } = createWatcher();

    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    watcher.handleMask(0);
    expect(onPress).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS * 3);
    expect(onRelease).not.toHaveBeenCalled();

    // 第二次按住时仍可成为组合快捷键, 不能提前解除.
    clock += 400;
    watcher.handleMask(1);
    watcher.handleMask(0);
    clock += 150;
    watcher.handleMask(1);
    expect(onRelease).not.toHaveBeenCalled();

    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS * 2);
    expect(onPress).toHaveBeenCalledTimes(1);
    watcher.handleMask(0);
    expect(onRelease).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS * 2);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("ignores other modifiers", () => {
    const { watcher, onPress } = createWatcher({ modifier: "alt" });

    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);

    expect(onPress).not.toHaveBeenCalled();
  });

  it("drops stale press state when the modifier changes", () => {
    const { watcher, onRelease } = createWatcher();

    watcher.handleMask(1);
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    watcher.setModifier("alt");
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);

    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(watcher.modifier).toBe("alt");
  });

  it("refuses to start without the helper binary", async () => {
    const { watcher } = createWatcher({ fileExists: () => false });

    expect(await watcher.start()).toBe(false);
  });

  it.each([4, 64])("Windows 轮询状态 %i 在无钩子事件时支持 Ctrl 长按, 松开和双击", async (mask) => {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, kill: vi.fn() });
    const loadUiohook = vi.fn();
    const { watcher, onPress, onRelease } = createWatcher({
      platform: "win32", modifier: "control", helperPath: "windows-modifier-state.exe",
      spawnProcess: () => child, loadUiohook,
    });
    expect(await watcher.start()).toBe(true);
    stdout.write(`0 0\n${mask} 50\n`);
    vi.advanceTimersByTime(600);
    expect(onPress).toHaveBeenCalledTimes(1);
    stdout.write("0 650\n");
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS);
    expect(onRelease).toHaveBeenCalledTimes(1);

    stdout.write(`${mask} 800\n${mask | 256} 830\n0 890\n${mask} 980\n0 1050\n`);
    expect(watcher.latched).toBe(false);
    stdout.write(`${mask} 1600\n0 1680\n${mask} 1770\n0 1850\n`);
    expect(watcher.latched).toBe(true);
    expect(onPress).toHaveBeenCalledTimes(2);
    watcher.dispose();
    child.emit("close", 0);
    expect(loadUiohook).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
    stdout.destroy();
  });

  it("Windows 轮询程序退出时恢复显示, 切换到钩子继续处理长按", async () => {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout });
    const hook = Object.assign(new EventEmitter(), { start() {}, stop() {} });
    const { watcher, onPress, onRelease } = createWatcher({
      platform: "win32", modifier: "control", helperPath: "windows-modifier-state.exe",
      spawnProcess: () => child, loadUiohook: async () => ({ uIOhook: hook, UiohookKey: winKeys }),
    });
    await watcher.start();
    stdout.write("4 100\n");
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    child.emit("close", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(onRelease).toHaveBeenCalledOnce();
    hook.emit("keydown", { keycode: winKeys.Ctrl, time: 1000, ctrlKey: true });
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    expect(onPress).toHaveBeenCalledTimes(2);
    watcher.dispose();
    stdout.destroy();
  });

  it("Windows 按事件时间识别排队送达的 Ctrl 双击, 再双击解除", async () => {
    const { watcher, down, up, onPress, onRelease } = await watchWindowsCtrl();
    down(1000);
    up(1090);
    down(1170);
    up(1250);
    vi.advanceTimersByTime(500);
    expect(watcher.latched).toBe(true);
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onRelease).not.toHaveBeenCalled();

    down(2000);
    up(2080);
    down(2160);
    up(2240);
    expect(watcher.latched).toBe(false);
    expect(onRelease).toHaveBeenCalledTimes(1);
    watcher.dispose();
  });

  it("Windows 第一次 Ctrl 已经触发临时避让, 松开后快速再按仍能保持", async () => {
    const { watcher, down, up, onPress, onRelease } = await watchWindowsCtrl();
    down(1000);
    vi.advanceTimersByTime(160);
    expect(onPress).toHaveBeenCalledTimes(1);
    up(1160);
    vi.advanceTimersByTime(170);
    expect(onRelease).toHaveBeenCalledTimes(1);
    down(1330);
    vi.advanceTimersByTime(100);
    up(1430);
    vi.advanceTimersByTime(500);
    expect(watcher.latched).toBe(true);
    expect(onRelease).toHaveBeenCalledTimes(1);
    watcher.dispose();
  });

  it.each([winKeys.A, winKeys.Shift, 0])("Windows 缺少键码 %i 的松开事件不会永久阻止 Ctrl 双击", async (key) => {
    const { watcher, down, up } = await watchWindowsCtrl();
    down(100, key);
    vi.advanceTimersByTime(3000);
    down(3100, winKeys.Ctrl, { ctrlKey: true, shiftKey: false });
    up(3180);
    if (key === 0) down(3200, 0);
    vi.advanceTimersByTime(150);
    down(3250);
    up(3330);
    expect(watcher.latched).toBe(true);
    watcher.dispose();
  });

  it("Windows 的 Ctrl 组合键, 左右混按, 间隔过长和长按均不触发保持", async () => {
    const { watcher, down, up, onRelease } = await watchWindowsCtrl();
    down(1000);
    down(1010, winKeys.A);
    up(1060, winKeys.A);
    up(1080);
    down(1160);
    up(1240);
    expect(watcher.latched).toBe(false);
    down(1320, winKeys.CtrlRight);
    up(1400, winKeys.CtrlRight);
    expect(watcher.latched).toBe(false);
    down(1900, winKeys.CtrlRight);
    up(1980, winKeys.CtrlRight);
    expect(watcher.latched).toBe(false);
    down(2060, winKeys.CtrlRight);
    vi.advanceTimersByTime(400);
    up(2460, winKeys.CtrlRight);
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS);
    expect(watcher.latched).toBe(false);
    expect(onRelease).toHaveBeenCalledTimes(1);
    watcher.dispose();
  });

  it("drives the mask from uiohook key events on Windows", async () => {
    const handlers = {};
    const hook = {
      on: (name, handler) => { handlers[name] = handler; },
      off: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    const keycodes = { Meta: 3675, MetaRight: 3676, Alt: 56, AltRight: 3640, Ctrl: 29, CtrlRight: 3613, Shift: 42, ShiftRight: 54 };
    const { watcher, onPress, onRelease } = createWatcher({
      platform: "win32",
      modifier: "alt",
      helperPath: null,
      loadUiohook: async () => ({ uIOhook: hook, UiohookKey: keycodes }),
    });

    expect(await watcher.start()).toBe(true);
    handlers.keydown({ keycode: keycodes.Alt });
    vi.advanceTimersByTime(AVOIDANCE_HOLD_DELAY_MS);
    expect(onPress).toHaveBeenCalledTimes(1);

    handlers.keyup({ keycode: keycodes.Alt });
    vi.advanceTimersByTime(AVOIDANCE_RELEASE_DEBOUNCE_MS);
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(hook.start).toHaveBeenCalledTimes(1);
  });

  describe.each([false, true])("组合键过滤, 初始保持状态 %s", (latched) => {
    it.each([
      { name: "第一次短按中使用普通键", events: [[1000, 1], [1010, 257], [1020, 1], [1030, 0], [1150, 1], [1180, 0]] },
      { name: "第二次短按中使用普通键", events: [[1000, 1], [1030, 0], [1150, 1], [1160, 257], [1170, 1], [1180, 0]] },
      { name: "两次短按之间使用普通键", events: [[1000, 1], [1030, 0], [1050, 256], [1070, 0], [1150, 1], [1180, 0]] },
      { name: "普通键先按住再按修饰键", events: [[990, 256], [1000, 257], [1020, 1], [1030, 0], [1150, 1], [1180, 0]] },
      { name: "第二次短按中加入 Shift", events: [[1000, 1], [1030, 0], [1150, 1], [1160, 9], [1170, 1], [1180, 0]] },
      { name: "两次短按之间使用 Shift", events: [[1000, 1], [1030, 0], [1050, 8], [1070, 0], [1150, 1], [1180, 0]] },
      { name: "两侧 Command 同时按下", events: [[1000, 1], [1030, 0], [1150, 1], [1160, 17], [1170, 1], [1180, 0]] },
      { name: "第二次变成长按", events: [[1000, 1], [1030, 0], [1150, 1], [1500, 0]] },
    ])("$name 不切换保持, 后续独立双击仍有效", ({ events }) => {
      const { watcher, onRelease } = createWatcher({ latchTimeoutEnabled: false });
      if (latched) {
        watcher.handleMask(1);
        watcher.handleMask(0);
        clock = 150;
        watcher.handleMask(1);
        watcher.handleMask(0);
      }
      for (const [at, mask] of events) {
        clock = at;
        watcher.handleMask(mask);
      }
      expect(watcher.latched).toBe(latched);
      expect(onRelease).not.toHaveBeenCalled();
      for (const [at, mask] of [[2000, 1], [2030, 0], [2150, 1], [2180, 0]]) {
        clock = at;
        watcher.handleMask(mask);
      }
      expect(watcher.latched).toBe(!latched);
      watcher.dispose();
    });
  });

  it("macOS helper 的按键计数排除轮询间隙中的短促组合键", async () => {
    const stdout = new PassThrough();
    const { watcher, onRelease } = createWatcher({
      latchTimeoutEnabled: false,
      spawnProcess: () => ({ stdout, on: vi.fn(), kill: vi.fn() }),
    });
    await watcher.start();
    const sample = (at: number, mask: number, count: number) => {
      clock = at;
      stdout.write(`${mask} ${count}\n`);
    };
    stdout.write("p0\n");
    for (const [at, mask] of [[0, 0], [100, 1], [130, 0], [250, 1], [280, 0]]) sample(at, mask, 10);
    expect(watcher.latched).toBe(true);
    sample(1000, 1, 10);
    sample(1030, 0, 10);
    sample(1150, 1, 10);
    // 字母键与第二次 Command 都已经松开, 只有累计事件数发生变化.
    sample(1180, 0, 11);
    expect(watcher.latched).toBe(true);
    expect(onRelease).not.toHaveBeenCalled();
    sample(1300, 1, 11);
    sample(1330, 0, 11);
    expect(watcher.latched).toBe(true);
    watcher.dispose();
    stdout.destroy();
  });

  it("uiohook 排除组合键并区分左右修饰键", async () => {
    const handlers: Record<string, (event: { keycode: number }) => void> = {};
    const hook = { on: (name, handler) => { handlers[name] = handler; }, start() {}, off() {}, stop() {} };
    const { watcher } = createWatcher({
      platform: "win32",
      latchTimeoutEnabled: false,
      loadUiohook: async () => ({ uIOhook: hook, UiohookKey: { Meta: 10, MetaRight: 11, Shift: 12 } }),
    });
    await watcher.start();
    const tap = (at: number, keycode: number) => {
      clock = at;
      handlers.keydown({ keycode });
      clock += 30;
      handlers.keyup({ keycode });
    };
    tap(0, 10);
    tap(150, 11);
    expect(watcher.latched).toBe(false);
    tap(500, 11);
    tap(650, 11);
    expect(watcher.latched).toBe(true);
    tap(1000, 10);
    clock = 1150;
    handlers.keydown({ keycode: 10 });
    handlers.keydown({ keycode: 30 });
    handlers.keydown({ keycode: 31 });
    handlers.keyup({ keycode: 30 });
    handlers.keyup({ keycode: 10 });
    tap(1300, 10);
    expect(watcher.latched).toBe(true);
    handlers.keyup({ keycode: 31 });
    tap(2000, 10);
    tap(2150, 10);
    expect(watcher.latched).toBe(false);
    watcher.dispose();
  });

  it("skips Wayland sessions", async () => {
    const { watcher } = createWatcher({ platform: "linux", wayland: true });

    expect(await watcher.start()).toBe(false);
  });
});
