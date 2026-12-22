import { _electron as electron, expect, test, type ElectronApplication, type Page } from "playwright/test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// 主进程已有正式异常日志, 测试必须接收并检查, 不能只依赖页面断言.
let mainProcessOutput = "";
test.beforeEach(() => { mainProcessOutput = ""; });
test.afterEach(() => {
  expect(mainProcessOutput, "Pinote 主进程不得出现未捕获异常").not.toMatch(
    /主进程未捕获异常|主进程未处理的 Promise 拒绝|Uncaught Exception|UnhandledPromiseRejection/,
  );
});

async function launchTestApp(options: Parameters<typeof electron.launch>[0]) {
  const application = await electron.launch(options);
  const capture = (data: Buffer | string) => { mainProcessOutput += data.toString(); };
  application.process().stdout?.on("data", capture);
  application.process().stderr?.on("data", capture);
  return application;
}

// 便签菜单由系统原生弹出, 测试里替换 popup 以检查菜单结构并模拟点击.
async function installNoteMenuStub(app: ElectronApplication, choice: string | null) {
  await app.evaluate(({ Menu }, label) => {
    const state = globalThis as typeof globalThis & {
      __pinoteMenuLabels?: string[];
      __pinoteMenuChoice?: string | null;
      __pinoteMenuPatched?: boolean;
    };
    state.__pinoteMenuChoice = label;
    if (state.__pinoteMenuPatched) return;
    state.__pinoteMenuPatched = true;
    Menu.prototype.popup = function (options) {
      state.__pinoteMenuLabels = this.items
        .filter((item) => item.type !== "separator")
        .map((item) => item.label);
      const picked = state.__pinoteMenuChoice
        ? this.items.find((item) => item.label === state.__pinoteMenuChoice)
        : undefined;
      (picked?.click as unknown as (() => void) | undefined)?.();
      options.callback?.();
    };
  }, choice);
}

async function readNoteMenuLabels(app: ElectronApplication) {
  return app.evaluate(() => (globalThis as typeof globalThis & { __pinoteMenuLabels?: string[] }).__pinoteMenuLabels ?? []);
}

test("标题栏双击可往返折叠, 点击不会启动窗口拖动", async () => {
  const app = await launchTestApp({
    args: ["."], cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-double-click-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const main = app.windows().find((page) => page.url().includes("view=main"))!;
    const opened = app.waitForEvent("window");
    await main.locator(".main-create-button").click();
    const note = await opened;
    await note.locator(".title-input").fill("双击标题");
    const height = () => note.evaluate(() => innerHeight);
    const expandedHeight = await height();
    const gesture = await app.evaluateHandle(({ ipcMain }) => {
      const observed = { moves: 0 };
      ipcMain.on("window:move-start", () => { observed.moves++; });
      return observed;
    });
    const bar = note.locator(".title-bar");
    const checkClickThenDrag = async (collapsed: boolean) => {
      const position = { x: 24, y: 8 };
      const bounds = (await bar.boundingBox())!;
      const x = bounds.x + position.x;
      const y = bounds.y + position.y;
      await note.mouse.click(x, y);
      await note.mouse.down({ clickCount: 2 });
      await note.mouse.move(x + 20, y);
      await note.mouse.up({ clickCount: 2 });
      const state = await note.evaluate(async () => {
        const id = new URL(location.href).searchParams.get("noteId")!;
        return (await window.noteAPI.getNote(id)).note!.collapsed;
      });
      expect(state).toBe(collapsed);
    };
    await checkClickThenDrag(false);
    await bar.dblclick({ position: { x: 24, y: 8 } });
    await expect.poll(height).toBe(22);
    await checkClickThenDrag(true);
    await bar.dblclick({ position: { x: 24, y: 10 } });
    await expect.poll(height).toBe(expandedHeight);
    expect(await gesture.evaluate((observed) => observed.moves)).toBe(2);
  } finally {
    await app.close();
  }
});

test("点击已允许聚焦的便签后键盘输入跟随窗口", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-key-focus-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const main = app.windows().find((page) => page.url().includes("view=main"))!;
    async function createNote(title: string) {
      const opened = app.waitForEvent("window");
      await main.locator(".main-create-button").click();
      const page = await opened;
      await page.locator(".title-input").fill(title);
      return page;
    }
    const first = await createNote("A");
    const second = await createNote("B");
    const focusedUrl = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL());
    await expect.poll(focusedUrl).toBe(second.url());
    if (process.platform === "darwin") {
      execFileSync("osascript", ["-e", "tell application \"Finder\" to activate"]);
      await expect.poll(() => app.evaluate(({ app }) => app.isActive())).toBe(false);
    }
    // 模拟窗口收到了首次点击, 但系统仍将键盘焦点留在另一张便签或其他应用.
    await first.locator(".title-input").dispatchEvent("pointerdown", { button: 0 });
    await expect.poll(focusedUrl).toBe(first.url());
    if (process.platform === "darwin") {
      await expect.poll(() => app.evaluate(({ app }) => app.isActive())).toBe(true);
      await app.evaluate(({ Menu }) => Menu.sendActionToFirstResponder("selectAll:"));
      await expect.poll(() => first.locator(".title-input").evaluate((input: HTMLInputElement) =>
        input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0))).toBe("A");
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()!.webContents.insertText("x"));
    await expect(first.locator(".title-input")).toHaveValue(/x/);
    await expect(second.locator(".title-input")).toHaveValue("B");
  } finally {
    await app.close();
  }
});

test("新建便签聚焦标题并用回车进入内容", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-focus-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");

    await mainWindow.locator(".main-create-button").click();
    await expect.poll(() => app.windows().find((page) => page.url().includes("noteId="))).toBeTruthy();
    const noteWindow = app.windows().find((page) => page.url().includes("noteId="));
    if (!noteWindow) throw new Error("便签窗口未创建");

    const titleInput = noteWindow.locator(".title-input");
    const editorContent = noteWindow.locator(".note-editor .cm-content");
    await expect(titleInput).toBeFocused();
    await expect(titleInput).toHaveValue("");
    await titleInput.press("Enter");
    await expect(editorContent).toBeFocused();
  } finally {
    await app.close();
  }
});

test("未编辑的新便签失焦后丢弃且正式便签清空后保留", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-draft-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");

    const draftWindowCreated = app.waitForEvent("window");
    await mainWindow.locator(".main-create-button").click();
    const draftWindow = await draftWindowCreated;
    const draftId = new URL(draftWindow.url()).searchParams.get("noteId");
    if (!draftId) throw new Error("临时便签 id 不存在");
    await expect(draftWindow.locator(".title-input")).toHaveValue("");

    await draftWindow.bringToFront();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => (
      BrowserWindow.getFocusedWindow()?.webContents.getURL()
    ))).toBe(draftWindow.url());

    const savedWindowCreated = app.waitForEvent("window");
    await draftWindow.evaluate(() => window.noteAPI.createNote());
    const savedWindow = await savedWindowCreated;
    const savedId = new URL(savedWindow.url()).searchParams.get("noteId");
    if (!savedId) throw new Error("正式便签 id 不存在");
    await savedWindow.bringToFront();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => (
      BrowserWindow.getFocusedWindow()?.webContents.getURL()
    ))).toBe(savedWindow.url());
    await expect.poll(() => mainWindow.evaluate(async (id) => (
      await window.noteAPI.getNote(id)
    ).note, draftId)).toBeNull();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(0);

    await savedWindow.locator(".title-input").fill("保留内容");
    const commitGuardCreated = app.waitForEvent("window");
    await savedWindow.evaluate(() => window.noteAPI.createNote());
    const commitGuard = await commitGuardCreated;
    await commitGuard.bringToFront();
    await expect.poll(() => mainWindow.evaluate(async (id) => (
      await window.noteAPI.getNote(id)
    ).note?.title, savedId)).toBe("保留内容");

    await savedWindow.bringToFront();
    await savedWindow.locator(".title-input").fill("");
    const clearGuardCreated = app.waitForEvent("window");
    await savedWindow.evaluate(() => window.noteAPI.createNote());
    const clearGuard = await clearGuardCreated;
    await clearGuard.bringToFront();
    await expect.poll(() => mainWindow.evaluate(async (id) => {
      const note = (await window.noteAPI.getNote(id)).note;
      return note ? { title: note.title, markdown: note.markdown } : null;
    }, savedId)).toEqual({ title: "", markdown: "" });
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
  } finally {
    await app.close();
  }
});

test("Tab and Shift+Tab indent Markdown list items", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-list-indent-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("Main window was not created");

    const noteWindowCreated = app.waitForEvent("window");
    await mainWindow.locator(".main-create-button").click();
    const noteWindow = await noteWindowCreated;
    const noteId = new URL(noteWindow.url()).searchParams.get("noteId");
    if (!noteId) throw new Error("Note id is missing");

    await noteWindow.locator(".title-input").press("Enter");
    const editor = noteWindow.locator(".note-editor .cm-content");

    for (const markdown of ["- unordered", "1. ordered", "- [ ] task"]) {
      const markdownValue = () => noteWindow.evaluate(async (id) => (
        await window.noteAPI.getNote(id)
      ).note?.markdown, noteId);

      await editor.fill(markdown);
      await editor.press("End");
      await editor.press("Tab");
      await expect.poll(markdownValue).toBe(`    ${markdown}`);

      await editor.press("Tab");
      await expect.poll(markdownValue).toBe(`        ${markdown}`);

      await editor.press("Shift+Tab");
      await expect.poll(markdownValue).toBe(`    ${markdown}`);

      await editor.press("Shift+Tab");
      await expect.poll(markdownValue).toBe(markdown);
    }
  } finally {
    await app.close();
  }
});

