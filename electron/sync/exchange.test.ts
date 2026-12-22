import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ImageStore } from "../images/store.mjs";
import { NoteStore } from "../note-store.mjs";
import { SyncService } from "../sync-service.mjs";

vi.mock("electron", () => ({ safeStorage: {} }));
vi.mock("electron-log/main.js", () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

it("轮询和通知不绕过编辑防抖, 连续编辑在 30 秒时建立检查点", async () => {
  vi.useFakeTimers();
  const store = new NoteStore(mkdtempSync(path.join(tmpdir(), "pinote-debounce-")));
  await store.load();
  store.setSyncSettings("http://127.0.0.1", "");
  const sync = new SyncService(store, {}, {});
  sync.token = "test";
  const { id } = store.createNote();
  const calls = vi.spyOn(sync, "performSync").mockImplementation(async () => {
    store.transaction(() => store.checkpoint());
    return sync.getStatus();
  });
  try {
    sync.scheduleNext(500);
    for (let i = 0; i < 30; i++) {
      store.updateContent(id, { markdown: String(i) });
      sync.schedule();
      sync.automaticSync();
      expect(calls).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(calls).toHaveBeenCalledWith(true);
    expect(store.history.list(0).count).toBe(1);
    store.updateContent(id, { markdown: "停笔" });
    sync.schedule();
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(store.history.list(0).count).toBe(1);
    expect(store.history.read(store.getNote(id).head).markdown).toBe("停笔");
  } finally {
    sync.clearScheduled();
    vi.useRealTimers();
  }
});

// 先构建 Rust 服务, 显式传入 PINOTE_TEST_SERVER 可运行真实 HTTP 跨端测试.
it.runIf(process.env.PINOTE_TEST_SERVER)("双端并发, 断线重试, 空库恢复及旧快照回滚", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinote-exchange-"));
  const token = "pinote-test";
  const tokenPath = path.join(dir, "fixture");
  writeFileSync(tokenPath, token);
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("监听失败");
  const port = address.port;
  const url = `http://127.0.0.1:${port}`;
  listener.close();
  await once(listener, "close");
  const servers: ReturnType<typeof spawn>[] = [];
  const clients: SyncService[] = [];
  async function start(name: string) {
    const child = spawn(process.env.PINOTE_TEST_SERVER!, ["--port", String(port), "--host", "127.0.0.1",
      "--data-dir", path.join(dir, name), "--token-file", tokenPath], { stdio: ["ignore", "ignore", "inherit"] });
    await once(child, "spawn");
    servers.push(child);
    await vi.waitFor(async () => expect((await fetch(`${url}/readyz`)).ok).toBe(true), { timeout: 5000 });
    return async () => { child.kill(); await once(child, "exit"); };
  }
  async function device(name: string) {
    const folder = path.join(dir, name);
    const store = new NoteStore(folder);
    await store.load();
    store.setSyncSettings(url, "");
    const images = new ImageStore(folder, vi.fn());
    const service = new SyncService(store, { broadcast: vi.fn(), flushPendingNotes: async () => true,
      reconcileRemoteState: vi.fn() }, images);
    service.token = token;
    service.scheduleNext = vi.fn();
    clients.push(service);
    return { store, service, images, sync: () => service.syncNow() };
  }
  try {
    const stop = await start("server");
    const a = await device("a");
    const b = await device("b");
    const id = a.store.createNote().id;
    const image = Buffer.from("RIFFxxxxWEBPtest");
    const name = await a.images.put(image);
    const base = `![](images/${name})\n原文\n${"跨系统😀\r\n".repeat(900)}结尾`;
    a.store.updateContent(id, { markdown: base });
    const secret = a.store.createNote().id;
    a.store.setLocalOnly(secret, true);
    a.store.updateContent(secret, { markdown: "仅本地" });
    const offline = vi.spyOn(a.service.transfer, "upload").mockRejectedValueOnce(new DOMException("", "TimeoutError"));
    await expect(a.sync()).rejects.toThrow();
    offline.mockRestore();
    expect(a.store.history.uploads()).toHaveLength(1);
    expect(a.service.getStatus().state).toBe("error");
    await expect(b.sync()).rejects.toThrow();
    expect(b.store.getNote(id).markdown).toBe(base);
    b.service.transfer.retryAfter.clear();
    await a.sync();
    expect(a.store.history.uploads()).toHaveLength(0);
    await b.sync();
    expect(b.store.getNote(secret)).toBeNull();
    expect(await b.images.read(name)).toEqual(image);
    a.store.updateContent(id, { markdown: base.replace("原文", "设备 A") });
    b.store.updateContent(id, { markdown: base.replace("结尾", "设备 B") });
    await Promise.all([a.sync(), b.sync()]);
    await a.sync();
    await b.sync();
    expect(a.store.getNote(id).markdown).toBe(base.replace("原文", "设备 A").replace("结尾", "设备 B"));
    expect(a.store.getNote(id).head).toBe(b.store.getNote(id).head);
    const title = "甲".repeat(199) + "尾";
    a.store.updateContent(id, { markdown: "新版 A", title });
    b.store.updateContent(id, { markdown: "新版 B" });
    const realFetch = globalThis.fetch;
    const lost = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      const response = await realFetch(url, options);
      if (String(url).endsWith("/v2/sync") && JSON.parse(String(options?.body)).objects.length) {
        throw new Error("模拟丢失确认");
      }
      return response;
    });
    try { await expect(a.sync()).rejects.toThrow(); } finally { lost.mockRestore(); }
    const unconfirmed = a.store.getNote(id).head;
    a.store.updateContent(id, { markdown: "确认丢失后继续编辑" });
    a.store.transaction(() => a.store.checkpoint());
    expect(a.store.history.object(a.store.getNote(id).head).parents).toEqual([unconfirmed]);
    a.store.updateContent(id, { markdown: "新版 A" });
    await a.sync();
    await b.sync();
    expect(b.store.history.read(unconfirmed)).toMatchObject({ title, markdown: "新版 A" });
    await a.sync();
    const heads = a.store.history.tips(id);
    expect(heads).toHaveLength(2);
    const selected = heads.find((h) => a.store.history.read(h).title === title)!;
    a.store.restore(selected);
    await a.sync();
    await b.sync();
    expect(b.store.getNote(id)).toMatchObject({ markdown: "新版 A", title });
    await stop();
    const stopEmpty = await start("empty");
    await expect(a.sync()).rejects.toThrow();
    expect(a.service.diverged).toBe(true);
    a.store.history.db.close();
    const reopened = await device("a");
    expect(reopened.store.getNote(id).title).toBe(title);
    expect(reopened.store.getNote(secret).markdown).toBe("仅本地");
    await expect(reopened.sync()).rejects.toThrow();
    await reopened.service.reconnect();
    const c = await device("c");
    await c.sync();
    expect(c.store.getNote(id).title).toBe(title);
    expect(c.store.getNote(secret)).toBeNull();
    expect(await c.images.read(name)).toEqual(image);
    expect(heads.map((h) => c.store.history.read(h).markdown).sort()).toEqual(["新版 A", "新版 B"]);
    c.store.deleteNote(id);
    await c.sync();
    await reopened.sync();
    expect(reopened.store.getNote(id)).toBeNull();
    reopened.store.restore(selected);
    await reopened.sync();
    await c.sync();
    expect(c.store.getNote(id).title).toBe(title);
    // 持久化第一页后中断连接. 恢复时从已验证的游标继续, 不重拉整段历史.
    for (let i = 0; i < 130; i++) {
      c.store.updateContent(id, { markdown: `分页 ${i}` });
      c.store.transaction(() => c.store.checkpoint());
      // 分页用例需要 130 个独立恢复点, 模拟这些版本都已交给网络发送.
      c.store.history.sealObjects([{ hash: c.store.getNote(id).head }]);
    }
    await c.sync();
    const slow = await device("slow");
    const interrupted = vi.spyOn(globalThis, "fetch").mockImplementation(async (endpoint, options) => {
      if (String(endpoint).endsWith("/v2/sync") && JSON.parse(String(options?.body)).cursor > 0) {
        throw new TypeError("分页连接中断");
      }
      return realFetch(endpoint, options);
    });
    try { await expect(slow.sync()).rejects.toThrow(); } finally { interrupted.mockRestore(); }
    expect(slow.store.state.anchor.cursor).toBe(128);
    slow.store.history.db.close();
    const resumed = await device("slow");
    expect(resumed.store.state.anchor.cursor).toBe(128);
    await resumed.sync();
    expect(resumed.store.getNote(id).markdown).toBe("分页 129");
    // 延迟确认返回前继续输入, 确保新内容进入下一批, 而不是回退到旧响应.
    resumed.store.updateContent(id, { markdown: "正在发送" });
    let injected = false;
    const delayed = vi.spyOn(globalThis, "fetch").mockImplementation(async (endpoint, options) => {
      const response = await realFetch(endpoint, options);
      if (!injected && String(endpoint).endsWith("/v2/sync") && JSON.parse(String(options?.body)).objects.length) {
        injected = true;
        resumed.store.updateContent(id, { markdown: "网络延迟时继续编辑" });
      }
      return response;
    });
    try { await resumed.sync(); } finally { delayed.mockRestore(); }
    await c.sync();
    expect(c.store.getNote(id).markdown).toBe("网络延迟时继续编辑");
    await stopEmpty();
    await start("server");
    await expect(reopened.sync()).rejects.toThrow();
    expect(reopened.store.getNote(id).title).toBe(title);
  } finally {
    for (const child of servers) if (child.exitCode === null && !child.killed) child.kill();
    for (const client of clients) await client.stop();
  }
}, 30000);
