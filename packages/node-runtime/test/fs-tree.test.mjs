/**
 * `/opt/dsh` 的宿主侧只读树：容器编码/解析、Node `fs` 语义、与 capd 宿主的叠加路由。
 * 除了"能读"，还要验证只读语义（EROFS）、符号链接、readdir 的 dirent 类型，
 * 以及 `open` 出来的 fd 必须路由回树（不能发给 capd）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  createOverlayFsHost,
  createTreeFsHost,
  encodeTreeBlob,
  parseTreeBlob,
  relativeToMount,
  treeModuleHint,
  TREE_VERSION,
  TREE_VERSION_V1,
} from "../src/fs-tree.ts";
import { TRANSFORM_VERSION } from "../src/transform.ts";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const encoder = new TextEncoder();
const gzip = (text) => gzipSync(encoder.encode(text));
const sizeOf = (text) => encoder.encode(text).byteLength;

const CLI = "#!/bin/sh";
const INDEX_JS = "export default 'pkg';\n// end";

/** 与镜像打包器同构的最小树：包、可执行文件、二进制、符号链接。 */
const records = [
  { path: "bin", type: "d", mode: 0o755, size: 0, mtimeMs: 1_700_000_000_000 },
  {
    path: "bin/cli",
    type: "f",
    mode: 0o755,
    size: sizeOf(CLI),
    mtimeMs: 1_700_000_000_001,
    compressed: gzip(CLI),
  },
  { path: "pkg", type: "d", mode: 0o755, size: 0, mtimeMs: 1_700_000_000_002 },
  {
    path: "pkg/package.json",
    type: "f",
    mode: 0o644,
    size: sizeOf('{"name":"pkg"}'),
    mtimeMs: 1_700_000_000_003,
    compressed: gzip('{"name":"pkg"}'),
  },
  {
    path: "pkg/index.js",
    type: "f",
    mode: 0o644,
    size: sizeOf(INDEX_JS),
    mtimeMs: 1_700_000_000_004,
    compressed: gzip(INDEX_JS),
  },
  {
    path: "pkg/empty.js",
    type: "f",
    mode: 0o644,
    size: 0,
    mtimeMs: 1_700_000_000_005,
    compressed: gzip(""),
  },
  {
    path: "link.js",
    type: "l",
    mode: 0o777,
    size: 0,
    mtimeMs: 1_700_000_000_006,
    target: "pkg/index.js",
  },
];

const volume = parseTreeBlob(encodeTreeBlob(records));
const tree = createTreeFsHost(volume, "/opt/dsh");

/**
 * capd 侧的最小替身：真实链路里 `/opt`、`/data` 都在 guest 里，Node 的
 * `realpathSync`（JS 版）会逐段 lstat 前缀，所以这些前缀必须存在——否则测的
 * 不是叠加路由，而是"树里有没有 /opt"。
 */
const DIR_STATS = {
  dev: 0,
  mode: 0o040755,
  nlink: 2,
  uid: 0,
  gid: 0,
  rdev: 0,
  blksize: 4096,
  ino: 100,
  size: 4096,
  blocks: 8,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
};
const enoent = (syscall, path) =>
  Object.assign(new Error(`ENOENT: ${syscall} '${path}'`), {
    code: "ENOENT",
    errno: -2,
    syscall,
    path,
  });
const base = new Proxy(
  {},
  {
    get(_target, name) {
      return (...args) => {
        const path = typeof args[0] === "string" ? args[0] : "";
        if (name === "stat" && ["/", "/opt", "/data", "/data/dshhome"].includes(path))
          return { ...DIR_STATS };
        if (name === "readdir") return [];
        if (name === "realpath") return path;
        if (name === "access") return undefined;
        throw enoent(String(name), path);
      };
    },
  },
);
const overlay = createOverlayFsHost("/opt/dsh", tree, base);
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, cwd: () => "/opt/dsh", platform: "linux" },
  fs: overlay,
});
const fs = runtime.require("node:fs");

