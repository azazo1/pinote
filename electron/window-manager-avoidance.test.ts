import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowManager } from "./window-manager.mjs";
import { ModifierWatcher } from "./input/modifier-watcher.mjs";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getFocusedWindow: () => null },
  screen: {
    on() {},
    getCursorScreenPoint: () => ({ x: 700, y: 390 }),
    getDisplayMatching: () => ({ id: 1, scaleFactor: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
  },
}));
vi.mock("electron-log/main.js", () => ({ default: { info() {}, warn() {} } }));

const origin = { x: 600, y: 380, width: 253, height: 220 };
function setup(collapsed = false, getNativeFocusedWindow = null) {
  let state = { bounds: { ...origin }, collapsed, pinned: true };
  let bounds = { ...origin, height: collapsed ? 22 : origin.height };
  const store = {
    getWindowState: () => state,
    getDockState: () => "free",
    listDockedNotes: () => [],
    isDocked: () => false,
    isDraft: () => false,
    updateWindow: vi.fn((_id: string, patch: Partial<typeof state>) => { state = { ...state, ...patch }; }),
  };
  const window = Object.assign(new EventEmitter(), {
    id: 8, visible: true, opacity: 0.7, ignoring: false,
    isDestroyed: () => false,
    isVisible() { return this.visible; },
    getOpacity() { return this.opacity; },
    setOpacity(value: number) { this.opacity = value; },
    setIgnoreMouseEvents(value: boolean) { this.ignoring = value; },
    getBounds: () => ({ ...bounds }),
    setBounds: vi.fn((next: typeof bounds) => { bounds = { ...next }; }),
    setMinimumSize() {}, setResizable() {}, setShape() {},
    webContents: Object.assign(new EventEmitter(), { id: 8, send() {}, isDestroyed: () => false }),
  });
  const manager = new WindowManager(store, { isAppActive: () => true, getNativeFocusedWindow });
  manager.avoidance.platform = "win32";
  manager.wayland = false;
  manager.windows.set("note", window);
  manager.watchWindowInteraction(window);
  manager.focusState.startPolling();
  return { manager, window, store };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }));
afterEach(() => vi.useRealTimers());

