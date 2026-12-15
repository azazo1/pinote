import { EditorSelection, type StateCommand } from "@codemirror/state";
import type { KeyBinding } from "@codemirror/view";
import { markdownCodeBlockLines } from "./markdown-preview";

const LIST_LINE = /^([ \t]*)([-+*](?:[ \t]+\[[ xX]\])?|\d{1,9}[.)])([ \t]{1,4}|$)/;

function nextMarker(marker: string) {
  const ordered = /^(\d{1,9})([.)])$/.exec(marker);
  if (!ordered) return marker.replace(/\[[xX]\]$/, "[ ]");
  return `${Number(ordered[1]) + 1}${ordered[2]}`;
}

/**
 * 回车时续写列表项, 但不像 CodeMirror 内置命令那样在松散列表里补空行.
 * 空列表项上的回车会删掉标记, 把这一行空出来并退出列表.
 */
export const continueMarkdownList: StateCommand = ({ state, dispatch }) => {
  const codeBlockLines = markdownCodeBlockLines(state);
  let dont: { range: typeof state.selection.ranges[number] } | null = null;

  const changes = state.changeByRange((range) => {
    if (!range.empty) return (dont = { range });

    const line = state.doc.lineAt(range.from);
    if (codeBlockLines.has(line.number)) return (dont = { range });

    const match = LIST_LINE.exec(line.text);
    if (!match) return (dont = { range });

    const indent = match[1];
    const marker = match[2];
    const contentStart = line.from + match[0].length;
    if (range.from < contentStart) return (dont = { range });

    const content = state.doc.sliceString(contentStart, line.to);
    if (!/\S/.test(content)) {
      const from = line.from + indent.length;
      return {
        range: EditorSelection.cursor(from),
        changes: { from, to: contentStart },
      };
    }

    let from = range.from;
    while (from > contentStart && /\s/.test(state.doc.sliceString(from - 1, from))) from -= 1;

    const insert = `${state.lineBreak}${indent}${nextMarker(marker)} `;
    return {
      range: EditorSelection.cursor(from + insert.length),
      changes: from === range.from ? { from, insert } : { from, to: range.from, insert },
    };
  });

  if (dont) return false;
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

export const markdownListEnterKeyBinding: KeyBinding = {
  key: "Enter",
  run: continueMarkdownList,
};