test("便签图片粘贴, 缩放, 撤销, 编辑宽度和导出", async () => {
  const userData = path.join(tmpdir(), `pinote-images-${Date.now()}`);
  const app = await launchTestApp({
    args: ["."], cwd: path.resolve("."), env: { ...process.env, PINOTE_USER_DATA: userData },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const main = app.windows().find((page) => page.url().includes("view=main"))!;
    const created = app.waitForEvent("window");
    await main.locator(".main-create-button").click();
    const page = await created;
    await page.locator(".title-input").press("Enter");
    const id = new URL(page.url()).searchParams.get("noteId")!;
    const markdown = () => page.evaluate(async (noteId) => (await window.noteAPI.getNote(noteId)).note?.markdown, id);
    const editor = page.locator(".cm-content");
    await editor.fill("abc");
    await editor.press("End");
    const pasteImage = () => editor.evaluate(async (element) => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 80;
      canvas.getContext("2d")!.fillRect(0, 0, 140, 60);
      const png = await new Promise<Blob>((resolve) => canvas.toBlob((data) => resolve(data!)));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([png], "test.png", { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await pasteImage();
    const image = editor.locator(".cm-md-image img");
    await expect(image).toBeVisible();
    await expect.poll(markdown).toMatch(/^abc!\[\]\(images\/[a-f0-9]{64}\.webp\)$/);
    const initial = (await markdown())!;
    const original = readFileSync(path.join(userData, initial.slice(7, -1)));
    expect(original.toString("ascii", 8, 12)).toBe("WEBP");
    const loaded = await image.elementHandle();
    const handle = editor.locator(".cm-md-image-handle");
    const bounds = (await handle.boundingBox())!;
    await page.mouse.move(bounds.x + 16, bounds.y + 16);
    await page.mouse.down();
    await page.mouse.move(bounds.x - 24, bounds.y + 16, { steps: 5 });
    await page.mouse.up();
    await expect.poll(markdown).toBe(initial.replace("[]", "[120]"));
    await expect(image).toHaveCSS("height", "60px");
    expect(await loaded!.evaluate((node) => node.isConnected)).toBe(true);
    await editor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await expect.poll(markdown).toBe(initial);
    expect(await loaded!.evaluate((node) => node.isConnected)).toBe(true);
    await handle.click();
    await expect(image).toBeVisible();
    await installNoteMenuStub(app, "编辑 Markdown");
    await image.click({ button: "right" });
    await expect(editor).toContainText(initial);
    await page.keyboard.insertText("96");
    await editor.press("Control+e");
    await expect(image).toHaveCSS("width", "96px");
    await expect.poll(markdown).toBe(initial.replace("[]", "[96]"));
    await page.reload();
    await expect(image).toHaveCSS("width", "96px");
    const savePath = path.join(userData, "saved.webp");
    await app.evaluate(({ shell, dialog, clipboard }, filePath) => {
      clipboard.writeImage = (image) => { Object.assign(globalThis, { copiedSize: image.getSize() }); };
      shell.openPath = async (file) => {
        Object.assign(globalThis, { openedImage: file });
        return "";
      };
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, savePath);
    await image.dblclick();
    const opened = () => app.evaluate(() => (globalThis as typeof globalThis & { openedImage?: string }).openedImage);
    await expect.poll(opened).toBeTruthy();
    const file = (await opened())!;
    expect(path.dirname(path.dirname(file))).toBe(path.resolve(tmpdir()));
    expect(readFileSync(file).equals(original)).toBe(true);
    await installNoteMenuStub(app, "复制图片");
    await image.click({ button: "right" });
    await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, "copiedSize"))).toEqual({ width: 160, height: 80 });
    await installNoteMenuStub(app, "另存为...");
    await image.click({ button: "right" });
    await expect.poll(() => {
      try { return readFileSync(savePath).equals(original); } catch { return false; }
    }).toBe(true);

    // 同图两处引用的宽度不同, 删除第一处不能影响第二处或附件本身.
    await editor.press("Control+e");
    await pasteImage();
    const both = initial.replace("[]", "[96]") + initial.slice(3);
    await expect.poll(markdown).toBe(both);
    expect(readdirSync(path.join(userData, "images"))).toEqual([path.basename(initial.slice(7, -1))]);
    await installNoteMenuStub(app, "删除图片");
    await image.first().click({ button: "right" });
    await expect.poll(markdown).toBe(initial);
    await expect(image).toHaveCSS("width", "160px");
    expect(readFileSync(path.join(userData, initial.slice(7, -1))).equals(original)).toBe(true);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await expect.poll(markdown).toBe(both);
  } finally {
    await app.close();
  }
});

test("图片管理按内容合并, 清理跳过引用, 强删保留正文并立即更新占位", async () => {
  const userData = path.join(tmpdir(), `pinote-library-${Date.now()}`);
  const app = await launchTestApp({ args: ["."], cwd: path.resolve("."), env: { ...process.env, PINOTE_USER_DATA: userData } });
  try {
    const main = await app.firstWindow();
    const created = app.waitForEvent("window");
    await main.locator(".main-create-button").click();
    const note = await created;
    await note.locator(".title-input").fill("fixture-271");
    await note.locator(".title-input").press("Enter");
    const [name] = await note.evaluate(async () => Promise.all(["red", "green", "blue"].map(async (color) => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 300, 150);
      const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
      return window.noteAPI.importImage(new Uint8Array(await png.arrayBuffer()));
    })));
    const markdown = `![72](images/${name})`.repeat(2);
    await note.locator(".cm-content").fill(markdown);
    await expect(note.locator(".cm-md-image img").first()).toBeVisible();
    const id = new URL(note.url()).searchParams.get("noteId")!;
    const content = () => main.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id);
    await expect.poll(content).toBe(markdown);
    await main.locator(".main-images-button").click();
    const tiles = main.locator(".library-tile");
    await expect(tiles.locator("img")).toHaveCount(3);
    const search = main.locator(".image-library input[type=search]");
    await search.fill("271");
    await expect(tiles).toHaveCount(1);
    await tiles.click();
    await expect(main.locator(".library-note")).toHaveCount(1);
    await main.keyboard.press("Escape");
    await search.fill("");
    await main.locator(".library-delete").click();
    const confirm = main.locator(".library-confirm");
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(tiles).toHaveCount(1);
    expect(readdirSync(path.join(userData, "images"))).toEqual([name]);
    await main.locator(".library-pick input").check();
    await main.locator(".library-delete").click();
    await expect(confirm).toBeDisabled();
    await main.locator(".library-force").check();
    await confirm.click();
    await expect(note.locator(".cm-md-image-status:visible")).toHaveCount(2);
    expect(await content()).toBe(markdown);
    expect(readdirSync(path.join(userData, "images"))).toEqual([]);
    await main.locator(".main-images-button").click();
    await expect(main.locator(".main-note-row")).toHaveCount(1);
  } finally {
    await app.close();
  }
});

