import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowManager } from "./window-manager.mjs";
import { ModifierWatcher } from "./input/modifier-watcher.mjs";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getFocusedWindow: () => null },
  screen: {
    on() {},
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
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
  let state = { displayId: 1, bounds: { ...origin }, collapsed, pinned: true };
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
    id: 8, visible: true, ignoring: false,
    isDestroyed: () => false,
    isVisible() { return this.visible; },
    show: vi.fn(), showInactive: vi.fn(),
    setIgnoreMouseEvents(value: boolean) { this.ignoring = value; },
    getBounds: () => ({ ...bounds }),
    setBounds: vi.fn((next: typeof bounds) => { bounds = { ...next }; }),
    setMinimumSize() {}, setResizable() {}, setHasShadow() {},
    webContents: Object.assign(new EventEmitter(), { id: 8, send: vi.fn(), isDestroyed: () => false }),
  });
  const manager = new WindowManager(store, { isAppActive: () => true, getNativeFocusedWindow });
  manager.wayland = false;
  manager.windows.set("note", window);
  manager.watchWindowInteraction(window);
  manager.focusState.startPolling();
  return { manager, window, store };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }));
afterEach(() => vi.useRealTimers());

describe("窗口操作与半透明避让", () => {
  it.each([false, true])("显示器反复重排只校正越界位置, 全程保持避让 (collapsed=%s)", (collapsed) => {
    const { manager, window } = setup(collapsed);
    manager.beginAvoidance();
    const ignore = vi.spyOn(window, "setIgnoreMouseEvents");
    window.webContents.send.mockClear();
    manager.constrainAllWindows();
    expect(window.setBounds).not.toHaveBeenCalled();

    const smaller = { x: 0, y: 0, width: 700, height: 900 };
    vi.spyOn(manager, "findDisplay").mockReturnValue({ bounds: smaller, workArea: smaller });
    manager.constrainAllWindows();
    manager.constrainAllWindows();
    vi.advanceTimersByTime(600);
    expect(window.setBounds).toHaveBeenCalledExactlyOnceWith({
      ...origin, x: 700 - origin.width, height: collapsed ? 22 : origin.height,
    }, false);
    expect(window.show).not.toHaveBeenCalled();
    expect(window.showInactive).not.toHaveBeenCalled();
    expect(window.webContents.send).not.toHaveBeenCalled();
    expect(ignore).not.toHaveBeenCalled();
    expect(window.ignoring).toBe(true);
  });

  it("侧边架穿透期间仍按工作区贴边, 不切换展开或避让状态", () => {
    const { manager, window, store } = setup();
    manager.windows.clear();
    manager.shelfWindow = window;
    Object.assign(store, {
      state: { shelf: { displayId: 1 } },
      listDockedNotes: () => [{ id: "note" }],
      getShelfPlacement: () => ({ edge: "right", x: 1, y: 0.5 }),
    });
    manager.beginAvoidance();
    const ignore = vi.spyOn(window, "setIgnoreMouseEvents");
    window.webContents.send.mockClear();
    manager.constrainAllWindows();
    manager.constrainAllWindows();
    vi.advanceTimersByTime(600);
    expect(window.setBounds).toHaveBeenCalledExactlyOnceWith({ x: 1404, y: 432, width: 36, height: 36 }, false);
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith("shelf:placement", "right");
    expect(ignore).not.toHaveBeenCalled();
    expect(window.ignoring).toBe(true);
  });

  it("已显示的便签不重复显示, 显式编辑仍获得焦点", () => {
    const { manager, window } = setup();
    const focus = vi.spyOn(manager, "focusForEditing").mockImplementation(() => {});
    manager.showNoteWindow(window, { focus: true });
    manager.showNoteWindow(window, { inactive: true });
    expect(window.show).not.toHaveBeenCalled();
    expect(window.showInactive).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledExactlyOnceWith(window);
    window.visible = false;
    manager.showNoteWindow(window, { inactive: true });
    expect(window.showInactive).toHaveBeenCalledTimes(1);
  });

  it.each(["hold", "latch"])("Windows %s 焦点事件缺失时仍可半透明和恢复, 不修改窗口坐标", (mode) => {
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
    expect(window.ignoring).toBe(false);
    nativeFocused = null;
    vi.advanceTimersByTime(600);
    expect(window.ignoring).toBe(true);
    if (mode === "latch") {
      clock = 600;
      watcher.handleMask(2);
      expect(window.ignoring).toBe(false);
      watcher.handleMask(0);
      expect(window.ignoring).toBe(true);
    }
    manager.handleBrowserWindowFocus(window, "pointer");
    expect(window.ignoring).toBe(false);
    nativeFocused = window;
    vi.advanceTimersByTime(600);
    expect(window.ignoring).toBe(false);
    nativeFocused = null;
    vi.advanceTimersByTime(600);
    expect(window.ignoring).toBe(true);
    watcher.dispose();
    expect(window.ignoring).toBe(false);
    expect(window.getBounds()).toEqual(origin);
    expect(window.setBounds).not.toHaveBeenCalled();
  });

  it("展开编辑时恢复, 失焦后立即重新半透明; macOS 继续使用焦点事件", () => {
    const { manager, window } = setup(true);
    manager.beginAvoidance();
    expect(window.ignoring).toBe(true);
    manager.handleBrowserWindowFocus(window);
    manager.toggleCollapse("note");
    expect(window.ignoring).toBe(false);
    vi.advanceTimersByTime(200);
    expect(window.getBounds()).toEqual(origin);
    expect(window.ignoring).toBe(false);
    manager.handleBrowserWindowBlur(window);
    vi.advanceTimersByTime(1);
    expect(window.ignoring).toBe(true);
    manager.endAvoidance();
    expect(window.ignoring).toBe(false);
    expect(window.getBounds()).toEqual(origin);
  });

  it("快速切换收起/展开后恢复正常显示, 收起条仍可半透明", () => {
    const { manager, window } = setup();
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(32);
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(300);
    expect(window.getBounds()).toEqual(origin);
    expect(window.ignoring).toBe(false);
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(300);
    expect(window.ignoring).toBe(true);
    manager.endAvoidance();
    expect(window.ignoring).toBe(false);
    expect(window.getBounds().height).toBe(22);
  });

  it.each(["move", "resize"])("%s 期间可见, 操作后的真实位置可以保存且解除避让不回滚", (operation) => {
    const { manager, window, store } = setup();
    manager.beginAvoidance();
    if (operation === "move") manager.beginMove("note", window.webContents);
    else manager.beginResize("note", window.webContents);
    expect(window.ignoring).toBe(false);
    const next = { ...origin, x: 650, width: operation === "resize" ? 330 : origin.width };
    window.setBounds(next);
    vi.advanceTimersByTime(600);
    expect(window.ignoring).toBe(false);
    if (operation === "move") manager.endMove("note", window.webContents);
    else manager.endResize("note", window.webContents);
    vi.advanceTimersByTime(1);
    expect(window.ignoring).toBe(true);
    expect(store.updateWindow).toHaveBeenCalledWith("note", expect.objectContaining({ bounds: next }));
    manager.endAvoidance();
    expect(window.getBounds()).toEqual(next);
    expect(window.ignoring).toBe(false);
  });

  it("主窗口获得焦点解除便签保护, 迟到的 blur 不清除新的编辑窗口", () => {
    const { manager, window } = setup();
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    const main = { ...window, id: 99 };
    manager.handleBrowserWindowFocus(main);
    vi.advanceTimersByTime(1);
    expect(window.ignoring).toBe(true);
    manager.handleBrowserWindowFocus(window);
    manager.handleBrowserWindowBlur(main);
    vi.advanceTimersByTime(1);
    expect(window.ignoring).toBe(false);
    expect(manager.getActiveWindow()).toBe(window);
  });

  it.each([50, 1_500])("侧边架避让 %i ms 后从头计算悬停时间", (duration) => {
    const { manager, window } = setup();
    manager.windows.clear();
    manager.shelfWindow = window;
    const expand = vi.spyOn(manager, "setShelfExpanded").mockResolvedValue(undefined);
    manager.armShelfHoverExpansion();
    vi.advanceTimersByTime(700);
    manager.beginAvoidance();
    vi.advanceTimersByTime(duration);
    expect(expand).not.toHaveBeenCalled();

    manager.endAvoidance();
    vi.advanceTimersByTime(700);
    expect(expand).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(expand).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("侧边架编辑和拖动期间受保护, 结束操作后重新半透明", () => {
    const { manager, window } = setup();
    manager.windows.clear();
    manager.shelfWindow = window;
    manager.shelfExpanded = true;
    manager.handleBrowserWindowFocus(window);
    manager.beginAvoidance();
    expect(window.ignoring).toBe(false);
    manager.shelfMoveSession = {};
    manager.handleApplicationBlur();
    vi.advanceTimersByTime(600);
    expect(window.ignoring).toBe(false);
    manager.shelfMoveSession = null;
    vi.advanceTimersByTime(600);
    expect(window.ignoring).toBe(true);
    manager.endAvoidance();
    expect(window.ignoring).toBe(false);
  });

  it("隐藏时恢复显示, 再显示重新参与, 退出准备恢复交互", () => {
    const { manager, window } = setup();
    manager.beginAvoidance();
    window.visible = false;
    window.emit("hide");
    expect(window.ignoring).toBe(false);
    window.visible = true;
    window.emit("show");
    vi.advanceTimersByTime(1);
    expect(window.ignoring).toBe(true);
    manager.prepareToQuit();
    expect(window.ignoring).toBe(false);
    expect(window.getBounds()).toEqual(origin);
  });
});
