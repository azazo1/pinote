// 窗口管理器拥有操作状态; 此处只将当前状态转成避让资格, 不保存排除名单.
export function collectAvoidanceTargets({
  windows, shelfWindow, focusState, moveSessions, resizeSessions,
  transitioningNotes, animatingWindows, shelfMoveSession, shelfNoteDragSession,
}) {
  const editing = focusState.getEditing();
  const targets = [];
  for (const [key, window] of windows) {
    const blocked = unavailableReason(window)
      || (moveSessions.has(key) ? "moving" : null)
      || (resizeSessions.has(key) ? "resizing" : null)
      || (transitioningNotes.has(key) || shelfNoteDragSession?.id === key ? "transition" : null)
      || (animatingWindows.has(window.id) ? "animation" : null)
      || (window === editing ? "editing" : null);
    targets.push({ key, window, blocked });
  }
  if (shelfWindow) {
    const blocked = unavailableReason(shelfWindow)
      || (shelfMoveSession || shelfNoteDragSession ? "moving" : null)
      || (animatingWindows.has(shelfWindow.id) ? "animation" : null)
      || (shelfWindow === editing ? "editing" : null);
    targets.push({ key: "shelf", window: shelfWindow, blocked });
  }
  return targets;
}

function unavailableReason(window) {
  if (window.isDestroyed()) return "closed";
  return window.isVisible() ? null : "hidden";
}
