import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NoteStore } from "../note-store.mjs";
import { cleanImages, IMAGE_GRACE_MS } from "./cleanup.mjs";
import { localInventory, removeLocal } from "./library.mjs";
import { ImageTransfer } from "./transfer.mjs";
import { ImageStore } from "./store.mjs";

async function open(directory: string) {
  const store = new NoteStore(directory);
  await store.load();
  const images = new ImageStore(directory, vi.fn(), store.state.unreferencedImages, store.state.skippedDownloads);
  const clean = (now: number, flush = async () => true) => cleanImages(store, images, flush, now);
  return { store, images, clean };
}

const data = Buffer.from("RIFFxxxxWEBPtest");

it("手动清理复核新增引用, 强删只移除本机文件, 重启后不再自动下载", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pinote-library-"));
  const { store, images } = await open(directory);
  const name = await images.put(data);
  const [entry] = await localInventory(store, images);
  const note = store.createNote();
  const markdown = `![](images/${name})`.repeat(2);
  const remove = (force: boolean, noteIds: string[]) => removeLocal(store, images, async () => true,
    [{ name, version: entry.version, force, noteIds }]);
  store.updateContent(note.id, { markdown });
  expect((await localInventory(store, images))[0].notes).toHaveLength(1);
  expect(await remove(false, [])).toEqual([]);
  expect(await remove(false, [note.id])).toEqual([]);
  expect(await remove(true, [])).toEqual([]);
  expect(await remove(true, [note.id])).toEqual([name]);
  const restarted = await open(directory);
  expect(restarted.store.getNote(note.id).markdown).toBe(markdown);
  const transfer = new ImageTransfer(restarted.images);
  const request = vi.spyOn(transfer, "request").mockRejectedValue(new Error("不应自动下载"));
  await transfer.download({}, name);
  expect(request).not.toHaveBeenCalled();
  expect(await restarted.images.has(name)).toBe(false);
  await restarted.images.put(data);
  expect(restarted.images.skipped[name]).toBeUndefined();
  expect(await restarted.images.read(name)).toEqual(data);
});

it("最后一处引用移除后跨重启计时, 不清理归档或仅本地便签引用和非附件文件", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pinote-gc-"));
  const { store, images, clean } = await open(directory);
  const name = await images.put(data);
  const extra = path.join(images.directory, "other.webp");
  await writeFile(extra, data);
  const first = store.createNote();
  const second = store.createNote();
  store.updateContent(first.id, { markdown: `![](images/${name})` });
  store.updateContent(second.id, { markdown: `![图[1]|160](<images/${name}>)` });
  store.setLocalOnly(second.id, true);
  store.setArchived(second.id, true);
  store.deleteNote(first.id);
  images.markExpired(name);
  const now = Date.now();
  await clean(now - 2 * IMAGE_GRACE_MS);
  await clean(now - IMAGE_GRACE_MS);
  expect(await images.has(name)).toBe(true);
  store.updateContent(second.id, { markdown: "" });
  const unused = await images.put(Buffer.from("RIFFxxxxWEBPunused"));
  expect(await clean(now)).toBe(0);
  const restarted = await open(directory);
  expect(await restarted.clean(now + IMAGE_GRACE_MS - 1)).toBe(0);
  expect(await restarted.clean(now + IMAGE_GRACE_MS)).toBe(1);
  expect(await images.has(unused)).toBe(false);
  expect(await images.has(name)).toBe(true);
  expect(await readFile(extra)).toEqual(data);
});

it("未能保存, 清理中恢复引用或重复导入均不误删图片", async () => {
  const { store, images, clean } = await open(await mkdtemp(path.join(tmpdir(), "pinote-gc-")));
  const name = await images.put(data);
  const note = store.createNote();
  const now = Date.now();
  await clean(now - IMAGE_GRACE_MS);
  expect(await clean(now, async () => false)).toBe(0);
  vi.spyOn(store, "save").mockResolvedValueOnce(false);
  expect(await clean(now)).toBe(0);
  expect(await clean(now, async () => {
    store.updateContent(note.id, { markdown: `![](images/${name})` });
    return true;
  })).toBe(0);
  store.deleteNote(note.id);
  expect(await clean(now)).toBe(0);
  await images.put(data);
  expect(await clean(now + IMAGE_GRACE_MS)).toBe(0);
  expect(await images.read(name)).toEqual(data);
});
