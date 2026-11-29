/**
 * 把**最终镜像目录**打成宿主可读的容器（`DSHTREE1`，格式定义在
 * `@dshweb/node-runtime/fs-tree`），让浏览器 Worker 直接读 `/opt/dsh`，不必为每个文件绕
 * 一圈 VM → capd；同一份内容再由 VM Worker 挂成 9p 给 guest。
 *
 * DSH Worker 需要自己的字节源：`fs.readFileSync` 是**同步** API，不可能等一次异步 9p/消息
 * 往返，所以字节必须先到 Worker 里。逐文件压缩（宿主的 `node:zlib`，比 JS 快得多）让 Worker
 * 只解压真正读到的文件；布局交给共享编码器，保证"打包器写的"和"运行时读的"是同一份定义。
 *
 * 容器里还替运行期回答只取决于只读树的问题（见 `module-index.ts` / `module-graph.ts`）：每个
 * JS 文件的格式（`f`）、ESM 预降级后的 function body（`lv` + 内容区替换）与模块解析清单
 * （`g`）。运行期因此不必对每个 `.js` 再跑 acorn，也不必再走 Node 搜索链。
 *
 * **只改容器，不改 `dist/image`**：产物目录里的文件是硬链接回输入树的，就地替换内容会截断
 * pnpm store；预降级放在编码这一步，镜像目录仍是构建流水线的原始产物（可审计、`image:probe`
 * 照常使用）。
 *
 * 输入就是 `dist/image`（`/opt/dsh` 的完整内容），所以这里**只编码**，不往里塞文件。
 */
import {
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { encodeTreeBlob, TRANSFORM_VERSION, type TreeBlobRecord } from "@dshweb/node-runtime";

import { IMAGE_DIR, TREE_BLOB_PATH } from "../paths.ts";
import { buildModuleGraph, moduleGraphStats, type ModuleGraphStats } from "./module-graph.ts";
import {
  classifyModule,
  isModuleFile,
  packageContextOf,
  type PackageContext,
} from "./module-index.ts";

/** 构建期模块索引的统计（CLI 打出来，确认索引覆盖与降级规模）。 */
export interface ModuleIndexStats {
  readonly esm: number;
  readonly cjs: number;
  readonly json: number;
  readonly lowered: number;
  readonly classic: number;
  readonly warnings: readonly string[];
  readonly ms: number;
}

export interface TreeBlobStats {
  readonly entries: number;
  readonly files: number;
  readonly dirs: number;
  readonly links: number;
  readonly bytes: number;
  readonly contentBytes: number;
  readonly indexBytes: number;
  readonly modules: ModuleIndexStats;
  readonly graph: ModuleGraphStats;
  readonly ms: number;
}

/** 读文件头两个字节，判断是不是 shebang（宿主 Windows 没有 exec 位）。 */
function hasShebang(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(2);
    const count = readSync(fd, head, 0, 2, 0);
    return count === 2 && head[0] === 0x23 && head[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 权限位：`bin/`、`.bin/` 下的文件按可执行算，带 shebang 的也算。
 *
 * 其余一律 0644 —— `access(X_OK)` 只看这一位，给多了会让"能不能执行"的回答失真。
 */
function modeOf(relPath: string, file: string): number {
  const parts = relPath.split("/");
  if (parts.includes("bin") || parts.includes(".bin")) return 0o755;
  return hasShebang(file) ? 0o755 : 0o644;
}

/** 读本目录的 package.json，作为子树的"最近 manifest"（格式判定要用 `type`/`dsh.client`）。 */
function manifestContextOf(
  dir: string,
  inherited: PackageContext | undefined,
): PackageContext | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "package.json"), "utf8");
  } catch {
    return inherited;
  }
  return packageContextOf(text) ?? inherited;
}

interface Collected {
  readonly records: TreeBlobRecord[];
  readonly modules: ModuleIndexStats;
}

