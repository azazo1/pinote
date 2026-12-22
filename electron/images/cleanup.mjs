import { lstat, readdir } from "node:fs/promises";
import log from "electron-log/main.js";

const HOUR = 60 * 60 * 1000;
export const IMAGE_GRACE_MS = 7 * 24 * HOUR;
export const IMAGE_FILE = /^[a-f0-9]{64}\.webp$/;

// 清理比上传更保守. 编辑中的 Markdown, 嵌套说明和普通链接也可能包含附件路径.
export function* referencedImages(markdown) {
  for (const match of markdown.matchAll(/images\/([a-f0-9]{64}\.webp)/g)) yield match[1];
}

export function retainImages(pending, markdown) {
  for (const name of referencedImages(markdown)) delete pending[name];
}

export async function managedFiles(images) {
  const directory = await lstat(images.directory).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!directory?.isDirectory()) return [];
  const files = await readdir(images.directory, { withFileTypes: true });
  return files.filter((entry) => entry.isFile() && IMAGE_FILE.test(entry.name)).map((entry) => entry.name);
}

export async function cleanImages(store, images, flush, now = Date.now()) {
  if (!store.canCleanImages) return 0;
  const files = await managedFiles(images);
  const pending = store.state.unreferencedImages;
  const unused = Object.fromEntries(files.map((name) => [name, pending[name] ?? now]));
  // 直接扫描全部便签, 包括草稿, 归档, 仅本地便签和冲突副本.
  for (const note of store.state.notes) retainImages(unused, note.markdown);
  for (const { name } of store.history.images()) delete unused[name];
  const names = Object.keys(unused);
  const previous = Object.keys(pending);
  const due = names.filter((name) => now - unused[name] >= IMAGE_GRACE_MS);
  if (!due.length && names.length === previous.length && names.every((name) => name in pending)) return 0;
  for (const name of previous) if (!(name in unused)) delete pending[name];
  Object.assign(pending, unused);
  if (due.length && !await flush()) return 0;
  if (!await store.save()) return 0;
  let removed = 0;
  for (const name of due) {
    // 保存窗口的未提交内容, 重新导入或同步都可能取消计时.
    if (pending[name] !== unused[name] || store.history.db.prepare("SELECT 1 FROM attachments WHERE name=?").get(name)) continue;
    try {
      await images.removeUnused(name);
    } catch (error) {
      log.warn("本地附件删除失败, 下次清理时重试", { code: error.code });
      continue;
    }
    delete pending[name];
    removed++;
  }
  if (removed) {
    await store.save();
    log.info("已清理本地无引用图片", { removed });
  }
  return removed;
}

export function scheduleImageCleanup(store, images, flush) {
  let stopped = false;
  const run = async () => {
    try {
      await cleanImages(store, images, flush);
    } catch (error) {
      log.warn("本地图片清理失败", error);
    }
    if (!stopped) timer = setTimeout(run, HOUR).unref();
  };
  let timer = setTimeout(run, 60_000).unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
