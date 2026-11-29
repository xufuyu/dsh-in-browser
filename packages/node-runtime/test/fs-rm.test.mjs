/**
 * `fs.rmSync` / `fs.rm` / `fs.rmdirSync({recursive:true})` 的回归。
 * 三层覆盖：公开 API 语义（宿主 `node:fs` 作 FsHost）、binding 调用签名
 * （`rmSync(path, maxRetries, recursive, retryDelay)`）、capd 映射（现有端点组合出的 `/rm` 形状）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as hostFs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createBindings, createCapdFsHost, createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";
import { createLocalFsHost, tempDir } from "./lib/local-fs-host.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const EMPTY = new Uint8Array(0);

/** 建一个运行时；同一个文件的用例共享一个（模块缓存互相隔离，见 fs.test.mjs）。 */
const createRuntime = (fsHost) =>
  createNodeRuntime({
    parts: { index, bytes },
    process: { version: index.version, cwd: () => process.cwd(), platform: process.platform },
    fs: fsHost,
  });

/** 宿主 `node:fs` 直通宿主：测 Node 语义的忠实面。 */
const runtime = createRuntime(createLocalFsHost());
const fs = runtime.require("node:fs");

/** 宿主侧清目录（用例兜底用；不走被测运行时）。 */
const rmrf = (path) => hostFs.rmSync(path, { recursive: true, force: true });

/** 临时目录 + 兜底清理。 */
async function withTemp(run) {
  const dir = tempDir("dshweb-rm-");
  try {
    await run(dir);
  } finally {
    rmrf(dir);
  }
}

/** 直接拿 `internalBinding('fs')`（不经过公开模块），用来钉 binding 契约。 */
const fsBindingOf = (fsHost) =>
  createBindings({
    require: (id) => {
      throw new Error(`unexpected require(${id})`);
    },
    fs: fsHost,
    platform: process.platform,
  })("fs");

test("fs.rmSync：文件、空目录、递归目录树", () =>
  withTemp((dir) => {
    const file = join(dir, "a.txt");
    fs.writeFileSync(file, "x");
    fs.rmSync(file);
    assert.equal(fs.existsSync(file), false);

    const empty = join(dir, "empty");
    fs.mkdirSync(empty);
    fs.rmSync(empty, { recursive: true, force: true });
    assert.equal(fs.existsSync(empty), false);

    const tree = join(dir, "tree");
    fs.mkdirSync(join(tree, "nested", "deep"), { recursive: true });
    fs.writeFileSync(join(tree, "nested", "deep", "deep.txt"), "deep");
    fs.writeFileSync(join(tree, "nested", "mid.txt"), "mid");
    fs.writeFileSync(join(tree, "top.txt"), "top");
    fs.rmSync(tree, { recursive: true });
    assert.equal(fs.existsSync(tree), false);
  }));

test("fs.rmSync：force/缺失/非递归目录的 Node 语义", () =>
  withTemp((dir) => {
    const missing = join(dir, "missing");
    // 非 force 缺路径：JS 层 validateRmOptionsSync 先用 lstatSync 抛 ENOENT（真 Node 行为）
    assert.throws(
      () => fs.rmSync(missing),
      (error) => error.code === "ENOENT",
    );
    assert.doesNotThrow(() => fs.rmSync(missing, { force: true }));

    const folder = join(dir, "a-directory");
    fs.mkdirSync(folder);
    // 非递归删目录：即使 force 也抛 ERR_FS_EISDIR（validateRmOptionsSync 判类型）
    for (const options of [
      undefined,
      { force: true },
      { recursive: false, force: true },
      { recursive: false },
    ]) {
      assert.throws(
        () => fs.rmSync(folder, options),
        (error) => error.code === "ERR_FS_EISDIR" && /is a directory/u.test(error.message),
      );
    }
    assert.equal(fs.existsSync(folder), true);
    fs.rmSync(folder, { recursive: true, force: true });
    assert.equal(fs.existsSync(folder), false);
  }));

test("fs.rmSync：软链只删链接本身、不跟随目标", (t) =>
  withTemp((dir) => {
    const target = join(dir, "target");
    fs.mkdirSync(join(target, "sub"), { recursive: true });
    fs.writeFileSync(join(target, "keep.txt"), "keep");

    const link = join(dir, "link");
    try {
      // Windows 非管理员建不了文件软链，但目录 junction 可以（本仓库在 Windows 上跑单测）。
      hostFs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.diagnostic(`宿主不能创建符号链接（${error.code}），跳过软链用例`);
      return;
    }

    fs.rmSync(link, { recursive: true, force: true });
    assert.equal(fs.existsSync(link), false);
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.readFileSync(join(target, "keep.txt"), "utf8"), "keep");
  }));

