export interface Note {
  id: string;
  title: string;
  markdown: string;
  color: string;
  groupName: string;
  tags: string[];
  archivedAt: number | null;
  revision: number;
  createdAt: number;
  modifiedAt: number;
  modifiedBy: string;
  dirty: boolean;
  collapsed: boolean;
  pinned: boolean;
  open: boolean;
  dockState: DockState;
  localOnly: boolean;
}

export interface NoteSummary {
  id: string;
  title: string;
  markdown: string;
  color: string;
  groupName: string;
  tags: string[];
  archivedAt: number | null;
  createdAt: number;
  modifiedAt: number;
  open: boolean;
  pinned: boolean;
  dockState: DockState;
  localOnly: boolean;
}

export type DockState = "free" | "shelf" | "inline";
export type ShelfPlacementEdge = "left" | "right" | "free";

export type NoteResizeEdge = "n" | "s" | "e" | "w" | "nw" | "sw" | "se";

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type WindowSize = Pick<WindowBounds, "width" | "height">;

export interface GroupState {
  mode: "shelf" | "inline";
  activeId: string | null;
  dockedIds: string[];
}

export interface ShelfWorkspaceMetrics {
  editorSide: "left" | "right";
  editorWidth: number;
  editorHeight: number;
}

export interface DockToggleResult {
  note: Note | null;
  group: GroupState;
}

export interface PlatformCapabilities {
  platform: "darwin" | "win32" | "linux";
  wayland: boolean;
}

export type AppCommand =
  | "close-window"
  | "focus-search"
  | "open-settings"
  | "focus-title"
  | "focus-editor"
  | "edit-undo"
  | "edit-redo"
  | "toggle-collapse"
  | "toggle-pin"
  | "toggle-dock"
  | "toggle-color-picker"
  | "toggle-metadata"
  | "toggle-archive";

export type ShortcutCommandId =
  | "open-main-window"
  | "new-note"
  | "focus-search"
  | "open-settings"
  | "sync-now"
  | "close-window"
  | "focus-title"
  | "focus-editor"
  | "toggle-collapse"
  | "toggle-pin"
  | "toggle-dock"
  | "toggle-color-picker"
  | "toggle-metadata"
  | "toggle-archive";

// 便签避让按键: 这里只选一个"按住"的修饰键, 不是组合快捷键.
export type AvoidanceModifier = "meta" | "alt" | "control" | "shift";

export interface AvoidanceModifierOption {
  id: AvoidanceModifier;
  label: string;
}

export interface AvoidanceSettings {
  modifier: AvoidanceModifier;
  options: AvoidanceModifierOption[];
}

export interface GeneralSettings {
  launchAtLogin: boolean;
  launchAtLoginSupported: boolean;
  showMainOnLogin: boolean;
  startHidden: boolean;
  closeMainToTray: boolean;
  hideDockOnMainClose: boolean;
  hideDockOnMainCloseSupported: boolean;
  verboseLogging: boolean;
  updateAutoCheck: boolean;
  defaultNoteColor: string;
  defaultNotePinned: boolean;
}

export interface ShortcutSetting {
  id: ShortcutCommandId;
  label: string;
  group: "main" | "window" | "note";
  globalEligible: boolean;
  accelerator: string | null;
  global: boolean;
}

export interface AppSettings {
  general: GeneralSettings;
  shortcuts: ShortcutSetting[];
  avoidance: AvoidanceSettings;
}

export interface AppInfo {
  name: string;
  version: string;
  buildVersion: string;
  devBuild: boolean;
  fakeBuild: boolean;
  electronVersion: string;
  platform: string;
  arch: string;
  logFile: string;
}

export type UpdateStateName =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "ready-to-restart"
  | "handed-off"
  | "manual-required"
  | "failed";

export interface UpdateErrorInfo {
  message: string;
  kind: string;
}

export interface UpdateProgress {
  received: number;
  total: number | null;
}