test("图片两侧和相邻图片之间可见光标并能插入文字", async () => {
  const app = await launchTestApp({
    args: ["."], cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: path.join(tmpdir(), `pinote-caret-${Date.now()}`) },
  });
  try {
    const main = await app.firstWindow();
    const created = app.waitForEvent("window");
    await main.locator(".main-create-button").click();
    const page = await created;
    await page.locator(".title-input").press("Enter");
    const editor = page.locator(".cm-content");
    const name = await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
      return window.noteAPI.importImage(new Uint8Array(await png.arrayBuffer()));
    });
    const cursor = page.locator(".cm-cursor-primary");
    const images = editor.locator(".cm-md-image img");
    const checkCaret = async (index: number, edge: "left" | "right") => {
      await expect(cursor).toBeVisible();
      await expect.poll(async () => {
        const image = (await images.nth(index).boundingBox())!;
        const caret = (await cursor.boundingBox())!;
        const box = (await editor.boundingBox())!;
        return Math.abs(caret.x - image.x - (edge === "left" ? 0 : image.width)) <= 3
          && caret.height >= 12 && caret.y < image.y + image.height && caret.y + caret.height > image.y
          && caret.x >= box.x && caret.x + caret.width <= box.x + box.width;
      }).toBe(true);
    };
    await editor.fill(`![800](images/${name})`);
    await expect(images).toBeVisible();
    await editor.press("Home");
    await checkCaret(0, "left");
    await editor.press("ArrowRight");
    await checkCaret(0, "right");
    await expect.poll(() => editor.evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBe(0);

    const ref = `![72](images/${name})`;
    // 在图片前连续输入和退格, 后面的图片都不应重建并回到加载占位状态.
    await editor.fill(ref.repeat(4));
    await expect(images).toHaveCount(4);
    await images.first().click({ position: { x: 5, y: 5 } });
    const loaded = await images.elementHandles();
    await editor.pressSequentially("abc");
    await editor.press("Backspace");
    const id = new URL(page.url()).searchParams.get("noteId")!;
    await expect.poll(() => page.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id))
      .toBe(`ab${ref.repeat(4)}`);
    for (const image of loaded) expect(await image.evaluate((node) => node.isConnected)).toBe(true);

    await editor.fill(ref + ref);
    await images.last().click({ position: { x: 60, y: 5 } });
    await checkCaret(1, "right");
    await editor.press("ArrowLeft");
    await checkCaret(0, "right");
    const between = (await cursor.boundingBox())!.x;
    await images.first().click({ position: { x: 5, y: 5 } });
    await checkCaret(0, "left");
    await editor.press("ArrowRight");
    await expect.poll(async () => (await cursor.boundingBox())?.x).toBe(between);
    await page.keyboard.insertText("中");
    await expect.poll(() => page.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id))
      .toBe(`${ref}中${ref}`);

    // 跨行按列移动时, 目标列会落在图片地址内部.
    await editor.fill(`abc\n${ref}`);
    await editor.press("Control+p");
    await editor.press("Control+e");
    await editor.press("Control+n");
    await expect(images).toBeVisible();
    await page.keyboard.insertText("前");
    await expect.poll(() => page.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id))
      .toBe(`abc\n前${ref}`);

    const missing = `![72](images/${"a".repeat(64)}.webp)`;
    await editor.fill(missing + ref);
    const placeholder = editor.locator(".cm-md-image").first().locator(".cm-md-image-status");
    await placeholder.click();
    await expect(placeholder).toBeVisible();
    await installNoteMenuStub(app, "编辑 Markdown");
    await placeholder.click({ button: "right" });
    await expect(editor).toContainText(missing);
    await expect(images).toBeVisible();
    await page.keyboard.insertText("90");
    await editor.press("Control+a");
    await expect(placeholder).toBeVisible();
    await editor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await expect(placeholder).toBeVisible();
    await page.keyboard.insertText("字");
    await expect.poll(() => page.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id))
      .toBe(`字${missing}${ref}`);
    await installNoteMenuStub(app, "删除图片");
    await placeholder.click({ button: "right" });
    await expect.poll(() => page.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id))
      .toBe(`字${ref}`);

    // 在文末放大图片, 松手时不能先缩回占位高度再跳到新的滚动位置.
    await editor.fill("abc\n".repeat(24) + ref);
    await expect(images).toBeVisible();
    const scroller = page.locator(".cm-scroller");
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const grip = (await editor.locator(".cm-md-image-handle").boundingBox())!;
    await page.mouse.move(grip.x + 12, grip.y + 12);
    await page.mouse.down();
    await page.mouse.move(grip.x + 62, grip.y + 12, { steps: 5 });
    const beforeRelease = await scroller.evaluate((el) => el.scrollTop);
    expect(beforeRelease).toBeGreaterThan(0);
    await page.mouse.up();
    await expect(images).toHaveCSS("width", "122px");
    const afterRelease = await scroller.evaluate(async (el) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return el.scrollTop;
    });
    expect(Math.abs(afterRelease - beforeRelease)).toBeLessThanOrEqual(1);
  } finally {
    await app.close();
  }
});

test("代码块和普通标识符保留下划线", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-code-block-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");

    const noteWindowCreated = app.waitForEvent("window");
    await mainWindow.locator(".main-create-button").click();
    const noteWindow = await noteWindowCreated;
    await noteWindow.locator(".title-input").press("Enter");

    const editor = noteWindow.locator(".note-editor .cm-content");
    await editor.fill("hello_world hello_world\n```ts\nhello_world hello_world\n```\n");

    await expect(noteWindow.locator(".cm-line").first()).toHaveText("hello_world hello_world");
    await expect(noteWindow.locator(".cm-md-emphasis")).toHaveCount(0);
    await expect(noteWindow.locator(".cm-md-code-block")).toHaveCount(3);
    await expect(noteWindow.locator(".cm-md-code-content")).toHaveText("hello_world hello_world");
  } finally {
    await app.close();
  }
});

test("空选区复制或剪切当前行", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-line-clipboard-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");

    const noteWindowCreated = app.waitForEvent("window");
    await mainWindow.locator(".main-create-button").click();
    const noteWindow = await noteWindowCreated;
    await noteWindow.bringToFront();
    await expect(noteWindow.locator(".title-input")).toBeFocused();
    const editor = noteWindow.locator(".note-editor .cm-content");
    await noteWindow.locator(".title-input").press("Enter");
    await editor.fill("第一行\n第二行\n第三行");
    await editor.press("ArrowUp");

    const primaryModifier = process.platform === "darwin" ? "Meta" : "Control";
    await editor.press(`${primaryModifier}+c`);
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe("第二行");
    await expect(editor.locator(".cm-line")).toHaveText(["第一行", "第二行", "第三行"]);

    await editor.press(`${primaryModifier}+x`);
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe("第二行");
    await expect(editor.locator(".cm-line")).toHaveText(["第一行", "第三行"]);
  } finally {
    await app.close();
  }
});

test("编辑侧边便签后切换应用会自动收回", async () => {
  test.skip(process.platform !== "darwin", "仅在 macOS 验证跨应用焦点切换");
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-deactivate-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");

    const noteWindowCreated = app.waitForEvent("window");
    await mainWindow.locator(".main-create-button").click();
    const noteWindow = await noteWindowCreated;
    await expect(noteWindow.locator(".title-input")).toBeFocused();
    const noteId = new URL(noteWindow.url()).searchParams.get("noteId");
    if (!noteId) throw new Error("便签 id 不存在");

    const changedMarkdown = "应用失活前修改的内容";
    await noteWindow.locator(".note-editor .cm-content").fill(changedMarkdown);
    await expect.poll(() => noteWindow.evaluate(async (id) => (
      await window.noteAPI.getNote(id)
    ).note?.markdown, noteId)).toBe(changedMarkdown);
    const dockedWindowClosed = noteWindow.waitForEvent("close");
    await noteWindow.evaluate((id) => window.noteAPI.dockNote(id), noteId);
    await dockedWindowClosed;
    await expect.poll(() => app.windows().find((page) => page.url().includes("view=shelf"))).toBeTruthy();
    const shelfWindow = app.windows().find((page) => page.url().includes("view=shelf"));
    if (!shelfWindow) throw new Error("侧边架窗口未创建");
    await shelfWindow.evaluate(() => window.noteAPI.setShelfExpanded(true));
    await expect.poll(() => shelfWindow.evaluate(() => window.innerWidth)).toBe(200);
    await shelfWindow.locator(".note-list-item").click();
    await expect(shelfWindow.locator(".shelf-editor .note-shell")).toBeVisible();
    await expect(shelfWindow.locator(".shelf-editor .note-editor .cm-content")).toHaveText(changedMarkdown);
    await expect.poll(() => shelfWindow.evaluate(() => window.innerWidth)).toBeGreaterThan(200);
    await expect.poll(() => app.evaluate(({ BrowserWindow }, id) => (
      BrowserWindow.getAllWindows().some((candidate) => candidate.webContents.getURL().includes(`noteId=${id}`))
    ), noteId)).toBe(false);

    execFileSync("osascript", ["-e", "tell application \"Finder\" to activate"]);

    await expect.poll(() => shelfWindow.evaluate(() => window.innerWidth)).toBe(36);

    await shelfWindow.bringToFront();
    await shelfWindow.getByLabel("展开侧边便签架").click();
    await expect.poll(() => shelfWindow.evaluate(() => window.innerWidth)).toBe(200);
    await shelfWindow.locator(".note-list-item").click();
    await expect.poll(() => shelfWindow.evaluate(() => window.innerWidth)).toBeGreaterThan(200);
    await expect(shelfWindow.locator(".shelf-editor .note-editor .cm-content")).toHaveText(changedMarkdown);
    await expect(shelfWindow.locator(".shelf-editor .note-editor .cm-content")).toBeFocused();
  } finally {
    await app.close();
  }
});

