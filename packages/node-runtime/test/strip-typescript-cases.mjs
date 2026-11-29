/**
 * `module.stripTypeScriptTypes` 的逐字对照用例（pinned Node 24.22.3 为 oracle）。
 * 这里只放输入；期望输出在 `fixtures/strip-typescript-node24-cases.json`，由钉住的 Node 生成。
 * 覆盖类型语法、enum/namespace 的 strip-only 报错与 transform 成功、装饰器、shebang/BOM/CRLF、
 * sourceMap、PTC 的 async function 前后缀切片、非法语法/非法参数的错误类型。
 */
export const CASES = [
  { name: "basic-annotation", code: "const x: number = 1;\nexport { x };\n" },
  { name: "basic-no-options", code: "const x: number = 1" },
  {
    name: "interface-type-alias",
    code: "interface A { a: string }\ntype B = A & { b: number };\nconst value: B = { a: 'a', b: 1 };\nexport { value };\n",
  },
  {
    name: "generics-as-satisfies",
    code: "function f<T>(x: T): T { return x; }\nconst y = f<string>('a') as unknown as number;\nconst z = { a: 1 } satisfies Record<string, number>;\nexport { y, z };\n",
  },
  {
    name: "class-param-property-strip",
    code: "class C { x: number = 1; private y?: string; constructor(public z: number) {} }\nexport { C };\n",
  },
  {
    name: "class-fields-strip",
    code: "class C { x: number = 1; private y?: string; readonly z = 2; }\nexport { C };\n",
  },
  { name: "enum-strip", code: "enum E { A, B }\nexport { E };\n" },
  {
    name: "enum-transform",
    code: "enum E { A, B }\nexport { E };\n",
    options: { mode: "transform" },
  },
  { name: "namespace-strip", code: "namespace N { export const a = 1; }\nexport { N };\n" },
  {
    name: "namespace-transform",
    code: "namespace N { export const a = 1; }\nexport { N };\n",
    options: { mode: "transform" },
  },
  {
    name: "decorator-strip",
    code: "function dec(t: unknown, c: unknown): void {}\n@dec\nclass D {}\nexport { D };\n",
  },
  {
    name: "decorator-transform",
    code: "function dec(t: unknown, c: unknown): void {}\n@dec\nclass D {}\nexport { D };\n",
    options: { mode: "transform" },
  },
  {
    name: "import-type",
    code: "import type { A } from './a.ts';\nimport { type B, c } from './b.ts';\nexport type { A };\nexport { c };\n",
  },
  {
    name: "declare-abstract-override",
    code: "declare const d: number;\nabstract class Base { abstract m(): void; }\nclass Sub extends Base { override m(): void {} }\nexport { Sub, d };\n",
  },
  { name: "shebang", code: "#!/usr/bin/env node\nconst x: number = 1;\n" },
  { name: "bom", code: "\uFEFFconst x: number = 1;\n" },
  {
    name: "source-url",
    code: "const x: number = 1;\n",
    options: { sourceUrl: "file:///tmp/x.ts" },
  },
  { name: "source-url-empty", code: "const x: number = 1;\n", options: { sourceUrl: "" } },
  {
    name: "source-map-transform",
    code: "const x: number = 1;\n",
    options: { mode: "transform", sourceMap: true },
  },
  {
    name: "source-map-transform-url",
    code: "enum E { A }\nexport { E };\n",
    options: { mode: "transform", sourceMap: true, sourceUrl: "file:///tmp/enum.ts" },
  },
  {
    name: "source-map-strip-rejected",
    code: "const x: number = 1;\n",
    options: { sourceMap: true },
  },
  {
    name: "ptc-program-prefix",
    code: "async function __dsh_program__() {\nconst x: number = 1;\nreturn x;\n}",
  },
  { name: "invalid-syntax", code: "const = ;\n" },
  { name: "invalid-syntax-typed", code: "const x: = 1;\n" },
  { name: "jsx", code: "const x = <div />;\n" },
  { name: "code-not-string", code: 123 },
  { name: "options-null", code: "const x = 1", options: null },
  { name: "options-bad-mode", code: "const x = 1", options: { mode: "bogus" } },
  { name: "options-source-map-not-bool", code: "const x = 1", options: { sourceMap: "yes" } },
  { name: "options-source-url-not-string", code: "const x = 1", options: { sourceUrl: 5 } },
  { name: "crlf", code: "const x: number = 1;\r\nconst y: string = 'a';\r\n" },
  { name: "unicode-chinese", code: "const 变量: number = 1;\nexport { 变量 };\n" },
  { name: "jsdoc", code: "/** @type {number} */\nconst x = 1;\n" },
  {
    name: "import-attributes",
    code: "import data from './x.json' with { type: 'json' };\nexport { data };\n",
  },
  { name: "empty", code: "" },
];