test("fs.rm（回调）/ fs.promises.rm / fs.rmdir({recursive:true}) 都走通", async () => {
  const dir = tempDir("dshweb-rm-async-");
  try {
    const makeTree = (name) => {
      const root = join(dir, name);
      fs.mkdirSync(join(root, "a", "b"), { recursive: true });
      fs.writeFileSync(join(root, "a", "x.txt"), "x");
      fs.writeFileSync(join(root, "a", "b", "y.txt"), "y");
      return root;
    };

    const one = makeTree("callback");
    await new Promise((resolve, reject) => {
      fs.rm(one, { recursive: true, force: true }, (error) => (error ? reject(error) : resolve()));
    });
    assert.equal(fs.existsSync(one), false);

    const two = makeTree("promise");
    await fs.promises.rm(two, { recursive: true, force: true });
    assert.equal(fs.existsSync(two), false);

    const three = makeTree("rmdir");
    await new Promise((resolve, reject) => {
      fs.rmdir(three, { recursive: true }, (error) => (error ? reject(error) : resolve()));
    });
    assert.equal(fs.existsSync(three), false);
  } finally {
    rmrf(dir);
  }
});

test("fs.rmdirSync：空目录可删、非空抛 ENOTEMPTY", () =>
  withTemp((dir) => {
    const empty = join(dir, "empty");
    fs.mkdirSync(empty);
    fs.rmdirSync(empty);
    assert.equal(fs.existsSync(empty), false);

    const nonEmpty = join(dir, "non-empty");
    fs.mkdirSync(join(nonEmpty, "child"), { recursive: true });
    assert.throws(
      () => fs.rmdirSync(nonEmpty),
      (error) => error.code === "ENOTEMPTY" && error.path === nonEmpty,
    );
    assert.equal(fs.existsSync(nonEmpty), true);
    fs.rmdirSync(nonEmpty, { recursive: true });
    assert.equal(fs.existsSync(nonEmpty), false);
  }));

test("fs.rmSync：Buffer 路径与 mkdtempDisposableSync", () =>
  withTemp((dir) => {
    const tree = join(dir, "buffer-path");
    fs.mkdirSync(join(tree, "sub"), { recursive: true });
    fs.writeFileSync(join(tree, "sub", "f.txt"), "x");
    // Node 的 getValidatedPath 会返回 Buffer；rimraf 内部也一直用 Buffer 拼路径。
    fs.rmSync(Buffer.from(tree), { recursive: true, force: true });
    assert.equal(fs.existsSync(tree), false);

    const disposable = fs.mkdtempDisposableSync(join(dir, "disposable-"));
    assert.equal(fs.existsSync(disposable.path), true);
    disposable.remove();
    assert.equal(fs.existsSync(disposable.path), false);
  }));

test("fs.stat/lstat 的 throwIfNoEntry:false（同步/回调/promise）", () =>
  withTemp(async (dir) => {
    const missing = join(dir, "nope");
    assert.equal(fs.statSync(missing, { throwIfNoEntry: false }), undefined);
    assert.equal(fs.lstatSync(missing, { throwIfNoEntry: false }), undefined);
    assert.throws(
      () => fs.statSync(missing),
      (error) => error.code === "ENOENT",
    );

    // 父路径是文件：POSIX 是 ENOTDIR、Windows 可能是 ENOENT —— C++ binding 两者都吞。
    const file = join(dir, "plain.txt");
    fs.writeFileSync(file, "x");
    assert.equal(fs.statSync(join(file, "child"), { throwIfNoEntry: false }), undefined);
    assert.equal(fs.lstatSync(join(file, "child"), { throwIfNoEntry: false }), undefined);
    const existing = fs.statSync(file, { throwIfNoEntry: false });
    assert.equal(existing.isFile(), true);

    const asyncStat = (target, options) =>
      new Promise((resolve, reject) => {
        fs.stat(target, options, (error, value) => (error ? reject(error) : resolve(value)));
      });
    assert.equal(await asyncStat(missing, { throwIfNoEntry: false }), undefined);
    assert.equal(await fs.promises.stat(missing, { throwIfNoEntry: false }), undefined);
  }));

