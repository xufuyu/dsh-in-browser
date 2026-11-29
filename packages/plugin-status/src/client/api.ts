/** 页面控制面探测与错误文本（跨 realm 不能用 instanceof）。 */

export type Control = (op: string, payload?: unknown) => Promise<unknown>;

function wrapControl(call: (op: string, payload?: unknown) => unknown): Control {
  return (op, payload) => {
    try {
      return Promise.resolve(call(op, payload));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

/**
 * 沿同源父窗口链逐层找 `__dshwebBridge.control` / `__dshwebControl`（最多 8 层）。
 * 预览 DSH 自身时会多嵌一层，桥在更外层；跨源读取会抛错，直接断开。
 */
export function resolveControl(): Control | undefined {
  let win: Window | undefined = typeof window === "undefined" ? undefined : window;
  let depth = 0;
  while (win !== undefined && depth < 8) {
    let bridge: { control?: unknown } | undefined;
    try {
      bridge = (win as Window & { __dshwebBridge?: { control?: unknown } }).__dshwebBridge;
    } catch {
      bridge = undefined;
    }
    if (bridge !== undefined && typeof bridge.control === "function") {
      const call = (bridge.control as (op: string, payload?: unknown) => unknown).bind(bridge);
      return wrapControl(call);
    }
    let alias: unknown;
    try {
      alias = (win as Window & { __dshwebControl?: unknown }).__dshwebControl;
    } catch {
      alias = undefined;
    }
    if (typeof alias === "function") {
      return wrapControl(alias as (op: string, payload?: unknown) => unknown);
    }
    let parent: Window | undefined;
    try {
      parent = win.parent;
    } catch {
      parent = undefined;
    }
    if (parent === undefined || parent === win) break;
    win = parent;
    depth += 1;
  }
  return undefined;
}

export function errorText(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
    try {
      const json = JSON.stringify(error);
      if (typeof json === "string" && json !== "{}") return json;
    } catch {
      // 循环对象：落到 String()。
    }
  }
  return String(error);
}