export interface UpdateSnapshot {
  state: UpdateStateName;
  currentVersion: string;
  latestVersion: string | null;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  checkedAt: number | null;
  manualCheck: boolean;
  skipped: boolean;
  error: UpdateErrorInfo | null;
  progress: UpdateProgress | null;
  applyResult: string | null;
  message: string;
  assetName: string | null;
  autoCheck: boolean;
  skippedVersion: string;
  canAutoInstall: boolean;
  isFakeBuild: boolean;
}

export type NoteMenuAction =
  | "create-note"
  | "open-color-picker"
  | "open-main-window"
  | "open-sync"
  | "toggle-local-only"
  | "toggle-archive"
  | "delete-note";

export interface NoteMenuRequest {
  archived: boolean;
  localOnly: boolean;
  anchor: { x: number; y: number } | null;
}

export interface ImageCopy {
  name: string;
  size?: number | null;
  time?: number | null;
  version?: number;
  expired: boolean;
  due: number | null;
  notes: { id: string; title: string }[];
}

export interface CloudInventory {
  revision: number;
  quota: number;
  images: ImageCopy[];
}

export type ImageLocation = "local" | "cloud";
export type LibraryAction = "menu" | "open" | "copy" | "save" | "reference" | "restore";

export interface NoteAPI {
  listLocalImages: () => Promise<ImageCopy[]>;
  listCloudImages: () => Promise<CloudInventory | null>;
  libraryAction(name: string, action: "thumbnail" | "preview", revision?: number): Promise<Uint8Array<ArrayBuffer>>;
  libraryAction(name: string, action: LibraryAction, revision?: number): Promise<"delete" | "restore" | undefined>;
  removeImages: (scope: ImageLocation, revision: number | undefined, items: {
    name: string; version: number; noteIds: string[]; force: boolean;
  }[]) => Promise<string[]>;
  chooseImages: () => Promise<string[]>;
  importImage: (data: Uint8Array) => Promise<string>;
  readImage: (name: string) => Promise<Uint8Array<ArrayBuffer> | "expired" | null>;
  imageAction: (source: string, menu: boolean) => Promise<"edit" | "delete" | undefined>;
  onImageChanged: (callback: (name: string) => void) => () => void;
  getNote: (id: string) => Promise<{ note: Note | null; group: GroupState; capabilities: PlatformCapabilities }>;
  updateNote: (
    id: string,
    patch: Pick<Partial<Note>, "title" | "markdown" | "color" | "groupName" | "tags">,
    baseRevision?: number,
  ) => Promise<Note | null>;
  createNote: () => Promise<Note>;
  createDockedNote: () => Promise<Note>;
  closeNote: (id: string) => Promise<boolean>;
  openNote: (id: string) => Promise<Note | null>;
  deleteNote: (id: string) => Promise<void>;
  setNoteArchived: (id: string, archived: boolean) => Promise<Note | null>;
  setNoteLocalOnly: (id: string, localOnly: boolean) => Promise<Note | null>;
  openMainWindow: () => Promise<boolean>;
  requestQuit: () => Promise<boolean>;
  toggleCollapse: (id: string) => Promise<void>;
  beginWindowMove: (id: string) => void;
  moveWindow: (id: string, x: number, y: number, pointerX: number, pointerY: number) => void;
  endWindowMove: (id: string) => void;
  enableWindowFocus: (id: string) => void;
  beginWindowResize: (id: string) => void;
  resizeWindow: (id: string, edge: NoteResizeEdge, size: WindowSize) => void;
  endWindowResize: (id: string) => void;
  setPinned: (id: string, pinned: boolean) => Promise<void>;
  showNoteMenu: (request: NoteMenuRequest) => Promise<NoteMenuAction | null>;
  dockNote: (id: string) => Promise<DockToggleResult>;
  undockNote: (id: string) => Promise<DockToggleResult>;
  revealGroup: () => void;
  hideGroup: () => void;
  cancelGroupHide: () => void;
  listNotes: (includeDrafts?: boolean) => Promise<NoteSummary[]>;
  activateDockedNote: (id: string) => Promise<Note | null | undefined>;
  closeDockedNote: (id: string) => Promise<boolean>;
  setShelfExpanded: (expanded: boolean) => Promise<void>;
  beginShelfMove: () => void;
  moveShelf: (deltaX: number, deltaY: number) => void;
  endShelfMove: () => void;
  beginShelfNoteDrag: (id: string, pointerX: number, pointerY: number, sourceBounds: WindowBounds) => Promise<boolean>;
  moveShelfNoteDrag: (id: string, pointerX: number, pointerY: number, dropBounds: WindowBounds | null) => void;
  endShelfNoteDrag: (id: string) => void;
  getSyncSettings: () => Promise<SyncSettings>;
  getSyncStatus: () => Promise<SyncStatus>;
  configureSync: (settings: { url: string; token: string }) => Promise<SyncSettings>;
  syncNow: () => Promise<SyncStatus>;
  reconnectHistory: () => Promise<SyncStatus>;
  listHistory: (offset: number) => Promise<HistoryPage>;
  readHistory: (hash: string) => Promise<Pick<Note, "markdown" | "title" | "groupName" | "tags" | "archivedAt">>;
  restoreHistory: (hash: string) => Promise<string>;
  getAppSettings: () => Promise<AppSettings>;
  updateGeneralSettings: (
    patch: Partial<Omit<GeneralSettings, "launchAtLoginSupported" | "hideDockOnMainCloseSupported">>,
  ) => Promise<AppSettings>;
  updateShortcut: (
    id: ShortcutCommandId,
    patch: { accelerator?: string | null; global?: boolean },
  ) => Promise<AppSettings>;
  updateAvoidanceModifier: (modifier: AvoidanceModifier) => Promise<AppSettings>;
  resetShortcut: (id: ShortcutCommandId) => Promise<AppSettings>;
  resetShortcuts: () => Promise<AppSettings>;
  getAppInfo: () => Promise<AppInfo>;
  getUpdateState: () => Promise<UpdateSnapshot>;
  checkUpdate: () => Promise<UpdateSnapshot>;
  downloadUpdate: () => Promise<UpdateSnapshot>;
  cancelUpdate: () => Promise<boolean>;
  skipUpdateVersion: () => Promise<UpdateSnapshot>;
  restartToApplyUpdate: () => Promise<boolean>;
  openUpdateWindow: () => Promise<boolean>;
  openUpdateReleasePage: () => Promise<boolean>;
  dismissUpdateApplyResult: () => Promise<boolean>;
  onCollapsed: (callback: (collapsed: boolean) => void) => () => void;
  onGroupState: (callback: (state: GroupState) => void) => () => void;
  onCommand: (callback: (command: AppCommand) => void) => () => void;
  onRemoteNote: (callback: (note: Note) => void) => () => void;
  onFlushRequested: (callback: () => Promise<void>) => () => void;
  onSyncStatus: (callback: (status: SyncStatus) => void) => () => void;
  onAppSettings: (callback: (settings: AppSettings) => void) => () => void;
  onUpdateState: (callback: (state: UpdateSnapshot) => void) => () => void;
  onNoteList: (callback: (notes: NoteSummary[]) => void) => () => void;
  onShelfExpanded: (callback: (expanded: boolean) => void) => () => void;
  onShelfPlacement: (callback: (edge: ShelfPlacementEdge) => void) => () => void;
  onShelfWorkspace: (callback: (metrics: ShelfWorkspaceMetrics) => void) => () => void;
}

export interface SyncSettings {
  url: string;
  configured: boolean;
  tokenPersistent: boolean;
}

export interface HistoryPage {
  count: number;
  bytes: number;
  entries: Array<{
    hash: string; id: string; seq: number; title: string; modifiedAt: number;
    deleted: boolean; hidden: boolean; conflict: boolean;
  }>;
}

export interface SyncStatus {
  diverged?: boolean;
  state: "idle" | "syncing" | "synced" | "error";
  message: string;
  syncedAt?: number;
}

declare global {
  interface Window {
    noteAPI: NoteAPI;
  }
}
