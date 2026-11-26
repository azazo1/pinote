import { app, BrowserWindow, screen } from "electron";
import log from "electron-log/main.js";
import { AvoidanceService } from "./avoidance-service.mjs";
import { RendererFlushCoordinator } from "./sync/renderer-flush.mjs";
import { loadRenderer, rendererPreferences } from "./renderer-host.mjs";
import { isPointNearBounds, SHELF_DOCK_PROXIMITY } from "./windowing/shelf-proximity.mjs";
import { snapBounds } from "./windowing/snap-bounds.mjs";
import { shelfWorkspaceLayout } from "./windowing/shelf-workspace-bounds.mjs";

const COLLAPSED_HEIGHT = 22;
const COLLAPSED_WIDTH = 253;
const SHELF_COLLAPSED_SIZE = 36;
const SHELF_EXPANDED_WIDTH = 200;
const SHELF_MARGIN = 8;
const SHELF_EDGE_SNAP_DISTANCE = 20;
const SHELF_NOTE_TRANSITION_SIZE = 24;
const SHELF_NOTE_TRANSITION_MS = 180;
const SHELF_HOVER_EXPAND_DELAY_MS = 720;
const SHELF_HOVER_POLL_MS = 100;
const WINDOW_ANIMATION_MS = 110;
const SHELF_ANIMATION_MS = SHELF_NOTE_TRANSITION_MS;
const ANIMATION_FRAME_MS = 16;
const SHELF_HIDE_DELAY_MS = 700;
const WINDOW_STATE_SAVE_DELAY_MS = 120;
const MAIN_WINDOW_WIDTH = 640;
const MAIN_WINDOW_HEIGHT = 500;
// 透明窗口的轮廓由页面绘制, 避免 macOS 在透明区域叠加原生外框.
const FLOATING_WINDOW_OPTIONS = process.platform === "darwin"
  ? { type: "panel", acceptFirstMouse: true, roundedCorners: false, hasShadow: false }
  : { hasShadow: true };
const MACOS_WORKSPACE_OPTIONS = {
  visibleOnFullScreen: true,
  skipTransformProcessType: true,
};

// Chromium 会按窗口当前的 DPI 把逻辑坐标换成原生窗口区域.
const collapsedShapeScales = new WeakMap();
function syncCollapsedShape(window, collapsed) {
  if (process.platform !== "win32") return;
  if (!collapsed) {
    if (collapsedShapeScales.delete(window)) window.setShape([]);
    return;
  }
  const { scaleFactor } = screen.getDisplayMatching(window.getBounds());
  if (collapsedShapeScales.get(window) === scaleFactor) return;
  collapsedShapeScales.set(window, scaleFactor);
  window.setShape([{ x: 0, y: 0, width: COLLAPSED_WIDTH, height: COLLAPSED_HEIGHT }]);
}

export class WindowManager {
  constructor(store, { requestQuit, showDock, hideDock, isAppActive } = {}) {
    this.store = store;
    this.requestQuit = requestQuit;
    this.showDock = showDock;
    this.hideDock = hideDock;
    this.isAppActive = isAppActive ?? (() => Boolean(BrowserWindow.getFocusedWindow()));
    this.activeWindow = null;
    this.windows = new Map();
    this.mainWindow = null;
    this.shelfWindow = null;
    this.shelfExpanded = false;
    this.activeDockedId = null;
    this.hideTimer = null;
    this.appBlurTimer = null;
    this.shelfMoveSession = null;
    this.animations = new Map();
    this.animatingWindows = new Set();
    this.boundsSaveTimers = new Map();
    this.shelfHostedNoteId = null;
    this.resizeSessions = new Map();
    this.moveSessions = new Map();
    this.shelfNoteDragSession = null;
    this.transitioningNotes = new Set();
    this.discardingDrafts = new Set();
    this.draftFocusOwners = new Map();
    this.shelfHoverTimer = null;
    this.shelfHoverStartedAt = null;
    this.shelfDropExpandTimer = null;
    this.rendererFlush = new RendererFlushCoordinator(1_200, (pending) => {
      log.warn("等待便签保存超时", { pending });
    });
    this.avoidance = new AvoidanceService({
      getTargets: () => this.avoidanceTargetCandidates(),
      getCursor: () => screen.getCursorScreenPoint(),
      getFocusedWindow: () => this.getAvoidanceEditingWindow(),
      displayFor: (bounds) => {
        const display = screen.getDisplayMatching(bounds);
        return { bounds: display.bounds, workArea: display.workArea };
      },
      logger: log,
    });
    this.wayland = isWaylandSession();
    this.trayAvailable = false;
    this.quitting = false;
    // 显式记录"正在编辑"的窗口: 由焦点事件维护, 不依赖 Electron 对 panel 的 focus 报告.
    this.editingWindow = null;
    this.ignoreMainActivationUntil = 0;

    screen.on("display-removed", () => this.constrainAllWindows());
    screen.on("display-metrics-changed", () => this.constrainAllWindows());
  }

  getCapabilities() {
    return { platform: process.platform, wayland: this.wayland };
  }

  // 按住平台修饰键时, 形成跟着鼠标走的圆形立场, 立场内的便签被推开; 正在编辑(聚焦)的那一个不参与.
  beginAvoidance() {
    if (this.quitting) return false;
    return this.avoidance.start();
  }

  endAvoidance() {
    if (this.quitting) return false;
    return this.avoidance.finish();
  }

  // 保持模式下按住修饰键: 临时取消避让; 松开恢复.
  suspendAvoidance() {
    if (this.quitting) return false;
    return this.avoidance.suspend();
  }

  resumeAvoidance() {
    if (this.quitting) return false;
    return this.avoidance.resume();
  }

  // 参与避让的窗口: 可见便签窗口与侧边架, 排除正在展开编辑、拖动/缩放、尺寸动画中的窗口.
  avoidanceTargetCandidates() {
    const editing = this.editingWindow;
    const targets = [];
    for (const [id, window] of this.windows) {
      if (window.isDestroyed() || !window.isVisible()) continue;
      // 展开且正在编辑的便签不参与避让; 收起的小条仍然让开.
      if (this.isNoteBeingEdited(id, window)) continue;
      if (this.moveSessions.has(id) || this.resizeSessions.has(id) || this.transitioningNotes.has(id)) continue;
      if (this.animatingWindows.has(window.id)) continue;
      targets.push({ key: id, window });
    }
    const shelf = this.shelfWindow;
    if (
      shelf
      && !shelf.isDestroyed()
      && shelf.isVisible()
      && !this.animatingWindows.has(shelf.id)
      && !this.isShelfBeingEdited(shelf, editing)
    ) {
      targets.push({ key: "shelf", window: shelf });
    }
    return targets;
  }

  // 展开状态且真正持有焦点的便签才算"正在编辑", 收起的小条继续参与避让.
  // 使用焦点事件维护的 editingWindow, 而不是"最近点击窗口"或 app.isActive():
  // 后者在失焦后仍然为真, 会让展开的便签永远不参与避让.
  isNoteBeingEdited(id, window) {
    if (this.store.getWindowState(id).collapsed) return false;
    return window === this.editingWindow;
  }

  // 避让循环里"正在编辑"的窗口: 同样只认展开状态的便签, 收起的小条继续被推开.
  // 失焦 (窗口 blur / 切换到其他窗口) 时 editingWindow 会被清掉或替换.
  getAvoidanceEditingWindow() {
    const window = this.editingWindow;
    if (!window || window.isDestroyed()) {
      this.editingWindow = null;
      return null;
    }
    const noteId = this.noteIdForWindow(window);
    if (noteId && this.store.getWindowState(noteId).collapsed) return null;
    return window;
  }

  noteIdForWindow(window) {
    for (const [id, candidate] of this.windows) {
      if (candidate === window) return id;
    }
    return null;
  }

  // 侧边架展开并托管着便签时, 整个侧边架都在编辑区里, 不能避开.
  isShelfBeingEdited(shelf, active) {
    if (this.shelfExpanded && this.activeDockedId) return true;
    return shelf === active;
  }

  isAvoidanceTracking(window) {
    return this.avoidance.isTracking(window);
  }

  flushPendingNotes() {
    const targets = [...this.windows.values()];
    if (this.shelfHostedNoteId && this.shelfWindow && !this.shelfWindow.isDestroyed()) targets.push(this.shelfWindow);
    return this.flushWindows(targets);
  }

  flushPendingNote(id) {
    const window = this.shelfHostedNoteId === id ? this.shelfWindow : this.windows.get(id);
    return this.flushWindows(window ? [window] : []);
  }

  flushWindows(windows) {
    const targets = new Map(
      windows
        .filter((window) => !window.isDestroyed() && !window.webContents.isDestroyed())
        .map((window) => [window.webContents.id, window.webContents]),
    );
    return this.rendererFlush.request([...targets.keys()], (targetId, requestId) => {
      const webContents = targets.get(targetId);
      if (!webContents || webContents.isDestroyed()) {
        this.rendererFlush.complete(requestId, targetId);
        return;
      }
      try {
        webContents.send("note:flush-request", requestId);
      } catch (error) {
        log.warn("请求便签保存失败", { targetId, message: error instanceof Error ? error.message : "未知错误" });
        this.rendererFlush.complete(requestId, targetId, false);
      }
    });
  }

  completePendingNoteFlush(webContentsId, requestId, succeeded) {
    if (!Number.isInteger(webContentsId) || typeof requestId !== "string") return false;
    return this.rendererFlush.complete(requestId, webContentsId, succeeded === true);
  }

