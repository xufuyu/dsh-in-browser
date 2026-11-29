/**
 * 环境存储（ALS）的运行时侧：`async_context_frame` 假面退化为一个"当前帧"变量，
 * lowering 把每个 `await` / `for await` 包成 `aw`/`awIter`，恢复时还原发起等待时的帧。
 *
 * 前提是 `node:async_hooks` 的 `AsyncLocalStorage` 走 `AsyncContextFrame` 那一支
 * （`internal/options` 的 `--async-context-frame`，见 bindings.ts）：那条实现读写
 * `internalBinding('async_context_frame')` 的 continuation-preserved embedder data，
 * 也就是这里的帧槽。另一支（async_hooks 资源链）在我们的假面 binding 上跨 await 就丢 store。
 *
 * 单线程近似：同一微任务里交错的续体可能互相串上下文，不要当成 V8 的完整语义。
 */

export interface FrameAccess {
  get(): unknown;
  set(frame: unknown): void;
}

export interface AmbientStore {
  /** `await x` → `await __als.aw(x)` */
  aw<T>(value: T | PromiseLike<T>): Promise<T>;
  /** `for await (x of iterable)` → `for await (x of __als.awIter(iterable))` */
  awIter<T>(iterable: AsyncIterable<T> | Iterable<T>): AsyncGenerator<T>;
}

export function createAmbientStore(access: FrameAccess): AmbientStore {
  return {
    async aw<T>(value: T | PromiseLike<T>): Promise<T> {
      const frame = access.get();
      try {
        return await value;
      } finally {
        // 续体恢复前把发起时刻的帧放回去。
        access.set(frame);
        // 同一 tick 里可能还有别的协程恢复：等**本续体的同步段**跑完再把帧清掉，
        // 避免它泄漏给下一个无关回调（DSH 的并行子代理/工具调用会踩到）。
        // 两段微任务：中间这层先入队（早于调用方续体），它再把清理排到续体之后。
        void Promise.resolve().then(() => {
          queueMicrotask(() => {
            if (access.get() === frame) access.set(undefined);
          });
        });
      }
    },

    async *awIter<T>(iterable: AsyncIterable<T> | Iterable<T>): AsyncGenerator<T> {
      const frame = access.get();
      for await (const item of iterable as AsyncIterable<T>) {
        access.set(frame);
        yield item;
      }
    },
  };
}

/** 测试/宿主用：一个只有 get/set 的帧槽。 */
export function createFrameSlot(): FrameAccess & { value: unknown } {
  let frame: unknown;
  return {
    get: () => frame,
    set: (value: unknown) => {
      frame = value;
    },
    get value() {
      return frame;
    },
    set value(value: unknown) {
      frame = value;
    },
  };
}
