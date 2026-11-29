/// <reference types="vite/client" />
/**
 * 页面入口：启动 VM 与 DSH Worker，把 DSH 前端装进同源 iframe。
 *
 * 数据盘租约、页面配置、控制面（`window.__dshwebBridge.control`）与预览 relay 都只在
 * 主线程：Worker 里拿不到跨标签页互斥，也拿不到用户手势。VM 只提供文件与进程边界，
 * DSH 的 JS 在浏览器 Worker 里原生执行；页面自己的产物在 `/app-assets/`。
 */
import type { PreviewFetchRequest } from "@dshweb/runtime/protocol";
import {
  WorkerMachine,
  indexedDbLifecycleMarker,
  requestPersistentStorage,
  resetPersistentData,
  suggestedCpus,
  type DshSpawnResult,
  type GuestOpenPathRequest,
  type PreviewFetchFrame,
  type StartProgress,
} from "@dshweb/runtime";
import {
  createPageCapability,
  type PageCapability,
  type PageCapabilityResponse,
} from "@dshweb/runtime/capability/page-client";
import {
  announcePageAssets,
  loadRuntimeAssets,
  postPageAssets,
  postPageAssetsFailure,
} from "./runtime-assets.ts";
import { installPreviewRelay, type PreviewRelay } from "./preview-relay.ts";
import { MultiTabHub, RemoteOwner, type MultiTabOwnerInfo } from "./multi-tab.ts";

/**
 * 启动进度的阶段顺序：既用来算 spinner 的弧长，也是给用户看的阶段名。
 * 顺序必须与 `vm-worker.ts` 的 `progress()` 调用点一致，否则弧长会来回跳；
 * 可选阶段（`清理持久数据`）缺席时弧长直接跨过去。
 */
const PHASES: readonly string[] = [
  "检查浏览器能力",
  "清理持久数据",
  "注册 Service Worker",
  "启动虚拟机",
  "加载内核",
  "准备数据盘",
  "启动内核",
  "挂载 /opt/dsh",
  "准备 workspace",
  "挂载数据盘",
  "等待环境就绪",
  "启动 DSH",
  "连接主机",
];

/** 阶段 → 加载页提示：用户看到的是"正在做什么"，而不是内部阶段代号。 */
const PHASE_HINTS: Readonly<Record<string, string>> = {
  检查浏览器能力: "正在检查浏览器能力…",
  清理持久数据: "正在清理这台设备上的持久数据…",
  "注册 Service Worker": "正在注册转发服务…",
  启动虚拟机: "正在启动 Linux 虚拟机…",
  加载内核: "正在加载 Linux 内核…",
  准备数据盘: "正在准备数据盘…",
  启动内核: "正在启动内核…",
  挂载数据盘: "正在挂载数据盘…",
  "挂载 /opt/dsh": "正在挂载 DeepSeek Harness 镜像…",
  "准备 workspace": "正在准备工作区…",
  等待环境就绪: "等待文件与进程服务就绪…",
  "启动 DSH": "正在启动 DeepSeek Harness…",
  连接主机: "正在连接另一个标签页里的主机…",
};

/**
 * 数据盘默认大小（MiB）。内核的数据盘模板下限是 **4 GiB**（稀疏 kwsparse）：请求更小
 * 不会缩小，只会让配置值与实际值对不上，所以默认值/下限都取 4 GiB。
 */
const DEFAULT_DATA_DISK_MIB = 4096;

/** 设置页允许的数据盘范围（MiB）：只增不减，配置更大的值在下一次启动时扩容。 */
const MIN_DATA_DISK_MIB = 4096;
const MAX_DATA_DISK_MIB = 65536;

/**
 * guest 内存（MiB）。DSH 的 JS 不在 guest 里跑，这里只是文件/进程后端的余量；
 * 内核在请求值分配失败时会按回退表换更小的内存，所以设置页显示 `vm.memoryMiB`（实际值）。
 */
const DEFAULT_MEMORY_MIB = 2048;
const MIN_MEMORY_MIB = 512;
const MAX_MEMORY_MIB = 8192;

/** vCPU 范围。unkernel 的内核上限是 16，但 guest 只做文件/进程后端，8 已足够。 */
const MIN_CPUS = 1;
const MAX_CPUS = 8;

/** 最多接受几个 wisp 服务器（它们在 guest 网络里会被竞速）。 */
const MAX_WISP_SERVERS = 8;

/** 单主标签的锁名：只有拿到它的页面能写持久数据盘。 */
const DATA_DISK_LOCK = "dshweb-data-disk-owner";

/**
 * 数据盘名与格式版本。
 *
 * 必须和 `packages/runtime/src/vm-worker.ts` 里 `openDataDisk` 的 name/version 一致：
 * 导出/导入只是同一块盘的另一条读写路径。格式版本对不上时宁可报错，也不能让两份
 * 不同格式的盘互相覆盖。
 */
const DATA_DISK_SPEC = { name: "dshweb-data", version: "v1" } as const;

/** 页面壳版本：构建期可用 `VITE_DSHWEB_VERSION` 注入；本地 dev 记作 `dev`。 */
const PAGE_VERSION = (import.meta.env.VITE_DSHWEB_VERSION as string | undefined) ?? "dev";

/**
 * DSH webserver 的 authority：启动完成后由 DSH Worker 抓到的真实地址
 * （`127.0.0.1:<端口>`）。cookie 的名字/值按 authority 签，请求的 `host` 头必须与之一致；
 * 端口由运行时端口表分配（`--port 0`），不能写死。
 */
let dshAuthority = "";
/** DSH webserver 实际监听的（合成）端口；与 authority 一起在 ready 消息里到达。 */
let dshPort: number | null = null;

// 页面配置

/**
 * 页面级配置：设置页/插件经 `control("config.get")` / `control("config.set")` 读写。
 *
 * 只放"下次启动才生效"的机器参数与网络策略。所有键都在页面侧逐项校验；非法值不落盘，
 * 返回 warnings 说明忽略了什么 —— 一个坏键不能让整台机器起不来。
 */
interface PageNetworkConfig {
  /** `off` = guest 不装网卡；`wisp` = 经 wisp 服务器出网（guest 命令与宿主 Node 都走它）。 */
  mode: "off" | "wisp";
  /**
   * wisp 服务器（`ws://` / `wss://`）。启动时交给 unkernel 的 wisp 后端；多个会竞速。
   * 空数组 + mode=wisp 不会假装生效：`status.network.applied` 为 false。
   */
  servers: string[];
  /**
   * 没有 wisp 时的 guest 回退：`host → baseURL` 的**明文 HTTP** 路由表（unkernel `fetchRoutes`）。
   * 只对 HTTP:80 生效；与 wisp 并存时路由优先。空表 = 不启用。
   */
  routes: Record<string, string>;
  /**
   * DoH JSON endpoint：`"auto"` = 用内核默认（AliDNS）；`"off"` = 关闭；其他 = 自定义
   * `https://…` 地址。只影响 guest 的 DNS 解析。
   */
  doh: "auto" | "off" | string;
}

interface PageConfig {
  /**
   * 请求的数据盘大小（MiB）。下次启动生效：unkernel 的盘只增不减，而且实际大小还受
   * 内核里数据盘模板下限约束（模板 4 GiB，配更小不会缩小）——实际值看
   * `status.dataDisk.sizeMiB`，这里是"请求值"。
   */
  dataDiskSizeMiB: number;
  /** guest vCPU 数。下次启动生效。 */
  cpus: number;
  /** guest 内存（MiB）。下次启动生效；分配失败时内核会回退，以 `status.vm.memoryMiB` 为准。 */
  memoryMiB: number;
  /** guest 网络（wisp）。下次启动生效。 */
  network: PageNetworkConfig;
}

/**
 * localStorage 键；结构变更时改版本后缀，避免不兼容的结构把新页面读崩。
 * `v1` 键只在读取时迁移一次（`migratePageConfig`），保存后删除。
 */
const PAGE_CONFIG_KEY = "dshweb-config:v2";
const LEGACY_PAGE_CONFIG_KEY = "dshweb-config:v1";

function defaultPageConfig(): PageConfig {
  return {
    dataDiskSizeMiB: DEFAULT_DATA_DISK_MIB,
    cpus: suggestedCpus(),
    memoryMiB: DEFAULT_MEMORY_MIB,
    network: { mode: "off", servers: [], routes: {}, doh: "auto" },
  };
}

function clonePageConfig(config: PageConfig): PageConfig {
  return {
    dataDiskSizeMiB: config.dataDiskSizeMiB,
    cpus: config.cpus,
    memoryMiB: config.memoryMiB,
    network: {
      mode: config.network.mode,
      servers: [...config.network.servers],
      routes: { ...config.network.routes },
      doh: config.network.doh,
    },
  };
}

/** wisp 只接受 WebSocket 地址；`https://` 之类会明确报错，不静默丢弃。 */
function isWispUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ws:" || url.protocol === "wss:";
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** 路由表的稳定比较键（键排序后拼接，避免对象属性顺序影响"是否需要重启"）。 */
function routesKey(routes: Record<string, string>): string {
  return Object.entries(routes)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([host, base]) => `${host}\u0001${base}`)
    .join("\u0000");
}

/**
 * 把一段（可能来自 iframe/plugin 的）配置合并到 base 上。
 *
 * iframe 里传来的对象可能带原型、未知键或错误类型；直接展开会把 `cpus: "4"` 这种值带进
 * 启动参数。这里逐键校验，非法值逐条 warning 后忽略。
 */
function mergePageConfig(
  base: PageConfig,
  patch: unknown,
): { config: PageConfig; warnings: string[] } {
  const warnings: string[] = [];
  const config = clonePageConfig(base);
  if (patch === undefined || patch === null) return { config, warnings };
  if (typeof patch !== "object" || Array.isArray(patch)) {
    warnings.push("配置必须是一个对象；这次写入已忽略");
    return { config, warnings };
  }
  const input = patch as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== "dataDiskSizeMiB" && key !== "cpus" && key !== "memoryMiB" && key !== "network") {
      warnings.push(`未知配置项 ${key}，已忽略`);
    }
  }

  if (input.dataDiskSizeMiB !== undefined) {
    const value = input.dataDiskSizeMiB;
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= MIN_DATA_DISK_MIB &&
      value <= MAX_DATA_DISK_MIB
    ) {
      config.dataDiskSizeMiB = value;
    } else {
      warnings.push(
        `dataDiskSizeMiB 必须是 ${String(MIN_DATA_DISK_MIB)}–${String(MAX_DATA_DISK_MIB)} 的整数（内核模板下限 4 GiB），收到 ${String(value)}，已忽略`,
      );
    }
  }

  if (input.cpus !== undefined) {
    const value = input.cpus;
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= MIN_CPUS &&
      value <= MAX_CPUS
    ) {
      config.cpus = value;
    } else {
      warnings.push(
        `cpus 必须是 ${String(MIN_CPUS)}–${String(MAX_CPUS)} 的整数，收到 ${String(value)}，已忽略`,
      );
    }
  }

  if (input.memoryMiB !== undefined) {
    const value = input.memoryMiB;
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= MIN_MEMORY_MIB &&
      value <= MAX_MEMORY_MIB
    ) {
      config.memoryMiB = value;
    } else {
      warnings.push(
        `memoryMiB 必须是 ${String(MIN_MEMORY_MIB)}–${String(MAX_MEMORY_MIB)} 的整数，收到 ${String(value)}，已忽略`,
      );
    }
  }

  if (input.network !== undefined) {
    const network = input.network;
    if (network === null || typeof network !== "object" || Array.isArray(network)) {
      warnings.push("network 必须是一个对象，已忽略");
    } else {
      const networkInput = network as Record<string, unknown>;
      for (const key of Object.keys(networkInput)) {
        if (key !== "mode" && key !== "servers" && key !== "routes" && key !== "doh") {
          warnings.push(`未知网络配置项 network.${key}，已忽略`);
        }
      }
      if (networkInput.mode !== undefined) {
        const mode = networkInput.mode;
        if (mode === "off" || mode === "wisp") config.network.mode = mode;
        else warnings.push(`network.mode 只能是 "off" 或 "wisp"，收到 ${String(mode)}，已忽略`);
      }
      if (networkInput.servers !== undefined) {
        const servers = networkInput.servers;
        if (!Array.isArray(servers)) {
          warnings.push("network.servers 必须是字符串数组，已忽略");
        } else {
          const urls: string[] = [];
          for (const item of servers) {
            if (typeof item !== "string" || item.trim() === "") continue;
            const url = item.trim();
            if (!isWispUrl(url)) {
              warnings.push(`wisp 服务器 ${url} 不是 ws:// 或 wss:// 地址，已忽略`);
              continue;
            }
            if (!urls.includes(url)) urls.push(url);
          }
          const dropped = servers.length - urls.length;
          if (dropped > 0 && urls.length > 0) {
            warnings.push(`network.servers 有 ${String(dropped)} 项为空/非法/重复，已忽略`);
          }
          if (urls.length > MAX_WISP_SERVERS) {
            warnings.push(`最多保存 ${String(MAX_WISP_SERVERS)} 个 wisp 服务器，多的已忽略`);
          }
          config.network.servers = urls.slice(0, MAX_WISP_SERVERS);
        }
      }
      if (networkInput.routes !== undefined) {
        const routes = networkInput.routes;
        if (routes === null || typeof routes !== "object" || Array.isArray(routes)) {
          warnings.push("network.routes 必须是 { host: baseURL } 对象，已忽略");
        } else {
          const parsed: Record<string, string> = {};
          let dropped = 0;
          for (const [host, base] of Object.entries(routes as Record<string, unknown>)) {
            const name = host.trim().toLowerCase();
            if (name === "" || typeof base !== "string" || !isHttpUrl(base.trim())) {
              dropped += 1;
              continue;
            }
            parsed[name] = base.trim();
          }
          if (dropped > 0) {
            warnings.push(`network.routes 有 ${String(dropped)} 项 host/baseURL 非法，已忽略`);
          }
          config.network.routes = parsed;
        }
      }
      if (networkInput.doh !== undefined) {
        const doh = networkInput.doh;
        if (doh === "auto" || doh === "off") {
          config.network.doh = doh;
        } else if (typeof doh === "string" && isHttpUrl(doh.trim())) {
          config.network.doh = doh.trim();
        } else {
          warnings.push(
            `network.doh 只能是 "auto"、"off" 或 http(s) 地址，收到 ${String(doh)}，已忽略`,
          );
        }
      }
    }
  }

  if (config.network.mode === "wisp" && config.network.servers.length === 0) {
    warnings.push("wisp 模式还没有服务器地址：网络不会生效（applied=false）");
  }

  return { config, warnings };
}

