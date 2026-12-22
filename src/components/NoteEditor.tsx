import { deleteCharForward, history, historyKeymap, redo, selectAll, standardKeymap, undo } from "@codemirror/commands";
import { deleteMarkupBackward, markdown } from "@codemirror/lang-markdown";
import { defaultHighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, StateEffect, type Range } from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  keymap,
  placeholder,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { emacsMotionTarget, type EmacsMotionKey } from "../editor/emacs-motion";
import { imageInput, insertImages } from "../editor/images/insert";
import { editingImage, markdownImages } from "../editor/images/markdown";
import { ImageWidget } from "../editor/images/widget";
import { markdownListEnterKeyBinding } from "../editor/markdown-list-enter";
import { backspaceMarkdownList, markdownListIndentKeyBinding } from "../editor/markdown-list-indent";
import {
  markdownCodeBlockLines,
  markdownLinePreview,
  markdownTagDecorations,
  type MarkdownReplacement,
} from "../editor/markdown-preview";

interface NoteEditorProps {
  autoFocus?: boolean;
  content: string;
  highlightedTags: string[];
  onChange: (content: string) => void;
}

export interface NoteEditorHandle {
  focus: () => void;
  insertImage: () => void;
  undo: () => void;
  redo: () => void;
  contains: (node: Node | null) => boolean;
}

const refreshMarkdownPreview = StateEffect.define<void>();

class ListMarkerWidget extends WidgetType {
  constructor(readonly replacement: Exclude<MarkdownReplacement, { kind: "task" }>) {
    super();
  }

  eq(other: ListMarkerWidget) {
    return JSON.stringify(this.replacement) === JSON.stringify(other.replacement);
  }

  toDOM() {
    const marker = document.createElement("span");
    marker.className = `cm-md-list-marker cm-md-list-marker-${this.replacement.kind}`;
    marker.textContent = this.replacement.kind === "bullet" ? "\u2022" : this.replacement.label;
    marker.setAttribute("aria-hidden", "true");
    return marker;
  }
}

class TaskMarkerWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly checkFrom: number) {
    super();
  }

  eq(other: TaskMarkerWidget) {
    return this.checked === other.checked && this.checkFrom === other.checkFrom;
  }

  toDOM(view: EditorView) {
    const marker = document.createElement("span");
    marker.className = "cm-md-task-marker";

    const input = document.createElement("input");
    input.className = "cm-md-task-checkbox";
    input.type = "checkbox";
    input.checked = this.checked;
    input.setAttribute("aria-label", this.checked ? "标记为未完成" : "标记为已完成");
    input.addEventListener("change", () => {
      view.dispatch({
        changes: { from: this.checkFrom, to: this.checkFrom + 1, insert: input.checked ? "x" : " " },
      });
    });
    marker.append(input);
    return marker;
  }

  ignoreEvent() {
    return true;
  }
}

function replacementWidget(replacement: MarkdownReplacement) {
  if (replacement.kind === "task") return new TaskMarkerWidget(replacement.checked, replacement.checkFrom);
  return new ListMarkerWidget(replacement);
}

function buildPreviewDecorations(view: EditorView, highlightedTags: readonly string[]) {
  const ranges: Array<Range<Decoration>> = [];
  const atomicRanges: Array<Range<Decoration>> = [];
  const activeLine = view.state.doc.lineAt(view.state.selection.main.head).number;
  const codeBlockLines = markdownCodeBlockLines(view.state);
  const imageLines = markdownImages(view.state);
  const editing = view.state.field(editingImage);

  for (let lineNumber = 1; lineNumber <= view.state.doc.lines; lineNumber += 1) {
    const line = view.state.doc.line(lineNumber);
    const preview = markdownLinePreview(
      line.text,
      line.from,
      lineNumber === activeLine,
      codeBlockLines.get(lineNumber),
    );
    if (preview.className) {
      ranges.push(Decoration.line({ attributes: { class: preview.className } }).range(line.from));
    }
    const images = imageLines.get(lineNumber) ?? [];
    for (const image of images) {
      if (editing?.from === image.from && editing.to === image.to) continue;
      const range = Decoration.replace({ widget: new ImageWidget(image) }).range(image.from, image.to);
      ranges.push(range);
      atomicRanges.push(range);
    }
    for (const decoration of preview.decorations) {
      if (images.some((image) => decoration.from < image.to && decoration.to > image.from)) continue;
      if (decoration.kind === "hide") {
        const range = Decoration.replace({}).range(decoration.from, decoration.to);
        ranges.push(range);
        atomicRanges.push(range);
      } else if (decoration.kind === "replace") {
        const range = Decoration.replace({ widget: replacementWidget(decoration.replacement) })
          .range(decoration.from, decoration.to);
        ranges.push(range);
        atomicRanges.push(range);
      } else if (decoration.from < decoration.to) {
        ranges.push(Decoration.mark({ class: decoration.className }).range(decoration.from, decoration.to));
      }
    }
  }

  for (const decoration of markdownTagDecorations(view.state.doc.toString(), highlightedTags)) {
    if (decoration.kind === "mark" && decoration.from < decoration.to) {
      ranges.push(Decoration.mark({ class: decoration.className }).range(decoration.from, decoration.to));
    }
  }

  return {
    atomicRanges: Decoration.set(atomicRanges, true),
    decorations: Decoration.set(ranges, true),
  };
}