  getDockMode() {
    return this.wayland ? "inline" : "shelf";
  }

  getGroupState() {
    const mode = this.getDockMode();
    const dockedIds = this.store.listDockedNotes(mode).map((note) => note.id);
    return {
      mode,
      activeId: dockedIds.includes(this.activeDockedId) ? this.activeDockedId : null,
      dockedIds,
    };
  }

  setTrayAvailable(available) {
    this.trayAvailable = Boolean(available);
  }

  prepareToQuit() {
    this.quitting = true;
    this.cancelHideGroup();
    this.cancelAppBlurHide();
    this.finishShelfMove(false);
    this.finishShelfNoteDrag(false);
    this.cancelShelfHoverExpansion();
    this.cancelShelfDropExpansion();
    this.avoidance.dispose();
    const pendingWindowIds = new Set([...this.boundsSaveTimers.keys(), ...this.resizeSessions.keys()]);
    for (const id of pendingWindowIds) this.flushPendingBounds(id);
    this.resizeSessions.clear();
  }

  cancelQuit() {
    this.quitting = false;
  }

  shouldOpenMainWindowOnActivate() {
    return !this.quitting && Date.now() >= this.ignoreMainActivationUntil;
  }

  openMainWindow() {
    this.showDock?.();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      this.mainWindow.show();
      this.mainWindow.focus();
      log.info("已打开主窗口");
      return this.mainWindow;
    }

