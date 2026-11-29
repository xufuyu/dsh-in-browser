/**
 * host-worker 的调度纪律辅助。
 *
 * host-worker 是唯一的宿主线程：Broker 转发循环、RuntimeHost supervisor、pty/thread relay
 * 全在同一条事件循环上，任一次长同步任务都会变成所有 lane 的延迟。这里只放三件与业务
 * 无关的调度原语：
 *
 * - `measureTask`：同步任务计时；>5 ms 记进有界列表，>50 ms 额外告警（心跳之外的
 *   第一现场 —— 心跳只知道"卡了多久"，这里知道"是哪一段卡住"）。
 * - `createSerialQueue`：容量 1 的 promise 链；前一个任务失败不会卡住后面的任务
 *   （tail 吞掉结果），错误仍从各自的返回值原样抛给调用方。
 * - `createLogBatcher`：日志按 tick 合批（一次 flush 最多 500 条），队列有硬上限，
 *   溢出/发送失败时按"丢最旧"处理并追加一条有界摘要，不静默丢日志。
 */

/** 单任务预算：超过就记进慢任务列表（计划里的 5 ms 预算）。 */
export const HOST_TASK_BUDGET_MS = 5;
/** 单任务告警阈值：与心跳的 50 ms 停顿阈值对齐，超过就单独打一行。 */
const HOST_TASK_WARN_MS = 50;
/** 慢任务列表上限（有界；超出丢最旧的，峰值仍保留在 maxMs）。 */
const SLOW_TASK_LIMIT = 50;

export interface SlowTask {
  readonly label: string;
  readonly ms: number;
}

/** `__dshwebHostStats().tasks` 的形状（诊断只读）。 */
export interface HostTaskStats {
  /** `measureTask` 调用次数。 */
  readonly count: number;
  /** 超过预算（5 ms）的任务数；可能大于 `slow` 列表长度。 */
  readonly overBudget: number;
  /** 最近（有界）的慢任务。 */
  readonly slow: readonly SlowTask[];
  /** 观测到的最大单任务耗时（毫秒）。 */
  readonly maxMs: number;
  /** `maxMs` 对应的 label。 */
  readonly maxLabel: string;
}

const taskStats = { count: 0, overBudget: 0, maxMs: 0, maxLabel: "" };
const slowTasks: SlowTask[] = [];

const roundMs = (ms: number): number => Math.round(ms * 100) / 100;

/** 记录一次任务耗时（`measureTask` 的记账入口）。 */
const recordTask = (label: string, ms: number): void => {
  taskStats.count += 1;
  if (ms > taskStats.maxMs) {
    taskStats.maxMs = ms;
    taskStats.maxLabel = label;
  }
  if (ms < HOST_TASK_BUDGET_MS) return;
  taskStats.overBudget += 1;
  if (slowTasks.length >= SLOW_TASK_LIMIT) slowTasks.shift();
  slowTasks.push({ label, ms: roundMs(ms) });
  if (ms >= HOST_TASK_WARN_MS) {
    console.warn(
      `[host-worker] sync task "${label}" took ${ms.toFixed(1)} ms (budget ${String(HOST_TASK_BUDGET_MS)} ms)`,
    );
  }
};

/**
 * 测一个**同步**任务：正常返回/抛错都记账，异常原样抛出（不改调用方语义）。
 *
 * 异步任务不要整段塞进来（那只会量到同步前缀）；异步路径请在关键同步块上单独调用。
 */
export const measureTask = <T>(label: string, fn: () => T): T => {
  const startedAt = performance.now();
  try {
    return fn();
  } finally {
    recordTask(label, performance.now() - startedAt);
  }
};

/** 当前任务统计快照（`__dshwebHostStats()` 用）。 */
export const hostTaskStats = (): HostTaskStats => ({
  count: taskStats.count,
  overBudget: taskStats.overBudget,
  slow: slowTasks.map((task) => ({ label: task.label, ms: task.ms })),
  maxMs: roundMs(taskStats.maxMs),
  maxLabel: taskStats.maxLabel,
});

export interface SerialQueueStats {
  /** 排队 + 正在执行的任务数；0 = 空闲。 */
  readonly pending: number;
  readonly completed: number;
  readonly failed: number;
  /** 观测到的最长排队等待（毫秒）。 */
  readonly maxWaitMs: number;
  /** 最近一次任务开始前的排队等待（毫秒）。 */
  readonly lastWaitMs: number;
}

/** 容量 1 的串行队列：同一时刻只有一个任务在执行。 */
export interface SerialQueue {
  /**
   * 入队一个任务。返回的 promise 与任务自己的结果/错误一一对应（不包裹、不改写）；
   * 即使前一个任务 reject，本任务照样执行。
   */
  run<T>(label: string, task: () => T | Promise<T>): Promise<T>;
  readonly stats: SerialQueueStats;
}

/**
 * 建一条串行队列（promise 链，容量 1）。
 *
 * 失败不会断链：`tail` 用两个分支的 then 吞掉上一个任务的结果，所以 spawn 抛错、
 * 子进程退出、terminate 排队都不会死锁。任务内部**不要**等待同一队列里的另一个任务
 * （那才会真死锁）：本文件的两个使用方（spawn / terminate·kill）都是单向的 ——
 * spawn 不等待 terminate，terminate 也不需要 spawn 的结果。
 */
