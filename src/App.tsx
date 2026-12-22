import { ImagePlus, Tags } from "lucide-react";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { ColorPicker, noteColors } from "./components/ColorPicker";
import { IconButton } from "./components/IconButton";
import { InlineShelf } from "./components/InlineShelf";
import { NoteEditor, type NoteEditorHandle } from "./components/NoteEditor";
import { NoteMetadataPanel } from "./components/NoteMetadataPanel";
import { NoteMenu } from "./components/NoteMenu";
import { SyncPanel } from "./components/SyncPanel";
import { TitleBar } from "./components/TitleBar";
import { WindowResizeHandles } from "./components/WindowResizeHandles";
import { dateLabel, noteDateTitle } from "./lib/date-label";
import { combineTagSources, extractInlineTags, normalizeTags, reconcileInlineTags } from "./lib/note-metadata";
import { useWindowFold } from "./lib/use-window-fold";
import type { Note, PlatformCapabilities, SyncStatus, WindowBounds } from "./types";

type ContentPatch = Pick<Partial<Note>, "title" | "markdown" | "color" | "groupName" | "tags">;

interface PendingBatch {
  patch: ContentPatch;
  baseRevision: number;
}

const SAVE_RETRY_DELAYS_MS = [500, 2_000, 5_000];

export interface NoteWorkspaceHandle {
  flush: () => Promise<void>;
  focusEditor: () => void;
  focusTitle: () => void;
}

interface NoteWorkspaceProps {
  noteId: string;
  initialFocus?: string | null;
  presentation?: "window" | "shelf";
  onEmbeddedDragStart?: (screenX: number, screenY: number, sourceBounds: WindowBounds) => void;
  onEmbeddedDragMove?: (screenX: number, screenY: number) => void;
  onEmbeddedDragEnd?: () => void;
}

