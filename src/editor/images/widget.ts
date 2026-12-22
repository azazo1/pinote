import { isolateHistory } from "@codemirror/commands";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { imageError } from "./insert";
import { editImageMarkdown, type ImageReference } from "./markdown";

const caretSpace = 2;
const prefixLength = "!".length;
type ImageElement = HTMLElement & { imageRef: ImageReference };

function applyReference(root: ImageElement, ref: ImageReference) {
  root.imageRef = ref;
  root.style.width = Number(ref.widthText) > 0 ? `${Number(ref.widthText)}px` : "auto";
}

export class ImageWidget extends WidgetType {
  constructor(readonly ref: ImageReference) {
    super();
  }

  ranges() {
    const { from, to } = this.ref;
    const preview = Decoration.replace({ widget: this });
    // CodeMirror 在插入点重建紧随其后的替换节点. 单独隐藏 !, 让图片避开重绘边界.
    // 光标移动和删除仍将完整的 Markdown 引用视为一个整体.
    return {
      prefix: Decoration.replace({}).range(from, from + prefixLength),
      image: preview.range(from + prefixLength, to),
      atomic: preview.range(from, to),
    };
  }

  eq(other: ImageWidget) {
    return this.ref.source === other.ref.source && this.ref.label === other.ref.label
      && this.ref.to - this.ref.from === other.ref.to - other.ref.from;
  }

  // 宽度变化时保留已解码的图片, 避免短暂切回占位图使滚动区域塌缩.
  updateDOM(root: ImageElement, _view: EditorView, previous: ImageWidget) {
    if (previous.ref.source !== this.ref.source || previous.ref.description !== this.ref.description) return false;
    applyReference(root, this.ref);
    return true;
  }

  // 两侧留白也属于图片的排版宽度, 让相邻图片为同一插入点返回相同的横坐标.
  coordsAt(dom: HTMLElement, pos: number) {
    const rect = dom.getBoundingClientRect();
    const x = pos === 0 ? rect.left - caretSpace : rect.right + caretSpace;
    const height = parseFloat(getComputedStyle(dom).fontSize) * 1.25;
    return new DOMRect(x, rect.top + (rect.height - height) / 2, 0, height);
  }

