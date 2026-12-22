import { imageName, MAX_IMAGE_BYTES } from "./store.mjs";

const CONFIRMED_MS = 60 * 60 * 1000;

export async function readBytes(response, limit) {
  if (!response.ok || !response.body) throw new Error(`图片下载失败: HTTP ${response.status}`);
  const chunks = [];
  let received = 0;
  for await (const chunk of response.body) {
    received += chunk.length;
    if (received > limit) throw new Error("下载的图片超过大小限制");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function imageNames(markdown) {
  return new Set(Array.from(markdown.matchAll(/!\[[^\]\n]*\]\(<?images\/([a-f0-9]{64}\.webp)>?(?=[\s)])/g), (match) => match[1]));
}

export class ImageTransfer {
  constructor(images) {
    this.images = images;
    this.confirmed = new Map();
    this.retryAfter = new Map();
  }

  reset() {
    this.confirmed.clear();
    this.retryAfter.clear();
    this.images.expired.clear();
  }

  request(connection, name, method, body, headers = {}) {
    return fetch(`${connection.url}/v1/images/${name.slice(0, 64)}`, {
      method, body, redirect: "error",
      headers: { ...headers, authorization: `Bearer ${connection.token}` },
      signal: AbortSignal.any([connection.signal, AbortSignal.timeout(method === "HEAD" ? 30_000 : 300_000)]),
    });
  }

  async readRemote(connection, name) {
    const response = await this.request(connection, name, "GET");
    const data = await readBytes(response, MAX_IMAGE_BYTES);
    if (imageName(data) !== name) throw new Error("云端图片校验失败");
    return data;
  }

  async restore(connection, name) {
    const data = await this.readRemote(connection, name);
    await this.images.put(data);
    this.images.expired.delete(name);
    this.retryAfter.delete(name);
    this.confirmed.delete(name);
  }

  async upload(connection, name) {
    // 云端可能已清理无引用附件, 不能在整个进程生命周期里跳过存在性检查.
    if ((this.confirmed.get(name) ?? 0) > Date.now() || this.images.expired.has(name) || !await this.images.has(name)) return;
    let response = await this.request(connection, name, "HEAD");
    if (response.status === 404) {
      response = await this.request(connection, name, "PUT", await this.images.read(name));
    }
    if (response.status === 410) this.images.markExpired(name);
    else if (response.ok) this.confirmed.set(name, Date.now() + CONFIRMED_MS);
    else throw new Error(`图片上传失败: HTTP ${response.status}, 请检查同步服务版本`);
  }

  async download(connection, name) {
    if (this.images.skipped[name] || this.images.expired.has(name) || (this.retryAfter.get(name) ?? 0) > Date.now()) return;
    if (await this.images.has(name)) return;
    const response = await this.request(connection, name, "GET");
    if (response.status === 410) {
      this.images.markExpired(name);
    } else if (response.status === 404) {
      // 暂时缺图与永久过期分开处理. 旧服务或手写引用不应阻塞正文同步.
      this.retryAfter.set(name, Date.now() + 60_000);
    } else {
      const data = await readBytes(response, MAX_IMAGE_BYTES);
      await this.images.put(data, name);
      this.confirmed.set(name, Date.now() + CONFIRMED_MS);
      this.retryAfter.delete(name);
    }
  }
}
