import React, { useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import baseCss from "./base.css";

/** 共享控件样式（`<style>` 文本）。 */
export const BASE_CSS = baseCss;

export function cx(...parts: ReadonlyArray<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === "string" && part !== "").join(" ");
}

// 格式化

export function formatUptime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  const total = Math.floor(ms / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 1000)} s`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatMiB(mib: number | null | undefined): string {
  if (typeof mib !== "number" || !Number.isFinite(mib)) return "—";
  return `${Math.round(mib)} MiB`;
}

export function formatGiB(mib: number | null | undefined): string {
  if (typeof mib !== "number" || !Number.isFinite(mib) || mib < 0) return "—";
  if (mib < 1024) return formatMiB(mib);
  const gib = mib / 1024;
  const rounded = gib >= 10 ? Math.round(gib) : Math.round(gib * 10) / 10;
  return `${rounded} GiB`;
}

export function formatClock(timestamp: number | null | undefined): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "—";
  try {
    return new Date(timestamp).toLocaleTimeString();
  } catch {
    return "—";
  }
}

export function pick<T>(value: T | null | undefined | "", fallback: T): T {
  return value === undefined || value === null || value === "" ? fallback : value;
}

// 控件

export interface ButtonProps {
  readonly children: ReactNode;
  readonly variant?: "primary" | "secondary" | "danger";
  readonly size?: "normal" | "small";
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  readonly dataAction?: string;
  readonly title?: string;
}

export function Button(props: ButtonProps): ReactNode {
  const classes = cx(
    "dshweb-kit__button",
    props.variant === undefined ? undefined : `dshweb-kit__button--${props.variant}`,
    props.size === "small" ? "dshweb-kit__button--small" : undefined,
  );
  return (
    <button
      type="button"
      className={classes}
      disabled={props.disabled}
      title={props.title}
      data-dshweb-action={props.dataAction}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export interface IconButtonProps {
  readonly label: string;
  readonly children: ReactNode;
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  readonly dataAction?: string;
}

export function IconButton(props: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      className="dshweb-kit__iconButton"
      aria-label={props.label}
      title={props.label}
      disabled={props.disabled}
      data-dshweb-action={props.dataAction}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export interface CardProps {
  readonly title?: string;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly dataGroup?: string;
}

export function Card(props: CardProps): ReactNode {
  return (
    <section
      className={cx("dshweb-kit__card", props.className)}
      data-dshweb-group={props.dataGroup}
    >
      {props.title === undefined ? null : (
        <div className="dshweb-kit__cardHead">
          <h3 className="dshweb-kit__cardTitle">{props.title}</h3>
          {props.aside === undefined ? null : (
            <span className="dshweb-kit__aside">{props.aside}</span>
          )}
        </div>
      )}
      {props.children}
    </section>
  );
}

export interface RowProps {
  readonly label: string;
  readonly value: ReactNode;
  readonly mono?: boolean;
  readonly tone?: "ok" | "warn" | "bad";
  readonly dataRow?: string;
}

export function Row(props: RowProps): ReactNode {
  return (
    <div className="dshweb-kit__row" data-dshweb-row={props.dataRow ?? props.label}>
      <span className="dshweb-kit__rowLabel">{props.label}</span>
      <span
        className={cx(
          "dshweb-kit__rowValue",
          props.mono === true ? "dshweb-kit__rowValue--mono" : undefined,
          props.tone === undefined ? undefined : `dshweb-kit__rowValue--${props.tone}`,
        )}
      >
        {props.value}
      </span>
    </div>
  );
}

export interface FieldProps {
  readonly label: string;
  readonly value?: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: ReactNode;
  readonly children: ReactNode;
  readonly dataField?: string;
}

export function Field(props: FieldProps): ReactNode {
  return (
    <div className="dshweb-kit__field" data-dshweb-field={props.dataField}>
      <div className="dshweb-kit__fieldHead">
        <span className="dshweb-kit__label">{props.label}</span>
        {props.value === undefined ? null : (
          <span className="dshweb-kit__value">{props.value}</span>
        )}
      </div>
      {props.children}
      {props.hint === undefined ? null : <p className="dshweb-kit__hint">{props.hint}</p>}
      {props.error === undefined ? null : (
        <p className="dshweb-kit__error" role="alert">
          {props.error}
        </p>
      )}
    </div>
  );
}

export interface TabItem {
  readonly key: string;
  readonly label: string;
}

export interface TabsProps {
  readonly tabs: readonly TabItem[];
  readonly active: string;
  readonly onChange: (key: string) => void;
  readonly label?: string;
}

export function Tabs(props: TabsProps): ReactNode {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % props.tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + props.tabs.length) % props.tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = props.tabs.length - 1;
    else return;
    event.preventDefault();
    props.onChange(props.tabs[next]?.key ?? props.active);
    refs.current[next]?.focus();
  };
  return (
    <div className="dshweb-kit__tabs" role="tablist" aria-label={props.label ?? "面板"}>
      {props.tabs.map((item, index) => {
        const active = item.key === props.active;
        return (
          <button
            key={item.key}
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            role="tab"
            className="dshweb-kit__tab"
            aria-selected={active}
            data-active={active ? "true" : undefined}
            data-dshweb-tab={item.key}
            tabIndex={active ? 0 : -1}
            onClick={() => {
              props.onChange(item.key);
            }}
            onKeyDown={(event) => {
              onKeyDown(event, index);
            }}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export interface ChoiceOption<T extends number | string> {
  readonly value: T;
  readonly label: string;
}

export interface ChoiceGroupProps<T extends number | string> {
  readonly label: string;
  readonly field: string;
  readonly value: T;
  readonly options: ReadonlyArray<ChoiceOption<T>>;
  readonly onChange: (value: T) => void;
}

export function ChoiceGroup<T extends number | string>(props: ChoiceGroupProps<T>): ReactNode {
  return (
    <div className="dshweb-kit__choices" role="radiogroup" aria-label={props.label}>
      {props.options.map((option) => {
        const active = option.value === props.value;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            className="dshweb-kit__choice"
            aria-checked={active}
            data-active={active ? "true" : undefined}
            data-dshweb-choice={props.field}
            onClick={() => {
              props.onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export interface SwitchProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly disabled?: boolean;
  readonly dataField?: string;
}

export function Switch(props: SwitchProps): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      className="dshweb-kit__switch"
      aria-checked={props.checked}
      aria-label={props.label}
      data-dshweb-field={props.dataField}
      disabled={props.disabled}
      onClick={() => {
        props.onChange(!props.checked);
      }}
    />
  );
}

export interface MeterProps {
  readonly used: number;
  readonly total: number;
  readonly label: string;
}

export function Meter(props: MeterProps): ReactNode {
  const ratio = props.total > 0 ? props.used / props.total : 0;
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  const tone = pct >= 95 ? "bad" : pct >= 85 ? "warn" : undefined;
  return (
    <div
      className="dshweb-kit__meter"
      role="progressbar"
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
    >
      <div
        className={cx(
          "dshweb-kit__meterFill",
          tone === undefined ? undefined : `dshweb-kit__meterFill--${tone}`,
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export interface BannerProps {
  readonly kind: "bad" | "warn" | "ok" | "info";
  readonly children: ReactNode;
  readonly action?: ReactNode;
  readonly title?: string;
}

export function Banner(props: BannerProps): ReactNode {
  return (
    <div
      className={`dshweb-kit__banner dshweb-kit__banner--${props.kind}`}
      role={props.kind === "bad" ? "alert" : "status"}
      data-dshweb-banner={props.kind}
      title={props.title}
    >
      <span>{props.children}</span>
      {props.action}
    </div>
  );
}

export interface SparklineProps<T> {
  readonly points: readonly T[];
  readonly get: (point: T) => number | null | undefined;
  readonly label: string;
  readonly emptyText?: string;
  readonly style?: CSSProperties;
}

export function Sparkline<T>(props: SparklineProps<T>): ReactNode {
  let d = "";
  let pen = false;
  for (let index = 0; index < props.points.length; index += 1) {
    const value = props.get(props.points[index] as T);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      pen = false;
      continue;
    }
    const x = props.points.length > 1 ? (index / (props.points.length - 1)) * 100 : 0;
    const clamped = Math.max(0, Math.min(100, value));
    const y = 28 - (clamped / 100) * 26;
    d += `${pen ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`;
    pen = true;
  }
  if (d === "") {
    return <div className="dshweb-kit__sparkEmpty">{props.emptyText ?? "还没有样本"}</div>;
  }
  return (
    <svg
      className="dshweb-kit__spark"
      viewBox="0 0 100 30"
      preserveAspectRatio="none"
      role="img"
      aria-label={props.label}
      style={props.style}
    >
      <line
        x1={0}
        y1={29.5}
        x2={100}
        y2={29.5}
        stroke="currentColor"
        strokeOpacity={0.12}
        vectorEffect="non-scaling-stroke"
      />
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

// 图标：内联 SVG，不依赖图标包。

interface IconProps {
  readonly size?: number;
}

export function IconChevronLeft({ size = 16 }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M10 3.5 5.5 8l4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconChevronRight({ size = 16 }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6 3.5 10.5 8 6 12.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconRefresh({ size = 16 }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M13 8a5 5 0 1 1-1.5-3.55M13 3v3.5H9.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconLink({ size = 16 }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6.5 9.5 9.5 6.5M5 11l-1 1a2.5 2.5 0 0 1-3.5-3.5L3.5 5.5a2.5 2.5 0 0 1 3.5 0M11 5l1-1a2.5 2.5 0 0 1 3.5 3.5L12.5 10.5a2.5 2.5 0 0 1-3.5 0"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconExternal({ size = 14 }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M9.5 2.5H13.5V6.5M13.5 2.5 7.5 8.5M6 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V10"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconGlobe({ size = 14 }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M2.5 8h11M8 2.5c1.6 1.6 2.4 3.5 2.4 5.5S9.6 11.9 8 13.5C6.4 11.9 5.6 10 5.6 8S6.4 4.1 8 2.5Z"
        stroke="currentColor"
        strokeWidth="1.1"
      />
    </svg>
  );
}

/** 侧边栏地址输入框：输入框 + 提交按钮。 */
export interface AddressInputProps {
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly goLabel: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly dataField?: string;
}

export function AddressInput(props: AddressInputProps): ReactNode {
  return (
    // 不要在这里再套一层 <form>：PreviewBody 的工具条本身就是 form，
    // HTML 不允许嵌套表单，浏览器会丢弃内层，Enter 提交行为随之变得不可靠。
    <div className="dshweb-kit__addressBox">
      <input
        ref={props.inputRef}
        className="dshweb-kit__address"
        value={props.value}
        aria-label={props.ariaLabel}
        placeholder={props.placeholder}
        spellCheck={false}
        data-dshweb-address={props.dataField}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      />
      <button
        type="button"
        className="dshweb-kit__addressGo"
        aria-label={props.goLabel}
        title={props.goLabel}
        onClick={props.onSubmit}
      >
        <IconLink />
      </button>
    </div>
  );
}
