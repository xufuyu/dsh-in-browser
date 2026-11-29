/**
 * `@dshweb/files` 的纯函数层：路径、排序、命名、格式化。不 import React、不碰 DOM，
 * 只做字符串计算，`node --test` 可以通过构建产物直接验证（见 test/model.test.mjs）。
 */

/** capd 报的条目类型；`other` 覆盖 fifo/socket/设备等。 */
export type FsEntryKind = "file" | "directory" | "symlink" | "other";

export interface FsEntry {
  readonly name: string;
  /** 解引用后的类型：符号链接指向目录时是 `directory`，这样点进去能直接进入。 */
  readonly kind: FsEntryKind;
  /** readdir 报的符号链接（即使指向文件也保留这个标记）。 */
  readonly link: boolean;
  /** 文件大小；目录/未知为 null（capd 的 statv 失败项也是 null）。 */
  readonly size: number | null;
  /** 修改时间（ms）；未知为 null。 */
  readonly mtimeMs: number | null;
}

/** 编辑器支持的高亮语言；不认识的后缀按纯文本处理。 */
export type LanguageId = "javascript" | "json" | "yaml" | "markdown" | "text";

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
]);

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ...IMAGE_EXTENSIONS,
  "pdf",
  "zip",
  "gz",
  "bz2",
  "xz",
  "zst",
  "tar",
  "7z",
  "rar",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "wasm",
  "so",
  "o",
  "a",
  "exe",
  "dll",
  "bin",
  "dat",
  "sqlite",
  "db",
  "mp3",
  "mp4",
  "webm",
  "mov",
  "wav",
]);

/** 路径的最后一个分量；`/` 的 basename 是空串。 */
export function baseName(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === "/") return "";
  const index = normalized.lastIndexOf("/");
  return normalized.slice(index + 1);
}

/** 父目录；根目录的父目录仍是根。 */
export function parentPath(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === "/") return "/";
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "/" : normalized.slice(0, index);
}

/** 目录 + 名字；目录是根时不重复斜杠。 */
export function joinPath(dir: string, name: string): string {
  const normalized = normalizePath(dir);
  if (normalized === "/") return normalizePath(`/${name}`);
  return normalizePath(`${normalized}/${name}`);
}

/** 词法归一：折叠 `.`/`..`/重复斜杠；不做真实文件系统校验（capd 会做）。 */
export function normalizePath(path: string): string {
  const absolute = path.startsWith("/") ? path : `/${path}`;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** 小写扩展名（不含点）；没有扩展名时为空串。 */
export function extensionOf(path: string): string {
  const name = baseName(path);
  const index = name.lastIndexOf(".");
  if (index <= 0) return "";
  return name.slice(index + 1).toLowerCase();
}

/**
 * 面包屑：`/data/a/b` → `[/ , data, a, b]`，每项带自己那一级的绝对路径。
 *
 * 路径栏只渲染这一份数据：点第 i 级就是回到第 i 级（这是唯一的"向上"操作）。
 */
export function crumbsOf(
  path: string,
): readonly { readonly name: string; readonly path: string }[] {
  const crumbs: { name: string; path: string }[] = [{ name: "/", path: "/" }];
  let current = "";
  for (const part of normalizePath(path).split("/")) {
    if (part === "") continue;
    current += `/${part}`;
    crumbs.push({ name: part, path: current });
  }
  return crumbs;
}

/**
 * 粘贴时的候选名字：`a.txt` → `a 副本.txt`、`a 副本 2.txt`…
 *
 * 只算名字不查重；调用方按顺序 `stat` 到第一个不存在的候选（见 app.tsx）。
 * 点开头的隐藏文件没有扩展名（`.env` → `.env 副本`），与 `extensionOf` 同口径。
 */
export function copyName(name: string, index: number): string {
  const dot = name.lastIndexOf(".");
  const hasExtension = dot > 0;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : "";
  const suffix = index <= 1 ? " 副本" : ` 副本 ${String(index)}`;
  return `${stem}${suffix}${extension}`;
}

/** 按扩展名选高亮语言。 */
export function languageOf(path: string): LanguageId {
  switch (extensionOf(path)) {
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
    case "ts":
    case "mts":
    case "cts":
    case "tsx":
      return "javascript";
    case "json":
    case "jsonc":
    case "json5":
      return "json";
    case "yml":
    case "yaml":
      return "yaml";
    case "md":
    case "markdown":
    case "mdx":
      return "markdown";
    default:
      return "text";
  }
}

/** 可以内联预览的图片（用 Blob URL）。 */
export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(path));
}

/** 已知的二进制后缀：不尝试当文本打开，直接给"下载"（诚实告知）。 */
export function isBinaryPath(path: string): boolean {
  return BINARY_EXTENSIONS.has(extensionOf(path));
}

/**
 * 把字节解成 UTF-8 文本；不是文本时 `binary: true`。
 *
 * 判定标准与编辑器一致：非法 UTF-8，或前 8 KiB 出现 NUL（含 UTF-16 的典型形态）。
 * 用 `TextDecoder(fatal)` 而不是看字符替换符：`0xFF` 合法与非法的边界只有它能判。
 */
export function decodeUtf8(bytes: Uint8Array): { readonly text: string; readonly binary: boolean } {
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 8192));
  for (const byte of head) {
    if (byte === 0) return { text: "", binary: true };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // BOM 不显示，但保存时不主动加回去（用户看到什么就写什么）。
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, binary: false };
  } catch {
    return { text: "", binary: true };
  }
}

/** 编码回字节（统一 UTF-8；行尾由调用方保留在 text 里，不改写）。 */
export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** 文件主要用哪种行尾；保存时原样写回，不做转换。 */
export function detectLineEnding(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** 行数（末尾换行不多算一行，与编辑器行号一致）。 */
export function countLines(text: string): number {
  if (text === "") return 1;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return text.endsWith("\n") ? lines - 1 : lines;
}

/** 人类可读的字节数（与 @dshweb/plugin-kit 的 formatBytes 同口径，避免跨包依赖）。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${String(Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * 列表里的时间列：同年 `11-27 13:20`，跨年 `2025-11-27`。
 *
 * `now` 可注入，测试不依赖当前时间。时间戳缺失时返回空串（列宽由 CSS 固定，不会跳）。
 */
export function formatMtime(mtimeMs: number | null | undefined, now = Date.now()): string {
  if (mtimeMs === null || mtimeMs === undefined || !Number.isFinite(mtimeMs) || mtimeMs <= 0) {
    return "";
  }
  const date = new Date(mtimeMs);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (date.getFullYear() !== new Date(now).getFullYear())
    return `${String(date.getFullYear())}-${monthDay}`;
  return `${monthDay} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 目录在前、同类按名字排序（不区分大小写）。 */
export function sortEntries(entries: readonly FsEntry[]): FsEntry[] {
  return [...entries].sort((left, right) => {
    const leftDir = left.kind === "directory" ? 0 : 1;
    const rightDir = right.kind === "directory" ? 0 : 1;
    if (leftDir !== rightDir) return leftDir - rightDir;
    return left.name.localeCompare(right.name, "en", { sensitivity: "base" });
  });
}
