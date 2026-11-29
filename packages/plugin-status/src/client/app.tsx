import React, { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Banner,
  BASE_CSS,
  Button,
  Card,
  ChoiceGroup,
  Field,
  Meter,
  Row,
  Sparkline,
  Switch,
  Tabs,
  formatBytes,
  formatClock,
  formatDuration,
  formatGiB,
  formatMiB,
  formatUptime,
  pick,
} from "@dshweb/plugin-kit";
import { errorText, resolveControl, type Control } from "./api.ts";
import {
  PHASE_TEXT,
  RESTART_LABELS,
  TABS,
  describeStatus,
  draftFromConfig,
  draftToPatch,
  isDraftDirty,
  parseServers,
  validateDraft,
  type ConfigState,
  type Draft,
  type MachineStatus,
  type ProbeResult,
  type VmMetrics,
} from "./model.ts";
import statusCss from "./styles.css";
import { AboutPane } from "./about.tsx";

export const STYLE_ID = "@dshweb/status/SettingsSection.module.css";
export const POLL_INTERVAL_MS = 2000;
export const HISTORY_LIMIT = 60;
export const CONTROL_MISSING =
  "control plane unavailable: cannot read parent.__dshwebBridge.control. " +
  "This plugin needs the DSHWeb page shell; a standalone DSH frontend has no such bridge.";

interface HistoryPoint {
  readonly t: number;
  readonly cpu: number | null;
  readonly mem: number | null;
  readonly disk: number | null;
}

interface Notice {
  readonly kind: "ok" | "warn" | "info" | "bad";
  readonly text: string;
}

function MetricCard(props: {
  readonly metric: string;
  readonly title: string;
  readonly aside?: ReactNode;
  readonly value: ReactNode;
  readonly unit?: ReactNode;
  readonly foot: ReactNode;
  readonly children?: ReactNode;
}): ReactNode {
  return (
    <section
      className="dshweb-kit__card dshweb-status__metricCard"
      data-dshweb-metric={props.metric}
    >
      <div className="dshweb-status__metricHead">
        <b>{props.title}</b>
        {props.aside === undefined ? null : <span>{props.aside}</span>}
      </div>
      <p className="dshweb-status__figure">
        <strong>{props.value}</strong>
        {props.unit === undefined ? null : <span>{props.unit}</span>}
      </p>
      {props.children}
      <p className="dshweb-status__metricFoot">{props.foot}</p>
    </section>
  );
}

