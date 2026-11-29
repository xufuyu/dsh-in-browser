/**
 * Acorn AST 的公共编辑工具：游走、区间编辑、声明名提取、hashbang 处理。
 *
 * 三处调用方（`transform.ts` 的 ESM→CJS、`vm-shim.ts` 的 vm 源码改写、`module-loader.ts`
 * 的编译前剥 hashbang）原本各写一份，游走与区间编辑逐行等价；这里保留一份，
 * 差异用"语义不同的两个函数"表达（`hashbangEdit` 换成注释、`stripHashBang` 换成等长空格）。
 */

export interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

/** 一条区间编辑：`[start, end)` 替换成 `text`。 */
export interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** 同一位置有多个编辑时，后收集的先应用（例如 `await import(x)`）。 */
  readonly seq?: number;
}

/** 函数节点（用于计算"当前在函数内部"的深度：顶层 await / 动态 import 判定依赖它）。 */
export function isFunctionNode(node: AstNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

/**
 * 深度优先游走；`functionDepth` 是"当前在函数内部"的深度（0 = 模块/脚本顶层）。
 *
 * 跳过 `start`/`end`/`loc`/`range` 等位置字段，其余对象只要带 `type` 就当作子节点。
 */
export function walkAst(
  node: AstNode,
  visit: (node: AstNode, functionDepth: number) => void,
  functionDepth = 0,
): void {
  visit(node, functionDepth);
  const childDepth = isFunctionNode(node) ? functionDepth + 1 : functionDepth;
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range")
      continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (
          item !== null &&
          typeof item === "object" &&
          typeof (item as AstNode).type === "string"
        ) {
          walkAst(item as AstNode, visit, childDepth);
        }
      }
    } else if (
      value !== null &&
      typeof value === "object" &&
      typeof (value as AstNode).type === "string"
    ) {
      walkAst(value as AstNode, visit, childDepth);
    }
  }
}

/**
 * 应用区间编辑（按区间拼接，不重打印源码，保住位置敏感的代码）。
 *
 * 编辑区间互不重叠时走线性拼接（每字符只搬一次）；重叠或同起点冲突时退回逐条从后往前，
 * 正确性优先。两条路径对同一批编辑的输出一致，差别只在复杂度。
 */
export function applyEdits(source: string, edits: readonly Edit[]): string {
  if (edits.length === 0) return source;
  const sorted = edits
    .map((edit, index) => ({ ...edit, seq: index }))
    .sort((left, right) => left.start - right.start || left.seq - right.seq);
  if (canApplyLinear(sorted)) {
    let out = "";
    let cursor = 0;
    for (const edit of sorted) {
      out += source.slice(cursor, edit.start);
      out += edit.text;
      cursor = edit.end;
    }
    return out + source.slice(cursor);
  }
  const descending = [...sorted].sort(
    (left, right) => right.start - left.start || right.seq - left.seq,
  );
  let out = source;
  for (const edit of descending) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

/**
 * 线性拼接的安全条件：
 *   1. 编辑区间互不重叠（同一位置的"插入"不算重叠）；
 *   2. 同一位置若既有插入又有替换，所有插入都必须排在替换之前。
 */
function canApplyLinear(edits: readonly (Edit & { seq: number })[]): boolean {
  let lastEnd = 0;
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index]!;
    if (edit.start < lastEnd) return false;
    if (edit.start === edit.end) continue;
    // 替换之后不能再有同一 start 的编辑，否则文本顺序会与预期不同。
    for (let next = index + 1; next < edits.length && edits[next]!.start === edit.start; next += 1)
      return false;
    lastEnd = edit.end;
  }
  return true;
}

/** 一个声明语句里被声明的名字（`export const a = 1, { b } = x` 也要覆盖）。 */
export function declaredNames(declaration: AstNode): string[] {
  const names: string[] = [];
  const collect = (pattern: AstNode | null | undefined): void => {
    if (pattern === null || pattern === undefined) return;
    switch (pattern.type) {
      case "Identifier":
        names.push(String(pattern.name));
        return;
      case "ObjectPattern":
        for (const property of pattern.properties as AstNode[]) {
          collect(
            property.type === "Property"
              ? (property.value as AstNode)
              : (property.argument as AstNode),
          );
        }
        return;
      case "ArrayPattern":
        for (const element of pattern.elements as (AstNode | null)[]) collect(element);
        return;
      case "AssignmentPattern":
        collect(pattern.left as AstNode);
        return;
      case "RestElement":
        collect(pattern.argument as AstNode);
        return;
      default:
        return;
    }
  };
  if (declaration.type === "VariableDeclaration") {
    for (const declarator of declaration.declarations as AstNode[])
      collect(declarator.id as AstNode);
  } else if (
    declaration.type === "FunctionDeclaration" ||
    declaration.type === "ClassDeclaration"
  ) {
    if (declaration.id !== null) names.push(String((declaration.id as AstNode).name));
  }
  return names;
}

/**
 * hashbang 在普通函数体 / eval 里不合法：整行改成 `//` 注释（等长，保行号/列号）。
 *
 * 与 {@link stripHashBang} 的区别：这里产出 `Edit`（跟着其它编辑一起拼接），注释形态不会
 * 改变后续编辑的偏移；loader 那份直接返回替换后的源码、用空格填充。
 */
export function hashbangEdit(source: string): Edit | undefined {
  if (!source.startsWith("#!")) return undefined;
  const newline = source.indexOf("\n");
  const end = newline === -1 ? source.length : newline;
  return { start: 0, end: end, text: `//${source.slice(2, end)}` };
}

/**
 * 剥掉源码开头的 hashbang（`#!...`），**等长替换成空格**：保持行号/列号不变，
 * `new Function` 的报错位置仍然对得上原文件。
 *
 * Node 自己在编译前就做这一步（`Module._compile` 里的 `stripShebang`），所以这是
 * 补 Node 语义而不是给某个应用打补丁：镜像树里 `dsh/lib/bin.js`、
 * `libreoffice-kit/lib/cli.js`、`koffi/cnoke.cjs` 等文件都带 `#!/usr/bin/env node`。
 */
export function stripHashBang(source: string): string {
  if (!source.startsWith("#!")) return source;
  const newline = source.indexOf("\n");
  const end = newline === -1 ? source.length : newline;
  return `${" ".repeat(end)}${source.slice(end)}`;
}
