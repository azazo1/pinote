import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NoteStore } from "./note-store.mjs";

function testStorePath() {
  return path.join(tmpdir(), `pinote-store-${randomUUID()}`);
}

function testStore() {
  return new NoteStore(testStorePath());
}

describe("NoteStore", () => {
  it("starts without creating a default note", async () => {
    const store = testStore();
    await store.load();

    expect(store.state.notes).toEqual([]);
    expect(store.listSummaries()).toEqual([]);
    await store.save();
  });

  it("keeps an untouched draft out of persistence and sync", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();

    const draft = store.createDraft();
    store.updateContent(draft.id, { color: "mint" });

    expect(draft.title).toBe("");
    expect(store.isDraft(draft.id)).toBe(true);
    expect(store.listSummaries()).toEqual([]);
    expect(store.listSummaries(true)).toEqual([expect.objectContaining({ id: draft.id, title: "" })]);
    expect(store.buildSyncRequest().changes).toEqual([]);
    const syncResult = store.applySyncResponse({ notes: [], deleted: [] }, store.buildSyncRequest());
    expect(syncResult.pending).toBe(false);
    expect(store.getNote(draft.id)).not.toBeNull();
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();
    expect(restored.getNote(draft.id)).toBeNull();

    expect(store.discardDraft(draft.id)).toBe(true);
    expect(store.getNote(draft.id)).toBeNull();
    expect(store.state.deleted).toEqual([]);
  });

  it("commits a draft on its first content edit and never treats it as a draft again", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();
    const titleDraft = store.createDraft();
    const markdownDraft = store.createDraft();

    store.updateContent(titleDraft.id, { title: "标题内容" });
    store.updateContent(markdownDraft.id, { markdown: "正文内容" });

    expect(store.isDraft(titleDraft.id)).toBe(false);
    expect(store.isDraft(markdownDraft.id)).toBe(false);
    expect(store.buildSyncRequest().changes.map((note) => note.id)).toEqual(expect.arrayContaining([
      titleDraft.id,
      markdownDraft.id,
    ]));

    store.updateContent(titleDraft.id, { title: "", markdown: "" });
    expect(store.discardDraft(titleDraft.id)).toBe(false);
    expect(store.getNote(titleDraft.id)).toMatchObject({ title: "", markdown: "" });
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();
    expect(restored.getNote(titleDraft.id)).toMatchObject({ title: "", markdown: "" });
  });

  it("keeps content revision unchanged when window bounds change", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    const before = { revision: note.revision, modifiedAt: note.modifiedAt, dirty: note.dirty };

    store.updateWindow(note.id, {
      displayId: 2,
      scaleFactor: 1.5,
      bounds: { x: 40, y: 60, width: 500, height: 560 },
    });

    expect(store.getNote(note.id)).toMatchObject(before);
    expect(store.getWindowState(note.id).bounds).toMatchObject({ x: 40, y: 60, width: 500, height: 560 });
    await store.save();
  });

  it("keeps window visibility local without changing content", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    const before = { revision: note.revision, modifiedAt: note.modifiedAt, dirty: note.dirty };

    store.updateWindow(note.id, { open: false });

    expect(store.getNote(note.id)).toMatchObject(before);
    expect(store.getWindowState(note.id).open).toBe(false);
    expect(store.listSummaries()).toEqual([
      expect.objectContaining({ id: note.id, open: false }),
    ]);
    expect(store.buildSyncRequest().changes[0]).not.toHaveProperty("open");
    await store.save();
  });

  it("persists archive state and excludes archived notes from dock lists", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();
    const note = store.createNote();
    store.setDockState(note.id, "shelf");

    const archived = store.setArchived(note.id, true);

    expect(archived.archivedAt).toBeGreaterThan(0);
    expect(store.listSummaries()[0].archivedAt).toBe(archived.archivedAt);
    expect(store.listDockedNotes("shelf")).toEqual([]);
    expect(store.setDockState(note.id, "inline")).toBeNull();
    expect(store.buildSyncRequest().changes[0].archivedAt).toBe(archived.archivedAt);
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();
    expect(restored.getNote(note.id).archivedAt).toBe(archived.archivedAt);

    const active = restored.setArchived(note.id, false);
    expect(active.archivedAt).toBeNull();
    expect(restored.buildSyncRequest().changes[0].archivedAt).toBeNull();
  });

  it("tracks dock membership independently for each note", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();
    const released = store.createNote();
    const docked = store.createNote();
    const before = { revision: released.revision, modifiedAt: released.modifiedAt, dirty: released.dirty };

    store.setDockState(released.id, "shelf");
    store.setDockState(docked.id, "shelf");
    store.setDockState(released.id, "free");

    expect(store.getNote(released.id)).toMatchObject(before);
    expect(store.getDockState(released.id)).toBe("free");
    expect(store.getDockState(docked.id)).toBe("shelf");
    expect(store.isDocked(released.id)).toBe(false);
    expect(store.isDocked(docked.id)).toBe(true);
    expect(store.listDockedNotes()).toEqual([
      expect.objectContaining({ id: docked.id, dockState: "shelf" }),
    ]);
    expect(store.listSummaries()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: released.id, dockState: "free" }),
      expect.objectContaining({ id: docked.id, dockState: "shelf" }),
    ]));
    expect(store.buildSyncRequest().changes[0]).not.toHaveProperty("dockState");
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.getDockState(released.id)).toBe("free");
    expect(restored.getDockState(docked.id)).toBe("shelf");
  });

  it("validates dock state changes and supports mode filtering", async () => {
    const store = testStore();
    await store.load();
    const shelf = store.createNote();
    const inline = store.createNote();

    store.setDockState(shelf.id, "shelf");
    store.setDockState(inline.id, "inline");

    expect(store.setDockState(shelf.id, "active")).toBeNull();
    expect(store.getDockState(shelf.id)).toBe("shelf");
    expect(store.listDockedNotes("shelf").map((note) => note.id)).toEqual([shelf.id]);
    expect(store.listDockedNotes("inline").map((note) => note.id)).toEqual([inline.id]);
    expect(store.listDockedNotes("active")).toEqual([]);
    await store.save();
  });

  it("migrates version 4 group docking into per-note state", async () => {
    const dataPath = testStorePath();
    const legacy = new NoteStore(dataPath);
    await legacy.load();
    const first = legacy.createNote();
    const second = legacy.createNote();
    legacy.state.version = 4;
    legacy.state.groupDocked = true;
    legacy.state.dockMode = "inline";
    await legacy.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.state.version).toBe(12);
    expect(restored.state).not.toHaveProperty("groupDocked");
    expect(restored.state).not.toHaveProperty("dockMode");
    expect(restored.getDockState(first.id)).toBe("inline");
    expect(restored.getDockState(second.id)).toBe("inline");
    expect(restored.listDockedNotes("inline").map((note) => note.id)).toEqual([first.id, second.id]);
  });

  it("persists a closed note without deleting its content", async () => {
    const dataPath = testStorePath();
    const first = new NoteStore(dataPath);
    await first.load();
    const note = first.createNote();
    first.updateContent(note.id, { title: "保留的便签", markdown: "不会随窗口关闭而删除" });
    first.updateWindow(note.id, { open: false });
    await first.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.getNote(note.id)).toMatchObject({ title: "保留的便签", markdown: "不会随窗口关闭而删除" });
    expect(restored.getWindowState(note.id).open).toBe(false);
    expect(restored.state.deleted).toEqual([]);
  });

  it("persists a clamped shelf placement for each display", async () => {
    const dataPath = testStorePath();
    const first = new NoteStore(dataPath);
    await first.load();
    const note = first.createNote();
    const before = { revision: note.revision, modifiedAt: note.modifiedAt, dirty: note.dirty };

    first.setShelfPlacement(101, { x: -0.4, y: 1.4, edge: "free" });
    first.setShelfPlacement(202, { x: 0.24, y: 0.76, edge: "free" });
    await first.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.getShelfPlacement(101)).toEqual({ x: 0, y: 1, edge: "free" });
    expect(restored.getShelfPlacement(202)).toEqual({ x: 0.24, y: 0.76, edge: "free" });
    expect(restored.state.shelf.displayId).toBe("202");
    expect(restored.getNote(note.id)).toMatchObject(before);
  });

  it("migrates a version 6 shelf position to the right edge", async () => {
    const dataPath = testStorePath();
    const legacy = new NoteStore(dataPath);
    await legacy.load();
    legacy.state.version = 6;
    legacy.state.shelf = { displayId: "101", positions: { 101: 0.32 } };
    await legacy.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.state.version).toBe(12);
    expect(restored.getShelfPlacement(101)).toEqual({ x: 1, y: 0.32, edge: "right" });
    expect(restored.state.shelf).not.toHaveProperty("positions");
  });

  it("acknowledges an accepted content revision", async () => {
    const store = testStore();
    await store.load();
    const local = store.createNote();
    const request = store.buildSyncRequest();

    store.applySyncResponse({
      notes: [{ ...local, revision: 1, dirty: undefined }],
      deleted: [],
      conflicts: [],
    }, request);

    expect(store.getNote(local.id)).toMatchObject({ revision: 1, dirty: false });
    await store.save();
  });

  it("restores a server note when a stale deletion is rejected", async () => {
    const store = testStore();
    await store.load();
    const local = store.createNote();
    store.deleteNote(local.id);
    const request = store.buildSyncRequest();

    store.applySyncResponse({
      notes: [{ ...local, revision: 2, dirty: undefined }],
      deleted: [],
      conflicts: [],
    }, request);

    expect(store.getNote(local.id)).toMatchObject({ revision: 2, dirty: false });
    expect(store.getWindowState(local.id).open).toBe(false);
    expect(store.state.deleted).toEqual([]);
    await store.save();
  });

  it("在远端修改和重启后保留原始创建时间", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();
    const note = store.createNote();
    expect(note.createdAt).toBe(note.modifiedAt);
    const request = store.buildSyncRequest();
    const change = request.changes[0];
    expect(change.createdAt).toBe(note.createdAt);
    const modifiedAt = note.modifiedAt + 5_000;
    store.applySyncResponse({
      notes: [{ ...change, revision: 2, markdown: "远端修改", modifiedAt }],
      deleted: [],
    }, request);
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();
    expect(restored.listSummaries()[0]).toMatchObject({ createdAt: note.createdAt, modifiedAt });
    const invalid = { ...change, revision: 3, createdAt: null };
    expect(() => restored.applySyncResponse({ notes: [invalid], deleted: [] })).toThrow();
    expect(restored.getNote(note.id)).toMatchObject({ createdAt: note.createdAt, modifiedAt });
  });

  it("keeps an edit made while its previous version is syncing", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.updateContent(note.id, { title: "发送版本", markdown: "第一版" });
    const request = store.buildSyncRequest();
    store.updateContent(note.id, { title: "本地新版本", markdown: "第二版" });

    const sent = request.changes[0];
    const result = store.applySyncResponse({
      notes: [{ ...sent, revision: 1 }],
      deleted: [],
      conflicts: [],
    }, request);

    expect(store.getNote(note.id)).toMatchObject({
      title: "本地新版本",
      markdown: "第二版",
      revision: 1,
      dirty: true,
    });
    expect(store.buildSyncRequest().changes[0].baseRevision).toBe(1);
    expect(result.pending).toBe(true);
    await store.save();
  });

  it("keeps the renderer edit base when a remote revision arrives first", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    const createRequest = store.buildSyncRequest();
    store.applySyncResponse({
      notes: [{ ...createRequest.changes[0], revision: 1 }],
      deleted: [],
      conflicts: [],
    }, createRequest);
    const current = store.getNote(note.id);
    const remote = {
      ...current,
      markdown: "远端版本",
      revision: 2,
      modifiedAt: current.modifiedAt + 1,
      modifiedBy: "remote-device",
      dirty: undefined,
    };
    store.applySyncResponse({ notes: [remote], deleted: [], conflicts: [] }, store.buildSyncRequest());

    store.updateContent(note.id, { markdown: "本地待保存版本" }, 1);

    expect(store.getNote(note.id)).toMatchObject({
      markdown: "本地待保存版本",
      revision: 1,
      dirty: true,
    });
    expect(store.buildSyncRequest().changes[0].baseRevision).toBe(1);
    await store.save();
  });

  it("rebases a delayed renderer edit onto this device's acknowledged revision", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    const createRequest = store.buildSyncRequest();
    store.applySyncResponse({
      notes: [{ ...createRequest.changes[0], revision: 1 }],
      deleted: [],
      conflicts: [],
    }, createRequest);

    store.updateContent(note.id, { markdown: "输入中的拼音" }, 1);
    const composingRequest = store.buildSyncRequest();
    store.applySyncResponse({
      notes: [{ ...composingRequest.changes[0], revision: 2 }],
      deleted: [],
      conflicts: [],
    }, composingRequest);

    store.updateContent(note.id, { markdown: "中文输入完成" }, 1);

    expect(store.getNote(note.id)).toMatchObject({
      markdown: "中文输入完成",
      revision: 2,
      dirty: true,
    });
    expect(store.buildSyncRequest().changes[0].baseRevision).toBe(2);
    await store.save();
  });

  it("keeps and rebases a deletion made while content is syncing", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.updateContent(note.id, { markdown: "即将删除" });
    const contentRequest = store.buildSyncRequest();
    store.deleteNote(note.id);

    const sent = contentRequest.changes[0];
    const firstResult = store.applySyncResponse({
      notes: [{ ...sent, revision: 1 }],
      deleted: [],
      conflicts: [],
    }, contentRequest);

    expect(store.getNote(note.id)).toBeNull();
    expect(store.state.deleted).toEqual([
      expect.objectContaining({ id: note.id, baseRevision: 1, dirty: true }),
    ]);
    expect(firstResult.pending).toBe(true);

    const deletionRequest = store.buildSyncRequest();
    const secondResult = store.applySyncResponse({
      notes: [],
      deleted: [{ id: note.id, revision: 2, deletedAt: Date.now() }],
      conflicts: [],
    }, deletionRequest);

    expect(store.getNote(note.id)).toBeNull();
    expect(store.state.deleted).toEqual([]);
    expect(secondResult.pending).toBe(false);
    await store.save();
  });

  it("acknowledges a deletion created after the request when the server already has a tombstone", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    const request = store.buildSyncRequest();
    store.deleteNote(note.id);

    const result = store.applySyncResponse({
      notes: [],
      deleted: [{ id: note.id, revision: 1, deletedAt: Date.now() }],
      conflicts: [],
    }, request);

    expect(store.getNote(note.id)).toBeNull();
    expect(store.state.deleted).toEqual([]);
    expect(result.pending).toBe(false);
    await store.save();
  });

  it("acknowledges a sent deletion when the server already has no note", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.deleteNote(note.id);
    const request = store.buildSyncRequest();

    const result = store.applySyncResponse({ notes: [], deleted: [], conflicts: [] }, request);

    expect(store.getNote(note.id)).toBeNull();
    expect(store.state.deleted).toEqual([]);
    expect(result.pending).toBe(false);
    await store.save();
  });

  it("keeps a newly synchronized note closed on this device", async () => {
    const store = testStore();
    await store.load();
    const remote = {
      id: randomUUID(),
      title: "远端便签",
      markdown: "内容",
      color: "lemon",
      groupName: "工作",
      tags: ["同步"],
      archivedAt: null,
      revision: 1,
      createdAt: 1_000,
      modifiedAt: Date.now(),
      modifiedBy: "remote-device",
    };
    const invalidMetadata = { ...remote, id: randomUUID(), groupName: undefined };

    store.applySyncResponse({ notes: [remote, invalidMetadata], deleted: [], conflicts: [] });

    expect(store.getNote(remote.id)).toMatchObject({
      id: remote.id,
      groupName: "工作",
      tags: ["同步"],
      dirty: false,
    });
    expect(store.getNote(invalidMetadata.id)).toBeNull();
    expect(store.getWindowState(remote.id).open).toBe(false);
    await store.save();
  });

  it("keeps a local-only note out of sync requests and pending state", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.updateContent(note.id, { title: "仅本地", markdown: "内容不上传" });
    expect(store.setLocalOnly(note.id, true)).toMatchObject({ localOnly: true });

    const request = store.buildSyncRequest();
    expect(request.changes).toEqual([]);

    const result = store.applySyncResponse({ notes: [], deleted: [], conflicts: [] }, request);
    expect(result.pending).toBe(false);
    expect(store.getNote(note.id)).toMatchObject({ title: "仅本地", dirty: true });
    await store.save();
  });

  it("never sends a draft that was marked local-only before its first edit", async () => {
    const store = testStore();
    await store.load();
    const draft = store.createDraft();
    store.setLocalOnly(draft.id, true);

    // 草稿阶段本就不入同步, 开关 local-only 不会改变这一点.
    expect(store.buildSyncRequest().changes).toEqual([]);

    // 首次编辑把草稿提交为正式便签, local-only 依旧拦截上传.
    store.updateContent(draft.id, { title: "标题" });
    expect(store.isDraft(draft.id)).toBe(false);
    expect(store.buildSyncRequest().changes).toEqual([]);

    const result = store.applySyncResponse({ notes: [], deleted: [], conflicts: [] }, store.buildSyncRequest());
    expect(result.pending).toBe(false);
    expect(store.getNote(draft.id)).toMatchObject({ title: "标题" });
    expect(store.isLocalOnly(draft.id)).toBe(true);

    // 未编辑直接失焦丢弃时, 不残留标记也不产生 tombstone.
    const untouched = store.createDraft();
    store.setLocalOnly(untouched.id, true);
    expect(store.discardDraft(untouched.id)).toBe(true);
    expect(store.state.localOnlyIds).toEqual([draft.id]);
    expect(store.state.deleted).toEqual([]);
    await store.save();
  });

  it("does not let a remote copy overwrite a local-only note", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.updateContent(note.id, { title: "本地版本" });
    const request = store.buildSyncRequest();
    store.applySyncResponse({ notes: [{ ...request.changes[0], revision: 1 }], deleted: [], conflicts: [] }, request);
    store.setLocalOnly(note.id, true);
    store.updateContent(note.id, { title: "仅本地新标题" });

    const remote = {
      ...store.getNote(note.id),
      title: "远端旧标题",
      revision: 2,
      modifiedAt: Date.now() + 5,
      modifiedBy: "remote-device",
      dirty: undefined,
    };
    const result = store.applySyncResponse({ notes: [remote], deleted: [], conflicts: [] }, store.buildSyncRequest());

    expect(store.getNote(note.id)).toMatchObject({ title: "仅本地新标题", revision: 1 });
    expect(result.pending).toBe(false);
    await store.save();
  });

  it("uploads a note again after local-only is turned off", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.setLocalOnly(note.id, true);
    store.updateContent(note.id, { title: "离线编辑" });
    expect(store.buildSyncRequest().changes).toEqual([]);

    store.setLocalOnly(note.id, false);
    expect(store.buildSyncRequest().changes).toEqual([
      expect.objectContaining({ id: note.id, title: "离线编辑" }),
    ]);
    await store.save();
  });

  it("deletes a local-only note without creating a tombstone", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.updateContent(note.id, { title: "待删除" });
    const request = store.buildSyncRequest();
    store.applySyncResponse({ notes: [{ ...request.changes[0], revision: 1 }], deleted: [], conflicts: [] }, request);
    store.setLocalOnly(note.id, true);

    expect(store.deleteNote(note.id)).toBe(true);
    expect(store.getNote(note.id)).toBeNull();
    expect(store.state.deleted).toEqual([]);
    await store.save();
  });

  it("keeps a locally deleted remote copy from removing a local-only note", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    store.updateContent(note.id, { title: "本地保留" });
    const request = store.buildSyncRequest();
    store.applySyncResponse({ notes: [{ ...request.changes[0], revision: 1 }], deleted: [], conflicts: [] }, request);
    store.setLocalOnly(note.id, true);

    const result = store.applySyncResponse({
      notes: [],
      deleted: [{ id: note.id, revision: 2, deletedAt: Date.now() }],
      conflicts: [],
    }, store.buildSyncRequest());

    expect(store.getNote(note.id)).toMatchObject({ title: "本地保留" });
    expect(result.pending).toBe(false);
    await store.save();
  });

  it("persists local-only ids across restarts", async () => {
    const dataPath = testStorePath();
    const first = new NoteStore(dataPath);
    await first.load();
    const note = first.createNote();
    first.setLocalOnly(note.id, true);
    const untouched = first.createNote();
    await first.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.isLocalOnly(note.id)).toBe(true);
    expect(restored.isLocalOnly(untouched.id)).toBe(false);
    expect(restored.listSummaries()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: note.id, localOnly: true }),
      expect.objectContaining({ id: untouched.id, localOnly: false }),
    ]));
    await restored.save();
  });

  it("normalizes group and tags as synchronized content", async () => {
    const store = testStore();
    await store.load();
    const note = store.createNote();
    expect(note).toMatchObject({ groupName: "", tags: [] });
    const letter = String.fromCodePoint(0x10330);
    const longTag = `${"x".repeat(39)}${letter}tail`;
    const tags = [" Work ", "work", "", "  ", longTag, ...Array.from({ length: 20 }, (_, index) => `tag-${index}`)];
    store.getNote(note.id).dirty = false;
    store.getNote(note.id).modifiedAt = 1;

    const updated = store.updateContent(note.id, {
      title: `${"t".repeat(199)}${letter}tail`,
      groupName: `  ${"g".repeat(79)}${letter}tail  `,
      tags,
    });

    expect(updated.title).toBe(`${"t".repeat(199)}${letter}`);
    expect(updated.groupName).toBe(`${"g".repeat(79)}${letter}`);
    expect(updated.tags).toHaveLength(16);
    expect(updated.tags.slice(0, 3)).toEqual(["Work", `${"x".repeat(39)}${letter}`, "tag-0"]);
    expect(store.getNote(note.id)).toMatchObject({ dirty: true, modifiedBy: store.state.deviceId });
    expect(store.getNote(note.id).modifiedAt).toBeGreaterThan(1);
    expect(store.listSummaries()[0]).toMatchObject({ groupName: updated.groupName, tags: updated.tags });
    expect(store.buildSyncRequest().changes[0]).toMatchObject({ groupName: updated.groupName, tags: updated.tags });
    await store.save();
  });

  it("旧便签统一使用迁移时间, 重启后保留创建时间和原有编辑时间", async () => {
    const dataPath = testStorePath();
    const legacy = new NoteStore(dataPath);
    const first = legacy.createNote();
    const second = legacy.createNote();
    legacy.state.version = 11;
    delete legacy.getNote(first.id).createdAt;
    delete legacy.getNote(second.id).createdAt;
    await legacy.save();

    const migratedAt = first.modifiedAt + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(migratedAt);
    try {
      const migrated = new NoteStore(dataPath);
      await migrated.load();
      expect(migrated.getNote(first.id).createdAt).toBe(migratedAt);
      expect(migrated.getNote(second.id).createdAt).toBe(migratedAt);
    } finally {
      clock.mockRestore();
    }
    const restored = new NoteStore(dataPath);
    await restored.load();
    expect(restored.getNote(first.id)).toMatchObject({ createdAt: migratedAt, modifiedAt: first.modifiedAt });
  });

  it("loads legacy notes with empty metadata and active archive state", async () => {
    const dataPath = testStorePath();
    const legacy = new NoteStore(dataPath);
    await legacy.load();
    const note = legacy.createNote();
    legacy.state.version = 5;
    delete legacy.getNote(note.id).groupName;
    delete legacy.getNote(note.id).tags;
    delete legacy.getNote(note.id).archivedAt;
    await legacy.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.state.version).toBe(12);
    expect(restored.getNote(note.id)).toMatchObject({ groupName: "", tags: [], archivedAt: null });
  });

  it("migrates version 7 data with default preferences", async () => {
    const dataPath = testStorePath();
    const legacy = new NoteStore(dataPath, "linux");
    await legacy.load();
    legacy.state.version = 7;
    delete legacy.state.preferences;
    await legacy.save();

    const restored = new NoteStore(dataPath, "linux");
    await restored.load();

    expect(restored.state.version).toBe(12);
    expect(restored.getPreferences()).toMatchObject({
      showMainOnLogin: true,
      closeMainToTray: true,
      hideDockOnMainClose: false,
      defaultNoteColor: "lemon",
      defaultNotePinned: false,
    });
    expect(restored.getPreferences().shortcuts["new-note"]).toEqual({
      accelerator: "Control+Shift+N",
      global: false,
    });
  });

  it("uses normalized preferences for every new note", async () => {
    const store = testStore();
    await store.load();
    store.updatePreferences({ defaultNoteColor: "mint", defaultNotePinned: true });

    const note = store.createNote();

    expect(note).toMatchObject({ color: "mint", pinned: true });
    store.updatePreferences({ defaultNoteColor: "purple" });
    expect(store.getPreferences().defaultNoteColor).toBe("lemon");
  });

  it("persists the Dock visibility preference", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath, "darwin");
    await store.load();
    store.updatePreferences({ hideDockOnMainClose: true });
    await store.save();

    const restored = new NoteStore(dataPath, "darwin");
    await restored.load();

    expect(restored.getPreferences().hideDockOnMainClose).toBe(true);
  });

  it("persists the avoidance latch timeout preference", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();
    expect(store.getPreferences().avoidanceLatchTimeout).toBe(true);

    store.updatePreferences({ avoidanceLatchTimeout: false });
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();
    expect(restored.getPreferences().avoidanceLatchTimeout).toBe(false);
  });

  it("persists update settings and start-hidden preference", async () => {
    const dataPath = testStorePath();
    const store = new NoteStore(dataPath);
    await store.load();
    expect(store.getPreferences()).toMatchObject({
      startHidden: false,
      verboseLogging: false,
      update: { autoCheck: true, skippedVersion: "" },
    });

    store.updatePreferences({ startHidden: true, verboseLogging: true });
    store.updatePreferences({ update: { skippedVersion: "0.6.0" } });
    await store.save();

    const restored = new NoteStore(dataPath);
    await restored.load();

    expect(restored.getPreferences()).toMatchObject({
      startHidden: true,
      verboseLogging: true,
      update: { autoCheck: true, skippedVersion: "0.6.0" },
    });
  });
});
