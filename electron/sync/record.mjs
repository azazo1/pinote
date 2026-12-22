import { constants, deflateRawSync, inflateRawSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { decode, digest, encode } from "./versions.mjs";

// 首字节的低两位是父数量, 接下来两位是压缩格式. 只参与本机存储, 不上网.
// 旧记录没有首字节, 由数据库中的空 depth 区分. 非规范 JSON 原样存储以保留其摘要.
const VERBATIM = 16;
const DEFLATE = 4;
const ZSTD = 8;
const maxOutputLength = 32 * 1024 * 1024;

function store(payload, flags, prefix = []) {
  if (payload.length >= 128) {
    const codec = payload.length >= 4096 ? ZSTD : DEFLATE;
    const compressed = codec === ZSTD
      ? zstdCompressSync(payload, { params: { [constants.ZSTD_c_compressionLevel]: 3 } })
      : deflateRawSync(payload);
    if (compressed.length < payload.length) {
      payload = compressed;
      flags |= codec;
    }
  }
  return Buffer.concat([Buffer.from([flags]), ...prefix, payload]);
}

function expand(flags, payload) {
  switch (flags & 12) {
    case 0: return payload;
    case DEFLATE: return inflateRawSync(payload, { maxOutputLength });
    case ZSTD: return zstdDecompressSync(payload, { maxOutputLength, params: { [constants.ZSTD_d_windowLogMax]: 25 } });
    default: throw new Error("未知的历史压缩格式");
  }
}

export function pack(body) {
  const [id, parents, ...rest] = JSON.parse(body);
  const canonical = JSON.stringify([id, parents, ...rest]) === body;
  const prefix = canonical ? parents.map((p) => Buffer.from(p, "hex")) : [];
  return store(Buffer.from(canonical ? JSON.stringify(rest) : body), canonical ? parents.length : VERBATIM, prefix);
}

export function unpack({ id, hash, body, depth }) {
  let text;
  if (depth == null) {
    text = inflateRawSync(body, { maxOutputLength }).toString();
  } else {
    const flags = body[0];
    const count = flags & 3;
    const data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const payload = data.subarray(1 + count * 32);
    text = expand(flags, payload).toString();
    if (!(flags & VERBATIM)) {
      const parents = Array.from({ length: count }, (_, i) => data.toString("hex", 1 + i * 32, 33 + i * 32));
      text = JSON.stringify([id, parents, ...JSON.parse(text)]);
    }
  }
  if (digest(text) !== hash) throw new Error("版本摘要不匹配");
  return text;
}

// 快照是可丢弃的本机加速数据, 不改变同步对象. 校验和绑定版本, 防止串用.
export function snapshot(hash, note, basis) {
  const { body: text } = basis ? encode(note, [basis.hash], decode(basis)) : encode(note, []);
  return store(Buffer.from(text), 0, [Buffer.from(digest(hash + text), "hex")]);
}

export function restoreSnapshot(hash, data, basis) {
  try {
    const body = expand(data[0], Buffer.from(data.subarray(33))).toString();
    if (digest(hash + body) !== Buffer.from(data.subarray(1, 33)).toString("hex")) return;
    if (JSON.parse(body)[1][0] !== basis?.hash) return;
    return decode({ body, hash: digest(body) }, basis && decode(basis));
  } catch {
    // 快照损坏时回放不可变版本, 不用空内容覆盖.
  }
}