export const NoteWorkspace = forwardRef<NoteWorkspaceHandle, NoteWorkspaceProps>(function NoteWorkspace(
  {
    noteId,
    initialFocus = null,
    presentation = "window",
    onEmbeddedDragStart,
    onEmbeddedDragMove,
    onEmbeddedDragEnd,
  },
  ref,
) {
  const [note, setNote] = useState<Note | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [metadataOpen, setMetadataOpen] = useState(false);
  const [inlineTags, setInlineTags] = useState<string[]>([]);
  const [capabilities, setCapabilities] = useState<PlatformCapabilities>({ platform: "darwin", wayland: false });
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>({ state: "idle", message: "同步未启用" });
  const saveTimer = useRef<number | null>(null);
  const firstEditAt = useRef<number | null>(null);
  const pendingPatch = useRef<ContentPatch>({});
  const pendingBaseRevision = useRef<number | null>(null);
  const inFlightBatches = useRef<PendingBatch[]>([]);
  const inFlightSaves = useRef<Set<Promise<void>>>(new Set());
  const saveRetryIndex = useRef(0);
  const contentRevision = useRef(0);
  const manualTags = useRef<string[]>([]);
  const inlineTagsRef = useRef<string[]>([]);
  const collapsedRef = useRef(false);
  const archivedRef = useRef(false);
  const localOnlyRef = useRef(false);
  const noteLoadedRef = useRef(false);
  const titleInputRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<NoteEditorHandle>(null);
  const initialFocusApplied = useRef(false);

  collapsedRef.current = note?.collapsed ?? false;
  archivedRef.current = note?.archivedAt != null;
  localOnlyRef.current = note?.localOnly ?? false;
  noteLoadedRef.current = note !== null;

  const setCurrentInlineTags = useCallback((tags: string[]) => {
    if (equalTags(inlineTagsRef.current, tags)) return;
    inlineTagsRef.current = tags;
    setInlineTags(tags);
  }, []);

  const flushPendingPatch = useCallback(async () => {
    firstEditAt.current = null;
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const nextPatch = pendingPatch.current;
    const baseRevision = pendingBaseRevision.current
      ?? currentBranchBase(inFlightBatches.current, null)
      ?? contentRevision.current;
    const activeSaves = [...inFlightSaves.current];
    pendingPatch.current = {};
    pendingBaseRevision.current = null;
    if (Object.keys(nextPatch).length === 0) {
      await waitForSaves(activeSaves);
      return;
    }

    const batch = { patch: nextPatch, baseRevision };
    inFlightBatches.current.push(batch);
    contentRevision.current = Math.min(contentRevision.current, baseRevision);
    const save = (async () => {
      let updated: Note | null = null;
      try {
        updated = await window.noteAPI.updateNote(noteId, nextPatch, baseRevision);
      } catch (error) {
        const batchIndex = inFlightBatches.current.indexOf(batch);
        const laterBatches = batchIndex >= 0 ? inFlightBatches.current.slice(batchIndex + 1) : [];
        pendingPatch.current = {
          ...nextPatch,
          ...mergePendingPatches(laterBatches, pendingPatch.current),
        };
        pendingBaseRevision.current = pendingBaseRevision.current === null
          ? baseRevision
          : Math.min(baseRevision, pendingBaseRevision.current);
        if (saveTimer.current === null && saveRetryIndex.current < SAVE_RETRY_DELAYS_MS.length) {
          const delay = SAVE_RETRY_DELAYS_MS[saveRetryIndex.current];
          saveRetryIndex.current += 1;
          saveTimer.current = window.setTimeout(() => {
            saveTimer.current = null;
            void flushPendingPatch().catch(() => {});
          }, delay);
        }
        throw error;
      } finally {
        const index = inFlightBatches.current.indexOf(batch);
        if (index >= 0) inFlightBatches.current.splice(index, 1);
      }
      if (!updated) return;
      saveRetryIndex.current = 0;
      const remainingBase = currentBranchBase(inFlightBatches.current, pendingBaseRevision.current);
      contentRevision.current = remainingBase ?? updated.revision;
      setNote((current) => current ? {
        ...current,
        revision: contentRevision.current,
        modifiedBy: updated.modifiedBy,
        dirty: remainingBase !== null || updated.dirty,
      } : current);
    })();
    inFlightSaves.current.add(save);
    try {
      await waitForSaves([...activeSaves, save]);
    } finally {
      inFlightSaves.current.delete(save);
    }
  }, [noteId]);

  useImperativeHandle(ref, () => ({
    flush: flushPendingPatch,
    focusEditor: () => editorRef.current?.focus(),
    focusTitle: () => titleInputRef.current?.focus(),
  }), [flushPendingPatch]);

  const queueContentPatch = useCallback((patch: ContentPatch) => {
    saveRetryIndex.current = 0;
    if (pendingBaseRevision.current === null) {
      pendingBaseRevision.current = currentBranchBase(inFlightBatches.current, null) ?? contentRevision.current;
    }
    pendingPatch.current = { ...pendingPatch.current, ...patch };
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    const now = performance.now();
    firstEditAt.current ??= now;
    saveTimer.current = window.setTimeout(() => {
      void flushPendingPatch().catch(() => {});
    }, Math.min(280, Math.max(0, firstEditAt.current + 2_000 - now)));
  }, [flushPendingPatch]);

  const applyContentPatch = useCallback((patch: ContentPatch) => {
    setNote((current) => current ? { ...current, ...patch, modifiedAt: Date.now(), dirty: true } : current);
    queueContentPatch(patch);
  }, [queueContentPatch]);

  const applyMarkdownPatch = useCallback((markdown: string) => {
    const reconciled = combineTagSources(manualTags.current, extractInlineTags(markdown));
    setCurrentInlineTags(reconciled.inlineTags);
    applyContentPatch({ markdown, tags: reconciled.tags });
  }, [applyContentPatch, setCurrentInlineTags]);

  const applyMetadataPatch = useCallback((patch: { groupName?: string; tags?: string[] }) => {
    if (!patch.tags) {
      applyContentPatch(patch);
      return;
    }
    const inlineCandidates = extractInlineTags(note?.markdown ?? "");
    const inlineKeys = new Set(inlineCandidates.map((tag) => tag.toLowerCase()));
    manualTags.current = normalizeTags(patch.tags.filter((tag) => !inlineKeys.has(tag.toLowerCase())));
    const reconciled = combineTagSources(manualTags.current, inlineCandidates);
    setCurrentInlineTags(reconciled.inlineTags);
    applyContentPatch({
      ...patch,
      tags: reconciled.tags,
    });
  }, [applyContentPatch, note?.markdown, setCurrentInlineTags]);

  const { shell, toggleCollapse, onTitleClick } = useWindowFold(
    noteId, presentation === "window" && capabilities.platform === "win32", note?.collapsed ?? false,
  );

  const toggleDock = useCallback(() => {
    void flushPendingPatch().then(() => (
      presentation === "shelf"
        ? window.noteAPI.undockNote(noteId)
        : window.noteAPI.dockNote(noteId)
    )).then((result) => {
      const localPatch = mergePendingPatches(inFlightBatches.current, pendingPatch.current);
      const baseRevision = currentBranchBase(inFlightBatches.current, pendingBaseRevision.current);
      if (!result.note) {
        setNote(null);
        return;
      }
      const dockedNote = result.note;
      contentRevision.current = baseRevision ?? dockedNote.revision;
      setNote((current) => ({
        ...dockedNote,
        ...localPatch,
        revision: contentRevision.current,
        modifiedAt: baseRevision !== null ? current?.modifiedAt ?? dockedNote.modifiedAt : dockedNote.modifiedAt,
        dirty: baseRevision !== null || dockedNote.dirty,
      }));
    });
  }, [flushPendingPatch, noteId, presentation]);

  const togglePinned = useCallback(() => {
    setNote((current) => {
      if (!current) return current;
      const pinned = !current.pinned;
      void window.noteAPI.setPinned(current.id, pinned);
      return { ...current, pinned };
    });
  }, []);

  const toggleColorPicker = useCallback(() => {
    if (collapsedRef.current) {
      setPickerOpen(false);
      return;
    }
    setMetadataOpen(false);
    setSyncOpen(false);
    setPickerOpen((open) => !open);
  }, []);

  const toggleMetadata = useCallback(() => {
    setPickerOpen(false);
    setSyncOpen(false);
    setMetadataOpen((open) => !open);
  }, []);

  const toggleSync = useCallback(() => {
    setPickerOpen(false);
    setMetadataOpen(false);
    setSyncOpen((open) => !open);
  }, []);

  const closeWindow = useCallback(() => {
    void flushPendingPatch().then(() => (
      presentation === "shelf"
        ? window.noteAPI.closeDockedNote(noteId)
        : window.noteAPI.closeNote(noteId)
    ));
  }, [flushPendingPatch, noteId, presentation]);

  const setArchived = useCallback(async (archived: boolean) => {
    await flushPendingPatch();
    const updated = await window.noteAPI.setNoteArchived(noteId, archived);
    if (!updated) return;
    contentRevision.current = updated.revision;
    setNote(updated);
  }, [flushPendingPatch, noteId]);

  const toggleArchive = useCallback(() => {
    if (!noteLoadedRef.current) return;
    void setArchived(!archivedRef.current);
  }, [setArchived]);

  const toggleLocalOnly = useCallback(() => {
    if (!noteLoadedRef.current) return;
    void window.noteAPI.setNoteLocalOnly(noteId, !localOnlyRef.current).then((updated) => {
      if (!updated) return;
      contentRevision.current = updated.revision;
      setNote(updated);
    });
  }, [noteId]);

  const focusAfterExpand = useCallback((focus: () => void) => {
    if (!collapsedRef.current) {
      focus();
      return;
    }
    void window.noteAPI.toggleCollapse(noteId).then(() => {
      window.requestAnimationFrame(focus);
    });
  }, [noteId]);

  // 撤销/重做优先作用在编辑器自己的历史上. 浏览器原生的撤销栈是整个文档共享的,
  // 直接让它处理会把之前编辑过的别的便签内容也撤回来.
  const runEditorHistory = useCallback((action: "undo" | "redo") => {
    const editor = editorRef.current;
    const active = document.activeElement;
    const nativeInput = active instanceof HTMLTextAreaElement
      || (active instanceof HTMLInputElement && !editor?.contains(active));
    if (!editor || nativeInput) {
      document.execCommand(action);
      return;
    }
    if (action === "undo") editor.undo();
    else editor.redo();
  }, []);

  useEffect(() => {
    void window.noteAPI.getNote(noteId).then((result) => {
      const loaded = result.note;
      if (loaded) {
        contentRevision.current = loaded.revision;
        const loadedInlineTags = extractInlineTags(loaded.markdown);
        const reconciled = reconcileInlineTags(loaded.tags, loadedInlineTags, loaded.markdown);
        manualTags.current = reconciled.manualTags;
        setCurrentInlineTags(reconciled.inlineTags);
        setNote({ ...loaded, tags: reconciled.tags });
        if (!equalTags(reconciled.tags, loaded.tags)) {
          void window.noteAPI.updateNote(noteId, { tags: reconciled.tags }, loaded.revision);
        }
      } else {
        setNote(null);
      }
      setCapabilities(result.capabilities);
    });
    void window.noteAPI.getSyncStatus().then(setSyncStatus);
    const offCollapsed = window.noteAPI.onCollapsed((collapsed) => {
      setNote((current) => current ? { ...current, collapsed } : current);
      if (collapsed) setPickerOpen(false);
    });
    const offGroup = window.noteAPI.onGroupState((state) => {
      setNote((current) => current ? {
        ...current,
        dockState: state.dockedIds.includes(current.id) ? state.mode : "free",
      } : current);
    });
    const offCommand = window.noteAPI.onCommand((command) => {
      switch (command) {
        case "close-window": closeWindow(); break;
        case "focus-title": focusAfterExpand(() => titleInputRef.current?.focus()); break;
        case "focus-editor": focusAfterExpand(() => editorRef.current?.focus()); break;
        case "edit-undo": runEditorHistory("undo"); break;
        case "edit-redo": runEditorHistory("redo"); break;
        case "toggle-collapse": toggleCollapse(); break;
        case "toggle-pin": togglePinned(); break;
        case "toggle-dock": toggleDock(); break;
        case "toggle-color-picker": toggleColorPicker(); break;
        case "toggle-metadata": toggleMetadata(); break;
        case "toggle-archive": toggleArchive(); break;
      }
    });
    const offRemote = window.noteAPI.onRemoteNote((remote) => {
      if (remote.id !== noteId) return;
      const localPatch = mergePendingPatches(inFlightBatches.current, pendingPatch.current);
      const baseRevision = currentBranchBase(inFlightBatches.current, pendingBaseRevision.current);
      contentRevision.current = baseRevision ?? remote.revision;
      const merged = { ...remote, ...localPatch, revision: contentRevision.current };
      const sourceInlineTags = localPatch.tags
        ? typeof localPatch.markdown === "string" ? extractInlineTags(localPatch.markdown) : inlineTagsRef.current
        : extractInlineTags(remote.markdown);
      const reconciled = reconcileInlineTags(merged.tags, sourceInlineTags, merged.markdown);
      const tagsChanged = !equalTags(reconciled.tags, merged.tags);
      manualTags.current = reconciled.manualTags;
      setCurrentInlineTags(reconciled.inlineTags);
      if (tagsChanged) queueContentPatch({ tags: reconciled.tags });
      setNote((current) => ({
        ...merged,
        tags: reconciled.tags,
        modifiedAt: baseRevision !== null ? current?.modifiedAt ?? Date.now() : tagsChanged ? Date.now() : merged.modifiedAt,
        dirty: baseRevision !== null || tagsChanged || merged.dirty,
      }));
    });
    const offFlush = window.noteAPI.onFlushRequested(flushPendingPatch);
    const offSync = window.noteAPI.onSyncStatus(setSyncStatus);
    return () => {
      offCollapsed();
      offGroup();
      offCommand();
      offRemote();
      offFlush();
      offSync();
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      void flushPendingPatch();
    };
  }, [
    closeWindow,
    flushPendingPatch,
    focusAfterExpand,
    noteId,
    queueContentPatch,
    runEditorHistory,
    setCurrentInlineTags,
    toggleCollapse,
    toggleColorPicker,
    toggleDock,
    toggleMetadata,
    togglePinned,
    toggleArchive,
    toggleSync,
  ]);

  useEffect(() => {
    if (!note || initialFocus !== "title" || initialFocusApplied.current) return;
    initialFocusApplied.current = true;
    titleInputRef.current?.focus();
  }, [initialFocus, note]);

  if (!note) return <main className="loading-note" aria-label="正在加载" />;

  const palette = noteColors[note.color as keyof typeof noteColors] ?? noteColors.lemon;
  const style = {
    "--note-body": palette.body,
    "--note-bar": palette.bar,
    "--note-ink": palette.ink,
  } as React.CSSProperties;
  const docked = note.dockState !== "free";
  const inlineShelf = note.dockState === "inline";
  const embedded = presentation === "shelf";

  return (
    <main
      ref={shell}
      className={`note-shell${note.collapsed ? " is-collapsed" : ""}${inlineShelf ? " has-inline-shelf" : ""}${embedded ? " is-shelf-workspace" : ""}`}
      data-platform={capabilities.platform}
      style={style}
      onPointerDownCapture={() => window.noteAPI.enableWindowFocus(note.id)}
      onMouseEnter={docked && !embedded ? () => window.noteAPI.revealGroup() : undefined}
      onMouseLeave={docked && !embedded ? () => window.noteAPI.hideGroup() : undefined}
    >
      {!embedded && !note.collapsed && !capabilities.wayland && (
        <WindowResizeHandles noteId={note.id} onTitleClick={onTitleClick} />
      )}

      <TitleBar
        noteId={note.id}
        title={note.title}
        pinned={note.pinned}
        docked={docked}
        archived={note.archivedAt !== null}
        onToggleDock={toggleDock}
        onTogglePinned={togglePinned}
        onClose={closeWindow}
        onCollapse={toggleCollapse}
        onTitleClick={onTitleClick}
        nativeDrag={capabilities.wayland}
        embedded={embedded}
        onEmbeddedDragStart={onEmbeddedDragStart}
        onEmbeddedDragMove={onEmbeddedDragMove}
        onEmbeddedDragEnd={onEmbeddedDragEnd}
      />

      {pickerOpen && (
        <ColorPicker
          value={note.color}
          onChange={(color) => {
            applyContentPatch({ color });
            setPickerOpen(false);
          }}
        />
      )}

      {metadataOpen && (
        <NoteMetadataPanel
          groupName={note.groupName}
          tags={note.tags}
          inlineTags={inlineTags}
          onChange={applyMetadataPatch}
          onClose={() => setMetadataOpen(false)}
        />
      )}

      {syncOpen && <SyncPanel status={syncStatus} onClose={() => setSyncOpen(false)} onStatus={setSyncStatus} />}

      <section className="note-content">
        <div className="note-title-row">
          {note.archivedAt !== null && (
            <input
              className="note-archive-checkbox"
              type="checkbox"
              checked
              aria-label="恢复为活跃便签"
              title="恢复为活跃便签"
              onChange={() => void setArchived(false)}
            />
          )}
          <textarea
            ref={titleInputRef}
            className="title-input"
            rows={1}
            value={note.title}
            onChange={(event) => applyContentPatch({ title: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              editorRef.current?.focus();
            }}
            placeholder="标题"
            aria-label="标题"
          />
        </div>
        <NoteEditor
          ref={editorRef}
          autoFocus={initialFocus !== "title"}
          content={note.markdown}
          highlightedTags={inlineTags}
          onChange={applyMarkdownPatch}
        />
      </section>

      {inlineShelf && !embedded && <InlineShelf activeId={note.id} />}

      <footer className="note-footer">
        <time dateTime={new Date(note.modifiedAt).toISOString()} title={noteDateTitle(note)}>
          {dateLabel(note.modifiedAt)}
        </time>
        <div className="footer-actions">
          <IconButton icon={ImagePlus} label="插入图片" onClick={() => editorRef.current?.insertImage()} />
          <IconButton
            icon={Tags}
            label="分组与标签"
            active={metadataOpen}
            onClick={toggleMetadata}
          />
          <NoteMenu
            archived={note.archivedAt !== null}
            onToggleArchive={toggleArchive}
            localOnly={note.localOnly}
            onToggleLocalOnly={toggleLocalOnly}
            onCreate={() => void window.noteAPI.createNote()}
            onOpenColorPicker={toggleColorPicker}
            onOpenMainWindow={() => void window.noteAPI.openMainWindow()}
            onOpenSync={() => {
              setMetadataOpen(false);
              setSyncOpen(true);
            }}
            onDelete={() => void window.noteAPI.deleteNote(note.id)}
          />
        </div>
      </footer>
    </main>
  );
});

export default function App() {
  const query = useMemo(() => new URLSearchParams(window.location.search), []);
  return <NoteWorkspace noteId={query.get("noteId") ?? ""} initialFocus={query.get("initialFocus")} />;
}

function equalTags(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function currentBranchBase(batches: readonly PendingBatch[], pendingBase: number | null) {
  return batches[0]?.baseRevision ?? pendingBase;
}

function mergePendingPatches(batches: readonly PendingBatch[], pending: ContentPatch) {
  const merged: ContentPatch = {};
  for (const batch of batches) Object.assign(merged, batch.patch);
  return Object.assign(merged, pending);
}

async function waitForSaves(saves: readonly Promise<void>[]) {
  const results = await Promise.allSettled(saves);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}
