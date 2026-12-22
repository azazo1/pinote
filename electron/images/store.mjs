import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;

export async function encodeWebp(input) {
  if (!input.length || input.length > MAX_INPUT_BYTES) throw new Error("原图不能超过 64 MiB");
  const image = sharp(input, { animated: true, limitInputPixels: 64_000_000 });
  const { format } = await image.metadata();
  if (format === "webp") return input;
  if (!["png", "jpeg", "gif", "avif", "heif", "tiff"].includes(format)) throw new Error("不支持这种图片格式");
  return image.autoOrient().webp({ quality: 92, alphaQuality: 100, smartSubsample: true }).toBuffer();
}

export function imageName(data) {
  if (!data.length || data.length > MAX_IMAGE_BYTES) throw new Error("转换后的 WebP 图片不能超过 16 MiB");
  if (data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 12) !== "WEBP") {
    throw new Error("无效的 WebP 图片");
  }
  return `${createHash("sha256").update(data).digest("hex")}.webp`;
}

export class ImageStore {
  constructor(userDataPath, notify) {
    this.directory = path.join(userDataPath, "images");
    this.expired = new Set();
    this.notify = notify;
  }

  file(name) {
    if (typeof name !== "string" || !/^[a-f0-9]{64}\.webp$/.test(name)) {
      throw new Error("图片引用无效");
    }
    return path.join(this.directory, name);
  }

  async has(name) {
    try {
      return (await stat(this.file(name))).isFile();
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }

  async read(name) {
    const data = await readFile(this.file(name));
    if (imageName(data) !== name) throw new Error("图片校验失败");
    return data;
  }

  async put(data, expectedName) {
    const name = imageName(data);
    if (expectedName && name !== expectedName) throw new Error("下载的图片校验失败");
    if (await this.has(name)) return name;
    await mkdir(this.directory, { recursive: true });
    const temporary = path.join(this.directory, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
      await rename(temporary, this.file(name));
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    this.notify(name);
    return name;
  }

  markExpired(name) {
    if (this.expired.has(name)) return;
    this.expired.add(name);
    this.notify(name);
  }
}