describe("窗口操作与透明避让", () => {
  it.each(["hold", "latch"])("Windows %s 焦点事件缺失时仍可透明和恢复, 不修改窗口坐标", (mode) => {
    let nativeFocused: unknown = null;
    const { manager, window } = setup(false, () => nativeFocused);
    nativeFocused = window;
    manager.handleBrowserWindowFocus(window);
    let clock = 0;
    const watcher = new ModifierWatcher({
      platform: "win32", modifier: "alt", now: () => clock,
      onPress: () => manager.beginAvoidance(), onRelease: () => manager.endAvoidance(),
      onSuspend: () => manager.suspendAvoidance(), onResume: () => manager.resumeAvoidance(),
    });
    watcher.handleMask(2);
    if (mode === "latch") {
      watcher.handleMask(0); clock = 150; watcher.handleMask(2); watcher.handleMask(0);
    }
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isActive()).toBe(true);
    expect(window.opacity).toBe(0.7);
    nativeFocused = null;
    vi.advanceTimersByTime(600);
    expect(window.opacity).toBe(0);
    expect(window.ignoring).toBe(true);
    if (mode === "latch") {
      clock = 600;
      watcher.handleMask(2);
      expect(window.opacity).toBe(0.7);
      watcher.handleMask(0);
      expect(window.opacity).toBe(0);
    }
    manager.handleBrowserWindowFocus(window, "pointer");
    expect(window.opacity).toBe(0.7);
    nativeFocused = window;
    vi.advanceTimersByTime(600);
    expect(window.opacity).toBe(0.7);
    nativeFocused = null;
    vi.advanceTimersByTime(600);
    expect(window.opacity).toBe(0);
    watcher.dispose();
    expect(window.opacity).toBe(0.7);
    expect(window.ignoring).toBe(false);
    expect(window.getBounds()).toEqual(origin);
    expect(window.setBounds).not.toHaveBeenCalled();
  });

  it("展开编辑时恢复, 失焦后立即重新透明; macOS 继续使用焦点事件", () => {
    const { manager, window } = setup(true);
    manager.beginAvoidance();
    expect(window.opacity).toBe(0);
    manager.handleBrowserWindowFocus(window);
    manager.toggleCollapse("note");
    expect(window.opacity).toBe(0.7);
    vi.advanceTimersByTime(200);
    expect(window.getBounds()).toEqual(origin);
    expect(window.opacity).toBe(0.7);
    manager.handleBrowserWindowBlur(window);
    vi.advanceTimersByTime(1);
    expect(window.opacity).toBe(0);
    manager.endAvoidance();
    expect(window.opacity).toBe(0.7);
    expect(window.getBounds()).toEqual(origin);
  });

  it("快速切换收起/展开后恢复正常显示, 收起条仍可透明", () => {
    const { manager, window } = setup();
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(32);
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(300);
    expect(window.getBounds()).toEqual(origin);
    expect(window.opacity).toBe(0.7);
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(300);
    expect(window.opacity).toBe(0);
    manager.endAvoidance();
    expect(window.opacity).toBe(0.7);
    expect(window.getBounds().height).toBe(22);
  });

  it.each(["move", "resize"])("%s 期间可见, 操作后的真实位置可以保存且解除避让不回滚", (operation) => {
    const { manager, window, store } = setup();
    manager.beginAvoidance();
    if (operation === "move") manager.beginMove("note", window.webContents);
    else manager.beginResize("note", window.webContents);
    expect(window.opacity).toBe(0.7);
    const next = { ...origin, x: 650, width: operation === "resize" ? 330 : origin.width };
    window.setBounds(next);
    vi.advanceTimersByTime(600);
    expect(window.opacity).toBe(0.7);
    if (operation === "move") manager.endMove("note", window.webContents);
    else manager.endResize("note", window.webContents);
    vi.advanceTimersByTime(1);
    expect(window.opacity).toBe(0);
    expect(store.updateWindow).toHaveBeenCalledWith("note", expect.objectContaining({ bounds: next }));
    manager.endAvoidance();
    expect(window.getBounds()).toEqual(next);
    expect(window.opacity).toBe(0.7);
  });

  it("主窗口获得焦点解除便签保护, 迟到的 blur 不清除新的编辑窗口", () => {
    const { manager, window } = setup();
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    const main = { ...window, id: 99 };
    manager.handleBrowserWindowFocus(main);
    vi.advanceTimersByTime(1);
    expect(window.opacity).toBe(0);
    manager.handleBrowserWindowFocus(window);
    manager.handleBrowserWindowBlur(main);
    vi.advanceTimersByTime(1);
    expect(window.opacity).toBe(0.7);
    expect(manager.getActiveWindow()).toBe(window);
  });

  it("侧边架编辑和拖动期间受保护, 结束操作后重新透明", () => {
    const { manager, window } = setup();
    manager.windows.clear();
    manager.shelfWindow = window;
    manager.shelfExpanded = true;
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    expect(window.opacity).toBe(0.7);
    manager.shelfMoveSession = {};
    manager.handleApplicationBlur();
    vi.advanceTimersByTime(600);
    expect(window.opacity).toBe(0.7);
    manager.shelfMoveSession = null;
    vi.advanceTimersByTime(600);
    expect(window.opacity).toBe(0);
    manager.endAvoidance();
    expect(window.opacity).toBe(0.7);
  });

  it("隐藏时恢复原透明度, 再显示重新参与, 退出准备恢复交互", () => {
    const { manager, window } = setup();
    manager.beginAvoidance();
    window.visible = false;
    window.emit("hide");
    expect(window.opacity).toBe(0.7);
    window.visible = true;
    window.emit("show");
    vi.advanceTimersByTime(1);
    expect(window.opacity).toBe(0);
    manager.prepareToQuit();
    expect(window.opacity).toBe(0.7);
    expect(window.ignoring).toBe(false);
    expect(window.getBounds()).toEqual(origin);
  });
});
