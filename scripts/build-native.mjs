#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 编译 macOS 或 Windows 的修饰键状态轮询程序. Linux 使用 uiohook.

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(currentDir, "..");
const outDir = path.join(root, "build", "generated");

if (process.platform === "win32" || process.argv[2] === "win32") {
  const arch = process.argv[3] ?? process.arch;
  const goArch = { x64: "amd64", arm64: "arm64" }[arch];
  if (!goArch) throw new Error(`不支持的 Windows 架构 ${arch}`);
  mkdirSync(outDir, { recursive: true });
  const output = path.join(outDir, "windows-modifier-state.exe");
  execFileSync("go", [
    "build", "-trimpath", "-ldflags=-s -w", "-o", output,
    "./native/windows-modifier-state/main.go", "./native/windows-modifier-state/state.go",
  ], {
    cwd: root,
    env: { ...process.env, GOOS: "windows", GOARCH: goArch, CGO_ENABLED: "0" },
    stdio: "inherit",
  });
  console.log(`已生成 ${path.relative(root, output)} (${arch})`);
  process.exit(0);
}

if (process.platform !== "darwin") {
  console.log("当前平台不需要构建 mac-modifier-state, 跳过");
  process.exit(0);
}

const outFile = path.join(outDir, "mac-modifier-state");
const source = path.join(root, "native", "mac-modifier-state", "main.c");

if (!existsSync(source)) {
  console.error(`找不到 helper 源码: ${path.relative(root, source)}`);
  process.exit(1);
}

let cc;
try {
  cc = execFileSync("xcrun", ["--find", "clang"], { encoding: "utf8" }).trim();
} catch {
  console.warn("未找到 clang (xcrun --find clang), 跳过 mac-modifier-state 构建; 便签避让将不可用");
  process.exit(0);
}

// 显式给出 SDK, 否则某些 Xcode 版本里 clang 找不到框架头文件.
let sdk = null;
try {
  sdk = execFileSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" }).trim() || null;
} catch {
  sdk = null;
}

mkdirSync(outDir, { recursive: true });
execFileSync(cc, [
  "-O2",
  ...(sdk ? ["-isysroot", sdk] : []),
  "-framework", "ApplicationServices",
  source,
  "-o", outFile,
], { stdio: "inherit" });
chmodSync(outFile, 0o755);
console.log(`已生成 ${path.relative(root, outFile)}`);
