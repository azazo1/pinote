import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowManager } from "./window-manager.mjs";
import { ModifierWatcher } from "./input/modifier-watcher.mjs";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getFocusedWindow: () => null },
  screen: {
    on() {},
    getCursorScreenPoint: () => ({ x: 700, y: 390 }),
    getDisplayMatching: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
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
    getPreferences: () => ({ dockMode: "shelf" }),
    listDockedNotes: () => [],
    isDocked: () => false,
    isDraft: () => false,
    updateWindow: vi.fn((_id: string, patch: Partial<typeof state>) => { state = { ...state, ...patch }; }),
  };
  const window = {
    id: 8,
    visible: true,
    isDestroyed: () => false,
    isVisible() { return this.visible; },
    getBounds: () => ({ ...bounds }),
    setBounds: (next: typeof bounds) => { bounds = { ...next }; },
    setIgnoreMouseEvents: vi.fn(),
    setMinimumSize() {},
    setResizable() {},
    setShape() {},
    webContents: { id: 8, send() {} },
  };
  const manager = new WindowManager(store, { isAppActive: () => true, getNativeFocusedWindow });
  manager.wayland = false;
  manager.windows.set("note", window);
  return { manager, window, store };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }));
afterEach(() => vi.useRealTimers());

describe("窗口操作与避让", () => {
  it.each(["hold", "latch"])("Windows %s 在焦点事件缺失后恢复避让, 再次聚焦仍保护编辑", (mode) => {
    let nativeFocused: unknown = null;
    const { manager, window } = setup(false, () => nativeFocused);
    const main = { ...window, id: 99 };
    nativeFocused = window;
    manager.handleBrowserWindowFocus(window);
    let clock = 0;
    const watcher = new ModifierWatcher({
      platform: "win32", modifier: "alt", now: () => clock,
      onPress: () => manager.beginAvoidance(),
      onRelease: () => manager.endAvoidance(),
      onSuspend: () => manager.suspendAvoidance(),
      onResume: () => manager.resumeAvoidance(),
    });
    watcher.handleMask(2);
    if (mode === "latch") {
      watcher.handleMask(0);
      clock = 150;
      watcher.handleMask(2);
      watcher.handleMask(0);
    }
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isActive()).toBe(true);
    expect(window.getBounds()).toEqual(origin);

    // 不发送 blur/focus; Pinote 仍活跃, 旧便签必须恢复参与.
    nativeFocused = main;
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isTracking(window)).toBe(true);
    expect(window.getBounds()).not.toEqual(origin);

    // pointer 先于原生焦点改变时也必须立即归还被点击窗口.
    manager.handleBrowserWindowFocus(window, "pointer");
    expect(window.getBounds()).toEqual(origin);
    nativeFocused = window;
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).toEqual(origin);
    expect(manager.avoidance.isTracking(window)).toBe(false);

    // 切到其他应用同样不依赖 blur 事件.
    nativeFocused = null;
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).not.toEqual(origin);
    watcher.dispose();
    vi.advanceTimersByTime(1600);
    expect(window.getBounds()).toEqual(origin);
    expect(manager.avoidance.isActive()).toBe(false);
  });

  it.each(["hold", "latch"])("%s 使用同一编辑保护, 失焦恢复和精确回位规则", (mode) => {
    const { manager, window } = setup();
    let clock = 0;
    const watcher = new ModifierWatcher({
      platform: "darwin", modifier: "meta", now: () => clock,
      onPress: () => manager.beginAvoidance(),
      onRelease: () => manager.endAvoidance(),
      onSuspend: () => manager.suspendAvoidance(),
      onResume: () => manager.resumeAvoidance(),
    });
    manager.handleBrowserWindowFocus(window);
    watcher.handleMask(1);
    if (mode === "latch") {
      watcher.handleMask(0);
      clock = 150;
      watcher.handleMask(1);
      watcher.handleMask(0);
    }
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isActive()).toBe(true);
    expect(window.getBounds()).toEqual(origin);
    manager.handleBrowserWindowBlur(window);
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).not.toEqual(origin);
    if (mode === "latch") {
      clock = 600;
      watcher.handleMask(1);
      vi.advanceTimersByTime(600);
      expect(window.getBounds()).toEqual(origin);
      watcher.handleMask(0);
      vi.advanceTimersByTime(600);
      expect(window.getBounds()).not.toEqual(origin);
    }
    watcher.dispose();
    vi.advanceTimersByTime(1600);
    expect(window.getBounds()).toEqual(origin);
    expect(manager.avoidance.isActive()).toBe(false);
  });
  it("保持期间展开的便签在编辑时不动, 失焦后无需重开避让即可让开并准确回位", () => {
    const { manager, window } = setup(true);
    manager.beginAvoidance();
    vi.advanceTimersByTime(400);
    expect(window.getBounds().y).not.toBe(origin.y);

    // 点击展开先于下一次避让 tick, 也必须同步交出位置控制权.
    manager.handleBrowserWindowFocus(window, "pointer");
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(400);
    expect(window.getBounds()).toEqual(origin);
    expect(manager.avoidance.isTracking(window)).toBe(false);

    manager.handleBrowserWindowBlur(window);
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isTracking(window)).toBe(true);
    expect(window.getBounds()).not.toEqual(origin);

    manager.endAvoidance();
    vi.advanceTimersByTime(1600);
    expect(window.getBounds()).toEqual(origin);
  });

  it("编辑中的便签收起后直接参与, 快速反向展开不会留下旧动画状态", () => {
    const { manager, window } = setup();
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(32);
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(400);
    expect(manager.animatingWindows.size).toBe(0);
    manager.handleBrowserWindowBlur(window);
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isTracking(window)).toBe(true);
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isTracking(window)).toBe(true);
    expect(window.getBounds().height).toBe(22);
  });

  it.each(["move", "resize"])("%s 期间不抢窗口, 完成后以用户的新位置/尺寸为原位", (operation) => {
    const { manager, window, store } = setup();
    manager.beginAvoidance();
    vi.advanceTimersByTime(400);
    if (operation === "move") manager.beginMove("note", window.webContents);
    else manager.beginResize("note", window.webContents);
    expect(window.getBounds()).toEqual(origin);

    const changed = { ...origin, x: 650, width: 330, height: 300 };
    window.setBounds(changed);
    vi.advanceTimersByTime(400);
    expect(window.getBounds()).toEqual(changed);
    expect(manager.avoidance.isTracking(window)).toBe(false);
    if (operation === "move") manager.endMove("note", window.webContents);
    else manager.endResize("note", window.webContents);
    expect(store.getWindowState().bounds).toEqual(changed);
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).not.toEqual(changed);
    store.updateWindow.mockClear();
    manager.persistBounds("note");
    expect(store.updateWindow).not.toHaveBeenCalled();
    manager.endAvoidance();
    vi.advanceTimersByTime(1600);
    expect(window.getBounds()).toEqual(changed);
  });

  it("焦点切换立即归还编辑窗口, 主窗口不继承保护, 迟到 blur 不影响新焦点", () => {
    const { manager, window } = setup();
    manager.beginAvoidance();
    vi.advanceTimersByTime(400);
    manager.handleBrowserWindowFocus(window);
    expect(window.getBounds()).toEqual(origin);
    const main = { ...window, id: 99 };
    manager.handleBrowserWindowFocus(main);
    manager.handleBrowserWindowBlur(window);
    expect(manager.getActiveWindow()).toBe(main);
    expect(manager.focusState.getEditing()).toBe(null);
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).not.toEqual(origin);
  });

  it("侧边架只在当前聚焦或正在拖动时受保护, 已展示便签不代表一直编辑", () => {
    const { manager, window } = setup();
    manager.windows.clear();
    manager.shelfWindow = window;
    manager.shelfExpanded = true;
    manager.activeDockedId = "hosted";
    manager.shelfHostedNoteId = "hosted";
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    vi.advanceTimersByTime(400);
    expect(window.getBounds()).toEqual(origin);
    manager.handleApplicationBlur();
    manager.shelfMoveSession = {};
    vi.advanceTimersByTime(400);
    expect(window.getBounds()).toEqual(origin);
    manager.shelfMoveSession = null;
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).not.toEqual(origin);
  });

  it("隐藏时恢复原位, 重新显示后无需重新开启保持", () => {
    const { manager, window } = setup();
    manager.beginAvoidance();
    vi.advanceTimersByTime(400);
    window.visible = false;
    vi.advanceTimersByTime(100);
    expect(window.getBounds()).toEqual(origin);
    window.visible = true;
    vi.advanceTimersByTime(600);
    expect(window.getBounds()).not.toEqual(origin);
  });
});
