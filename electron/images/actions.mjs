import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, shell } from "electron";
import log from "electron-log/main.js";
import sharp from "sharp";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { encodeWebp, imageName, MAX_INPUT_BYTES } from "./store.mjs";
import { readBytes } from "./transfer.mjs";

export const imageDialogs = new WeakSet();

async function chooseImages(owner, images) {
  imageDialogs.add(owner);
  try {
    const result = await dialog.showOpenDialog(owner, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif", "tif", "tiff"] }],
    });
    const names = [];
    for (const file of result.filePaths) {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_INPUT_BYTES) throw new Error("请选择不超过 64 MiB 的图片文件");
      names.push(await images.put(await encodeWebp(await readFile(file))));
    }
    return names;
  } finally {
    imageDialogs.delete(owner);
  }
}

function imageMenu(owner, missing, restorable) {
  return new Promise((resolve) => {
    const item = (label, action) => ({ label, click: () => resolve(action) });
    Menu.buildFromTemplate([
      ...(!missing ? [item("打开", "open"), item("复制图片", "copy"), item("另存为...", "save"), { type: "separator" }] : []),
      ...(restorable ? [item("重新下载图片", "restore")] : []),
      item("编辑 Markdown", "edit"),
      { type: "separator" }, item("删除图片", "delete"),
    ]).popup({ window: owner, callback: () => setTimeout(() => resolve(null), 0) });
  });
}

async function exportImage(owner, images, source, action) {
  const data = /^https?:\/\//i.test(source)
    ? await encodeWebp(await readBytes(await fetch(source, { signal: AbortSignal.timeout(20_000) }), MAX_INPUT_BYTES))
    : await images.read(source.slice(7));
  return exportBytes(owner, data, action);
}

export async function exportBytes(owner, data, action) {
  const name = imageName(data);
  if (action === "copy") {
    // 系统剪贴板需要解码后的像素, 不能复制文件名或缩放后的预览区域.
    const png = await sharp(data, { limitInputPixels: 64_000_000 }).autoOrient().png().toBuffer();
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) throw new Error("图片解码失败");
    clipboard.writeImage(image);
    return;
  }
  const filename = `Pinote-${name.slice(0, 10)}.webp`;
  if (action === "save") {
    const result = await dialog.showSaveDialog(owner, {
      defaultPath: filename,
      filters: [{ name: "WebP", extensions: ["webp"] }],
    });
    if (!result.canceled && result.filePath) await writeFile(result.filePath, data);
    return;
  }
  // 默认应用可能会修改文件, 不能直接打开附件仓库中的原件.
  const directory = await mkdtemp(path.join(app.getPath("temp"), "pinote-"));
  const file = path.join(directory, filename);
  await writeFile(file, data, { mode: 0o600 });
  const error = await shell.openPath(file);
  if (error) throw new Error(error);
}

export function registerImageIpc(images, sync) {
  ipcMain.handle("image:choose", (event) => chooseImages(BrowserWindow.fromWebContents(event.sender), images));
  ipcMain.handle("image:import", async (_event, data) => {
    if (!(data instanceof Uint8Array) || data.byteLength > MAX_INPUT_BYTES) throw new Error("图片过大或格式无效");
    return images.put(await encodeWebp(Buffer.from(data)));
  });
  ipcMain.handle("image:read", async (_event, name) => {
    try {
      return await images.read(name);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return images.expired.has(name) ? "expired" : null;
    }
  });
  ipcMain.handle("image:action", async (event, source, menu) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) return;
    const name = source.startsWith("images/") ? source.slice(7) : null;
    const missing = menu && name && !await images.has(name);
    let remote;
    if (missing && sync.isConfigured() && !sync.stopped) {
      const connection = { url: sync.getSettings().url, token: sync.token, signal: AbortSignal.timeout(1500) };
      const response = await sync.transfer.request(connection, name, "HEAD", undefined, { "x-pinote-preview": "1" }).catch(() => null);
      if (response?.status === 200) remote = connection;
    }
    if (owner.isDestroyed()) return;
    const action = menu ? await imageMenu(owner, missing, !!remote) : "open";
    if (!action || owner.isDestroyed()) return;
    if (action === "restore") {
      if (!remote || sync.stopped || remote.url !== sync.getSettings().url || remote.token !== sync.token) {
        throw new Error("同步连接已更改");
      }
      await sync.transfer.restore({ ...remote, signal: AbortSignal.timeout(30_000) }, name);
      await sync.store.save();
      return;
    }
    if (action === "edit" || action === "delete") return action;
    try {
      await exportImage(owner, images, source, action);
    } catch (error) {
      log.warn("图片导出失败", { action, message: error.message });
      throw error;
    }
  });
}
