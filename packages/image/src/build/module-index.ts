/**
 * 容器索引里的模块格式 + **构建期 ESM 预降级**（`DSHTREE1` v2 的 `f` / `lv` 字段）。
 *
 * 格式判定只取决于只读树的内容，构建时算一次写进索引，运行期就不必对每个 `.js` 跑
 * `lowerModule()`（acorn parse + 编辑）：
 *
 *   - `f`  ：格式。命中的文件直接按 cjs/esm/json 求值，省掉这遍 parse。
 *   - `lv` ：预降级标记。ESM 文件的内容区放 `lowerModule()` 的输出（function body），运行期
 *            `evaluateEsm` 的 `prepared` 分支原样喂进去 —— **不写第二套求值**。
 *
 * 判定必须和运行期**逐字节同语义**（否则就是行为变化）：
 *
 *   1. 扩展名：`.mjs` → esm、`.cjs` → cjs、`.json` → json；
 *   2. `.js`：最近的 `package.json` 有 `"type": "module"` → esm，否则按语法嗅探
 *      （有 import/export 才是 ESM —— 打包器的 `.dsh-chunks/` 就落在这条路上）；
 *   3. 嗅探 `lowerModule()` 抛错（顶层 await、语法错）→ 按 CJS，和运行期 `load()` 的 catch
 *      分支一致，让 `new Function` 在真正加载时抛原来的错误。
 *
 * 声明了 `dsh.client` 的包，`client*.js` 是浏览器用 `<script src>` 直接加载的经典脚本
 * （`window.__ModuleLoader__.load({...})` IIFE），**不经过我们的模块加载器、绝不能降级**。
 * 这里按命名 + 签名跳过：命名的文件里万一出现 import/export 语句，就退回正常判定并留一条
 * warning，宁可多算不可算错。
 */
import { extname } from "node:path";

import { lowerModule, stripHashBang } from "@dshweb/node-runtime";

/** 与 `ModuleLoader` 的 `ModuleRecord["format"]` 同形。 */
export type ModuleFormat = "cjs" | "esm" | "json";

/** 一个文件的构建期模块信息（写进容器索引）。 */
export interface ModuleFacts {
  readonly format: ModuleFormat;
  /** 预降级后的 function body（仅 esm 且降级成功；null 表示保持原样）。 */
  readonly loweredCode?: string;
  /** 浏览器经典脚本（跳过判定/降级的文件）。 */
  readonly classic?: boolean;
}

/** 最近一级 `package.json` 的上下文（`collect` 递归时携带）。 */
export interface PackageContext {
  readonly type?: string;
  readonly dshClient: boolean;
  readonly name?: string;
}

/** `dsh-client-modules` 浏览器端按 URL 直接取的块名（见其 `CLIENT_CHUNK` 常量）。 */
const CLIENT_CHUNK = /^client(\.[A-Za-z0-9_-]+)*\.js$/u;
/**
 * 浏览器经典脚本的注册签名（`dsh-client-modules/lib/client.js` 的加载方式）。
 *
 * 用它做"确实是经典脚本"的构建期断言，而不是扫描 import/export —— 那些大块里有
 * 成片的内联文档/字符串（`client.pdf.js` 58 KB 的 license 头、cordis-client-runner
 * 里内嵌的 typert 文档），按行扫 import/export 会大面积假阳性。
 */
const CLASSIC_SIGNATURE = "window.__ModuleLoader__.load(";
/** 签名出现位置的搜索窗口：`client.pdf.js` / `client.excel.js` 前面有几十 KB license 头。 */
const CLASSIC_SIGNATURE_WINDOW = 128 * 1024;

export const isModuleFile = (name: string): boolean => {
  const ext = extname(name);
  return ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".json";
};

/** 从 package.json 内容提取判定需要的两个字段（解析失败按"没有 manifest"处理）。 */
export function packageContextOf(text: string): PackageContext | undefined {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (manifest === null || typeof manifest !== "object") return undefined;
  const record = manifest as { type?: unknown; name?: unknown; dsh?: { client?: unknown } };
  return {
    ...(typeof record.type === "string" ? { type: record.type } : {}),
    dshClient:
      record.dsh !== undefined &&
      record.dsh !== null &&
      typeof record.dsh === "object" &&
      record.dsh.client !== undefined,
    ...(typeof record.name === "string" ? { name: record.name } : {}),
  };
}

/**
 * 判定一个文件的模块格式，并（对 ESM）生成预降级内容。
 */
export function classifyModule(
  name: string,
  source: string,
  filename: string,
  pkg: PackageContext | undefined,
  warn: (message: string) => void,
): ModuleFacts | undefined {
  const ext = extname(name);
  if (ext === ".json") return { format: "json" };

  // 浏览器经典脚本：不判定、不降级（它们在页面上是 <script src>，不是我们的模块）。
  // `client.node.js` 是 Node 条件分支的 ESM（exports 里 `node` 指向它），不在跳过名单里。
  if (pkg?.dshClient === true && CLIENT_CHUNK.test(name) && !name.endsWith(".node.js")) {
    if (source.slice(0, CLASSIC_SIGNATURE_WINDOW).includes(CLASSIC_SIGNATURE)) {
      return { format: "cjs", classic: true };
    }
    warn(
      `${filename}: looks like a dsh.client classic script but has no ${CLASSIC_SIGNATURE} signature; classified as a normal module`,
    );
  }

  // `.mjs`（以及 `"type": "module"` 包里的 `.js`）按 Node 语义**就是 ESM**，
  // 哪怕它没有 import/export（`@xterm` 的 .mjs 就是纯 CJS 内容）：运行期会走
  // evaluateEsm，lowerModule 对非 ESM 源码原样返回，所以预降级内容 = 源码本身。
  //
  // `.cjs` **不**受 package.json 的 `type` 影响（Node 语义：扩展名优先）。把 `type: module`
  // 包里的 `.cjs` 标成 esm 会让 `dsh-session-persistence-jsonl/lib/worker.cjs`（内容是 CJS）
  // 按 ESM 执行，报 `require is not defined`。
  const isEsmByPackage = ext === ".mjs" || (ext === ".js" && pkg?.type === "module");
  if (isEsmByPackage) {
    try {
      const result = lowerModule({ source: stripHashBang(source), filename });
      return { format: "esm", loweredCode: result.code };
    } catch {
      // 顶层 await / 语法错：保持 esm（与运行期 formatOf 一致），让运行期抛原来的错。
      return { format: "esm" };
    }
  }

  // `.js`/`.cjs` 且没有 `"type": "module"`：按语法嗅探，和运行期 load() 的 cjs 分支同一逻辑。
  // `.cjs` 也要嗅探：树上有 `.cjs` 装的是 ESM（`dsh-session-persistence-jsonl/lib/worker.cjs`）。
  try {
    const result = lowerModule({ source: stripHashBang(source), filename });
    if (!result.esm) return { format: "cjs" };
    return { format: "esm", loweredCode: result.code };
  } catch {
    // 顶层 await / 语法错：运行期也是"嗅探失败按 CJS"，让 new Function 抛真正的错误。
    return { format: "cjs" };
  }
}
