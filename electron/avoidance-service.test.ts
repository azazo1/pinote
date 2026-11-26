import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AvoidanceService } from "./avoidance-service.mjs";
import { avoidanceField, rectIntersectsCircle } from "./windowing/avoidance.mjs";

const area = { x: 0, y: 0, width: 1440, height: 900 };
const noteBounds = { x: 600, y: 380, width: 253, height: 220 };
let display = { bounds: area, workArea: area };

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FakeWindow {
  bounds: Bounds;
  ignoring: boolean;
  destroyed: boolean;
  isDestroyed: () => boolean;
  isVisible: () => boolean;
  getBounds: () => Bounds;
  setBounds: (bounds: Bounds) => void;
  setIgnoreMouseEvents: (value: boolean) => void;
}

function createFakeWindow(bounds: Bounds = noteBounds) {
  const window: FakeWindow = {
    bounds: { ...bounds },
    ignoring: false,
    destroyed: false,
    isDestroyed: () => window.destroyed,
    isVisible: () => true,
    getBounds: () => ({ ...window.bounds }),
    setBounds: (next) => { window.bounds = { ...next }; },
    setIgnoreMouseEvents: (value) => { window.ignoring = value; },
  };
  return window;
}

let clock = 0;
let cursor = { x: 0, y: 0 };
let focused: FakeWindow | null = null;

function createService(targets: FakeWindow[], customDisplay = null) {
  const targetDisplay = customDisplay ?? display;
  return new AvoidanceService({
    // 焦点只作为窗口资格的一项, 服务本身不维护第二份编辑/排除状态.
    getTargets: () => targets.map((window) => ({
      key: String(targets.indexOf(window)), window, blocked: window === focused ? "editing" : null,
    })),
    getCursor: () => cursor,
    displayFor: () => targetDisplay,
    now: () => clock,
    logger: { info() {}, warn() {} },
  });
}

function advance(ms: number) {
  const step = 16;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    clock += step;
    vi.advanceTimersByTime(step);
  }
}

function insideField(bounds: Bounds) {
  return rectIntersectsCircle(bounds, avoidanceField(cursor));
}

