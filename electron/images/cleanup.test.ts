import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NoteStore } from "../note-store.mjs";
import { cleanImages, IMAGE_GRACE_MS } from "./cleanup.mjs";
import { ImageStore } from "./store.mjs";

async function open(directory: string) {
  const store = new NoteStore(directory);
  await store.load();
  const images = new ImageStore(directory, vi.fn(), store.state.unreferencedImages);
  const clean = (now: number, flush = async () => true) => cleanImages(store, images, flush, now);
  return { store, images, clean };
}

const data = Buffer.from("RIFFxxxxWEBPtest");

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
  expect(await clean(now)).toBe(0);
  const restarted = await open(directory);
  expect(await restarted.clean(now + IMAGE_GRACE_MS - 1)).toBe(0);
  expect(await restarted.clean(now + IMAGE_GRACE_MS)).toBe(1);
  expect(await images.has(name)).toBe(false);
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
