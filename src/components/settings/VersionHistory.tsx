import { useState } from "react";
import { History } from "lucide-react";
import type { HistoryPage } from "../../types";

type Entry = HistoryPage["entries"][number];
type Preview = Awaited<ReturnType<typeof window.noteAPI.readHistory>>;

export function VersionHistory() {
  const [page, setPage] = useState<HistoryPage>();
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<{ row: Entry; note: Preview; current?: string }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "读取失败, 请刷新重试");
    } finally {
      setBusy(false);
    }
  }

  async function load(start: number) {
    setPage(await window.noteAPI.listHistory(start));
    setOffset(start);
    setSelected(undefined);
  }

  async function preview(row: Entry) {
    if (selected?.row.hash === row.hash) return setSelected(undefined);
    const note = await window.noteAPI.readHistory(row.hash);
    const current = (await window.noteAPI.listNotes()).find((item) => item.id === row.id)?.markdown;
    setSelected({ row, note, current });
  }

  return (
    <section className="settings-group version-history" aria-label="版本历史">
      <div className="settings-heading-with-action">
        <h2><History size={16} aria-hidden />版本历史</h2>
        <button type="button" disabled={busy} onClick={() => void run(() => load(0))}>{page ? "刷新" : "查看历史"}</button>
      </div>
      <p>同步和删除时保存版本. 恢复会保留原内容, 并将所选版本作为合并结果.</p>
      {page && <p>{page.count} 个版本, 本地压缩数据 {(page.bytes / 1024).toFixed(1)} KiB, 不含图片和索引.</p>}
      <div role="status">{message}</div>
      {page?.entries.map((row) => (
        <div className="version-entry" key={row.hash}>
          <button type="button" disabled={busy || row.deleted} aria-expanded={selected?.row.hash === row.hash}
            onClick={() => void run(() => preview(row))}>
            <span>{row.conflict && <strong>分叉 / </strong>}{row.hidden && "仅本地 / "}
              {row.deleted ? "已删除" : row.title || "无标题"} <small>#{row.id.slice(0, 6)}</small></span>
            <time>{new Date(row.modifiedAt).toLocaleString()}</time>
          </button>
          {selected?.row.hash === row.hash && (
            <div className="version-preview">
              <strong>{selected.note.title || "无标题"}</strong>
              <p>{[selected.note.archivedAt && "已归档", selected.note.groupName, ...selected.note.tags].filter(Boolean).join(" / ")}</p>
              <pre>{selected.note.markdown || "正文为空"}</pre>
              {selected.current !== undefined && selected.current !== selected.note.markdown && (
                <details><summary>对照当前正文</summary><pre>{selected.current || "正文为空"}</pre></details>
              )}
              <button type="button" disabled={busy} onClick={() => void run(async () => {
                await window.noteAPI.restoreHistory(row.hash);
                await load(0);
                setMessage("已恢复便签");
              })}>{row.hidden ? "恢复为仅本地副本" : "恢复此版本"}</button>
            </div>
          )}
        </div>
      ))}
      {page && page.count > 40 && <div className="sync-settings-actions">
        <button disabled={busy || !offset} onClick={() => void run(() => load(offset - 40))}>上一页</button>
        <button disabled={busy || offset + 40 >= page.count} onClick={() => void run(() => load(offset + 40))}>下一页</button>
      </div>}
    </section>
  );
}
