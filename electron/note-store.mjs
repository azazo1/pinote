import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { History, initialCursor } from "./sync/history.mjs";
import path from "node:path";
import log from "electron-log/main.js";
import { normalizeAvoidanceModifier } from "./avoidance-settings.mjs";
import { IMAGE_FILE, retainImages } from "./images/cleanup.mjs";
import { defaultShortcutBindings, normalizeShortcutBindings } from "./shortcut-settings.mjs";

const CURRENT_VERSION = 14;
const DEFAULT_COLOR = "lemon";
const NOTE_COLORS = new Set(["lemon", "mint", "coral", "sky", "paper"]);
const DEFAULT_SHELF_PLACEMENT = Object.freeze({ x: 1, y: 0.5, edge: "right" });
const MAX_GROUP_NAME_LENGTH = 80;
const MAX_TAG_COUNT = 16;
const MAX_TAG_LENGTH = 40;
const DOCK_STATES = new Set(["free", "shelf", "inline"]);

export class NoteStore {
  constructor(userDataPath, platform = process.platform) {
    this.filePath = path.join(userDataPath, "notes.json");
    this.historyPath = path.join(userDataPath, "notes.sqlite");
    this.platform = platform;
    this.state = createEmptyState(platform);
    this.draftIds = new Set();
    this.loadFailed = false;
  }

