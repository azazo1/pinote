import { afterEach, describe, expect, it, vi } from "vitest";
import { AvoidanceService } from "./avoidance-service.mjs";

function fakeWindow(id = 1, opacity = 0.65) {
  const window = {
    id, opacity, ignoring: false, shadow: true, visible: true, destroyed: false,
    isDestroyed: () => window.destroyed,
    isVisible: () => window.visible,
    getOpacity: () => window.opacity,
    hasShadow: () => window.shadow,
    setOpacity: vi.fn((value: number) => { window.opacity = value; }),
    setIgnoreMouseEvents: vi.fn((value: boolean) => { window.ignoring = value; }),
    setHasShadow: vi.fn((value: boolean) => { window.shadow = value; }),
    webContents: { isDestroyed: () => false, send: vi.fn() },
    setBounds: vi.fn(), hide: vi.fn(), close: vi.fn(), focus: vi.fn(), destroy: vi.fn(),
  };
  return window;
}

afterEach(() => vi.useRealTimers());

describe("透明穿透避让", () => {
  it.each(["darwin", "win32", "linux"])("%s 只改变显示和鼠标交互, 结束后恢复原状态", (platform) => {
    const window = fakeWindow();
    const service = new AvoidanceService({ platform, getTargets: () => [{ key: "note", window }] });
    service.start();
    expect(window.ignoring).toBe(true);
    expect(window.visible).toBe(true);
    if (platform === "linux") {
      expect(window.shadow).toBe(false);
      expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", true);
      expect(window.setOpacity).not.toHaveBeenCalled();
    } else {
      expect(window.opacity).toBe(0);
    }
    service.finish();
    expect(window.opacity).toBe(0.65);
    expect(window.shadow).toBe(true);
    expect(window.ignoring).toBe(false);
    if (platform === "linux") expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", false);
    for (const operation of [window.setBounds, window.hide, window.close, window.focus, window.destroy]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it("保持状态没有循环计时器, 重复校正不重设透明度或穿透", () => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const targets = vi.fn(() => [{ key: "note", window }]);
    const service = new AvoidanceService({ platform: "win32", getTargets: targets });
    service.start();
    vi.advanceTimersByTime(60_000);
    expect(targets).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 0; i < 120; i++) service.syncTargets();
    expect(window.setOpacity).toHaveBeenCalledTimes(1);
    expect(window.setIgnoreMouseEvents).toHaveBeenCalledTimes(1);
    service.start();
    service.finish();
    service.finish();
    expect(window.opacity).toBe(0.65);
    expect(window.setOpacity).toHaveBeenCalledTimes(2);
  });

  it("编辑和操作保护变更后自动恢复或重新参与, 不保存永久排除状态", () => {
    const window = fakeWindow();
    let blocked: string | null = "editing";
    const service = new AvoidanceService({ platform: "darwin", getTargets: () => [{ key: "note", window, blocked }] });
    service.start();
    expect(window.opacity).toBe(0.65);
    blocked = null;
    service.syncTargets();
    expect(window.opacity).toBe(0);
    for (const reason of ["editing", "moving", "resizing", "animation"]) {
      blocked = reason;
      service.syncTargets();
      expect(window.opacity).toBe(0.65);
      expect(window.ignoring).toBe(false);
      blocked = null;
      service.syncTargets();
      expect(window.opacity).toBe(0);
    }
    service.dispose();
    expect(window.opacity).toBe(0.65);
  });

  it("保持期间按住临时恢复, 松开重新透明, 暂停期间的新窗口也按当前规则参与", () => {
    const first = fakeWindow();
    const second = fakeWindow(2, 0.8);
    const targets = [{ key: "a", window: first }];
    const service = new AvoidanceService({ platform: "win32", getTargets: () => targets });
    service.start();
    service.suspend();
    expect(first.opacity).toBe(0.65);
    expect(first.ignoring).toBe(false);
    targets.push({ key: "b", window: second });
    service.syncTargets();
    expect(second.opacity).toBe(0.8);
    first.opacity = 0.7;
    service.resume();
    expect([first.opacity, second.opacity]).toEqual([0, 0]);
    service.finish();
    expect([first.opacity, second.opacity]).toEqual([0.7, 0.8]);
  });

  it("隐藏和目标移除会恢复; 同 key 的新窗口不会继承旧透明度快照", () => {
    const first = fakeWindow();
    let targets = [{ key: "note", window: first }];
    const service = new AvoidanceService({ platform: "win32", getTargets: () => targets });
    service.start();
    first.visible = false;
    service.syncTargets();
    expect(first.opacity).toBe(0.65);
    expect(first.ignoring).toBe(false);
    first.visible = true;
    service.syncTargets();
    expect(first.opacity).toBe(0);
    const second = fakeWindow(2, 0.9);
    targets = [{ key: "note", window: second }];
    service.syncTargets();
    expect(first.opacity).toBe(0.65);
    expect(second.opacity).toBe(0);
    targets = [];
    service.syncTargets();
    expect(second.opacity).toBe(0.9);
    expect(service.isActive()).toBe(true);
    targets.push({ key: "note", window: second });
    service.syncTargets();
    expect(second.opacity).toBe(0);
    second.destroyed = true;
    service.forget(second);
    service.finish();
    expect(service.entries.size).toBe(0);
  });

  it("解除时取消已排队的刷新, 不会在恢复后再次透明", () => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const service = new AvoidanceService({ platform: "darwin", getTargets: () => [{ key: "note", window }] });
    service.start();
    service.requestSync();
    service.requestSync();
    expect(vi.getTimerCount()).toBe(1);
    service.finish();
    vi.runAllTimers();
    expect(window.opacity).toBe(0.65);
    expect(window.ignoring).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("恢复失败保留原透明度供后续重试, 不让窗口永久遗留为透明", () => {
    const window = fakeWindow();
    const logger = { warn: vi.fn() };
    const service = new AvoidanceService({ platform: "darwin", logger, getTargets: () => [{ key: "note", window }] });
    service.start();
    window.setOpacity.mockImplementationOnce(() => { throw new Error("暂时失败"); });
    service.finish();
    expect(service.isTracking(window)).toBe(true);
    expect(window.ignoring).toBe(false);
    expect(logger.warn).toHaveBeenCalledOnce();
    service.syncTargets();
    expect(window.opacity).toBe(0.65);
    expect(window.ignoring).toBe(false);
    expect(service.isTracking(window)).toBe(false);
  });

  it("应用透明失败会立即撤销鼠标穿透", () => {
    const window = fakeWindow();
    window.setOpacity.mockImplementationOnce(() => { throw new Error("暂时失败"); });
    const service = new AvoidanceService({ platform: "win32", getTargets: () => [{ key: "note", window }] });
    service.start();
    expect(window.opacity).toBe(0.65);
    expect(window.ignoring).toBe(false);
    expect(service.isTracking(window)).toBe(false);
  });

  it("Linux 页面重载后同步当前透明状态, 解除后同步恢复", () => {
    const window = fakeWindow();
    const service = new AvoidanceService({ platform: "linux", getTargets: () => [{ key: "note", window }] });
    service.start();
    service.refreshRenderer(window);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", true);
    service.finish();
    service.refreshRenderer(window);
    expect(window.webContents.send).toHaveBeenLastCalledWith("window:avoidance", false);
  });
});
