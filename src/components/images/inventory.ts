import type { CloudInventory, ImageCopy, ImageLocation } from "../../types";

export interface LibraryItem {
  name: string;
  local?: ImageCopy;
  cloud?: ImageCopy;
  revision?: number;
  notes: ImageCopy["notes"];
  size: number;
  time: number;
  issue: string;
}

export const locations = { local: "本机", cloud: "云端" };
export const scopes = Object.keys(locations) as ImageLocation[];

export function mergeCopies(local: ImageCopy[], cloud?: CloudInventory | null): LibraryItem[] {
  const here = new Map(local.map((copy) => [copy.name, copy]));
  const there = new Map(cloud?.images.map((copy) => [copy.name, copy]));
  const items: LibraryItem[] = [];
  for (const name of new Set([...here.keys(), ...there.keys()])) {
    const a = here.get(name);
    const b = there.get(name);
    // 无副本也无引用的过期摘要只用于服务端去重, 不占用图片列表.
    if (!a && !b?.size && !b?.notes.length) continue;
    const notes = new Map([...b?.notes ?? [], ...a?.notes ?? []].map((note) => [note.id, note]));
    const expired = b?.expired ?? a?.expired;
    const issue = expired ? "云端已过期" : !a?.size && !b?.size ? "图片缺失"
      : !a?.size && a?.notes.length ? "本机缺失" : "";
    items.push({ name, local: a, cloud: b, revision: b?.size ? cloud?.revision : undefined,
      notes: [...notes.values()], issue, size: a?.size ?? b?.size ?? 0, time: a?.time ?? b?.time ?? 0 });
  }
  return items;
}

export function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  const unit = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : 1;
  return `${Number((value / 1024 ** unit).toFixed(1))} ${["B", "KB", "MB", "GB"][unit]}`;
}

export function total(items: LibraryItem[], scope?: ImageLocation) {
  return items.reduce((sum, item) => sum + (scope ? item[scope]?.size ?? 0 : item.size), 0);
}

export function remaining(due?: number | null) {
  if (!due) return "等待计时";
  const hours = Math.ceil((due - Date.now()) / 3_600_000);
  if (hours <= 0) return "待自动清理";
  return `${hours > 24 ? `${Math.ceil(hours / 24)} 天` : `${hours} 小时`}后清理`;
}

export function removalPlan(items: LibraryItem[], scope: ImageLocation) {
  return items.flatMap((item) => {
    const copy = item[scope];
    if (!copy?.size || copy.version == null) return [];
    return [{ name: item.name, version: copy.version, noteIds: copy.notes.map((note) => note.id),
      force: copy.notes.length > 0 }];
  });
}
