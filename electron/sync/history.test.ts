import { mkdtempSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NoteStore } from "../note-store.mjs";
import { History, initialCursor } from "./history.mjs";
import { digest, encode, decode } from "./versions.mjs";
import { pack, unpack } from "./record.mjs";

vi.mock("electron-log/main.js", () => ({ default: { info: vi.fn(), error: vi.fn() } }));
const directory = () => mkdtempSync(path.join(tmpdir(), "pinote-history-"));
const root = { id: "a", markdown: "开头\n中间\n结尾", title: "原始", color: "mint", groupName: "", tags: [],
  archivedAt: null, createdAt: 1, modifiedAt: 2, modifiedBy: "a" };

it("穷举短文本差量, 包含代理对, 换行和控制字符", () => {
  const alphabet = ["", "甲", "😀", "😁", "\n", "\u0000"];
  const words = alphabet.flatMap((a) => alphabet.map((b) => a + b));
  for (const base of words) for (const markdown of words) {
    const parent = { ...root, markdown: base };
    expect(decode(encode({ ...root, markdown }, [encode(parent, []).hash], parent), parent).markdown).toBe(markdown);
  }
});

it("元数据按字段继承, 可显式清空, 正文完整替换后仍使用元数据基线", () => {
  const parent = { ...root, tags: ["待办", "😀"], archivedAt: 42, groupName: "工作" };
  const first = encode(parent, []);
  const next = { ...parent, title: "", groupName: "", tags: [], archivedAt: null, modifiedAt: 51, markdown: "😀\r\nA\n" };
  const obj = encode(next, [first.hash], parent);
  const wire = JSON.parse(obj.body);
  expect(wire[2]).toEqual([93, "", "", [], null, 51]);
  expect(decode(obj, parent)).toMatchObject(next);
  expect(() => decode(obj)).toThrow();
  for (const bad of [[256], [64], [0, "多余"], [16, false], [8, null], [64, 2 ** 53]]) {
    wire[2] = bad;
    const body = JSON.stringify(wire);
    expect(() => decode({ hash: digest(body), body }, parent)).toThrow();
  }
  const h = new History(":memory:");
  h.insert(first, true);
  h.insert(obj, true);
  h.cache.clear();
  expect(h.read(obj.hash)).toMatchObject(next);
  expect(h.list(0).entries[0]).toMatchObject({ title: "", modifiedAt: 51 });
  h.db.close();
});

it("小差量原样存储, 较大记录按大小选择压缩, 三种格式均逐字节还原 JSON", () => {
  for (const [length, codec] of [[1, 0], [60, 4], [1000, 8]]) {
    const parent = encode(root, []);
    const encoded = encode({ ...root, markdown: "😀中\r\n".repeat(length) }, [parent.hash], root);
    const packed = pack(encoded.body);
    expect(packed[0] & 12).toBe(codec);
    const row = { id: root.id, hash: encoded.hash, body: packed, depth: 1 };
    expect(unpack(row)).toBe(encoded.body);
    packed[1] ^= 1;
    expect(() => unpack(row)).toThrow();
  }
  const body = JSON.stringify(JSON.parse(encode(root, []).body), null, 2);
  expect(unpack({ id: root.id, hash: digest(body), body: pack(body), depth: 0 })).toBe(body);
});

it("跨过两个读取快照时直接回到根, 快照损坏则回放原始对象", () => {
  const h = new History(":memory:");
  let head = h.commit(root, []);
  for (let i = 1; i <= 129; i++) {
    head = h.commit({ ...root, title: `版本 ${i}`, markdown: root.markdown + i, modifiedAt: 2 + i }, [head]);
  }
  const expected = { title: "版本 129", markdown: root.markdown + 129, modifiedAt: 131 };
  h.cache.clear();
  const calls = vi.spyOn(h, "object");
  expect(h.read(head)).toMatchObject(expected);
  expect(calls.mock.calls.length).toBeLessThanOrEqual(3);
  h.db.exec("UPDATE versions SET snapshot=zeroblob(40) WHERE snapshot IS NOT NULL");
  h.cache.clear();
  expect(h.read(head)).toMatchObject(expected);
  expect(calls.mock.calls.length).toBeGreaterThan(129);
  h.db.close();
});