test("主窗口和便签窗口关键流程", async () => {
  test.setTimeout(60_000);
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-e2e-${Date.now()}` },
  });
  try {
    async function triggerShortcut(page: Page, id: string) {
      await page.bringToFront();
      // panel 的原生 focus 不保证同步发出事件. 菜单测试显式走用户选中便签的入口.
      await page.evaluate(async () => {
        const noteId = new URL(location.href).searchParams.get("noteId");
        if (!noteId) return;
        window.noteAPI.enableWindowFocus(noteId);
        // 等待随后发出的 IPC 请求, 确保聚焦消息已由主进程处理.
        await window.noteAPI.getNote(noteId);
      });
      await app.evaluate(({ BrowserWindow, Menu }, input) => {
        const target = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === input.url);
        const item = Menu.getApplicationMenu()?.getMenuItemById(input.id);
        if (!target || !item?.click) throw new Error(`快捷键菜单项不可用: ${input.id}`);
        target.focus();
        item.click(item, target, {});
      }, { id, url: page.url() });
    }

    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    expect(mainWindow).toBeTruthy();
    if (!mainWindow) throw new Error("主窗口未创建");

    const mainWorkspaceState = await app.evaluate(({ BrowserWindow }, url) => {
      const main = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url);
      return {
        platform: process.platform,
        alwaysOnTop: main?.isAlwaysOnTop(),
        visibleOnAllWorkspaces: main?.isVisibleOnAllWorkspaces(),
      };
    }, mainWindow.url());
    expect(mainWorkspaceState.alwaysOnTop).toBe(false);
    if (mainWorkspaceState.platform === "darwin") expect(mainWorkspaceState.visibleOnAllWorkspaces).toBe(false);

    await expect(mainWindow.locator(".main-shell")).toBeVisible();
    await expect(mainWindow.getByText("还没有便签")).toBeVisible();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(0);
    const accelerators = await app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu();
      const ids = [
        "open-main-window",
        "new-note",
        "close-window",
        "focus-title",
        "focus-editor",
        "toggle-collapse",
        "toggle-pin",
        "toggle-dock",
        "toggle-color-picker",
        "toggle-metadata",
        "toggle-archive",
        "focus-search",
        "open-settings",
        "sync-now",
      ];
      return Object.fromEntries(ids.map((id) => [id, menu?.getMenuItemById(id)?.accelerator ?? null]));
    });
    expect(accelerators).toEqual({
      "open-main-window": "CommandOrControl+0",
      "new-note": process.platform === "darwin" ? "Command+N" : "Control+Shift+N",
      "close-window": "CommandOrControl+W",
      "focus-title": "CommandOrControl+1",
      "focus-editor": "CommandOrControl+2",
      "toggle-collapse": "CommandOrControl+M",
      "toggle-pin": "CommandOrControl+Shift+P",
      "toggle-dock": "CommandOrControl+Shift+D",
      "toggle-color-picker": "CommandOrControl+Shift+C",
      "toggle-metadata": "CommandOrControl+Shift+T",
      "toggle-archive": "CommandOrControl+Shift+M",
      "focus-search": process.platform === "darwin" ? "Command+F" : "Control+Shift+F",
      "open-settings": "CommandOrControl+,",
      "sync-now": null,
    });
    await triggerShortcut(mainWindow, "focus-search");
    await expect(mainWindow.locator(".main-search input")).toBeFocused();

    await mainWindow.getByRole("button", { name: "打开设置" }).click();
    const settingsCenter = mainWindow.locator(".settings-center");
    await expect(settingsCenter).toBeVisible();
    await expect(settingsCenter.getByRole("heading", { name: "通用" })).toBeVisible();
    const defaultPinned = settingsCenter.getByRole("checkbox", { name: "默认置顶" });
    await expect(defaultPinned).not.toBeChecked();
    // 受控开关等待 IPC 返回后才更新, 点击后分别等待 UI 和持久化结果.
    await defaultPinned.click();
    await expect(defaultPinned).toBeChecked();
    await expect.poll(() => mainWindow.evaluate(async () => (await window.noteAPI.getAppSettings()).general.defaultNotePinned)).toBe(true);
    await defaultPinned.click();
    await expect(defaultPinned).not.toBeChecked();
    await expect.poll(() => mainWindow.evaluate(async () => (await window.noteAPI.getAppSettings()).general.defaultNotePinned)).toBe(false);
    const dockVisibilitySupported = await mainWindow.evaluate(async () => (
      await window.noteAPI.getAppSettings()
    ).general.hideDockOnMainCloseSupported);
    expect(dockVisibilitySupported).toBe(process.platform === "darwin");
    if (dockVisibilitySupported) {
      const hideDockOnClose = settingsCenter.getByRole("checkbox", { name: "关闭主窗口后隐藏 Dock 图标" });
      await expect(hideDockOnClose).not.toBeChecked();
      await hideDockOnClose.click();
      await expect(hideDockOnClose).toBeChecked();
      await expect.poll(() => mainWindow.evaluate(async () => (
        await window.noteAPI.getAppSettings()
      ).general.hideDockOnMainClose)).toBe(true);
    }

    await settingsCenter.getByRole("button", { name: "快捷键" }).click();
    const syncShortcutRow = settingsCenter.locator(".shortcut-row").filter({ hasText: "立即同步" });
    const syncRecorder = syncShortcutRow.getByRole("button", { name: "立即同步快捷键", exact: true });
    await syncRecorder.click();
    await syncRecorder.press("Control+Alt+Y");
    await expect(syncRecorder).toContainText("Ctrl+Alt+Y");
    await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("sync-now")?.accelerator)).toBe("Control+Alt+Y");

    const globalToggle = syncShortcutRow.getByRole("checkbox", { name: "全局" });
    await globalToggle.check();
    await expect.poll(() => app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered("Control+Alt+Y"))).toBe(true);
    await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("sync-now")?.accelerator ?? null)).toBeNull();
    await globalToggle.uncheck();
    await expect.poll(() => app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered("Control+Alt+Y"))).toBe(false);

    await syncRecorder.click();
    await syncRecorder.press(process.platform === "darwin" ? "Meta+N" : "Control+Shift+N");
    await expect(syncShortcutRow.getByRole("alert")).toContainText("快捷键已用于新建便签");
    await syncShortcutRow.getByRole("button", { name: "恢复立即同步默认键位" }).click();
    await expect(syncRecorder).toHaveText("未设置");

    const settingsFit = await mainWindow.evaluate(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      height: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
    }));
    expect(settingsFit.scrollWidth).toBeLessThanOrEqual(settingsFit.width);
    expect(settingsFit.scrollHeight).toBeLessThanOrEqual(settingsFit.height);
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.setSize(480, 360);
    }, mainWindow.url());
    await expect(settingsCenter.locator(".settings-nav")).toHaveCSS("flex-direction", "row");
    const compactSettingsFit = await mainWindow.evaluate(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      height: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
    }));
    expect(compactSettingsFit.scrollWidth).toBeLessThanOrEqual(compactSettingsFit.width);
    expect(compactSettingsFit.scrollHeight).toBeLessThanOrEqual(compactSettingsFit.height);
    await mainWindow.screenshot({ path: "/private/tmp/pinote-settings-compact.png" });
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.setSize(640, 500);
    }, mainWindow.url());
    await settingsCenter.getByRole("button", { name: "云同步" }).click();
    await expect(settingsCenter.getByRole("heading", { name: "云同步" })).toBeVisible();
    await mainWindow.screenshot({ path: "/private/tmp/pinote-settings-sync.png" });
    await mainWindow.getByRole("button", { name: "返回便签" }).click();
    await expect(mainWindow.locator(".main-search input")).toBeVisible();
    const trayTemplatePath = path.resolve("electron/assets/trayTemplate.png");
    const trayRetinaTemplatePath = path.resolve("electron/assets/trayTemplate@2x.png");
    const trayIconState = await app.evaluate(({ nativeImage }, input) => {
      const image = nativeImage.createFromBuffer(Buffer.from(input.standard, "base64"), { scaleFactor: 1 });
      image.addRepresentation({
        scaleFactor: 2,
        buffer: Buffer.from(input.retina, "base64"),
      });
      image.setTemplateImage(true);
      return {
        size: image.getSize(),
        scaleFactors: image.getScaleFactors(),
        template: image.isTemplateImage(),
      };
    }, {
      standard: readFileSync(trayTemplatePath).toString("base64"),
      retina: readFileSync(trayRetinaTemplatePath).toString("base64"),
    });
    expect(trayIconState.size).toEqual({ width: 16, height: 16 });
    expect(trayIconState.scaleFactors).toEqual(expect.arrayContaining([1, 2]));
    expect(trayIconState.template).toBe(true);
    await mainWindow.screenshot({ path: "/private/tmp/pinote-main-empty.png" });

    await mainWindow.locator(".main-create-button").click();
    await expect.poll(() => app.windows().filter((page) => page.url().includes("noteId=")).length).toBe(1);
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(0);
    let window = app.windows().find((page) => page.url().includes("noteId="));
    expect(window).toBeTruthy();
    if (!window) throw new Error("便签窗口未创建");
    const firstNoteUrl = window.url();
    const firstNoteId = new URL(firstNoteUrl).searchParams.get("noteId");
    if (!firstNoteId) throw new Error("便签 id 不存在");
    window.on("console", (message) => {
      if (message.type() === "error") console.error(`renderer console: ${message.text()}`);
    });
    window.on("pageerror", (error) => console.error(`renderer pageerror: ${error.message}`));

    const shell = window.locator(".note-shell");
    await expect(shell).toBeVisible();
    await expect(window.locator(".title-input")).toBeVisible();
    await expect(window.locator(".note-editor .cm-content")).toBeVisible();
    await expect(window.locator(".note-footer")).toBeVisible();
    await triggerShortcut(window, "focus-title");
    await expect(window.locator(".title-input")).toBeFocused();
    await triggerShortcut(window, "focus-editor");
    await expect(window.locator(".note-editor .cm-content")).toBeFocused();
    await triggerShortcut(window, "toggle-color-picker");
    await expect(window.locator(".color-picker")).toBeVisible();
    await triggerShortcut(window, "toggle-color-picker");
    await expect(window.locator(".color-picker")).toHaveCount(0);

    const workspaceState = await app.evaluate(({ BrowserWindow }, url) => {
      const noteWindow = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url);
      return {
        platform: process.platform,
        wayland: process.platform === "linux" && (Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE?.toLowerCase() === "wayland"),
        visibleOnAllWorkspaces: noteWindow?.isVisibleOnAllWorkspaces(),
        alwaysOnTop: noteWindow?.isAlwaysOnTop(),
        resizable: noteWindow?.isResizable(),
      };
    }, window.url());
    if (workspaceState.platform === "darwin") expect(workspaceState.visibleOnAllWorkspaces).toBe(true);
    expect(workspaceState.alwaysOnTop).toBe(false);

    const resizeEdges = window.locator(".window-resize-handle");
    if (workspaceState.wayland) {
      await expect(resizeEdges).toHaveCount(0);
      expect(workspaceState.resizable).toBe(true);
    } else {
      await expect(resizeEdges).toHaveCount(7);
      await expect(window.locator('[data-resize-edge="ne"]')).toHaveCount(0);
      expect(workspaceState.resizable).toBe(false);
      const overlappingEdges = await window.evaluate(() => {
        const actions = document.querySelector(".window-actions")?.getBoundingClientRect();
        if (!actions) return ["missing-actions"];
        return [...document.querySelectorAll<HTMLElement>(".window-resize-handle")]
          .filter((handle) => {
            const bounds = handle.getBoundingClientRect();
            return bounds.left < actions.right && bounds.right > actions.left && bounds.top < actions.bottom && bounds.bottom > actions.top;
          })
          .map((handle) => handle.dataset.resizeEdge ?? "unknown");
      });
      expect(overlappingEdges).toEqual([]);

      const eastHandle = window.locator('[data-resize-edge="e"]');
      const eastBounds = await eastHandle.boundingBox();
      if (!eastBounds) throw new Error("右侧调整句柄不可用");
      const initialWidth = await window.evaluate(() => window.innerWidth);
      await window.mouse.move(eastBounds.x + 2, eastBounds.y + eastBounds.height / 2);
      await window.mouse.down();
      await window.mouse.move(eastBounds.x + 4, eastBounds.y + eastBounds.height / 2);
      await window.mouse.move(eastBounds.x + 26, eastBounds.y + eastBounds.height / 2, { steps: 4 });
      await window.mouse.up();
      await expect.poll(() => window.evaluate(() => window.innerWidth)).toBe(initialWidth + 24);
    }

    const fit = await window.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
    }));
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.width);
    expect(fit.scrollHeight).toBeLessThanOrEqual(fit.height);

    await window.locator(".title-input").fill("QA 便签");
    const editor = window.locator(".note-editor .cm-content");
    await editor.fill("- [ ] ");
    await editor.press("Home");
    await editor.press("Control+f");
    await editor.pressSequentially("abcd");
    await expect.poll(() => window.evaluate(async (id) => {
      return (await window.noteAPI.getNote(id)).note?.markdown;
    }, firstNoteId)).toBe("- [ ] abcd");
    await editor.fill("- [ ]");
    await editor.press("End");
    await editor.press("Space");
    const firstSpaceCaretX = await window.evaluate(() => window.getSelection()?.getRangeAt(0).getBoundingClientRect().x);
    await editor.press("Space");
    const secondSpaceCaretX = await window.evaluate(() => window.getSelection()?.getRangeAt(0).getBoundingClientRect().x);
    expect(firstSpaceCaretX).toBeDefined();
    expect(secondSpaceCaretX).toBeDefined();
    expect(secondSpaceCaretX).toBeGreaterThan((firstSpaceCaretX ?? 0) + 1);
    await editor.fill("# QA\n\n- [ ] item with enough content to wrap onto another line in a compact note\n\n**bold**\n\nTags #Rust");
    const flushSucceeded = await app.evaluate(({ BrowserWindow, ipcMain }, url) => new Promise<boolean>((resolve) => {
      const target = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url);
      if (!target) {
        resolve(false);
        return;
      }
      const requestId = `e2e-flush-${Date.now()}`;
      const timeout = setTimeout(() => {
        ipcMain.removeListener("note:flush-complete", onComplete);
        resolve(false);
      }, 2_000);
      function onComplete(event: Electron.IpcMainEvent, receivedId: string, succeeded: boolean) {
        if (event.sender.id !== target.webContents.id || receivedId !== requestId) return;
        clearTimeout(timeout);
        ipcMain.removeListener("note:flush-complete", onComplete);
        resolve(succeeded);
      }
      ipcMain.on("note:flush-complete", onComplete);
      target.webContents.send("note:flush-request", requestId);
    }), window.url());
    expect(flushSucceeded).toBe(true);
    await expect(window.locator(".cm-md-heading-1")).toBeVisible();
    const inlineTag = window.locator(".cm-md-tag").filter({ hasText: "#Rust" });
    await expect(inlineTag).toBeVisible();
    await expect(inlineTag).toHaveCSS("font-weight", "620");
    await expect.poll(() => window.evaluate(async (id) => {
      return (await window.noteAPI.getNote(id)).note?.tags;
    }, firstNoteId)).toContain("Rust");
    const taskLine = window.locator(".cm-line").filter({ hasText: "item" });
    await taskLine.click();
    const taskCheckbox = taskLine.locator(".cm-md-task-checkbox");
    const taskMarker = taskLine.locator(".cm-md-task-marker");
    await expect(taskCheckbox).toBeVisible();
    await expect(taskMarker).toHaveCSS("display", "inline-flex");
    await expect(taskMarker).toHaveCSS("align-items", "center");
    await expect(taskMarker).toHaveCSS("width", "16px");
    await expect(taskCheckbox).toHaveCSS("appearance", "none");
    await expect(taskCheckbox).toHaveCSS("width", "12px");
    await expect(taskCheckbox).toHaveCSS("height", "12px");
    await expect(taskCheckbox).toHaveCSS("border-radius", "3px");
    await expect(taskLine).toHaveCSS("padding-left", "16px");
    await expect(taskLine).toHaveCSS("text-indent", "-16px");
    await expect(taskLine).not.toContainText("- [ ]");
    await window.screenshot({ path: "/private/tmp/pinote-task-unchecked.png" });
    await taskCheckbox.click();
    await expect(taskCheckbox).toBeChecked();
    await expect(taskLine).toHaveCSS("text-decoration-line", "line-through");
    await expect(taskLine).not.toContainText("- [x]");
    await expect.poll(() => window.evaluate(async (id) => {
      return (await window.noteAPI.getNote(id)).note?.markdown;
    }, firstNoteId)).toContain("- [x] item");
    await taskCheckbox.click();
    await expect(taskCheckbox).not.toBeChecked();
    await expect(taskLine).toHaveCSS("text-decoration-line", "none");
    await expect.poll(() => window.evaluate(async (id) => {
      return (await window.noteAPI.getNote(id)).note?.markdown;
    }, firstNoteId)).toContain("- [ ] item");
    await taskCheckbox.click();
    await expect(taskCheckbox).toBeChecked();
    await expect(mainWindow.getByText("QA 便签")).toBeVisible();
    await window.screenshot({ path: "/private/tmp/pinote-expanded.png" });

    await triggerShortcut(window, "toggle-metadata");
    const metadataPanel = window.locator(".note-metadata-panel");
    await expect(metadataPanel).toBeVisible();
    await metadataPanel.getByLabel("便签分组").fill("Work");
    await metadataPanel.getByLabel("便签分组").press("Enter");
    await metadataPanel.getByLabel("便签分组").fill("Ignored");
    await metadataPanel.getByLabel("便签分组").press("Escape");
    await expect(metadataPanel.getByLabel("便签分组")).toHaveValue("Work");
    await metadataPanel.getByLabel("添加标签").fill("#Electron");
    await metadataPanel.getByLabel("添加标签").press("Enter");
    await expect(metadataPanel.getByText("#Rust", { exact: true })).toBeVisible();
    await expect(metadataPanel.getByText("#Electron", { exact: true })).toBeVisible();
    await window.screenshot({ path: "/private/tmp/pinote-metadata-panel.png" });
    await metadataPanel.getByLabel("关闭分组与标签").click();
    await expect.poll(() => window.evaluate(async (id) => {
      const note = (await window.noteAPI.getNote(id)).note;
      return note ? { groupName: note.groupName, tags: note.tags } : null;
    }, firstNoteId)).toMatchObject({ groupName: "Work", tags: expect.arrayContaining(["Electron", "Rust"]) });
    await expect(mainWindow.locator(".main-note-group")).toHaveText("Work");
    await expect(mainWindow.locator(".main-note-tag")).toHaveCount(2);

    await triggerShortcut(window, "toggle-pin");
    await expect(window.getByLabel("置顶")).toHaveClass(/is-active/);
    await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.isAlwaysOnTop();
    }, window.url())).toBe(true);
    await triggerShortcut(window, "toggle-pin");
    await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.isAlwaysOnTop();
    }, window.url())).toBe(false);

    await installNoteMenuStub(app, null);
    await window.getByLabel("便签操作").click();
    await expect.poll(() => readNoteMenuLabels(app)).toEqual([
      "新建便签", "便签颜色", "打开主窗口", "云同步", "仅保留在本机", "标记完成", "删除便签",
    ]);
    await window.screenshot({ path: "/private/tmp/pinote-note-menu.png" });
    await installNoteMenuStub(app, "便签颜色");
    await window.getByLabel("便签操作").click();
    await expect(window.locator(".color-picker")).toBeVisible();
    await window.locator(".color-swatch").first().click();
    await expect(window.locator(".color-picker")).toHaveCount(0);
    await installNoteMenuStub(app, "云同步");
    await window.getByLabel("便签操作").click();
    await expect(window.locator(".sync-panel")).toBeVisible();
    await window.screenshot({ path: "/private/tmp/pinote-sync-panel.png" });
    await window.locator(".sync-panel").getByLabel("关闭", { exact: true }).click();

    await triggerShortcut(window, "new-note");
    await expect.poll(() => app.windows().filter((page) => page.url().includes("noteId=")).length).toBe(2);
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    let secondWindow = app.windows().find((page) => page.url().includes("noteId=") && page.url() !== firstNoteUrl);
    expect(secondWindow).toBeTruthy();
    if (!secondWindow) throw new Error("第二张便签窗口未创建");
    const secondNoteId = new URL(secondWindow.url()).searchParams.get("noteId");
    if (!secondNoteId) throw new Error("第二张便签 id 不存在");
    await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.isVisible();
    }, secondWindow.url())).toBe(true);
    await secondWindow.locator(".title-input").fill("第二张便签");
    await expect.poll(() => secondWindow.evaluate(async (id) => (
      await window.noteAPI.getNote(id)
    ).note?.title, secondNoteId)).toBe("第二张便签");
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(2);

    const search = mainWindow.getByLabel("搜索便签");
    await search.fill("#Rust");
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    await search.fill("");
    await mainWindow.getByRole("button", { name: /Work 1/ }).click();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    await mainWindow.locator(".main-tag-filter").filter({ hasText: "Rust" }).click();
    await mainWindow.locator(".main-tag-filter").filter({ hasText: "Electron" }).click();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    await mainWindow.getByRole("button", { name: /全部 2/ }).click();
    await mainWindow.getByRole("button", { name: "清除", exact: true }).click();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(2);
    await mainWindow.screenshot({ path: "/private/tmp/pinote-main-metadata.png" });

    const snapFixture = await app.evaluate(({ BrowserWindow, screen }, input) => {
      const first = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === input.firstUrl);
      const second = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === input.secondUrl);
      if (!first || !second) throw new Error("磁吸测试窗口不存在");
      const area = screen.getDisplayMatching(first.getBounds()).workArea;
      const firstWidth = 360;
      const firstHeight = 300;
      const secondWidth = 253;
      const secondHeight = 220;
      const secondX = Math.min(area.x + 600, area.x + area.width - secondWidth - 30);
      const targetY = Math.min(area.y + 140, area.y + area.height - firstHeight - 30);
      first.setBounds({ x: secondX - firstWidth - 50, y: targetY + 40, width: firstWidth, height: firstHeight });
      second.setBounds({ x: secondX, y: targetY, width: secondWidth, height: secondHeight });
      return {
        attachedX: secondX - firstWidth,
        targetY,
        nearX: secondX - firstWidth - 8,
        nearY: targetY + 6,
        freeX: secondX - firstWidth - 60,
        freeY: targetY + 50,
        secondX,
        secondY: targetY,
        secondWidth,
        secondHeight,
      };
    }, { firstUrl: window.url(), secondUrl: secondWindow.url() });

    await window.evaluate(({ id, x, y }) => {
      // 程序化移动绕过 pointerdown, 补上真实拖动会经过的交互聚焦入口.
      window.noteAPI.enableWindowFocus(id);
      window.noteAPI.beginWindowMove(id);
      window.noteAPI.moveWindow(id, x, y, x, y);
    }, {
      id: firstNoteId,
      x: snapFixture.nearX,
      y: snapFixture.nearY,
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.getBounds();
    }, window.url())).toMatchObject({ x: snapFixture.attachedX, y: snapFixture.targetY });

    await window.evaluate(({ id, x, y }) => {
      window.noteAPI.moveWindow(id, x, y, x, y);
      window.noteAPI.endWindowMove(id);
    }, {
      id: firstNoteId,
      x: snapFixture.freeX,
      y: snapFixture.freeY,
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.getBounds();
    }, window.url())).toMatchObject({ x: snapFixture.freeX, y: snapFixture.freeY });

    await app.evaluate(({ BrowserWindow }, input) => {
      BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === input.url)?.setSize(input.width, input.height);
    }, { url: window.url(), width: 360, height: 300 });
    await expect.poll(() => window.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))).toEqual({ width: 360, height: 300 });
    await triggerShortcut(window, "toggle-color-picker");
    await expect(window.locator(".color-picker")).toBeVisible();
    await triggerShortcut(window, "toggle-collapse");
    await expect(shell).toHaveClass(/is-collapsed/);
    await expect(window.locator(".color-picker")).toHaveCount(0);
    await window.waitForTimeout(150);
    const collapsedSize = await window.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    expect(collapsedSize).toEqual({ width: 253, height: 22 });
    await window.screenshot({ path: "/private/tmp/pinote-collapsed.png" });

    await triggerShortcut(window, "toggle-collapse");
    await expect.poll(() => window.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))).toEqual({ width: 360, height: 300 });
    const resizable = await app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.isResizable();
    }, window.url());
    expect(resizable).toBe(workspaceState.wayland);

    const readNoteDockState = (page: Page, id: string) => page.evaluate(async (noteId) => {
      return (await window.noteAPI.getNote(noteId)).note?.dockState;
    }, id);

    const firstDockedWindowClosed = window.waitForEvent("close");
    await triggerShortcut(window, "toggle-dock");
    await firstDockedWindowClosed;
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=shelf"))).toBe(true);
    const shelf = app.windows().find((page) => page.url().includes("view=shelf"));
    expect(shelf).toBeTruthy();
    if (!shelf) throw new Error("侧边架窗口未创建");
    await expect(shelf.locator(".shelf-handle")).toBeAttached();

    const shelfWorkspaceState = await app.evaluate(({ BrowserWindow }) => {
      const shelfWindow = BrowserWindow.getAllWindows()
        .find((candidate) => candidate.webContents.getURL().includes("view=shelf"));
      return {
        platform: process.platform,
        alwaysOnTop: shelfWindow?.isAlwaysOnTop(),
        visibleOnAllWorkspaces: shelfWindow?.isVisibleOnAllWorkspaces(),
      };
    });
    expect(shelfWorkspaceState.alwaysOnTop).toBe(true);
    if (shelfWorkspaceState.platform === "darwin") expect(shelfWorkspaceState.visibleOnAllWorkspaces).toBe(true);
    await expect.poll(() => readNoteDockState(shelf, firstNoteId)).toBe("shelf");
    await expect.poll(() => readNoteDockState(secondWindow, secondNoteId)).toBe("free");
    await expect.poll(() => app.evaluate(({ BrowserWindow }, id) => (
      BrowserWindow.getAllWindows().some((candidate) => candidate.webContents.getURL().includes(`noteId=${id}`))
    ), firstNoteId)).toBe(false);
    await expect.poll(() => shelf.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))).toEqual({
      width: 36,
      height: 36,
    });

    await shelf.getByLabel("展开侧边便签架").click();
    await expect.poll(() => shelf.evaluate(() => window.innerWidth)).toBe(200);
    await shelf.locator(".note-list-row").filter({ hasText: "QA 便签" }).locator(".note-list-item").click();
    await expect.poll(() => shelf.evaluate(() => window.innerWidth)).toBeGreaterThan(200);
    await expect(shelf.locator(".shelf-editor .title-input")).toHaveValue("QA 便签");
    await expect(shelf.locator(".shelf-editor .note-editor .cm-content")).toBeVisible();
    await triggerShortcut(shelf, "focus-title");
    await expect(shelf.locator(".shelf-editor .title-input")).toBeFocused();

    const shelfMarkdown = "固定侧边工作区内容";
    await shelf.locator(".shelf-editor .note-editor .cm-content").fill(shelfMarkdown);
    await expect.poll(() => shelf.evaluate(async (id) => (
      await window.noteAPI.getNote(id)
    ).note?.markdown, firstNoteId)).toBe(shelfMarkdown);

    const secondDockedWindowClosed = secondWindow.waitForEvent("close");
    await secondWindow.getByLabel("收纳到侧边").click();
    await secondDockedWindowClosed;
    await expect(shelf.locator(".note-list-item")).toHaveCount(2);
    await shelf.locator(".note-list-row").filter({ hasText: "第二张便签" }).locator(".note-list-item").click();
    await expect(shelf.locator(".shelf-editor .title-input")).toHaveValue("第二张便签");
    await shelf.locator(".note-list-row").filter({ hasText: "QA 便签" }).locator(".note-list-item").click();
    await expect(shelf.locator(".shelf-editor .note-editor .cm-content")).toHaveText(shelfMarkdown);

    const firstDetachedWindowCreated = app.waitForEvent("window");
    await shelf.locator(".shelf-editor").getByLabel("移出侧边").click();
    window = await firstDetachedWindowCreated;
    await window.waitForLoadState("domcontentloaded");
    expect(new URL(window.url()).searchParams.get("noteId")).toBe(firstNoteId);
    await expect(window.locator(".title-input")).toHaveValue("QA 便签");
    await expect.poll(() => readNoteDockState(window, firstNoteId)).toBe("free");

    await shelf.locator(".note-list-row").filter({ hasText: "第二张便签" }).locator(".note-list-item").click();
    await expect(shelf.locator(".shelf-editor .title-input")).toHaveValue("第二张便签");
    const secondDetachedWindowCreated = app.waitForEvent("window");
    await shelf.locator(".shelf-editor").getByLabel("移出侧边").click();
    secondWindow = await secondDetachedWindowCreated;
    await secondWindow.waitForLoadState("domcontentloaded");
    expect(new URL(secondWindow.url()).searchParams.get("noteId")).toBe(secondNoteId);
    await expect.poll(() => readNoteDockState(secondWindow, secondNoteId)).toBe("free");
    await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
      return BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url)?.getBounds();
    }, secondWindow.url())).toEqual({
      x: snapFixture.secondX,
      y: snapFixture.secondY,
      width: snapFixture.secondWidth,
      height: snapFixture.secondHeight,
    });
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=shelf"))).toBe(false);

    const firstClosed = window.waitForEvent("close");
    await triggerShortcut(window, "close-window");
    await firstClosed;
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(2);
    const closedRow = mainWindow.locator(".main-note-row").filter({ hasText: "QA 便签" });
    await expect(closedRow).toHaveCount(1);
    await expect(closedRow.locator(".main-note-open-state")).toHaveCount(0);

    const reopenedFirstWindow = app.waitForEvent("window");
    await closedRow.locator(".main-note-open").click();
    const reopenedWindow = await reopenedFirstWindow;
    await reopenedWindow.waitForLoadState("domcontentloaded");
    expect(new URL(reopenedWindow.url()).searchParams.get("noteId")).toBe(firstNoteId);
    await expect(reopenedWindow.locator(".title-input")).toHaveValue("QA 便签");

    await app.evaluate(({ dialog }) => {
      Object.defineProperty(dialog, "showMessageBox", {
        configurable: true,
        value: async () => ({ response: 1, checkboxChecked: false }),
      });
    });
    const secondClosed = secondWindow.waitForEvent("close");
    await installNoteMenuStub(app, "删除便签");
    await secondWindow.getByLabel("便签操作").click();
    await expect.poll(() => mainWindow.evaluate(async (id) => {
      return (await window.noteAPI.getNote(id)).note;
    }, secondNoteId)).toBeNull();
    await secondClosed;
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    await expect(mainWindow.getByText("QA 便签")).toBeVisible();
    await mainWindow.screenshot({ path: "/private/tmp/pinote-main.png" });

    const readMainState = () => app.evaluate(({ BrowserWindow }, url) => {
      const main = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url);
      return { visible: main?.isVisible(), minimized: main?.isMinimized(), destroyed: main?.isDestroyed() };
    }, mainWindow.url());
    await triggerShortcut(mainWindow, "close-window");
    await expect.poll(readMainState).toMatchObject({ visible: false, minimized: false, destroyed: false });
    expect(mainWindow.isClosed()).toBe(false);
    if (process.platform === "darwin") {
      await expect.poll(() => app.evaluate(({ app }) => app.dock.isVisible())).toBe(false);
    }

    await triggerShortcut(reopenedWindow, "open-main-window");
    await expect.poll(readMainState).toMatchObject({ visible: true, minimized: false, destroyed: false });
    if (process.platform === "darwin") {
      await expect.poll(() => app.evaluate(({ app }) => app.dock.isVisible())).toBe(true);
    }
  } finally {
    await app.close();
  }
});

test("版本历史可预览并恢复已删除便签", async () => {
  const folder = path.join(tmpdir(), `pinote-versions-${Date.now()}`);
  const launch = () => launchTestApp({ args: ["."], cwd: path.resolve("."), env: { ...process.env, PINOTE_USER_DATA: folder } });
  let app = await launch();
  try {
    let main = await app.firstWindow();
    await main.waitForURL(/view=main/);
    await app.evaluate(({ dialog }) => {
      Object.defineProperty(dialog, "showMessageBox", { configurable: true, value: async () => ({ response: 1 }) });
    });
    const opened = app.waitForEvent("window");
    await main.locator(".main-create-button").click();
    const note = await opened;
    await note.locator(".title-input").fill("历史恢复");
    const id = new URL(note.url()).searchParams.get("noteId")!;
    await expect.poll(() => main.evaluate(async () => (await window.noteAPI.listNotes()).length)).toBe(1);
    const markdown = "历史正文😀\r\n第二行\n".repeat(512);
    await main.evaluate(({ id, markdown }) => window.noteAPI.updateNote(id, { markdown }), { id, markdown });
    await main.evaluate((id) => window.noteAPI.deleteNote(id), id);
    expect(await main.evaluate(() => window.noteAPI.listNotes())).toHaveLength(0);
    // 重启后从打包运行时的压缩记录恢复, 不能依赖主进程缓存.
    await app.close();
    app = await launch();
    main = await app.firstWindow();
    await main.waitForURL(/view=main/);
    await main.locator(".main-icon-button.sync-idle").click();
    await main.locator(".version-history .settings-heading-with-action button").click();
    await main.locator(".version-entry > button:enabled").click();
    await expect(main.locator(".version-preview")).toBeVisible();
    await main.locator(".version-preview button").click();
    await expect.poll(() => main.evaluate(() => window.noteAPI.listNotes())).toMatchObject([{ id, title: "历史恢复" }]);
    expect(await main.evaluate(async (id) => (await window.noteAPI.getNote(id)).note?.markdown, id)).toBe(markdown);
  } finally {
    await app.close();
  }
});

test("归档便签显示 checkbox 并可恢复", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-archive-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");
    const noteWindowCreated = app.waitForEvent("window");
    await mainWindow.locator(".main-create-button").click();
    const noteWindow = await noteWindowCreated;
    await noteWindow.waitForLoadState("domcontentloaded");
    const noteId = new URL(noteWindow.url()).searchParams.get("noteId");
    if (!noteId) throw new Error("便签 id 不存在");

    await noteWindow.bringToFront();
    await expect(noteWindow.locator(".title-input")).toBeFocused();
    await noteWindow.locator(".title-input").fill("归档测试");
    await app.evaluate(({ BrowserWindow, Menu }, url) => {
      const target = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url);
      const item = Menu.getApplicationMenu()?.getMenuItemById("toggle-archive");
      if (!target || !item?.click) throw new Error("归档快捷键菜单项不可用");
      target.focus();
      item.click(item, target, {});
    }, noteWindow.url());

    const checkbox = noteWindow.locator(".note-archive-checkbox");
    await expect(checkbox).toBeChecked();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(0);
    await mainWindow.locator(".main-note-view button").nth(1).click();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    await noteWindow.screenshot({ path: "/private/tmp/pinote-archive.png" });

    await checkbox.click();
    await expect(checkbox).toHaveCount(0);
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(0);
    await mainWindow.locator(".main-note-view button").first().click();
    await expect(mainWindow.locator(".main-note-row")).toHaveCount(1);
    await expect.poll(() => noteWindow.evaluate(async (id) => (
      (await window.noteAPI.getNote(id)).note?.archivedAt
    ), noteId)).toBeNull();
  } finally {
    await app.close();
  }
});

test("主窗口确认退出并保存待写入内容", async () => {
  const userData = `/private/tmp/pinote-quit-e2e-${Date.now()}`;
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: userData },
  });
  let exited = false;
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");
    const quitButton = mainWindow.locator(".main-quit-button");
    await expect(quitButton).toBeVisible();
    await expect(quitButton).toHaveCSS("width", "32px");

    await mainWindow.locator(".main-create-button").click();
    await expect.poll(() => app.windows().some((page) => page.url().includes("noteId="))).toBe(true);
    const noteWindow = app.windows().find((page) => page.url().includes("noteId="));
    if (!noteWindow) throw new Error("便签窗口未创建");
    const noteId = new URL(noteWindow.url()).searchParams.get("noteId");
    if (!noteId) throw new Error("便签 id 不存在");
    await noteWindow.locator(".title-input").fill("退出保存验证");
    await noteWindow.locator(".note-editor .cm-content").fill("尚未完成防抖保存的内容");

    await app.evaluate(({ dialog }) => {
      const state = globalThis as typeof globalThis & {
        __pinoteQuitDialogCount?: number;
        __pinoteQuitDialogOwner?: string;
        __pinoteQuitDialogResponse?: number;
      };
      state.__pinoteQuitDialogCount = 0;
      state.__pinoteQuitDialogOwner = "";
      state.__pinoteQuitDialogResponse = 0;
      Object.defineProperty(dialog, "showMessageBox", {
        configurable: true,
        value: async (owner: Electron.BrowserWindow) => {
          state.__pinoteQuitDialogCount = (state.__pinoteQuitDialogCount ?? 0) + 1;
          state.__pinoteQuitDialogOwner = owner.webContents.getURL();
          return { response: state.__pinoteQuitDialogResponse ?? 0, checkboxChecked: false };
        },
      });
    });

    expect(await noteWindow.evaluate(() => window.noteAPI.requestQuit())).toBe(false);
    expect(await app.evaluate(() => (
      globalThis as typeof globalThis & { __pinoteQuitDialogCount?: number }
    ).__pinoteQuitDialogCount)).toBe(0);

    await quitButton.click();
    await expect.poll(() => app.evaluate(() => (
      globalThis as typeof globalThis & { __pinoteQuitDialogCount?: number }
    ).__pinoteQuitDialogCount)).toBe(1);
    expect(await app.evaluate(() => (
      globalThis as typeof globalThis & { __pinoteQuitDialogOwner?: string }
    ).__pinoteQuitDialogOwner)).toContain("view=main");
    const cancelledState = await app.evaluate(({ BrowserWindow }, url) => {
      const main = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL() === url);
      return { visible: main?.isVisible(), destroyed: main?.isDestroyed() };
    }, mainWindow.url());
    expect(cancelledState).toEqual({ visible: true, destroyed: false });
    await expect(quitButton).toBeEnabled();

    await app.evaluate(() => {
      const state = globalThis as typeof globalThis & { __pinoteQuitDialogResponse?: number };
      state.__pinoteQuitDialogResponse = 1;
    });
    const pendingMarkdown = `退出前即时内容 ${Date.now()}`;
    await noteWindow.locator(".note-editor .cm-content").fill(pendingMarkdown);
    const beforeQuit = await noteWindow.evaluate(async (id) => (await window.noteAPI.getNote(id)).note, noteId);
    expect(beforeQuit?.markdown).not.toBe(pendingMarkdown);
    const process = app.process();
    const exitPromise = new Promise<number | null>((resolve) => {
      if (process.exitCode !== null) resolve(process.exitCode);
      else process.once("exit", (code) => resolve(code));
    });
    await quitButton.dispatchEvent("click");
    expect(await exitPromise).toBe(0);
    exited = true;

    const restored = await electron.launch({
      args: ["."],
      cwd: path.resolve("."),
      env: { ...process.env, PINOTE_USER_DATA: userData },
    });
    try {
      await expect.poll(() => restored.windows().some((page) => page.url().includes("view=main"))).toBe(true);
      const restoredMain = restored.windows().find((page) => page.url().includes("view=main"));
      if (!restoredMain) throw new Error("恢复后的主窗口未创建");
      await expect(restoredMain.getByText("退出保存验证")).toBeVisible();
      const restoredNote = await restoredMain.evaluate(async (id) => (await window.noteAPI.getNote(id)).note, noteId);
      expect(restoredNote?.markdown).toBe(pendingMarkdown);
    } finally {
      await restored.close();
    }
  } finally {
    if (!exited) await app.close();
  }
});

test("主窗口状态栏可打开更新窗口", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-update-e2e-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const mainWindow = app.windows().find((page) => page.url().includes("view=main"));
    if (!mainWindow) throw new Error("主窗口未创建");
    await expect(mainWindow.locator(".main-status-bar")).toBeVisible();

    const updateWindowCreated = app.waitForEvent("window");
    await mainWindow.evaluate(() => window.noteAPI.openUpdateWindow());
    const updateWindow = await updateWindowCreated;
    expect(updateWindow.url()).toContain("view=update");
    await expect(updateWindow.locator(".update-shell")).toBeVisible();
    await expect(updateWindow.locator(".update-current")).toBeVisible();
    await expect(updateWindow.locator(".update-auto-check")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("菜单命令作用在最后点击的便签上", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-active-note-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const main = app.windows().find((page) => page.url().includes("view=main"))!;
    async function createNote(title: string) {
      const opened = app.waitForEvent("window");
      await main.locator(".main-create-button").click();
      const page = await opened;
      await page.locator(".title-input").fill(title);
      return page;
    }
    const first = await createNote("A");
    const second = await createNote("B");
    await first.locator(".note-editor .cm-content").click();
    await first.keyboard.type("alpha");
    // 用户最后操作的是第二张便签, 键盘焦点仍可能留在第一张.
    await second.locator(".note-editor .cm-content").dispatchEvent("pointerdown", { button: 0 });
    const focusedUrl = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL());
    await expect.poll(focusedUrl).toBe(second.url());

    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById("close-window")!.click());
    await expect.poll(() => app.windows().includes(second)).toBe(false);
    await expect(first.locator(".note-editor .cm-content")).toHaveText("alpha");
  } finally {
    await app.close();
  }
});

test("半透明避让保持原窗口和编辑历史, 解除后恢复显示与交互", async () => {
  const app = await launchTestApp({
    args: ["."], cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-transparent-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const main = app.windows().find((page) => page.url().includes("view=main"))!;
    const opened = app.waitForEvent("window");
    await main.locator(".main-create-button").click();
    const note = await opened;
    await note.locator(".title-input").fill("半透明恢复");
    await note.locator(".note-editor .cm-content").click();
    await note.keyboard.type("alpha");
    const id = new URL(note.url()).searchParams.get("noteId")!;
    // 通过现有聚焦路径取得真实管理器, 不另建窗口或简化版应用.
    await app.evaluate((_electron, modulePath) => {
      const requireModule = process.getBuiltinModule("module").createRequire(modulePath);
      const { WindowManager } = requireModule(modulePath);
      const original = WindowManager.prototype.focusForEditing;
      WindowManager.prototype.focusForEditing = function (...args) {
        (globalThis as any).__transparentManager = this;
        WindowManager.prototype.focusForEditing = original;
        return original.apply(this, args);
      };
    }, path.resolve("electron/window-manager.mjs"));
    await note.evaluate(async (noteId) => {
      window.noteAPI.enableWindowFocus(noteId);
      await window.noteAPI.getNote(noteId);
    }, id);
    const before = await app.evaluate(({ BrowserWindow }, noteId) => {
      const window = BrowserWindow.getAllWindows().find((item) => new URL(item.webContents.getURL()).searchParams.get("noteId") === noteId)!;
      const state = { bounds: window.getBounds(), opacity: window.getOpacity(), id: window.id };
      const original = window.setIgnoreMouseEvents.bind(window);
      (globalThis as any).__avoidanceIgnoring = false;
      window.setIgnoreMouseEvents = (ignore, options) => {
        (globalThis as any).__avoidanceIgnoring = ignore;
        original(ignore, options);
      };
      return state;
    }, id);
    const snapshot = () => app.evaluate(({ BrowserWindow }, windowId) => {
      const window = BrowserWindow.fromId(windowId)!;
      return { bounds: window.getBounds(), opacity: window.getOpacity(), visible: window.isVisible(),
        ignoring: (globalThis as any).__avoidanceIgnoring, id: window.id };
    }, before.id);
    const pageOpacity = () => note.evaluate(() => Number(getComputedStyle(document.documentElement).opacity));
    await app.evaluate(() => (globalThis as any).__transparentManager.beginAvoidance());
    // 正在编辑的便签不参与, 页面不透明度保持原样.
    expect(await pageOpacity()).toBeCloseTo(1, 2);
    // 聚焦主窗口, 便签解除编辑保护但仍是同一个存活窗口.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().includes("view=main"))!.focus();
    });
    await expect.poll(pageOpacity).toBeCloseTo(0.3, 2);
    expect(await snapshot()).toEqual({ ...before, visible: true, ignoring: true });
    await app.evaluate(() => (globalThis as any).__transparentManager.suspendAvoidance());
    await expect.poll(pageOpacity).toBeCloseTo(1, 2);
    expect(await snapshot()).toEqual({ ...before, visible: true, ignoring: false });
    await app.evaluate(() => (globalThis as any).__transparentManager.resumeAvoidance());
    await expect.poll(pageOpacity).toBeCloseTo(0.3, 2);
    await app.evaluate(() => (globalThis as any).__transparentManager.endAvoidance());
    await expect.poll(pageOpacity).toBeCloseTo(1, 2);
    expect(await snapshot()).toEqual({ ...before, visible: true, ignoring: false });
    await expect(note.locator(".note-editor .cm-content")).toHaveText("alpha");
    await note.locator(".note-editor .cm-content").click();
    await note.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await expect.poll(() => note.evaluate(async (noteId) => (
      await window.noteAPI.getNote(noteId)
    ).note?.markdown, id)).toBe("");
  } finally {
    await app.close();
  }
});

test("撤销只作用于当前便签的编辑历史", async () => {
  const app = await launchTestApp({
    args: ["."],
    cwd: path.resolve("."),
    env: { ...process.env, PINOTE_USER_DATA: `/private/tmp/pinote-undo-target-${Date.now()}` },
  });
  try {
    await expect.poll(() => app.windows().some((page) => page.url().includes("view=main"))).toBe(true);
    const main = app.windows().find((page) => page.url().includes("view=main"))!;
    async function createNote(title: string) {
      const opened = app.waitForEvent("window");
      await main.locator(".main-create-button").click();
      const page = await opened;
      await page.locator(".title-input").fill(title);
      return page;
    }
    const first = await createNote("A");
    const second = await createNote("B");
    const secondId = new URL(second.url()).searchParams.get("noteId")!;
    const secondMarkdown = () => second.evaluate(
      async (id) => (await window.noteAPI.getNote(id)).note?.markdown,
      secondId,
    );
    await first.locator(".note-editor .cm-content").click();
    await first.keyboard.type("alpha");
    await second.locator(".note-editor .cm-content").click();
    await second.keyboard.type("beta");
    await expect(second.locator(".note-editor .cm-content")).toHaveText("beta");
    await expect.poll(secondMarkdown).toBe("beta");

    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById("edit-undo")!.click());
    await expect.poll(secondMarkdown).toBe("");
    await expect(first.locator(".note-editor .cm-content")).toHaveText("alpha");
  } finally {
    await app.close();
  }
});
