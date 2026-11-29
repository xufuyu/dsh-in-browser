/**
 * 机器的状态机：机器可丢弃（没有快照与休眠），所以只有四态。
 * `start()` 只能从 cold 走 booting，失败进 failed，重试回到 cold。
 */

export type MachineState =
  /** 没有机器（首次打开、或上一次失败后被重置）。 */
  | "cold"
  /** 正在冷启动到 capability 就绪。 */
  | "booting"
  /** capability server 在监听，可以服务文件/进程请求。 */
  | "running"
  /** 启动失败（镜像坏了、数据盘挂不上、capability 起不来）。页面给出真实原因。 */
  | "failed";

/** 允许的转移。图里没有的转移一律是 bug。 */
const TRANSITIONS: Record<MachineState, readonly MachineState[]> = {
  cold: ["booting"],
  booting: ["running", "failed"],
  running: ["failed", "cold"],
  failed: ["cold"],
};

export function canTransition(from: MachineState, to: MachineState): boolean {
  return TRANSITIONS[from].includes(to);
}