/**
 * v1 → v2 迁移：只搬运仍然有意义的字段。
 *
 * `network.whitelist` 丢弃；数据盘配置低于模板 4 GiB 的按默认 4 GiB 处理；
 * 网络 mode 保留，但没有服务器地址时不会假装生效。
 */
function migratePageConfig(
  base: PageConfig,
  legacy: unknown,
): { config: PageConfig; warnings: string[] } {
  if (legacy === null || typeof legacy !== "object" || Array.isArray(legacy)) {
    return { config: clonePageConfig(base), warnings: ["v1 配置不是对象，已回退默认值"] };
  }
  const input = legacy as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if (typeof input.cpus === "number") patch.cpus = input.cpus;
  if (typeof input.dataDiskSizeMiB === "number" && input.dataDiskSizeMiB >= MIN_DATA_DISK_MIB) {
    patch.dataDiskSizeMiB = input.dataDiskSizeMiB;
  }
  const legacyNetwork = input.network;
  if (
    legacyNetwork !== null &&
    typeof legacyNetwork === "object" &&
    !Array.isArray(legacyNetwork)
  ) {
    const mode = (legacyNetwork as Record<string, unknown>).mode;
    if (mode === "off" || mode === "wisp") patch.network = { mode };
  }
  const merged = mergePageConfig(base, patch);
  const warnings = [...merged.warnings];
  if (typeof input.dataDiskSizeMiB === "number" && input.dataDiskSizeMiB < MIN_DATA_DISK_MIB) {
    warnings.push(
      `v1 配置的数据盘 ${String(input.dataDiskSizeMiB)} MiB 低于内核模板的 4 GiB，已按 4 GiB 处理`,
    );
  }
  warnings.push("已从 v1 配置迁移；保存设置后会写入 v2 格式");
  return merged;
}

/** 读持久化配置；localStorage 不可用时明确说出来，不假装保存成功。 */
function loadPageConfig(): { config: PageConfig; warnings: string[]; persisted: boolean } {
  const defaults = defaultPageConfig();
  let raw: string | null = null;
  let legacy: string | null = null;
  try {
    raw = localStorage.getItem(PAGE_CONFIG_KEY);
    legacy = raw === null ? localStorage.getItem(LEGACY_PAGE_CONFIG_KEY) : null;
  } catch {
    return {
      config: defaults,
      warnings: ["浏览器禁用了 localStorage：配置只在本次页面存活，刷新即失"],
      persisted: false,
    };
  }
  if (raw === null) {
    if (legacy === null) return { config: defaults, warnings: [], persisted: false };
    try {
      const migrated = migratePageConfig(defaults, JSON.parse(legacy));
      return { config: migrated.config, warnings: migrated.warnings, persisted: true };
    } catch (error) {
      return {
        config: defaults,
        warnings: [`v1 配置读取失败（${errorText(error)}），已回退默认值`],
        persisted: false,
      };
    }
  }
  try {
    const merged = mergePageConfig(defaults, JSON.parse(raw));
    return { config: merged.config, warnings: merged.warnings, persisted: true };
  } catch (error) {
    return {
      config: defaults,
      warnings: [`配置读取失败（${errorText(error)}），已回退默认值`],
      persisted: false,
    };
  }
}

/** 写持久化配置；返回是否真的写进去了。成功后删除 v1 键，迁移只发生一次。 */
function savePageConfig(config: PageConfig): boolean {
  try {
    localStorage.setItem(PAGE_CONFIG_KEY, JSON.stringify(config));
    localStorage.removeItem(LEGACY_PAGE_CONFIG_KEY);
    return true;
  } catch {
    return false;
  }
}

/** 数据盘重置的会话标记：控制面写入，下一次启动、创建 Worker 之前消费。 */
const DATA_RESET_KEY = "dshweb-data-reset";

/** 消费"重置数据盘"标记：true 表示这次启动必须先清持久数据。 */
function takeDataResetRequest(): boolean {
  try {
    if (sessionStorage.getItem(DATA_RESET_KEY) !== "1") return false;
    sessionStorage.removeItem(DATA_RESET_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * bridge 控制面支持的操作。
 *
 * 表里每一项都必须有真实实现；做不了的能力（例如非持久盘导出）返回带原因的
 * 错误，不能静默成功 —— 设置页要能把原因原样显示给用户。
 */
const CONTROL_OPS = [
  "status",
  "metrics",
  "previewTargets",
  "exportDataDisk",
  "importDataDisk",
  "clearData",
  "config.get",
  "config.set",
  "restart",
  "network.probe",
  "fs.list",
  "fs.stat",
  "fs.read",
  "fs.write",
  "fs.mkdir",
  "fs.rename",
  "fs.remove",
  "fs.copy",
  "fs.move",
] as const;
type ControlOp = (typeof CONTROL_OPS)[number];

/**
 * `control("previewTargets")` 的目标形状：页面壳只能确定 DSH 自己的端口，
 * guest 里的监听端口没有发现接口，由用户手工输入。
 */
interface PreviewTarget {
  readonly port: number;
  readonly path?: string;
  readonly label?: string;
  readonly kind?: "runtime" | "guest";
  readonly detail?: string;
}

/** `control("previewTargets")` 的返回值。 */
interface PreviewTargetsResult {
  readonly targets: readonly PreviewTarget[];
}

// 文件面板（`fs.*`）
//
// 语义与 capd 的端点一一对应（`readdir`、`stat`、`read-range`、`write`…）；页面只做
// 参数校验、路径保护与错误翻译，二进制内容走 structured clone（Uint8Array）。

/** 文件系统条目的类型（capd 只有 file/directory/symlink 三种真类型）。 */
type FsEntryKind = "file" | "directory" | "symlink" | "other";

/** 一次 stat 的稳定视图；`version` 是保存时的冲突检测令牌。 */
interface FsStat {
  readonly path: string;
  readonly kind: FsEntryKind;
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
  /** `ino:mtimeNs:size` —— 只在同一次会话内比较，不跨机器持久化。 */
  readonly version: string;
}

interface FsListResult {
  readonly path: string;
  /**
   * 一次 readdir + 一次 statv 合并出来的条目。
   *
   * `kind` 是**解引用后**的类型（符号链接指向目录时是 directory），`link` 保留 readdir 的
   * 符号链接标记；`size`/`mtimeMs` 在 statv 失败（并发删除、坏链接）时是 null，不伪造 0。
   */
  readonly entries: readonly {
    readonly name: string;
    readonly kind: FsEntryKind;
    readonly link: boolean;
    readonly size: number | null;
    readonly mtimeMs: number | null;
  }[];
}

interface FsReadResult {
  readonly path: string;
  readonly stat: FsStat;
  readonly data: Uint8Array;
  /** 这次读的起点；分块下载用它算下一块的 offset。 */
  readonly offset: number;
}

/** `fs.copy` / `fs.move` 的结果：复制了多少文件/字节，以及移动走的是 rename 还是 copy。 */
interface FsTransferResult {
  readonly files: number;
  readonly bytes: number;
  readonly mode?: "rename" | "copy";
}

type FsWriteResult =
  | { readonly status: "ok"; readonly stat: FsStat }
  | { readonly status: "conflict"; readonly stat: FsStat | null };

/** `control("exportDataDisk")`：kwsparse 字节 + 建议文件名；`download:true` 时页面还会触发下载。 */
interface DataDiskExport {
  bytes: Uint8Array;
  sizeBytes: number;
  filename: string;
}

/** `control("importDataDisk")`：写入的块数与字节数；成功后页面自动重载。 */
interface DataDiskImport {
  blocks: number;
  sizeBytes: number;
}

/** `control("clearData")`：不是立即删除 —— 写会话标记并重载，由下一次页面启动执行。 */
interface DataDiskClear {
  scheduled: true;
  url: string;
}

/** `control("config.get")` 的返回值。 */
interface ConfigReadResult {
  config: PageConfig;
  defaults: PageConfig;
  /** 配置是否真的写进了 localStorage（false 时只在本次页面存活）。 */
  persisted: boolean;
  /** 已保存、但要重启后才生效的键。 */
  restartRequired: string[];
  /** 读取/写入时被忽略的内容。 */
  warnings: string[];
}

/** `control("config.set")` 的返回值。 */
interface ConfigWriteResult extends ConfigReadResult {
  /** 这次真正改掉的顶层键（没有变化时为空数组）。 */
  changed: string[];
}

/** `control("restart")`：不是立即导航 —— 500 ms 后重载页面，保留数据盘。 */
interface RestartResult {
  scheduled: true;
  url: string;
}

/** `control("network.probe")` 的单个 wisp 服务器探测结果（浏览器侧真实 WebSocket 握手）。 */
interface NetworkProbeResult {
  server: string;
  ok: boolean;
  /** 从发起到 open/error 的毫秒数。 */
  ms: number;
  error: string | null;
}

interface NetworkProbeSummary {
  results: NetworkProbeResult[];
}

/**
 * 从页面发起一次真实 WebSocket 握手，判断 wisp 地址是否可达。
 * 只验证"能连上、协议是 WS"：连上后立刻关闭，不发送 wisp 协议帧，所以不代表
 * 内核一定能经它出网（还需要 DNS/TCP 转发），面板文案要如实说这一点。
 */
function probeWispServer(server: string, timeoutMs = 5000): Promise<NetworkProbeResult> {
  return new Promise<NetworkProbeResult>((resolve) => {
    const started = performance.now();
    let socket: WebSocket | null = null;
    let settled = false;
    let timer = 0;
    const finish = (ok: boolean, error: string | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // 已经关了。
      }
      resolve({ server, ok, ms: Math.round(performance.now() - started), error });
    };
    try {
      socket = new WebSocket(server);
    } catch (error) {
      resolve({ server, ok: false, ms: 0, error: errorText(error) });
      return;
    }
    timer = window.setTimeout(
      () =>
        finish(false, `WebSocket handshake did not complete within ${String(timeoutMs / 1000)} s`),
      timeoutMs,
    );
    socket.onopen = () => finish(true, null);
    socket.onerror = () =>
      finish(false, "WebSocket handshake failed (server unreachable or rejected)");
    socket.onclose = (event) => {
      // open 之后我们主动 close() 也会走到这里；settled 已挡住。
      finish(false, `WebSocket closed before the handshake (code ${String(event.code)})`);
    };
  });
}

/**
 * `control("status")` 的快照。
 *
 * 字段只增不减：e2e 与设置页按名字取。凡是"还没有/做不到"的值一律给 null/false
 * 并写明原因；不要把 URL 原文放进快照。
 */
interface MachineStatus {
  /** boot：启动中；live：界面已就绪；failed：启动或运行期失败。 */
  phase: "boot" | "live" | "failed";
  /** 页面壳版本（构建期可注入，本地 dev 为 "dev"）。 */
  version: string;
  /** 快照时间戳（Date.now()）。 */
  timestamp: number;
  /** 页面脚本开始执行的时间戳；与 timestamp 相减即运行时长。 */
  startedAt: number;
  /** 从页面脚本开始到现在的毫秒数（performance.now 差分）。 */
  uptimeMs: number;
  /** 当前失败原因（启动或运行期）；正常为 null。 */
  failure: string | null;
  vm: {
    state: "cold" | "booting" | "running" | "failed";
    ready: boolean;
    /** 机器就绪的时间戳。 */
    startedAt: number | null;
    /** 从发 start 到 capability server 就绪的毫秒数（VM Worker 侧测量）。 */
    startMs: number | null;
    /** 启动路径：目前只有 cold boot。 */
    path: "boot" | null;
    /** guest 里 capability server 的端口。 */
    capabilityPort: number | null;
    /** capd TCP 桥数据面的 vsock 端口（null = 启动器没给 dataPort）。 */
    tcpDataPort: number | null;
    cpus: number;
    memoryMiB: number;
  };
  dataDisk: {
    /** 页面申请到的 Web Lock 租约：snapshot 表示另一个标签页持有持久盘。 */
    mode: "persistent" | "snapshot" | null;
    /** 实际是否持久化（降级/被占用时为 false）。 */
    persistent: boolean;
    /** 数据盘**实际**大小（MiB）：受内核模板下限约束，可能大于 config.dataDiskSizeMiB。 */
    sizeMiB: number;
    /** unkernel 的盘身份（格式/版本标记）。 */
    identity: string | null;
    /** 不是持久盘时的真实原因。 */
    notice: string | null;
    /** 是否拿到 navigator.storage.persist()（null = 尚未申请）。 */
    storagePersisted: boolean | null;
  };
  dsh: {
    state: "pending" | "ready" | "failed";
    workerReady: boolean;
    /** DSH Worker 就绪的时间戳。 */
    readyAt: number | null;
    /** 从创建 DSH Worker 到就绪的毫秒数（DSH 启动耗时）。 */
    bootMs: number | null;
    /**
     * guest 里 DSH 进程的 pid（`ps` 可见、可 kill）。
     * 页面还没拿到 spawn 回执或 DSH 已退出时为 null。
     */
    pid: number | null;
    /** 运行形态：当前是 worker。 */
    runtime: "worker" | "process";
    /** DSH webserver 的 authority（cookie 按它签）。 */
    authority: string;
    /** DSH webserver 的实际端口（运行时端口表分配的合成端口；未就绪时 null）。 */
    port: number | null;
    /** DSH Worker 启动失败原因。 */
    failure: string | null;
  };
  /** 本次启动**实际使用**的网络配置（只来自保存的配置）。 */
  network: {
    mode: "off" | "wisp";
    servers: string[];
    /** 本次启动使用的明文 HTTP 路由表（host → baseURL）；空对象 = 未启用。 */
    routes: Record<string, string>;
    doh: "auto" | "off" | string;
    /** 网卡是否真的接在正在运行的 VM 上（有 wisp 服务器或 HTTP 路由）。 */
    applied: boolean;
    /** 配置来源：启动参数只来自保存的配置。 */
    source: "config" | "url";
  };
  /** 启动耗时分解；各值都是"从页面脚本开始"或"阶段自身耗时"的毫秒数。 */
  boot: {
    /** 当前/最后一条进度阶段名。 */
    currentPhase: string | null;
    /** 已完成阶段的时间线（atMs 相对页面脚本开始）。 */
    phases: { phase: string; detail: string | null; atMs: number }[];
    /** 重置（清理）持久数据的耗时。 */
    freshMs: number | null;
    /** 页面取运行时资产（树 + Node 库）的耗时。 */
    assetsMs: number | null;
    /** 从页面脚本开始到机器就绪的毫秒数。 */
    machineReadyMs: number | null;
    /** 从页面脚本开始到 DSH Worker 就绪的毫秒数。 */
    dshReadyMs: number | null;
    /** 从页面脚本开始到 iframe live 的毫秒数。 */
    liveMs: number | null;
  };
  /** 当前生效的页面配置。 */
  config: PageConfig;
  /** 已保存、重启后才生效的配置键（例如改了数据盘大小）。 */
  restartRequired: string[];
  page: {
    crossOriginIsolated: boolean;
    debug: boolean;
    serviceWorker: boolean;
  };
}

/**
 * 启动过程的观测状态：`createUi` 与主流程就地更新，`control("status")` 只读。
 * 必须留在页面侧：跨线程查询会把"看一眼状态"变成一次异步往返。
 */
interface BootState {
  phase: "boot" | "live" | "failed";
  startedAt: number;
  /** performance.now() 基准：所有 atMs 都相对它。 */
  t0: number;
  failure: string | null;
  debug: boolean;
  progress: { phase: string; detail: string | null; atMs: number }[];
  freshMs: number | null;
  assetsMs: number | null;
  serviceWorker: boolean;
  machineReadyMs: number | null;
  vmStartedAt: number | null;
  vmStartMs: number | null;
  vmPath: "boot" | null;
  /** DSH Worker 创建时的 elapsed 值（算 bootMs 用）。 */
  dshCreatedAtMs: number | null;
  dshReadyAt: number | null;
  dshReadyMs: number | null;
  dshBootMs: number | null;
  dshState: "pending" | "ready" | "failed";
  dshFailure: string | null;
  storagePersisted: boolean | null;
  liveMs: number | null;
}

/** 把 VM Worker 的原始 detail 变成一行能读的补充信息（端口从 ":1234" 变成 "端口 1234"）。 */
function formatProgressDetail(detail: string | undefined): string {
  if (detail === undefined || detail === "") return "";
  if (detail.startsWith(":")) return `端口 ${detail.slice(1)}`;
  return detail;
}

function createUi(state: BootState): {
  setProgress(progress: StartProgress): void;
  fail(message: string): void;
  /** DSH 前端自己的 boot page 已经挂上：让 iframe 接管（`live` 仍等 load 事件）。 */
  reveal(): void;
  ready(): void;
} {
  const hint = document.getElementById("phase");
  const detail = document.getElementById("detail");
  const spinner = document.getElementById("spinner");
  const error = document.getElementById("error");
  const elapsed = (): number => Math.round(performance.now() - state.t0);
  /** 已经走到的阶段下标；只用来保证提示与弧长不回退（重复/乱序的进度不倒退）。 */
  let phaseIndex = -1;
  return {
    setProgress(progress) {
      state.progress.push({
        phase: progress.phase,
        detail: progress.detail ?? null,
        atMs: elapsed(),
      });
      const index = PHASES.indexOf(progress.phase);
      // 重复或乱序的已知阶段只记录，不把已经显示的提示/弧长退回去。
      if (index >= 0 && index < phaseIndex) return;
      if (index >= 0) phaseIndex = index;
      if (hint !== null) hint.textContent = PHASE_HINTS[progress.phase] ?? progress.phase;
      if (detail !== null) detail.textContent = formatProgressDetail(progress.detail);
      if (spinner !== null && phaseIndex >= 0) {
        // 72° 起步，全部阶段完成时 288°；phaseIndex 单调，所以弧长只增不减。
        const ratio = (phaseIndex + 1) / PHASES.length;
        spinner.style.setProperty("--dsh-boot-arc", `${Math.round(72 + ratio * 216)}deg`);
      }
    },
    fail(message) {
      // 运行期失败也必须把已经揭开的 iframe 收回去，否则用户只看到一张冻住的界面，
      // 真实退出码和日志尾部藏在启动屏后面。
      state.phase = "failed";
      state.failure = message;
      document.body.classList.remove("live", "revealing");
      document.body.classList.add("failed");
      if (error !== null) {
        error.hidden = false;
        error.textContent = message;
        // 长日志在 failure 区内部滚动，打开时从第一行开始读。
        error.parentElement?.scrollTo?.({ top: 0 });
      }
    },
    reveal() {
      // 只切显示层，不改 phase：真正的 `live` 仍由 iframe 的 load 事件给，
      // e2e/状态快照里 `live` 的含义不变。
      if (state.phase !== "boot") return;
      document.body.classList.add("revealing");
    },
    ready() {
      state.phase = "live";
      state.liveMs = elapsed();
      document.body.classList.add("revealing", "live");
    },
  };
}

type NoticeKind = "info" | "warn" | "error";

/** 页面顶部的一条可关闭提示；只用于"数据是否保留"这类必须说清的事实。 */
function showNotice(message: string, kind: NoticeKind = "info"): void {
  const root = document.getElementById("notices");
  if (root === null) return;
  const item = document.createElement("div");
  item.className = `notice notice--${kind}`;
  const text = document.createElement("span");
  text.className = "notice__text";
  text.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "notice__close";
  close.setAttribute("aria-label", "关闭提示");
  close.textContent = "×";
  close.addEventListener("click", () => item.remove(), { once: true });
  item.append(text, close);
  root.append(item);
}

interface DataDiskLease {
  readonly mode: "persistent" | "snapshot";
  release(): void;
}

/**
 * 单主标签：用 Web Locks 保证同一时刻只有一个页面写 `dshweb-data`。
 * Web Locks 直接提供"持有到页面关闭为止"的语义，不需要自己处理心跳与竞态；
 * 没有 Web Locks 的浏览器退到临时数据盘，不能让两个标签页同时写同一块盘。
 */
async function claimDataDisk(): Promise<DataDiskLease> {
  if (navigator.locks?.request === undefined) {
    showNotice(
      "这个浏览器不支持 Web Locks；为避免两个标签页同时写坏数据盘，本页使用临时数据盘。",
      "warn",
    );
    return { mode: "snapshot", release: () => {} };
  }

  let settle!: (acquired: boolean) => void;
  const acquired = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  let releaseHold!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let settled = false;

  void navigator.locks
    .request(DATA_DISK_LOCK, { ifAvailable: true }, async (lock) => {
      if (settled) return;
      if (lock === null) {
        settled = true;
        settle(false);
        return;
      }
      settled = true;
      settle(true);
      await held;
    })
    .catch(() => {
      if (!settled) {
        settled = true;
        settle(false);
      }
    });

  const owner = await acquired;
  return {
    mode: owner ? "persistent" : "snapshot",
    release: () => releaseHold(),
  };
}

/** 自动重载的防环标记：同一个新版本最多让页面自己重载一次（窗口内不重复）。 */
const SW_RELOAD_GUARD_KEY = "dshweb-sw-reloaded-at";
/** 两次"为更新重载"之间至少隔这么久 —— 正常一次就够，这个窗口只防死循环。 */
const SW_RELOAD_GUARD_MS = 10_000;
/** 等新 worker 接手的窗口。新版在 install 里就 `skipWaiting()`，正常是毫秒级。 */
const SW_UPDATE_WAIT_MS = 3_000;

/** `installServiceWorker` 的结果：正常就绪，还是"页面正在为更新的 SW 重载"。 */
type ServiceWorkerState = "ready" | "reloading";

/** 这个页面是否已经为"新 SW 接手"重载过一次（窗口内算同一次）。 */
function claimServiceWorkerReload(): boolean {
  let previous = 0;
  try {
    previous = Number(globalThis.sessionStorage?.getItem(SW_RELOAD_GUARD_KEY) ?? "0");
  } catch {
    // 隐私模式/被禁用：没有守卫也必须能更新，按"没重载过"处理。
  }
  const now = Date.now();
  if (Number.isFinite(previous) && now - previous < SW_RELOAD_GUARD_MS) return false;
  try {
    globalThis.sessionStorage?.setItem(SW_RELOAD_GUARD_KEY, String(now));
  } catch {
    // 同上。
  }
  return true;
}

/**
 * 主动查一次 SW 更新，返回"是否有一个**新的** worker 已经激活（接手本页）"。
 *
 * 为什么不能只靠浏览器：它自己的更新检查按 24 h 节流，软刷新可能一整晚都拿不到新 SW ——
 * 这就是"必须硬刷新"的由来。这里 `registration.update()` 直接查。
 *
 * **没有更新时必须零等待**（`registration.installing/waiting` 都是空的就立刻返回）：
 * 每次启动都白等几秒是不能接受的。只有确实装上了新版才值得等它激活 —— 新版在 install 里
 * `skipWaiting()`，这段时间通常是毫秒级。
 */
async function refreshServiceWorker(registration: ServiceWorkerRegistration): Promise<boolean> {
  // 首次安装时 controller 还是 null：这一拍的 control 变化不是"被替换"，交给下面的
  // `waitForControllerChange` 处理，别把它当成更新。
  if (navigator.serviceWorker.controller === null) return false;
  let incoming: ServiceWorker | null;
  try {
    await registration.update();
    incoming = registration.installing ?? registration.waiting;
  } catch {
    // 离线/被策略拦：当作没有更新。不要为了查更新把启动拖住。
    return false;
  }
  if (incoming === null) return false;
  console.warn(
    `[dshweb] service worker check: a new worker is ${incoming.state}, waiting for it to take over`,
  );
  if (incoming.state === "activated") return true;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(incoming?.state === "activated"), SW_UPDATE_WAIT_MS);
    incoming?.addEventListener("statechange", () => {
      const state = incoming?.state;
      if (state !== "activated" && state !== "redundant") return;
      clearTimeout(timer);
      resolve(state === "activated");
    });
  });
}

