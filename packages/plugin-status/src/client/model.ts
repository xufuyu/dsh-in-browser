/**
 * 页面控制面的数据形状与纯函数：字段来自 `parent.__dshwebBridge.control(...)`
 * （见 packages/app/src/main.ts），这里只做形状声明与投影/校验，不发请求、不读 DOM。
 */
import { formatDuration, formatMiB, formatUptime } from "@dshweb/plugin-kit";

export interface Phase {
  readonly phase: string;
  readonly detail: string | null;
  readonly atMs: number;
}

export interface MachineStatus {
  readonly phase?: string;
  readonly version?: string;
  readonly timestamp?: number;
  readonly uptimeMs?: number;
  readonly failure?: string | null;
  readonly vm?: {
    readonly state?: string;
    readonly startMs?: number | null;
    readonly cpus?: number;
    readonly memoryMiB?: number;
  };
  readonly dataDisk?: {
    readonly mode?: string | null;
    readonly persistent?: boolean;
    readonly sizeMiB?: number;
    readonly identity?: string | null;
    readonly notice?: string | null;
    readonly storagePersisted?: boolean | null;
  };
  readonly dsh?: {
    readonly state?: string;
    readonly port?: number | null;
    readonly pid?: number | null;
    readonly failure?: string | null;
  };
  readonly network?: {
    readonly mode?: string;
    readonly servers?: readonly string[];
    /** 本次启动的明文 HTTP 路由回退（host → baseURL）；只有 HTTP:80 生效。 */
    readonly routes?: Readonly<Record<string, string>>;
    readonly doh?: string;
    readonly applied?: boolean;
    readonly source?: string;
  };
  readonly boot?: {
    readonly phases?: readonly Phase[];
    readonly assetsMs?: number | null;
    readonly machineReadyMs?: number | null;
    readonly dshReadyMs?: number | null;
    readonly liveMs?: number | null;
  };
  readonly page?: { readonly crossOriginIsolated?: boolean };
  readonly restartRequired?: readonly string[];
}

export interface VmMetrics {
  readonly timestamp: number;
  readonly kernel: {
    readonly uptimeMs: number;
    readonly cpus: number;
    readonly memoryMiB: number;
    readonly switches: number;
  };
  readonly guest: {
    readonly cpuBusyPct: number | null;
    readonly memoryTotalMiB: number | null;
    readonly memoryUsedMiB: number | null;
    readonly diskTotalMiB: number | null;
    readonly diskUsedMiB: number | null;
    readonly sampled: boolean;
    readonly error: string | null;
  };
  readonly block: {
    readonly reads: number;
    readonly writes: number;
    readonly readBytes: number;
    readonly writeBytes: number;
  };
  readonly net: {
    readonly rx: number;
    readonly tx: number;
    readonly tcpOpened: number;
    readonly dns: number;
  } | null;
  readonly vsock: {
    readonly open: number;
    readonly accepted: number;
    readonly connected: number;
  } | null;
  readonly dshPid?: number | null;
}

export interface PageNetwork {
  readonly mode: "off" | "wisp";
  readonly servers: readonly string[];
  readonly doh: string;
}

export interface PageConfig {
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly dataDiskSizeMiB: number;
  readonly network: PageNetwork;
}

export interface ConfigState {
  readonly config: PageConfig;
  readonly defaults: PageConfig;
  readonly persisted: boolean;
  readonly restartRequired: readonly string[];
  readonly warnings: readonly string[];
}

export interface Draft {
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly dataDiskGiB: number;
  readonly networkMode: "off" | "wisp";
  readonly wispText: string;
  readonly dohMode: "auto" | "off" | "custom";
  readonly dohCustom: string;
}

export interface DraftIssue {
  readonly field: string;
  readonly message: string;
}

export interface RowData {
  readonly label: string;
  readonly value: string;
  readonly tone?: "ok" | "warn" | "bad";
  readonly mono?: boolean;
}

export interface ProbeResult {
  readonly server: string;
  readonly ok: boolean;
  readonly ms: number;
  readonly error: string | null;
}

