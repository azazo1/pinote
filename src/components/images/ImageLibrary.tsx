import { Cloud, HardDrive, Images, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { CloudInventory, ImageCopy, ImageLocation, LibraryAction } from "../../types";
import { bytes, locations, mergeCopies, remaining, removalPlan, scopes, total, type LibraryItem } from "./inventory";
import { ConfirmRemoval, ImageDetails } from "./ImageDialogs";
import { ImagePreview } from "./ImagePreview";
import "./library.css";

const filters = { all: "全部", unused: "未引用", used: "已引用", problem: "异常" };
type Filter = keyof typeof filters;
type Location = ImageLocation | "all";

function matches(item: LibraryItem, filter: Filter) {
  if (filter === "unused") return !item.notes.length;
  if (filter === "used") return !!item.notes.length;
  if (filter === "problem") return !!item.issue;
  return true;
}

export function ImageLibrary({ searchRef }: { searchRef: RefObject<HTMLInputElement | null> }) {
  const [local, setLocal] = useState<ImageCopy[]>();
  const [cloud, setCloud] = useState<CloudInventory | null>();
  const [localError, setLocalError] = useState(false);
  const [cloudError, setCloudError] = useState(false);
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const [location, setLocation] = useState<Location>("all");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState("size");
  const [selected, setSelected] = useState(new Set<string>());
  const [detail, setDetail] = useState<LibraryItem>();
  const [pending, setPending] = useState<LibraryItem[]>();
  const generation = useRef(0);
  const grid = useRef<HTMLDivElement>(null);

  const refresh = useCallback((notice = "") => {
    const current = ++generation.current;
    setSelected(new Set());
    setMessage(notice);
    setLocalError(false);
    setCloudError(false);
    setLocal(undefined);
    setCloud(undefined);
    void window.noteAPI.listLocalImages().then((result) => {
      if (generation.current === current) setLocal(result);
    }).catch(() => {
      if (generation.current === current) { setLocalError(true); setLocal([]); }
    });
    void window.noteAPI.listCloudImages().then((result) => {
      if (generation.current === current) setCloud(result);
    }).catch(() => {
      if (generation.current === current) { setCloudError(true); setCloud(null); }
    });
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    if (pending) return;
    let timer: number;
    const off = window.noteAPI.onImageChanged(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const current = generation.current;
        void window.noteAPI.listLocalImages().then((items) => {
          if (generation.current === current) setLocal(items);
        }).catch(() => setLocalError(true));
      }, 150);
    });
    return () => { off(); window.clearTimeout(timer); };
  }, [pending]);
  useEffect(() => { grid.current?.scrollTo(0, 0); setSelected(new Set()); }, [location, filter, query]);

  const all = useMemo(() => mergeCopies(local ?? [], cloud), [local, cloud]);
  const results = useMemo(() => {
    const key = query.trim().toLowerCase();
    return all.filter((item) => (location === "all" || item[location]?.size)
      && (!key || item.name.includes(key) || item.notes.some(({ title }) => title.toLowerCase().includes(key))))
      .sort((a, b) => (sort === "time" ? b.time - a.time : sort === "refs" ? b.notes.length - a.notes.length : b.size - a.size)
        || a.name.localeCompare(b.name));
  }, [all, query, location, sort]);
  const visible = results.filter((item) => matches(item, filter));
  const selectable = visible.filter((item) => item.size);
  const checked = selectable.filter((item) => selected.has(item.name));
  const unused = selectable.filter((item) => !item.notes.length);
  const targets = checked.length ? checked : unused;
  const allSelected = checked.length > 0 && checked.length === selectable.length;
  const cloudSize = total(all, "cloud");
  const loading = local === undefined || cloud === undefined;
  const currentDetail = detail && all.find((item) => item.name === detail.name);

  function askRemove(items: LibraryItem[]) {
    setDetail(undefined);
    setPending(items);
  }

  async function remove(destinations: ImageLocation[]) {
    if (!pending) return;
    const status = await Promise.all(destinations.map(async (scope) => {
      const plan = removalPlan(pending, scope);
      try {
        const names = await window.noteAPI.removeImages(scope, cloud?.revision, plan);
        const deleted = new Set(names);
        const size = total(pending.filter((item) => deleted.has(item.name)), scope);
        const skipped = plan.length - deleted.size;
        return `${locations[scope]}删除 ${deleted.size} 张 (${bytes(size)})${skipped ? `, 跳过 ${skipped} 张, 请复核` : ""}`;
      } catch {
        return `${locations[scope]}未能完成删除, 请刷新核对`;
      }
    }));
    setPending(undefined);
    refresh(status.join(" / "));
  }

  async function action(item: LibraryItem, command: LibraryAction) {
    const result = await window.noteAPI.libraryAction(item.name, command, item.revision);
    if (result === "delete") askRemove([item]);
    if (result === "restore") { setDetail(undefined); refresh("已恢复到本机"); }
  }

  return <section className="image-library" aria-label="图片管理">
    <div className="main-toolbar">
      <div className="library-storage">
        <HardDrive size={15} />本机 <strong>{localError ? "读取失败" : local ? bytes(total(all, "local")) : "读取中..."}</strong>
        <Cloud size={15} />云端 {cloud ? <>
          <strong>{bytes(cloudSize)} / {bytes(cloud.quota)}</strong>
          <progress aria-label="云端容量" max={cloud.quota || 1} value={cloudSize} />
        </> : cloudError ? "暂不可用, 检查连接或服务版本" : cloud === null ? "未启用" : "读取中..."}
        <span className="library-spacer" />
        <button className="main-icon-button" onClick={() => refresh()} title="刷新清单" aria-label="刷新清单"><RefreshCw size={15} /></button>
      </div>
      <div className="library-tools">
        <label className="main-search"><Search size={15} />
          <input ref={searchRef} type="search" aria-label="搜索图片" placeholder="搜索便签标题或图片摘要" value={query}
            onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") setQuery(""); }} />
          {query && <button aria-label="清除搜索" onClick={() => setQuery("")}><X size={14} /></button>}
        </label>
        <select aria-label="存储位置" value={location} onChange={(event) => setLocation(event.target.value as Location)}>
          <option value="all">全部位置</option><option value="local">本机</option><option value="cloud">云端</option>
        </select>
        <select aria-label="排序方式" value={sort} onChange={(event) => setSort(event.target.value)}>
          <option value="size">大小优先</option><option value="time">最新导入</option><option value="refs">引用最多</option>
        </select>
      </div>
      <div className="library-tools">
        <div className="main-note-view" role="group" aria-label="引用状态">
          {(Object.keys(filters) as Filter[]).map((key) => <button key={key} aria-pressed={filter === key}
            onClick={() => setFilter(key)}>{filters[key]} <span>{results.filter((item) => matches(item, key)).length}</span></button>)}
        </div>
        <span className="library-spacer" />
        <label><input type="checkbox" checked={allSelected} disabled={!selectable.length}
          ref={(el) => { if (el) el.indeterminate = !!checked.length && !allSelected; }}
          onChange={() => setSelected(new Set(allSelected ? [] : selectable.map((item) => item.name)))} />全选</label>
      </div>
    </div>
    <div className="library-grid" ref={grid}>
      {!visible.length && <div className="library-empty"><Images size={27} />
        {loading ? "正在读取图片..." : localError ? "本机图片读取失败, 请刷新重试" : all.length ? "没有匹配的图片" : "暂无图片, 可在便签中粘贴或导入"}
      </div>}
      {visible.map((item) => {
        const active = selected.has(item.name);
        const label = item.notes[0]?.title || item.name.slice(0, 10);
        const due = location === "cloud" ? item.cloud?.due : item.local?.due ?? item.cloud?.due;
        return <article key={item.name} className={`library-item${active ? " selected" : ""}`}
          onContextMenu={(event) => {
            event.preventDefault();
            void action(item, "menu").catch(() => setMessage("图片操作失败, 请刷新重试"));
          }}>
          <button className="library-tile" onClick={() => setDetail(item)} title={label}>
            <ImagePreview item={item} />
            <span className="library-caption"><strong>{item.size ? bytes(item.size) : "无副本"}</strong>
              <span>{scopes.filter((scope) => item[scope]?.size).map((scope) => locations[scope]).join(" + ")}</span>
            </span>
            <span className={item.issue ? "library-issue" : ""}>{item.issue || (item.notes.length
              ? `${item.notes.length} 张便签` : `未引用 / ${remaining(due)}`)}</span>
          </button>
          {!!item.size && <label className="library-pick"><input type="checkbox" aria-label={`选择 ${label}`} checked={active}
            onChange={() => {
              const next = new Set(selected);
              if (active) next.delete(item.name); else next.add(item.name);
              setSelected(next);
            }} /></label>}
        </article>;
      })}
    </div>
    {message && <div className="library-message" role="status">{message}
      <button className="main-icon-button" aria-label="关闭提示" onClick={() => setMessage("")}><X size={14} /></button></div>}
    <footer className="library-bar">
      <span aria-live="polite">{checked.length ? "已选" : "可清理"} <strong>{targets.length}</strong> 张 / {bytes(total(targets))}</span>
      <span className="library-spacer" />
      {checked.length > 0 && <button onClick={() => setSelected(new Set())}>取消选择</button>}
      <button className="library-delete" disabled={!targets.length || local === undefined} onClick={() => askRemove(targets)}>
        <Trash2 size={14} />{checked.length ? "删除所选" : "清理未引用"}
      </button>
    </footer>
    {currentDetail && <ImageDetails item={currentDetail} close={() => setDetail(undefined)} action={(command) => action(currentDetail, command)}
      remove={() => askRemove([currentDetail])} />}
    {pending && <ConfirmRemoval items={pending} initial={location} close={() => setPending(undefined)} confirm={remove} />}
  </section>;
}