  toDOM(view: EditorView) {
    const { source, description } = this.ref;
    const root = document.createElement("span") as ImageElement;
    root.className = "cm-md-image";
    root.style.marginInline = `${caretSpace}px`;
    root.style.maxWidth = `calc(100% - ${2 * caretSpace}px)`;
    applyReference(root, this.ref);
    const image = document.createElement("img");
    image.alt = description || "便签图片";
    image.draggable = false;
    image.referrerPolicy = "no-referrer";
    image.title = "双击打开图片, 右键查看更多操作";
    image.tabIndex = 0;
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "cm-md-image-handle";
    handle.title = "拖动调整宽度";
    handle.setAttribute("aria-label", handle.title);
    const status = document.createElement("span");
    status.className = "cm-md-image-status";
    root.append(image, handle, status);

    const length = () => root.imageRef.to - root.imageRef.from;
    const position = () => view.posAtDOM(root) - prefixLength;
    const action = async (menu = false) => {
      try {
        const doc = view.state.doc;
        const result = await window.noteAPI.imageAction(source, menu);
        if (!menu || !result || !root.isConnected) return;
        const from = position();
        if (result === "delete") {
          // 菜单打开期间正文可能被同步替换, 不要误删复用同一节点的另一处引用.
          if (view.state.doc !== doc) return;
          view.dispatch({
            changes: { from, to: from + length(), insert: "" },
            selection: { anchor: from },
            annotations: isolateHistory.of("full"), userEvent: "delete.image",
          });
          view.focus();
          return;
        }
        const { label, widthText } = root.imageRef;
        const end = from + 2 + label.length;
        view.dispatch({
          effects: editImageMarkdown.of({ from, to: from + length() }),
          selection: { anchor: end - widthText.length, head: end },
          scrollIntoView: true,
        });
        view.focus();
      } catch {
        imageError(view, "图片操作失败, 请检查图片和保存位置");
      }
    };
    root.onmousedown = (event) => event.preventDefault();
    root.onclick = (event) => {
      if (event.detail !== 1 || event.target === handle) return;
      const bounds = root.getBoundingClientRect();
      const after = event.clientX >= bounds.left + bounds.width / 2;
      const start = position();
      const anchor = after ? start + length() : start;
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    };
    image.ondblclick = () => void action();
    root.oncontextmenu = (event) => {
      event.preventDefault();
      void action(true);
    };
    image.onkeydown = (event) => {
      if (event.key === "Enter") void action();
    };
    image.onload = () => {
      status.hidden = true;
      image.hidden = handle.hidden = false;
      view.requestMeasure();
    };
    function placeholder(text: string, expired = false) {
      image.hidden = handle.hidden = true;
      status.hidden = false;
      status.textContent = text;
      status.classList.toggle("is-expired", expired);
      status.title = "右键编辑 Markdown 或删除图片";
      view.requestMeasure();
    }
    placeholder("加载图片中...");
    image.onerror = () => placeholder("图片加载失败");
    if (source.startsWith("images/")) {
      const name = source.slice(7);
      let generation = 0;
      const load = async () => {
        const current = ++generation;
        try {
          const data = await window.noteAPI.readImage(name);
          if (!root.isConnected || current !== generation) return;
          if (image.src.startsWith("blob:")) {
            URL.revokeObjectURL(image.src);
            image.removeAttribute("src");
          }
          if (!data || data === "expired") {
            placeholder(data === "expired" ? "图片已过期" : "图片暂不可用", data === "expired");
            return;
          }
          image.src = URL.createObjectURL(new Blob([data], { type: "image/webp" }));
        } catch {
          if (root.isConnected && current === generation) placeholder("图片读取失败");
        }
      };
      const unsubscribe = window.noteAPI.onImageChanged((changed) => {
        if (changed === name) void load();
      });
      root.addEventListener("dispose", unsubscribe, { once: true });
      void load();
    } else {
      image.src = source;
    }

    let drag: { id: number; x: number; width: number; max: number; original: string } | null = null;
    const showWidth = (width: number) => {
      root.dataset.width = `${width}px`;
      // 靠近行首的小图左侧放不下读数, 改放到拖动柄右侧.
      const space = 56;
      root.classList.toggle("width-on-right", width < space
        && root.getBoundingClientRect().right - view.scrollDOM.getBoundingClientRect().left < space);
    };
    handle.onpointerdown = (event) => {
      if (event.button !== 0 || drag) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      drag = {
        id: event.pointerId, x: event.clientX, width: root.offsetWidth,
        max: (root.closest(".cm-line")?.clientWidth ?? view.contentDOM.clientWidth) - 2 * caretSpace,
        original: root.style.width,
      };
      root.classList.add("is-resizing");
      showWidth(drag.width);
    };
    handle.onpointermove = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const width = Math.round(drag.width + event.clientX - drag.x);
      const next = Math.min(drag.max, Math.max(24, width));
      root.style.width = `${next}px`;
      showWidth(next);
      view.requestMeasure();
    };
    const finish = (restore: boolean) => {
      if (!drag) return;
      if (restore) root.style.width = drag.original;
      root.classList.remove("is-resizing", "width-on-right");
      drag = null;
      view.requestMeasure();
    };
    handle.onlostpointercapture = handle.onpointercancel = () => finish(true);
    handle.onpointerup = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const clicked = Math.abs(event.clientX - drag.x) < 3;
      const width = root.offsetWidth;
      finish(clicked);
      if (clicked) return;
      const from = position() + 2;
      const { label } = root.imageRef;
      const insert = description ? `${description}|${width}` : String(width);
      if (insert === label) return;
      view.dispatch({
        changes: { from, to: from + label.length, insert },
        annotations: isolateHistory.of("full"), userEvent: "input.resize",
      });
    };
    return root;
  }

  destroy(root: HTMLElement) {
    root.dispatchEvent(new Event("dispose"));
    const url = root.querySelector("img")?.src;
    if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
  }
}