test("容器解析：条目、目录树与内容区", () => {
  assert.equal(volume.files, 4);
  assert.equal(volume.entries.size, records.length);
  assert.deepEqual(volume.root.children.map((entry) => entry.path).sort(), [
    "bin",
    "link.js",
    "pkg",
  ]);
  const pkg = volume.entries.get("pkg");
  assert.equal(pkg.type, "d");
  assert.deepEqual(pkg.children.map((entry) => entry.path).sort(), [
    "pkg/empty.js",
    "pkg/index.js",
    "pkg/package.json",
  ]);
});

test("readFileSync：普通文件、符号链接、空文件", () => {
  assert.equal(fs.readFileSync("/opt/dsh/pkg/package.json", "utf8"), '{"name":"pkg"}');
  assert.equal(fs.readFileSync("/opt/dsh/pkg/index.js", "utf8"), "export default 'pkg';\n// end");
  assert.equal(fs.readFileSync("/opt/dsh/pkg/empty.js", "utf8"), "");
  // 符号链接：open 时跟随
  assert.equal(fs.readFileSync("/opt/dsh/link.js", "utf8"), "export default 'pkg';\n// end");
});

test("createReadStream：异步读整文件（走 Buffer.copy 绑定）", async () => {
  const chunks = [];
  for await (const chunk of fs.createReadStream("/opt/dsh/pkg/index.js")) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"), INDEX_JS);
});

test("Buffer：copy / compare / fill / swap 绑定齐全", () => {
  const { Buffer: NodeBuffer } = runtime.require("node:buffer");
  const source = NodeBuffer.from("hello world");
  const target = NodeBuffer.alloc(5);
  assert.equal(source.copy(target), 5);
  assert.equal(target.toString(), "hello");
  assert.equal(NodeBuffer.compare(NodeBuffer.from("a"), NodeBuffer.from("b")), -1);
  assert.equal(NodeBuffer.compare(NodeBuffer.from("b"), NodeBuffer.from("a")), 1);
  assert.equal(NodeBuffer.compare(NodeBuffer.from("a"), NodeBuffer.from("a")), 0);
  assert.equal(NodeBuffer.from("aaaa").fill("b", 1, 3).toString(), "abba");
  assert.equal(NodeBuffer.from([1, 2, 3, 4]).swap16().toString("hex"), "02010403");
});

test("stat / lstat / realpath / readlink", () => {
  const stat = fs.statSync("/opt/dsh/pkg/index.js");
  assert.equal(stat.isFile(), true);
  assert.equal(stat.size, sizeOf(INDEX_JS));
  assert.equal(stat.mtimeMs, 1_700_000_000_004);
  assert.equal(fs.statSync("/opt/dsh").isDirectory(), true);
  assert.equal(fs.lstatSync("/opt/dsh/link.js").isSymbolicLink(), true);
  assert.equal(fs.statSync("/opt/dsh/link.js").isFile(), true);
  assert.equal(fs.realpathSync("/opt/dsh/link.js"), "/opt/dsh/pkg/index.js");
  assert.equal(fs.realpathSync("/opt/dsh/pkg/../bin"), "/opt/dsh/bin");
  assert.equal(fs.readlinkSync("/opt/dsh/link.js"), "pkg/index.js");
  assert.equal(fs.existsSync("/opt/dsh/pkg/nope.js"), false);
  assert.equal(fs.existsSync("/opt/dsh/../etc/passwd"), false);
});

test("readdir：名字与 dirent 类型", () => {
  assert.deepEqual(fs.readdirSync("/opt/dsh").sort(), ["bin", "link.js", "pkg"]);
  const dirents = fs.readdirSync("/opt/dsh", { withFileTypes: true });
  const byName = new Map(dirents.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("pkg").isDirectory(), true);
  assert.equal(byName.get("link.js").isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync("/opt/dsh/pkg").sort(), ["empty.js", "index.js", "package.json"]);
});

