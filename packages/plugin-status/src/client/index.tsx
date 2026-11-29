/**
 * `@dshweb/status` 的浏览器半边。源码在 `src/client/`，由 `packages/image` 的
 * `build/client-bundles.ts` 打成 `lib/client.js`：单文件经典脚本、只 `require('react')`。
 */
import { StatusSection, STYLE_TEXT } from "./app.tsx";
import { errorText, resolveControl } from "./api.ts";
import {
  TABS,
  describeStatus,
  draftFromConfig,
  draftToPatch,
  isDraftDirty,
  parseServers,
  validateDraft,
} from "./model.ts";
import { formatBytes, formatDuration, formatGiB, formatUptime } from "@dshweb/plugin-kit";

const SECTION_ID = "dshweb";
const SECTION_ORDER = 25;
const SECTION_LABEL = "DSH in Browser";
const STYLE_ID = "@dshweb/status/SettingsSection.module.css";
const POLL_INTERVAL_MS = 2000;
const HISTORY_LIMIT = 60;
const CONTROL_MISSING =
  "control plane unavailable: cannot read parent.__dshwebBridge.control. " +
  "This plugin needs the DSHWeb page shell; a standalone DSH frontend has no such bridge.";

interface PluginContext {
  readonly slots: {
    inject(key: string, run: () => unknown): unknown;
    register(options: Record<string, unknown>, component: unknown): unknown;
  };
}

export function apply(ctx: PluginContext): void {
  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: SECTION_ID,
        order: SECTION_ORDER,
        label: SECTION_LABEL,
      },
      StatusSection,
    ),
  );
}

export const inject = ["slots"] as const;

/** 测试/调试面（cordis 不读多余键）。 */
export const __internals = {
  SECTION_ID,
  SECTION_ORDER,
  SECTION_LABEL,
  POLL_INTERVAL_MS,
  HISTORY_LIMIT,
  STYLE_ID,
  STYLE_TEXT,
  CONTROL_MISSING,
  TABS,
  StatusSection,
  describeStatus,
  draftFromConfig,
  draftToPatch,
  parseServers,
  validateDraft,
  isDraftDirty,
  resolveControl,
  errorText,
  formatUptime,
  formatDuration,
  formatBytes,
  formatGiB,
};
