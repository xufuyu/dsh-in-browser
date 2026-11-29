/**
 * 事件循环存活语义的活动句柄计数：有 ref 的 timer/immediate、未关闭的 TCP 句柄、
 * 运行中的子进程与未完成的异步 fs 请求都会撑住进程，全部归零后 runtime-host 才退出。
 * 这不是完整的 libuv 事件循环：Promise、MessagePort、fetch 由宿主调度。
 */
export interface ActivitySnapshot {
  readonly total: number;
  readonly byKind: Readonly<Record<string, number>>;
}

export interface ActivityTracker {
  /** 保持进程存活（返回的函数是幂等的 release，重复调用只减一次）。 */
  ref(kind: string): () => void;
  /** 增加一个计数（适合"构造时 +1、close 时 -1"的句柄）；返回幂等 release。 */
  readonly active: boolean;
  isActive(): boolean;
  /** 当前已空闲时立即 resolve；否则等到活动计数下一次归零时 resolve。 */
  whenIdle(): Promise<void>;
  snapshot(): ActivitySnapshot;
  /** 诊断标签（单测断言用）。 */
  readonly kinds: readonly string[];
}

export function createActivityTracker(): ActivityTracker {
  const counts = new Map<string, number>();
  const idleWaiters = new Set<() => void>();

  const flushIdle = (): void => {
    if (counts.size !== 0 || idleWaiters.size === 0) return;
    // 先复制再清空：虽然 resolve 只排队微任务，但这样可以彻底避免重入问题。
    const waiters = [...idleWaiters];
    idleWaiters.clear();
    for (const resolve of waiters) resolve();
  };

  const bump = (kind: string, delta: number): void => {
    const next = (counts.get(kind) ?? 0) + delta;
    if (next <= 0) {
      counts.delete(kind);
      flushIdle();
    } else {
      counts.set(kind, next);
    }
  };

  return {
    ref(kind: string): () => void {
      bump(kind, 1);
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        bump(kind, -1);
      };
    },
    get active(): boolean {
      return counts.size > 0;
    },
    isActive(): boolean {
      return counts.size > 0;
    },
    whenIdle(): Promise<void> {
      if (counts.size === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.add(resolve);
      });
    },
    snapshot(): ActivitySnapshot {
      return {
        total: [...counts.values()].reduce((sum, value) => sum + value, 0),
        byKind: Object.fromEntries(counts),
      };
    },
    get kinds(): readonly string[] {
      return [...counts.keys()];
    },
  };
}
