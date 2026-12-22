import { clipboard, ipcMain, Menu } from "electron";
import sharp from "sharp";
import { exportBytes } from "./actions.mjs";
import { IMAGE_FILE } from "./cleanup.mjs";
import { CloudLibrary, localInventory, removeLocal } from "./library.mjs";

function imageMenu(owner, available, restorable) {
  return new Promise((resolve) => {
    const item = (label, action, enabled = true) => ({ label, enabled, click: () => resolve(action) });
    Menu.buildFromTemplate([
      item("打开", "open", available), item("复制图片", "copy", available),
      item("复制 Markdown 引用", "reference"), item("另存为...", "save", available),
      ...(restorable ? [item("恢复到本机", "restore")] : []),
      { type: "separator" }, item("删除...", "delete", available),
    ]).popup({ window: owner, callback: () => setTimeout(() => resolve(null), 0) });
  });
}

export function registerLibraryIpc(store, images, windows, sync, flush) {
  const cloud = new CloudLibrary(sync);
  const handle = (channel, action) => ipcMain.handle(`library:${channel}`, (event, ...args) => {
    if (event.sender !== windows.mainWindow?.webContents) throw new Error("仅主窗口可以管理图片");
    return action(...args);
  });
  handle("local", () => localInventory(store, images));
  handle("cloud", () => cloud.list());
  handle("remove", (scope, revision, items) => {
    if (!Array.isArray(items) || items.some(({ name, force, noteIds }) => !IMAGE_FILE.test(name)
        || typeof force !== "boolean" || !Array.isArray(noteIds))) throw new Error("图片清单无效");
    if (scope === "cloud") return cloud.remove(revision, items);
    if (scope === "local") return removeLocal(store, images, flush, items);
    throw new Error("清理范围无效");
  });
  handle("action", async (name, action, revision) => {
    images.file(name);
    const owner = windows.mainWindow;
    const local = await images.has(name);
    if (action === "menu") action = await imageMenu(owner, local || !!revision, !local && !!revision);
    if (!action || action === "delete") return action;
    if (action === "reference") {
      clipboard.writeText(`![](images/${name})`);
      return;
    }
    if (action === "restore") {
      if (!local) await sync.transfer.restore(cloud.connection(revision), name);
      await store.save();
      return "restore";
    }
    const data = local ? await images.read(name) : await sync.transfer.readRemote(cloud.connection(revision), name);
    if (action === "thumbnail") {
      return sharp(data, { limitInputPixels: 64_000_000 }).autoOrient()
        .resize(360, 230, { fit: "inside", withoutEnlargement: true }).webp().toBuffer();
    }
    if (action === "preview") return data;
    if (["open", "copy", "save"].includes(action)) await exportBytes(owner, data, action);
  });
}
