import { describe, expect, it, vi } from "vitest";
import { syncCollapsedShadow } from "./window-manager.mjs";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getFocusedWindow: () => null },
  screen: { on() {}, getAllDisplays: () => [], getPrimaryDisplay: () => null },
}));
vi.mock("electron-log/main.js", () => ({ default: { info() {}, warn() {} } }));

function fakeWindow(destroyed = false) {
  return { id: 3, destroyed, isDestroyed() { return this.destroyed; }, setHasShadow: vi.fn() };
}

describe("Windows 收起便签的阴影", () => {
  it("收起关掉阴影, 展开恢复, 相同状态不重复调用", () => {
    const window = fakeWindow();
    syncCollapsedShadow(window, true, "win32");
    expect(window.setHasShadow).toHaveBeenLastCalledWith(false);
    syncCollapsedShadow(window, true, "win32");
    expect(window.setHasShadow).toHaveBeenCalledTimes(1);
    syncCollapsedShadow(window, false, "win32");
    expect(window.setHasShadow).toHaveBeenLastCalledWith(true);
    expect(window.setHasShadow).toHaveBeenCalledTimes(2);
  });

  it("只切阴影, 不设置窗口区域裁切", () => {
    const window = Object.assign(fakeWindow(), { setShape: vi.fn() });
    syncCollapsedShadow(window, true, "win32");
    syncCollapsedShadow(window, false, "win32");
    expect(window.setShape).not.toHaveBeenCalled();
  });

  it("其他平台和已销毁的窗口不碰阴影", () => {
    const window = fakeWindow();
    syncCollapsedShadow(window, true, "darwin");
    syncCollapsedShadow(window, true, "linux");
    const destroyed = fakeWindow(true);
    syncCollapsedShadow(destroyed, true, "win32");
    expect(window.setHasShadow).not.toHaveBeenCalled();
    expect(destroyed.setHasShadow).not.toHaveBeenCalled();
  });
});
