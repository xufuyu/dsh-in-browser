/**
 * 数据盘的生命周期标记 + 持久盘重置。
 *
 * 标记只有一条小记录（上一次页面有没有正常收尾）：启动时标 unclean，正常卸载时标 clean。
 * 必须写 localStorage 而不是 IndexedDB：`pagehide` 阶段 IDB 事务不保证落盘，同步写入才能
 * 赶在新页面读取前完成。数据本身在数据盘（ext4 CowDisk，IndexedDB 库 `kwdisk:<identity>`）。
 */

const LIFECYCLE_SUFFIX = ":lifecycle";

export interface LifecycleMarker {
  markUnclean(): Promise<void>;
  markClean(): Promise<void>;
  wasUnclean(): Promise<boolean>;
}

export function indexedDbLifecycleMarker(dbName = "dshweb-data"): LifecycleMarker {
  const key = `${dbName}${LIFECYCLE_SUFFIX}`;
  const write = (clean: boolean): void => {
    try {
      localStorage.setItem(key, JSON.stringify({ clean, at: Date.now() }));
    } catch {
      // 隐私模式/禁用存储：退化为"没有记录"。
    }
  };
  return {
    async markUnclean(): Promise<void> {
      write(false);
    },
    async markClean(): Promise<void> {
      write(true);
    },
    async wasUnclean(): Promise<boolean> {
      try {
        const raw = localStorage.getItem(key);
        if (raw === null) return false;
        return (JSON.parse(raw) as { clean?: unknown }).clean === false;
      } catch {
        return false;
      }
    },
  };
}

/**
 * 清掉持久数据盘与生命周期标记（控制面 `clearData` 用）。
 *
 * 数据盘是 `kwdisk:<identity>`（unkernel 的 CowDisk），名字由运行时决定；
 * 这里按前缀枚举，避免把 identity 写死在两处。
 */
export async function resetPersistentData(): Promise<string[]> {
  const removed: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key !== null && key.endsWith(LIFECYCLE_SUFFIX)) localStorage.removeItem(key);
    }
  } catch {
    // 存储不可用时忽略。
  }
  let names: string[] = ["dshweb-data"];
  try {
    const databases = await indexedDB.databases();
    names = databases
      .map((database) => database.name)
      .filter(
        (name): name is string =>
          name !== undefined && (name === "dshweb-data" || name.startsWith("kwdisk:")),
      );
  } catch {
    // 浏览器不支持 databases() 时退化为只删标记库。
  }
  await Promise.all(
    names.map(
      (name) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = () => {
            removed.push(name);
            resolve();
          };
          request.onerror = () => resolve();
          request.onblocked = () => resolve();
        }),
    ),
  );
  return removed;
}

/** 申请持久化存储；返回是否真的拿到（拿不到也可能够用，但会被清）。 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