beforeEach(() => {
  vi.useFakeTimers();
  clock = 0;
  cursor = { x: 0, y: 0 };
  focused = null;
  display = { bounds: area, workArea: area };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AvoidanceService", () => {
  it("pushes only the note under the field and leaves the others alone", () => {
    const under = createFakeWindow();
    const elsewhere = createFakeWindow({ x: 100, y: 100, width: 253, height: 220 });
    const service = createService([under, elsewhere]);
    cursor = { x: 700, y: 500 };

    expect(service.start()).toBe(true);
    advance(800);

    expect(insideField(under.getBounds())).toBe(false);
    expect(under.getBounds()).not.toEqual(noteBounds);
    expect(under.ignoring).toBe(true);
    expect(elsewhere.getBounds()).toEqual({ x: 100, y: 100, width: 253, height: 220 });
  });

  it("moves a note at the top downward instead of pushing it into the menu bar", () => {
    // 截图场景: 收起的小条贴着菜单栏, 鼠标在它下方: 向上会被菜单栏顶住, 应向下让开.
    const pill = createFakeWindow({ x: 100, y: 55, width: 253, height: 22 });
    const service = createService([pill], {
      bounds: area,
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
    });
    cursor = { x: 230, y: 145 };
    service.start();
    advance(800);

    expect(insideField(pill.getBounds())).toBe(false);
    expect(pill.getBounds().y).toBe(297);
    expect(pill.getBounds().x).toBe(100);
  });

  it("pushes a large note past the screen edge instead of leaving the field covered", () => {
    const large = { x: 640, y: 100, width: 800, height: 700 };
    const note = createFakeWindow(large);
    const service = createService([note]);
    cursor = { x: 660, y: 450 };
    service.start();
    advance(800);

    // 大窗口贴着右边且立场在它的左边缘: 推到屏幕外一部分也要露出手中的立场.
    expect(insideField(note.getBounds())).toBe(false);
    expect(note.getBounds().x).toBe(812);
    expect(note.getBounds().x + note.getBounds().width).toBeGreaterThan(area.width);
  });

  it("keeps pushing while the pointer chases the note", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(800);
    const first = note.getBounds();
    expect(insideField(first)).toBe(false);

    // 鼠标追到便签的新位置, 便签要再让开.
    cursor = { x: first.x + 40, y: first.y + 40 };
    advance(800);

    expect(insideField(note.getBounds())).toBe(false);
    expect(note.getBounds()).not.toEqual(first);
  });

  it("moves the note back once the pointer leaves the area", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(800);
    expect(note.getBounds()).not.toEqual(noteBounds);

    cursor = { x: 120, y: 820 };
    advance(1200);

    expect(note.getBounds()).toEqual(noteBounds);
    expect(note.ignoring).toBe(false);
  });

  it("keeps the note aside while the pointer stays near its origin", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(800);
    expect(note.getBounds()).not.toEqual(noteBounds);

    // 鼠标退到便签原位左侧: 已离开立场圆, 但还在加宽的去抖圈内, 便签应继续让开而不是回原位.
    cursor = { x: 435, y: 500 };
    advance(600);
    expect(note.getBounds()).not.toEqual(noteBounds);
    expect(insideField(note.getBounds())).toBe(false);

    // 再远一些, 完全离开去抖圈, 才回到原位.
    cursor = { x: 380, y: 500 };
    advance(800);
    expect(note.getBounds()).toEqual(noteBounds);
  });

  it("releases the note when it gains focus", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(200);
    expect(note.getBounds()).not.toEqual(noteBounds);

    // 避让途中便签被点中: 立刻回原位并退出托管, 把窗口交给后续的收起/展开等操作.
    focused = note;
    advance(400);

    expect(note.getBounds()).toEqual(noteBounds);
    expect(note.ignoring).toBe(false);
  });

  it("returns to origin when the pointer leaves even if the pushed position still overlaps", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(400);
    expect(note.getBounds()).not.toEqual(noteBounds);

    // 模拟推位被边缘挡住, 停在仍与立场相交的位置; 此时原位已经远离立场.
    note.setBounds({ x: 600, y: 100, width: 253, height: 220 });
    cursor = { x: 700, y: 20 };
    advance(600);

    expect(note.getBounds()).toEqual(noteBounds);
  });

  it("resumes avoidance after a note released on focus loses focus", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(400);
    expect(note.getBounds()).not.toEqual(noteBounds);

    focused = note;
    advance(120);
    expect(note.getBounds()).toEqual(noteBounds);

    focused = null;
    advance(600);
    expect(note.getBounds()).not.toEqual(noteBounds);
  });

  it("stops pushing while suspended and resumes afterwards", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(600);
    expect(note.getBounds()).not.toEqual(noteBounds);

    service.suspend();
    advance(600);
    expect(note.getBounds()).toEqual(noteBounds);

    service.resume();
    advance(600);
    expect(note.getBounds()).not.toEqual(noteBounds);
  });

  it("restores before an operation and adopts its final position after it ends", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(200);
    focused = note;
    service.restore(note, "operation");
    expect(note.getBounds()).toEqual(noteBounds);

    const moved = { ...noteBounds, x: 650 };
    note.setBounds(moved);
    advance(400);
    expect(note.getBounds()).toEqual(moved);

    focused = null;
    advance(600);
    expect(note.getBounds()).not.toEqual(moved);
    service.finish();
    advance(1600);
    expect(note.getBounds()).toEqual(moved);
  });

  it("lets editing interrupt the return animation", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(400);
    service.finish();
    focused = note;
    advance(16);
    expect(note.getBounds()).toEqual(noteBounds);
    expect(service.isTracking(note)).toBe(false);
    const resized = { ...noteBounds, width: 400, height: 350 };
    note.setBounds(resized);
    advance(1600);
    expect(note.getBounds()).toEqual(resized);
  });

  it("returns every note to its exact original position when released", () => {
    const first = createFakeWindow();
    const second = createFakeWindow({ x: 200, y: 300, width: 253, height: 220 });
    const service = createService([first, second]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(800);

    service.finish();
    advance(1500);

    expect(first.getBounds()).toEqual(noteBounds);
    expect(second.getBounds()).toEqual({ x: 200, y: 300, width: 253, height: 220 });
    expect(first.ignoring).toBe(false);
    expect(service.isActive()).toBe(false);
  });

  it("restores positions immediately when disposed", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(200);

    service.dispose();

    expect(note.getBounds()).toEqual(noteBounds);
    expect(note.ignoring).toBe(false);
    expect(service.isActive()).toBe(false);
  });

  it("keeps the field enabled when its last window closes", () => {
    const note = createFakeWindow();
    const targets = [note];
    const service = createService(targets);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(200);

    note.destroyed = true;
    service.forget(note);
    advance(100);
    expect(service.isTracking(note)).toBe(false);
    expect(service.isActive()).toBe(true);

    const reopened = createFakeWindow();
    targets[0] = reopened;
    advance(600);
    expect(reopened.getBounds()).not.toEqual(noteBounds);
  });

  it("layout changes replace origins without disabling the field", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(400);
    service.resetOrigins();
    expect(note.getBounds()).toEqual(noteBounds);
    expect(service.isActive()).toBe(true);
    const relocated = { ...noteBounds, x: 650 };
    note.setBounds(relocated);
    advance(600);
    expect(note.getBounds()).not.toEqual(relocated);
    service.finish();
    advance(1600);
    expect(note.getBounds()).toEqual(relocated);
  });

  it("a new hold during return keeps the original position", () => {
    const note = createFakeWindow();
    const service = createService([note]);
    cursor = { x: 700, y: 500 };
    service.start();
    advance(400);
    service.finish();
    advance(32);
    service.start();
    advance(300);
    service.finish();
    advance(1600);
    expect(note.getBounds()).toEqual(noteBounds);
  });

  it("keeps the field open with no notes and picks up a note that joins later", () => {
    const targets: FakeWindow[] = [];
    const note = createFakeWindow();
    const service = createService(targets);
    cursor = { x: 700, y: 500 };

    // 编辑中的便签被排除时也会进入立场, 收起后自动加入, 不需要先关掉再打开.
    expect(service.start()).toBe(true);
    expect(service.isActive()).toBe(true);

    targets.push(note);
    advance(600);

    expect(note.getBounds()).not.toEqual(noteBounds);
    expect(insideField(note.getBounds())).toBe(false);
  });
});
