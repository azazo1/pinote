// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  ["删除行内字符", "甲😀乙", "甲乙"],
  ["在行尾删除下一行空行", "甲\n\n\n乙", "甲\n\n乙"],
  ["在行尾合并相邻文本行", "甲\n乙", "甲乙"],
])("Windows 上 Ctrl+D %s", async (_, content, expected) => {
  // CodeMirror 在模块加载时判断平台.
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  const { NoteEditor } = await import("./NoteEditor");
  const onChange = vi.fn();
  const view = render(<NoteEditor content={content} highlightedTags={[]} onChange={onChange} />);
  const editor = view.getByRole("textbox");

  fireEvent.keyDown(editor, { key: "f", ctrlKey: true });
  fireEvent.keyDown(editor, { key: "d", ctrlKey: true });

  expect(onChange).toHaveBeenCalledWith(expected);
});