export const PHASE_TEXT: Record<string, string> = {
  boot: "启动中",
  live: "已就绪",
  failed: "启动失败",
};
export const VM_TEXT: Record<string, string> = {
  cold: "未启动",
  booting: "启动中",
  running: "运行中",
  failed: "启动失败",
};
export const DSH_TEXT: Record<string, string> = {
  pending: "启动中",
  ready: "已就绪",
  failed: "启动失败",
};
export const DISK_MODE_TEXT: Record<string, string> = {
  persistent: "持久盘（本页持有租约）",
  snapshot: "临时盘（另一标签页持有持久盘）",
};
export const RESTART_LABELS: Record<string, string> = {
  cpus: "vCPU",
  memoryMiB: "内存",
  dataDiskSizeMiB: "数据盘容量",
  network: "网络",
};
export const TABS = [
  { key: "overview", label: "概览" },
  { key: "settings", label: "设置" },
  { key: "data", label: "数据盘" },
  { key: "about", label: "关于" },
] as const;

const pick = <T>(value: T | null | undefined | "", fallback: T): T =>
  value === undefined || value === null || value === "" ? fallback : value;

const toneOf = (
  value: string | undefined,
  ok: readonly string[],
  bad: readonly string[],
): RowData["tone"] =>
  bad.includes(value ?? "") ? "bad" : ok.includes(value ?? "") ? "ok" : undefined;

export function describeStatus(status: MachineStatus | null): {
  readonly runtime: RowData[];
  readonly boot: RowData[];
  readonly phases: readonly Phase[];
} {
  if (status === null) return { runtime: [], boot: [], phases: [] };
  const vm = status.vm ?? {};
  const disk = status.dataDisk ?? {};
  const dsh = status.dsh ?? {};
  const net = status.network ?? {};
  const boot = status.boot ?? {};
  const page = status.page ?? {};
  const runtime: RowData[] = [
    {
      label: "页面",
      value: pick(PHASE_TEXT[status.phase ?? ""], pick(status.phase, "—")),
      tone: toneOf(status.phase, ["live"], ["failed"]),
    },
    {
      label: "虚拟机",
      value:
        pick(VM_TEXT[vm.state ?? ""], pick(vm.state, "—")) +
        (typeof vm.startMs === "number" ? ` · ${formatDuration(vm.startMs)}` : ""),
      tone: toneOf(vm.state, ["running"], ["failed"]),
    },
    {
      label: "DSH",
      value: pick(DSH_TEXT[dsh.state ?? ""], pick(dsh.state, "—")),
      tone: toneOf(dsh.state, ["ready"], ["failed"]),
    },
    {
      label: "webserver",
      value: typeof dsh.port === "number" ? `127.0.0.1:${String(dsh.port)}` : "—",
      mono: true,
    },
    { label: "guest pid", value: typeof dsh.pid === "number" ? String(dsh.pid) : "—", mono: true },
    { label: "运行时长", value: formatUptime(status.uptimeMs) },
    {
      label: "数据盘",
      value: `${pick(DISK_MODE_TEXT[disk.mode ?? ""], pick(disk.mode, "—"))} · ${formatMiB(disk.sizeMiB)}`,
    },
    {
      label: "网络",
      value:
        net.applied === true
          ? `wisp 已启用 · ${String(net.servers?.length ?? 0)} 个服务器`
          : net.mode === "wisp"
            ? "wisp 未生效（重启后生效或缺少服务器）"
            : "关闭",
      tone: net.applied === true ? "ok" : net.mode === "wisp" ? "warn" : undefined,
    },
    {
      label: "跨源隔离",
      value: page.crossOriginIsolated === true ? "已开启" : "未开启",
      tone: page.crossOriginIsolated === true ? "ok" : "bad",
    },
  ];
  if (typeof dsh.failure === "string" && dsh.failure !== "") {
    runtime.push({ label: "DSH 失败原因", value: dsh.failure, tone: "bad" });
  }
  if (typeof status.failure === "string" && status.failure !== "") {
    runtime.push({ label: "页面失败原因", value: status.failure, tone: "bad" });
  }
  return {
    runtime,
    boot: [
      { label: "机器就绪", value: formatDuration(boot.machineReadyMs) },
      { label: "DSH 就绪", value: formatDuration(boot.dshReadyMs) },
      { label: "界面就绪", value: formatDuration(boot.liveMs) },
    ],
    phases: boot.phases ?? [],
  };
}

