import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowManager } from "./window-manager.mjs";

function display(id: number, x: number, y: number) {
  const bounds = { x, y, width: 1440, height: 900 };
  return { id, bounds, workArea: bounds, scaleFactor: 1 };
}

const events = new EventEmitter();
const primary = display(1, 0, 0);
const external = display(2, 1440, 380);
let displays = [primary];
vi.mock("electron", () => ({
  app: {}, BrowserWindow: {},
  screen: {
    on: (event: string, callback: () => void) => events.on(event, callback),
    getAllDisplays: () => displays,
    getDisplayNearestPoint: () => displays[0],
    getDisplayMatching: ({ x }: { x: number }) => displays.find(({ bounds }) => x >= bounds.x && x < bounds.x + bounds.width),
  },
}));
vi.mock("electron-log/main.js", () => ({ default: { info() {}, warn() {} } }));

function setup(x: number, y: number, displayId: number, collapsed = false) {
  const state = { displayId, collapsed, bounds: { x, y, width: 400, height: 220 } };
  const store = {
    getWindowState: () => state,
    getDockState: () => "free",
    isDocked: () => false,
    updateWindow: vi.fn((_id: string, patch: object) => Object.assign(state, patch)),
  };
  const manager = new WindowManager(store, { platform: "darwin" });
  let bounds = manager.savedNoteBounds(state);
  const window = {
    id: 1, isDestroyed: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds: vi.fn((next: typeof bounds) => { bounds = { ...next }; }),
    setMinimumSize() {}, setResizable() {}, setHasShadow() {},
    webContents: { send() {} },
  };
  manager.windows.set("note", window);
  return { manager, window, store, state };
}

beforeEach(() => {
  vi.useFakeTimers();
  displays = [primary];
});
afterEach(() => {
  events.removeAllListeners();
  vi.useRealTimers();
});

describe("便签跨屏定位", () => {
  it.each(["darwin", "win32"])("%s 展开窗口越过副屏右下角时, 收起条留在工作区内", (platform) => {
    const workArea = { x: 1440, y: 400, width: 1400, height: 840 };
    displays = [primary, { ...external, workArea }];
    const { manager, window, state } = setup(1600, 500, 2);
    manager.platform = platform;
    window.setBounds({ x: 2770, y: 1230, width: 400, height: 220 });
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(300);
    const bar = { x: 2840 - 253, y: 1240 - 22, width: 253, height: 22 };
    expect(window.getBounds()).toEqual(bar);
    expect(manager.savedNoteBounds(state)).toEqual(bar);

    manager.toggleCollapse("note");
    vi.advanceTimersByTime(300);
    expect(window.getBounds()).toEqual({ x: 2840 - 400, y: bar.y, width: 400, height: 220 });
  });

  it("旧记录指向刚接入的外屏时, 不把原屏的便签挤到外屏角落", () => {
    const notes = [[120, 80], [540, 180], [960, 300]].map(([x, y]) => setup(x, y, 2));
    displays = [primary, external];
    events.emit("display-added");
    events.emit("display-metrics-changed");
    vi.advanceTimersByTime(500);
    for (const { window, state } of notes) {
      expect(window.setBounds).not.toHaveBeenCalled();
      expect(state.displayId).toBe(1);
    }
  });

  it.each([false, true])("切换主屏保留原屏偏移, 忽略系统临时移动, 收起=%s", (collapsed) => {
    const { manager, window, state, store } = setup(100, 80, 1, collapsed);
    manager.persistBounds("note");
    store.updateWindow.mockClear();
    const before = window.getBounds();
    window.setBounds({ ...before, x: 0, y: 0 });
    manager.handleWindowMove("note");
    displays = [display(2, 0, 0)];
    events.emit("display-removed");
    vi.advanceTimersByTime(200);
    expect(store.updateWindow).not.toHaveBeenCalled();
    displays.push(display(1, -1440, -380));
    events.emit("display-added");
    vi.advanceTimersByTime(500);
    expect(window.getBounds()).toEqual({ ...before, x: before.x - 1440, y: before.y - 380 });
    expect(state.bounds).toEqual({ x: -1340, y: -300, width: 400, height: 220 });
    expect(manager.savedNoteBounds(state)).toEqual(window.getBounds());
  });

  it("拔线后保留相对位置, 再接入不抢回便签", () => {
    displays = [primary, external];
    const { manager, window, state } = setup(1640, 500, 2);
    manager.persistBounds("note");
    displays = [primary];
    events.emit("display-removed");
    vi.advanceTimersByTime(500);
    expect(window.getBounds()).toMatchObject({ x: 200, y: 120 });
    expect(state.displayId).toBe(1);
    displays.push(external);
    events.emit("display-added");
    vi.advanceTimersByTime(500);
    expect(window.setBounds).toHaveBeenCalledTimes(1);
  });
});
