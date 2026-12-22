import { ImageOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { LibraryItem } from "./inventory";

// 快速滚动时只处理仍在视口附近的任务, 避免同时解码大批附件.
const queue = new Set<() => Promise<void>>();
let active = 0;
function pump() {
  while (active < 4 && queue.size) {
    const next = queue.values().next().value!;
    queue.delete(next);
    active++;
    void next().finally(() => { active--; pump(); });
  }
}

export function ImagePreview({ item, full = false }: { item: LibraryItem; full?: boolean }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState("");
  const { name, size } = item;
  const revision = item.local?.size ? undefined : item.revision;
  useEffect(() => {
    setFailed(false);
    setUrl("");
    if (!size) return;
    let disposed = false;
    let blob = "";
    let loading = false;
    const load = async () => {
      loading = true;
      try {
        const data = await window.noteAPI.libraryAction(name, full ? "preview" : "thumbnail", revision);
        if (disposed) return;
        blob = URL.createObjectURL(new Blob([data], { type: "image/webp" }));
        setUrl(blob);
      } catch {
        if (!disposed) setFailed(true);
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (disposed || loading) return;
      if (entry.isIntersecting) { queue.add(load); pump(); }
      else queue.delete(load);
    }, { rootMargin: "120px" });
    if (full) void load();
    else observer.observe(frame.current!);
    return () => {
      disposed = true;
      observer.disconnect();
      queue.delete(load);
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [name, size, full, revision]);

  return <span className="library-preview" ref={frame}>
    {failed || !size ? <><ImageOff size={22} />{full && (failed ? "无法预览, 请刷新后重试" : "没有可用副本")}</>
      : url ? <img src={url} alt={item.notes[0]?.title || `图片 ${name.slice(0, 8)}`}
        onError={() => setFailed(true)} onLoad={({ currentTarget }) => {
          if (full) setDimensions(`${currentTarget.naturalWidth} x ${currentTarget.naturalHeight} px`);
        }} /> : full ? "加载中..." : null}
    {full && dimensions && <small>{dimensions}</small>}
  </span>;
}
