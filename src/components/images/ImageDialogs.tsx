import { ArrowUpRight, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ImageLocation, LibraryAction } from "../../types";
import { bytes, locations, remaining, scopes, total, type LibraryItem } from "./inventory";
import { ImagePreview } from "./ImagePreview";

function Modal({ title, close, busy, children }: {
  title: string; close: () => void; busy?: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className="library-dialog" ref={ref} aria-label={title}
    onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <header><strong>{title}</strong>
      <button type="button" className="main-icon-button" aria-label="关闭" onClick={close} disabled={busy}><X size={16} /></button>
    </header>
    {children}
  </dialog>;
}

export function ImageDetails({ item, close, action, remove }: {
  item: LibraryItem; close: () => void; action: (action: LibraryAction) => Promise<void>; remove: () => void;
}) {
  const [error, setError] = useState("");
  const run = (command: LibraryAction) => {
    setError("");
    void action(command).catch(() => setError("图片操作失败, 请刷新后重试"));
  };
  return <Modal title={`图片详情 / ${bytes(item.size)}`} close={close}>
    <div className="library-dialog-body library-detail">
      <button className="library-enlarge" disabled={!item.size} onClick={() => run("open")} title="用默认应用打开">
        <ImagePreview item={item} full />
      </button>
      <div className="library-info">
        <div className="library-filename" title={item.name}>{item.name}</div>
        {scopes.map((scope) => {
          const copy = item[scope];
          if (!copy) return null;
          return <div key={scope}>{locations[scope]}: {copy.size ? bytes(copy.size) : copy.expired ? "已过期" : "缺失"}
            {!!copy.time && <div>{scope === "local" ? "导入" : "上传"}: {new Date(copy.time).toLocaleString("zh-CN")}</div>}
            {!!copy.size && !copy.notes.length && <div>{remaining(copy.due)}</div>}
          </div>;
        })}
        <strong>关联便签 ({item.notes.length})</strong>
        {item.notes.map(({ id, title }) => <button key={id} className="library-note" onClick={async () => {
          try {
            if (!await window.noteAPI.openNote(id)) setError("便签尚未同步到本机");
          } catch { setError("无法打开便签"); }
        }}><span>{title || "无标题便签"}</span><ArrowUpRight size={14} /></button>)}
      </div>
    </div>
    {error && <div role="alert">{error}</div>}
    <footer>
      <button className="library-danger" onClick={remove} disabled={!item.size}>删除...</button>
      <span className="library-spacer" />
      {!item.local?.size && !!item.cloud?.size && <button onClick={() => run("restore")}>恢复到本机</button>}
      <button onClick={() => run("reference")}>复制引用</button>
      <button disabled={!item.size} onClick={() => run("copy")}>复制图片</button>
      <button disabled={!item.size} onClick={() => run("save")}>另存为...</button>
    </footer>
  </Modal>;
}

export function ConfirmRemoval({ items, initial, close, confirm }: {
  items: LibraryItem[]; initial: ImageLocation | "all"; close: () => void;
  confirm: (targets: ImageLocation[]) => Promise<void>;
}) {
  const available = scopes.filter((scope) => total(items, scope) > 0);
  const [targets, setTargets] = useState<ImageLocation[]>(() => {
    if (initial !== "all") return [initial];
    // 有引用时优先保留云端副本, 只有明确选择云端才执行不可恢复的删除.
    if (available.includes("local") && items.some((item) => item.notes.length)) return ["local"];
    return available;
  });
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const selected = items.filter((item) => targets.some((scope) => item[scope]?.size));
  const affected = new Map(selected.flatMap((item) => item.notes.map(({ id, title }) => [id, title] as const)));
  const forced = affected.size > 0;
  const cloudForced = targets.includes("cloud") && selected.some((item) => item.cloud?.size && item.cloud.notes.length);
  return <Modal title={`删除 ${selected.length} 张图片?`} close={close} busy={busy}>
    <div className="library-dialog-body">
      <div className="library-targets">删除范围
        {available.map((scope) => <label key={scope}><input type="checkbox" value={scope}
          disabled={busy} checked={targets.includes(scope)} onChange={(event) => {
            setForce(false);
            setTargets(event.target.checked ? [...targets, scope] : targets.filter((value) => value !== scope));
          }} />{locations[scope]} {bytes(total(items, scope))}</label>)}
      </div>
      <p>立即删除所选副本, 不再等待 7 天. 此操作无法撤销.</p>
      {forced && <div className="library-warning">
        <strong>涉及 {affected.size} 张便签, 正文会保留图片引用.</strong>
        <ul>{[...affected].map(([id, title]) => <li key={id}>{title || "无标题便签"}</li>)}</ul>
        {targets.includes("local") && <p>本机将显示占位图. 云端仍有副本时可右键重新下载.</p>}
        {cloudForced && <p>云端仍被引用的图片将永久过期, 相同内容不能重新上传. 其他设备的本地副本不受影响.</p>}
        <label><input type="checkbox" className="library-force" disabled={busy} checked={force}
          onChange={(event) => setForce(event.target.checked)} />仍要强制删除被引用的图片</label>
      </div>}
    </div>
    <footer>
      <button onClick={close} disabled={busy}>取消</button>
      <button className="library-confirm" disabled={busy || !selected.length || (forced && !force)}
        onClick={() => { setBusy(true); void confirm(targets); }}>{busy ? "正在删除..." : forced ? "强制删除" : "确认删除"}</button>
    </footer>
  </Modal>;
}
