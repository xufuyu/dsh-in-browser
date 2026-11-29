import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createProcessShim } from "../src/process-shim.ts";

const nodeRequire = createRequire(import.meta.url);
const encoder = new TextEncoder();

const fakeHost = (outputs) => {
  const calls = [];
  return {
    calls,
    host: {
      async run(spec) {
        calls.push(spec);
        const next = outputs.shift() ?? {
          code: 0,
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
        };
        return next;
      },
      runSync(spec) {
        calls.push(spec);
        const next = outputs.shift() ?? {
          code: 0,
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
        };
        return next;
      },
    },
  };
};

test("spawn 把 stdout/stderr 和退出码送到事件", async () => {
  const { host, calls } = fakeHost([
    { code: 0, stdout: encoder.encode("hello\n"), stderr: encoder.encode("warn") },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const child = api.spawn("/bin/echo", ["hello"]);
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  const closed = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  assert.equal(await closed, 0);
  assert.equal(new TextDecoder().decode(Buffer.concat(chunks)), "hello\n");
  assert.equal(calls[0].cmd, "/bin/echo");
  assert.deepEqual(calls[0].args, ["hello"]);
});

test("spawn 暴露 Node 形状的 stdio：execa 用 subprocess.stdio 判断 spawn 成功", async () => {
  // execa 10 在 `subprocess.stdio === undefined` 时把它当成 EMFILE/ENFILE，转而
  // `await once(child, 'error')` 等一个永远不会来的 error 事件。plugin-manager 的
  // `pnpm config get registry` 就是这样卡到网关 180 s 超时的。
  const { host } = fakeHost([
    { code: 0, stdout: encoder.encode("hi\n"), stderr: new Uint8Array(0) },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const child = api.spawn("/bin/echo", ["hi"]);
  assert.ok(Array.isArray(child.stdio), "child.stdio 必须存在");
  assert.equal(child.stdio.length, 3);
  assert.equal(child.stdio[0], child.stdin);
  assert.equal(child.stdio[1], child.stdout);
  assert.equal(child.stdio[2], child.stderr);
  await new Promise((resolve) => child.on("close", resolve));
});

test("spawn stdio: 'ignore'：stdin 为 null（否则 execa 会等一个不结束的管道）", async () => {
  const { host } = fakeHost([{ code: 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0) }]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const child = api.spawn("/bin/echo", ["hi"], { stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(child.stdin, null);
  assert.equal(child.stdio[0], null);
  assert.equal(child.stdio[1], child.stdout);
  assert.equal(child.stdio[2], child.stderr);
  await new Promise((resolve) => child.on("close", resolve));
});

test("exec 用 shell 并回调 stdout", async () => {
  const { host, calls } = fakeHost([
    { code: 0, stdout: encoder.encode("ok\n"), stderr: new Uint8Array(0) },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const result = await new Promise((resolve) => {
    api.exec("echo ok", (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  assert.equal(result.error, null);
  assert.equal(result.stdout, "ok\n");
  assert.equal(calls[0].cmd, "/bin/sh");
  assert.deepEqual(calls[0].args, ["-c", "echo ok"]);
});

test("execFile 按 encoding 把输出转成字符串", async () => {
  const { host } = fakeHost([
    { code: 0, stdout: encoder.encode("some-path\n"), stderr: new Uint8Array(0) },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const result = await new Promise((resolve) => {
    api.execFile("/bin/xdg-user-dir", ["DOCUMENTS"], { encoding: "utf8" }, (error, stdout) =>
      resolve({ error, stdout }),
    );
  });
  assert.equal(result.error, null);
  assert.equal(result.stdout, "some-path\n");
});

test("execSync 成功返回字符串、失败抛带 status 的错误", () => {
  const { host } = fakeHost([
    { code: 0, stdout: encoder.encode("v1"), stderr: new Uint8Array(0) },
    { code: 2, stdout: new Uint8Array(0), stderr: encoder.encode("boom") },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  assert.equal(api.execSync("echo v1", { encoding: "utf8" }), "v1");
  assert.throws(
    () => api.execSync("false"),
    (error) => error.status === 2 && new TextDecoder().decode(error.stderr) === "boom",
  );
});

test("spawnSync 返回 status/stdout/stderr", () => {
  const { host } = fakeHost([
    { code: 3, stdout: encoder.encode("out"), stderr: encoder.encode("err") },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const result = api.spawnSync("/bin/false", []);
  assert.equal(result.status, 3);
  assert.equal(new TextDecoder().decode(result.stdout), "out");
  assert.equal(new TextDecoder().decode(result.stderr), "err");
});

test('spawnSync stdio: "inherit"：写到父进程 stdout/stderr，返回值里是 null', () => {
  // pnpm 的 pass-through 用 `cross-spawn.sync("npm", argv, { stdio: "inherit" })`；
  // 不转发的话 `pnpm view` 会"跑成功但一个字符都不输出"。
  const { host } = fakeHost([
    { code: 0, stdout: encoder.encode("npm-out"), stderr: encoder.encode("npm-err") },
  ]);
  const { api } = createProcessShim({ require: nodeRequire, host });
  const captured = { out: [], err: [] };
  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  process.stdout.write = (chunk) => {
    captured.out.push(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    captured.err.push(chunk);
    return true;
  };
  try {
    const result = api.spawnSync("npm", ["view", "x"], { stdio: "inherit" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, null, "inherit 的流没有 Buffer（Node 语义）");
    assert.equal(new TextDecoder().decode(captured.out[0]), "npm-out");
    assert.equal(new TextDecoder().decode(captured.err[0]), "npm-err");
  } finally {
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
  }
});

test("execFile：spawn 失败必须走 callback（不能让 error 事件变成 uncaught）", async () => {
  // DSH 设置页“打开配置文件”走 guest 的 xdg-open，guest 里没有它时 capd /exec 返回 ENOENT。
  // 真 Node 的 execFile 把错误交给 callback；假面必须在 error 事件上转交 callback，否则
  // error 无人接 → uncaughtException 直接把 DSH 进程带走（页面随后全部 502）。
  const failingHost = {
    calls: [],
    host: {
      async run(spec) {
        failingHost.calls.push(spec);
        throw Object.assign(new Error("spawn xdg-open: No such file or directory"), {
          code: "ENOENT",
        });
      },
      runSync() {
        throw new Error("unexpected runSync");
      },
    },
  };
  const { api } = createProcessShim({ require: nodeRequire, host: failingHost.host });
  const calls = [];
  const child = api.execFile(
    "/usr/bin/xdg-open",
    ["/data/dshhome/settings.json"],
    { encoding: "utf8" },
    (error, stdout, stderr) => {
      calls.push({ error, stdout, stderr });
    },
  );
  // 给 host.run 的 rejection 与 error 事件一个完整的 tick；之后再等 close。
  await new Promise((resolve) => child.on("close", resolve));
  assert.equal(calls.length, 1, "callback 只调用一次（error 一次，close 不重复回调）");
  assert.equal(calls[0].error.code, "ENOENT");
  assert.match(String(calls[0].error.message), /xdg-open/u);
});