test("access：X_OK 只看权限位，W_OK 一律拒绝", () => {
  fs.accessSync("/opt/dsh/bin/cli", fs.constants.X_OK);
  fs.accessSync("/opt/dsh/pkg/index.js", fs.constants.R_OK);
  assert.throws(
    () => fs.accessSync("/opt/dsh/pkg/index.js", fs.constants.X_OK),
    (error) => error.code === "EACCES",
  );
  assert.throws(
    () => fs.accessSync("/opt/dsh/pkg/index.js", fs.constants.W_OK),
    (error) => error.code === "EACCES",
  );
});

test("只读：写操作返回 EROFS", () => {
  const erofs = (error) => error.code === "EROFS";
  assert.throws(() => fs.writeFileSync("/opt/dsh/pkg/new.js", "x"), erofs);
  assert.throws(() => fs.unlinkSync("/opt/dsh/pkg/index.js"), erofs);
  assert.throws(() => fs.rmdirSync("/opt/dsh/pkg"), erofs);
  assert.throws(() => fs.renameSync("/opt/dsh/pkg/index.js", "/opt/dsh/pkg/next.js"), erofs);
  assert.throws(() => fs.chmodSync("/opt/dsh/pkg/index.js", 0o600), erofs);
  assert.throws(() => fs.truncateSync("/opt/dsh/pkg/index.js", 0), erofs);
  assert.throws(() => fs.mkdtempSync("/opt/dsh/tmp-"), erofs);
  // mkdir recursive 对已存在目录应当成功（Node 语义）
  fs.mkdirSync("/opt/dsh/pkg", { recursive: true });
  assert.throws(() => fs.mkdirSync("/opt/dsh/newdir"), erofs);
});

