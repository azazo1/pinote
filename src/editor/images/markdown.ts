import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";

export interface ImageReference {
  from: number;
  to: number;
  source: string;
  description: string;
  widthText: string;
  label: string;
}

type ImageRange = Pick<ImageReference, "from" | "to">;
export const editImageMarkdown = StateEffect.define<ImageRange>();

// 只有菜单能开始编辑. 修改宽度或地址时跟踪原区间, 光标离开后立即收起.
export const editingImage = StateField.define<ImageRange | null>({
  create: () => null,
  update(range, tr) {
    const request = tr.effects.find((effect) => effect.is(editImageMarkdown));
    if (request) return request.value;
    if (!range) return null;
    const from = tr.changes.mapPos(range.from, 1);
    const to = tr.changes.mapPos(range.to, -1);
    const { head } = tr.newSelection.main;
    return from < head && head < to ? { from, to } : null;
  },
});

export function markdownImages(state: EditorState) {
  const lines = new Map<number, ImageReference[]>();
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "Image") return;
      const url = node.node.getChild("URL");
      const end = node.node.getChildren("LinkMark")[1];
      const line = state.doc.lineAt(node.from);
      if (!url || !end || node.to > line.to) return;
      const source = state.sliceDoc(url.from, url.to).replace(/^<(.+)>$/, "$1");
      if (!/^images\/[a-f0-9]{64}\.webp$/.test(source) && !/^https?:\/\//i.test(source)) return;
      const label = state.sliceDoc(node.from + 2, end.from);
      const sized = /^(?:(.+)\|)?(\d+)$/.exec(label);
      const images = lines.get(line.number) ?? [];
      images.push({
        from: node.from, to: node.to, source, label,
        description: sized ? sized[1] ?? "" : label,
        widthText: sized?.[2] ?? "",
      });
      lines.set(line.number, images);
      return false;
    },
  });
  return lines;
}
