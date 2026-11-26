import { afterEach, describe, expect, it, vi } from "vitest";
import { WindowManager } from "./window-manager.mjs";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: {},
  screen: {
    on() {},
    getCursorScreenPoint: () => ({ x: 700, y: 390 }),
    getDisplayMatching: () => ({
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
    }),
  },
}));
vi.mock("electron-log/main.js", () => ({ default: { info() {}, warn() {} } }));

afterEach(() => vi.useRealTimers());

describe("窗口展开与避让", () => {
  it("保持期间展开的便签在编辑时不动, 失焦后无需重开避让即可让开并准确回位", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    const origin = { x: 600, y: 380, width: 253, height: 220 };
    let state = { bounds: { ...origin }, collapsed: true, pinned: true };
    let bounds = { ...origin, height: 22 };
    const store = {
      getWindowState: () => state,
      getDockState: () => "floating",
      isDocked: () => false,
      updateWindow: (_id: string, patch: Partial<typeof state>) => { state = { ...state, ...patch }; },
    };
    const window = {
      id: 8,
      isDestroyed: () => false,
      isVisible: () => true,
      getBounds: () => ({ ...bounds }),
      setBounds: (next: typeof bounds) => { bounds = { ...next }; },
      setIgnoreMouseEvents() {},
      setMinimumSize() {},
      setResizable() {},
      setShape() {},
      webContents: { send() {} },
    };
    const manager = new WindowManager(store);
    manager.windows.set("note", window);
    manager.avoidance.start();
    vi.advanceTimersByTime(400);
    expect(bounds.y).not.toBe(origin.y);

    // 点击展开可能先于下一次避让 tick, 此时 releaseEntry 尚未记录焦点释放.
    manager.setEditingWindow(window, "focus");
    manager.toggleCollapse("note");
    vi.advanceTimersByTime(400);
    expect(bounds).toEqual(origin);
    expect(manager.avoidance.isTracking(window)).toBe(false);

    manager.clearEditingWindow(window, "blur");
    vi.advanceTimersByTime(600);
    expect(manager.avoidance.isTracking(window)).toBe(true);
    expect(bounds).not.toEqual(origin);

    manager.avoidance.finish();
    vi.advanceTimersByTime(1600);
    expect(bounds).toEqual(origin);
  });
});
