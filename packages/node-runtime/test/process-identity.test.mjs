/**
 * `process` 的进程身份面（pid/ppid/uid/gid）。
 * 这些字段是 guest 进程 ↔ runtime 进程 1:1 绑定的可观察面：宿主给的身份必须如实透出
 * （没有就 0/缺省）；uid/gid 是 start 帧之后才有的动态值，getuid() 必须实时读身份对象。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createProcess } from "../src/process.ts";

const baseHost = { version: "24.22.3" };

test("默认身份：pid=1、ppid=0、getuid/getgid=0（没有 guest 进程表时不伪造）", () => {
  const process = createProcess(baseHost);
  assert.equal(process.pid, 1);
  assert.equal(process.ppid, 0);
  assert.equal(process.getuid(), 0);
  assert.equal(process.geteuid(), 0);
  assert.equal(process.getgid(), 0);
  assert.equal(process.getegid(), 0);
});

test("宿主给的身份原样透出（pid/ppid）", () => {
  const process = createProcess({ ...baseHost, pid: 4242, ppid: 111 });
  assert.equal(process.pid, 4242);
  assert.equal(process.ppid, 111);
});

test("uid/gid 是动态的：start 帧到达后写身份对象，getuid() 立刻反映", () => {
  const identity = { uid: 0, gid: 0, euid: 0, egid: 0 };
  const process = createProcess({ ...baseHost, pid: 4242, identity: () => identity });
  assert.equal(process.getuid(), 0);
  assert.equal(process.getgid(), 0);
  // 子运行时在 start 帧里才知道 guest 的 uid/gid（boot 时未知）。
  identity.uid = 1000;
  identity.euid = 1000;
  identity.gid = 1001;
  identity.egid = 1001;
  assert.equal(process.getuid(), 1000);
  assert.equal(process.geteuid(), 1000);
  assert.equal(process.getgid(), 1001);
  assert.equal(process.getegid(), 1001);
});

test("ppid 可以在 start 之后改写（与真 Node 的字段语义一致）", () => {
  const process = createProcess(baseHost);
  assert.equal(process.ppid, 0);
  process.ppid = 777;
  assert.equal(process.ppid, 777);
});

test("process.version 带 v 前缀，versions.node 不带（pnpm 的版本解析依赖这个区别）", () => {
  // pnpm 的 bin 直接 `process.version.slice(1).split(".")`；少了 v 会把 24 读成 4。
  const process = createProcess(baseHost);
  assert.equal(process.version, "v24.22.3");
  assert.equal(process.versions.node, "24.22.3");
  // 调用方已经带 v 时不要重复加。
  const prefixed = createProcess({ version: "v24.22.3" });
  assert.equal(prefixed.version, "v24.22.3");
  assert.equal(prefixed.versions.node, "24.22.3");
});

test("process.umask：无参读、带参设置并返回旧值；越界报 ERR_OUT_OF_RANGE", () => {
  const process = createProcess(baseHost);
  assert.equal(process.umask(), 0o022);
  assert.equal(process.umask(0o077), 0o022);
  assert.equal(process.umask(), 0o077);
  // Node 接受八进制字符串（pnpm 读配置时就是字符串形态）。
  assert.equal(process.umask("0022"), 0o077);
  assert.equal(process.umask(), 0o022);
  assert.throws(
    () => process.umask(0o1000),
    (error) => error.code === "ERR_OUT_OF_RANGE",
  );
});

test("process.stdout/stderr 有最小 EventEmitter 面（pnpm 10 启动就挂 error 监听）", () => {
  const process = createProcess(baseHost);
  const seen = [];
  const onError = (error) => seen.push(error.message);
  process.stdout.on("error", onError);
  assert.equal(process.stdout.listenerCount("error"), 1);
  process.stdout.emit("error", new Error("EPIPE"));
  assert.deepEqual(seen, ["EPIPE"]);
  process.stdout.off("error", onError);
  assert.equal(process.stdout.listenerCount("error"), 0);
  assert.equal(typeof process.stderr.once, "function");
});
