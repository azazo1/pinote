import { PanelRightClose, PanelRightOpen, Pin, X } from "lucide-react";
import { useRef, type PointerEvent } from "react";
import { shouldStartShelfDrag } from "../lib/shelf-drag";
import { isTitleDrag, type TitleClickHandler } from "../lib/use-window-fold";
import type { WindowBounds } from "../types";
import { IconButton } from "./IconButton";

interface TitleBarProps {
  noteId: string;
  title: string;
  pinned: boolean;
  docked: boolean;
  archived: boolean;
  onToggleDock: () => void;
  onTogglePinned: () => void;
  onClose: () => void;
  onCollapse: () => void;
  onTitleClick?: TitleClickHandler;
  nativeDrag?: boolean;
  embedded?: boolean;
  onEmbeddedDragStart?: (screenX: number, screenY: number, sourceBounds: WindowBounds) => void;
  onEmbeddedDragMove?: (screenX: number, screenY: number) => void;
  onEmbeddedDragEnd?: () => void;
}

export function TitleBar(props: TitleBarProps) {
  const lastGestureWasDrag = useRef(false);
  const moveFrame = useRef<number | null>(null);
  const pendingMove = useRef<{ x: number; y: number; pointerX: number; pointerY: number } | null>(null);
  const drag = useRef<{
    pointerId: number;
    pointerX: number;
    pointerY: number;
    windowX: number;
    windowY: number;
    moved: boolean;
    sourceBounds: WindowBounds | null;
  } | null>(null);

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    if (props.nativeDrag || event.button !== 0 || !event.isPrimary) return;
    if (props.embedded && !props.onEmbeddedDragStart) return;
    const noteBounds = event.currentTarget.closest<HTMLElement>(".note-shell")?.getBoundingClientRect();
    if (props.embedded && !noteBounds) return;
    drag.current = {
      pointerId: event.pointerId,
      pointerX: event.screenX,
      pointerY: event.screenY,
      windowX: window.screenX,
      windowY: window.screenY,
      moved: false,
      sourceBounds: props.embedded && noteBounds ? {
        x: Math.round(window.screenX + noteBounds.left),
        y: Math.round(window.screenY + noteBounds.top),
        width: Math.round(noteBounds.width),
        height: Math.round(noteBounds.height),
      } : null,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const current = drag.current;
    if (props.nativeDrag || !current || current.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0) {
      finishPointerDrag(event);
      return;
    }
    const dx = event.screenX - current.pointerX;
    const dy = event.screenY - current.pointerY;
    if (!current.moved) {
      const shouldStart = props.embedded ? shouldStartShelfDrag(dx, dy)
        : props.onTitleClick ? isTitleDrag(dx, dy) : Math.abs(dx) + Math.abs(dy) > 4;
      if (!shouldStart) return;
      current.moved = true;
      if (!props.embedded) window.noteAPI.beginWindowMove(props.noteId);
      else if (current.sourceBounds) {
        props.onEmbeddedDragStart?.(event.screenX, event.screenY, current.sourceBounds);
      }
    }
    if (props.embedded) {
      event.preventDefault();
      props.onEmbeddedDragMove?.(event.screenX, event.screenY);
    } else {
      pendingMove.current = {
        x: current.windowX + dx,
        y: current.windowY + dy,
        pointerX: event.screenX,
        pointerY: event.screenY,
      };
      if (moveFrame.current === null) {
        moveFrame.current = window.requestAnimationFrame(flushMove);
      }
    }
  }

  function flushMove() {
    if (moveFrame.current !== null) {
      window.cancelAnimationFrame(moveFrame.current);
      moveFrame.current = null;
    }
    const next = pendingMove.current;
    pendingMove.current = null;
    if (next) {
      window.noteAPI.moveWindow(props.noteId, next.x, next.y, next.pointerX, next.pointerY);
    }
  }

  function finishPointerDrag(event: PointerEvent<HTMLElement>) {
    const current = drag.current;
    if (props.nativeDrag || !current || current.pointerId !== event.pointerId) return;
    if (!props.embedded && current.moved) flushMove();
    lastGestureWasDrag.current = current.moved || (props.onTitleClick !== undefined
      && isTitleDrag(event.screenX - current.pointerX, event.screenY - current.pointerY));
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!current.moved) return;
    if (props.embedded) props.onEmbeddedDragEnd?.();
    else window.noteAPI.endWindowMove(props.noteId);
  }

  return (
    <header
      className={`title-bar${props.nativeDrag ? " uses-native-drag" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishPointerDrag}
      onPointerCancel={finishPointerDrag}
      onLostPointerCapture={finishPointerDrag}
      onClick={(event) => props.onTitleClick?.(event, lastGestureWasDrag.current)}
      onDoubleClick={(event) => {
        if (props.onTitleClick) return props.onTitleClick(event, lastGestureWasDrag.current);
        const target = event.target;
        if (!lastGestureWasDrag.current && !(target instanceof Element && target.closest("button, input, textarea"))) {
          props.onCollapse();
        }
      }}
    >
      <span className="collapsed-title">{props.title || "无标题"}</span>
      <div className="window-actions">
        {!props.archived && (
          <IconButton
            icon={props.docked ? PanelRightOpen : PanelRightClose}
            label={props.docked ? "移出侧边" : "收纳到侧边"}
            active={props.docked}
            onClick={props.onToggleDock}
          />
        )}
        <IconButton icon={Pin} label="置顶" active={props.pinned} onClick={props.onTogglePinned} />
        <IconButton icon={X} label="关闭便签" onClick={props.onClose} />
      </div>
    </header>
  );
}
