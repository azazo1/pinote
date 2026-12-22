import { lstat } from "node:fs/promises";
import log from "electron-log/main.js";
import { IMAGE_FILE, IMAGE_GRACE_MS, managedFiles, referencedImages } from "./cleanup.mjs";

function sources(store) {
  const index = new Map();
  for (const { id, title, markdown } of store.state.notes) {
    for (const name of new Set(referencedImages(markdown))) {
      if (!index.has(name)) index.set(name, []);
      index.get(name).push({ id, title });
    }
  }
  for (const { id, name } of store.history.images()) {
    if (!index.has(name)) index.set(name, []);
    if (!index.get(name).some((note) => note.id === id)) index.get(name).push({ id, title: "历史版本" });
  }
  return index;
}

async function fileInfo(images, name) {
  const stat = await lstat(images.file(name)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat?.isFile()) return null;
  return { size: stat.size, time: stat.birthtimeMs || stat.mtimeMs, version: stat.ctimeMs };
}

export async function localInventory(store, images) {
  const files = await managedFiles(images);
  const stats = new Map();
  for (let i = 0; i < files.length; i += 64) {
    await Promise.all(files.slice(i, i + 64).map(async (name) => {
      const info = await fileInfo(images, name);
      if (info) stats.set(name, info);
    }));
  }
  const refs = sources(store);
  const names = new Set([...stats.keys(), ...refs.keys()]);
  return Array.from(names, (name) => {
    const since = images.pending[name];
    return {
      name, ...stats.get(name), notes: refs.get(name) ?? [], expired: images.expired.has(name),
      due: since ? since + IMAGE_GRACE_MS : null,
    };
  });
}

export async function removeLocal(store, images, flush, items) {
  if (!store.canCleanImages || !await flush() || !await store.save()) throw new Error("便签尚未保存");
  const files = new Set(await managedFiles(images));
  const removed = [];
  for (let i = 0; i < items.length; i += 64) {
    const batch = items.slice(i, i + 64).filter(({ name }) => files.has(name));
    const stats = await Promise.all(batch.map(({ name }) => fileInfo(images, name)));
    // 复核后直接发出删除, 中间不等待其他文件操作. 只接受确认时看到的引用集合.
    const refs = sources(store);
    await Promise.all(batch.map(async ({ name, version, noteIds, force }, index) => {
      const current = refs.get(name) ?? [];
      if (!stats[index] || stats[index].version !== version || (current.length && !force)
          || current.length !== noteIds.length || current.some(({ id }) => !noteIds.includes(id))) return;
      if (force) images.skipped[name] = true;
      try {
        if (await images.removeUnused(name)) {
          delete images.pending[name];
          removed.push(name);
          return;
        }
      } catch (error) {
        log.warn("手动删除本地图片失败", { code: error.code });
      }
      delete images.skipped[name];
    }));
  }
  if (removed.length && !await store.save()) throw new Error("图片已删除, 但无法保存同步设置");
  log.info("手动清理本地图片完成", { removed: removed.length, requested: items.length });
  return removed;
}

// 只在主进程使用同步连接, 不把凭据传给界面. 更换服务器后旧清单失效.
export class CloudLibrary {
  constructor(sync) {
    this.sync = sync;
    this.revision = 0;
  }

  connection(revision) {
    const { sync } = this;
    if (!sync.isConfigured() || sync.stopped || revision !== this.revision
        || this.url !== sync.getSettings().url || this.token !== sync.token) throw new Error("请刷新云端清单");
    return { url: this.url, token: this.token, signal: AbortSignal.timeout(15_000) };
  }

  async request(revision, items) {
    const { url, token, signal } = this.connection(revision);
    const response = await fetch(`${url}/v1/images`, {
      method: items ? "POST" : "GET", redirect: "error", signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: items ? JSON.stringify(items) : undefined,
    });
    if (!response.ok) throw new Error(`图片管理请求失败: HTTP ${response.status}`);
    return response.json();
  }

  async list() {
    const revision = ++this.revision;
    this.url = this.sync.getSettings().url;
    this.token = this.sync.token;
    if (!this.sync.isConfigured()) return null;
    const { quota, images } = await this.request(revision);
    return { revision, quota, images: images.map(({ digest, size, sequence, uploadedAt, since, notes }) => {
      const name = `${digest}.webp`;
      if (!IMAGE_FILE.test(name)) throw new Error("云端图片名称无效");
      return { name, size, version: sequence, time: uploadedAt, notes, expired: size === null,
        due: since ? since + IMAGE_GRACE_MS : null };
    }) };
  }

  async remove(revision, items) {
    const removed = [];
    for (let i = 0; i < items.length; i += 512) {
      const batch = items.slice(i, i + 512);
      const digests = await this.request(revision, batch.map(({ name, version, noteIds, force }) => ({
        digest: name.slice(0, 64), sequence: version, noteIds, force,
      })));
      const deleted = new Set(digests);
      for (const { name, force } of batch) {
        if (!deleted.has(name.slice(0, 64))) continue;
        this.sync.transfer.confirmed.delete(name);
        if (force) this.sync.transfer.images.markExpired(name);
        removed.push(name);
      }
    }
    return removed;
  }
}
