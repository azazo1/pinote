import { useCallback, useLayoutEffect, useRef } from "react";

// 右上角固定, 只改变可见区域, 不缩放文字, 也不逐帧重排编辑器.
const open = "inset(0 0 0 0 round 8px)";
const folded = "inset(0 0 max(0px, 100% - 22px) max(0px, 100% - 253px) round 11px)";

function animateFold(shell: HTMLElement, closing: boolean) {
  return shell.animate({ clipPath: closing ? [open, folded] : [folded, open] }, {
    duration: 150,
    easing: "cubic-bezier(0.2, 0.7, 0.2, 1)",
    fill: closing ? "forwards" : "none",
  });
}

export function useWindowFold(noteId: string, enabled: boolean, collapsed: boolean) {
  const shell = useRef<HTMLElement>(null);
  const closing = useRef<Animation | null>(null);
  const state = useRef({ enabled, collapsed });

  useLayoutEffect(() => {
    const expanding = enabled && state.current.collapsed && !collapsed;
    state.current = { enabled, collapsed };
    const opening = expanding && shell.current && !matchMedia("(prefers-reduced-motion: reduce)").matches
      ? animateFold(shell.current, false) : null;
    return () => {
      opening?.cancel();
      closing.current?.cancel();
      closing.current = null;
    };
  }, [noteId, enabled, collapsed]);

  const toggleCollapse = useCallback(() => {
    const element = shell.current;
    if (!state.current.enabled || state.current.collapsed || !element || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      void window.noteAPI.toggleCollapse(noteId);
      return;
    }
    if (closing.current) {
      closing.current.cancel();
      closing.current = null;
      return;
    }
    const animation = animateFold(element, true);
    closing.current = animation;
    animation.onfinish = () => {
      if (closing.current === animation) void window.noteAPI.toggleCollapse(noteId);
    };
  }, [noteId]);
  return { shell, toggleCollapse };
}
