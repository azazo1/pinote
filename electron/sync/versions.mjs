import { createHash } from "node:crypto";
import { referencedImages } from "../images/cleanup.mjs";

export const digest = (text) => createHash("sha256").update(text).digest("hex");
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fields = ["title", "color", "groupName", "tags", "archivedAt", "createdAt", "modifiedAt", "modifiedBy", "deleted"];
const attachments = (text) => [...new Set([...referencedImages(text)].map((name) => name.slice(0, 64)))].sort();

// 仅保存发生变化的中间部分. 不拆分代理对, 保证 Rust 能无损解析 JSON.
export function delta(base, text) {
  const n = Math.min(base.length, text.length);
  let left = 0;
  let right = 0;
  while (left < n && base[left] === text[left]) left++;
  if (left && /[\uD800-\uDBFF]/.test(text[left - 1])) left--;
  while (right < n - left && base.at(-1 - right) === text.at(-1 - right)) right++;
  if (right && /[\uDC00-\uDFFF]/.test(text.at(-right))) right--;
  return [left, right, text.slice(left, text.length - right)];
}

export function encode(note, parents, base = "") {
  const meta = fields.map((key) => key === "deleted" ? Boolean(note.deleted) : note[key]);
  const body = JSON.stringify([note.id, parents, meta, delta(base, note.markdown), attachments(note.markdown)]);
  return { hash: digest(body), body };
}

export function decode({ hash, body }, base = "") {
  const [id, parents, meta, [left, right, middle], images] = JSON.parse(body);
  const note = Object.fromEntries(fields.map((key, i) => [key, meta[i]]));
  const markdown = base.slice(0, left) + middle + base.slice(base.length - right);
  if (digest(body) !== hash || typeof id !== "string" || !id || id.length > 128 || Object.hasOwn(Object.prototype, id)
      || !Array.isArray(parents) || parents.length > 2 || parents.some((p) => !/^[a-f0-9]{64}$/.test(p))
      || !Array.isArray(meta) || meta.length !== fields.length || typeof note.deleted !== "boolean"
      || !Array.isArray(note.tags) || note.tags.length > 16 || note.tags.some((t) => typeof t !== "string")
      || [note.title, note.color, note.groupName, note.modifiedBy, middle].some((v) => typeof v !== "string")
      || [note.createdAt, note.modifiedAt, note.archivedAt ?? 1].some((v) => !Number.isSafeInteger(v) || v < 1)
      || ![left, right].every((v) => Number.isSafeInteger(v) && v >= 0) || left + right > base.length
      || markdown.length > 2_000_000 || !markdown.isWellFormed() || (note.deleted && markdown) || !equal(attachments(markdown), images)) {
    throw new Error("便签版本校验失败");
  }
  return { ...note, id, markdown };
}

// 只合并同一行数下互不重叠的整行替换. 插行, 删行或同一行冲突交给用户.
function combine(base, a, b) {
  if (equal(a, b) || equal(base, b)) return a;
  if (equal(base, a)) return b;
}

export function merge(base, a, b) {
  if (!base || base.deleted || a.deleted || b.deleted) return null;
  const result = { ...a, modifiedBy: "merge", modifiedAt: Math.max(a.modifiedAt, b.modifiedAt) };
  for (const key of fields.slice(0, 6)) {
    result[key] = combine(base[key], a[key], b[key]);
    if (result[key] === undefined) return null;
  }
  result.markdown = combine(base.markdown, a.markdown, b.markdown);
  if (result.markdown === undefined) {
    const [before, left, right] = [base, a, b].map((n) => n.markdown.split("\n"));
    if (before.length !== left.length || left.length !== right.length) return null;
    const merged = before.map((line, i) => combine(line, left[i], right[i]));
    if (merged.includes(undefined)) return null;
    result.markdown = merged.join("\n");
  }
  return result.markdown.length <= 2_000_000 ? result : null;
}
