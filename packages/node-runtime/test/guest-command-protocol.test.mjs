/**
 * guest 命令帧协议（`packages/runtime/src/protocol.ts`）的解码校验。
 * 这条协议是 runtime-host 的上游（VM Worker → DSH Worker），两端字段必须同时对；
 * 直接 import runtime 包的协议源码，追加字段的校验不会被哪一端悄悄改坏。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { decodeGuestCommandFrame } from "../../runtime/src/protocol.ts";

const startFrame = {
  v: 1,
  kind: "cmd",
  op: "start",
  id: 7,
  exec: { mode: "eval", source: "1", print: false, inputType: "commonjs" },
  argv: ["/usr/bin/node"],
  cwd: "/opt/dsh",
  env: { PATH: "/usr/bin" },
  pid: 4242,
  uid: 1000,
  gid: 1001,
  isTTY: { stdin: false, stdout: false, stderr: false },
  cols: 0,
  rows: 0,
};

test("start 帧：追加 name/ppid/pgid（全部可选，未填时解码不补默认值）", () => {
  const decoded = decodeGuestCommandFrame({
    ...startFrame,
    name: "dsh",
    ppid: 111,
    pgid: 4242,
  });
  assert.equal(decoded.op, "start");
  assert.equal(decoded.name, "dsh");
  assert.equal(decoded.ppid, 111);
  assert.equal(decoded.pgid, 4242);
  // guest pid/uid/gid 仍在（进程身份的来源）。
  assert.equal(decoded.pid, 4242);
  assert.equal(decoded.uid, 1000);
  assert.equal(decoded.gid, 1001);

  // 未填这些字段时解码结果是 undefined，而不是 0（不伪造身份）。
  const legacy = decodeGuestCommandFrame({ ...startFrame });
  assert.equal(legacy.ppid, undefined);
  assert.equal(legacy.pgid, undefined);
  assert.equal(legacy.name, undefined);
});

test("start 帧：追加字段的坏值必须报错（不能静默降级）", () => {
  for (const [field, value] of [
    ["name", 5],
    ["ppid", "111"],
    ["pgid", "4242"],
  ]) {
    assert.throws(
      () => decodeGuestCommandFrame({ ...startFrame, [field]: value }),
      new RegExp(field),
      `${field} 坏值必须报错`,
    );
  }
});

test("start-ok 帧：pid=guest pid，hostPid 可选（宿主诊断 pid）", () => {
  const ok = decodeGuestCommandFrame({
    v: 1,
    kind: "cmd",
    op: "start-ok",
    id: 7,
    pid: 4242,
    hostPid: 1000,
  });
  assert.equal(ok.pid, 4242);
  assert.equal(ok.hostPid, 1000);
  // 只回 pid 时 hostPid 缺省，解码仍然成立。
  const legacy = decodeGuestCommandFrame({ v: 1, kind: "cmd", op: "start-ok", id: 7, pid: 4242 });
  assert.equal(legacy.pid, 4242);
  assert.equal(legacy.hostPid, undefined);
  assert.throws(
    () =>
      decodeGuestCommandFrame({
        v: 1,
        kind: "cmd",
        op: "start-ok",
        id: 7,
        pid: 4242,
        hostPid: "x",
      }),
    /hostPid/,
  );
});

test("cmd 端口心跳：ping/pong 往返；at 坏值报错（未知 op 仍返回 null）", () => {
  const ping = decodeGuestCommandFrame({ v: 1, kind: "cmd", op: "ping", id: 0, at: 1234 });
  assert.equal(ping.op, "ping");
  assert.equal(ping.id, 0);
  assert.equal(ping.at, 1234);
  // DSH 侧回显 at：VM 用它做日志，判活用的是到达时间。
  const pong = decodeGuestCommandFrame({ v: 1, kind: "cmd", op: "pong", id: 0, at: 1234 });
  assert.equal(pong.op, "pong");
  assert.equal(pong.at, 1234);
  // 心跳帧不绑进程，但仍必须带 id（与其它 cmd 帧同一套解码约束）。
  assert.throws(() => decodeGuestCommandFrame({ v: 1, kind: "cmd", op: "ping", at: 1 }), /id/);
  for (const op of ["ping", "pong"]) {
    for (const at of ["1", null, undefined]) {
      assert.throws(
        () => decodeGuestCommandFrame({ v: 1, kind: "cmd", op, id: 0, at }),
        /at/,
        `${op} 的 at=${String(at)} 必须报错`,
      );
    }
  }
  // 不认识的 op 返回 null（不能当坏帧），以后新增帧族沿用这条约定。
  assert.equal(decodeGuestCommandFrame({ v: 1, kind: "cmd", op: "heartbeat", id: 0, at: 1 }), null);
});