/**
 * 注册 SW、主动查一次更新，并把"新 SW 已接手"收口成**页面重载一次**。
 *
 * 为什么必须重载：SW 与应用是同一份协议的**两半**（预览 relay 的帧、`/plugins/**` 代取、
 * `/proxy/<port>` 路由两边各写一份）。`sw.ts` 在 install 里 `skipWaiting()`，新版会立刻
 * activate + `clients.claim()` —— 结果是**页面里已经加载的模块还是旧的，SW 已经是新的**。
 * 所以一旦发现接手就重载一次：此时 VM 还没起，代价只是多一次页面加载，不打断任何机器。
 *
 * 运行期（已经 live 之后）被换掉**不重载**：那等于凭空重启一台正在跑的 VM；只提示一句，
 * 下一次刷新会自动走完这条路。
 */
async function installServiceWorker(): Promise<ServiceWorkerState> {
  if (!("serviceWorker" in navigator))
    throw new Error("Service Worker is unavailable in this browser");
  // dev 下 Vite 只转译源码路径（`/sw.ts`）；生产构建产出 `/sw.js`。
  // SW 源码放在包根，这样它的默认 scope 才能到 `/`（放 src/ 里最大只到 /src/）。
  const url = import.meta.env.DEV ? "/sw.ts" : "/sw.js";
  const registration = await navigator.serviceWorker.register(url, {
    type: "module",
    scope: "/",
    // module SW 的 import 默认按 "imports" 走 HTTP 缓存：只改 sw 的依赖会拿旧模块，
    // 表现为"代码改了、行为没变"。要更新就必须连 import 一起重新校验。
    updateViaCache: "none",
  });
  await navigator.serviceWorker.ready;
  // 运行期被换掉（浏览器自己查到更新、或另一个标签装上了新版）：**不重载** —— 那等于凭空
  // 重启一台正在跑的 VM。只提示一句，下一次刷新会自动走完上面那条路。
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!document.body.classList.contains("live")) return;
    console.warn(
      "[dshweb] the service worker was updated while this page is running; " +
        "reload to run the matching app version",
    );
  });
  if (await refreshServiceWorker(registration)) {
    if (claimServiceWorkerReload()) {
      console.warn("[dshweb] a newer service worker took over; reloading the page to match it");
      location.reload();
      return "reloading";
    }
    console.warn(
      "[dshweb] a newer service worker took over twice in a row; continuing with the current one " +
        "(reload again if a preview request behaves oddly)",
    );
  } else if (navigator.serviceWorker.controller === null) {
    // 首次安装：claim 是异步的，等它一下；超时就按未受控继续（预览会退化成"问所有页面"）。
    await waitForControllerChange(4_000);
  }
  return "ready";
}

