// 纯内存合成样本. 用目标 Electron 的 Node 模式运行, 避免用宿主 Node 代替桌面运行时.
import * as zlib from "node:zlib";
import { performance } from "node:perf_hooks";
import { encode, digest } from "../electron/sync/versions.mjs";
import { pack, unpack } from "../electron/sync/record.mjs";

const note = {
  id: "1ade8010-6513-408e-862b-76b35a7ae673", modifiedBy: "4bc6aa74-ea5f-4a95-b95c-73b03ba410bc",
  title: "工作备忘", color: "mint", groupName: "项目", tags: ["本周", "待办"], archivedAt: null,
  createdAt: 1766400000000, modifiedAt: 1766400000000, markdown: "整理会议记录\n明天提交周报",
};
const versions = [encode(note, [])];
let last = note;
for (let i = 0; i < 1024; i++) {
  const next = { ...last, modifiedAt: last.modifiedAt + 3100, markdown: `${note.markdown} ${i}` };
  versions.push(encode(next, [versions.at(-1).hash], last));
  last = next;
}
const methods = [
  ["deflateRaw", zlib.deflateRawSync, zlib.inflateRawSync],
];
if (zlib.zstdCompressSync && zlib.zstdDecompressSync) {
  methods.push(["zstd3", (b) => zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }), zlib.zstdDecompressSync]);
}

function measure(label, inputs) {
  const data = inputs.map((item) => Buffer.from(item));
  const sizes = (values) => Math.round(values.reduce((sum, item) => sum + item.length, 0) / values.length);
  const results = { raw: { bytes: sizes(data) } };
  const stored = inputs.map((body) => {
    const packed = pack(body);
    if (unpack({ id: note.id, body: packed, hash: digest(body), depth: 0 }) !== body) throw new Error("存储格式往返失败");
    return packed;
  });
  results.stored = { bytes: sizes(stored) };
  for (const [name, pack, unpack] of methods) {
    const encoded = data.map((b) => pack(b));
    if (encoded.some((b, i) => !unpack(b).equals(data[i]))) throw new Error("压缩往返失败");
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      for (const b of data) pack(b);
      return (performance.now() - start) * 1000 / data.length;
    });
    results[name] = { bytes: sizes(encoded), encodeUs: +times.sort((a, b) => a - b)[2].toFixed(1) };
  }
  console.info(label, results);
}

console.info({ electron: process.versions.electron, node: process.versions.node, zstd: process.versions.zstd });
measure("原完整元数据", versions.slice(1).map(({ body }) => {
  const version = JSON.parse(body);
  version[2] = [note.title, note.color, note.groupName, note.tags, null, note.createdAt, version[2][1], note.modifiedBy, false];
  return JSON.stringify(version);
}));
measure("单条差量", versions.slice(1).map((v) => v.body));
measure("中等正文", Array.from({ length: 100 }, (_, i) => encode({ ...note, markdown: note.markdown.repeat(32) + i }, []).body));
measure("长正文", Array.from({ length: 24 }, (_, i) => encode({ ...note, markdown: Array.from({ length: 1200 }, (_, j) =>
  `- [ ] ${j}. ${["核对预算", "整理设备清单", "跟进交付时间", "检查接口变更"][j % 4]} ${digest(`${i}/${j}`).slice(0, 12)}\r\n`).join("") }, []).body));
