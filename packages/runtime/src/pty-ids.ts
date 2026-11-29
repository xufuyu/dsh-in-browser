/**
 * 子运行时 pty id 的命名空间。
 *
 * 每个子运行时的 `node-pty` 假面都从 1 开始发局部 id（`pty-shim.ts` 的 `nextId`）。
 * 父侧（dsh-worker）把它们转发给 VM 时如果原样透传，两个子运行时就会撞号：
 * VM 的 pty 表按 id 寻址，事件会被送错终端。这里把父侧线上的 id 统一成
 *
 *   wireId = (childSeq << 16) | localId
 *
 * `childSeq` 由父侧按 attach 顺序分配（1 起），局部 id 只占低 16 位
 * （node-pty 单进程最多 8 个终端，远远够用）。VM 把 id 当不透明值回传，
 * 父侧再按 `childSeq` 路由回对应子运行时的 pty 通道。
 */

/** 低 16 位是子运行时内部的局部 id。 */
export const PTY_LOCAL_MASK = 0xff_ff;
/** 高 16 位是父侧分配的子运行时序号；最高位留给符号，最大 0x7fff。 */
export const PTY_MAX_CHILD_SEQ = 0x7f_ff;
/** 最大的合法局部 id（含）。 */
export const PTY_MAX_LOCAL_ID = PTY_LOCAL_MASK;

const invalid = (detail: string): Error =>
  Object.assign(new Error(`invalid pty id: ${detail}`), { code: "EINVAL" });

/** 组合父侧线上 id；越界直接 EINVAL，不静默截断（截断会撞号）。 */
export function ptyWireId(childSeq: number, localId: number): number {
  if (!Number.isInteger(childSeq) || childSeq < 1 || childSeq > PTY_MAX_CHILD_SEQ) {
    throw invalid(`childSeq must be an integer in 1..${String(PTY_MAX_CHILD_SEQ)}`);
  }
  if (!Number.isInteger(localId) || localId < 0 || localId > PTY_MAX_LOCAL_ID) {
    throw invalid(`localId must be an integer in 0..${String(PTY_MAX_LOCAL_ID)}`);
  }
  return (childSeq << 16) | localId;
}

/** 从线上 id 取子运行时序号（未知/非法范围交给调用方判空）。 */
export function ptyChildSeqOf(wireId: number): number {
  return (wireId >>> 16) & PTY_MAX_CHILD_SEQ;
}

/** 从线上 id 取局部 id。 */
export function ptyLocalIdOf(wireId: number): number {
  return wireId & PTY_LOCAL_MASK;
}