test("binding.rmSync：Node 24 调用签名（path, maxRetries, recursive, retryDelay）与 ENOENT 静默", () =>
  withTemp((dir) => {
    const base = createLocalFsHost();
    const calls = [];
    const recording = {
      ...base,
      stat: (path, follow) => {
        calls.push(`stat:${String(follow)}`);
        return base.stat(path, follow);
      },
      unlink: (path) => {
        calls.push("unlink");
        return base.unlink(path);
      },
    };
    const binding = fsBindingOf(recording);

    // 缺路径：C++ binding 实测一律静默（force 的语义在 JS 层）。递归入口先 lstat 一次，
    // ENOENT 直接吞掉，不会去调 unlink。
    assert.doesNotThrow(() => binding.rmSync(join(dir, "missing"), 0, false, 100));
    assert.deepEqual(calls, ["stat:false"]);

    const file = join(dir, "f.txt");
    hostFs.writeFileSync(file, "x");
    calls.length = 0;
    binding.rmSync(file, 0, false, 100);
    assert.equal(hostFs.existsSync(file), false);
    assert.deepEqual(calls, ["stat:false", "unlink"]);

    // 非递归删目录：与 C++ binding 同形 —— 只有 code=ERR_FS_EISDIR，message 带路径。
    const folder = join(dir, "folder");
    hostFs.mkdirSync(folder);
    assert.throws(
      () => binding.rmSync(folder, 0, false, 100),
      (error) =>
        error.code === "ERR_FS_EISDIR" && error.message === `Path is a directory: ${folder}`,
    );
    // 空路径：C++ binding 实测静默返回。
    assert.doesNotThrow(() => binding.rmSync("", 0, true, 100));
  }));

test("binding.rmSync：maxRetries/retryDelay 对可重试错误生效，超限后错误带负 errno", () =>
  withTemp((dir) => {
    const base = createLocalFsHost();
    let attempts = 0;
    const flaky = {
      ...base,
      unlink: (path) => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return base.unlink(path);
      },
    };
    const file = join(dir, "flaky.txt");
    hostFs.writeFileSync(file, "x");
    fsBindingOf(flaky).rmSync(file, 2, true, 1);
    assert.equal(attempts, 3);
    assert.equal(hostFs.existsSync(file), false);

    const broken = {
      ...base,
      unlink: () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    };
    const stuck = join(dir, "busy.txt");
    hostFs.writeFileSync(stuck, "x");
    assert.throws(
      () => fsBindingOf(broken).rmSync(stuck, 1, true, 1),
      (error) => error.code === "EBUSY" && error.errno === -16,
    );
    assert.equal(hostFs.existsSync(stuck), true);
  }));

test("binding.rmSync：readdir 快照里的幽灵条目按 ENOENT 容忍", () =>
  withTemp((dir) => {
    const base = createLocalFsHost();
    const folder = join(dir, "snapshot");
    hostFs.mkdirSync(folder);
    hostFs.writeFileSync(join(folder, "real.txt"), "x");
    const ghost = {
      ...base,
      readdir: (path) =>
        path === folder
          ? [...base.readdir(path), { name: "ghost.txt", type: 1 }]
          : base.readdir(path),
    };
    fsBindingOf(ghost).rmSync(folder, 0, true, 0);
    assert.equal(hostFs.existsSync(folder), false);
  }));

/** 记录型 capd transport：只回答 rmdir/unlink 需要的三个端点。 */
function createCapdRmdirTransport({ mode = 0o040755, entries = [] } = {}) {
  const calls = [];
  const transport = {
    calls,
    sync(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case "lstat":
          return { value: { mode: String(mode) }, body: EMPTY };
        case "readdir":
          return { value: entries, body: EMPTY };
        case "rm":
          return { value: null, body: EMPTY };
        default:
          throw new Error(`unexpected capability method ${method}`);
      }
    },
  };
  return transport;
}