function OverviewPane(props: {
  readonly status: MachineStatus | null;
  readonly metrics: VmMetrics | null;
  readonly history: readonly HistoryPoint[];
  readonly metricsError: string | null;
}): ReactNode {
  const { status, metrics, history } = props;
  const guest = metrics?.guest ?? null;
  const description = describeStatus(status);

  const cpuPct = typeof guest?.cpuBusyPct === "number" ? guest.cpuBusyPct : null;
  const memTotal =
    typeof guest?.memoryTotalMiB === "number"
      ? guest.memoryTotalMiB
      : (status?.vm?.memoryMiB ?? null);
  const memUsed = typeof guest?.memoryUsedMiB === "number" ? guest.memoryUsedMiB : null;
  const diskTotal =
    typeof guest?.diskTotalMiB === "number"
      ? guest.diskTotalMiB
      : (status?.dataDisk?.sizeMiB ?? null);
  const diskUsed = typeof guest?.diskUsedMiB === "number" ? guest.diskUsedMiB : null;
  const net = metrics?.net ?? null;
  const diskMode = status?.dataDisk?.mode ?? null;
  const networkApplied = status?.network?.applied === true;
  const sampled = guest === null ? null : guest.sampled === true;
  const sampleNote =
    sampled === false
      ? `未采样：${pick(guest?.error, "guest 没有响应")}`
      : sampled === null
        ? props.metricsError !== null
          ? `未采样：${props.metricsError}`
          : "等待机器启动…"
        : null;

  const cpuCard = (
    <MetricCard
      metric="cpu"
      title="CPU"
      aside={status?.vm ? `${String(status.vm.cpus ?? "—")} vCPU` : undefined}
      value={cpuPct === null ? "—" : String(Math.round(cpuPct))}
      unit={cpuPct === null ? undefined : "%"}
      foot={sampleNote ?? "guest 繁忙度 · 每 2 秒采样"}
    >
      <Sparkline
        points={history}
        get={(point) => point.cpu}
        label="CPU 使用率（最近 2 分钟）"
        emptyText="还没有 CPU 样本"
      />
    </MetricCard>
  );

  const memCard = (
    <MetricCard
      metric="memory"
      title="内存"
      aside={memTotal === null ? undefined : `${formatGiB(memTotal)} 总量`}
      value={memUsed === null ? "—" : formatGiB(memUsed)}
      unit={memTotal === null ? undefined : `/ ${formatGiB(memTotal)}`}
      foot={
        sampleNote ??
        (memUsed !== null && memTotal !== null
          ? `可用 ${formatGiB(Math.max(0, memTotal - memUsed))}`
          : "guest 可用内存")
      }
    >
      <Meter used={memUsed ?? 0} total={memTotal ?? 0} label="内存占用" />
      <Sparkline
        points={history}
        get={(point) => point.mem}
        label="内存占用率（最近 2 分钟）"
        emptyText="还没有内存样本"
      />
    </MetricCard>
  );

  const diskCard = (
    <MetricCard
      metric="disk"
      title="数据盘"
      aside={diskMode === "persistent" ? "持久盘" : diskMode === "snapshot" ? "临时盘" : undefined}
      value={diskUsed === null ? "—" : formatGiB(diskUsed)}
      unit={diskTotal === null ? undefined : `/ ${formatGiB(diskTotal)}`}
      foot={
        sampleNote ??
        (diskMode === "persistent" ? "只增不减；导出只含已提交块" : "临时盘：改动不会保留")
      }
    >
      <Meter used={diskUsed ?? 0} total={diskTotal ?? 0} label="数据盘占用" />
      <Sparkline
        points={history}
        get={(point) => point.disk}
        label="数据盘占用率（最近 2 分钟）"
        emptyText="还没有数据盘样本"
      />
    </MetricCard>
  );

  const netCard = (
    <MetricCard
      metric="network"
      title="网络"
      aside={networkApplied ? "wisp" : "关闭"}
      value={net === null ? "—" : `↓ ${formatBytes(net.rx)}`}
      unit={net === null ? undefined : `↑ ${formatBytes(net.tx)}`}
      foot={
        net === null
          ? networkApplied
            ? "wisp 已接线，但还没有流量计数"
            : "未启用；可在「设置」里配置 wisp"
          : `TCP ${String(net.tcpOpened)} · DNS ${String(net.dns)}`
      }
    />
  );

  const extras: Array<{ label: string; value: string }> = [];
  if (metrics !== null) {
    extras.push({
      label: "块 I/O",
      value: `读 ${formatBytes(metrics.block.readBytes)} · 写 ${formatBytes(metrics.block.writeBytes)}`,
    });
    extras.push({
      label: "块请求",
      value: `${String(metrics.block.reads)} 读 / ${String(metrics.block.writes)} 写`,
    });
    extras.push({ label: "内核任务切换", value: String(metrics.kernel.switches) });
    if (metrics.vsock !== null) {
      extras.push({
        label: "vsock",
        value: `${String(metrics.vsock.open)} 个打开 / ${String(metrics.vsock.connected)} 次连接`,
      });
    }
  }

  return (
    <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="overview">
      <div className="dshweb-status__metricGrid">
        {cpuCard}
        {memCard}
        {diskCard}
        {netCard}
      </div>

      <Card
        dataGroup="运行状态"
        title="运行状态"
        aside={
          typeof status?.timestamp === "number"
            ? `快照 ${formatClock(status.timestamp)}`
            : undefined
        }
      >
        {description.runtime.length === 0 ? (
          <p className="dshweb-kit__hint">正在读取状态…</p>
        ) : (
          <div className="dshweb-kit__rows">
            {description.runtime.map((row) => (
              <Row
                key={row.label}
                label={row.label}
                value={row.value}
                mono={row.mono}
                tone={row.tone}
              />
            ))}
          </div>
        )}
      </Card>

      <Card
        dataGroup="启动耗时"
        title="启动耗时"
        aside={
          typeof status?.boot?.assetsMs === "number"
            ? `资源 ${formatDuration(status.boot.assetsMs)}`
            : undefined
        }
      >
        <div className="dshweb-status__bootGrid">
          {description.boot.map((row) => (
            <div key={row.label} className="dshweb-status__bootCell">
              <span>{row.label}</span>
              <b>{row.value}</b>
            </div>
          ))}
        </div>
        {description.phases.length === 0 ? null : (
          <details className="dshweb-status__details">
            <summary className="dshweb-status__summary">
              启动阶段（{description.phases.length}）
            </summary>
            <ul className="dshweb-status__phaseList">
              {description.phases.map((phase, index) => (
                <li key={index}>
                  <span>{phase.phase + (phase.detail ? ` · ${phase.detail}` : "")}</span>
                  <span>{formatDuration(phase.atMs)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {extras.length === 0 ? null : (
          <details className="dshweb-status__details">
            <summary className="dshweb-status__summary">更多指标（块 I/O / 内核计数）</summary>
            <div className="dshweb-kit__rows" style={{ marginTop: 6 }}>
              {extras.map((row) => (
                <Row key={row.label} label={row.label} value={row.value} mono />
              ))}
            </div>
          </details>
        )}
      </Card>
    </div>
  );
}

interface SettingsProps {
  readonly draft: Draft | null;
  readonly configState: ConfigState | null;
  readonly configError: string | null;
  readonly status: MachineStatus | null;
  readonly busy: string | null;
  readonly probes: readonly ProbeResult[] | null;
  readonly onDraft: (draft: Draft) => void;
  readonly onSave: (draft: Draft) => void;
  readonly onReset: () => void;
  readonly onProbe: () => void;
}

function SettingsPane(props: SettingsProps): ReactNode {
  const { draft, configState, status } = props;
  if (draft === null || configState === null) {
    return (
      <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="settings">
        <p className="dshweb-kit__hint">{props.configError ?? "正在读取页面配置…"}</p>
      </div>
    );
  }
  const issues = validateDraft(draft);
  const issueOf = (field: string): string | undefined =>
    issues.find((issue) => issue.field === field)?.message;
  const update = (patch: Partial<Draft>): void => {
    props.onDraft({ ...draft, ...patch });
  };
  const dirty = isDraftDirty(draft, configState.config);
  const restartKeys = configState.restartRequired;
  const suggested =
    typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number"
      ? Math.max(1, Math.min(4, Math.floor(navigator.hardwareConcurrency / 2)))
      : null;

  const cpuOptions = [1, 2, 4, 8].map((value) => ({ value, label: String(value) }));
  if (!cpuOptions.some((option) => option.value === draft.cpus) && Number.isInteger(draft.cpus)) {
    cpuOptions.push({ value: draft.cpus, label: String(draft.cpus) });
  }
  const memoryOptions = [1024, 2048, 4096, 8192].map((value) => ({
    value,
    label: `${value / 1024} GiB`,
  }));
  if (
    !memoryOptions.some((option) => option.value === draft.memoryMiB) &&
    Number.isInteger(draft.memoryMiB)
  ) {
    memoryOptions.push({ value: draft.memoryMiB, label: formatGiB(draft.memoryMiB) });
  }

  const actualCpus = status?.vm?.cpus ?? null;
  const actualMemory = status?.vm?.memoryMiB ?? null;
  const actualDisk = status?.dataDisk?.sizeMiB ?? null;
  const actualNetwork = status?.network ?? null;
  const routeCount = Object.keys(actualNetwork?.routes ?? {}).length;
  let networkHint =
    actualNetwork === null
      ? "启动时应用；DSH 的 JS 本身在浏览器里跑，这只影响 guest 命令与宿主 Node 的出口。"
      : actualNetwork.applied === true
        ? (actualNetwork.servers?.length ?? 0) === 0 && routeCount > 0
          ? `本次启动只启用了 HTTP 路由回退 · ${String(routeCount)} 条（仅 HTTP:80）`
          : `本次启动已启用 wisp · ${String(actualNetwork.servers?.length ?? 0)} 个服务器` +
            (routeCount > 0 ? ` + ${String(routeCount)} 条 HTTP 路由` : "")
        : actualNetwork.mode === "wisp"
          ? "本次启动没有真正装上 wisp 网卡（缺少服务器或重启后生效）"
          : "本次启动关闭";
  if (actualNetwork?.source === "url") {
    networkHint += "；本次由 URL 覆盖，保存的配置未生效";
  }

  const probeList =
    props.probes !== null && props.probes.length > 0 ? (
      <div className="dshweb-status__probeList">
        {props.probes.map((result) => (
          <div key={result.server} className="dshweb-status__probe">
            <span className={result.ok ? "dshweb-status__probeOk" : "dshweb-status__probeBad"}>
              {result.ok ? "可连接" : "失败"}
            </span>
            <span className="dshweb-kit__mono">{result.server}</span>
            <span className="dshweb-kit__hint">
              {result.ok ? formatDuration(result.ms) : pick(result.error, "未知错误")}
            </span>
          </div>
        ))}
      </div>
    ) : null;

  return (
    <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="settings">
      {configState.warnings.length === 0 ? null : (
        <div className="dshweb-status__bannerStack">
          {configState.warnings.map((warning, index) => (
            <Banner key={index} kind="warn">
              {warning}
            </Banner>
          ))}
        </div>
      )}

      <Card dataGroup="计算" title="计算">
        <div className="dshweb-status__settingsGroup">
          <div className="dshweb-status__settingRow">
            <div className="dshweb-status__settingRowLabel">
              <b>vCPU</b>
              <span>
                {actualCpus === null ? "本次启动：—" : `本次启动：${String(actualCpus)} 核`}
              </span>
            </div>
            <Field
              dataField="cpus"
              label="分配核数"
              value={`${String(draft.cpus)} 核`}
              hint={`guest 只做文件与进程后端；${
                suggested === null
                  ? "建议不超过宿主线程数的一半。"
                  : `建议 ${String(suggested)} 核（宿主 ${String(navigator.hardwareConcurrency)} 线程）。`
              }`}
              error={issueOf("cpus")}
            >
              <ChoiceGroup
                label="vCPU"
                field="cpus"
                value={draft.cpus}
                options={cpuOptions}
                onChange={(value) => {
                  update({ cpus: value });
                }}
              />
            </Field>
          </div>

          <div className="dshweb-status__settingRow">
            <div className="dshweb-status__settingRowLabel">
              <b>内存</b>
              <span>
                {actualMemory === null ? "本次启动：—" : `本次启动：${formatGiB(actualMemory)}`}
              </span>
            </div>
            <Field
              dataField="memory"
              label="guest 内存"
              value={formatGiB(draft.memoryMiB)}
              hint="分配失败时内核会回退到更小的内存；实际值以概览为准。"
              error={issueOf("memory")}
            >
              <ChoiceGroup
                label="内存"
                field="memory"
                value={draft.memoryMiB}
                options={memoryOptions}
                onChange={(value) => {
                  update({ memoryMiB: value });
                }}
              />
            </Field>
          </div>
        </div>
      </Card>

      <Card dataGroup="数据盘" title="数据盘">
        <div className="dshweb-status__settingRow">
          <div className="dshweb-status__settingRowLabel">
            <b>容量</b>
            <span>{actualDisk === null ? "当前：—" : `当前盘：${formatGiB(actualDisk)}`}</span>
          </div>
          <Field
            dataField="disk"
            label="数据盘大小"
            hint="/data 持久化在本浏览器；盘只增不减，新盘是稀疏文件，占用按实际写入计算。"
            error={issueOf("disk")}
          >
            <div className="dshweb-kit__actions">
              <input
                className="dshweb-kit__input"
                style={{ maxWidth: 140 }}
                type="number"
                min={4}
                max={64}
                step={1}
                value={draft.dataDiskGiB}
                aria-label="数据盘大小（GiB）"
                data-dshweb-input="disk-size"
                onChange={(event) => {
                  update({ dataDiskGiB: Number(event.target.value) });
                }}
              />
              <span className="dshweb-kit__value">GiB</span>
            </div>
          </Field>
        </div>
      </Card>

      <Card
        dataGroup="网络"
        title="网络"
        aside={actualNetwork?.applied === true ? "wisp 已生效" : undefined}
      >
        <div className="dshweb-status__settingsGroup">
          <div className="dshweb-status__settingRow">
            <div className="dshweb-status__settingRowLabel">
              <b>wisp 网络</b>
              <span>{draft.networkMode === "wisp" ? "已启用" : "已关闭"}</span>
            </div>
            <div className="dshweb-kit__field">
              <div className="dshweb-kit__actions">
                <Switch
                  checked={draft.networkMode === "wisp"}
                  label="启用 wisp 网络"
                  dataField="network"
                  onChange={(checked) => {
                    update({ networkMode: checked ? "wisp" : "off" });
                  }}
                />
                <span className="dshweb-kit__hint">
                  {draft.networkMode === "wisp"
                    ? "经 wisp 服务器为 guest 与宿主 Node 提供出口"
                    : "guest 不装网卡"}
                </span>
              </div>
            </div>
          </div>

          {draft.networkMode === "wisp" ? (
            <div className="dshweb-kit__field" data-dshweb-field="servers">
              <span className="dshweb-kit__label">wisp 服务器</span>
              <textarea
                className="dshweb-kit__textarea"
                value={draft.wispText}
                placeholder="wss://wisp.example.com/"
                spellCheck={false}
                aria-label="wisp 服务器地址（每行一个）"
                onChange={(event) => {
                  update({ wispText: event.target.value });
                }}
              />
              <p className="dshweb-kit__hint">多个地址每行一个；启动时竞速。最多 8 个。</p>
              {issueOf("servers") === undefined ? null : (
                <p className="dshweb-kit__error" role="alert">
                  {issueOf("servers")}
                </p>
              )}
            </div>
          ) : null}

          {draft.networkMode === "wisp" ? (
            <div className="dshweb-kit__field" data-dshweb-field="doh">
              <span className="dshweb-kit__label">DNS over HTTPS</span>
              <div className="dshweb-kit__actions">
                <select
                  className="dshweb-kit__select"
                  style={{ maxWidth: 220 }}
                  value={draft.dohMode}
                  aria-label="DNS over HTTPS 模式"
                  data-dshweb-input="doh"
                  onChange={(event) => {
                    update({ dohMode: event.target.value as Draft["dohMode"] });
                  }}
                >
                  <option value="auto">自动（AliDNS）</option>
                  <option value="off">关闭</option>
                  <option value="custom">自定义</option>
                </select>
                {draft.dohMode === "custom" ? (
                  <input
                    className="dshweb-kit__input"
                    style={{ flex: "1 1 220px", minWidth: 200 }}
                    type="url"
                    value={draft.dohCustom}
                    placeholder="https://doh.example.com/dns-query"
                    aria-label="DoH 地址"
                    onChange={(event) => {
                      update({ dohCustom: event.target.value });
                    }}
                  />
                ) : null}
              </div>
              {issueOf("doh") === undefined ? null : (
                <p className="dshweb-kit__error" role="alert">
                  {issueOf("doh")}
                </p>
              )}
            </div>
          ) : null}

          <p className="dshweb-kit__hint">{networkHint}</p>
          {draft.networkMode === "wisp" ? (
            <div className="dshweb-kit__actions">
              <Button
                variant="secondary"
                size="small"
                dataAction="probe"
                disabled={props.busy !== null}
                onClick={props.onProbe}
              >
                {props.busy === "probe" ? "测试中…" : "测试连接"}
              </Button>
              <span className="dshweb-kit__hint">
                从页面发起 WebSocket 握手；能连上不等于内核一定能经它出网。
              </span>
            </div>
          ) : null}
          {probeList}
        </div>
      </Card>

      <div className="dshweb-status__saveBar">
        <span className="dshweb-status__saveStatus">
          {dirty
            ? "有未保存的修改"
            : restartKeys.length > 0
              ? "已保存，重启后生效"
              : "设置已是最新"}
        </span>
        <Button
          variant="secondary"
          dataAction="reset"
          disabled={props.busy !== null}
          onClick={props.onReset}
        >
          恢复默认
        </Button>
        <Button
          variant="primary"
          dataAction="save"
          disabled={props.busy !== null || !dirty || issues.length > 0}
          onClick={() => {
            props.onSave(draft);
          }}
        >
          {props.busy === "save" ? "保存中…" : "保存设置"}
        </Button>
      </div>
    </div>
  );
}

interface DataProps {
  readonly status: MachineStatus | null;
  readonly metrics: VmMetrics | null;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onExport: () => void;
  readonly onImport: (file: File) => void;
  readonly onClear: () => void;
}

function DataPane(props: DataProps): ReactNode {
  const { status, metrics } = props;
  const guest = metrics?.guest ?? null;
  const disk = status?.dataDisk ?? null;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const facts: Array<{
    label: string;
    value: string;
    tone?: "ok" | "warn" | "bad";
    mono?: boolean;
  }> = [];
  if (disk !== null) {
    facts.push({
      label: "租约模式",
      value:
        disk.mode === "persistent"
          ? "持久盘（本页持有租约）"
          : disk.mode === "snapshot"
            ? "临时盘（另一标签页持有持久盘）"
            : "—",
      tone: disk.mode === "persistent" ? "ok" : disk.mode === "snapshot" ? "warn" : undefined,
    });
    facts.push({
      label: "持久化",
      value: disk.persistent === true ? "是" : "否（改动不会保留）",
      tone: disk.persistent === true ? "ok" : "warn",
    });
    facts.push({ label: "实际容量", value: formatMiB(disk.sizeMiB) });
    facts.push({
      label: "已用",
      value: typeof guest?.diskUsedMiB === "number" ? formatMiB(guest.diskUsedMiB) : "—",
    });
    facts.push({ label: "盘身份", value: pick(disk.identity, "—"), mono: true });
    facts.push({
      label: "存储配额",
      value:
        disk.storagePersisted === null
          ? "未申请（页面还没问 navigator.storage.persist）"
          : disk.storagePersisted === true
            ? "已持久化"
            : "未持久化",
      tone: disk.storagePersisted === true ? "ok" : undefined,
    });
    if (typeof disk.notice === "string" && disk.notice !== "") {
      facts.push({ label: "提示", value: disk.notice, tone: "warn" });
    }
  }

  const onFileChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const input = event.target;
    const file = input.files?.[0];
    if (file === undefined) return;
    input.value = "";
    props.onImport(file);
  };

  const clear = (): void => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    props.onClear();
  };

  return (
    <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="data">
      <Card dataGroup="数据盘" title="数据盘">
        {facts.length === 0 ? (
          <p className="dshweb-kit__hint">正在读取数据盘状态…</p>
        ) : (
          <div className="dshweb-kit__rows">
            {facts.map((row) => (
              <Row
                key={row.label}
                label={row.label}
                value={row.value}
                tone={row.tone}
                mono={row.mono}
              />
            ))}
          </div>
        )}
      </Card>

      <Card dataGroup="操作" title="操作" aside={props.busy === null ? undefined : "处理中…"}>
        <div className="dshweb-kit__actions" data-dshweb-actions="">
          <Button
            variant="secondary"
            dataAction="refresh"
            disabled={props.busy !== null}
            onClick={props.onRefresh}
          >
            刷新
          </Button>
          <Button
            variant="primary"
            dataAction="export"
            disabled={props.busy !== null}
            onClick={props.onExport}
          >
            {props.busy === "export" ? "导出中…" : "导出数据盘"}
          </Button>
          <Button
            variant="secondary"
            dataAction="import"
            disabled={props.busy !== null}
            onClick={() => {
              fileRef.current?.click();
            }}
          >
            {props.busy === "import" ? "导入中…" : "导入数据盘"}
          </Button>
          <Button
            variant="danger"
            dataAction={confirmClear ? "clear-confirm" : "clear"}
            disabled={props.busy !== null}
            onClick={clear}
          >
            {props.busy === "clear"
              ? "清空中…"
              : confirmClear
                ? "确认清空（不可恢复）"
                : "清空数据"}
          </Button>
          {confirmClear ? (
            <Button
              variant="secondary"
              dataAction="clear-cancel"
              onClick={() => setConfirmClear(false)}
            >
              取消
            </Button>
          ) : null}
          <input
            ref={fileRef}
            type="file"
            accept=".kwsparse,.img,.bin,application/octet-stream"
            style={{ display: "none" }}
            data-dshweb-status-file=""
            onChange={onFileChange}
          />
        </div>
        <p className="dshweb-kit__hint">
          导出只包含已提交的块（运行中最新写入可能不在文件里）；导入会用 .kwsparse
          覆盖持久盘并自动重启； 清空复用控制面的 clearData，删除发生在下一次页面启动、创建 Worker
          之前。
        </p>
      </Card>
    </div>
  );
}

export function StatusSection(): ReactNode {
  const [tab, setTab] = useState("overview");
  const [status, setStatus] = useState<MachineStatus | null>(null);
  const [metrics, setMetrics] = useState<VmMetrics | null>(null);
  const [history, setHistory] = useState<readonly HistoryPoint[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [configState, setConfigState] = useState<ConfigState | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [probes, setProbes] = useState<readonly ProbeResult[] | null>(null);
  const [confirmRestart, setConfirmRestart] = useState(false);

  const pushHistory = (value: VmMetrics): void => {
    const guest = value.guest;
    const memPct =
      typeof guest.memoryUsedMiB === "number" &&
      typeof guest.memoryTotalMiB === "number" &&
      guest.memoryTotalMiB > 0
        ? (guest.memoryUsedMiB / guest.memoryTotalMiB) * 100
        : null;
    const diskPct =
      typeof guest.diskUsedMiB === "number" &&
      typeof guest.diskTotalMiB === "number" &&
      guest.diskTotalMiB > 0
        ? (guest.diskUsedMiB / guest.diskTotalMiB) * 100
        : null;
    const point: HistoryPoint = {
      t: typeof value.timestamp === "number" ? value.timestamp : Date.now(),
      cpu: typeof guest.cpuBusyPct === "number" ? guest.cpuBusyPct : null,
      mem: memPct,
      disk: diskPct,
    };
    setHistory((previous) => {
      const next = [...previous, point];
      return next.length > HISTORY_LIMIT ? next.slice(next.length - HISTORY_LIMIT) : next;
    });
  };

  const pull = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const control = resolveControl();
    if (control === undefined) {
      setLoadError(CONTROL_MISSING);
      return;
    }
    control("status").then(
      (value) => {
        setStatus(value as MachineStatus);
        setLoadError(null);
      },
      (error: unknown) => {
        setLoadError(errorText(error));
      },
    );
    control("metrics").then(
      (value) => {
        const metricsValue = value as VmMetrics;
        setMetrics(metricsValue);
        setMetricsError(null);
        pushHistory(metricsValue);
      },
      (error: unknown) => {
        setMetricsError(errorText(error));
      },
    );
  };

  useEffect(() => {
    let disposed = false;
    const tick = (): void => {
      if (!disposed) pull();
    };
    tick();
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
    // 轮询只注册一次；pull 只依赖稳定的 setState 与 window。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const control = resolveControl();
    if (control === undefined) {
      setConfigError(CONTROL_MISSING);
      return undefined;
    }
    let disposed = false;
    control("config.get").then(
      (value) => {
        if (disposed) return;
        const state = value as ConfigState;
        setConfigState(state);
        setDraft(draftFromConfig(state.config));
        setConfigError(null);
      },
      (error: unknown) => {
        if (!disposed) setConfigError(errorText(error));
      },
    );
    return () => {
      disposed = true;
    };
  }, []);

  const requireControl = (): Control | undefined => {
    const control = resolveControl();
    if (control === undefined) setActionError(CONTROL_MISSING);
    return control;
  };

  const save = (nextDraft: Draft): void => {
    const control = requireControl();
    if (control === undefined) return;
    const issues = validateDraft(nextDraft);
    if (issues.length > 0) {
      setActionError(issues[0]?.message ?? "设置不合法");
      return;
    }
    setBusy("save");
    setActionError(null);
    setNotice(null);
    control("config.set", draftToPatch(nextDraft)).then(
      (value) => {
        const result = value as ConfigState & { changed?: readonly string[] };
        setBusy(null);
        setConfigState(result);
        setDraft(draftFromConfig(result.config));
        const changed = result.changed ?? [];
        if (changed.length === 0) {
          setNotice({ kind: "info", text: "设置没有变化，无需保存。" });
          return;
        }
        const keys = result.restartRequired ?? [];
        const suffix = keys.length
          ? `其中 ${keys.map((key) => RESTART_LABELS[key] ?? key).join("、")} 需要重启页面后生效。`
          : "已立即生效。";
        setNotice(
          result.persisted === false
            ? { kind: "warn", text: "已保存，但浏览器拒绝写入 localStorage：只在本次页面存活。" }
            : { kind: "ok", text: `设置已保存。${suffix}` },
        );
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(`保存失败：${errorText(error)}`);
      },
    );
  };

  const reset = (): void => {
    if (configState === null) return;
    setDraft(draftFromConfig(configState.defaults));
    setNotice({ kind: "info", text: "已填入默认值；点「保存设置」后生效。" });
  };

  const restart = (): void => {
    if (!confirmRestart) {
      setConfirmRestart(true);
      return;
    }
    const control = requireControl();
    if (control === undefined) return;
    setConfirmRestart(false);
    setBusy("restart");
    setActionError(null);
    control("restart").then(
      () => {
        setBusy(null);
        setNotice({ kind: "info", text: "正在重启页面…" });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(`重启失败：${errorText(error)}`);
      },
    );
  };

  const probe = (): void => {
    if (draft === null) return;
    const control = requireControl();
    if (control === undefined) return;
    const servers = parseServers(draft.wispText);
    if (servers.length === 0) {
      setActionError("先填写至少一个 wisp 服务器地址");
      return;
    }
    setBusy("probe");
    setActionError(null);
    setProbes(null);
    control("network.probe", { servers }).then(
      (value) => {
        const result = value as { results?: readonly ProbeResult[] };
        setBusy(null);
        setProbes(Array.isArray(result?.results) ? result.results : []);
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(`测试失败：${errorText(error)}`);
      },
    );
  };

  const exportDisk = (): void => {
    const control = requireControl();
    if (control === undefined) return;
    setBusy("export");
    setActionError(null);
    setNotice(null);
    control("exportDataDisk", { download: true }).then(
      (value) => {
        const result = value as { filename?: string; sizeBytes?: number };
        setBusy(null);
        setNotice({
          kind: "ok",
          text:
            "已导出数据盘" +
            (typeof result.filename === "string" ? `：${result.filename}` : "") +
            (typeof result.sizeBytes === "number" ? `（${formatBytes(result.sizeBytes)}）` : "") +
            "；下载由页面触发，导出只包含已提交的块。",
        });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(`导出失败：${errorText(error)}`);
      },
    );
  };

  const importDisk = (file: File): void => {
    const control = requireControl();
    if (control === undefined) return;
    setBusy("import");
    setActionError(null);
    setNotice(null);
    control("importDataDisk", file).then(
      (value) => {
        const result = value as { blocks?: number; sizeBytes?: number };
        setBusy(null);
        setNotice({
          kind: "ok",
          text:
            "已导入数据盘" +
            (typeof result.blocks === "number"
              ? `（${String(result.blocks)} 块${typeof result.sizeBytes === "number" ? ` / ${formatBytes(result.sizeBytes)}` : ""}）`
              : "") +
            "；页面即将自动重启。",
        });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(`导入失败：${errorText(error)}`);
      },
    );
  };

  const clearDisk = (): void => {
    const control = requireControl();
    if (control === undefined) return;
    setBusy("clear");
    setActionError(null);
    setNotice(null);
    control("clearData").then(
      (value) => {
        const result = value as { url?: string };
        setBusy(null);
        setNotice({
          kind: "ok",
          text:
            "已安排清空：页面将重启并清理数据盘，删除发生在下一次启动、创建 Worker 之前。" +
            (typeof result.url === "string" ? `（${result.url}）` : ""),
        });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(`清空失败：${errorText(error)}`);
      },
    );
  };

  let failureText: string | null = null;
  if (status !== null) {
    if (typeof status.failure === "string" && status.failure !== "") failureText = status.failure;
    else if (typeof status.dsh?.failure === "string" && status.dsh.failure !== "")
      failureText = status.dsh.failure;
  }
  const phase = status?.phase ?? null;
  const phaseTone = phase === "live" ? "ok" : phase === "failed" ? "bad" : "warn";
  const pendingRestart = configState?.restartRequired ?? status?.restartRequired ?? [];

  const restartAction = (
    <Button
      variant="secondary"
      size="small"
      dataAction="restart"
      disabled={busy !== null}
      onClick={restart}
    >
      {busy === "restart" ? "重启中…" : confirmRestart ? "确认重启" : "立即重启"}
    </Button>
  );

  const banners: ReactNode[] = [];
  if (failureText !== null) {
    banners.push(
      <Banner key="failure" kind="bad">
        页面报告失败：{failureText}
      </Banner>,
    );
  }
  if (actionError !== null) {
    banners.push(
      <Banner key="action" kind="bad">
        {actionError}
      </Banner>,
    );
  }
  if (loadError !== null) {
    banners.push(
      <Banner key="load" kind="bad">
        {(status === null ? "" : "状态读取失败（下面保留最后一次成功快照）：") + loadError}
      </Banner>,
    );
  }
  if (pendingRestart.length > 0) {
    banners.push(
      <Banner key="restart" kind="warn" action={restartAction}>
        已保存的设置需要重启页面后生效：
        {pendingRestart.map((key) => RESTART_LABELS[key] ?? key).join("、")}
      </Banner>,
    );
  }
  if (notice !== null) {
    banners.push(
      <Banner key="notice" kind={notice.kind}>
        {notice.text}
      </Banner>,
    );
  }

  let content: ReactNode;
  if (tab === "settings") {
    content = (
      <SettingsPane
        draft={draft}
        configState={configState}
        configError={configError}
        status={status}
        busy={busy}
        probes={probes}
        onDraft={setDraft}
        onSave={save}
        onReset={reset}
        onProbe={probe}
      />
    );
  } else if (tab === "data") {
    content = (
      <DataPane
        status={status}
        metrics={metrics}
        busy={busy}
        onRefresh={pull}
        onExport={exportDisk}
        onImport={importDisk}
        onClear={clearDisk}
      />
    );
  } else if (tab === "about") {
    content = <AboutPane version={status === null ? "dev" : pick(status.version, "dev")} />;
  } else {
    content = (
      <OverviewPane
        status={status}
        metrics={metrics}
        history={history}
        metricsError={metricsError}
      />
    );
  }

  return (
    <section className="dshweb-status" data-dshweb-status="" aria-label="DSH in Browser">
      <style data-plugin-css={STYLE_ID}>{STYLE_TEXT}</style>
      <div className="dshweb-status__head">
        <h2 className="dshweb-status__title">DSH in Browser</h2>
        <p className="dshweb-status__intro">
          浏览器里的 Linux 后端：为 DSH
          提供文件、进程与网络能力。这里查看运行状态、调整资源与数据盘。
        </p>
        <div className="dshweb-status__meta">
          <span className="dshweb-status__state">
            <i className={`dshweb-status__dot dshweb-status__dot--${phaseTone}`} />
            {PHASE_TEXT[phase ?? ""] ?? "读取中…"}
          </span>
          <span>运行 {status === null ? "—" : formatUptime(status.uptimeMs)}</span>
          <span>v{status === null ? "—" : pick(status.version, "dev")}</span>
          <span>数据盘 {status?.dataDisk ? formatGiB(status.dataDisk.sizeMiB) : "—"}</span>
        </div>
      </div>
      {banners.length === 0 ? null : <div className="dshweb-status__bannerStack">{banners}</div>}
      <Tabs tabs={TABS} active={tab} onChange={setTab} label="DSH in Browser 面板" />
      {content}
    </section>
  );
}

/** 导出给测试：样式必须同时包含共享控件与状态页布局。 */
export const STYLE_TEXT = `${BASE_CSS}\n${statusCss}`;