    const window = new BrowserWindow({
      width: MAIN_WINDOW_WIDTH,
      height: MAIN_WINDOW_HEIGHT,
      minWidth: 480,
      minHeight: 360,
      show: false,
      title: "Pinote",
      backgroundColor: "#f5f5f2",
      webPreferences: rendererPreferences(),
    });
    this.mainWindow = window;
    this.loadRenderer(window, { view: "main" });
    window.once("ready-to-show", () => window.show());
    window.on("focus", () => this.markActiveWindow(window));
    window.webContents.on("did-finish-load", () => {
      window.webContents.send("notes:list", this.store.listSummaries());
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      log.error("主窗口渲染进程退出", { reason: details.reason });
    });
    window.on("close", (event) => {
      if (this.quitting || !this.trayAvailable) return;
      if (!this.store.state.preferences.closeMainToTray) {
        event.preventDefault();
        this.requestQuit?.(window);
        return;
      }
      event.preventDefault();
      this.ignoreMainActivationUntil = Date.now() + 350;
      window.hide();
      if (this.store.state.preferences.hideDockOnMainClose) this.hideDock?.();
      log.info("主窗口已隐藏到系统托盘");
    });
    if (process.platform === "win32") {
      window.on("query-session-end", () => this.prepareToQuit());
      window.on("session-end", () => this.prepareToQuit());
    }
    window.on("closed", () => {
      if (this.activeWindow === window) this.activeWindow = null;
      if (this.mainWindow === window) this.mainWindow = null;
    });
    log.info("已创建主窗口");
    return window;
  }

  open(note, openOptions = {}) {
    const existing = this.windows.get(note.id);
    if (existing && !existing.isDestroyed()) return existing;
    if (existing) this.windows.delete(note.id);
    const state = this.store.getWindowState(note.id);
    const display = this.findDisplay(state);
    const bounds = this.clampBounds(state.bounds, display.workArea);
    const initialBounds = state.collapsed
      ? { ...bounds, x: bounds.x + bounds.width - COLLAPSED_WIDTH, width: COLLAPSED_WIDTH, height: COLLAPSED_HEIGHT }
      : bounds;
    const options = {
      ...initialBounds,
      minWidth: COLLAPSED_WIDTH,
      minHeight: state.collapsed ? COLLAPSED_HEIGHT : 180,
      maxWidth: 760,
      maxHeight: 900,
      frame: false,
      transparent: true,
      show: false,
      resizable: this.wayland && !state.collapsed,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: state.pinned,
      ...FLOATING_WINDOW_OPTIONS,
      backgroundColor: "#00000000",
      webPreferences: rendererPreferences(),
    };
    const window = new BrowserWindow(options);
    if (process.platform === "win32") {
      const refreshShape = () => syncCollapsedShape(window, this.store.getWindowState(note.id).collapsed);
      refreshShape();
      window.on("move", refreshShape);
    }

    this.windows.set(note.id, window);
    // 窗口失焦: 该便签立刻不再算编辑中, 保持避让期间也要重新参与.
    window.on("blur", () => this.clearEditingWindow(window, "blur"));
    // 刚打开的窗口不参与当前这轮避让, 免得用户新建的便签立刻被推走.
    this.avoidance.release(window);
    if (process.platform === "darwin") {
      window.setVisibleOnAllWorkspaces(true, MACOS_WORKSPACE_OPTIONS);
    }
    this.applyPinnedLevel(window, state.pinned);
    this.loadRenderer(window, {
      noteId: note.id,
      ...(openOptions.initialFocus ? { initialFocus: openOptions.initialFocus } : {}),
    });

    window.once("ready-to-show", () => {
      if (!this.store.isDocked(note.id) || (this.getDockMode() === "inline" && this.activeDockedId === note.id)) {
        this.showNoteWindow(window);
      }
    });
    window.on("resize", () => this.schedulePersistBounds(note.id));
    window.on("move", () => this.handleWindowMove(note.id));
    window.on("focus", () => this.markActiveWindow(window));
    window.on("hide", () => {
      if (this.activeWindow === window) this.activeWindow = null;
    });
    window.on("close", () => this.flushPendingBounds(note.id));
    window.on("closed", () => {
      this.cancelAnimation(window);
      this.cancelPendingBounds(note.id);
      this.avoidance.forget(window);
      this.resizeSessions.delete(note.id);
      this.moveSessions.delete(note.id);
      if (this.activeWindow === window) this.activeWindow = null;
      if (this.shelfNoteDragSession?.id === note.id) this.shelfNoteDragSession = null;
      this.transitioningNotes.delete(note.id);
      if (this.windows.get(note.id) === window) this.windows.delete(note.id);
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      this.resizeSessions.delete(note.id);
      this.flushPendingBounds(note.id);
      log.error("便签渲染进程退出", { id: note.id, reason: details.reason });
    });
    return window;
  }

  openNote(id) {
    const note = this.store.getNote(id);
    if (!note) return null;
    this.store.updateWindow(id, { open: true });
    if (this.store.getDockState(id) === "shelf") {
      void this.activateDockedNote(id);
      this.broadcastNoteList();
      log.info("已打开侧边便签", { id });
      return this.store.getRenderableNote(id);
    }
    const existing = this.windows.get(id);
    const window = this.open(note);
    const activate = () => {
      if (window.isDestroyed()) return;
      if (this.store.isDocked(id)) {
        this.activateDockedNote(id);
      } else {
        this.showNoteWindow(window, { focus: true });
      }
    };
    if (!existing || existing.isDestroyed()) window.once("ready-to-show", activate);
    else activate();
    this.broadcastNoteList();
    log.info("已打开便签窗口", { id });
    return this.store.getRenderableNote(id);
  }

  closeNote(id) {
    const window = this.windows.get(id);
    if (window) {
      this.clearEditingWindow(window, "close");
      this.avoidance.release(window);
    }
    if (this.store.getDockState(id) === "shelf") return this.closeDockedNote(id);
    if (this.store.isDraft(id)) {
      this.remove(id);
      return true;
    }
    if (!this.store.updateWindow(id, { open: false })) return false;
    if (this.activeDockedId === id) this.activeDockedId = null;
    this.flushPendingBounds(id);
    this.windows.delete(id);
    window?.hide();
    if (window) {
      setImmediate(() => {
        if (!window.isDestroyed()) window.close();
      });
    }
    this.reconcileDockSurface();
    this.broadcastNoteList();
    this.sendGroupState();
    log.info("已关闭便签窗口", { id });
    return true;
  }

  restoreDockedMode() {
    const mode = this.getDockMode();
    for (const note of this.store.listDockedNotes()) {
      if (note.dockState !== mode) this.store.setDockState(note.id, mode);
    }
    const dockedIds = this.store.listDockedNotes(mode).map((note) => note.id);
    if (dockedIds.length === 0) {
      this.destroyShelfWindow();
      this.sendGroupState();
      return;
    }
    if (mode === "shelf") {
      this.activeDockedId = null;
      this.shelfHostedNoteId = null;
      for (const id of dockedIds) this.destroyNoteWindow(id);
      this.ensureShelfWindow();
    } else {
      const firstId = dockedIds.find((id) => {
        const window = this.windows.get(id);
        return window && !window.isDestroyed();
      }) ?? null;
      this.activeDockedId = firstId;
      for (const id of dockedIds) {
        const window = this.windows.get(id);
        if (!window || window.isDestroyed()) continue;
        if (id === firstId) this.showNoteWindow(window, { inactive: true });
        else window.hide();
      }
    }
    this.sendGroupState();
  }

  createNearFocused() {
    const focused = this.getActiveWindow();
    const bounds = focused && focused !== this.shelfWindow && focused !== this.mainWindow ? focused.getBounds() : null;
    const note = this.store.createDraft({
      x: bounds ? bounds.x + 28 : undefined,
      y: bounds ? bounds.y + 28 : undefined,
    });
    this.open(note, { initialFocus: "title" });
    this.broadcastNoteList();
    return note;
  }

  createDockedNote() {
    const note = this.store.createDraft();
    if (this.getDockMode() === "shelf") {
      this.store.updateWindow(note.id, { open: true });
      this.store.setDockState(note.id, "shelf");
      this.ensureShelfWindow();
      this.draftFocusOwners.set(note.id, this.shelfWindow);
      void this.activateDockedNote(note.id, { initialFocus: "title" });
    } else {
      const window = this.open(note, { initialFocus: "title" });
      window.once("ready-to-show", () => this.activateDockedNote(note.id));
      this.dockNote(note.id, { persist: false });
    }
    this.broadcastNoteList();
    this.cancelHideGroup();
    return this.store.getRenderableNote(note.id);
  }

  toggleCollapse(id) {
    const state = this.store.getWindowState(id);
    const window = this.windows.get(id);
    // 避让中先让窗口回到原位, 再执行收起/展开, 避免两套尺寸动画互相覆盖.
    if (window) this.avoidance.release(window);
    if (this.store.getDockState(id) === "shelf") {
      const collapsed = !state.collapsed;
      // 侧边架同样先退出托管, 收起/展开才会真正动窗口.
      if (this.shelfWindow) this.avoidance.release(this.shelfWindow);
      this.store.updateWindow(id, { collapsed });
      if (this.shelfWindow && !this.shelfWindow.isDestroyed()) {
        this.shelfWindow.webContents.send("note:collapsed", collapsed);
        if (this.activeDockedId === id) void this.setShelfExpanded(true);
      }
      this.broadcastNoteList();
      log.info(collapsed ? "已收起便签" : "已展开便签", { id });
      return;
    }
    if (!window) return;
    const bounds = window.getBounds();
    const collapsed = !state.collapsed;
    const docked = this.store.isDocked(id);
    if (collapsed) {
      this.store.updateWindow(id, {
        bounds: docked
          ? { ...state.bounds, height: Math.max(state.bounds.height, bounds.height) }
          : { ...bounds, height: Math.max(state.bounds.height, bounds.height) },
        collapsed: true,
      });
      syncCollapsedShape(window, true);
      window.setMinimumSize(COLLAPSED_WIDTH, COLLAPSED_HEIGHT);
      this.animateBounds(window, {
        x: bounds.x + bounds.width - COLLAPSED_WIDTH,
        y: bounds.y,
        width: COLLAPSED_WIDTH,
        height: COLLAPSED_HEIGHT,
      }, WINDOW_ANIMATION_MS, () => {
        window.setResizable(false);
        // 收起完成后把便签放回避让: 编辑中双击进入保持, 再收起的小条也应该让开.
        this.avoidance.include(window);
      });
    } else {
      const target = {
        x: bounds.x + bounds.width - state.bounds.width,
        y: bounds.y,
        width: state.bounds.width,
        height: state.bounds.height,
      };
      this.store.updateWindow(id, { bounds: docked ? state.bounds : target, collapsed: false });
      syncCollapsedShape(window, false);
      window.setResizable(this.wayland);
      this.animateBounds(window, target, WINDOW_ANIMATION_MS, () => {
        window.setMinimumSize(COLLAPSED_WIDTH, 180);
        window.setResizable(this.wayland);
        // 尺寸动画结束后解除临时排除; 编辑状态仍会阻止避让, 失焦后自动加入.
        this.avoidance.include(window);
      });
    }
    window.webContents.send("note:collapsed", collapsed);
    log.info(collapsed ? "已收起便签" : "已展开便签", { id });
  }

  beginMove(id, sender) {
    const window = this.windows.get(id);
    if (
      this.wayland
      || !window
      || window.isDestroyed()
      || window.webContents !== sender
    ) return false;
    // 用户开始拖动时退出避让托管, 避免逐帧跟随把窗口拉回原位.
    this.avoidance.release(window);
    this.moveSessions.set(id, {
      senderId: sender.id,
      nearShelf: false,
      previewing: false,
      returning: false,
      released: false,
      fullBounds: window.getBounds(),
    });
    this.cancelAnimation(window);
    this.cancelPendingBounds(id);
    this.cancelHideGroup();
    this.cancelShelfHoverExpansion();
    return true;
  }

  move(id, x, y, pointerX, pointerY, sender) {
    const window = this.windows.get(id);
    const session = this.moveSessions.get(id);
    if (
      !window
      || window.isDestroyed()
      || this.wayland
      || window.webContents !== sender
      || session?.senderId !== sender.id
    ) return false;
    const wasDocked = this.store.isDocked(id);
    if (wasDocked) this.detachDockedNote(id, { restoreBounds: false });
    const { width, height } = session.fullBounds;
    const proposed = {
      x: Math.round(x),
      y: Math.round(y),
      width,
      height,
    };
    const display = screen.getDisplayMatching(proposed);
    const targets = [];
    for (const [otherId, otherWindow] of this.windows) {
      if (otherId === id || otherWindow.isDestroyed() || !otherWindow.isVisible()) continue;
      if (this.store.isDocked(otherId)) continue;
      const bounds = otherWindow.getBounds();
      const otherDisplay = screen.getDisplayMatching(bounds);
      if (String(otherDisplay.id) !== String(display.id)) continue;
      targets.push(bounds);
    }
    const snapped = snapBounds(proposed, targets, display.workArea);
    session.fullBounds = { ...snapped, width, height };
    const proximityHysteresis = session.previewing || session.returning ? 16 : 0;
    session.nearShelf = !wasDocked && this.shouldDockAtShelf({ x: pointerX, y: pointerY }, proximityHysteresis);
    if (session.nearShelf) {
      if (!session.previewing) this.beginShelfDockPreview(id, window, session);
      return true;
    }
    if (session.previewing) {
      this.returnFromShelfDockPreview(id, window, session);
      return true;
    }
    if (session.returning) return true;
    // Windows 移动无边框窗口时可能返回瞬时尺寸, 因此写回拖动开始时锁定的宽高.
    if (process.platform === "win32") window.setBounds(session.fullBounds, false);
    else window.setPosition(snapped.x, snapped.y);
    return true;
  }

  endMove(id, sender) {
    const session = this.moveSessions.get(id);
    if (session?.senderId !== sender.id) return false;
    this.moveSessions.delete(id);
    if (session.nearShelf && !this.store.isDocked(id)) {
      const docked = this.dockNote(id, { animate: true, persist: false });
      if (docked) log.info("移动便签在侧边球附近松手后已自动收纳", { id });
      return docked;
    }
    if (session.returning) {
      session.released = true;
      return true;
    }
    this.flushPendingBounds(id);
    this.armShelfHoverExpansion();
    this.scheduleHideGroup();
    return true;
  }

  enableWindowFocus(id, sender) {
    const window = BrowserWindow.fromWebContents(sender);
    if (!window || window.isDestroyed() || !window.isVisible()) return false;
    if (window === this.shelfWindow) {
      if (!this.shelfExpanded || this.activeDockedId !== id || this.shelfHostedNoteId !== id) return false;
    } else if (window !== this.windows.get(id)) return false;
    this.focusForEditing(window);
    return true;
  }

  // macOS 的 panel 便签窗口并不总被 Electron 视为 focused, 因此不能用
  // BrowserWindow.getFocusedWindow() 判断"当前便签". 这里记录用户最近实际操作的窗口,
  // 菜单命令与快捷键都按这个记录分发, 避免作用到上一个便签.
  markActiveWindow(window) {
    if (!window || window.isDestroyed()) return;
    if (this.activeWindow !== window) {
      this.activeWindow = window;
      log.debug("当前操作窗口已切换", { windowId: window.id });
    }
  }

  getActiveWindow() {
    const active = this.activeWindow;
    if (active && !active.isDestroyed()) return active;
    this.activeWindow = null;
    return BrowserWindow.getFocusedWindow();
  }

  setEditingWindow(window, source = "unknown") {
    if (!window || window.isDestroyed?.()) return;
    this.editingWindow = window;
    log.info("编辑窗口已更新", { source, windowId: window.id, noteId: this.noteIdForWindow(window) ?? null });
  }

  clearEditingWindow(window = null, source = "unknown") {
    if (window && this.editingWindow !== window) return;
    if (this.editingWindow) log.info("编辑窗口已清除", { source, windowId: this.editingWindow.id });
    this.editingWindow = null;
  }

  focusForEditing(window) {
    if (!window || window.isDestroyed()) return;
    // 用户每一次显式聚焦都同步更新"当前便签", 不依赖窗口系统报告 focus 状态.
    this.markActiveWindow(window);
    this.setEditingWindow(window, "focus");
    if (!window.isFocusable()) window.setFocusable(true);
    // macOS 的 panel 可在其他应用仍处于前台时成为 key window.
    // 点击勾选框这类非文本控件时 panel 可能不会自动成为键盘窗口, 因此这里强制聚焦,
    // 不用 isFocused() 的返回值做门禁, 免得把键盘焦点留在上一张便签上.
    const needsActivation = process.platform === "darwin" && !this.isAppActive();
    if (needsActivation) app.focus({ steal: true });
    window.focus();
    window.webContents.focus();
  }

  shouldDockAtShelf(point, proximityHysteresis = 0) {
    if (this.getDockMode() !== "shelf" || this.store.listDockedNotes("shelf").length === 0) return false;
    const shelf = this.shelfWindow;
    if (!shelf || shelf.isDestroyed()) return false;
    const display = screen.getDisplayMatching(shelf.getBounds());
    return isPointNearBounds(point, shelf.getBounds(), 8 + proximityHysteresis)
      || isPointNearBounds(point, this.shelfBounds(display, false), SHELF_DOCK_PROXIMITY + proximityHysteresis);
  }

  shelfNoteTransitionBounds(shelf, requestedBounds = null, dropIndex = null) {
    if (requestedBounds) return requestedBounds;
    const display = screen.getDisplayMatching(shelf.getBounds());
    const shelfBounds = this.shelfExpanded ? this.shelfListBounds(display, true) : shelf.getBounds();
    const expandedLike = this.shelfExpanded || shelfBounds.width > SHELF_COLLAPSED_SIZE + 16;
    if (expandedLike) {
      const dockedCount = this.store.listDockedNotes("shelf").length;
      const index = Number.isInteger(dropIndex) ? dropIndex : Math.max(0, dockedCount - 1);
      const width = Math.max(SHELF_NOTE_TRANSITION_SIZE, Math.min(SHELF_EXPANDED_WIDTH - 12, shelfBounds.width - 12));
      return {
        x: shelfBounds.x + 6,
        y: clampValue(shelfBounds.y + 40 + index * 32, shelfBounds.y + 6, shelfBounds.y + shelfBounds.height - 32),
        width,
        height: 32,
      };
    }
    const ball = this.shelfBounds(display, false);
    return {
      x: Math.round(ball.x + (ball.width - SHELF_NOTE_TRANSITION_SIZE) / 2),
      y: Math.round(ball.y + (ball.height - SHELF_NOTE_TRANSITION_SIZE) / 2),
      width: SHELF_NOTE_TRANSITION_SIZE,
      height: SHELF_NOTE_TRANSITION_SIZE,
    };
  }

  beginNoteTransition(id, window) {
    this.cancelAnimation(window);
    this.transitioningNotes.add(id);
    window.setMinimumSize(1, 1);
    window.setResizable(false);
    window.setAlwaysOnTop(true, process.platform === "darwin" ? "screen-saver" : "pop-up-menu");
  }

  finishNoteTransition(id, window) {
    this.cancelAnimation(window);
    this.transitioningNotes.delete(id);
    if (!window || window.isDestroyed()) return;
    const state = this.store.getWindowState(id);
    window.setMinimumSize(COLLAPSED_WIDTH, state.collapsed ? COLLAPSED_HEIGHT : 180);
    window.setResizable(this.wayland && !state.collapsed);
    this.applyPinnedLevel(window, state.pinned);
  }

  animateNoteIntoShelf(id, window, shelf, expandAfterDrop = false) {
    this.beginNoteTransition(id, window);
    const target = this.shelfNoteTransitionBounds(shelf);
    this.showNoteWindow(window, { inactive: true });
    window.moveTop();
    this.animateBounds(window, target, SHELF_NOTE_TRANSITION_MS, () => {
      this.finishNoteTransition(id, window);
      this.destroyNoteWindow(id);
      if (expandAfterDrop) this.scheduleShelfExpansionAfterDrop();
      else this.scheduleHideGroup();
    });
  }

  beginShelfDockPreview(id, window, session) {
    session.previewing = true;
    session.returning = false;
    this.persistBounds(id);
    this.cancelHideGroup();
    this.cancelShelfHoverExpansion();
    this.beginNoteTransition(id, window);
    const shelf = this.shelfWindow;
    if (!shelf || shelf.isDestroyed()) return;
    const dropIndex = this.store.listDockedNotes("shelf").length;
    this.animateBounds(window, this.shelfNoteTransitionBounds(shelf, null, dropIndex), SHELF_NOTE_TRANSITION_MS);
  }

  returnFromShelfDockPreview(id, window, session) {
    session.previewing = false;
    session.returning = true;
    this.cancelAnimation(window);
    const start = window.getBounds();
    const animation = { timer: null };
    const startedAt = performance.now();
    this.animations.set(window.id, animation);
    this.animatingWindows.add(window.id);

    const tick = () => {
      if (window.isDestroyed() || this.animations.get(window.id) !== animation) return;
      const progress = Math.min(1, (performance.now() - startedAt) / SHELF_NOTE_TRANSITION_MS);
      const eased = 1 - Math.pow(1 - progress, 3);
      window.setBounds(interpolateBounds(start, session.fullBounds, eased), false);
      if (progress < 1) {
        animation.timer = setTimeout(tick, ANIMATION_FRAME_MS);
        return;
      }
      this.animations.delete(window.id);
      this.animatingWindows.delete(window.id);
      session.returning = false;
      window.setBounds(session.fullBounds, false);
      this.finishNoteTransition(id, window);
      if (session.released) {
        this.persistBounds(id);
        this.armShelfHoverExpansion();
        this.scheduleHideGroup();
      }
    };

    tick();
  }

  resize(id, edge, requestedSize, sender) {
    const window = this.windows.get(id);
    const state = this.store.getWindowState(id);
    const session = this.resizeSessions.get(id);
    if (
      this.wayland ||
      !window ||
      window.isDestroyed() ||
      window.webContents !== sender ||
      session?.senderId !== sender.id ||
      state.collapsed
    ) return;
    if (this.store.isDocked(id)) this.detachDockedNote(id, { restoreBounds: false });

    const width = clampValue(requestedSize.width, COLLAPSED_WIDTH, 760);
    const height = clampValue(requestedSize.height, 180, 900);
    const fromLeft = edge.includes("w");
    const fromTop = edge.includes("n");
    window.setBounds({
      x: fromLeft ? session.bounds.x + session.bounds.width - width : session.bounds.x,
      y: fromTop ? session.bounds.y + session.bounds.height - height : session.bounds.y,
      width,
      height,
    }, false);
  }

  beginResize(id, sender) {
    const window = this.windows.get(id);
    if (
      this.wayland ||
      !window ||
      window.isDestroyed() ||
      window.webContents !== sender ||
      this.store.getWindowState(id).collapsed
    ) return;
    // 用户开始缩放时退出避让托管, 两种尺寸控制不会互相覆盖.
    this.avoidance.release(window);
    this.cancelAnimation(window);
    this.cancelPendingBounds(id);
    window.setMinimumSize(COLLAPSED_WIDTH, 180);
    this.resizeSessions.set(id, { senderId: sender.id, bounds: window.getBounds() });
  }

  endResize(id, sender) {
    if (this.resizeSessions.get(id)?.senderId !== sender.id) return;
    this.resizeSessions.delete(id);
    this.flushPendingBounds(id);
  }

  handleWindowMove(id) {
    const window = this.windows.get(id);
    if (!window || window.isDestroyed()) return;
    if (
      this.wayland &&
      this.store.getDockState(id) === "inline" &&
      this.activeDockedId === id &&
      !this.animatingWindows.has(window.id)
    ) {
      this.detachDockedNote(id, { restoreBounds: false });
    }
    this.schedulePersistBounds(id);
  }

  setPinned(id, pinned) {
    const window = this.windows.get(id);
    if (window && !window.isDestroyed()) this.applyPinnedLevel(window, Boolean(pinned));
    this.store.updateWindow(id, { pinned: Boolean(pinned) });
    this.broadcastNoteList();
    log.info(pinned ? "便签已置顶" : "便签已取消置顶", { id });
  }

  setNoteArchived(id, archived) {
    const note = this.store.getNote(id);
    if (!note) return null;
    const target = this.shelfHostedNoteId === id ? this.shelfWindow : this.windows.get(id);
    if (target) this.avoidance.release(target);
    if (archived && this.store.getDockState(id) === "shelf") {
      this.store.updateWindow(id, { dockState: "free", open: false });
      if (this.activeDockedId === id) this.activeDockedId = null;
      if (this.shelfHostedNoteId === id) this.shelfHostedNoteId = null;
    } else if (archived && this.store.isDocked(id)) {
      this.detachDockedNote(id, { restoreBounds: true });
    }
    const updated = this.store.setArchived(id, archived);
    this.reconcileDockSurface();
    this.broadcastNoteList();
    this.sendGroupState();
    return updated;
  }

  setNoteLocalOnly(id, localOnly) {
    const updated = this.store.setLocalOnly(id, Boolean(localOnly));
    this.broadcastNoteList();
    return updated;
  }

  applyPinnedLevel(window, pinned) {
    window.setAlwaysOnTop(Boolean(pinned), "floating");
  }

  remove(id) {
    const window = this.windows.get(id);
    if (window) this.avoidance.release(window);
    if (!this.store.deleteNote(id)) return;
    this.draftFocusOwners.delete(id);
    this.cancelPendingBounds(id);
    this.resizeSessions.delete(id);
    this.moveSessions.delete(id);
    if (this.shelfNoteDragSession?.id === id) this.shelfNoteDragSession = null;
    this.transitioningNotes.delete(id);
    window?.destroy();
    this.windows.delete(id);
    if (this.activeDockedId === id) this.activeDockedId = null;
    if (this.shelfHostedNoteId === id) this.shelfHostedNoteId = null;
    this.reconcileDockSurface();
    this.broadcastNoteList();
    this.sendGroupState();
  }

  dockNoteResult(id) {
    const note = this.store.getNote(id);
    if (!note || note.archivedAt !== null) return { note: this.store.getRenderableNote(id), group: this.getGroupState() };
    if (!this.store.isDocked(id)) this.dockNote(id, { animate: this.getDockMode() === "shelf" });
    return { note: this.store.getRenderableNote(id), group: this.getGroupState() };
  }

  undockNoteResult(id) {
    const note = this.store.getNote(id);
    if (!note || note.archivedAt !== null) return { note: this.store.getRenderableNote(id), group: this.getGroupState() };
    if (this.store.isDocked(id)) this.detachDockedNote(id, { restoreBounds: true });
    return { note: this.store.getRenderableNote(id), group: this.getGroupState() };
  }

  dockNote(id, { animate = false, persist = true } = {}) {
    const note = this.store.getNote(id);
    if (!note || note.archivedAt !== null || this.store.isDocked(id)) return false;
    const window = this.windows.get(id);
    if (window) this.avoidance.release(window);
    if (persist) this.persistBounds(id);
    const mode = this.getDockMode();
    this.store.setDockState(id, mode);
    if (this.store.getWindowState(id).collapsed) this.toggleCollapse(id);
    this.cancelHideGroup();
    if (mode === "shelf") {
      const shelf = this.ensureShelfWindow();
      if (animate && shelf && window && !window.isDestroyed()) {
        this.animateNoteIntoShelf(id, window, shelf, !this.shelfExpanded);
      } else {
        this.destroyNoteWindow(id);
      }
    } else {
      if (this.activeDockedId && this.activeDockedId !== id && this.store.isDocked(this.activeDockedId)) {
        this.windows.get(this.activeDockedId)?.hide();
      }
      this.activeDockedId = id;
      if (window && !window.isDestroyed()) this.showNoteWindow(window, { focus: true });
    }
    this.broadcastNoteList();
    this.sendGroupState();
    if (mode === "shelf" && !animate) this.scheduleHideGroup();
    log.info("便签已加入侧边收纳", { id, mode });
    return true;
  }

  detachDockedNote(id, { restoreBounds = true } = {}) {
    const previousMode = this.store.getDockState(id);
    if (previousMode !== "shelf" && previousMode !== "inline") return false;
    let window = this.windows.get(id);
    if (window) this.avoidance.release(window);
    if (this.shelfWindow) this.avoidance.release(this.shelfWindow);
    if (window && !window.isDestroyed()) this.finishNoteTransition(id, window);
    if (this.shelfNoteDragSession?.id === id) this.shelfNoteDragSession = null;
    this.store.setDockState(id, "free");
    if (this.activeDockedId === id) this.activeDockedId = null;
    if (this.shelfHostedNoteId === id) this.shelfHostedNoteId = null;
    if (!window || window.isDestroyed()) {
      const note = this.store.getNote(id);
      if (note) window = this.open(note);
    }
    if (restoreBounds && window && !window.isDestroyed()) this.restoreSavedPosition(id, true);
    else if (window && !window.isDestroyed()) {
      this.showNoteWindow(window, { inactive: true });
      window.moveTop();
    }
    this.reconcileDockSurface();
    this.broadcastNoteList();
    this.sendGroupState();
    if (previousMode === "shelf" && this.store.listDockedNotes("shelf").length > 0) this.scheduleHideGroup();
    log.info("便签已离开侧边收纳", { id, previousMode, restoreBounds });
    return true;
  }

  reconcileDockSurface() {
    const mode = this.getDockMode();
    const dockedIds = this.store.listDockedNotes(mode).map((note) => note.id);
    if (dockedIds.length === 0) {
      this.activeDockedId = null;
      this.destroyShelfWindow();
      return;
    }
    if (mode === "shelf") {
      if (!dockedIds.includes(this.activeDockedId)) this.activeDockedId = null;
      if (!dockedIds.includes(this.shelfHostedNoteId)) this.shelfHostedNoteId = null;
      for (const id of dockedIds) {
        if (this.shelfNoteDragSession?.id !== id) this.destroyNoteWindow(id);
      }
      this.ensureShelfWindow();
      return;
    }

    this.destroyShelfWindow();
    if (!dockedIds.includes(this.activeDockedId)) {
      this.activeDockedId = dockedIds.find((id) => {
        const window = this.windows.get(id);
        return window && !window.isDestroyed();
      }) ?? null;
    }
    for (const id of dockedIds) {
      const window = this.windows.get(id);
      if (!window || window.isDestroyed()) continue;
      if (id === this.activeDockedId) this.showNoteWindow(window, { inactive: true });
      else window.hide();
    }
  }

  destroyShelfWindow() {
    this.cancelHideGroup();
    this.cancelShelfHoverExpansion();
    this.cancelShelfDropExpansion();
    this.shelfExpanded = false;
    this.activeDockedId = null;
    this.shelfHostedNoteId = null;
    this.shelfMoveSession = null;
    const shelf = this.shelfWindow;
    this.shelfWindow = null;
    if (!shelf || shelf.isDestroyed()) return;
    this.cancelAnimation(shelf);
    shelf.destroy();
  }

  ensureShelfWindow() {
    if (this.getDockMode() !== "shelf" || this.store.listDockedNotes("shelf").length === 0) return null;
    if (this.shelfWindow && !this.shelfWindow.isDestroyed()) return this.shelfWindow;
    const display = this.findShelfDisplay();
    const bounds = this.shelfBounds(display, false);
    const size = SHELF_COLLAPSED_SIZE;
    const options = {
      ...bounds,
      minWidth: size,
      minHeight: size,
      frame: false,
      transparent: true,
      show: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      ...FLOATING_WINDOW_OPTIONS,
      backgroundColor: "#00000000",
      webPreferences: rendererPreferences(),
    };
    const shelf = new BrowserWindow(options);
    this.shelfWindow = shelf;
    // 刚出现的侧边架同样不参与当前这轮避让.
    this.avoidance.release(shelf);
    if (process.platform === "darwin") {
      shelf.setVisibleOnAllWorkspaces(true, MACOS_WORKSPACE_OPTIONS);
    }
    this.loadRenderer(shelf, {
      view: "shelf",
      edge: this.store.getShelfPlacement(display.id).edge,
    });
    shelf.webContents.on("did-finish-load", () => {
      if (this.shelfWindow !== shelf || shelf.isDestroyed()) return;
      shelf.webContents.send("notes:list", this.store.listSummaries(true));
      shelf.webContents.send("group:state", this.getGroupState());
      shelf.webContents.send("shelf:expanded", this.shelfExpanded);
      shelf.webContents.send("shelf:placement", this.store.getShelfPlacement(this.findShelfDisplay().id).edge);
      if (this.activeDockedId) this.sendShelfWorkspace();
    });
    shelf.once("ready-to-show", () => {
      if (this.shelfWindow === shelf && !shelf.isDestroyed() && this.store.listDockedNotes("shelf").length > 0) {
        shelf.showInactive();
        this.armShelfHoverExpansion();
      }
    });
    shelf.on("focus", () => this.markActiveWindow(shelf));
    shelf.on("closed", () => {
      this.shelfMoveSession = null;
      this.avoidance.forget(shelf);
      if (this.activeWindow === shelf) this.activeWindow = null;
      if (this.shelfWindow === shelf) this.shelfWindow = null;
    });
    return shelf;
  }

  async setShelfExpanded(expanded) {
    if (this.getDockMode() !== "shelf" || this.store.listDockedNotes("shelf").length === 0) return;
    // 侧边架被避让托管时位置由避让服务接管, 避免两套布局动画互相覆盖.
    if (this.avoidance.isTracking(this.shelfWindow)) return;
    if (!expanded && (this.shelfNoteDragSession || this.moveSessions.size > 0)) return;
    this.cancelHideGroup();
    if (expanded) this.cancelShelfDropExpansion();
    const shelf = this.ensureShelfWindow();
    if (!shelf) return;
    if (!expanded && this.activeDockedId) {
      await this.flushPendingNote(this.activeDockedId);
      this.activeDockedId = null;
      this.sendGroupState();
    }
    const display = this.findShelfDisplay();
    const target = this.shelfBounds(display, expanded);
    this.shelfExpanded = expanded;
    if (expanded) this.cancelShelfHoverExpansion();
    else this.armShelfHoverExpansion();
    shelf.webContents.send("shelf:expanded", expanded);
    shelf.webContents.send("shelf:placement", this.store.getShelfPlacement(display.id).edge);
    if (expanded && this.activeDockedId) this.sendShelfWorkspace(display);
    this.animateBounds(shelf, target, SHELF_ANIMATION_MS);
  }

  armShelfHoverExpansion() {
    if (this.shelfExpanded || this.shelfHoverTimer) return;
    this.shelfHoverStartedAt = null;
    const poll = () => {
      this.shelfHoverTimer = null;
      const shelf = this.shelfWindow;
      if (this.shelfExpanded || !shelf || shelf.isDestroyed()) {
        this.shelfHoverStartedAt = null;
        return;
      }
      const hovered = contains(shelf.getBounds(), screen.getCursorScreenPoint());
      if (hovered && !this.shelfMoveSession && !this.shelfNoteDragSession && this.moveSessions.size === 0) {
        this.shelfHoverStartedAt ??= Date.now();
        if (Date.now() - this.shelfHoverStartedAt >= SHELF_HOVER_EXPAND_DELAY_MS) {
          this.setShelfExpanded(true);
          return;
        }
      } else {
        this.shelfHoverStartedAt = null;
      }
      this.shelfHoverTimer = setTimeout(poll, SHELF_HOVER_POLL_MS);
    };
    this.shelfHoverTimer = setTimeout(poll, SHELF_HOVER_POLL_MS);
  }

  cancelShelfHoverExpansion() {
    clearTimeout(this.shelfHoverTimer);
    this.shelfHoverTimer = null;
    this.shelfHoverStartedAt = null;
  }

  scheduleShelfExpansionAfterDrop() {
    this.cancelShelfDropExpansion();
    if (this.shelfExpanded) return;
    this.shelfDropExpandTimer = setTimeout(() => {
      this.shelfDropExpandTimer = null;
      if (this.getDockMode() !== "shelf" || this.store.listDockedNotes("shelf").length === 0) return;
      this.setShelfExpanded(true);
      this.scheduleHideGroup();
    }, SHELF_HOVER_EXPAND_DELAY_MS);
  }

  cancelShelfDropExpansion() {
    clearTimeout(this.shelfDropExpandTimer);
    this.shelfDropExpandTimer = null;
  }

  beginShelfMove(sender) {
    const shelf = this.shelfWindow;
    if (
      this.getDockMode() !== "shelf" ||
      !shelf ||
      shelf.isDestroyed() ||
      shelf.webContents !== sender ||
      this.store.listDockedNotes("shelf").length === 0
    ) {
      return false;
    }
    this.cancelHideGroup();
    this.cancelAnimation(shelf);
    this.avoidance.release(shelf);
    const display = screen.getDisplayMatching(shelf.getBounds());
    const startBounds = this.shelfBounds(display, this.shelfExpanded);
    shelf.setBounds(startBounds, false);
    this.shelfMoveSession = {
      senderId: sender.id,
      startDisplayId: display.id,
      displayId: display.id,
      startBounds,
      bounds: startBounds,
    };
    return true;
  }

  async beginShelfNoteDrag(id, pointerX, pointerY, sourceBounds, sender) {
    const shelf = this.shelfWindow;
    if (
      this.getDockMode() !== "shelf"
      || !shelf
      || shelf.isDestroyed()
      || shelf.webContents !== sender
      || this.store.getDockState(id) !== "shelf"
      || this.shelfNoteDragSession
    ) return false;

    const note = this.store.getNote(id);
    if (!note) return false;
    const session = {
      id,
      senderId: sender.id,
      pointerX,
      pointerY,
      preparing: true,
      revealing: true,
      releasePending: false,
      overShelf: true,
      dropBounds: null,
    };
    this.shelfNoteDragSession = session;
    if (this.shelfHostedNoteId === id) {
      const flushed = await this.flushPendingNote(id);
      if (!flushed || this.shelfNoteDragSession !== session) {
        if (this.shelfNoteDragSession === session) this.shelfNoteDragSession = null;
        return false;
      }
    }
    let window = this.windows.get(id);
    if (!window || window.isDestroyed()) {
      this.store.updateWindow(id, { open: true });
      window = this.open(note);
      await waitForWindowReady(window);
    }
    if (this.shelfNoteDragSession !== session || window.isDestroyed()) return false;
    this.cancelHideGroup();
    this.cancelAnimation(window);
    window.setFocusable(false);
    const state = this.store.getWindowState(id);
    const width = state.collapsed ? COLLAPSED_WIDTH : state.bounds.width;
    const height = state.collapsed ? COLLAPSED_HEIGHT : state.bounds.height;
    const offsetX = Math.min(80, Math.round(width / 3));
    const offsetY = Math.min(11, Math.round(height / 2));
    Object.assign(session, {
      offsetX,
      offsetY,
      preparing: false,
      revealing: true,
      overShelf: this.shouldDockAtShelf({ x: pointerX, y: pointerY }),
    });
    this.beginNoteTransition(id, window);
    const start = sourceBounds ?? this.shelfNoteTransitionBounds(shelf);
    window.setBounds(start, false);
    this.showNoteWindow(window, { inactive: true });
    window.moveTop();
    this.animateShelfNoteReveal(window, session, start);
    log.info("已从侧边架开始拖动便签", { id });
    return true;
  }

  moveShelfNoteDrag(id, pointerX, pointerY, dropBounds, sender) {
    const session = this.shelfNoteDragSession;
    const window = this.windows.get(id);
    if (
      session?.id !== id
      || session.senderId !== sender.id
      || !window
      || window.isDestroyed()
      || this.store.getDockState(id) !== "shelf"
    ) return false;
    session.pointerX = pointerX;
    session.pointerY = pointerY;
    session.overShelf = this.shouldDockAtShelf({ x: pointerX, y: pointerY }, session.overShelf ? 16 : 0);
    session.dropBounds = session.overShelf ? dropBounds : null;
    if (!session.revealing) window.setBounds(this.shelfNoteDragBounds(session), false);
    return true;
  }

  shelfNoteDragBounds(session) {
    const display = screen.getDisplayNearestPoint({ x: session.pointerX, y: session.pointerY });
    const state = this.store.getWindowState(session.id);
    return this.clampBounds({
      x: Math.round(session.pointerX - session.offsetX),
      y: Math.round(session.pointerY - session.offsetY),
      width: state.collapsed ? COLLAPSED_WIDTH : state.bounds.width,
      height: state.collapsed ? COLLAPSED_HEIGHT : state.bounds.height,
    }, display.workArea);
  }

  animateShelfNoteReveal(window, session, start) {
    const animation = { timer: null };
    const startedAt = performance.now();
    this.animations.set(window.id, animation);
    this.animatingWindows.add(window.id);

    const tick = () => {
      if (window.isDestroyed() || this.animations.get(window.id) !== animation) return;
      const progress = Math.min(1, (performance.now() - startedAt) / SHELF_NOTE_TRANSITION_MS);
      const eased = 1 - Math.pow(1 - progress, 3);
      window.setBounds(interpolateBounds(start, this.shelfNoteDragBounds(session), eased), false);
      if (progress < 1) {
        animation.timer = setTimeout(tick, ANIMATION_FRAME_MS);
        return;
      }
      this.animations.delete(window.id);
      this.animatingWindows.delete(window.id);
      session.revealing = false;
      window.setBounds(this.shelfNoteDragBounds(session), false);
      if (session.releasePending) this.finishShelfNoteDrag(true);
    };

    tick();
  }

  endShelfNoteDrag(id, sender) {
    const session = this.shelfNoteDragSession;
    if (session?.id !== id || session.senderId !== sender.id) return false;
    return this.finishShelfNoteDrag(true);
  }

  finishShelfNoteDrag(detach) {
    const session = this.shelfNoteDragSession;
    if (!session) return false;
    if (detach && session.overShelf) {
      this.shelfNoteDragSession = null;
      const window = this.windows.get(session.id);
      const shelf = this.shelfWindow;
      if (!window || window.isDestroyed() || !shelf || shelf.isDestroyed()) return false;
      if (this.store.getWindowState(session.id).collapsed) this.toggleCollapse(session.id);
      void this.setShelfExpanded(true);
      this.beginNoteTransition(session.id, window);
      const target = this.shelfNoteTransitionBounds(shelf, session.dropBounds);
      this.animateBounds(window, target, SHELF_NOTE_TRANSITION_MS, () => {
        this.finishNoteTransition(session.id, window);
        this.destroyNoteWindow(session.id);
        this.scheduleHideGroup();
      });
      log.info("侧边架便签已拖回收纳区域", { id: session.id });
      return true;
    }
    if (detach && session.revealing) {
      session.releasePending = true;
      return true;
    }
    this.shelfNoteDragSession = null;
    const window = this.windows.get(session.id);
    if (window && !window.isDestroyed()) this.finishNoteTransition(session.id, window);
    if (!detach) {
      this.destroyNoteWindow(session.id);
      return true;
    }
    const detached = this.detachDockedNote(session.id, { restoreBounds: false });
    if (detached) {
      if (window && !window.isDestroyed()) window.setFocusable(true);
      this.persistBounds(session.id);
    }
    log.info("侧边架便签已通过拖动移出", { id: session.id });
    return detached;
  }

  moveShelf(deltaX, deltaY, sender) {
    const shelf = this.shelfWindow;
    const session = this.shelfMoveSession;
    if (
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY) ||
      !shelf ||
      shelf.isDestroyed() ||
      shelf.webContents !== sender ||
      session?.senderId !== sender.id
    ) return false;

    const candidate = {
      x: session.startBounds.x + Math.round(deltaX),
      y: session.startBounds.y + Math.round(deltaY),
      width: session.startBounds.width,
      height: session.startBounds.height,
    };
    const display = screen.getDisplayNearestPoint({
      x: candidate.x + Math.round(candidate.width / 2),
      y: candidate.y + Math.round(candidate.height / 2),
    });
    const area = display.workArea;
    const width = Math.min(candidate.width, area.width);
    const height = Math.min(candidate.height, area.height);
    const target = {
      x: clampValue(candidate.x, area.x, area.x + area.width - width),
      y: clampValue(candidate.y, area.y, area.y + area.height - height),
      width,
      height,
    };
    session.displayId = display.id;
    session.bounds = target;
    shelf.setBounds(target, false);
    if (this.shelfExpanded && this.activeDockedId) this.sendShelfWorkspace(display);
    shelf.webContents.send("shelf:placement", "free");
    return true;
  }

  endShelfMove(sender) {
    if (this.shelfMoveSession?.senderId !== sender.id) return false;
    return this.finishShelfMove(true);
  }

  finishShelfMove(persist) {
    const session = this.shelfMoveSession;
    this.shelfMoveSession = null;
    const shelf = this.shelfWindow;
    if (!session || !shelf || shelf.isDestroyed()) return false;
    const display = screen.getAllDisplays().find((item) => String(item.id) === String(session.displayId))
      ?? screen.getDisplayMatching(session.bounds);
    const area = display.workArea;
    const leftGap = session.bounds.x - area.x;
    const rightGap = area.x + area.width - session.bounds.x - session.bounds.width;
    const nearestEdgeGap = Math.min(leftGap, rightGap);
    const edge = nearestEdgeGap <= SHELF_EDGE_SNAP_DISTANCE
      ? leftGap <= rightGap ? "left" : "right"
      : "free";
    const placement = {
      x: edge === "left" ? 0 : edge === "right" ? 1 : clampValue(
        (session.bounds.x + session.bounds.width / 2 - area.x) / area.width,
        0,
        1,
      ),
      y: clampValue(
        (session.bounds.y + session.bounds.height / 2 - area.y) / area.height,
        0,
        1,
      ),
      edge,
    };
    this.store.setShelfPlacement(display.id, placement, persist);
    shelf.webContents.send("shelf:placement", edge);
    const target = this.shelfBounds(display, this.shelfExpanded);
    this.animateBounds(shelf, target, SHELF_ANIMATION_MS);
    if (this.shelfExpanded && this.activeDockedId) this.sendShelfWorkspace(display);
    if (String(session.startDisplayId) !== String(display.id)) {
      log.info("侧边架已移动到显示器", { displayId: display.id });
    }
    log.info("侧边架位置已更新", { displayId: display.id, edge });
    return true;
  }

  revealGroup() {
    this.cancelHideGroup();
    if (this.getDockMode() === "shelf") this.setShelfExpanded(true);
  }

  cancelHideGroup() {
    clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  handleBrowserWindowBlur(blurredWindow) {
    const blurredDraftIds = new Set(
      [...this.windows.entries()]
        .filter(([id, window]) => window === blurredWindow && this.store.isDraft(id))
        .map(([id]) => id),
    );
    for (const [id, owner] of this.draftFocusOwners) {
      if (owner === blurredWindow && this.store.isDraft(id)) blurredDraftIds.add(id);
    }
    for (const id of blurredDraftIds) void this.discardDraftAfterBlur(id);
    if (process.platform !== "darwin") this.scheduleAppBlurHide(blurredWindow);
  }

  handleApplicationBlur() {
    // 切换到其他应用: 任何便签都不再是编辑中.
    this.clearEditingWindow(null, "app-blur");
    this.scheduleAppBlurHide();
  }

  scheduleAppBlurHide(blurredWindow = null) {
    if (this.getDockMode() !== "shelf" || this.store.listDockedNotes("shelf").length === 0) return;
    if (blurredWindow && blurredWindow !== this.shelfWindow) return;
    this.cancelAppBlurHide();
    this.appBlurTimer = setTimeout(() => {
      this.appBlurTimer = null;
      if (this.isAppActive() || BrowserWindow.getFocusedWindow()) return;
      if (this.shelfNoteDragSession || this.moveSessions.size > 0) return;
      if (!this.shelfExpanded) return;
      this.cancelHideGroup();
      void this.hideGroupNow();
      log.info("切换到其他应用后已收回侧边栏");
    }, SHELF_HIDE_DELAY_MS);
  }

  async discardDraftAfterBlur(id) {
    if (this.discardingDrafts.has(id)) return;
    this.discardingDrafts.add(id);
    try {
      const flushed = await this.flushPendingNote(id);
      if (!flushed || !this.store.isDraft(id)) return;
      this.remove(id);
    } finally {
      this.discardingDrafts.delete(id);
    }
  }

  cancelAppBlurHide() {
    clearTimeout(this.appBlurTimer);
    this.appBlurTimer = null;
  }

  scheduleHideGroup() {
    if (this.getDockMode() !== "shelf" || this.store.listDockedNotes("shelf").length === 0) return;
    this.cancelHideGroup();
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (this.store.listDockedNotes("shelf").length === 0) {
        this.destroyShelfWindow();
        return;
      }
      const cursor = screen.getCursorScreenPoint();
      const visibleWindows = [this.shelfWindow].filter(Boolean);
      const hovered = visibleWindows.some((window) => !window.isDestroyed() && contains(window.getBounds(), cursor));
      if (hovered) return;
      if (this.shelfNoteDragSession || this.moveSessions.size > 0) {
        this.scheduleHideGroup();
        return;
      }
      void this.hideGroupNow();
    }, SHELF_HIDE_DELAY_MS);
  }

  async hideGroupNow() {
    await this.setShelfExpanded(false);
  }

  async activateDockedNote(id, { initialFocus = "editor" } = {}) {
    const mode = this.getDockMode();
    if (this.store.getDockState(id) !== mode) return;
    this.draftFocusOwners.delete(id);
    this.cancelHideGroup();
    if (mode === "inline") {
      let window = this.windows.get(id);
      if (!window || window.isDestroyed()) {
        const note = this.store.getNote(id);
        if (!note) return;
        this.store.updateWindow(id, { open: true });
        window = this.open(note);
        window.once("ready-to-show", () => void this.activateDockedNote(id));
        this.broadcastNoteList();
        return this.store.getRenderableNote(id);
      }
      if (this.transitioningNotes.has(id)) this.finishNoteTransition(id, window);
      if (this.activeDockedId && this.activeDockedId !== id && this.store.isDocked(this.activeDockedId)) {
        this.windows.get(this.activeDockedId)?.hide();
      }
      this.activeDockedId = id;
      this.showNoteWindow(window, { focus: true });
      this.sendGroupState();
      return this.store.getRenderableNote(id);
    }

    if (this.shelfHostedNoteId && this.shelfHostedNoteId !== id) {
      const flushed = await this.flushPendingNote(this.shelfHostedNoteId);
      if (!flushed) {
        log.warn("切换侧边便签前保存失败", { id: this.shelfHostedNoteId, nextId: id });
        return null;
      }
    }
    this.destroyNoteWindow(id);
    this.activeDockedId = id;
    this.shelfHostedNoteId = id;
    this.sendGroupState();
    await this.setShelfExpanded(true);
    const shelf = this.ensureShelfWindow();
    if (!shelf) return null;
    shelf.show();
    this.focusForEditing(shelf);
    setImmediate(() => {
      if (!shelf.isDestroyed() && this.activeDockedId === id) {
        shelf.webContents.send("app:command", initialFocus === "title" ? "focus-title" : "focus-editor");
      }
    });
    return this.store.getRenderableNote(id);
  }

  async closeDockedNote(id) {
    if (this.store.getDockState(id) !== "shelf") return false;
    if (this.shelfHostedNoteId === id && this.shelfWindow) this.avoidance.release(this.shelfWindow);
    if (this.shelfHostedNoteId === id) await this.flushPendingNote(id);
    if (this.store.isDraft(id)) {
      this.remove(id);
      return true;
    }
    this.cancelPendingBounds(id);
    this.moveSessions.delete(id);
    if (this.shelfNoteDragSession?.id === id) this.finishShelfNoteDrag(false);
    this.store.updateWindow(id, { dockState: "free", open: false });
    if (this.activeDockedId === id) this.activeDockedId = null;
    if (this.shelfHostedNoteId === id) this.shelfHostedNoteId = null;
    this.destroyNoteWindow(id);
    this.reconcileDockSurface();
    this.broadcastNoteList();
    this.sendGroupState();
    log.info("已关闭侧边栏便签", { id });
    return true;
  }

  reconcileRemoteState() {
    const activeIds = new Set(this.store.state.notes.map((note) => note.id));
    for (const [id, window] of this.windows) {
      if (!activeIds.has(id) || !this.store.getWindowState(id).open) {
        window.destroy();
        this.windows.delete(id);
        if (this.activeDockedId === id) this.activeDockedId = null;
      }
    }
    for (const note of this.store.state.notes) {
      if (note.archivedAt !== null && this.store.getDockState(note.id) !== "free") {
        if (this.store.getDockState(note.id) === "shelf") {
          this.store.updateWindow(note.id, { dockState: "free", open: false });
          if (this.activeDockedId === note.id) this.activeDockedId = null;
          if (this.shelfHostedNoteId === note.id) this.shelfHostedNoteId = null;
        } else {
          this.detachDockedNote(note.id, { restoreBounds: true });
        }
      }
      const state = this.store.getWindowState(note.id);
      if (!state.open) continue;
      if (this.store.getDockState(note.id) === "shelf") {
        this.destroyNoteWindow(note.id);
        if (this.shelfHostedNoteId === note.id && this.shelfWindow && !this.shelfWindow.isDestroyed()) {
          this.shelfWindow.webContents.send("note:remote", this.store.getRenderableNote(note.id));
        }
        continue;
      }
      const window = this.windows.get(note.id);
      if (!window || window.isDestroyed()) {
        this.open(note);
        continue;
      }
      this.applyPinnedLevel(window, state.pinned);
      window.webContents.send("note:remote", this.store.getRenderableNote(note.id));
      if (this.store.isDocked(note.id) && note.id !== this.activeDockedId) window.hide();
      else if (!this.store.isDocked(note.id) && !window.isVisible()) this.showNoteWindow(window, { inactive: true });
    }
    this.reconcileDockSurface();
    this.broadcastNoteList();
    this.sendGroupState();
  }

  restoreSavedPositions() {
    for (const id of this.windows.keys()) {
      if (!this.store.isDocked(id)) this.restoreSavedPosition(id);
    }
  }

  restoreSavedPosition(id, focus = false) {
    const window = this.windows.get(id);
    if (!window || window.isDestroyed() || this.store.isDocked(id)) return;
    const state = this.store.getWindowState(id);
    const display = this.findDisplay(state);
    const bounds = this.clampBounds(state.bounds, display.workArea);
    const target = state.collapsed
      ? { ...bounds, x: bounds.x + bounds.width - COLLAPSED_WIDTH, width: COLLAPSED_WIDTH, height: COLLAPSED_HEIGHT }
      : bounds;
    syncCollapsedShape(window, state.collapsed);
    window.setMinimumSize(COLLAPSED_WIDTH, state.collapsed ? COLLAPSED_HEIGHT : 180);
    window.setResizable(this.wayland && !state.collapsed);
    this.applyPinnedLevel(window, state.pinned);
    this.showNoteWindow(window, { focus });
    this.animateBounds(window, target);
  }

  showNoteWindow(window, { focus = false, inactive = false } = {}) {
    if (!window || window.isDestroyed()) return false;
    if (inactive) window.showInactive();
    else window.show();
    if (focus) this.focusForEditing(window);
    return true;
  }

  destroyNoteWindow(id) {
    const window = this.windows.get(id);
    if (!window || window.isDestroyed()) {
      this.windows.delete(id);
      return;
    }
    this.cancelAnimation(window);
    this.cancelPendingBounds(id);
    this.windows.delete(id);
    window.destroy();
  }

  constrainAllWindows() {
    // 显示器变化会重排所有窗口, 先结束避让, 避免两套位置来源互相覆盖.
    this.avoidance.dispose();
    this.restoreSavedPositions();
    if (this.getDockMode() === "shelf" && this.store.listDockedNotes("shelf").length > 0) {
      this.setShelfExpanded(this.shelfExpanded);
    } else {
      this.reconcileDockSurface();
    }
  }

  persistBounds(id) {
    if (this.store.isDocked(id)) return;
    const window = this.windows.get(id);
    if (!window || window.isDestroyed()) return;
    // 避让期间的临时位置不写回配置, 保证恢复后的位置与避让前完全一致.
    if (this.avoidance.isTracking(window)) return;
    if (this.animatingWindows.has(window.id)) return;
    const state = this.store.getWindowState(id);
    const bounds = window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    this.store.updateWindow(id, {
      displayId: display.id,
      scaleFactor: display.scaleFactor,
      bounds: state.collapsed
        ? { ...state.bounds, x: bounds.x + bounds.width - state.bounds.width, y: bounds.y }
        : bounds,
    });
  }

  schedulePersistBounds(id) {
    if (this.store.isDocked(id) || this.resizeSessions.has(id) || this.transitioningNotes.has(id)) return;
    clearTimeout(this.boundsSaveTimers.get(id));
    this.boundsSaveTimers.set(id, setTimeout(() => {
      this.boundsSaveTimers.delete(id);
      this.persistBounds(id);
    }, WINDOW_STATE_SAVE_DELAY_MS));
  }

  flushPendingBounds(id) {
    this.cancelPendingBounds(id);
    this.persistBounds(id);
  }

  cancelPendingBounds(id) {
    clearTimeout(this.boundsSaveTimers.get(id));
    this.boundsSaveTimers.delete(id);
  }

  animateBounds(window, target, duration = WINDOW_ANIMATION_MS, onComplete) {
    if (!window || window.isDestroyed()) return;
    this.cancelAnimation(window);
    const start = window.getBounds();
    if (sameBounds(start, target)) {
      window.setBounds(target, false);
      onComplete?.();
      return;
    }

    const animation = { timer: null };
    const startedAt = performance.now();
    this.animations.set(window.id, animation);
    this.animatingWindows.add(window.id);

    const tick = () => {
      if (window.isDestroyed() || this.animations.get(window.id) !== animation) return;
      const progress = Math.min(1, (performance.now() - startedAt) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      window.setBounds(interpolateBounds(start, target, eased), false);
      if (progress < 1) {
        animation.timer = setTimeout(tick, ANIMATION_FRAME_MS);
        return;
      }
      this.animations.delete(window.id);
      this.animatingWindows.delete(window.id);
      onComplete?.();
    };

    tick();
  }

  cancelAnimation(window) {
    const animation = this.animations.get(window.id);
    if (animation?.timer) clearTimeout(animation.timer);
    this.animations.delete(window.id);
    this.animatingWindows.delete(window.id);
  }

  findDisplay(state) {
    const displays = screen.getAllDisplays();
    const saved = displays.find((display) => String(display.id) === String(state.displayId));
    if (saved) return saved;
    const bounds = state.bounds;
    if (Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) return screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
    return screen.getPrimaryDisplay();
  }

  findShelfDisplay() {
    const displays = screen.getAllDisplays();
    const savedId = this.store.state.shelf.displayId;
    const saved = displays.find((display) => String(display.id) === String(savedId));
    if (saved) return saved;
    const fallback = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    this.store.setShelfPlacement(fallback.id, this.store.getShelfPlacement(fallback.id));
    if (savedId !== null) log.info("侧边架显示器已恢复", { displayId: fallback.id });
    return fallback;
  }

  shelfBounds(display, expanded) {
    const listBounds = this.shelfListBounds(display, expanded);
    if (!expanded || !this.activeDockedId || this.store.getDockState(this.activeDockedId) !== "shelf") return listBounds;
    return this.shelfWorkspaceLayout(display, listBounds).bounds;
  }

  shelfListBounds(display, expanded) {
    const area = display.workArea;
    const width = Math.min(expanded ? SHELF_EXPANDED_WIDTH : SHELF_COLLAPSED_SIZE, area.width);
    const desiredHeight = expanded ? this.shelfExpandedHeight(area) : SHELF_COLLAPSED_SIZE;
    const height = Math.min(desiredHeight, area.height);
    const placement = this.store.getShelfPlacement(display.id);
    const centerX = area.x + placement.x * area.width;
    const centerY = area.y + placement.y * area.height;
    return {
      x: placement.edge === "right"
        ? Math.max(area.x, area.x + area.width - width - (expanded ? SHELF_MARGIN : 0))
        : placement.edge === "left"
          ? Math.min(area.x + area.width - width, area.x + (expanded ? SHELF_MARGIN : 0))
          : clampValue(Math.round(centerX - width / 2), area.x, area.x + area.width - width),
      y: clampValue(Math.round(centerY - height / 2), area.y, area.y + area.height - height),
      width,
      height,
    };
  }

  shelfWorkspaceLayout(display, listBounds = this.shelfListBounds(display, true)) {
    const state = this.store.getWindowState(this.activeDockedId);
    const placement = this.store.getShelfPlacement(display.id);
    return shelfWorkspaceLayout({
      area: display.workArea,
      listBounds,
      edge: placement.edge,
      noteBounds: state.bounds,
      collapsed: state.collapsed,
    });
  }

  sendShelfWorkspace(display = this.findShelfDisplay()) {
    const shelf = this.shelfWindow;
    if (!shelf || shelf.isDestroyed() || !this.activeDockedId) return;
    shelf.webContents.send("shelf:workspace", this.shelfWorkspaceLayout(display).metrics);
  }

  clampBounds(bounds, area) {
    const width = Math.min(bounds.width ?? 253, area.width);
    const height = Math.min(bounds.height ?? 220, area.height);
    const defaultX = area.x + area.width - width - 48;
    const defaultY = area.y + 48;
    return {
      x: Math.max(area.x, Math.min(bounds.x ?? defaultX, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y ?? defaultY, area.y + area.height - COLLAPSED_HEIGHT)),
      width,
      height,
    };
  }

  sendGroupState() {
    this.broadcast("group:state", this.getGroupState());
  }

  broadcastNoteList() {
    const notes = this.store.listSummaries();
    const notesWithDrafts = this.store.listSummaries(true);
    for (const window of [...this.windows.values(), this.shelfWindow]) {
      if (window && !window.isDestroyed()) window.webContents.send("notes:list", notesWithDrafts);
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("notes:list", notes);
    }
    if (this.shelfExpanded && this.store.listDockedNotes("shelf").length > 0) this.setShelfExpanded(true);
  }

  shelfExpandedHeight(area) {
    const desired = 42 + this.store.listDockedNotes("shelf").length * 32;
    return Math.min(area.height - SHELF_MARGIN * 2, Math.max(110, Math.min(360, desired)));
  }

  broadcast(channel, payload) {
    const targets = [...this.windows.values(), this.shelfWindow, this.mainWindow];
    for (const window of targets) {
      if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
    }
  }

  loadRenderer(window, query) {
    loadRenderer(window, query);
  }
}

function sameBounds(left, right) {
  return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function interpolateBounds(start, target, progress) {
  return {
    x: Math.round(start.x + (target.x - start.x) * progress),
    y: Math.round(start.y + (target.y - start.y) * progress),
    width: Math.round(start.width + (target.width - start.width) * progress),
    height: Math.round(start.height + (target.height - start.height) * progress),
  };
}

function waitForWindowReady(window) {
  if (window.isDestroyed() || !window.webContents.isLoadingMainFrame()) return Promise.resolve();
  return new Promise((resolve) => window.webContents.once("did-finish-load", resolve));
}

function isWaylandSession() {
  return process.platform === "linux" && (Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE?.toLowerCase() === "wayland");
}

function contains(bounds, point) {
  return point.x >= bounds.x && point.x <= bounds.x + bounds.width && point.y >= bounds.y && point.y <= bounds.y + bounds.height;
}

function clampValue(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