function collect(root: string): Collected {
  const records: TreeBlobRecord[] = [];
  const warnings: string[] = [];
  const modules = { esm: 0, cjs: 0, json: 0, lowered: 0, classic: 0 };
  const classifyStart = Date.now();

  const visit = (dir: string, prefix: string, inherited: PackageContext | undefined): void => {
    const pkg = manifestContextOf(dir, inherited);
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const info = statSync(full);
      const mtimeMs = Math.trunc(info.mtimeMs);
      if (info.isSymbolicLink()) {
        records.push({
          path: rel,
          type: "l",
          mode: 0o777,
          size: 0,
          mtimeMs,
          target: readlinkSync(full),
        });
      } else if (info.isDirectory()) {
        records.push({ path: rel, type: "d", mode: 0o755, size: 0, mtimeMs });
        visit(full, rel, pkg);
      } else {
        const mode = modeOf(rel, full);
        let raw = readFileSync(full);
        let format: TreeBlobRecord["format"];
        let lowered: number | undefined;
        if (isModuleFile(name)) {
          const text = raw.toString("utf8");
          const facts = classifyModule(name, text, full, pkg, (message) => warnings.push(message));
          if (facts !== undefined) {
            format = facts.format;
            if (facts.format === "json") modules.json += 1;
            else if (facts.format === "cjs") modules.cjs += 1;
            else modules.esm += 1;
            if (facts.classic === true) modules.classic += 1;
            if (facts.loweredCode !== undefined) {
              // 内容区放预降级后的 function body：运行期 evaluateEsm 直接 `new Function`。
              raw = Buffer.from(facts.loweredCode, "utf8");
              lowered = TRANSFORM_VERSION;
              modules.lowered += 1;
            }
          }
        }
        records.push({
          path: rel,
          type: "f",
          mode,
          size: raw.length,
          mtimeMs,
          compressed: gzipSync(raw, { level: 9 }),
          ...(format === undefined ? {} : { format }),
          ...(lowered === undefined ? {} : { lowered }),
        });
      }
    }
  };
  visit(root, "", undefined);
  return {
    records,
    modules: { ...modules, warnings, ms: Date.now() - classifyStart },
  };
}

/** 打包并写盘；返回统计。 */
export function writeTreeBlob(input: string, output: string): TreeBlobStats {
  const t0 = Date.now();
  const { records, modules } = collect(input);
  // 容器 v3：把"运行时不必再问宿主"的解析结果一起封进去（见 module-graph.ts）。
  // 在**产物树**上算，和运行期看到的路径逐个一致。
  const graph = buildModuleGraph(input);
  const bytes = encodeTreeBlob(records, graph);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, bytes);
  const files = records.filter((record) => record.type === "f");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    entries: records.length,
    files: files.length,
    dirs: records.filter((record) => record.type === "d").length,
    links: records.filter((record) => record.type === "l").length,
    bytes: bytes.byteLength,
    contentBytes: files.reduce((sum, record) => sum + (record.compressed?.byteLength ?? 0), 0),
    indexBytes: view.getUint32(20, true),
    modules,
    graph: moduleGraphStats(graph),
    ms: Date.now() - t0,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const source = resolve(arg("--tree") ?? IMAGE_DIR);
  const target = resolve(arg("--out") ?? TREE_BLOB_PATH);
  console.log(`[blob] packing ${source}`);
  const stats = writeTreeBlob(source, target);
  const index = stats.modules;
  const graph = stats.graph;
  console.log(
    `[blob] ${target}\n` +
      `   ${String(stats.entries)} entries (${String(stats.files)} files / ${String(stats.dirs)} dirs / ${String(stats.links)} links)\n` +
      `   content ${(stats.contentBytes / 1048576).toFixed(1)} MB\n` +
      `   module index: esm ${String(index.esm)} / cjs ${String(index.cjs)} / json ${String(index.json)}, ` +
      `classic scripts skipped ${String(index.classic)}, pre-lowered ${String(index.lowered)} (TRANSFORM_VERSION=${String(TRANSFORM_VERSION)}), ` +
      `${(index.ms / 1000).toFixed(1)} s\n` +
      `   module graph (v3): ${String(graph.packages)} unique packages (${String(graph.ambiguous)} ambiguous skipped)` +
      ` / ${String(graph.roots)} node_modules roots / ${String(graph.dependencies)} dependency edges (${String(graph.missing)} missing in image), ` +
      `encoded ${(graph.bytes / 1024).toFixed(1)} KB\n` +
      `   container ${(stats.bytes / 1048576).toFixed(1)} MB in ${(stats.ms / 1000).toFixed(1)} s`,
  );
  for (const warning of index.warnings.slice(0, 10)) console.warn(`   warning: ${warning}`);
  if (index.warnings.length > 10)
    console.warn(
      `   warning: ${String(index.warnings.length - 10)} more classic-script assertions`,
    );
}
