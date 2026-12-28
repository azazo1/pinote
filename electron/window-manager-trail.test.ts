import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemPreferences } from "electron";
import { WindowManager } from "./window-manager.mjs";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getFocusedWindow: () => null },
  screen: {
    on() {},
    getDisplayMatching: () => ({ id: 1, scaleFactor: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
  },
  systemPreferences: { getAnimationSettings: vi.fn(() => ({ prefersReducedMotion: false })) },
}));
vi.mock("electron-log/main.js", () => ({ default: { info() {}, warn() {} } }));

function setup(expanded = -1, platform = process.platform, nativeHeight = 22) {
  const rows = Array.from({ length: 5 }, (_, index) => {
    const bounds = { x: 100, y: 100 + index * 22, width: 253, height: index === expanded ? 200 : nativeHeight };
    return {
      id: index + 1,
      webContents: { id: index + 1 },
      isVisible: () => true,
      isDestroyed: () => false,
      getBounds: () => ({ ...bounds }),
      setPosition: (x: number, y: number) => Object.assign(bounds, { x, y }),
      setBounds: (next: typeof bounds) => Object.assign(bounds, next),
    };
  });
  const store = {
    isDocked: () => false,
    listDockedNotes: () => [],
    getWindowState: (id: string) => ({ collapsed: +id !== expanded, bounds: rows[+id].getBounds() }),
    updateWindow: vi.fn(),
  };
  const manager = new WindowManager(store, { platform });
  manager.wayland = false;
  rows.forEach((row, index) => manager.windows.set(String(index), row));
  const sender = rows[1].webContents;
  const start = () => manager.beginMove("1", sender);
  const move = (x: number, y = 122) => manager.move("1", x, y, x, y, sender);
  const end = () => manager.endMove("1", sender);
  const xs = () => rows.map((row) => row.getBounds().x);
  start();
  return { start, move, end, xs, rows, store };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => vi.useRealTimers());

describe("收起便签的竖排追随", () => {
  it.each([32, 39])("Windows 原生高度为 %i 时只用可见标题条吸附和整列跟随", (height) => {
    const { move, end, rows } = setup(-1, "win32", height);
    move(107, 110);
    expect(rows[1].getBounds()).toMatchObject({ x: 100, y: 122, height: 22 });
    move(310, 300);
    end();
    vi.advanceTimersByTime(500);
    expect(rows.map((row) => row.getBounds().y)).toEqual([100, 300, 322, 344, 366]);
    expect(rows[0].getBounds().x).toBe(100);
  });

  it("按住不松手时逐张追齐, 上方不动, 松手不再补位", () => {
    const { move, end, xs } = setup();
    move(180);
    vi.advanceTimersByTime(48);
    const [above, leader, first, second, last] = xs();
    expect([above, leader]).toEqual([100, 180]);
    expect(leader).toBeGreaterThan(first);
    expect(first).toBeGreaterThan(second);
    expect(second).toBeGreaterThan(last);
    expect(last).toBeGreaterThan(100);
    vi.advanceTimersByTime(450);
    expect(xs()).toEqual([100, 180, 180, 180, 180]);
    end();
    vi.advanceTimersByTime(150);
    expect(xs()).toEqual([100, 180, 180, 180, 180]);
  });

  it("折返时前排先转向, 队尾仍向前走, 中途松手后保持原行距并保存", () => {
    const { move, end, xs, rows, store } = setup();
    move(180);
    vi.advanceTimersByTime(48);
    const before = xs();
    move(120, 172);
    vi.advanceTimersByTime(16);
    expect(xs()[2]).toBeLessThan(before[2]);
    expect(xs()[4]).toBeGreaterThan(before[4]);
    end();
    vi.advanceTimersByTime(500);
    expect(xs()).toEqual([100, 120, 120, 120, 120]);
    expect(rows.map((row) => row.getBounds().y)).toEqual([100, 172, 194, 216, 238]);
    expect(store.updateWindow).toHaveBeenCalledWith("4", expect.objectContaining({ bounds: rows[4].getBounds() }));
  });

  it.each([1, 2])("展开第 %i 号便签时不启动或传递追随", (expanded) => {
    const { move, end, xs } = setup(expanded);
    move(180);
    end();
    vi.advanceTimersByTime(500);
    expect(xs()).toEqual([100, 180, 100, 100, 100]);
  });

  it("队尾尚未追齐时再次拖动同一张, 不被上次的动画拉回", () => {
    const { start, move, end, xs } = setup();
    move(350);
    end();
    vi.advanceTimersByTime(32);
    start();
    move(220);
    end();
    vi.advanceTimersByTime(500);
    expect(xs()).toEqual([100, 220, 220, 220, 220]);
  });

  it("减少动态效果时整列同步移动, 不逐次保存中间位置", () => {
    vi.mocked(systemPreferences.getAnimationSettings).mockReturnValueOnce({
      prefersReducedMotion: true, shouldRenderRichAnimation: false, scrollAnimationsEnabledBySystem: false,
    });
    const { move, end, xs, store } = setup();
    move(160);
    move(260);
    expect(xs()).toEqual([100, 260, 260, 260, 260]);
    expect(store.updateWindow).not.toHaveBeenCalled();
    end();
    expect(store.updateWindow).toHaveBeenCalledTimes(4);
  });
});