export const createSerialQueue = (name: string): SerialQueue => {
  let tail: Promise<unknown> = Promise.resolve();
  const counters = { pending: 0, completed: 0, failed: 0, maxWaitMs: 0, lastWaitMs: 0 };
  const run = <T>(label: string, task: () => T | Promise<T>): Promise<T> => {
    const queuedAt = performance.now();
    counters.pending += 1;
    const start = (): T | Promise<T> => {
      const waitMs = performance.now() - queuedAt;
      counters.lastWaitMs = waitMs;
      if (waitMs > counters.maxWaitMs) counters.maxWaitMs = waitMs;
      // 队列只能力量到任务的同步前缀（spawn/terminate 的等待段不是"同步任务"）。
      return measureTask(`queue:${name}:${label}`, task);
    };
    // 前一个任务成功/失败都要接着跑；失败在这里被吞掉，只影响它自己的调用方。
    const result = tail.then(start, start);
    tail = result.then(
      () => {
        counters.pending -= 1;
        counters.completed += 1;
      },
      () => {
        counters.pending -= 1;
        counters.failed += 1;
      },
    );
    return result;
  };
  return {
    run,
    get stats(): SerialQueueStats {
      return { ...counters };
    },
  };
};

export interface LogBatcherStats {
  /** 尚未发送的条数。 */
  readonly pending: number;
  /** 已发送的条数。 */
  readonly sent: number;
  /** flush 次数。 */
  readonly batches: number;
  /** 被丢弃的条数（发送失败或队列硬上限溢出）。 */
  readonly dropped: number;
}

export interface LogBatcherOptions<T> {
  readonly send: (entry: T) => void;
  /** 一次 flush 最多发送多少条（默认 500）。 */
  readonly batchLimit?: number;
  /** 队列硬上限（默认 4000，且不小于 batchLimit）：溢出时丢最旧的。 */
  readonly queueLimit?: number;
  /** 丢弃发生时生成一条有界摘要，保证"丢了几条"不静默。 */
  readonly summary?: (dropped: number) => T;
  /** 发送失败的诊断（默认 console.warn）。 */
  readonly onError?: (error: unknown) => void;
}

export interface LogBatcher<T> {
  /** 入队一条；达到 batchLimit 立即同步 flush，否则下一个 tick flush。 */
  enqueue(entry: T): void;
  /** 立刻 flush（终态/失败路径用；幂等）。 */
  flush(reason?: string): void;
  readonly pending: number;
  readonly stats: LogBatcherStats;
}

/** 一次 flush 的批量上限：超过就留到下一个 tick，别让一次 flush 变成新的长任务。 */
const DEFAULT_LOG_BATCH_LIMIT = 500;
/** 队列硬上限：正常路径到不了（到 500 就 flush），只用于兜底发送失败时的内存边界。 */
const DEFAULT_LOG_QUEUE_LIMIT = 4000;

/**
 * 日志合批器：同 tick 的日志攒到一个数组里，一次任务内按顺序发出去。
 *
 * - 保序：flush 严格按入队顺序发送；溢出"丢最旧"，尾部不丢。
 * - 不静默：发送失败/溢出会累加 `dropped`，下一次 flush 末尾补一条 `summary(dropped)`。
 * - 有界：一次 flush 最多 `batchLimit` 条；剩余的下一个 tick 继续。
 */
export const createLogBatcher = <T>(options: LogBatcherOptions<T>): LogBatcher<T> => {
  const batchLimit = Math.max(1, options.batchLimit ?? DEFAULT_LOG_BATCH_LIMIT);
  const queueLimit = Math.max(
    batchLimit,
    options.queueLimit ?? Math.max(DEFAULT_LOG_QUEUE_LIMIT, batchLimit),
  );
  const queue: T[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const counters = { sent: 0, batches: 0, dropped: 0 };
  const reportError = (error: unknown): void => {
    if (options.onError !== undefined) options.onError(error);
    else
      console.warn(
        `[host-worker] failed to deliver a log line: ${error instanceof Error ? error.message : String(error)}`,
      );
  };
  const cancelTimer = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  const flushNow = (reason: string): void => {
    cancelTimer();
    if (queue.length === 0 && counters.dropped === 0) return;
    measureTask(`log-flush:${reason}`, () => {
      counters.batches += 1;
      let sentInBatch = 0;
      while (queue.length > 0 && sentInBatch < batchLimit) {
        const entry = queue.shift() as T;
        try {
          options.send(entry);
          counters.sent += 1;
          sentInBatch += 1;
        } catch (error) {
          counters.dropped += 1;
          reportError(error);
        }
      }
      // 还有积压就留到下一个 tick，不把剩余条数塞进当前任务。
      if (queue.length > 0) schedule();
      if (counters.dropped > 0 && options.summary !== undefined) {
        const dropped = counters.dropped;
        counters.dropped = 0;
        try {
          options.send(options.summary(dropped));
        } catch (error) {
          counters.dropped += dropped;
          reportError(error);
        }
      }
    });
  };
  const schedule = (): void => {
    if (timer !== null || queue.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      flushNow("tick");
    }, 0);
  };
  return {
    enqueue(entry: T): void {
      if (queue.length >= queueLimit) {
        // 硬上限：丢最旧的（尾部优先），丢几条由下一次 flush 的摘要如实报出。
        const overflow = queue.length - queueLimit + 1;
        queue.splice(0, overflow);
        counters.dropped += overflow;
      }
      queue.push(entry);
      if (queue.length >= batchLimit) {
        flushNow("cap");
        return;
      }
      schedule();
    },
    flush(reason = "manual"): void {
      flushNow(reason);
    },
    get pending(): number {
      return queue.length;
    },
    get stats(): LogBatcherStats {
      return { pending: queue.length, ...counters };
    },
  };
};
