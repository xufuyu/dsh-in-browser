/**
 * 运行时扩展点：宿主往子运行时里装"平台差异"的唯一入口。
 *
 * 背景（v2 方案）：之前每样能力各自 `loader.registerVirtual(...)`（worker_threads、pty、
 * node-addon-system、网络、flock…），散在入口文件里、各自读自己的通道/进程面。这里把它们
 * 收成一个接口：扩展声明自己要哪个通道/哪份宿主能力，由 host 统一安装。
 *
 * 设计原则：
 * - 扩展**不**改 assembleRuntime 的装配顺序；它只拿到 context（loader/channels/fs/process/
 *   require）做注册；
 * - 安装失败直接抛（我们的组件之间不做降级）；重复 id 是程序 bug → `EINVAL`；
 * - dispose 逆序执行，便于扩展回收自己的端口/监听。
 */
import type { ActivityTracker } from "./activity.ts";
import type { ProcessShim } from "./process.ts";

/** 扩展能用的宿主能力（最小面；新增能力放这里，不要在扩展里读全局）。 */
export interface RuntimeExtensionContext {
  /** 往用户模块加载器注册虚拟模块（与 Node 的 `registerVirtual` 同语义）。 */
  readonly registerVirtual: (specifier: string, exports: unknown) => void;
  /** boot 帧里带给子运行时的附加通道（pty/threads/…；没有时为空对象）。 */
  readonly channels: Readonly<Record<string, unknown>>;
  /** 子运行时的 fs 宿主（扩展只读它需要的能力，比如 flock）。 */
  readonly fs: { readonly flock?: (fd: number, op: number) => void };
  /** 子运行时的 process 面（cwd/env/execArgv/pid 等）。 */
  readonly process: ProcessShim;
  /** 子运行时的 `require`（加载内建模块/已注册模块；供扩展内部用）。 */
  readonly require: (id: string) => unknown;
  /**
   * 子运行时的事件循环计数：扩展实现"保持进程存活"的句柄（真线程 Worker）时必须用它，
   * 否则 `new Worker(...)` 不会像 Node 那样顶住进程退出。
   */
  readonly activity: ActivityTracker;
  /** 诊断日志（正式英文）。 */
  readonly log: (message: string) => void;
}

/** 一个平台扩展：装什么、什么时候拆。 */
export interface RuntimeExtension {
  readonly id: string;
  install(context: RuntimeExtensionContext): void;
  /** 卸载时调用（逆序）；异常会被记录后继续卸载其它扩展。 */
  dispose?(): void;
}

/**
 * 按顺序安装扩展，返回卸载函数。
 *
 * 卸载是幂等的；逆序调用每个扩展的 `dispose`，单个扩展 dispose 抛错不影响其它扩展。
 */
export function installRuntimeExtensions(
  context: RuntimeExtensionContext,
  extensions: readonly RuntimeExtension[],
): () => void {
  // 先整体校验 id 再安装：重复 id 是程序 bug，不能装到一半才发现。
  const seen = new Set<string>();
  for (const extension of extensions) {
    if (typeof extension.id !== "string" || extension.id === "") {
      throw Object.assign(new Error("runtime extension is missing a non-empty id"), {
        code: "EINVAL",
      });
    }
    if (seen.has(extension.id)) {
      throw Object.assign(new Error(`duplicate runtime extension id: ${extension.id}`), {
        code: "EINVAL",
      });
    }
    seen.add(extension.id);
  }
  const installed: RuntimeExtension[] = [];
  for (const extension of extensions) {
    extension.install(context);
    installed.push(extension);
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (let index = installed.length - 1; index >= 0; index -= 1) {
      const extension = installed[index] as RuntimeExtension;
      try {
        extension.dispose?.();
      } catch (error) {
        context.log(
          `[runtime-extension] ${extension.id} dispose failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  };
}