function markdownPreviewExtension(highlightedTags: { current: readonly string[] }) {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      atomicRanges: DecorationSet;

      constructor(view: EditorView) {
        const preview = buildPreviewDecorations(view, highlightedTags.current);
        this.decorations = preview.decorations;
        this.atomicRanges = preview.atomicRanges;
      }

      update(update: ViewUpdate) {
        const refreshRequested = update.transactions.some((transaction) => (
          transaction.effects.some((effect) => effect.is(refreshMarkdownPreview))
        ));
        if (update.docChanged || update.selectionSet || update.viewportChanged || refreshRequested
          || syntaxTree(update.state) !== syntaxTree(update.startState)) {
          const preview = buildPreviewDecorations(update.view, highlightedTags.current);
          this.decorations = preview.decorations;
          this.atomicRanges = preview.atomicRanges;
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
  return [
    editingImage,
    plugin,
    EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomicRanges ?? Decoration.none),
  ];
}

function moveSelection(view: EditorView, target: number) {
  view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
  return true;
}

function runEmacsMotion(view: EditorView, key: EmacsMotionKey) {
  const selection = view.state.selection.main;
  if (key === "b" || key === "f") {
    const start = EditorSelection.cursor(key === "b" ? selection.from : selection.to);
    return moveSelection(view, view.moveByChar(start, key === "f").head);
  }
  return moveSelection(view, emacsMotionTarget(view.state.doc.toString(), selection.from, selection.to, key));
}

function imageBoundary(view: EditorView, target: number) {
  let position = target;
  for (const atoms of view.state.facet(EditorView.atomicRanges)) {
    atoms(view).between(target, target, (from, to, value) => {
      if (from < target && target < to && value instanceof Decoration && value.spec.widget instanceof ImageWidget) {
        position = target - from < to - target ? from : to;
      }
    });
  }
  return position;
}

const emacsKeymap = [
  {
    win: "Ctrl-Shift-a",
    linux: "Ctrl-Shift-a",
    run: selectAll,
  },
  {
    key: "Ctrl-a",
    run: (view: EditorView) => runEmacsMotion(view, "a"),
  },
  {
    key: "Ctrl-e",
    run: (view: EditorView) => runEmacsMotion(view, "e"),
  },
  {
    key: "Ctrl-b",
    run: (view: EditorView) => runEmacsMotion(view, "b"),
  },
  {
    key: "Ctrl-f",
    run: (view: EditorView) => runEmacsMotion(view, "f"),
  },
  {
    win: "Ctrl-d",
    run: deleteCharForward,
  },
  {
    key: "Ctrl-p",
    run: (view: EditorView) => runEmacsMotion(view, "p"),
  },
  {
    key: "Ctrl-n",
    run: (view: EditorView) => runEmacsMotion(view, "n"),
  },
];

export const NoteEditor = forwardRef<NoteEditorHandle, NoteEditorProps>(function NoteEditor(
  { autoFocus = true, content, highlightedTags, onChange },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [imageError, setImageError] = useState("");
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const applyingExternalValue = useRef(false);
  const highlightedTagsRef = useRef<readonly string[]>(highlightedTags);

  onChangeRef.current = onChange;
  highlightedTagsRef.current = highlightedTags;

  useImperativeHandle(ref, () => ({
    focus: () => viewRef.current?.focus(),
    insertImage: () => { if (viewRef.current) void insertImages(viewRef.current); },
    undo: () => {
      const view = viewRef.current;
      if (view) undo(view);
    },
    redo: () => {
      const view = viewRef.current;
      if (view) redo(view);
    },
    contains: (node) => Boolean(node && viewRef.current?.dom.contains(node)),
  }), []);

  useEffect(() => {
    if (!hostRef.current) return;

    const view = new EditorView({
      parent: hostRef.current,
      dispatchTransactions(transactions, view) {
        view.update(transactions);
        // 跨行按列移动和撤销都能绕过原子区间, 必须按更新后的预览纠正隐藏选区.
        const selection = view.state.selection.main;
        const head = imageBoundary(view, selection.head);
        const anchor = selection.empty ? head : imageBoundary(view, selection.anchor);
        if (head !== selection.head || anchor !== selection.anchor) {
          view.update([view.state.update({ selection: { anchor, head }, scrollIntoView: true })]);
        }
      },
      state: EditorState.create({
        doc: content,
        extensions: [
          history(),
          markdown({ addKeymap: false }),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          EditorView.lineWrapping,
          // Chromium 在不可编辑的行内图片旁可能不给原生光标分配高度.
          drawSelection(),
          EditorState.tabSize.of(4),
          EditorView.contentAttributes.of({
            "aria-label": "便签内容",
            autocapitalize: "sentences",
            spellcheck: "true",
          }),
          keymap.of([
            markdownListEnterKeyBinding,
            { key: "Backspace", run: backspaceMarkdownList },
            { key: "Backspace", run: deleteMarkupBackward },
            markdownListIndentKeyBinding,
            ...emacsKeymap,
            ...standardKeymap,
            ...historyKeymap,
          ]),
          placeholder("写点什么"),
          imageInput,
          markdownPreviewExtension(highlightedTagsRef),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !applyingExternalValue.current) {
              onChangeRef.current(update.state.doc.toString());
            }
          }),
        ],
      }),
    });

    viewRef.current = view;
    const showError = (event: Event) => setImageError((event as CustomEvent<string>).detail);
    view.dom.addEventListener("image-error", showError);
    if (autoFocus) view.focus();
    return () => {
      view.dom.removeEventListener("image-error", showError);
      viewRef.current = null;
      view.destroy();
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === content) return;
    applyingExternalValue.current = true;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    applyingExternalValue.current = false;
  }, [content]);

  useEffect(() => {
    const view = viewRef.current;
    if (view) view.dispatch({ effects: refreshMarkdownPreview.of(undefined) });
  }, [highlightedTags]);

  return (
    <div ref={hostRef} className="note-editor">
      {imageError && (
        <button className="image-error" type="button" title="关闭提示" onClick={() => setImageError("")}>
          <span role="alert">{imageError}</span>
        </button>
      )}
    </div>
  );
});
