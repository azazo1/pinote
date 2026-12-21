import { useCallback, useLayoutEffect, useRef, type MouseEvent } from "react";

export type TitleClickHandler = (event: MouseEvent<HTMLElement>, dragged: boolean) => void;

// 标题条和顶边共用移动容差, 斜向抖动不应比横向抖动更容易触发拖动.
export function isTitleDrag(dx: number, dy: number) {
  return Math.hypot(dx, dy) > 4;
}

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
  const lastClick = useRef<{ x: number; y: number; time: number } | null>(null);

  useLayoutEffect(() => {
    const expanding = enabled && state.current.collapsed && !collapsed;
    state.current = { enabled, collapsed };
    lastClick.current = null;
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

  // 顶边和标题条是不同元素. 两击跨过分界线时, Chromium 可能只发出两次单击.
  function onTitleClick(event: MouseEvent<HTMLElement>, dragged: boolean) {
    const previous = lastClick.current;
    lastClick.current = null;
    if (dragged || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button, input, textarea")) return;
    if (event.type === "dblclick") {
      toggleCollapse();
      return;
    }
    // 原生双击由随后到达的 dblclick 处理, 不能在第二次 click 时再切换一次.
    if (event.detail !== 1) return;
    const { screenX: x, screenY: y, timeStamp: time } = event;
    if (previous && time - previous.time <= 400 && Math.hypot(x - previous.x, y - previous.y) <= 5) {
      toggleCollapse();
    } else {
      lastClick.current = { x, y, time };
    }
  }

  return { shell, toggleCollapse, onTitleClick: enabled ? onTitleClick : undefined };
}
