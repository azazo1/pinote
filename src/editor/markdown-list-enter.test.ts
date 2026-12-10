import { markdown } from "@codemirror/lang-markdown";
import { EditorState, type StateCommand } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { continueMarkdownList } from "./markdown-list-enter";

function runCommand(doc: string, anchor = doc.length, head = anchor, command: StateCommand = continueMarkdownList) {
  let state = EditorState.create({
    doc,
    selection: { anchor, head },
    extensions: [markdown({ addKeymap: false }), EditorState.tabSize.of(4)],
  });
  const handled = command({
    state,
    dispatch(transaction) {
      state = transaction.state;
    },
  });
  return { handled, doc: state.doc.toString(), cursor: state.selection.main.head };
}

describe("Markdown list enter", () => {
  it("continues a tight list without adding blank lines", () => {
    const doc = "- a\n- b";
    expect(runCommand(doc, 3)).toEqual({ handled: true, doc: "- a\n- \n- b", cursor: 6 });
  });

  it("continues a loose list on one line, without adding blank lines", () => {
    const doc = "- a\n\n- b";
    expect(runCommand(doc, 3)).toEqual({ handled: true, doc: "- a\n- \n\n- b", cursor: 6 });
  });

  it("keeps nested indentation", () => {
    const doc = "    - a\n    - b";
    expect(runCommand(doc, 7)).toEqual({ handled: true, doc: "    - a\n    - \n    - b", cursor: 14 });
  });

  it("increments the marker of an ordered list", () => {
    const doc = "1. a\n2. b";
    expect(runCommand(doc, 4)).toEqual({ handled: true, doc: "1. a\n2. \n2. b", cursor: 8 });
  });

  it("turns an empty list item back into a blank line", () => {
    expect(runCommand("- a\n- ", 6)).toEqual({ handled: true, doc: "- a\n", cursor: 4 });
  });

  it("leaves Enter alone outside lists", () => {
    const doc = "plain text";
    expect(runCommand(doc).handled).toBe(false);
  });

  it("ignores list-looking lines inside fenced code blocks", () => {
    const doc = "```\n- item\n```";
    expect(runCommand(doc, 7).handled).toBe(false);
  });
});
