/**
 * 页面 → 插件的"打开这个路径"请求中转：页面（`packages/app/src/main.ts`）收到 guest 的
 * `xdg-open` 后向 iframe `postMessage({type:"dshweb-open-path", path})`，`apply()` 监听
 * message 并派发给已挂载的面板。面板可能还没挂载，所以没有订阅者时先排队，
 * `subscribeOpenPath` 建立订阅时立刻把队列吐出来。
 */

const listeners = new Set<(path: string) => void>();
const queue: string[] = [];

export function publishOpenPath(path: string): void {
  if (listeners.size === 0) {
    queue.push(path);
    return;
  }
  for (const listener of listeners) listener(path);
}

export function subscribeOpenPath(listener: (path: string) => void): () => void {
  listeners.add(listener);
  while (queue.length > 0) {
    const path = queue.shift();
    if (path !== undefined) listener(path);
  }
  return () => {
    listeners.delete(listener);
  };
}