export function draftFromConfig(config: PageConfig): Draft {
  const network = config.network ?? { mode: "off", servers: [], doh: "auto" };
  const doh = network.doh === "auto" || network.doh === "off" ? network.doh : "custom";
  return {
    cpus: typeof config.cpus === "number" ? config.cpus : 2,
    memoryMiB: typeof config.memoryMiB === "number" ? config.memoryMiB : 2048,
    dataDiskGiB:
      typeof config.dataDiskSizeMiB === "number" ? Math.round(config.dataDiskSizeMiB / 1024) : 4,
    networkMode: network.mode === "wisp" ? "wisp" : "off",
    wispText: Array.isArray(network.servers) ? network.servers.join("\n") : "",
    dohMode: doh,
    dohCustom: doh === "custom" ? String(network.doh) : "",
  };
}

export function parseServers(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of text.split(/[\n,]/u)) {
    const value = piece.trim();
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function isWispUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ws:" || url.protocol === "wss:";
  } catch {
    return false;
  }
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function draftToPatch(draft: Draft): {
  cpus: number;
  memoryMiB: number;
  dataDiskSizeMiB: number;
  network: { mode: "off" | "wisp"; servers: string[]; doh: string };
} {
  return {
    cpus: Number(draft.cpus),
    memoryMiB: Number(draft.memoryMiB),
    dataDiskSizeMiB: Math.round(Number(draft.dataDiskGiB) * 1024),
    network: {
      mode: draft.networkMode === "wisp" ? "wisp" : "off",
      servers: parseServers(draft.wispText),
      doh: draft.dohMode === "custom" ? String(draft.dohCustom).trim() : draft.dohMode,
    },
  };
}

export function validateDraft(draft: Draft): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (!Number.isInteger(Number(draft.cpus)) || Number(draft.cpus) < 1 || Number(draft.cpus) > 8) {
    issues.push({ field: "cpus", message: "vCPU 必须是 1–8 的整数" });
  }
  if (
    !Number.isInteger(Number(draft.memoryMiB)) ||
    Number(draft.memoryMiB) < 512 ||
    Number(draft.memoryMiB) > 8192
  ) {
    issues.push({ field: "memory", message: "内存必须是 512–8192 MiB 的整数" });
  }
  if (
    !Number.isInteger(Number(draft.dataDiskGiB)) ||
    Number(draft.dataDiskGiB) < 4 ||
    Number(draft.dataDiskGiB) > 64
  ) {
    issues.push({ field: "disk", message: "数据盘必须是 4–64 GiB 的整数" });
  }
  const servers = parseServers(draft.wispText);
  if (servers.length > 8) issues.push({ field: "servers", message: "最多 8 个 wisp 服务器" });
  for (const server of servers) {
    if (!isWispUrl(server)) {
      issues.push({ field: "servers", message: `不是 ws:// 或 wss:// 地址：${server}` });
      break;
    }
  }
  if (draft.networkMode === "wisp" && servers.length === 0) {
    issues.push({ field: "servers", message: "启用 wisp 需要至少一个服务器地址" });
  }
  if (draft.dohMode === "custom" && !isHttpUrl(String(draft.dohCustom).trim())) {
    issues.push({ field: "doh", message: "DoH 必须是 http(s) 地址" });
  }
  return issues;
}

export function isDraftDirty(draft: Draft | null, config: PageConfig | null): boolean {
  if (draft === null || config === null) return false;
  const patch = draftToPatch(draft);
  const savedServers = config.network?.servers ?? [];
  return (
    patch.cpus !== config.cpus ||
    patch.memoryMiB !== config.memoryMiB ||
    patch.dataDiskSizeMiB !== config.dataDiskSizeMiB ||
    patch.network.mode !== config.network?.mode ||
    patch.network.servers.join("\n") !== savedServers.join("\n") ||
    patch.network.doh !== config.network?.doh
  );
}