test("open/read/close 与 promises", async () => {
  const fd = fs.openSync("/opt/dsh/pkg/index.js", "r");
  try {
    const buffer = Buffer.alloc(6);
    const read = fs.readSync(fd, buffer, 0, 6, 0);
    assert.equal(read, 6);
    assert.equal(buffer.toString("utf8"), "export");
    const tail = Buffer.alloc(4);
    fs.readSync(fd, tail, 0, 4, sizeOf(INDEX_JS) - 4);
    assert.equal(tail.toString("utf8"), " end");
    assert.equal(fs.fstatSync(fd).size, sizeOf(INDEX_JS));
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(await fs.promises.readFile("/opt/dsh/pkg/package.json", "utf8"), '{"name":"pkg"}');
  const handle = await fs.promises.open("/opt/dsh/pkg/index.js", "r");
  try {
    const buffer = Buffer.alloc(6);
    const { bytesRead } = await handle.read(buffer, 0, 6, 0);
    assert.equal(bytesRead, 6);
    assert.equal(buffer.toString("utf8"), "export");
  } finally {
    await handle.close();
  }
});

test("叠加宿主：/opt/dsh 走树，其余走 capd", () => {
  const calls = [];
  const base = new Proxy(
    {},
    {
      get(_target, name) {
        return (...args) => {
          calls.push([String(name), ...args]);
          if (name === "stat") {
            return {
              dev: 0,
              mode: 0o100644,
              nlink: 1,
              uid: 0,
              gid: 0,
              rdev: 0,
              blksize: 4096,
              ino: 1,
              size: 3,
              blocks: 1,
              atimeMs: 0,
              mtimeMs: 0,
              ctimeMs: 0,
              birthtimeMs: 0,
            };
          }
          if (name === "readdir") return [];
          if (name === "close") return undefined;
          return undefined;
        };
      },
    },
  );
  const overlay = createOverlayFsHost("/opt/dsh", tree, base);
  assert.equal(overlay.stat("/data/dshhome/config.json", true).size, 3);
  assert.deepEqual(calls[0], ["stat", "/data/dshhome/config.json", true]);
  assert.equal(overlay.stat("/opt/dsh/pkg/index.js", true).size, sizeOf(INDEX_JS));
  // 树里的 fd 必须路由回树：capd 不认识这个 fd。
  const fd = overlay.open("/opt/dsh/pkg/index.js", 0, 0o644);
  const buffer = Buffer.alloc(6);
  assert.equal(overlay.read(fd, buffer, 0, 6, 0), 6);
  overlay.close(fd);
  assert.equal(calls.filter(([name]) => name === "read" || name === "open").length, 0);
});

test("路径归一化与挂载判断", () => {
  assert.equal(relativeToMount("/opt/dsh", "/opt/dsh"), "");
  assert.equal(relativeToMount("/opt/dsh", "/opt/dsh//pkg/./index.js"), "pkg/index.js");
  assert.equal(relativeToMount("/opt/dsh", "/opt/dshx/pkg"), null);
  // `/opt/dsh/../data` 归一化后不在挂载点下：不能因为字符串前缀就当成树内路径。
  assert.equal(relativeToMount("/opt/dsh", "/opt/dsh/../data/x"), null);
});

test("别名：profile 软链路径直接落进树，不经过 capd", () => {
  let baseCalls = 0;
  const countingBase = new Proxy(
    {},
    {
      get(_target, name) {
        return (...args) => {
          baseCalls += 1;
          return base[name](...args);
        };
      },
    },
  );
  const aliased = createOverlayFsHost("/opt/dsh", tree, countingBase, [
    { from: "/data/dshhome/profiles/web/node_modules/@deepseek-ai", to: "/opt/dsh" },
  ]);
  const root = "/data/dshhome/profiles/web/node_modules/@deepseek-ai";

  // DSH 的模块解析就拼成这种路径（trace 里 61 s 的根因）：必须命中树。
  assert.equal(aliased.stat(`${root}/pkg/package.json`, true).size, sizeOf('{"name":"pkg"}'));
  const fd = aliased.open(`${root}/pkg/index.js`, 0, 0o644);
  const buffer = new Uint8Array(sizeOf(INDEX_JS));
  assert.equal(aliased.read(fd, buffer, 0, buffer.length, null), buffer.length);
  aliased.close(fd);
  assert.equal(new TextDecoder().decode(buffer), INDEX_JS);
  // realpath 归一到树内真实路径（与 guest 里 capd 的行为一致）。
  assert.equal(aliased.realpath(`${root}/pkg/index.js`), "/opt/dsh/pkg/index.js");
  // 别名根本身是宿主侧软链：readlink 要返回目标，而不是树里同名目录。
  assert.equal(aliased.readlink(root), "/opt/dsh");
  // 写操作仍按只读失败，且同样不惊动 capd。
  assert.throws(
    () => aliased.unlink(`${root}/pkg/index.js`),
    (error) => error.code === "EROFS",
  );
  assert.equal(baseCalls, 0);
});

test("别名：目标不在挂载点下时忽略（避免把请求发给读不到它的宿主）", () => {
  const overlay = createOverlayFsHost("/opt/dsh", tree, base, [
    { from: "/data/bad", to: "/elsewhere" },
  ]);
  // 别名不生效，路径按普通规则路由到 capd；capd 替身只认识几个前缀。
  assert.throws(
    () => overlay.stat("/data/bad/pkg/index.js", true),
    (error) => error.code === "ENOENT",
  );
});

test("SAB 视图：容器解析与解压（页面单点 fetch 后共享给多个 Worker 的路径）", () => {
  const plain = encodeTreeBlob(records);
  const shared = new SharedArrayBuffer(plain.byteLength);
  new Uint8Array(shared).set(plain);

  // 浏览器规范禁止 TextDecoder 直接解码共享视图：parseTreeBlob 内部要自己拷一份头部/索引。
  const sharedVolume = parseTreeBlob(new Uint8Array(shared));
  assert.equal(sharedVolume.files, volume.files);
  assert.equal(sharedVolume.entries.get("pkg/index.js").size, sizeOf(INDEX_JS));

  // 内容区仍然共享：按需 gunzip 后再拷进普通 Buffer。
  const sharedTree = createTreeFsHost(sharedVolume, "/opt/dsh");
  const fd = sharedTree.open("/opt/dsh/pkg/index.js", 0, 0o644);
  try {
    const buffer = new Uint8Array(sizeOf(INDEX_JS));
    const read = sharedTree.read(fd, buffer, 0, buffer.length, 0);
    assert.equal(new TextDecoder().decode(buffer.subarray(0, read)), INDEX_JS);
  } finally {
    sharedTree.close(fd);
  }
});

test("批量原语：树宿主一次问 N 个路径（命中/缺失/目录都只影响自己那项）", () => {
  const tree = createTreeFsHost(volume, "/opt/dsh");
  const items = tree.statv(
    ["/opt/dsh/pkg/index.js", "/opt/dsh/pkg/missing.js", "/opt/dsh/pkg", "/opt", "/nope"],
    true,
  );
  assert.equal(items.length, 5);
  assert.equal(items[0].stats.mode & 0o170000, 0o100000, "文件");
  assert.deepEqual(items[1], { code: "ENOENT" }, "缺失只影响这一项");
  assert.equal(items[2].stats.mode & 0o170000, 0o040000, "目录");
  assert.equal(items[3].stats.mode & 0o170000, 0o040000, "挂载链祖先也是目录");
  assert.deepEqual(items[4], { code: "ENOENT" }, "不在挂载点下 = ENOENT");

  const reads = tree.readv(["/opt/dsh/pkg/index.js", "/opt/dsh/pkg", "/opt/dsh/missing.js"]);
  assert.equal(reads.length, 3);
  assert.equal(new TextDecoder().decode(reads[0].content), INDEX_JS);
  assert.deepEqual(reads[1], { code: "EISDIR" }, "目录不能当文件读");
  assert.deepEqual(reads[2], { code: "ENOENT" });
});

test("批量原语：叠加宿主按路由分组，跨挂载点的请求各走自己的宿主", () => {
  const tree = createTreeFsHost(volume, "/opt/dsh");
  // 只实现这两个方法的"宿主"：叠加宿主只用到 stat/statv 就能回答这批路径。
  const remote = {
    stat: (path) => {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
    statv: (paths) => paths.map(() => ({ code: "ENOENT" })),
  };
  const overlay = createOverlayFsHost("/opt/dsh", tree, remote);
  const items = overlay.statv(["/opt/dsh/pkg/index.js", "/data/x", "/opt/dsh/pkg"], true);
  assert.equal(items[0].stats.mode & 0o170000, 0o100000, "树内路径落树宿主");
  assert.deepEqual(items[1], { code: "ENOENT" }, "树外路径落 capd 宿主");
  assert.equal(items[2].stats.mode & 0o170000, 0o040000);
});

test("容器 v2：模块格式与预降级标记随条目往返", () => {
  const PRELOWERED = '"use strict";exports.doubled=42;';
  const moduleRecords = [
    {
      path: "pre.js",
      type: "f",
      mode: 0o644,
      size: sizeOf(PRELOWERED),
      mtimeMs: 1_700_000_000_100,
      compressed: gzip(PRELOWERED),
      format: "esm",
      lowered: TRANSFORM_VERSION,
    },
    {
      path: "plain.cjs",
      type: "f",
      mode: 0o644,
      size: sizeOf("module.exports = 1;"),
      mtimeMs: 1_700_000_000_101,
      compressed: gzip("module.exports = 1;"),
      format: "cjs",
    },
    {
      path: "data.json",
      type: "f",
      mode: 0o644,
      size: sizeOf("{}"),
      mtimeMs: 1_700_000_000_102,
      compressed: gzip("{}"),
      format: "json",
    },
  ];
  const v2 = parseTreeBlob(encodeTreeBlob(moduleRecords));
  assert.equal(v2.entries.get("pre.js").format, "esm");
  assert.equal(v2.entries.get("pre.js").lowered, TRANSFORM_VERSION);
  assert.equal(v2.entries.get("plain.cjs").format, "cjs");
  assert.equal(v2.entries.get("plain.cjs").lowered, undefined);
  assert.equal(v2.entries.get("data.json").format, "json");

  // 运行期查索引的入口（ModuleLoader 用它跳过 acorn 嗅探）。
  assert.deepEqual(treeModuleHint(v2, "/opt/dsh", "/opt/dsh/pre.js"), {
    format: "esm",
    lowered: TRANSFORM_VERSION,
  });
  assert.deepEqual(treeModuleHint(v2, "/opt/dsh", "/opt/dsh/plain.cjs"), { format: "cjs" });
  assert.equal(treeModuleHint(v2, "/opt/dsh", "/opt/dsh/data.json").format, "json");
  // 不在挂载点下 / 索引里没有：返回 undefined，运行期回退到自己判定。
  assert.equal(treeModuleHint(v2, "/opt/dsh", "/data/plugin.js"), undefined);
  assert.equal(treeModuleHint(v2, "/opt/dsh", "/opt/dsh/missing.js"), undefined);
  // 路径归一化后命中（realpath 之后的形态）。
  assert.equal(treeModuleHint(v2, "/opt/dsh", "/opt/dsh//plain.cjs").format, "cjs");
});

test("v1 容器仍能解析（fallback：没有 format/lowered，运行期自己嗅探）", () => {
  const v1Bytes = encodeTreeBlob(records);
  const header = new DataView(v1Bytes.buffer, v1Bytes.byteOffset, v1Bytes.byteLength);
  header.setUint32(8, TREE_VERSION_V1, true);
  const v1 = parseTreeBlob(v1Bytes);
  assert.equal(v1.files, volume.files, "v1 的文件数不能变");
  for (const entry of v1.entries.values()) {
    if (entry.type !== "f") continue;
    assert.equal(entry.format, undefined, `${entry.path} 在 v1 里不该有 format`);
    assert.equal(entry.lowered, undefined, `${entry.path} 在 v1 里不该有 lowered`);
  }
  // v1 解析出来的树仍可读（v2 的编码布局与 v1 相同，只有索引字段是新增的）。
  const v1Tree = createTreeFsHost(v1, "/opt/dsh");
  const fd = v1Tree.open("/opt/dsh/pkg/index.js", 0, 0o644);
  try {
    const buffer = new Uint8Array(sizeOf(INDEX_JS));
    assert.equal(v1Tree.read(fd, buffer, 0, buffer.length, 0), buffer.length);
    assert.equal(new TextDecoder().decode(buffer), INDEX_JS);
  } finally {
    v1Tree.close(fd);
  }
});

test("容器版本不认识时明确报错（不静默当空树）", () => {
  const future = encodeTreeBlob(records);
  new DataView(future.buffer, future.byteOffset, future.byteLength).setUint32(
    8,
    TREE_VERSION + 1,
    true,
  );
  assert.throws(() => parseTreeBlob(future), /version not supported/u);
});

test("容器索引里的 format 不认识时明确报错", () => {
  const text = encoder.encode(
    JSON.stringify({
      entries: [{ p: "x.js", t: "f", m: 0o644, s: 0, c: 0, o: 0, mt: 0, f: "wat" }],
    }),
  );
  const header = 32;
  const contentOffset = Math.ceil((header + text.length) / (64 * 1024)) * (64 * 1024);
  const blob = new Uint8Array(contentOffset);
  const view = new DataView(blob.buffer);
  blob.set(encoder.encode("DSHTREE1"), 0);
  view.setUint32(8, TREE_VERSION, true);
  view.setUint32(12, 1, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, text.length, true);
  view.setUint32(24, contentOffset, true);
  view.setUint32(28, contentOffset, true);
  blob.set(text, header);
  assert.throws(() => parseTreeBlob(blob), /unknown format/u);
});
