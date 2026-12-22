import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";

export function imageError(view: EditorView, message: string) {
  view.dom.dispatchEvent(new CustomEvent("image-error", { detail: message, bubbles: true }));
}

async function importFiles(files: File[]) {
  const names = [];
  for (const file of files) {
    if (file.size > 64 * 1024 * 1024) throw new Error("原图不能超过 64 MiB");
    names.push(await window.noteAPI.importImage(new Uint8Array(await file.arrayBuffer())));
  }
  return names;
}

export async function insertImages(view: EditorView, files?: File[], position?: number) {
  const { doc, selection } = view.state;
  try {
    const names = files ? await importFiles(files) : await window.noteAPI.chooseImages();
    if (!names.length || !view.dom.isConnected) return;
    const insert = names.map((name) => `![](images/${name})`).join("\n");
    // 文件选择或导入期间若正文已改变, 不再用旧偏移覆盖新内容.
    const { from, to } = view.state.doc !== doc
      ? { from: view.state.selection.main.head, to: view.state.selection.main.head }
      : position == null ? selection.main : { from: position, to: position };
    view.dispatch({
      changes: { from, to, insert }, selection: { anchor: from + insert.length },
      scrollIntoView: true, annotations: isolateHistory.of("full"), userEvent: "input.image",
    });
    view.focus();
  } catch (error) {
    imageError(view, error instanceof Error ? error.message.replace(/^.*Error: /, "") : "图片插入失败");
  }
}

function images(data: DataTransfer | null) {
  return Array.from(data?.files ?? []).filter((file) => file.type.startsWith("image/"));
}

export const imageInput = EditorView.domEventHandlers({
  paste(event, view) {
    const files = images(event.clipboardData);
    if (!files.length) return false;
    void insertImages(view, files);
    return true;
  },
  dragover(event) {
    if (!Array.from(event.dataTransfer?.items ?? []).some((item) => item.type.startsWith("image/"))) return false;
    event.dataTransfer!.dropEffect = "copy";
    return true;
  },
  drop(event, view) {
    const files = images(event.dataTransfer);
    if (!files.length) return false;
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    void insertImages(view, files, position);
    return true;
  },
});