  async load() {
    this.canCleanImages = false;
    try {
      this.openHistory();
      let raw = this.history.load();
      if (raw === undefined) {
        try {
          raw = readFileSync(this.filePath, "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      if (raw !== undefined) {
        const saved = JSON.parse(raw);
        if (!Array.isArray(saved?.notes) || saved.version > CURRENT_VERSION) throw new Error("便签存储格式无效");
        this.state = normalizeState(saved, this.platform);
      }
      this.draftIds.clear();
      this.loadFailed = false;
      this.persist();
      this.canCleanImages = true;
      log.info("便签数据已加载", { notes: this.state.notes.length, version: this.state.version });
    } catch (error) {
      this.loadFailed = true;
      throw error;
    }

    return this.state;
  }

  getNote(id) {
    return this.state.notes.find((note) => note.id === id) ?? null;
  }

  getWindowState(id) {
    return this.state.windows[id] ?? createWindowState();
  }

  getRenderableNote(id) {
    const note = this.getNote(id);
    if (!note) return null;
    const windowState = this.getWindowState(id);
    return {
      ...note,
      localOnly: this.isLocalOnly(id),
      collapsed: windowState.collapsed,
      pinned: windowState.pinned,
      open: windowState.open,
      dockState: windowState.dockState,
    };
  }

  listSummaries(includeDrafts = false) {
    return this.state.notes
      .filter((note) => includeDrafts || !this.isDraft(note.id))
      .map((note) => ({
        id: note.id,
        title: note.title,
        markdown: note.markdown,
        color: note.color,
        groupName: note.groupName,
        tags: note.tags,
        archivedAt: note.archivedAt,
        createdAt: note.createdAt,
        modifiedAt: note.modifiedAt,
        localOnly: this.isLocalOnly(note.id),
        open: this.getWindowState(note.id).open,
        pinned: this.getWindowState(note.id).pinned,
        dockState: this.getWindowState(note.id).dockState,
      }))
      .sort((left, right) => right.modifiedAt - left.modifiedAt);
  }

  getDockState(id) {
    if (!this.getNote(id)) return null;
    return this.getWindowState(id).dockState;
  }

  isDocked(id) {
    const dockState = this.getDockState(id);
    return dockState === "shelf" || dockState === "inline";
  }

  listDockedNotes(mode) {
    const dockState = mode === "shelf" || mode === "inline" ? mode : null;
    if (mode !== undefined && dockState === null) return [];
    return this.state.notes
      .filter((note) => {
        if (note.archivedAt !== null) return false;
        const state = this.getWindowState(note.id).dockState;
        return dockState === null ? state !== "free" : state === dockState;
      })
      .map((note) => this.getRenderableNote(note.id));
  }

  createNote(position = {}) {
    return this.createNoteRecord(position, false);
  }

  createDraft(position = {}) {
    return this.createNoteRecord(position, true);
  }

  createNoteRecord(position, draft) {
    const now = Date.now();
    const note = normalizeContentNote({
      id: randomUUID(),
      title: draft ? "" : "新便签",
      markdown: "",
      color: this.state.preferences.defaultNoteColor,
      groupName: "",
      tags: [],
      archivedAt: null,
      revision: 0,
      createdAt: now,
      modifiedAt: now,
      modifiedBy: this.state.deviceId,
      dirty: true,
    }, this.state.deviceId);
    this.state.notes.push(note);
    this.state.windows[note.id] = createWindowState({
      open: true,
      pinned: this.state.preferences.defaultNotePinned,
      bounds: Number.isFinite(position.x) && Number.isFinite(position.y)
        ? { x: position.x, y: position.y, width: 253, height: 220 }
        : undefined,
    });
    if (draft) {
      this.draftIds.add(note.id);
      log.info("已创建临时便签", { id: note.id });
    } else {
      void this.save();
      log.info("已创建便签", { id: note.id });
    }
    return this.getRenderableNote(note.id);
  }

  isDraft(id) {
    return this.draftIds.has(id);
  }

  isLocalOnly(id) {
    return this.state.localOnlyIds.includes(id);
  }

  setLocalOnly(id, localOnly) {
    const note = this.getNote(id);
    if (!note) return null;
    if (this.isLocalOnly(id) === Boolean(localOnly)) return this.getRenderableNote(id);
    this.history.seal(id);
    this.state.localOnlyIds = localOnly
      ? [...this.state.localOnlyIds, id]
      : this.state.localOnlyIds.filter((item) => item !== id);
    void this.save();
    log.info(localOnly ? "便签已设为仅本地" : "便签已恢复云同步", { id });
    return this.getRenderableNote(id);
  }

  discardDraft(id) {
    if (!this.draftIds.delete(id)) return false;
    this.state.notes = this.state.notes.filter((item) => item.id !== id);
    delete this.state.windows[id];
    this.state.localOnlyIds = this.state.localOnlyIds.filter((item) => item !== id);
    void this.save();
    log.info("已丢弃未编辑便签", { id });
    return true;
  }

  updateContent(id, patch, baseRevision) {
    const note = this.getNote(id);
    if (!note) return null;
    if (typeof patch.markdown === "string" && (patch.markdown.length > 2_000_000 || !patch.markdown.isWellFormed())) {
      throw new Error("正文超过长度限制或包含不完整字符, 请分段保存");
    }
    const expectedRevision = Number.isInteger(baseRevision) && baseRevision >= 0 ? baseRevision : note.revision;
    const next = {
      title: typeof patch.title === "string" ? truncateCodePoints(patch.title, 200) : note.title,
      markdown: typeof patch.markdown === "string" ? patch.markdown : note.markdown,
      color: typeof patch.color === "string" ? patch.color.slice(0, 32) : note.color,
      groupName: typeof patch.groupName === "string" ? normalizeGroupName(patch.groupName) : note.groupName,
      tags: Array.isArray(patch.tags) ? normalizeTags(patch.tags) : note.tags,
    };
    const titleChanged = next.title !== note.title;
    const markdownChanged = next.markdown !== note.markdown;
    if (
      !titleChanged &&
      !markdownChanged &&
      next.color === note.color &&
      next.groupName === note.groupName &&
      equalStringArrays(next.tags, note.tags)
    ) {
      if (!this.isDraft(id)) this.persist();
      return this.getRenderableNote(id);
    }
    note.title = next.title;
    note.markdown = next.markdown;
    if (markdownChanged) retainImages(this.state.unreferencedImages, note.markdown);
    note.color = next.color;
    note.groupName = next.groupName;
    note.tags = next.tags;
    const hasAcknowledgedLocalRevision = note.modifiedBy === this.state.deviceId && note.revision > expectedRevision;
    if (!hasAcknowledgedLocalRevision) {
      note.revision = Math.min(note.revision, expectedRevision);
    }
    note.modifiedAt = Date.now();
    note.modifiedBy = this.state.deviceId;
    note.dirty = true;
    if (this.isDraft(id) && (titleChanged || markdownChanged)) {
      this.draftIds.delete(id);
      log.info("临时便签已转为正式便签", { id });
    }
    if (!this.isDraft(id)) this.persist();
    return this.getRenderableNote(id);
  }

  setArchived(id, archived) {
    const note = this.getNote(id);
    if (!note) return null;
    const nextArchivedAt = archived ? Date.now() : null;
    if ((note.archivedAt !== null) === Boolean(archived)) return this.getRenderableNote(id);
    this.history.seal(id);
    note.archivedAt = nextArchivedAt;
    note.modifiedAt = nextArchivedAt ?? Date.now();
    note.modifiedBy = this.state.deviceId;
    note.dirty = true;
    void this.save();
    log.info(archived ? "便签已归档" : "便签已恢复", { id });
    return this.getRenderableNote(id);
  }

  updateWindow(id, patch) {
    if (!this.getNote(id)) return null;
    const current = this.getWindowState(id);
    this.state.windows[id] = normalizeWindowState({ ...current, ...patch });
    void this.save();
    return this.state.windows[id];
  }

  setDockState(id, dockState) {
    const note = this.getNote(id);
    if (!note || !DOCK_STATES.has(dockState) || (note.archivedAt !== null && dockState !== "free")) return null;
    return this.updateWindow(id, { dockState });
  }

  deleteNote(id) {
    if (this.discardDraft(id)) return true;
    const note = this.getNote(id);
    if (!note) return false;
    const wasLocalOnly = this.isLocalOnly(id);
    this.transaction(() => {
      this.history.seal(id);
      const saved = this.getNote(id);
      if (wasLocalOnly) {
        this.history.commit({ ...saved, id: randomUUID() }, [], true);
        this.state.privateDeleted.push(id);
      } else {
        this.capture(saved);
        const deletedAt = Date.now();
        this.history.commit(deletion(id, deletedAt, this.state.deviceId), [saved.head]);
        this.state.deleted.push({ id, baseRevision: note.revision, deletedAt, dirty: true, captured: true });
      }
      this.state.notes = this.state.notes.filter((item) => item.id !== id);
      delete this.state.windows[id];
      this.state.localOnlyIds = this.state.localOnlyIds.filter((item) => item !== id);
    });
    log.info("已删除便签", { id, baseRevision: note.revision, localOnly: wasLocalOnly });
    return true;
  }

  getShelfPlacement(displayId) {
    const key = normalizeDisplayId(displayId);
    if (key === null) return { ...DEFAULT_SHELF_PLACEMENT };
    return { ...(this.state.shelf.placements[key] ?? DEFAULT_SHELF_PLACEMENT) };
  }

  setShelfPlacement(displayId, placement, persist = true) {
    const key = normalizeDisplayId(displayId);
    if (key === null || !placement || typeof placement !== "object") return null;
    const position = normalizeShelfPlacement(placement);
    this.state.shelf.displayId = key;
    this.state.shelf.placements[key] = position;
    if (persist) void this.save();
    return { ...position };
  }

  setSyncSettings(url, encryptedToken) {
    this.state.sync = { url, encryptedToken };
    void this.save();
  }

  getPreferences() {
    return structuredClone(this.state.preferences);
  }

  updatePreferences(patch) {
    const current = this.state.preferences;
    this.state.preferences = normalizePreferences({
      ...current,
      ...patch,
      shortcuts: patch?.shortcuts ?? current.shortcuts,
      update: patch?.update ? { ...current.update, ...patch.update } : current.update,
    }, this.platform);
    void this.save();
    return this.getPreferences();
  }

  buildSyncRequest() {
    return {
      deviceId: this.state.deviceId,
      changes: this.state.notes.filter((note) => note.dirty && !this.isDraft(note.id) && !this.isLocalOnly(note.id)).map((note) => ({
        id: note.id,
        title: note.title,
        markdown: note.markdown,
        color: note.color,
        groupName: note.groupName,
        tags: [...note.tags],
        archivedAt: note.archivedAt,
        baseRevision: note.revision,
        createdAt: note.createdAt,
        modifiedAt: note.modifiedAt,
        modifiedBy: note.modifiedBy,
      })),
      deletions: this.state.deleted.filter((item) => item.dirty).map(({ id, baseRevision, deletedAt }) => ({ id, baseRevision, deletedAt })),
    };
  }

  applySyncResponse(snapshot, request = {}) {
    if (!Array.isArray(snapshot?.notes) || !Array.isArray(snapshot?.deleted)) throw new Error("同步响应格式无效");
    const invalidTime = (note) => !isCreationTime(note?.createdAt);
    if (snapshot.notes.some(invalidTime) || (Array.isArray(snapshot.conflicts) && snapshot.conflicts.some(invalidTime))) {
      throw new Error("同步响应中的便签创建时间无效, 请检查同步服务版本");
    }
    const drafts = this.state.notes.filter((note) => this.isDraft(note.id));
    const localNotes = new Map(this.state.notes.filter((note) => !this.isDraft(note.id)).map((note) => [note.id, note]));
    const localDeleted = new Map(this.state.deleted.map((item) => [item.id, item]));
    const sentChanges = new Map((Array.isArray(request.changes) ? request.changes : []).map((change) => [change.id, change]));
    const sentDeletions = new Map((Array.isArray(request.deletions) ? request.deletions : []).map((item) => [item.id, item]));
    const remoteNotes = new Map(snapshot.notes.filter(isRemoteNote).map((note) => [note.id, note]));
    const remoteDeleted = new Map(snapshot.deleted.filter(isRemoteDeletion).map((item) => [item.id, item]));
    const nextNotes = [];
    const nextDeleted = [];
    const suppressedRemoteIds = new Set();

    for (const local of localDeleted.values()) {
      if (remoteDeleted.has(local.id)) continue;
      const remote = remoteNotes.get(local.id);
      const sentDeletion = sentDeletions.get(local.id);
      if (sentDeletion && deletionMatchesChange(local, sentDeletion)) continue;

      let retained = local;
      const sentChange = sentChanges.get(local.id);
      if (remote && sentChange && remoteMatchesChange(remote, sentChange)) {
        retained = { ...local, baseRevision: remote.revision };
      }
      if (retained.dirty) nextDeleted.push(retained);
      suppressedRemoteIds.add(local.id);
    }

    for (const local of localNotes.values()) {
      // 仅本地便签与云端完全解耦: 无论 dirty 与否都原样保留, 不被远端覆盖或当作已删除.
      if (this.isLocalOnly(local.id)) {
        nextNotes.push(local);
        suppressedRemoteIds.add(local.id);
        continue;
      }

      const remote = remoteNotes.get(local.id);
      const sentChange = sentChanges.get(local.id);
      const sentVersionUnchanged = local.dirty && sentChange && contentMatchesChange(local, sentChange);

      if (local.dirty && !sentVersionUnchanged) {
        const retained = remote && sentChange && remoteMatchesChange(remote, sentChange)
          ? { ...local, revision: remote.revision }
          : local;
        nextNotes.push(retained);
        suppressedRemoteIds.add(local.id);
        continue;
      }

      if (remote && remote.revision >= local.revision) {
        nextNotes.push(normalizeContentNote({ ...remote, dirty: false }, this.state.deviceId));
      } else if (!(remoteDeleted.get(local.id)?.revision > local.revision)) {
        nextNotes.push(local);
      }
    }

    const retainedNoteIds = new Set(nextNotes.map((note) => note.id));
    for (const remote of remoteNotes.values()) {
      if (retainedNoteIds.has(remote.id) || suppressedRemoteIds.has(remote.id)) continue;
      nextNotes.push(normalizeContentNote({ ...remote, dirty: false }, this.state.deviceId));
      if (!this.state.windows[remote.id]) this.state.windows[remote.id] = createWindowState({ open: false });
    }

    this.state.notes = [...nextNotes, ...drafts];
    if (Object.keys(this.state.unreferencedImages).length) {
      for (const note of nextNotes) retainImages(this.state.unreferencedImages, note.markdown);
    }
    this.state.deleted = nextDeleted;
    const activeIds = new Set(this.state.notes.map((note) => note.id));
    for (const id of Object.keys(this.state.windows)) {
      if (!activeIds.has(id)) delete this.state.windows[id];
    }
    void this.save();
    return {
      conflicts: Array.isArray(snapshot.conflicts) ? snapshot.conflicts.filter(isRemoteNote).map((note) => note.id) : [],
      notes: nextNotes.length,
      pending: nextNotes.some((note) => note.dirty && !this.isLocalOnly(note.id))
        || this.state.deleted.some((item) => item.dirty),
    };
  }

  openHistory() {
    if (this.history) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.history = new History(this.historyPath);
  }

  persist() {
    if (this.loadFailed) throw new Error("便签读取失败, 禁止覆盖");
    this.openHistory();
    const notes = this.state.notes.filter((note) => !this.isDraft(note.id));
    const windows = Object.fromEntries(notes.map(({ id }) => [id, this.state.windows[id]]));
    this.history.save({ ...this.state, notes, windows });
  }

  async save() {
    try {
      this.persist();
      return true;
    } catch (error) {
      log.error("保存便签数据失败", error);
      return false;
    }
  }

  transaction(fn) {
    const before = this.state;
    this.state = { ...before, notes: before.notes.map((note) => ({ ...note })), windows: { ...before.windows },
      privateDeleted: [...before.privateDeleted], deleted: before.deleted.map((item) => ({ ...item })) };
    try {
      return this.history.atomic(() => {
        const result = fn();
        this.persist();
        return result;
      });
    } catch (error) {
      this.state = before;
      throw error;
    }
  }

  capture(note) {
    if (note.head && !note.dirty) return;
    note.head = this.history.checkpoint(note, this.state.deviceId);
    note.revision = this.history.object(note.head).seq;
    // 待发由 versions.sent 单独跟踪, 不因重试创建新的版本.
    note.dirty = false;
  }

  checkpoint() {
    for (const note of this.state.notes) {
      if (!this.isDraft(note.id) && !this.isLocalOnly(note.id)) this.capture(note);
    }
    for (const item of this.state.deleted) {
      if (!item.captured) this.history.commit(deletion(item.id, item.deletedAt, this.state.deviceId), []);
    }
    this.state.deleted = [];
  }

  excluded() {
    return [...this.state.localOnlyIds, ...this.state.privateDeleted, ...this.draftIds];
  }

  restore(hash) {
    return this.transaction(() => {
      const version = this.history.read(hash);
      const { id } = version;
      this.history.seal(id);
      if (version.deleted) throw new Error("请选择删除前的正文版本");
      const privateCopy = this.history.object(hash).hidden || this.excluded().includes(id);
      const current = this.getNote(id);
      const note = { ...version, modifiedBy: this.state.deviceId, modifiedAt: Date.now(), dirty: false };
      if (privateCopy) {
        note.id = randomUUID();
        note.dirty = true;
        note.revision = 0;
        this.state.localOnlyIds.push(note.id);
      } else {
        if (current) this.capture(current);
        const tips = this.history.tips(id);
        let head = tips.shift();
        // 显式选择版本时将所有已知分支连入新版本, 不改写任何父对象.
        do {
          head = this.history.commit(note, [head, tips.shift()].filter(Boolean));
        } while (tips.length);
        note.head = head;
        note.revision = this.history.object(head).seq;
      }
      if (!privateCopy && current) Object.assign(current, note);
      else this.state.notes.push(note);
      this.state.windows[note.id] ??= createWindowState({ open: false });
      retainImages(this.state.unreferencedImages, note.markdown);
      return note.id;
    });
  }

  applyPage(page, capture = true) {
    return this.transaction(() => {
      this.state.anchor = this.history.accept(page, this.state.anchor);
      // 先登记远端分支, 再判断本机叶子能否合并. 投影始终在保存本地编辑之后.
      if (capture) this.checkpoint();
      // 分页中途不合并临时分叉, 最后一页统一投影. 中断后空页也会完成投影.
      if (page.more) return [];
      const conflicts = [];
      const excluded = new Set(this.excluded());
      if (!capture) for (const note of this.state.notes) if (note.dirty) excluded.add(note.id);
      const ids = this.history.db.prepare("SELECT DISTINCT id FROM versions WHERE tip=1").all();
      for (const { id } of ids) {
        if (excluded.has(id)) continue;
        const tips = this.history.mergeTips(id);
        if (tips.length > 1) conflicts.push(id);
        const current = this.getNote(id);
        const head = tips.includes(current?.head) ? current.head : tips.find((h) => !this.history.read(h).deleted);
        if (current?.head === head) continue;
        if (!head) {
          this.state.notes = this.state.notes.filter((n) => n.id !== id);
          delete this.state.windows[id];
          continue;
        }
        const note = { ...this.history.read(head), head, revision: this.history.object(head).seq, dirty: false };
        if (current) Object.assign(current, note);
        else this.state.notes.push(note);
        this.state.windows[id] ??= createWindowState({ open: false });
        retainImages(this.state.unreferencedImages, note.markdown);
      }
      return conflicts;
    });
  }

}

function deletion(id, at, by) {
  return { id, title: "", color: "", groupName: "", tags: [], archivedAt: null, markdown: "",
    createdAt: at, modifiedAt: at, modifiedBy: by, deleted: true };
}

function createEmptyState(platform = process.platform) {
  return {
    version: CURRENT_VERSION,
    deviceId: randomUUID(),
    notes: [],
    anchor: initialCursor(),
    privateDeleted: [],
    unreferencedImages: {},
    skippedDownloads: {},
    windows: {},
    deleted: [],
    localOnlyIds: [],
    shelf: { displayId: null, placements: {} },
    sync: { url: "", encryptedToken: "" },
    preferences: normalizePreferences({}, platform),
  };
}

function normalizeState(value, platform = process.platform) {
  const empty = createEmptyState(platform);
  const deviceId = typeof value?.deviceId === "string" ? value.deviceId : empty.deviceId;
  const migratedAt = Date.now();
  const notes = Array.isArray(value?.notes)
    ? value.notes.map((note) => normalizeContentNote({
      ...note,
      markdown: note.markdown ?? note.content,
      createdAt: isCreationTime(note.createdAt) ? note.createdAt : migratedAt,
    }, deviceId))
    : [];
  const windows = {};
  const legacyDockState = value?.version === 4 && value?.groupDocked === true
    ? value?.dockMode === "inline" ? "inline" : "shelf"
    : null;
  for (const note of notes) {
    const legacy = value?.notes?.find?.((item) => item.id === note.id) ?? {};
    windows[note.id] = normalizeWindowState({
      ...(value?.windows?.[note.id] ?? {
        bounds: Number.isFinite(legacy.x) && Number.isFinite(legacy.y)
          ? { x: legacy.x, y: legacy.y, width: legacy.width, height: legacy.height }
          : undefined,
        collapsed: legacy.collapsed,
        pinned: legacy.pinned,
      }),
      dockState: note.archivedAt === null
        ? legacyDockState ?? value?.windows?.[note.id]?.dockState
        : "free",
    });
  }
  const noteIds = new Set(notes.map((note) => note.id));
  return {
    version: CURRENT_VERSION,
    deviceId,
    notes,
    anchor: value.anchor ?? initialCursor(),
    privateDeleted: value.privateDeleted ?? [],
    unreferencedImages: Object.fromEntries(Object.entries(value?.unreferencedImages ?? {}).filter(([name, since]) =>
      IMAGE_FILE.test(name) && Number.isSafeInteger(since) && since > 0 && since <= migratedAt)),
    skippedDownloads: Object.fromEntries(Object.entries(value?.skippedDownloads ?? {}).filter(([name, skip]) =>
      IMAGE_FILE.test(name) && skip === true)),
    windows,
    deleted: Array.isArray(value?.deleted) ? value.deleted.filter(isLocalDeletion).map((item) => ({ ...item, dirty: item.dirty !== false })) : [],
    localOnlyIds: normalizeLocalOnlyIds(value?.localOnlyIds, noteIds),
    shelf: normalizeShelfState(value?.shelf),
    sync: {
      url: typeof value?.sync?.url === "string" ? value.sync.url : "",
      encryptedToken: typeof value?.sync?.encryptedToken === "string" ? value.sync.encryptedToken : "",
    },
    preferences: normalizePreferences(value?.preferences, platform),
  };
}

function normalizeLocalOnlyIds(value, noteIds) {
  if (!Array.isArray(value)) return [];
  const ids = new Set();
  for (const item of value) {
    if (typeof item !== "string" || !noteIds.has(item)) continue;
    ids.add(item);
  }
  return [...ids];
}

function normalizePreferences(value, platform) {
  return {
    showMainOnLogin: value?.showMainOnLogin !== false,
    startHidden: Boolean(value?.startHidden),
    closeMainToTray: value?.closeMainToTray !== false,
    hideDockOnMainClose: Boolean(value?.hideDockOnMainClose),
    verboseLogging: Boolean(value?.verboseLogging),
    defaultNoteColor: NOTE_COLORS.has(value?.defaultNoteColor) ? value.defaultNoteColor : DEFAULT_COLOR,
    defaultNotePinned: Boolean(value?.defaultNotePinned),
    avoidanceModifier: normalizeAvoidanceModifier(value?.avoidanceModifier, platform),
    update: {
      autoCheck: value?.update?.autoCheck !== false,
      skippedVersion: typeof value?.update?.skippedVersion === "string"
        ? value.update.skippedVersion.trim().slice(0, 64)
        : "",
    },
    shortcuts: normalizeShortcutBindings(value?.shortcuts ?? defaultShortcutBindings(platform), platform),
  };
}

function isCreationTime(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

function normalizeContentNote(note, deviceId) {
  return {
    head: note.head,
    id: typeof note.id === "string" ? note.id : randomUUID(),
    title: typeof note.title === "string" ? note.title : "新便签",
    markdown: typeof note.markdown === "string" ? note.markdown : "",
    color: typeof note.color === "string" ? note.color : DEFAULT_COLOR,
    groupName: normalizeGroupName(note.groupName),
    tags: normalizeTags(note.tags),
    archivedAt: normalizeArchivedAt(note.archivedAt),
    revision: Number.isInteger(note.revision) && note.revision >= 0 ? note.revision : 0,
    createdAt: note.createdAt,
    modifiedAt: Number.isFinite(note.modifiedAt) ? note.modifiedAt : Number.isFinite(note.updatedAt) ? note.updatedAt : Date.now(),
    modifiedBy: typeof note.modifiedBy === "string" ? note.modifiedBy : deviceId,
    dirty: note.dirty !== false,
  };
}

function createWindowState(value = {}) {
  return normalizeWindowState({
    displayId: value.displayId,
    displayOrigin: value.displayOrigin,
    scaleFactor: value.scaleFactor,
    bounds: value.bounds ?? { width: 253, height: 220 },
    collapsed: value.collapsed,
    pinned: value.pinned,
    open: value.open,
    dockState: value.dockState,
  });
}

function normalizeWindowState(value) {
  const bounds = value?.bounds ?? {};
  const origin = value?.displayOrigin;
  return {
    displayId: typeof value?.displayId === "string" || Number.isInteger(value?.displayId) ? value.displayId : null,
    displayOrigin: Number.isFinite(origin?.x) && Number.isFinite(origin?.y) ? { x: origin.x, y: origin.y } : undefined,
    scaleFactor: Number.isFinite(value?.scaleFactor) ? value.scaleFactor : 1,
    bounds: {
      x: Number.isFinite(bounds.x) ? bounds.x : undefined,
      y: Number.isFinite(bounds.y) ? bounds.y : undefined,
      width: clamp(bounds.width, 253, 760, 253),
      height: clamp(bounds.height, 180, 900, 220),
    },
    collapsed: Boolean(value?.collapsed),
    pinned: Boolean(value?.pinned),
    open: value?.open !== false,
    dockState: normalizeDockState(value?.dockState),
  };
}

function normalizeDockState(value, fallback = "free") {
  return DOCK_STATES.has(value) ? value : fallback;
}

function normalizeShelfState(value) {
  const placements = Object.fromEntries(
    Object.entries(value?.placements ?? value?.positions ?? {})
      .filter(([displayId]) => normalizeDisplayId(displayId) !== null)
      .map(([displayId, placement]) => [displayId, normalizeShelfPlacement(placement)]),
  );
  return {
    displayId: normalizeDisplayId(value?.displayId),
    placements,
  };
}

function normalizeShelfPlacement(value) {
  if (Number.isFinite(value)) {
    return {
      x: DEFAULT_SHELF_PLACEMENT.x,
      y: clamp(value, 0, 1, DEFAULT_SHELF_PLACEMENT.y),
      edge: "right",
    };
  }
  return {
    x: clamp(value?.x, 0, 1, DEFAULT_SHELF_PLACEMENT.x),
    y: clamp(value?.y, 0, 1, DEFAULT_SHELF_PLACEMENT.y),
    edge: value?.edge === "left" || value?.edge === "free" ? value.edge : "right",
  };
}

function normalizeDisplayId(value) {
  if (Number.isInteger(value)) return String(value);
  if (typeof value !== "string" || value.length === 0 || value.length > 32 || !/^-?\d+$/.test(value)) return null;
  return value;
}

function clamp(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function normalizeGroupName(value) {
  if (typeof value !== "string") return "";
  return truncateCodePoints(value.trim(), MAX_GROUP_NAME_LENGTH).trim();
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const tags = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const tag = truncateCodePoints(item.trim().replace(/^#+/, "").trim(), MAX_TAG_LENGTH).trim();
    if (tag.length === 0) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length === MAX_TAG_COUNT) break;
  }
  return tags;
}

function truncateCodePoints(value, length) {
  return Array.from(value).slice(0, length).join("");
}

function equalStringArrays(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function normalizeArchivedAt(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function contentMatchesChange(note, change) {
  return note.id === change.id &&
    note.title === change.title &&
    note.markdown === change.markdown &&
    note.color === change.color &&
    note.groupName === change.groupName &&
    equalStringArrays(note.tags, change.tags) &&
    note.archivedAt === normalizeArchivedAt(change.archivedAt) &&
    note.revision === change.baseRevision &&
    note.modifiedAt === change.modifiedAt &&
    note.modifiedBy === change.modifiedBy;
}

function remoteMatchesChange(note, change) {
  return note.id === change.id &&
    note.title === change.title &&
    note.markdown === change.markdown &&
    note.color === change.color &&
    note.groupName === change.groupName &&
    equalStringArrays(note.tags, change.tags) &&
    note.archivedAt === normalizeArchivedAt(change.archivedAt) &&
    note.modifiedAt === change.modifiedAt &&
    note.modifiedBy === change.modifiedBy;
}

function deletionMatchesChange(deletion, change) {
  return deletion.id === change.id &&
    deletion.baseRevision === change.baseRevision &&
    deletion.deletedAt === change.deletedAt;
}

function isLocalDeletion(value) {
  return Boolean(value && typeof value.id === "string" && Number.isInteger(value.baseRevision) && Number.isFinite(value.deletedAt));
}

function isRemoteDeletion(value) {
  return Boolean(value && typeof value.id === "string" && Number.isInteger(value.revision) && Number.isFinite(value.deletedAt));
}

function isRemoteNote(value) {
  return Boolean(
    value &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.markdown === "string" &&
    typeof value.color === "string" &&
    typeof value.groupName === "string" &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === "string") &&
    (value.archivedAt === null || (Number.isFinite(value.archivedAt) && value.archivedAt > 0)) &&
    Number.isInteger(value.revision) &&
    Number.isFinite(value.modifiedAt) &&
    typeof value.modifiedBy === "string",
  );
}
