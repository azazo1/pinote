// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type { Note, NoteAPI } from "./types";

vi.mock("./components/NoteEditor", () => ({
  NoteEditor: () => <div role="textbox" aria-label="便签内容" />,
}));

beforeEach(() => {
  window.history.replaceState(null, "", "/?noteId=note-1");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Windows 标题条手势", () => {
  async function setup() {
    const api = installNoteApi(activeNote(), "win32");
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector(".title-bar")).not.toBeNull());
    const edge = container.querySelector('[data-resize-edge="n"]')!;
    const title = container.querySelector(".title-bar")!;
    return { api, edge, title };
  }

  it("顶边和标题条间的两次单击合并为一次收展, 原生双击不重复执行", async () => {
    const { api, edge, title } = await setup();
    fireEvent.click(edge, { detail: 1, screenY: 3 });
    fireEvent.click(title, { detail: 1, screenY: 8 });
    expect(api.toggleCollapse).toHaveBeenCalledTimes(1);
    fireEvent.click(edge, { detail: 1 });
    fireEvent.click(edge, { detail: 2 });
    fireEvent.doubleClick(edge);
    expect(api.toggleCollapse).toHaveBeenCalledTimes(2);
  });

  it("拖动顶边后即使收到双击事件也不收起", async () => {
    const { api, edge } = await setup();
    Object.assign(edge, { setPointerCapture() {}, hasPointerCapture: () => false });
    const pointer = { pointerId: 1, isPrimary: true, button: 0 };
    fireEvent.pointerDown(edge, { ...pointer, screenY: 3 });
    fireEvent.pointerUp(edge, { ...pointer, screenY: 23 });
    fireEvent.doubleClick(edge);
    expect(api.toggleCollapse).not.toHaveBeenCalled();
  });
});

describe("App archive state", () => {
  it("does not render an archive checkbox for an active note", async () => {
    installNoteApi(activeNote());

    const view = render(<App />);

    await view.findByDisplayValue("测试便签");
    expect(view.queryByRole("checkbox", { name: "恢复为活跃便签" })).toBeNull();
  });

  it("restores an archived note from its checked checkbox", async () => {
    const archived = { ...activeNote(), archivedAt: 1_000 };
    const api = installNoteApi(archived);
    api.setNoteArchived.mockResolvedValue(activeNote());
    const view = render(<App />);
    const checkbox = await view.findByRole("checkbox", { name: "恢复为活跃便签" });

    expect((checkbox as HTMLInputElement).checked).toBe(true);
    fireEvent.click(checkbox);

    await waitFor(() => expect(api.setNoteArchived).toHaveBeenCalledWith("note-1", false));
    await waitFor(() => expect(view.queryByRole("checkbox", { name: "恢复为活跃便签" })).toBeNull());
  });
});

describe("App local-only state", () => {
  it("marks a synced note as local-only from the note menu", async () => {
    const api = installNoteApi(activeNote());
    api.showNoteMenu.mockResolvedValue("toggle-local-only");
    api.setNoteLocalOnly.mockResolvedValue({ ...activeNote(), localOnly: true });
    const view = render(<App />);
    fireEvent.click(await view.findByRole("button", { name: "便签操作" }));

    await waitFor(() => expect(api.setNoteLocalOnly).toHaveBeenCalledWith("note-1", true));
    expect(api.showNoteMenu).toHaveBeenCalledWith({ archived: false, localOnly: false, anchor: { x: 0, y: 0 } });
  });

  it("restores cloud sync from the note menu for a local-only note", async () => {
    const api = installNoteApi({ ...activeNote(), localOnly: true });
    api.showNoteMenu.mockResolvedValue("toggle-local-only");
    api.setNoteLocalOnly.mockResolvedValue(activeNote());
    const view = render(<App />);
    fireEvent.click(await view.findByRole("button", { name: "便签操作" }));

    await waitFor(() => expect(api.setNoteLocalOnly).toHaveBeenCalledWith("note-1", false));
    expect(api.showNoteMenu).toHaveBeenCalledWith({ archived: false, localOnly: true, anchor: { x: 0, y: 0 } });
  });
});

function activeNote(): Note {
  return {
    id: "note-1",
    title: "测试便签",
    markdown: "",
    color: "lemon",
    groupName: "",
    tags: [],
    archivedAt: null,
    revision: 1,
    createdAt: 500,
    modifiedAt: 1_000,
    modifiedBy: "device-a",
    dirty: false,
    collapsed: false,
    pinned: false,
    open: true,
    dockState: "free",
    localOnly: false,
  };
}

function installNoteApi(note: Note, platform = "darwin") {
  const noSubscription = () => vi.fn();
  const api = {
    getNote: vi.fn().mockResolvedValue({
      note,
      group: { mode: "shelf", activeId: null, dockedIds: [] },
      capabilities: { platform, wayland: false },
    }),
    enableWindowFocus: vi.fn(),
    toggleCollapse: vi.fn(),
    getSyncStatus: vi.fn().mockResolvedValue({ state: "idle", message: "同步未启用" }),
    setNoteArchived: vi.fn().mockResolvedValue(note),
    setNoteLocalOnly: vi.fn().mockResolvedValue(note),
    showNoteMenu: vi.fn().mockResolvedValue(null),
    updateNote: vi.fn(),
    onCollapsed: noSubscription,
    onGroupState: noSubscription,
    onCommand: noSubscription,
    onRemoteNote: noSubscription,
    onFlushRequested: noSubscription,
    onSyncStatus: noSubscription,
  } as unknown as NoteAPI & {
    setNoteArchived: ReturnType<typeof vi.fn>;
    setNoteLocalOnly: ReturnType<typeof vi.fn>;
    showNoteMenu: ReturnType<typeof vi.fn>;
  };
  Object.defineProperty(window, "noteAPI", { configurable: true, value: api });
  return api;
}