/** 等第一次 `controllerchange`（首次安装时 `clients.claim()` 会触发）。 */
async function waitForControllerChange(timeoutMs: number): Promise<void> {
  if (navigator.serviceWorker.controller !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

// 数据盘数据面（HUD 按钮与 bridge 控制面共用同一份实现）

/**
 * 导出 IndexedDB 里**已落盘**的数据盘块，编码成 unkernel 的 kwsparse 稀疏镜像。
 *
 * `write:false` + `onMismatch:"refuse"`：只读、绝不改盘；格式不匹配把真实原因抛给调用方。
 * 运行中导出可能漏掉页缓存里的最新写入（导出的是已提交的块），提示语里要说清。
 */
async function exportDataDiskImage(sizeMiB: number): Promise<DataDiskExport> {
  const { dataDiskStore, encodeKwsparse } = await import("unkernel/web");
  const sizeBytes = sizeMiB * 1024 * 1024;
  const { store, identity } = dataDiskStore(sizeBytes, DATA_DISK_SPEC);
  const index = await store.open(identity, { onMismatch: "refuse", write: false });
  if (index.mismatch !== undefined) throw new Error(`data disk format mismatch: ${index.mismatch}`);
  const blocks = await store.getBlocks([...index.keys]);
  const image = encodeKwsparse({ size: sizeBytes, blockSize: 4096, blocks });
  const filename = `dshweb-data.${new Date().toISOString().slice(0, 10)}.kwsparse`;
  return { bytes: image, sizeBytes, filename };
}

/**
 * 用 kwsparse 字节替换持久数据盘。
 *
 * 必须先导入、再**重启**：unkernel 要求导入时盘没有被挂载；页面导航后新页面的
 * VM Worker 才会从新盘启动。
 */
async function importDataDiskImage(bytes: Uint8Array, sizeMiB: number): Promise<DataDiskImport> {
  if (bytes.byteLength === 0) throw new Error("imported data disk image is empty");
  const { importDataDisk } = await import("unkernel/web");
  const result = await importDataDisk(bytes, { ...DATA_DISK_SPEC, size: sizeMiB * 1024 * 1024 });
  return { blocks: result.blocks, sizeBytes: result.size };
}

/** 触发浏览器下载；控制面（`download:true`）与 HUD 按钮共用。 */
function triggerDownload(bytes: Uint8Array, filename: string): void {
  // TS 的 BlobPart 不接受可能建在 SharedArrayBuffer 上的泛型 Uint8Array；
  // 这里的字节一定来自普通 ArrayBuffer（encodeKwsparse 的产物）。
  const url = URL.createObjectURL(
    new Blob([bytes as unknown as BlobPart], { type: "application/octet-stream" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 延迟导航：导入/清盘后给提示与 IndexedDB 事务一点时间再走。 */
function scheduleReload(url: string, delayMs: number): void {
  window.setTimeout(() => {
    location.href = url;
  }, delayMs);
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

/**
 * 把 iframe/插件传来的二进制载荷归一成 Uint8Array。
 *
 * 不用 `instanceof`：iframe 与本页面不是同一个 realm，跨 realm 的 Uint8Array /
 * Blob 会让 instanceof 判假。`ArrayBuffer.isView` 与能力探测都是按内部槽判断，
 * 跨 realm 也成立；类型不对就如实报错，不猜。
 */
async function toByteArray(payload: unknown): Promise<Uint8Array> {
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer as ArrayBuffer, payload.byteOffset, payload.byteLength);
  }
  if (isArrayBuffer(payload)) return new Uint8Array(payload);
  if (
    typeof payload === "object" &&
    payload !== null &&
    typeof (payload as { arrayBuffer?: unknown }).arrayBuffer === "function"
  ) {
    const buffer = await (payload as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer();
    return new Uint8Array(buffer);
  }
  throw new Error("importDataDisk payload must be a Uint8Array, ArrayBuffer, or Blob");
}

function mib(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MiB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 给 iframe 的同源桥

/**
 * 给 iframe 的同源控制面。
 *
 * DSH 页面走 `/proxy/<port>/` 同源 iframe：`fetch`/`WebSocket`/`EventSource` 都是浏览器
 * 原生行为（经 SW 反向代理），所以桥只剩控制面。
 */
interface PageBridge {
  /**
   * 控制面：机器状态、数据盘导出/导入/清盘、页面配置。
   *
   * 为什么也走这条桥：DSH 设置页/插件在 iframe 里，拿不到页面的 IndexedDB 与
   * Web Lock；`parent.__dshwebBridge.control(...)` 是同源下唯一不需要另开消息协议的通道。
   * 统一返回 Promise：导出/导入本身要读 IndexedDB，调用方不用区分同步/异步。
   * 返回值按 op 不同（见 CONTROL_OPS 上的类型），payload 在实现里逐项校验。
   */
  control(op: ControlOp, payload?: unknown): Promise<unknown>;
}

function installBridge(bridge: PageBridge): void {
  (window as unknown as { __dshwebBridge?: PageBridge }).__dshwebBridge = bridge;
}

/**
 * 页面 `fetch` 的 **guest 后端**：`/plugins/**` 等 SW 代取资源直接打到 guest 里的真
 * listener（真 `node:http` + capd TCP 桥）。
 *
 * SW 的 `viaPage` 只需要一个"fetch 一个绝对 URL"的形状，这里用 VM 的 `preview-fetch`
 * （真实 TCP → 原始 HTTP/1.1）实现：响应体按窗口流式回传，静态文件与 SSE 都不会被整块缓冲。
 */
interface PreviewFetchHost {
  openPreviewFetch(request: PreviewFetchRequest): MessagePort | Promise<MessagePort>;
}

function createGuestFetch(
  running: PreviewFetchHost,
  defaultHeaders: Record<string, string>,
  dshPortOf: () => number | null,
): {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  handleMessage(message: unknown): void;
  readonly pending: number;
} {
  let pending = 0;
  return {
    get pending(): number {
      return pending;
    },
    // 桥接口的对称面：guest 后端没有帧式请求，页面不需要喂消息。
    handleMessage(_message: unknown): void {},
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const request =
        input instanceof Request && init === undefined ? input : new Request(input, init);
      const url = new URL(request.url);
      // SW 的 `/plugins/**` 代取给的是**站点根 URL**（`/plugins/…`，端口是页面自己的），
      // 真正的资源在 DSH 的 guest 端口上：站点根 URL 必须显式映射到当前 DSH 端口。
      const isOwnOrigin = url.origin === location.origin;
      const dshPort = isOwnOrigin ? dshPortOf() : null;
      const port =
        dshPort ?? (url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port));
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(
          `guest fetch: cannot determine the guest port for ${url.pathname} (DSH not ready?)`,
        );
      }
      const headers: [string, string][] = [];
      request.headers.forEach((value, name) => headers.push([name, value]));
      // 页面级默认头（cookie/host）只在调用方没给时补；guest 后端的 host 由 VM 按端口写。
      for (const [name, value] of Object.entries(defaultHeaders)) {
        if (!headers.some(([key]) => key.toLowerCase() === name.toLowerCase()))
          headers.push([name, value]);
      }
      const method = request.method.toUpperCase();
      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : new Uint8Array(await request.arrayBuffer());
      const channel = await running.openPreviewFetch({
        port,
        method,
        path: `${url.pathname}${url.search}`,
        headers,
        ...(body === undefined ? {} : { body: body.buffer }),
      });
      pending += 1;
      /** 存活心跳（在 `head` 之后创建；`catch` 里要能清掉它）。 */
      let keepAlive: ReturnType<typeof setInterval> | null = null;
      const stopKeepAlive = (): void => {
        if (keepAlive === null) return;
        clearInterval(keepAlive);
        keepAlive = null;
      };
      try {
        const head = await new Promise<{
          status: number;
          statusText: string;
          headers: [string, string][];
        }>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`guest fetch: no response head within 180 s: ${url.pathname}`)),
            180_000,
          );
          channel.onmessage = (event: MessageEvent<PreviewFetchFrame>): void => {
            const frame = event.data;
            if (frame.t === "head") {
              clearTimeout(timer);
              resolve({
                status: frame.status,
                statusText: frame.statusText,
                headers: frame.headers.map(([name, value]) => [name, value] as [string, string]),
              });
              return;
            }
            if (frame.t === "error") {
              clearTimeout(timer);
              reject(new Error(frame.message));
            }
          };
        });
        let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
        /**
         * 存活心跳。VM 侧 5 min 收不到任何帧就按"消费者消失"收掉连接（回收连接池名额）：
         * `MessagePort` 对端关闭后 `postMessage` 是静默丢弃，VM 没有别的办法知道调用方还在。
         * 阈值留出后台标签页的定时器节流（隐藏页面里这个 15 s 会被压到 1 分钟一次）。
         */
        keepAlive = setInterval(() => {
          try {
            channel.postMessage({ t: "ping" });
          } catch {
            // 端口已经关了：`end`/`error`/`cancel` 会负责清掉这个定时器。
          }
        }, 15_000);
        const stream = new ReadableStream<Uint8Array>({
          start(next) {
            controller = next;
            // 要第一块（VM 按 more 放行，未整理的请求不会把整文件灌进内存）。
            channel.postMessage({ t: "more" });
          },
          pull() {
            channel.postMessage({ t: "more" });
          },
          cancel() {
            stopKeepAlive();
            channel.postMessage({ t: "cancel" });
            try {
              channel.close();
            } catch {
              // 已经关了。
            }
          },
        });
        channel.onmessage = (event: MessageEvent<PreviewFetchFrame>): void => {
          const frame = event.data;
          if (frame.t === "chunk") {
            try {
              controller?.enqueue(new Uint8Array(frame.data));
            } catch {
              // 流已取消。
            }
            return;
          }
          if (frame.t === "end") {
            stopKeepAlive();
            try {
              controller?.close();
            } catch {
              // 已关闭。
            }
            try {
              channel.close();
            } catch {
              // 已经关了。
            }
            return;
          }
          if (frame.t === "error") {
            stopKeepAlive();
            try {
              controller?.error(new Error(frame.message));
            } catch {
              // 已关闭。
            }
            try {
              channel.close();
            } catch {
              // 已经关了。
            }
          }
        };
        return new Response(stream, {
          status: head.status,
          statusText: head.statusText,
          headers: head.headers as HeadersInit,
        });
      } catch (error) {
        stopKeepAlive();
        try {
          channel.postMessage({ t: "cancel" });
          channel.close();
        } catch {
          // 已经关了。
        }
        throw error;
      } finally {
        pending = Math.max(0, pending - 1);
      }
    },
  };
}

