import { afterEach, describe, expect, it, vi } from "vitest";
import { WindowFocusState } from "./window-focus.mjs";

function fakeWindow(id: number, editable = true) {
  return { id, editable, visible: true, destroyed: false,
    isDestroyed() { return this.destroyed; },
    isVisible() { return this.visible; },
  };
}

function setup() {
  let active = true;
  const logger = { info: vi.fn(), debug: vi.fn() };
  const state = new WindowFocusState({
    isEditable: (window) => window.editable,
    isAppActive: () => active,
    logger,
  });
  return { state, logger, setActive: (value: boolean) => { active = value; } };
}

afterEach(() => vi.useRealTimers());

describe("WindowFocusState", () => {
  it("Windows 原生焦点改变但事件缺失时, 保护跟随实际窗口而不是旧记录", () => {
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    const main = fakeWindow(3, false);
    let nativeFocused: ReturnType<typeof fakeWindow> | null = a;
    const state = new WindowFocusState({
      isEditable: (window) => window.editable,
      isAppActive: () => true,
      getNativeFocusedWindow: () => nativeFocused,
    });
    state.focus(a);
    expect(state.getEditing()).toBe(a);

    // 故意不发 blur/focus, 应用仍有窗口聚焦, 不能沿用 a 的编辑保护.
    nativeFocused = b;
    expect(state.getEditing()).toBe(b);
    nativeFocused = main;
    state.poll();
    expect(state.getEditing()).toBe(null);
    expect(state.getActive()).toBe(main);

    nativeFocused = null;
    state.focus(a, "pointer");
    expect(state.getEditing()).toBe(null);
    nativeFocused = b;
    expect(state.getEditing()).toBe(b);
  });

  it("迟到的旧窗口 blur 不会清除新窗口, 重复 focus 不重复记录", () => {
    const { state, logger } = setup();
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    state.focus(a);
    state.focus(b);
    state.clear(a);
    state.focus(b, "pointer");
    expect(state.getEditing()).toBe(b);
    expect(logger.info).toHaveBeenCalledTimes(2);
    state.clear(b);
    expect(state.getEditing()).toBe(null);
    expect(state.getActive()).toBe(b);
  });

  it("编辑保护跟随展开状态, 主窗口不会继承上一个便签的保护", () => {
    const { state } = setup();
    const note = fakeWindow(1);
    state.focus(note);
    expect(state.getEditing()).toBe(note);
    note.editable = false;
    expect(state.getEditing()).toBe(null);
    note.editable = true;
    expect(state.getEditing()).toBe(note);
    const main = fakeWindow(2, false);
    state.focus(main);
    expect(state.getActive()).toBe(main);
    expect(state.getEditing()).toBe(null);
  });

  it("连续后台采样也清理中途新增的过期焦点, 空闲轮询不刷日志", () => {
    vi.useFakeTimers();
    const { state, logger, setActive } = setup();
    setActive(false);
    state.startPolling();
    vi.advanceTimersByTime(500);
    state.focus(fakeWindow(1));
    vi.advanceTimersByTime(500);
    expect(state.getEditing()).toBe(null);
    const count = logger.info.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    expect(logger.info).toHaveBeenCalledTimes(count);
    expect(logger.debug).toHaveBeenCalledTimes(1);
    state.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["hidden", "closed"])("%s 的窗口不再参与编辑或快捷键路由", (reason) => {
    const { state } = setup();
    const note = fakeWindow(1);
    state.focus(note);
    if (reason === "hidden") note.visible = false;
    else note.destroyed = true;
    expect(state.getEditing()).toBe(null);
    expect(state.getActive()).toBe(null);
  });
});
