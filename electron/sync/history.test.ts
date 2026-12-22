import { mkdtempSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NoteStore } from "../note-store.mjs";
import { History, initialCursor } from "./history.mjs";
import { digest, encode, decode } from "./versions.mjs";

vi.mock("electron-log/main.js", () => ({ default: { info: vi.fn(), error: vi.fn() } }));
const directory = () => mkdtempSync(path.join(tmpdir(), "pinote-history-"));
const root = { id: "a", markdown: "开头\n中间\n结尾", title: "原始", color: "mint", groupName: "", tags: [],
  archivedAt: null, createdAt: 1, modifiedAt: 2, modifiedBy: "a" };

it("穷举短文本差量, 包含代理对, 换行和控制字符", () => {
  const alphabet = ["", "甲", "😀", "😁", "\n", "\u0000"];
  const words = alphabet.flatMap((a) => alphabet.map((b) => a + b));
  for (const base of words) for (const markdown of words) {
    expect(decode(encode({ ...root, markdown }, [], base), base).markdown).toBe(markdown);
  }
});

it("遍历两端修改, 删除和重放的所有交错, 每步都可读回全部原始版本", () => {
  const first = encode(root, []);
  const edits = ["左\n中间\n结尾", "开头\n中间\n右", "改\n中间\n结尾", null];
  for (const a of edits) for (const b of edits) {
    const objects = [a, b].map((text, i) => encode({ ...root, modifiedBy: String(i), markdown: text ?? "",
      deleted: text === null }, [first.hash], root.markdown));
    const results = new Set<string>();
    for (const sequence of ["0011", "0101", "0110", "1001", "1010", "1100"]) {
      const h = new History(":memory:");
      h.insert(first, true);
      const seen = new Set<number>();
      for (const index of sequence) {
        seen.add(Number(index));
        h.atomic(() => h.insert(objects[Number(index)], true));
        h.mergeTips(root.id);
        expect(h.read(first.hash).markdown).toBe(root.markdown);
        for (const i of seen) {
          expect(h.read(objects[i].hash)).toMatchObject({ markdown: [a, b][i] ?? "", deleted: [a, b][i] === null });
        }
      }
      results.add(h.tips(root.id).join());
      h.db.close();
    }
    expect(results.size).toBe(1);
  }
});

it("无效页, 数据库写入失败和失败重启不推进游标, 不抹去原工作区", async () => {
  const dir = directory();
  const store = new NoteStore(dir);
  await store.load();
  const id = store.createNote().id;
  store.updateContent(id, { markdown: "本地" });
  const first = encode(root, []);
  const page = { origin: "test", cursor: 1, chain: digest(first.hash), more: false, objects: [first] };
  expect(() => store.applyPage({ ...page, chain: "broken" })).toThrow();
  expect(store.history.list(0).count).toBe(0);
  store.history.db.exec("CREATE TRIGGER fail BEFORE INSERT ON working BEGIN SELECT RAISE(ABORT, 'full'); END");
  expect(() => store.deleteNote(id)).toThrow();
  expect(store.getNote(id)).toMatchObject({ dirty: true, markdown: "本地" });
  expect(store.getNote(id).head).toBeUndefined();
  expect(() => store.applyPage(page)).toThrow();
  expect(store.state.anchor).toEqual(initialCursor());
  expect(store.history.list(0).count).toBe(0);
  store.history.db.exec("DROP TRIGGER fail");
  store.history.db.close();
  const restarted = new NoteStore(dir);
  await restarted.load();
  expect(restarted.getNote(id).markdown).toBe("本地");
  expect(restarted.getNote(root.id)).toBeNull();
  expect(restarted.state.anchor).toEqual(initialCursor());
});

it("旧存储损坏时停止加载, 禁止退出路径覆盖", async () => {
  const store = new NoteStore(directory());
  writeFileSync(store.filePath, "{bad");
  await expect(store.load()).rejects.toThrow();
  expect(await store.save()).toBe(false);
  expect(store.history.load()).toBeUndefined();
  expect(readFileSync(store.filePath, "utf8")).toBe("{bad");
});

it("只保存已提交的增量, 反复保存和重启不重复写入版本", async () => {
  const dir = directory();
  const store = new NoteStore(dir);
  await store.load();
  const { id } = store.createNote();
  const base = Array.from({ length: 1024 }, (_, i) => digest(String(i))).join("");
  for (let i = 0; i < 100; i++) {
    store.updateContent(id, { markdown: base + i });
    store.transaction(() => store.checkpoint());
    store.transaction(() => store.checkpoint());
  }
  const { bytes, count } = store.history.list(0);
  const disk = statSync(store.historyPath).size;
  const raw = store.history.objects(128, []).reduce((sum, { body }) => sum + Buffer.byteLength(body), 0);
  console.info({ bytes, disk, raw, full: base.length * count });
  expect(count).toBe(100);
  expect(disk).toBeLessThan(base.length * 10);
  store.history.db.close();
  const restarted = new NoteStore(dir);
  await restarted.load();
  restarted.transaction(() => restarted.checkpoint());
  expect(restarted.history.list(0).count).toBe(count);
  expect(restarted.history.read(restarted.getNote(id).head).markdown).toBe(base + 99);
});