async function main(): Promise<void> {
  const state: BootState = {
    phase: "boot",
    startedAt: Date.now(),
    t0: performance.now(),
    failure: null,
    debug: false,
    progress: [],
    freshMs: null,
    assetsMs: null,
    serviceWorker: false,
    machineReadyMs: null,
    vmStartedAt: null,
    vmStartMs: null,
    vmPath: null,
    dshCreatedAtMs: null,
    dshReadyAt: null,
    dshReadyMs: null,
    dshBootMs: null,
    dshState: "pending",
    dshFailure: null,
    storagePersisted: null,
    liveMs: null,
  };
  const elapsedMs = (): number => Math.round(performance.now() - state.t0);
  const ui = createUi(state);
  state.debug = false;

  ui.setProgress({ phase: "检查浏览器能力" });

  if (!crossOriginIsolated) {
    ui.fail(
      "Cross-origin isolation is not enabled, so the VM cannot start.\n" +
        "Required headers: Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.\n" +
        "`pnpm dev` sets them; the production static server must set them too.",
    );
    return;
  }

  // 页面级配置：数据盘大小/vCPU/内存/网络都是**下次启动**生效（启动参数在创建 VM 时固定）。
  const loadedConfig = loadPageConfig();
  let config = loadedConfig.config;
  let configPersisted = loadedConfig.persisted;
  const configReadWarnings = loadedConfig.warnings;
  let bootedConfig = clonePageConfig(config);
  if (configReadWarnings.length > 0)
    console.warn(`[dshweb] config warnings: ${configReadWarnings.join("; ")}`);

  // 数据盘重置是控制面动作（sessionStorage 标记），不是 URL 状态；只允许持锁的 owner
  // 在创建任何 Worker 之前执行：Worker 一旦打开数据盘，deleteDatabase 会被连接挡住。

  ui.setProgress({ phase: "注册 Service Worker" });
  if ((await installServiceWorker()) === "reloading") return;
  state.serviceWorker = true;

  // 单主标签：只有拿到锁的页面写持久数据盘；第二个页面使用内存盘，避免两边同时写。
  const lease = await claimDataDisk();
  const leaseMode = lease.mode;
  const persistentMode = lease.mode === "persistent";

  // 多标签：SharedWorker 只做端口交换机（它不能创建子 Worker），持锁的 owner 是唯一的
  // VM/DSH 宿主。第二个标签不启动第二套内存 VM，而是连到 owner。
  let multiTabHub: MultiTabHub | null = null;
  try {
    if (typeof SharedWorker === "function") multiTabHub = new MultiTabHub();
  } catch (error) {
    console.warn(`[dshweb] multi-tab broker unavailable: ${String(error)}`);
  }
  if (!persistentMode && multiTabHub !== null && navigator.locks?.request !== undefined) {
    await runFollowerTab(multiTabHub);
    return;
  }

  // owner 才消费重置标记；follower 不能清 owner 正在用的盘。
  const resetRequested = persistentMode ? takeDataResetRequest() : false;
  if (resetRequested) {
    ui.setProgress({ phase: "清理持久数据", detail: "重置数据盘" });
    const resetT0 = performance.now();
    const removed = await resetPersistentData();
    state.freshMs = Math.round(performance.now() - resetT0);
    console.log(`[dshweb] data disk reset: removed ${removed.join(", ") || "(nothing)"}`);
  }
  if (persistentMode && multiTabHub !== null) multiTabHub.registerOwner();

  // 本标签是 follower：复用 owner 的预览通道，不启动自己的 VM/DSH。
  async function runFollowerTab(hub: MultiTabHub): Promise<void> {
    ui.setProgress({ phase: "连接主机" });
    let info: MultiTabOwnerInfo | null = null;
    let peer: MessagePort | null = null;
    let built = false;
    let readyResolved = false;
    let failed = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const failFollower = (message: string): void => {
      if (failed) return;
      failed = true;
      ui.fail(message);
      if (!readyResolved) rejectReady(new Error(message));
    };

    const build = async (): Promise<void> => {
      if (built || failed || info === null || peer === null) return;
      built = true;
      try {
        const remote = new RemoteOwner(peer);
        const defaultHeaders = { ...info.defaultHeaders };
        const dshPort = info.dshPort;
        const pageFetch = createGuestFetch(remote, defaultHeaders, () => dshPort);
        const previewTabId = crypto.randomUUID();
        const previewRelay = installPreviewRelay({
          machine: remote,
          defaultHeaders,
          tabId: previewTabId,
          // SW 只把预览 HTTP 问 owner，本页永远见不到 `Set-Cookie`：会话必须向 owner 借，
          // 否则本页自己开的 WebSocket 不带 cookie，guest 直接 401（remote.mux 无限重连）。
          sessionCookie: (port) => remote.previewCookie(port),
        });
        const remoteControl = (op: ControlOp = "status", payload?: unknown): Promise<unknown> =>
          remote.control(op, payload);
        installBridge({ control: remoteControl });
        (globalThis as { __dshwebControl?: unknown }).__dshwebControl = remoteControl;
        window.addEventListener("pagehide", () => previewRelay.dispose(), { once: true });

        // SW 的 `/plugins/**` 代取：和 owner 一样把结果交回 Service Worker。
        navigator.serviceWorker?.addEventListener("message", (event) => {
          const data = event.data as { type?: string; url?: string; method?: string };
          const port = event.ports[0];
          if (data?.type !== "dshweb-fetch" || port === undefined) return;
          void (async () => {
            try {
              const fetched = await pageFetch.fetch(data.url ?? "/", {
                method: data.method ?? "GET",
              });
              const body = await fetched.arrayBuffer();
              const headers: [string, string][] = [...fetched.headers.entries()];
              port.postMessage({ status: fetched.status, headers, body }, [body]);
            } catch {
              port.postMessage({ status: 502, headers: [], body: new ArrayBuffer(0) });
            }
          })();
        });

        const frame = document.getElementById("vm");
        if (!(frame instanceof HTMLIFrameElement)) throw new Error("iframe container not found");
        frame.addEventListener(
          "load",
          () => {
            if (failed) return;
            const document_ = frame.contentDocument;
            if (document_ === null || document_.getElementById("root") === null) {
              const detail = document_?.body?.innerText?.trim() ?? "";
              failFollower(
                `preview page failed to load${detail === "" ? "" : `: ${detail.slice(0, 800)}`}`,
              );
              return;
            }
            const contentWindow = frame.contentWindow as
              (Window & { __dshwebControl?: unknown }) | null;
            if (contentWindow !== null) contentWindow.__dshwebControl = remoteControl;
            state.dshState = "ready";
            state.dshReadyAt = Date.now();
            state.dshReadyMs = elapsedMs();
            readyResolved = true;
            ui.ready();
            resolveReady();
          },
          { once: true },
        );
        frame.name = previewTabId;
        // iframe 属性名不会同步到已存在的 browsing context；`window.name` 必须直接写
        // contentWindow，否则 `/proxy-ws.js` 读到的 TAB 是空串，relay 会忽略它的 WS。
        if (frame.contentWindow !== null) frame.contentWindow.name = previewTabId;
        frame.src = info.previewPath;
        console.log(`[dshweb] follower connected to host: ${info.authority} (${info.previewPath})`);
      } catch (error) {
        failFollower(errorText(error));
      }
    };

    hub.onPeer((port) => {
      peer = port;
      void build();
    });
    hub.onOwnerReady((ownerInfo) => {
      info = ownerInfo;
      void build();
    });
    hub.onOwnerLost((reason) => {
      failFollower(
        `host tab closed or stopped responding (${reason}); close other tabs and reload to take over.`,
      );
    });
    hub.connectFollower();

    const timeout = window.setTimeout(() => {
      failFollower("no host tab found within 30 s (another tab may still be starting).");
    }, 30_000);
    try {
      await ready;
    } catch {
      // failFollower 已经把真实原因放到 UI。
    } finally {
      window.clearTimeout(timeout);
    }
  }

  // 启动参数只来自保存的配置；config.set 之后要重启页面才生效。
  const cpus = config.cpus;
  const memoryMiB = config.memoryMiB;
  const dataDiskMiB = config.dataDiskSizeMiB;

  // 网络配置只来自保存的配置。只有"wisp + 至少一个服务器"或"至少一条 HTTP 路由"
  // 才真的给 VM 装网卡。
  const bootNetwork: PageNetworkConfig = {
    mode: config.network.mode,
    servers: [...config.network.servers],
    routes: { ...config.network.routes },
    doh: config.network.doh,
  };
  const networkSource = "config" as const;
  const hasRoutes = Object.keys(bootNetwork.routes).length > 0;
  // VM 的网卡：有 wisp 服务器或有明文 HTTP 路由就装（只有路由时 guest 只出 HTTP:80）。
  const machineNetwork =
    (bootNetwork.mode === "wisp" && bootNetwork.servers.length > 0) || hasRoutes
      ? {
          mode: bootNetwork.mode,
          servers: bootNetwork.servers,
          ...(hasRoutes ? { routes: bootNetwork.routes } : {}),
          ...(bootNetwork.doh === "auto" ? {} : { doh: bootNetwork.doh }),
        }
      : undefined;
  // 宿主 Node 的 wisp transport：只认服务器；只有 routes 时它没有可用的 external，保持不动。
  const hostNetwork =
    bootNetwork.mode === "wisp" && bootNetwork.servers.length > 0
      ? {
          servers: bootNetwork.servers,
          ...(bootNetwork.doh === "auto" ? {} : { doh: bootNetwork.doh }),
        }
      : undefined;

  // 本次启动真正使用的**保存配置**快照；之后 config.set 改的值和它比，得出 restartRequired。
  bootedConfig = clonePageConfig(config);

  // 控制面可变的那部分运行时状态：机器/持久盘在启动中段才有，所以先占位，
  // 控制面闭包读的就是这些变量（status 在机器还没起来时也能给完整快照）。
  let machine: WorkerMachine | null = null;
  let actualPersistent = false;
  /** guest 里 DSH 进程的真实 pid（页面在 spawn 回执里拿到）。 */
  let dshPid: number | null = null;
  /** 页面 ↔ guest 的异步 capability 通道（文件面板用；Broker 的 page lane）。 */
  let pageCapability: PageCapability | null = null;
  /** DSH 前端 iframe（`xdg-open` 打开的请求要发给它）。 */
  let dshFrame: HTMLIFrameElement | null = null;

  /** 已保存、但要下次启动才生效的配置键。 */
  const restartRequiredKeys = (): string[] => {
    const keys: string[] = [];
    if (config.dataDiskSizeMiB !== bootedConfig.dataDiskSizeMiB) keys.push("dataDiskSizeMiB");
    if (config.cpus !== bootedConfig.cpus) keys.push("cpus");
    if (config.memoryMiB !== bootedConfig.memoryMiB) keys.push("memoryMiB");
    if (
      config.network.mode !== bootedConfig.network.mode ||
      config.network.servers.join("\u0000") !== bootedConfig.network.servers.join("\u0000") ||
      routesKey(config.network.routes) !== routesKey(bootedConfig.network.routes) ||
      config.network.doh !== bootedConfig.network.doh
    ) {
      keys.push("network");
    }
    return keys;
  };

  /** 数据盘实际大小：机器就绪后按 unkernel 报的尺寸（盘只增不减），否则按配置。 */
  const currentDataDiskSizeMiB = (): number => machine?.dataDiskSizeMiB ?? config.dataDiskSizeMiB;

  /**
   * `control("status")`：纯同步拼装，不跨线程查询。
   * 启动期也能用（phase=boot，失败后 phase=failed 且 failure 带真实原因）。
   */
  const buildStatus = (): MachineStatus => ({
    phase: state.phase,
    version: PAGE_VERSION,
    timestamp: Date.now(),
    startedAt: state.startedAt,
    uptimeMs: elapsedMs(),
    failure: state.failure,
    vm: {
      state: machine?.state ?? "cold",
      ready: machine?.capabilityPort !== undefined,
      startedAt: state.vmStartedAt,
      startMs: state.vmStartMs,
      path: state.vmPath,
      capabilityPort: machine?.capabilityPort ?? null,
      tcpDataPort: machine?.tcpDataPort ?? null,
      // 实际值优先（内核可能因分配失败/SMP 不可用回退），ready 前给请求值。
      cpus: machine?.cpus ?? cpus,
      memoryMiB: machine?.memoryMiB ?? memoryMiB,
    },
    dataDisk: {
      mode: leaseMode,
      persistent: actualPersistent,
      sizeMiB: currentDataDiskSizeMiB(),
      identity: machine?.dataDiskIdentity ?? null,
      notice: machine?.dataDiskNotice ?? null,
      storagePersisted: state.storagePersisted,
    },
    dsh: {
      state: state.dshState,
      workerReady: state.dshState === "ready",
      readyAt: state.dshReadyAt,
      bootMs: state.dshBootMs,
      // guest 里的真实进程号；还没拿到回执（或已退出）时如实为 null。
      pid: dshPid,
      runtime: "process",
      authority: dshAuthority,
      port: dshPort,
      failure: state.dshFailure,
    },
    network: {
      mode: bootNetwork.mode,
      servers: [...bootNetwork.servers],
      routes: { ...bootNetwork.routes },
      doh: bootNetwork.doh,
      applied: machine?.state === "running" && machineNetwork !== undefined,
      source: networkSource,
    },
    boot: {
      currentPhase: state.progress.at(-1)?.phase ?? null,
      phases: state.progress.map((entry) => ({ ...entry })),
      freshMs: state.freshMs,
      assetsMs: state.assetsMs,
      machineReadyMs: state.machineReadyMs,
      dshReadyMs: state.dshReadyMs,
      liveMs: state.liveMs,
    },
    config: clonePageConfig(config),
    restartRequired: restartRequiredKeys(),
    page: {
      crossOriginIsolated,
      debug: state.debug,
      serviceWorker: state.serviceWorker,
    },
  });

  /** `control("config.set")`：校验 → 合并 → 落 localStorage。非法值不落盘，逐条给 warning。 */
  const applyConfigPatch = (payload: unknown): ConfigWriteResult => {
    const merged = mergePageConfig(config, payload);
    const warnings = [...merged.warnings];
    const next = merged.config;
    const changed: string[] = [];
    if (next.dataDiskSizeMiB !== config.dataDiskSizeMiB) changed.push("dataDiskSizeMiB");
    if (next.cpus !== config.cpus) changed.push("cpus");
    if (next.memoryMiB !== config.memoryMiB) changed.push("memoryMiB");
    if (
      next.network.mode !== config.network.mode ||
      next.network.servers.join("\u0000") !== config.network.servers.join("\u0000") ||
      routesKey(next.network.routes) !== routesKey(config.network.routes) ||
      next.network.doh !== config.network.doh
    ) {
      changed.push("network");
    }
    if (changed.length > 0) {
      config = next;
      configPersisted = savePageConfig(config);
      if (!configPersisted)
        warnings.push("浏览器拒绝写入 localStorage：配置只在本次页面存活，刷新即失");
    }
    return {
      config: clonePageConfig(config),
      defaults: defaultPageConfig(),
      persisted: configPersisted,
      changed,
      restartRequired: restartRequiredKeys(),
      warnings,
    };
  };

  // 文件面板（`fs.*`）的实现：这一层不实现文件语义，全部转发给 capd。页面只做参数
  // 校验（iframe 里的插件是调用方，不能信）、挡掉内核伪文件系统与只读镜像树、翻译
  // errno，以及用"临时文件 + rename"做原子保存。

  /** 可编辑文件的上限（capd 单帧 8 MiB；2 MiB 留给 CodeMirror 与结构化克隆）。 */
  const FS_MAX_READ = 2 * 1024 * 1024;
  /** capd `read-range` 的单帧上限；分块下载/复制都用它当上界。 */
  const FS_MAX_RANGE = 8 * 1024 * 1024;
  /** 复制时的分块大小（1 MiB：16 次 vsock 往返/MiB，延迟与内存都够用）。 */
  const FS_COPY_CHUNK = 1024 * 1024;
  /** 递归深度上限：符号链接成环时不能无限递归。 */
  const FS_COPY_MAX_DEPTH = 64;
  /** 不浏览/不编辑的内核伪文件系统。 */
  const FS_BLOCKED: readonly string[] = ["/proc", "/sys", "/dev"];
  /** 9p 只读镜像树：读写都直接给明确原因，不让用户对着 EROFS 猜。 */
  const FS_READONLY: readonly string[] = ["/opt/dsh"];

  const pageCap = (): PageCapability => {
    if (pageCapability === null)
      throw new Error("file channel is not connected: the machine has not finished starting");
    return pageCapability;
  };

  const bytesText = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

  /** capd 的错误体是 `{code,message,path,syscall}`；没有体时退回状态码。 */
  const capErrorText = (response: PageCapabilityResponse): string => {
    const text = bytesText(response.body).trim();
    if (text !== "") {
      try {
        const parsed = JSON.parse(text) as { code?: unknown; message?: unknown; path?: unknown };
        const code =
          typeof parsed.code === "string" ? parsed.code : `HTTP ${String(response.status)}`;
        const message = typeof parsed.message === "string" ? parsed.message : text;
        const path = typeof parsed.path === "string" ? ` (${parsed.path})` : "";
        return `${code}: ${message}${path}`;
      } catch {
        return text;
      }
    }
    return `capability request failed: HTTP ${String(response.status)}`;
  };

  const capRequest = async (
    op: string,
    params: Record<string, unknown>,
    body?: Uint8Array,
  ): Promise<Uint8Array> => {
    const response = await pageCap().call(op, params, body);
    if (response.status >= 400) throw new Error(capErrorText(response));
    return response.body;
  };

  const capJson = async (
    op: string,
    params: Record<string, unknown>,
    body?: Uint8Array,
  ): Promise<unknown> => {
    const text = bytesText(await capRequest(op, params, body)).trim();
    if (text === "") return null;
    return JSON.parse(text) as unknown;
  };

  const payloadOf = (payload: unknown): Record<string, unknown> => {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("payload must be an object");
    }
    return payload as Record<string, unknown>;
  };

  const fsPathOf = (value: unknown, field = "path"): string => {
    if (typeof value !== "string" || value === "")
      throw new Error(`${field} must be a non-empty string`);
    if (value.includes("\u0000")) throw new Error(`${field} must not contain NUL`);
    const path = value.startsWith("/") ? value : `/${value}`;
    const parts: string[] = [];
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") throw new Error(`${field} must not contain "..": ${value}`);
      parts.push(part);
    }
    return `/${parts.join("/")}`;
  };

  const underAny = (path: string, roots: readonly string[]): boolean =>
    roots.some((root) => path === root || path.startsWith(`${root}/`));

  /** 非负整数参数（offset/length）；不合法直接报错，不做静默截断。 */
  const fsInteger = (value: unknown, field: string): number => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`${field} must be a non-negative integer`);
    }
    return value;
  };

  const guardReadPath = (path: string): string => {
    if (underAny(path, FS_BLOCKED)) {
      throw new Error(`${path} is a kernel pseudo filesystem and cannot be browsed or edited`);
    }
    return path;
  };

  const guardWritePath = (path: string): string => {
    guardReadPath(path);
    if (underAny(path, FS_READONLY)) {
      throw new Error(
        `${path} is inside the read-only /opt/dsh image tree (9p read-only) and cannot be modified`,
      );
    }
    return path;
  };

  /** 跨 realm 的二进制（iframe 传进来的 Uint8Array 不是本 realm 的实例）。 */
  const byteViewOf = (value: unknown): Uint8Array | null => {
    if (ArrayBuffer.isView(value)) {
      const view = value as ArrayBufferView;
      return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    }
    if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
      return new Uint8Array(value as ArrayBuffer);
    }
    return null;
  };

  const fsStatRaw = async (
    path: string,
    follow = true,
  ): Promise<Record<string, unknown> | null> => {
    try {
      const text = bytesText(await capRequest(follow ? "stat" : "lstat", { path })).trim();
      return JSON.parse(text) as Record<string, unknown>;
    } catch (error) {
      if (errorText(error).startsWith("ENOENT")) return null;
      throw error;
    }
  };

  const toFsStat = (path: string, raw: Record<string, unknown>): FsStat => {
    const num = (key: string): number => Number(raw[key] ?? 0);
    const kind: FsEntryKind =
      raw.directory === true
        ? "directory"
        : raw.symlink === true
          ? "symlink"
          : raw.file === true
            ? "file"
            : "other";
    return {
      path,
      kind,
      size: num("size"),
      mode: num("mode"),
      mtimeMs: num("mtimeMs"),
      // ino + mtimeNs + size：任何一次写入都会改变其中至少一项，够做保存冲突检测。
      version: `${String(raw.ino ?? "")}:${String(raw.mtimeNs ?? "")}:${String(raw.size ?? "")}`,
    };
  };

  /**
   * 列目录：readdir 拿名字/类型，再一次 statv 批量拿 size/mtime。
   * 逐条 `fs.stat` 会把大目录拖成上千次 vsock 往返；statv 失败项留 null，不伪造 0。
   */
  const fsList = async (path: string): Promise<FsListResult> => {
    guardReadPath(path);
    const parsed = await capJson("readdir", { path });
    if (!Array.isArray(parsed)) throw new Error("capd readdir returned a non-array");
    const entries = parsed
      .map((item) => {
        const entry = item as {
          name?: unknown;
          file?: unknown;
          directory?: unknown;
          symlink?: unknown;
        };
        const kind: FsEntryKind =
          entry.directory === true
            ? "directory"
            : entry.file === true
              ? "file"
              : entry.symlink === true
                ? "symlink"
                : "other";
        return {
          name: String(entry.name ?? ""),
          kind,
          link: entry.symlink === true,
          size: null as number | null,
          mtimeMs: null as number | null,
        };
      })
      .filter((entry) => entry.name !== "");
    if (entries.length === 0) return { path, entries };

    const joined = entries.map((entry) =>
      path === "/" ? `/${entry.name}` : `${path}/${entry.name}`,
    );
    const body = new TextEncoder().encode(JSON.stringify({ paths: joined }));
    const rawStats = (await capJson("statv", {}, body)) as { items?: unknown } | null;
    const items = rawStats !== null && Array.isArray(rawStats.items) ? rawStats.items : [];
    for (let index = 0; index < entries.length; index += 1) {
      const item = items[index] as { stat?: unknown; error?: unknown } | undefined;
      const entry = entries[index];
      if (entry === undefined || item === undefined) continue;
      const raw = item.stat;
      if (raw === null || typeof raw !== "object") continue; // 坏链接/已被删：保留 readdir 的类型
      const stat = toFsStat(joined[index] ?? path, raw as Record<string, unknown>);
      entry.size = stat.size;
      entry.mtimeMs = stat.mtimeMs;
      // 符号链接指向目录时按目录展示（点进去就是进入这个目录）。
      if (stat.kind === "directory") entry.kind = "directory";
      else if (stat.kind === "file") entry.kind = "file";
    }
    return { path, entries };
  };

  /**
   * 读文件：不带 offset/length 时读整个文件（编辑器上限 2 MiB），带的时候是分块下载，
   * 单块上限与 capd `read-range` 一致（8 MiB）。
   */
  const fsRead = async (path: string, offset?: number, length?: number): Promise<FsReadResult> => {
    guardReadPath(path);
    const raw = await fsStatRaw(path, true);
    if (raw === null) throw new Error(`ENOENT: file not found: ${path}`);
    const stat = toFsStat(path, raw);
    if (stat.kind !== "file") throw new Error(`not a regular file (${stat.kind}): ${path}`);
    if (offset === undefined && length === undefined) {
      if (stat.size > FS_MAX_READ) {
        throw new Error(
          `file is ${(stat.size / 1048576).toFixed(1)} MiB, above the ` +
            `${String(FS_MAX_READ / 1048576)} MiB edit limit; use the terminal or download it`,
        );
      }
      const data = await capRequest("read-range", { path, offset: 0, length: stat.size });
      return { path, stat, offset: 0, data: new Uint8Array(data) };
    }
    const from = offset ?? 0;
    if (from > stat.size) return { path, stat, offset: from, data: new Uint8Array(0) };
    const want = Math.min(length ?? FS_MAX_RANGE, FS_MAX_RANGE, stat.size - from);
    const data = await capRequest("read-range", { path, offset: from, length: want });
    return { path, stat, offset: from, data: new Uint8Array(data) };
  };

  /** 同目录临时文件的名字（写到一半崩掉也不会留下半个目标文件）。 */
  const tempSiblingOf = (path: string): string => {
    const slash = path.lastIndexOf("/");
    const dir = slash <= 0 ? "/" : path.slice(0, slash);
    const base = path.slice(slash + 1);
    return `${dir}/.${base}.dshweb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  };

  /**
   * 复制一个文件：分块 read-range → write-range 到临时文件 → chmod → rename。
   * 不能把整个文件读进页面内存（capd 单帧 8 MiB，GB 级文件会先炸浏览器）；分块写失败时
   * 只清理临时文件，目标路径要么不存在要么是完整文件。
   */
  const copyFileInto = async (from: string, to: string, stat: FsStat): Promise<number> => {
    const temp = tempSiblingOf(to);
    let offset = 0;
    try {
      if (stat.size === 0) {
        await capRequest("write", { path: temp }, new Uint8Array(0));
      }
      while (offset < stat.size) {
        const want = Math.min(FS_COPY_CHUNK, stat.size - offset);
        const chunk = new Uint8Array(
          await capRequest("read-range", { path: from, offset, length: want }),
        );
        if (chunk.byteLength === 0) break;
        await capRequest("write-range", { path: temp, offset, create: offset === 0 }, chunk);
        offset += chunk.byteLength;
      }
      await capRequest("chmod", { path: temp, mode: stat.mode & 0o7777 });
      await capRequest("rename", { from: temp, to });
      return offset;
    } catch (error) {
      await capRequest("rm", { path: temp, force: true }).catch(() => {});
      throw error;
    }
  };

  const copyTreeInto = async (
    from: string,
    to: string,
    depth: number,
    counters: { files: number; bytes: number },
  ): Promise<void> => {
    if (depth > FS_COPY_MAX_DEPTH) {
      throw new Error(
        `directory deeper than ${String(FS_COPY_MAX_DEPTH)} levels (possible symlink loop): ${from}`,
      );
    }
    const raw = await fsStatRaw(from, true);
    if (raw === null) throw new Error(`ENOENT: source path not found: ${from}`);
    const stat = toFsStat(from, raw);
    if (stat.kind === "directory") {
      // 目标已存在时 make_dir 会 EEXIST：不做静默合并，语义与 `cp` 的默认行为一致。
      await capRequest("mkdir", { path: to, recursive: false });
      const listing = await fsList(from);
      for (const entry of listing.entries) {
        await copyTreeInto(`${from}/${entry.name}`, `${to}/${entry.name}`, depth + 1, counters);
      }
      await capRequest("chmod", { path: to, mode: stat.mode & 0o7777 });
      return;
    }
    if (stat.kind === "other") {
      throw new Error(`unsupported file type for copy (fifo/socket/device): ${from}`);
    }
    counters.bytes += await copyFileInto(from, to, stat);
    counters.files += 1;
  };

  /** 复制入口：目标必须不存在（除非显式 overwrite），且不能把目录复制进它自己。 */
  const fsCopy = async (
    from: string,
    to: string,
    overwrite: boolean,
  ): Promise<FsTransferResult> => {
    guardReadPath(from);
    guardWritePath(to);
    if (from === to) throw new Error("source and destination paths are identical");
    if (to.startsWith(`${from}/`)) throw new Error(`cannot copy ${from} into itself (${to})`);
    const existingRaw = await fsStatRaw(to, false);
    if (existingRaw !== null) {
      if (!overwrite) throw new Error(`EEXIST: destination already exists: ${to}`);
      const existing = toFsStat(to, existingRaw);
      await capRequest("rm", {
        path: to,
        recursive: existing.kind === "directory",
        force: false,
      });
    }
    const counters = { files: 0, bytes: 0 };
    await copyTreeInto(from, to, 0, counters);
    return counters;
  };

  /**
   * 移动：同盘 rename（原子、瞬时），跨盘（EXDEV：`/data` 与 `/tmp` 是不同挂载）
   * 退化成复制 + 删源。先试 rename 是为了同时移动目录、保留 inode 与硬链接关系。
   */
  const fsMove = async (from: string, to: string): Promise<FsTransferResult> => {
    guardWritePath(from);
    guardWritePath(to);
    if (from === to) throw new Error("source and destination paths are identical");
    if (to.startsWith(`${from}/`)) throw new Error(`cannot move ${from} into itself (${to})`);
    const sourceRaw = await fsStatRaw(from, false);
    if (sourceRaw === null) throw new Error(`ENOENT: source path not found: ${from}`);
    if ((await fsStatRaw(to, false)) !== null)
      throw new Error(`EEXIST: destination already exists: ${to}`);
    const recursive = sourceRaw.directory === true;
    try {
      await capRequest("rename", { from, to });
      return { files: 1, bytes: 0, mode: "rename" };
    } catch (error) {
      if (!errorText(error).includes("EXDEV")) throw error;
      const copied = await fsCopy(from, to, false);
      await capRequest("rm", { path: from, recursive, force: false });
      return { ...copied, mode: "copy" };
    }
  };

  const fsWrite = async (
    path: string,
    data: Uint8Array,
    expectedVersion: string | null | undefined,
  ): Promise<FsWriteResult> => {
    guardWritePath(path);
    const currentRaw = await fsStatRaw(path, true);
    const current = currentRaw === null ? null : toFsStat(path, currentRaw);
    if (expectedVersion !== undefined) {
      const matches =
        expectedVersion === null
          ? current === null
          : current !== null && current.version === expectedVersion;
      if (!matches) return { status: "conflict", stat: current };
    }
    // 原子替换：同目录临时文件 + rename（同一文件系统）。直接 /write 截断原文件时，
    // 写到一半崩溃/断电会留下半个配置文件——正是我们最不该弄坏的一类文件。
    const slash = path.lastIndexOf("/");
    const dir = slash <= 0 ? "/" : path.slice(0, slash);
    const base = path.slice(slash + 1);
    const temp = `${dir}/.${base}.dshweb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await capRequest("write", { path: temp }, data);
      if (current !== null) await capRequest("chmod", { path: temp, mode: current.mode & 0o7777 });
      await capRequest("rename", { from: temp, to: path });
    } catch (error) {
      // 清理失败不能盖住原始错误（错误说真话，但主因是写失败）。
      await capRequest("rm", { path: temp, force: true }).catch(() => {});
      throw error;
    }
    const nextRaw = await fsStatRaw(path, true);
    if (nextRaw === null) throw new Error(`write succeeded but stat failed: ${path}`);
    return { status: "ok", stat: toFsStat(path, nextRaw) };
  };

  const fsRemove = async (path: string, recursive: boolean): Promise<void> => {
    guardWritePath(path);
    const raw = await fsStatRaw(path, false);
    if (raw === null) throw new Error(`ENOENT: path not found: ${path}`);
    const stat = toFsStat(path, raw);
    const isDir = stat.kind === "directory";
    await capRequest("rm", { path, recursive: recursive && isDir, force: false });
  };

  /**
   * bridge 控制面入口。所有能力都必须有真实实现或真实错误：
   * 做不了（非持久盘导出、另一个标签页持有盘时的写入）就带原因抛错。
   */
  const control = async (op: ControlOp, payload?: unknown): Promise<unknown> => {
    switch (op) {
      case "status":
        return buildStatus();

      case "metrics": {
        // 监控数据来自 VM Worker 的一次真实采样（vm.stats + guest /proc）；失败带真实原因。
        if (machine === null || machine.state !== "running") {
          throw new Error("machine is not running yet: no metrics available");
        }
        return await machine.metrics();
      }

      case "restart": {
        // 只重启页面（保留数据盘）：DSH 进程会在下一次启动时重新 spawn。
        const url = location.href;
        scheduleReload(url, 500);
        return { scheduled: true, url } satisfies RestartResult;
      }

      case "network.probe": {
        // 从**页面**发真实 WebSocket 握手，验证地址可达/协议对；不经过 guest。
        const requested = (payload as { servers?: unknown } | undefined)?.servers;
        const list = Array.isArray(requested)
          ? requested
              .filter((item): item is string => typeof item === "string" && item.trim() !== "")
              .map((item) => item.trim())
          : bootNetwork.servers;
        const servers = [...new Set(list)].filter(isWispUrl).slice(0, MAX_WISP_SERVERS);
        if (servers.length === 0)
          throw new Error("no wisp server to probe (a ws:// or wss:// URL is required)");
        return { results: await Promise.all(servers.map((server) => probeWispServer(server))) };
      }

      case "previewTargets": {
        // 页面壳能确定的 runtime 目标只有 DSH 自己的端口；guest 里的监听端口没有
        // 发现接口（需要 capd /proc 扫描），由用户手工输入，这里不猜、不伪造。
        const port = buildStatus().dsh.port;
        const targets: PreviewTarget[] =
          port === null
            ? []
            : [
                {
                  port,
                  path: "/",
                  label: "DSH",
                  kind: "runtime",
                  detail: `127.0.0.1:${String(port)}`,
                },
              ];
        return { targets } satisfies PreviewTargetsResult;
      }

      case "exportDataDisk": {
        if (machine === null || machine.state !== "running") {
          throw new Error("machine is not running: the data disk is not open, cannot export");
        }
        if (!actualPersistent) {
          const reason = machine.dataDiskNotice === undefined ? "" : ` (${machine.dataDiskNotice})`;
          throw new Error(
            `this page has no persistent data disk${reason}; nothing has been committed`,
          );
        }
        const result = await exportDataDiskImage(currentDataDiskSizeMiB());
        if ((payload as { download?: unknown } | undefined)?.download === true) {
          triggerDownload(result.bytes, result.filename);
          showNotice(`已导出数据盘（${mib(result.bytes.byteLength)}）`, "info");
        }
        return result;
      }

      case "importDataDisk": {
        // 另一个标签页正持有持久盘时，覆盖它等于把别人的运行中数据删掉。
        if (leaseMode === "snapshot") {
          throw new Error(
            "another tab holds the persistent data disk; this tab cannot overwrite it",
          );
        }
        const bytes = await toByteArray(payload);
        const result = await importDataDiskImage(bytes, currentDataDiskSizeMiB());
        scheduleReload(location.href, 600);
        return result;
      }

      case "clearData": {
        if (leaseMode === "snapshot") {
          throw new Error("another tab holds the persistent data disk; this tab cannot clear it");
        }
        // 数据盘重置是**控制面动作**，不占用 URL：写会话标记，下一次启动、创建 Worker
        // 之前执行删除（运行中 deleteDatabase 会被正在使用它的连接挡住）。
        const url = location.href;
        try {
          sessionStorage.setItem(DATA_RESET_KEY, "1");
        } catch {
          throw new Error("sessionStorage is disabled: cannot schedule the data disk reset");
        }
        scheduleReload(url.toString(), 600);
        return { scheduled: true, url: url.toString() } satisfies DataDiskClear;
      }

      case "config.get":
        return {
          config: clonePageConfig(config),
          defaults: defaultPageConfig(),
          persisted: configPersisted,
          restartRequired: restartRequiredKeys(),
          warnings: [...configReadWarnings],
        } satisfies ConfigReadResult;

      case "config.set":
        return applyConfigPatch(payload);

      case "fs.list": {
        const input = payloadOf(payload);
        return await fsList(fsPathOf(input.path));
      }

      case "fs.stat": {
        const input = payloadOf(payload);
        const path = guardReadPath(fsPathOf(input.path));
        const raw = await fsStatRaw(path, true);
        return raw === null ? null : toFsStat(path, raw);
      }

      case "fs.read": {
        const input = payloadOf(payload);
        const hasOffset = input.offset !== undefined;
        const hasLength = input.length !== undefined;
        if (hasOffset !== hasLength) throw new Error("fs.read requires offset and length together");
        if (!hasOffset) return await fsRead(fsPathOf(input.path));
        return await fsRead(
          fsPathOf(input.path),
          fsInteger(input.offset, "offset"),
          fsInteger(input.length, "length"),
        );
      }

      case "fs.write": {
        const input = payloadOf(payload);
        const data = byteViewOf(input.data);
        if (data === null) throw new Error("fs.write requires data as a Uint8Array or ArrayBuffer");
        const expected = input.expectedVersion;
        if (expected !== undefined && expected !== null && typeof expected !== "string") {
          throw new Error("expectedVersion must be a string or null");
        }
        return await fsWrite(fsPathOf(input.path), data, expected as string | null | undefined);
      }

      case "fs.mkdir": {
        const input = payloadOf(payload);
        const path = guardWritePath(fsPathOf(input.path));
        await capRequest("mkdir", { path, recursive: input.recursive === true });
        return null;
      }

      case "fs.rename": {
        const input = payloadOf(payload);
        const from = guardWritePath(fsPathOf(input.from, "from"));
        const to = guardWritePath(fsPathOf(input.to, "to"));
        await capRequest("rename", { from, to });
        return null;
      }

      case "fs.remove": {
        const input = payloadOf(payload);
        await fsRemove(fsPathOf(input.path), input.recursive === true);
        return null;
      }

      case "fs.copy": {
        const input = payloadOf(payload);
        return await fsCopy(
          fsPathOf(input.from, "from"),
          fsPathOf(input.to, "to"),
          input.overwrite === true,
        );
      }

      case "fs.move": {
        const input = payloadOf(payload);
        return await fsMove(fsPathOf(input.from, "from"), fsPathOf(input.to, "to"));
      }

      default:
        throw new Error(`unknown control op: ${String(op)}; available: ${CONTROL_OPS.join(" / ")}`);
    }
  };

  // owner 侧的 follower 请求：借出 VM 的预览端口或转发控制面。
  // 预览端口是 `MessagePort`，直接 transfer 给 follower；数据面之后不经过本页面。
  //
  // `preview-cookie` 只交**会话 cookie**（不是端口）：预览 HTTP 全由 SW 问 owner，follower
  // 自己的 cookie jar 永远是空的，而它开的 WebSocket 是本地数据面 —— 少了这一步它的升级
  // 请求不带会话，guest 回 401，DSH 的 `remote.mux` 就会无限重连（HTTP 却一切正常）。
  let ownerPreviewRelay: PreviewRelay | null = null;
  if (persistentMode && multiTabHub !== null) {
    multiTabHub.onPeer((port) => {
      port.start();
      port.onmessage = (event: MessageEvent) => {
        const message = event.data as {
          type?: string;
          id?: number;
          request?: PreviewFetchRequest;
          port?: number;
          op?: ControlOp;
          payload?: unknown;
        } | null;
        if (message === null || typeof message !== "object" || typeof message.id !== "number")
          return;
        const id = message.id;
        void (async () => {
          try {
            if (message.type === "open-preview-fetch") {
              if (machine === null || message.request === undefined)
                throw new Error("VM is not ready yet");
              const preview = machine.openPreviewFetch(message.request);
              port.postMessage({ type: "port", id, port: preview }, [preview]);
              return;
            }
            if (message.type === "open-preview-connect") {
              if (machine === null || typeof message.port !== "number")
                throw new Error("VM is not ready yet");
              const preview = machine.openPreviewConnect(message.port);
              port.postMessage({ type: "port", id, port: preview }, [preview]);
              return;
            }
            if (message.type === "preview-cookie") {
              if (typeof message.port !== "number")
                throw new Error("preview-cookie requires a port");
              port.postMessage({
                type: "value",
                id,
                value: ownerPreviewRelay?.cookieHeader(message.port) ?? null,
              });
              return;
            }
            if (message.type === "control") {
              const value = await control(message.op ?? "status", message.payload);
              port.postMessage({ type: "value", id, value });
              return;
            }
            throw new Error(`unknown multi-tab request: ${String(message.type)}`);
          } catch (error) {
            port.postMessage({
              type: "error",
              id,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        })();
      };
    });
  }
  // 手工排障与 e2e 入口；不传 op 默认 status。
  (
    globalThis as { __dshwebControl?: (op?: ControlOp, payload?: unknown) => Promise<unknown> }
  ).__dshwebControl = (op, payload) => control(op ?? "status", payload);

  // `new Worker(new URL(...))` 必须字面量出现，Vite 才会把 vm-worker 当 worker 入口打包。
  const worker = new Worker(new URL("./vm-worker.ts", import.meta.url), {
    type: "module",
    name: "dshweb-vm",
  });
  // 页面是运行时资产的唯一 fetch 者：先声明"我来投递"，Worker 才会等页面的 SAB；
  // 声明必须在 `new Worker` 之后立刻发，否则 Worker 会先进入自己的 fetch fallback。
  announcePageAssets(worker);

  // DSH Worker 与 VM 并行起：它要 Node 运行时资源与 `/opt/dsh` 的只读树，这些都不依赖 VM；
  // DSH 启动器本身等页面把 capability 端口接好之后再放行。树由页面统一取一次、用 SAB
  // 共享给两边（VM 侧做 9p 数据源），所以两边都不依赖对方的事件循环。
  state.dshCreatedAtMs = elapsedMs();
  const dsh = new Worker(new URL("./host-worker.ts", import.meta.url), {
    type: "module",
    name: "dshweb-dsh",
  });
  announcePageAssets(dsh);
  // DSH 就是一个受管 guest 进程（`/run/kw/bin/dsh` → runtime-host 子运行时真 CLI）。
  // 页面只做三件事：给 Worker 放行（机器就绪）、把 dsh-spawn 转给 VM、把失败尾部展示出来。
  if (hostNetwork !== undefined) {
    dsh.postMessage({
      type: "dshweb-network",
      servers: hostNetwork.servers,
      ...(hostNetwork.doh === undefined ? {} : { doh: hostNetwork.doh }),
    });
  }
  // 页面把 DSH Worker 的启停归结成"在 guest 里 spawn 一个 dsh 进程"：只负责把请求转给
  // VM Worker（`machine.spawnDsh`），回执用来尽早报错；真正的启动帧（pid/ppid/pgid）
  // 从 VM 的 cmd 端口直达 DSH Worker。
  let dshSpawnSeq = 1;
  let dshSpawnWaiter: ((result: DshSpawnResult) => void) | null = null;
  // guest 命令直连通道：VM Worker 里的 `node` host command handler →
  // DSH Worker 的 runtime-host 子 Worker。页面只把 MessageChannel 两端分别交出去，
  // 之后 stdout/stderr/stdin/signal/exit 帧直接在两个 Worker 之间走，不经过主线程，
  // 也不经过 Broker（Broker 的同步 SAB lane 只服务 capability）。
  const guestCommandChannel = new MessageChannel();
  worker.postMessage({ type: "cmd-port", port: guestCommandChannel.port1 }, [
    guestCommandChannel.port1,
  ]);
  dsh.postMessage({ type: "dshweb-cmd-port", port: guestCommandChannel.port2 }, [
    guestCommandChannel.port2,
  ]);
  // 宿主 Worker 的日志出口（见 host-worker.ts 的 forwardDshLog）：带 `[dsh]` 前缀打到页面
  // console，并留一份在 `__dshwebDshLogs` 供 e2e/排查读取。必须保留这条通道：DSH 的
  // stdout/stderr/console 不经过页面时，失败只剩前端一句"本轮运行失败"，堆栈全丢。
  const dshLogs: { stream: string; level: string; text: string }[] = [];
  (globalThis as { __dshwebDshLogs?: unknown }).__dshwebDshLogs = dshLogs;
  dsh.addEventListener("message", (event) => {
    const data = event.data as
      { type?: string; level?: string; stream?: string; text?: string } | undefined;
    if (data?.type !== "dshweb-dsh-log" || typeof data.text !== "string") return;
    const entry = { stream: data.stream ?? "console", level: data.level ?? "log", text: data.text };
    if (dshLogs.length >= 1000) dshLogs.shift();
    dshLogs.push(entry);
    const line = `[dsh] ${entry.text}`;
    if (entry.level === "error") console.error(line);
    else if (entry.level === "warn") console.warn(line);
    else console.log(line);
  });

  // 运行时资产：页面取一次，SAB 共享给两个 Worker。取失败时广播失败消息，让两个 Worker
  // 各自走 fetch fallback —— 页面不因此失败，错误仍由 fallback 给出（例如树缺失时提示
  // 先跑 `pnpm image:blob`）。
  const assetsStartedAt = elapsedMs();
  void loadRuntimeAssets()
    .then((assets) => {
      state.assetsMs = elapsedMs() - assetsStartedAt;
      postPageAssets(worker, assets);
      postPageAssets(dsh, assets);
      console.log("[dshweb] runtime assets shared with the VM and DSH workers by reference (SAB)");
    })
    .catch((error: unknown) => {
      state.assetsMs = elapsedMs() - assetsStartedAt;
      const message = error instanceof Error ? error.message : String(error);
      postPageAssetsFailure(worker, message);
      postPageAssetsFailure(dsh, message);
      console.warn(
        `[dshweb] page failed to load runtime assets; both workers will fall back to their own fetch: ${message}`,
      );
    });

  const marker = indexedDbLifecycleMarker();
  // 浏览器在 unload 阶段不保证 IDB 写入落盘；刷新（reload）本身是用户主动行为，
  // 不该被当成"上次未正常关闭"。
  const navigationType = (
    performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined
  )?.type;
  const wasUnclean = persistentMode ? await marker.wasUnclean().catch(() => false) : false;
  if (persistentMode) {
    // 申请持久化存储是异步的，不挡启动；结果进 status（storagePersisted）。
    void requestPersistentStorage().then((persisted) => {
      state.storagePersisted = persisted;
    });
  }

  /**
   * guest 的 `xdg-open` 请求 → DSH 前端（`@dshweb/files` 的编辑器）。
   *
   * 页面只负责投递与回执，文件内容由插件经自己的 fs 通道读。DSH 没就绪/iframe 不在时
   * 回真实原因，让 `xdg-open` 以退出码 4 失败，而不是假装打开了。
   */
  const answerOpenPath = (request: GuestOpenPathRequest): void => {
    const ack = (ok: boolean, error?: string): void => {
      machine?.openPathResult(request.id, ok, error);
    };
    const frame = dshFrame;
    if (frame === null || frame.contentWindow === null) {
      ack(false, "DSH frontend is not loaded yet (iframe not ready)");
      return;
    }
    if (state.dshState !== "ready") {
      ack(false, `DSH is not ready (state: ${state.dshState})`);
      return;
    }
    try {
      frame.contentWindow.postMessage(
        { type: "dshweb-open-path", path: request.path },
        window.location.origin,
      );
      ack(true);
    } catch (error) {
      ack(false, `cannot deliver the open request to the DSH frontend: ${errorText(error)}`);
    }
  };

  machine = new WorkerMachine({
    worker,
    memoryMiB,
    cpus,
    dataDiskMode: lease.mode,
    dataDiskSizeMiB: dataDiskMiB,
    // 网络：只有 wisp + 至少一个服务器才装网卡。
    ...(machineNetwork === undefined ? {} : { network: machineNetwork }),
    // VM 内部日志与 guest stdout（前缀 `[guest]`）都走这条出口；高频日志在源头收敛。
    onLog: (message) => {
      console.log(`[vm] ${message}`);
    },
    // 运行期 guest 崩溃：退出码与尾部必须立刻出现在加载页上，不能只打 console。
    onGuestExit: (exit) => {
      const tail = exit.tail === "" ? "(no stdout/stderr captured)" : exit.tail;
      ui.fail(`${exit.message}\n\n${tail}`);
    },
    // guest 里 `dsh-spawn` 的回执（pid 是 guest pid；失败带真实原因）。
    onDshSpawnResult: (result) => {
      const waiter = dshSpawnWaiter;
      if (waiter === null) return;
      dshSpawnWaiter = null;
      waiter(result);
    },
    onProgress: (progress) => ui.setProgress(progress),
    /**
     * guest 的 `xdg-open`：把请求交给 DSH 前端的文件编辑器。
     * 真正读文件、开 tab 是插件的事（它有自己的 fs 通道）；DSH 还没起来时回失败，
     * 命令以退出码 4 结束——不静默成功。
     */
    onGuestOpenPath: (request) => {
      void answerOpenPath(request);
    },
  });
  // 排障入口：`__dshweb.exec("ps")` / `probeConnect(...)`。只在浏览器自动化
  // （Playwright 置 navigator.webdriver）下暴露，避免普通页面把机器执行面挂到全局。
  if (navigator.webdriver) (globalThis as { __dshweb?: WorkerMachine }).__dshweb = machine;

  ui.setProgress({ phase: "启动虚拟机" });
  try {
    state.vmStartedAt = Date.now();
    const started = await machine.start();
    state.vmStartMs = Math.round(started.ms);
    state.vmPath = started.path;
    state.machineReadyMs = elapsedMs();
    console.log(
      `[dshweb] cold boot complete in ${(started.ms / 1000).toFixed(1)} s` +
        ` (capability :${String(machine.capabilityPort)} · ${String(cpus)} CPU · host ${String(navigator.hardwareConcurrency)} threads)`,
    );
  } catch (error) {
    ui.fail(error instanceof Error ? error.message : String(error));
    return;
  }

  actualPersistent = machine.dataDiskPersistent ?? persistentMode;
  if (actualPersistent) {
    // 从现在开始页面是"运行中、未正常收尾"；若标签页被杀，下次能解释为什么。
    void marker.markUnclean().catch(() => {});
  }

  if (!actualPersistent) {
    const reason =
      lease.mode === "snapshot"
        ? "另一个标签页持有持久数据盘。"
        : (machine.dataDiskNotice ?? "IndexedDB 不可用。");
    showNotice(`本页使用临时数据盘，会话/插件/配置的改动不会保留。${reason}`, "warn");
  } else if (wasUnclean && navigationType !== "reload") {
    showNotice("上次页面未正常关闭；已从持久数据盘启动，会话和配置应仍在。", "info");
  }

  window.addEventListener("pagehide", () => {
    multiTabHub?.dispose();
    if (persistentMode && actualPersistent) {
      // 正常离开 = "我们尝试过收尾"：立刻标 clean（localStorage 同步写入，能赶在新页面读取前落盘），
      // 再异步刷盘。被强杀时 pagehide 根本不触发 → 下次仍会看到 unclean，语义正确。
      void marker.markClean().catch(() => {});
      void machine.sync().catch(() => {});
    }
  });

  ui.setProgress({ phase: "启动 DSH" });

  // Worker 拓扑：DSH Worker 同时是 Broker 宿主（host-worker）⇄ VM Worker（capd）。
  // Broker 与 DSH 主客户端之间是一条 Worker 内的本地 MessageChannel（host-worker 自建），
  // 页面只把 VM 端口和页面自己的异步 lane 端口交给它。
  const vmGateway = new MessageChannel();
  machine.attachCapability(vmGateway.port1);
  dsh.postMessage({ type: "dshweb-cap-port", role: "vm", port: vmGateway.port2 }, [
    vmGateway.port2,
  ]);

  // 页面自己的异步 lane：文件面板（`@dshweb/files`）经 `control("fs.*")` →
  // 这里 → DSH Worker 里的 Broker → VM Worker → capd。只走 `cap-call`，不建 SAB 同步 lane。
  const pageGateway = new MessageChannel();
  dsh.postMessage({ type: "dshweb-cap-port", role: "page", port: pageGateway.port2 }, [
    pageGateway.port2,
  ]);
  pageCapability = createPageCapability(pageGateway.port1);

  // 放行 DSH 启动器：此刻 capability 端口已经接上、guest 里的 capd 在监听。
  dsh.postMessage({ type: "dshweb-machine-ready" });

  // `host`/`cookie` 在收到 ready 消息后按 DSH 报的真实 authority 填：
  // cookie 的名字与值都绑在 authority 上，写死一个不存在的端口会得到 401。
  const defaultHeaders: Record<string, string> = {};
  const guestFetchMachine = machine;
  if (guestFetchMachine === null)
    throw new Error("machine is not created yet: cannot install guest fetch");
  // 页面 fetch 的 /plugins/** 代取路径也走 guest 真 listener（见 createGuestFetch）。
  const pageFetch = createGuestFetch(guestFetchMachine, defaultHeaders, () => dshPort);

  let settled = false;
  /** 探测 iframe 里官方 boot page 的定时器；`load`/失败/超时都会把它收掉。 */
  let revealWatch: number | null = null;
  const fail = (message: string): void => {
    if (settled) return;
    settled = true;
    if (revealWatch !== null) {
      window.clearInterval(revealWatch);
      revealWatch = null;
    }
    ui.fail(message);
  };
  const bootTimeout = window.setTimeout(
    () =>
      fail("DSH Worker did not finish starting within 120 s; see the `[dsh]` logs in the console."),
    120_000,
  );

  /** 请 VM 在 guest 里 spawn dsh（回执或 10 s 超时都通向"真实失败"）。 */
  const spawnDshInGuest = (args: readonly string[]): Promise<DshSpawnResult> =>
    new Promise<DshSpawnResult>((resolve, reject) => {
      const running = machine;
      if (running === null) {
        reject(new Error("VM Worker is not created yet: cannot start dsh in the guest"));
        return;
      }
      const id = dshSpawnSeq++;
      const timer = window.setTimeout(() => {
        dshSpawnWaiter = null;
        reject(new Error("starting dsh in the guest timed out (no receipt within 10 s)"));
      }, 10_000);
      dshSpawnWaiter = (result) => {
        window.clearTimeout(timer);
        resolve(result);
      };
      running.spawnDsh(id, args);
    });

  /** ready 消息：启动器抓到的真实地址与会话（端口由运行时端口表分配）。 */
  interface DshReadyMessage {
    readonly cookie: string;
    readonly authority: string;
    readonly launchUrl: string;
    /** `/proxy/<port>/…`：iframe 同源预览地址（已去掉一次性 token）。 */
    readonly previewPath?: string;
    readonly port: number | undefined;
  }

  try {
    const ready = await new Promise<DshReadyMessage>((resolve, reject) => {
      dsh.addEventListener("message", (event) => {
        const data = event.data as {
          type?: string;
          message?: string;
          cookie?: string;
          authority?: string;
          launchUrl?: string;
          previewPath?: string;
          port?: number;
          stage?: string;
          stdout?: string;
          stderr?: string;
          exitCode?: number | null;
          args?: unknown;
        };
        if (data?.type === "dshweb-worker-ready") {
          state.dshState = "ready";
          state.dshReadyAt = Date.now();
          state.dshReadyMs = elapsedMs();
          state.dshBootMs =
            state.dshCreatedAtMs === null ? null : state.dshReadyMs - state.dshCreatedAtMs;
          if (data.authority === undefined || data.launchUrl === undefined) {
            reject(
              new Error("DSH Worker ready message is incomplete (missing authority/launchUrl)"),
            );
            return;
          }
          resolve({
            cookie: data.cookie ?? "",
            authority: data.authority,
            launchUrl: data.launchUrl,
            ...(data.previewPath === undefined ? {} : { previewPath: data.previewPath }),
            port: data.port,
          });
        } else if (data?.type === "dshweb-start-guest") {
          // DSH Worker 请求在 guest 里起 dsh（它已经在等该进程的 start 帧）。
          void (async () => {
            try {
              const args = Array.isArray(data.args)
                ? data.args.filter((item): item is string => typeof item === "string")
                : [];
              if (args.length === 0)
                throw new Error("DSH Worker sent dshweb-start-guest without args");
              const spawned = await spawnDshInGuest(args);
              if (!spawned.ok)
                throw new Error(spawned.message ?? "failed to start dsh in the guest");
              dshPid = typeof spawned.pid === "number" ? spawned.pid : null;
              console.log(`[dshweb] guest dsh started: pid=${String(spawned.pid)}`);
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          })();
        } else if (data?.type === "dshweb-worker-failed") {
          state.dshState = "failed";
          state.dshFailure = data.message ?? "DSH Worker failed to start";
          // 失败要真话：message 里已经拼了尾部；结构化字段也打到 console，便于排查。
          if (data.stage !== undefined)
            console.error(`[dshweb] DSH failed at stage: ${data.stage}`);
          if (data.exitCode !== undefined && data.exitCode !== null) {
            console.error(`[dshweb] DSH process.exitCode = ${String(data.exitCode)}`);
          }
          if (data.stdout !== undefined && data.stdout !== "")
            console.error(`[dshweb] DSH stdout tail:\n${data.stdout.slice(-4000)}`);
          if (data.stderr !== undefined && data.stderr !== "")
            console.error(`[dshweb] DSH stderr tail:\n${data.stderr.slice(-4000)}`);
          reject(new Error(state.dshFailure));
        }
      });
    });
    // 从这里开始页面 relay 用的是 DSH 报的真实地址：authority 决定 `host` 头与 cookie
    // 的域，端口决定帧路由（`httpHost.portOf(port)`）。
    const launchUrl = new URL(ready.launchUrl);
    dshAuthority = ready.authority;
    dshPort = Number.isInteger(ready.port)
      ? (ready.port as number)
      : launchUrl.port === ""
        ? null
        : Number(launchUrl.port);
    defaultHeaders.host = ready.authority;
    if (ready.cookie !== "") defaultHeaders.cookie = ready.cookie;
    // ready 之后 DSH 退出（guest kill / 崩溃）：页面要显示真实 stdout/stderr 尾部，
    // 而不是一直挂着一个冻住的 iframe。刷新页面即可重新启动（guest dsh 重新 spawn）。
    dsh.addEventListener("message", (event) => {
      const data = event.data as { type?: string; message?: string };
      if (data?.type !== "dshweb-worker-failed") return;
      state.dshState = "failed";
      state.dshFailure = data.message ?? "DSH exited";
      // 启动已完成时 `settled=true`（fail() 会忽略后续失败）；运行期退出必须直接落到 UI：
      // 收回 iframe、显示真实 stdout/stderr 尾部（错误说真话）。
      ui.fail(state.dshFailure);
    });
    // Service Worker 的代取（`/plugins/**` 等）：走同一个桥取回，再把结果交回 SW。
    navigator.serviceWorker?.addEventListener("message", (event) => {
      const data = event.data as { type?: string; url?: string; method?: string };
      const port = event.ports[0];
      if (data?.type !== "dshweb-fetch" || port === undefined) return;
      void (async () => {
        try {
          const fetched = await pageFetch.fetch(data.url ?? "/", { method: data.method ?? "GET" });
          const body = await fetched.arrayBuffer();
          const headers: [string, string][] = [...fetched.headers.entries()];
          port.postMessage({ status: fetched.status, headers, body }, [body]);
        } catch {
          port.postMessage({ status: 502, headers: [], body: new ArrayBuffer(0) });
        }
      })();
    });
    console.log(
      `[dshweb] DSH Worker ready (authority=${ready.authority} · port=${String(dshPort)})`,
    );

    // 预览 relay：SW 的 `/proxy/<port>` 请求全部走 guest（DSH 的 webserver 是 guest 真
    // listener）。必须在 iframe 导航前装好 —— SW 一收到导航就会询问页面。
    const runningMachine = machine;
    if (runningMachine === null)
      throw new Error("machine is not ready: cannot install the preview relay");
    const previewTabId = crypto.randomUUID();
    const previewRelay = installPreviewRelay({
      machine: runningMachine,
      defaultHeaders,
      tabId: previewTabId,
    });
    // follower 的 WebSocket 会来借这里的会话 cookie（见 `preview-cookie` 处理）。
    ownerPreviewRelay = previewRelay;
    if (navigator.webdriver) {
      // e2e/排障入口：guest 走了多少条、最近请求打到哪。`bridge.fetch` 是页面 guest fetch
      // 的直连口（绕过 SW/relay），用来把"后端的问题"与"SW/relay 的问题"分开。
      (globalThis as { __dshwebPreview?: unknown }).__dshwebPreview = {
        stats: previewRelay.stats,
        previewPath: ready.previewPath ?? null,
        bridge: {
          fetch: (input: string | URL | Request, init?: RequestInit) =>
            pageFetch.fetch(input, init),
          defaultHeaders,
        },
      };
    }

    const frame = document.getElementById("vm");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("iframe container not found");
    dshFrame = frame;
    // 控制面：DSH 设置页/插件（同源 iframe）直接读 `parent.__dshwebBridge.control`；
    // 备用别名 `__dshwebControl` 在 load 之后挂到 iframe 的 contentWindow 上。
    // 同源下不需要任何 shim，也不需要 postMessage。
    installBridge({ control });
    frame.addEventListener(
      "load",
      () => {
        window.clearTimeout(bootTimeout);
        if (revealWatch !== null) {
          window.clearInterval(revealWatch);
          revealWatch = null;
        }
        // 已经失败过（启动超时/运行期退出）就不要再把 iframe 揭开顶掉失败页。
        if (state.phase === "failed") return;
        // 后端/relay 失败时 iframe 会加载 SW 的纯文本错误页：这里如实报出来，
        // 不让用户对着一张"加载完成"的白屏猜（同源，contentDocument 可读）。
        const document_ = frame.contentDocument;
        if (document_ === null || document_.getElementById("root") === null) {
          const detail = document_?.body?.innerText?.trim() ?? "";
          fail(`preview page failed to load${detail === "" ? "" : `: ${detail.slice(0, 800)}`}`);
          return;
        }
        settled = true;
        const contentWindow = frame.contentWindow as
          (Window & { __dshwebControl?: unknown }) | null;
        if (contentWindow !== null) {
          contentWindow.__dshwebControl = (op?: ControlOp, payload?: unknown) =>
            control(op ?? "status", payload);
        }
        ui.ready();
      },
      { once: true },
    );

    // 统一预览路由：iframe 是普通同源文档 `/proxy/<port>/…`
    //
    // 原生 `fetch`/`WebSocket`/`EventSource` 全部经 SW → 页面 relay → guest 真 listener。
    // 这里不做 HTML 注入，也不在 iframe 里装 fetch/WS/EventSource shim。
    const previewPath =
      ready.previewPath ??
      (dshPort === null ? undefined : `/proxy/${String(dshPort)}${launchUrl.pathname}`);
    if (previewPath === undefined)
      throw new Error("DSH ready message has no preview path (launch URL has no port)");
    if (persistentMode && multiTabHub !== null) {
      const previewPort = Number(/^\/proxy\/(\d+)/u.exec(previewPath)?.[1] ?? 0);
      multiTabHub.publishReady({
        previewPath,
        dshPort: dshPort ?? previewPort,
        authority: ready.authority,
        defaultHeaders: { ...defaultHeaders },
      });
    }
    console.log(
      `[dshweb] preview iframe: ${previewPath} (same-origin /proxy route, static assets from cache)`,
    );
    // BroadcastChannel 是全标签共享的；iframe 的 window.name 用来把 WS 消息限定到本标签。
    frame.name = previewTabId;
    if (frame.contentWindow !== null) frame.contentWindow.name = previewTabId;
    frame.src = previewPath;

    // 尽早露出官方自己的 boot page
    //
    // DSH 前端在插件加载期间会先画一屏 HARNESS + spinner + "Loading plugins…"；等 iframe
    // 的 `load` 才揭开就看不到了。这里轮询 `[data-dsh-boot]`，一出现就切过去（两边同一套
    // 视觉，切换看不出来）。`live` 仍由 `load` 事件给；找不到标记就退回 load 时机，
    // 探测 30 s 后自己退出。
    revealWatch = window.setInterval(() => {
      if (settled) return;
      const document_ = frame.contentDocument;
      if (document_ === null || document_.querySelector("[data-dsh-boot]") === null) return;
      if (revealWatch !== null) {
        window.clearInterval(revealWatch);
        revealWatch = null;
      }
      const contentWindow = frame.contentWindow as (Window & { __dshwebControl?: unknown }) | null;
      if (contentWindow !== null) {
        contentWindow.__dshwebControl = (op?: ControlOp, payload?: unknown) =>
          control(op ?? "status", payload);
      }
      console.log("[dshweb] DSH boot page mounted, revealing the iframe");
      ui.reveal();
    }, 50);
    window.setTimeout(() => {
      if (revealWatch !== null) {
        window.clearInterval(revealWatch);
        revealWatch = null;
      }
    }, 30_000);
  } catch (error) {
    const message = errorText(error);
    if (state.dshState === "pending") {
      state.dshState = "failed";
      state.dshFailure = message;
    }
    window.clearTimeout(bootTimeout);
    fail(message);
  }
}

void main();