test("capd FsHost：rmdir = lstat+readdir+rm(recursive)，非空 ENOTEMPTY / 软链 ENOTDIR 且不发出删除", () => {
  // 空目录：确认发出 /rm 且带 recursive=1（capd 的 /rm recursive 就是 remove_dir_all）。
  const empty = createCapdRmdirTransport();
  createCapdFsHost(empty).rmdir("/data/empty");
  assert.deepEqual(
    empty.calls.map((call) => call.method),
    ["lstat", "readdir", "rm"],
  );
  assert.deepEqual(empty.calls[2].params, { path: "/data/empty", recursive: 1, force: 0 });

  // 非空目录：Node 语义是 ENOTEMPTY，绝不能悄悄递归删（那会变成 remove_dir_all）。
  const nonEmpty = createCapdRmdirTransport({
    entries: [{ name: "keep.txt", file: true, directory: false, symlink: false }],
  });
  assert.throws(
    () => createCapdFsHost(nonEmpty).rmdir("/data/full"),
    (error) => error.code === "ENOTEMPTY" && error.errno === -39 && error.path === "/data/full",
  );
  assert.deepEqual(
    nonEmpty.calls.map((call) => call.method),
    ["lstat", "readdir"],
  );

  // 软链到目录：rmdir 必须 ENOTDIR（不能跟随、更不能删目标）。
  const symlink = createCapdRmdirTransport({ mode: 0o120777 });
  assert.throws(
    () => createCapdFsHost(symlink).rmdir("/data/link"),
    (error) => error.code === "ENOTDIR" && error.errno === -20,
  );
  assert.deepEqual(
    symlink.calls.map((call) => call.method),
    ["lstat"],
  );
});

test("capd FsHost：unlink 发 /rm recursive=0（unlink 语义，不是删树）", () => {
  const transport = createCapdRmdirTransport();
  createCapdFsHost(transport).unlink("/data/file.txt");
  assert.deepEqual(transport.calls, [
    { method: "rm", params: { path: "/data/file.txt", recursive: 0, force: 0 } },
  ]);
});

test("defineLazyProperties：fs.Dir/opendirSync、util.TextEncoder/parseArgs 不静默 undefined", () => {
  // 这些导出由 `internalBinding('util').defineLazyProperties(target, id, keys)` 惰性挂载；
  // 早先实现去找 getter 上不存在的 `this.__require`，所有惰性属性静默变 undefined
  // （`fs.opendirSync is not a function`）。fs.rmSync 把上游 fs 用例推进到 opendir 才发现。
  assert.equal(typeof fs.opendirSync, "function");
  assert.equal(typeof fs.opendir, "function");
  assert.equal(typeof fs.Dir, "function");
  const util = runtime.require("node:util");
  assert.equal(typeof util.TextEncoder, "function");
  assert.equal(typeof util.TextDecoder, "function");
  assert.equal(typeof util.parseArgs, "function");
  assert.equal(typeof runtime.require("node:buffer").Blob, "function");
  // 惰性加载后的值是真实现（不是占位）：解析一个 argv。
  const parsed = util.parseArgs({
    args: ["--flag", "value"],
    options: { flag: { type: "string" } },
  });
  assert.equal(parsed.values.flag, "value");
});

test("capd 链路：fs.rmSync / fs.promises.rm 走通，且 rimraf 的 Buffer 路径在协议里是字符串", async () => {
  const inner = createHostTransport();
  const badPaths = [];
  const transport = {
    sync(method, params = {}, body) {
      for (const key of ["path", "from", "to", "existing", "next", "prefix"]) {
        const value = params[key];
        if (value !== undefined && typeof value !== "string") badPaths.push(`${method}.${key}`);
      }
      return inner.sync(method, params, body);
    },
  };
  const capdRuntime = createRuntime(createCapdFsHost(transport));
  const capdFs = capdRuntime.require("node:fs");
  const dir = tempDir("dshweb-rm-capd-");
  try {
    const tree = join(dir, "sync-tree");
    capdFs.mkdirSync(join(tree, "a", "b"), { recursive: true });
    hostFs.writeFileSync(join(tree, "a", "b", "deep.txt"), "x");
    hostFs.writeFileSync(join(tree, "top.txt"), "y");
    capdFs.rmSync(tree, { recursive: true, force: true });
    assert.equal(hostFs.existsSync(tree), false);

    // rimraf（fs.rm 的异步实现）用 Buffer 拼子路径调 readdir/lstat/unlink/rmdir：
    // 校验层必须把它们变成字符串，否则 capd 的 JSON params 会变成 {"0":…}。
    const asyncTree = join(dir, "async-tree");
    capdFs.mkdirSync(join(asyncTree, "a", "b"), { recursive: true });
    hostFs.writeFileSync(join(asyncTree, "a", "b", "deep.txt"), "x");
    hostFs.writeFileSync(join(asyncTree, "top.txt"), "y");
    await capdFs.promises.rm(asyncTree, { recursive: true, force: true });
    assert.equal(hostFs.existsSync(asyncTree), false);
    assert.deepEqual(badPaths, []);
  } finally {
    rmrf(dir);
  }
});
