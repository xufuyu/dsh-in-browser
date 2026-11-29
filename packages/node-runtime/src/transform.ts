/**
 * 用户代码的 ESM → CJS lowering：浏览器没有可挂虚拟文件系统的原生 ESM loader，
 * `await`/`for await` 必须注入 `__als` 帧恢复；包装参数用 `__dshweb_*` 前缀，
 * 因为 `module`/`require` 等都是合法 ESM 顶层声明。顶层 await 只在动态 import 边允许。
 */
import { parse } from "acorn";
import { applyEdits, declaredNames, walkAst, type AstNode, type Edit } from "./ast.ts";

/**
 * 降级结果的契约版本：构建期把 `lowerModule()` 的输出放进树容器，运行时只有
 * `容器索引里的 lv === TRANSFORM_VERSION` 才敢直接当 function body 用。
 * 改输出形态（PRELUDE、注入名、编辑策略、await 处理）必须 +1，否则预降级代码会按错误语义执行。
 *
 * `3`：纯 CJS 也开始包 `__als.aw(...)`（见 `alsEdits`），所以 `lv === 2` 的容器内容不再等价。
 */
export const TRANSFORM_VERSION = 3;

/**
 * 注入到 ESM 降级函数体的标识符：必须带前缀，避免与合法 ESM 顶层声明撞名。
 */
export const ESM_INJECTED = {
  exports: "__dshweb_exports",
  require: "__dshweb_require",
  module: "__dshweb_module",
  filename: "__dshweb_filename",
  dirname: "__dshweb_dirname",
  als: "__als",
  importMeta: "__importMeta",
  dynamicImport: "__dynamicImport",
} as const;

type Node = AstNode;

export interface TransformOptions {
  readonly source: string;
  readonly filename: string;
  /**
   * 允许顶层 await（只给动态 import 边用）：产出的函数体必须放进 async 函数。
   * 默认 false 时抛 `ERR_TLA_NOT_SUPPORTED`，构建期预降级走这条，`lv` 契约不变。
   */
  readonly allowTopLevelAwait?: boolean;
}

export interface TransformResult {
  /** 可直接交给 `new Function(...)`（或 async 版本）的函数体。 */
  readonly code: string;
  /** 是否真的做过 ESM 转换（纯 CJS 源码原样返回）。 */
  readonly esm: boolean;
  /**
   * 是否含**顶层** await / `for await`（= 异步模块）。只有 `allowTopLevelAwait` 时
   * 才可能为 true；此时 `code` 是 async 函数体，`esm` 可能为 false（没有 import/export
   * 的纯 TLA 文件）。
   */
  readonly tla: boolean;
}

const PRELUDE = `"use strict";
Object.defineProperty(${ESM_INJECTED.exports}, "__esModule", { value: true });
const __dshweb_export = (target, name, get) => Object.defineProperty(target, name, { get, enumerable: true, configurable: true });
const __dshweb_reExport = (target, source) => {
  for (const key of Object.keys(source)) {
    if (key === "default" || Object.prototype.hasOwnProperty.call(target, key)) continue;
    __dshweb_export(target, key, () => source[key]);
  }
};
const __dshweb_interopDefault = (mod) => (mod && mod.__esModule ? mod.default : mod);
`;

const quote = (value: string): string => JSON.stringify(value);

function localName(specifier: { local: { name: string } }): string {
  return specifier.local.name;
}

