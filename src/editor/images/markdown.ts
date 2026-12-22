import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

export interface ImageReference {
  from: number;
  to: number;
  source: string;
  description: string;
  widthText: string;
  label: string;
}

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
