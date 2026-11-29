/**
 * 子运行时 pty id 命名空间的纯函数契约：组合/拆分必须互逆、越界必须 EINVAL、
 * 不同子运行时的同号局部 id 不能产出同一个线上 id。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  PTY_MAX_CHILD_SEQ,
  PTY_MAX_LOCAL_ID,
  ptyChildSeqOf,
  ptyLocalIdOf,
  ptyWireId,
} from "../src/pty-ids.ts";

test("组合/拆分互逆，且高 16 位是子运行时序号", () => {
  for (const [seq, local] of [
    [1, 0],
    [1, 1],
    [2, 1],
    [3, 65535],
    [PTY_MAX_CHILD_SEQ, PTY_MAX_LOCAL_ID],
  ]) {
    const wire = ptyWireId(seq, local);
    assert.equal(ptyChildSeqOf(wire), seq);
    assert.equal(ptyLocalIdOf(wire), local);
    assert.ok(Number.isSafeInteger(wire) && wire > 0);
  }
});

test("两个子运行时的同号局部 id 不会撞", () => {
  const a = ptyWireId(1, 3);
  const b = ptyWireId(2, 3);
  assert.notEqual(a, b);
  assert.notEqual(ptyChildSeqOf(a), ptyChildSeqOf(b));
  assert.equal(ptyLocalIdOf(a), ptyLocalIdOf(b));
});

test("越界参数必须 EINVAL（不静默截断）", () => {
  for (const [seq, local] of [
    [0, 1],
    [-1, 1],
    [PTY_MAX_CHILD_SEQ + 1, 1],
    [1, -1],
    [1, PTY_MAX_LOCAL_ID + 1],
    [1.5, 1],
    [1, 1.5],
    [Number.NaN, 1],
  ]) {
    assert.throws(
      () => ptyWireId(seq, local),
      (error) => error.code === "EINVAL",
      `ptyWireId(${String(seq)}, ${String(local)}) 应当报 EINVAL`,
    );
  }
});