export function lowerModule(options: TransformOptions): TransformResult {
  const { source } = options;
  const allowTopLevelAwait = options.allowTopLevelAwait === true;
  const ast = parse(source, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowHashBang: true,
    locations: false,
  }) as unknown as Node;

  const edits: Edit[] = [];
  /** 只属于动态 `import()` 的改写：纯 CJS 也要生效。 */
  const dynamicImportEdits: Edit[] = [];
  /**
   * 只属于 ALS 帧恢复的改写（`await` / `for await`）：纯 CJS 也要生效。
   *
   * DSH 的 `AsyncLocalStorage` 依赖"每个挂起点都恢复帧"：V8 的 continuation-preserved
   * embedder data 在我们的宿主里退化成一个全局槽，只有 `await __als.aw(x)` 会在恢复时
   * 把它放回去。少了这一步，`getStore()` 在 await 之后读到的是别人的帧或空值 ——
   * 表现为 `HMR profile reconciliation must run inside runExclusive` 这类假失败。
   */
  const alsEdits: Edit[] = [];
  const imports: string[] = [];
  let esm = false;
  let tla = false;
  let temp = 0;
  const nextTemp = (): string => `__dshweb_m${++temp}`;
  /** 顶层 await / 顶层 `for await`：默认拒绝；允许时记 tla 并继续包 ALS。 */
  const topLevelAwait = (): void => {
    tla = true;
    if (!allowTopLevelAwait) {
      throw Object.assign(
        new Error(`${options.filename}: top-level await is not supported by CJS lowering`),
        {
          code: "ERR_TLA_NOT_SUPPORTED",
        },
      );
    }
  };

  for (const statement of ast.body as Node[]) {
    if (statement.type === "ImportDeclaration") {
      esm = true;
      const specifier = statement.source as { value: string };
      const names = statement.specifiers as Node[];
      const request = `${ESM_INJECTED.require}(${quote(specifier.value)})`;
      const defaultSpec = names.find((node) => node.type === "ImportDefaultSpecifier");
      const namespaceSpec = names.find((node) => node.type === "ImportNamespaceSpecifier");
      const named = names.filter((node) => node.type === "ImportSpecifier");
      const moduleVar = names.length > 0 ? nextTemp() : "";
      if (moduleVar !== "") imports.push(`const ${moduleVar} = ${request};`);
      if (defaultSpec !== undefined) {
        imports.push(
          `const ${localName(defaultSpec as never)} = __dshweb_interopDefault(${moduleVar});`,
        );
      }
      if (namespaceSpec !== undefined) {
        imports.push(
          `const ${localName(namespaceSpec as never)} = ${namespaceSpec === undefined ? request : moduleVar};`,
        );
      }
      if (named.length > 0) {
        const bindings = named.map((node) => {
          const imported = (node.imported as { name: string }).name;
          const local = localName(node as never);
          return imported === local ? local : `${imported}: ${local}`;
        });
        imports.push(`const { ${bindings.join(", ")} } = ${moduleVar};`);
      }
      edits.push({ start: statement.start, end: statement.end, text: "" });
      continue;
    }

    if (statement.type === "ExportNamedDeclaration") {
      esm = true;
      const declaration = statement.declaration as Node | null;
      const sourceNode = statement.source as { value: string } | null;
      const specifiers = (statement.specifiers ?? []) as Node[];
      if (declaration !== null) {
        // `export const/function/class …`：保留声明，改成 getter 导出。
        edits.push({ start: statement.start, end: declaration.start, text: "" });
        const names = declaredNames(declaration);
        for (const name of names)
          edits.push({
            start: statement.end,
            end: statement.end,
            text: `\n__dshweb_export(${ESM_INJECTED.exports}, ${quote(name)}, () => ${name});`,
          });
        continue;
      }
      if (sourceNode !== null) {
        const moduleVar = nextTemp();
        imports.push(`const ${moduleVar} = ${ESM_INJECTED.require}(${quote(sourceNode.value)});`);
        const lines = specifiers.map((node) => {
          const local = (node.local as { name: string }).name;
          const exported = (node.exported as { name: string }).name;
          return `__dshweb_export(${ESM_INJECTED.exports}, ${quote(exported)}, () => ${moduleVar}.${local});`;
        });
        edits.push({ start: statement.start, end: statement.end, text: lines.join("\n") });
        continue;
      }
      const lines = specifiers.map((node) => {
        const local = (node.local as { name: string }).name;
        const exported = (node.exported as { name: string }).name;
        return `__dshweb_export(${ESM_INJECTED.exports}, ${quote(exported)}, () => ${local});`;
      });
      edits.push({ start: statement.start, end: statement.end, text: lines.join("\n") });
      continue;
    }

    if (statement.type === "ExportDefaultDeclaration") {
      esm = true;
      const declaration = statement.declaration as Node;
      edits.push({
        start: statement.start,
        end: declaration.start,
        text: `${ESM_INJECTED.exports}.default = `,
      });
      continue;
    }

    if (statement.type === "ExportAllDeclaration") {
      esm = true;
      const sourceNode = statement.source as { value: string };
      if (statement.exported != null) {
        const exported = (statement.exported as { name: string }).name;
        edits.push({
          start: statement.start,
          end: statement.end,
          text: `__dshweb_export(${ESM_INJECTED.exports}, ${quote(exported)}, () => ${ESM_INJECTED.require}(${quote(sourceNode.value)}));`,
        });
      } else {
        edits.push({
          start: statement.start,
          end: statement.end,
          text: `__dshweb_reExport(${ESM_INJECTED.exports}, ${ESM_INJECTED.require}(${quote(sourceNode.value)}));`,
        });
      }
      continue;
    }
  }

  walkAst(ast, (node, depth) => {
    if (node.type === "AwaitExpression") {
      if (depth === 0) topLevelAwait();
      const argument = node.argument as Node;
      const open: Edit = { start: argument.start, end: argument.start, text: " __als.aw(" };
      edits.push(open);
      edits.push({ start: argument.end, end: argument.end, text: ")" });
      alsEdits.push(open, { start: argument.end, end: argument.end, text: ")" });
      return;
    }
    if (node.type === "ForOfStatement" && node.await === true) {
      // `for await (x of y)` 在模块顶层同样是 TLA（只有 async 函数/函数体里合法）。
      if (depth === 0) topLevelAwait();
      const right = node.right as Node;
      const open: Edit = { start: right.start, end: right.start, text: " __als.awIter(" };
      edits.push(open);
      edits.push({ start: right.end, end: right.end, text: ")" });
      alsEdits.push(open, { start: right.end, end: right.end, text: ")" });
      return;
    }
    if (node.type === "MetaProperty" && (node.meta as { name: string }).name === "import") {
      edits.push({ start: node.start, end: node.end, text: "__importMeta" });
      return;
    }
    if (node.type === "ImportExpression") {
      const edit: Edit = {
        start: node.start,
        end: node.start + "import".length,
        text: "__dynamicImport",
      };
      edits.push(edit);
      dynamicImportEdits.push(edit);
      return;
    }
  });

  // 纯 CJS（没有 import/export、没有顶层 await）：不做 ESM 改写，但 **await 的 ALS 帧
  // 恢复和动态 `import()` 必须保留**：
  //   * CJS 里的 `import()` 会被 V8 当原生动态导入、按页面 origin 解析
  //     （`import('chalk')` 报 "Failed to resolve module specifier 'chalk'"）；
  //   * `await` 不包 `__als.aw` 的话，await 之后的 `AsyncLocalStorage.getStore()` 会读到
  //     别人的帧或空值（DSH 的 `runExclusive`/`getStore` 守卫因此会假失败）。
  // 纯 TLA 文件（只有顶层 await、没有 import/export）走下面的 ESM 分支（async 函数体）。
  if (!esm && !tla) {
    if (alsEdits.length === 0 && dynamicImportEdits.length === 0)
      return { code: source, esm: false, tla: false };
    return {
      code: applyEdits(source, [...alsEdits, ...dynamicImportEdits]),
      esm: false,
      tla: false,
    };
  }

  const body = applyEdits(source, edits);
  return { code: `${PRELUDE}${imports.join("\n")}\n${body}`, esm, tla };
}