it("遍历两端修改, 删除和重放的所有交错, 每步都可读回全部原始版本", () => {
  const first = encode(root, []);
  const edits = ["左\n中间\n结尾", "开头\n中间\n右", "改\n中间\n结尾", null];
  for (const a of edits) for (const b of edits) {
    const objects = [a, b].map((text, i) => encode({ ...root, modifiedBy: String(i), markdown: text ?? "",
      deleted: text === null }, [first.hash], root));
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

it("同一会话的离线检查点在重启后仍可合并, 不移动五分钟边界", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    const dir = directory();
    let store = new NoteStore(dir);
    await store.load();
    const { id } = store.createNote();
    const edit = (text: string) => {
      store.updateContent(id, { markdown: text });
      store.transaction(() => store.checkpoint());
      return store.getNote(id).head;
    };
    const original = edit("根");
    store.history.prepareUpload(1, []);
    const first = edit("根 + 未发布");
    expect(store.history.read(first).markdown).toBe("根 + 未发布");
    store.history.db.close();
    store = new NoteStore(dir);
    await store.load();
    clock.mockReturnValue(1_299_999);
    const second = edit("根 + 最新");
    expect(store.history.object(second).parents).toEqual([original]);
    expect(() => store.history.read(first)).toThrow();
    clock.mockReturnValue(1_300_000);
    const next = edit("另一个会话");
    expect(store.history.object(next).parents).toEqual([second]);
    store.history.resetRemote();
    expect(store.history.object(edit("重新连接")).parents).toEqual([next]);
  } finally {
    clock.mockRestore();
  }
});

it("仅实际选入发送页的检查点被冻结, 未确认重启后也不覆盖", async () => {
  const dir = directory();
  const store = new NoteStore(dir);
  await store.load();
  const ids = [store.createNote().id, store.createNote().id, store.createNote().id];
  store.transaction(() => store.checkpoint());
  const heads = ids.map((id) => store.getNote(id).head);
  const batch = store.history.prepareUpload(1, [ids[0]]);
  expect(batch.map(({ hash }) => hash)).toEqual([heads[1]]);
  store.history.db.close();
  const restarted = new NoteStore(dir);
  await restarted.load();
  for (const id of ids) restarted.updateContent(id, { markdown: "新内容" });
  restarted.transaction(() => restarted.checkpoint());
  expect(restarted.history.objects(10, []).map(({ hash }) => hash)).toEqual([
    heads[1], ...ids.map((id) => restarted.getNote(id).head),
  ]);
  expect(restarted.history.object(restarted.getNote(ids[1]).head).parents).toEqual([heads[1]]);
});

it("旧库待发记录不参与合并, 分叉, 恢复和删除都冻结前一版本", async () => {
  const dir = directory();
  const old = new NoteStore(dir);
  await old.load();
  const { id } = old.createNote();
  old.updateContent(id, { markdown: "旧库" });
  old.transaction(() => old.checkpoint());
  const legacy = old.getNote(id).head;
  old.history.db.prepare("UPDATE versions SET body=?").run(deflateRawSync(old.history.object(legacy).body));
  old.history.db.exec(`DROP TABLE editable; ALTER TABLE versions DROP COLUMN depth;
    ALTER TABLE versions DROP COLUMN basis; ALTER TABLE versions DROP COLUMN snapshot; PRAGMA user_version=1`);
  old.history.db.close();
  const store = new NoteStore(dir);
  await store.load();
  const edit = (text: string) => {
    store.updateContent(id, { markdown: text });
    store.transaction(() => store.checkpoint());
    return store.getNote(id).head;
  };
  const local = edit("本机");
  expect(store.history.object(local).parents).toEqual([legacy]);
  const remote = encode({ ...root, id, markdown: "远程" }, [legacy], store.history.read(legacy));
  store.updateContent(id, { markdown: "本机编辑中" });
  store.applyPage({ origin: "test", cursor: 1, chain: digest(remote.hash), objects: [remote], more: false });
  const branch = store.getNote(id).head;
  expect(store.history.object(branch).parents).toEqual([local]);
  expect(store.history.tips(id).sort()).toEqual([branch, remote.hash].sort());
  store.restore(branch);
  const restored = store.getNote(id).head;
  const edited = edit("恢复后");
  expect(store.history.object(edited).parents).toEqual([restored]);
  store.updateContent(id, { markdown: "删除前" });
  store.deleteNote(id);
  expect(store.history.read(edited).markdown).toBe("恢复后");
  const [tombstone] = store.history.tips(id);
  expect(store.history.read(store.history.object(tombstone).parents[0]).markdown).toBe("删除前");
});

it("替换失败原子回滚, 合并后仅释放临时版本独占的图片引用", async () => {
  const store = new NoteStore(directory());
  await store.load();
  const { id } = store.createNote();
  const keep = `${digest("keep")}.webp`;
  const drop = `${digest("drop")}.webp`;
  const save = () => store.transaction(() => store.checkpoint());
  store.updateContent(id, { markdown: `images/${keep}` });
  save();
  store.history.sealObjects(store.history.list(0).entries);
  store.updateContent(id, { markdown: `images/${keep} images/${drop}` });
  save();
  const previous = store.getNote(id).head;
  store.updateContent(id, { markdown: "不含图片" });
  store.history.db.exec("CREATE TRIGGER full BEFORE INSERT ON working BEGIN SELECT RAISE(ABORT, 'full'); END");
  expect(save).toThrow();
  expect(store.getNote(id)).toMatchObject({ dirty: true, head: previous, markdown: "不含图片" });
  expect(store.history.read(previous).markdown).toContain(drop);
  expect(store.history.images()).toHaveLength(2);
  store.history.db.exec("DROP TRIGGER full");
  save();
  expect(() => store.history.read(previous)).toThrow();
  expect(store.history.images()).toEqual([{ name: keep, id }]);
  expect(store.history.uploads()).toEqual([{ name: keep, id }]);
});

it.each([false, true])("连续 100 次小改动, 是否冻结检查点: %s", async (freeze) => {
  const dir = directory();
  const store = new NoteStore(dir);
  await store.load();
  const { id } = store.createNote();
  const base = Array.from({ length: 1024 }, (_, i) => digest(String(i))).join("");
  for (let i = 0; i < 100; i++) {
    store.updateContent(id, { markdown: base + i });
    store.transaction(() => store.checkpoint());
    store.transaction(() => store.checkpoint());
    if (freeze) store.history.sealObjects([{ hash: store.getNote(id).head }]);
  }
  const { bytes, count } = store.history.list(0);
  const disk = statSync(store.historyPath).size;
  const raw = store.history.objects(128, []).reduce((sum, { body }) => sum + Buffer.byteLength(body), 0);
  console.info({ count, bytes, disk, raw, full: base.length * 100 });
  expect(count).toBe(freeze ? 100 : 1);
  expect(disk).toBeLessThan(base.length * 10);
  store.history.db.close();
  const restarted = new NoteStore(dir);
  await restarted.load();
  restarted.transaction(() => restarted.checkpoint());
  expect(restarted.history.list(0).count).toBe(count);
  expect(restarted.history.read(restarted.getNote(id).head).markdown).toBe(base + 99);
});
