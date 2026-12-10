import { afterEach, describe, expect, it, vi } from "vitest";
import { AVOIDANCE_OPACITY, AvoidanceService } from "./avoidance-service.mjs";

function fakeWindow(id = 1) {
  const window = {
    id, ignoring: false, visible: true, destroyed: false,
    isDestroyed: () => window.destroyed,
    isVisible: () => window.visible,
    setOpacity: vi.fn(),
    setHasShadow: vi.fn(),
    setIgnoreMouseEvents: vi.fn((value: boolean) => { window.ignoring = value; }),
    webContents: { isDestroyed: () => false, send: vi.fn() },
    setBounds: vi.fn(), hide: vi.fn(), close: vi.fn(), focus: vi.fn(), destroy: vi.fn(),
  };
  return window;
}

afterEach(() => vi.useRealTimers());

describe("半透明穿透避让", () => {
  it("只在目标透明度与鼠标穿透之间切换, 不碰原生透明度与阴影", () => {
    expect(AVOIDANCE_OPACITY).toBe(0.3);
    const window = fakeWindow();
    const service = new AvoidanceService({ getTargets: () => [{ key: "note", window }] });
    service.start();
    expect(window.ignoring).toBe(true);
    expect(window.visible).toBe(true);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", 0.3);
    service.finish();
    expect(window.ignoring).toBe(false);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", null);
    expect(window.setOpacity).not.toHaveBeenCalled();
    expect(window.setHasShadow).not.toHaveBeenCalled();
    for (const operation of [window.setBounds, window.hide, window.close, window.focus, window.destroy]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it("保持状态没有循环计时器, 重复校正不重发同样状态", () => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const targets = vi.fn(() => [{ key: "note", window }]);
    const service = new AvoidanceService({ getTargets: targets });
    service.start();
    vi.advanceTimersByTime(60_000);
    expect(targets).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 0; i < 120; i++) service.syncTargets();
    expect(window.webContents.send).toHaveBeenCalledTimes(1);
    expect(window.setIgnoreMouseEvents).toHaveBeenCalledTimes(1);
    service.start();
    service.finish();
    service.finish();
    expect(window.ignoring).toBe(false);
    expect(window.webContents.send).toHaveBeenCalledTimes(2);
  });

  it("编辑和操作保护变更后自动恢复或重新参与, 不保存永久排除状态", () => {
    const window = fakeWindow();
    let blocked: string | null = "editing";
    const service = new AvoidanceService({ getTargets: () => [{ key: "note", window, blocked }] });
    service.start();
    expect(window.ignoring).toBe(false);
    blocked = null;
    service.syncTargets();
    expect(window.ignoring).toBe(true);
    for (const reason of ["editing", "moving", "resizing", "animation"]) {
      blocked = reason;
      service.syncTargets();
      expect(window.ignoring).toBe(false);
      expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", null);
      blocked = null;
      service.syncTargets();
      expect(window.ignoring).toBe(true);
    }
    service.dispose();
    expect(window.ignoring).toBe(false);
  });

  it("保持期间按住临时恢复, 松开重新半透明, 暂停期间的新窗口也按当前规则参与", () => {
    const first = fakeWindow();
    const second = fakeWindow(2);
    const targets = [{ key: "a", window: first }];
    const service = new AvoidanceService({ getTargets: () => targets });
    service.start();
    service.suspend();
    expect(first.ignoring).toBe(false);
    targets.push({ key: "b", window: second });
    service.syncTargets();
    expect(second.ignoring).toBe(false);
    service.resume();
    expect([first.ignoring, second.ignoring]).toEqual([true, true]);
    service.finish();
    expect([first.ignoring, second.ignoring]).toEqual([false, false]);
  });

  it("隐藏和目标移除会恢复; 同 key 的新窗口不会继承旧的避让状态", () => {
    const first = fakeWindow();
    let targets = [{ key: "note", window: first }];
    const service = new AvoidanceService({ getTargets: () => targets });
    service.start();
    first.visible = false;
    service.syncTargets();
    expect(first.ignoring).toBe(false);
    first.visible = true;
    service.syncTargets();
    expect(first.ignoring).toBe(true);
    const second = fakeWindow(2);
    targets = [{ key: "note", window: second }];
    service.syncTargets();
    expect(first.ignoring).toBe(false);
    expect(second.ignoring).toBe(true);
    targets = [];
    service.syncTargets();
    expect(second.ignoring).toBe(false);
    expect(service.isActive()).toBe(true);
    targets.push({ key: "note", window: second });
    service.syncTargets();
    expect(second.ignoring).toBe(true);
    second.destroyed = true;
    service.forget(second);
    service.finish();
    expect(service.entries.size).toBe(0);
  });

  it("解除时取消已排队的刷新, 不会在恢复后再次半透明", () => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const service = new AvoidanceService({ getTargets: () => [{ key: "note", window }] });
    service.start();
    service.requestSync();
    service.requestSync();
    expect(vi.getTimerCount()).toBe(1);
    service.finish();
    vi.runAllTimers();
    expect(window.ignoring).toBe(false);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("恢复失败保留目标供后续重试, 不让窗口永久遗留为半透明穿透", () => {
    const window = fakeWindow();
    const logger = { warn: vi.fn() };
    const service = new AvoidanceService({ logger, getTargets: () => [{ key: "note", window }] });
    service.start();
    window.webContents.send.mockImplementationOnce(() => { throw new Error("暂时失败"); });
    service.finish();
    expect(service.isTracking(window)).toBe(true);
    expect(window.ignoring).toBe(false);
    expect(logger.warn).toHaveBeenCalledOnce();
    service.syncTargets();
    expect(window.ignoring).toBe(false);
    expect(service.isTracking(window)).toBe(false);
  });

  it("设置穿透失败会立即撤销半透明", () => {
    const window = fakeWindow();
    window.setIgnoreMouseEvents.mockImplementationOnce(() => { throw new Error("暂时失败"); });
    const service = new AvoidanceService({ getTargets: () => [{ key: "note", window }] });
    service.start();
    expect(window.ignoring).toBe(false);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", null);
    expect(service.isTracking(window)).toBe(false);
  });

  it("页面重载后同步当前目标透明度, 解除后同步恢复", () => {
    const window = fakeWindow();
    const service = new AvoidanceService({ getTargets: () => [{ key: "note", window }] });
    service.start();
    service.refreshRenderer(window);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", 0.3);
    service.finish();
    service.refreshRenderer(window);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", null);
  });
});
