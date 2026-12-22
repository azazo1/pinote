import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import { encodeWebp, ImageStore } from "./store.mjs";
import { ImageTransfer, imageNames } from "./transfer.mjs";

afterEach(() => vi.unstubAllGlobals());

async function client() {
  const directory = await mkdtemp(path.join(tmpdir(), "pinote-images-"));
  return new ImageTransfer(new ImageStore(directory, vi.fn()));
}

const connection = { url: "https://sync.example", token: "test", signal: new AbortController().signal };

it("导入后以 WebP 内容去重, 改宽度不重传, 过期后仍可读取本地副本", async () => {
  const png = await sharp({ create: { width: 160, height: 80, channels: 4, background: "transparent" } }).png().toBuffer();
  const data = await encodeWebp(png);
  expect(await sharp(data).metadata()).toMatchObject({ format: "webp", width: 160, height: 80, hasAlpha: true });
  expect(await encodeWebp(data)).toBe(data);
  const sender = await client();
  const receiver = await client();
  const name = await sender.images.put(data);
  const names = imageNames(`![](images/${name}) ![96](images/${name})`);
  expect([...names]).toEqual([name]);
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
    .mockResolvedValueOnce(new Response(data))
    .mockImplementation(() => new Response(null, { status: 410 }));
  vi.stubGlobal("fetch", request);
  await sender.upload(connection, name);
  await sender.upload(connection, name);
  await receiver.download(connection, name);
  await receiver.download(connection, name);
  receiver.reset();
  await receiver.upload(connection, name);
  expect(await receiver.images.read(name)).toEqual(data);
  const late = await client();
  await late.download(connection, name);
  await late.download(connection, name);
  expect(late.images.expired.has(name)).toBe(true);
  expect(await late.images.has(name)).toBe(false);
  expect(request.mock.calls.map(([, init]) => init.method)).toEqual(["HEAD", "PUT", "GET", "HEAD", "GET"]);
});

it("长时间后重新引用已清理的图片会重新检查并上传", async () => {
  const sender = await client();
  const name = await sender.images.put(Buffer.from("RIFFxxxxWEBPtest"));
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", request);
  await sender.upload(connection, name);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86_400_000);
  try {
    await sender.upload(connection, name);
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(["HEAD", "HEAD", "PUT"]);
  } finally {
    clock.mockRestore();
  }
});

it("手动恢复校验通过后才解除本机强删标记", async () => {
  const receiver = await client();
  const data = Buffer.from("RIFFxxxxWEBPtest");
  const name = await receiver.images.put(data);
  await receiver.images.removeUnused(name);
  receiver.images.skipped[name] = true;
  const request = vi.fn().mockResolvedValueOnce(new Response("RIFFxxxxWEBPwrong"))
    .mockResolvedValueOnce(new Response(data));
  vi.stubGlobal("fetch", request);
  await expect(receiver.restore(connection, name)).rejects.toThrow();
  expect(receiver.images.skipped[name]).toBe(true);
  expect(await receiver.images.has(name)).toBe(false);
  await receiver.restore(connection, name);
  expect(receiver.images.skipped[name]).toBeUndefined();
  expect(await receiver.images.read(name)).toEqual(data);
});

it("下载校验失败不污染缓存, 下一次可以重试", async () => {
  const receiver = await client();
  const name = `${"a".repeat(64)}.webp`;
  const request = vi.fn(() => Promise.resolve(new Response("RIFFxxxxWEBP")));
  vi.stubGlobal("fetch", request);
  await expect(receiver.download(connection, name)).rejects.toThrow();
  expect(await receiver.images.has(name)).toBe(false);
  expect(receiver.images.expired.has(name)).toBe(false);
  await expect(receiver.download(connection, name)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});
