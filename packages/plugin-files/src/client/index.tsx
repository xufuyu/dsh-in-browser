/**
 * `@dshweb/files` 的浏览器半边；`lib/client.js` 是单文件经典脚本，运行时只 `require("react")`。
 *
 * 接管官方 `files` tab 而不另开一个：右侧栏 tab 注册表允许同一 kind 同时有一个 `builtin` 与
 * 一个 `priority: "extension"`，extension 生效、builtin 被遮蔽、extension 卸载后 builtin 自动
 * 恢复。代价：官方通过 `sidebar.right.tab.files.actions` 贡献的按钮不会出现。
 */
import React, { type ReactNode } from "react";
import { FilesPanel } from "./app.tsx";
import { publishOpenPath, subscribeOpenPath } from "./bridge.ts";
import * as model from "./model.ts";

/** 只依赖 slot、右侧栏 tab 注册表与右侧栏服务；文件 I/O 走页面控制面。 */
export const inject = ["slots", "sidebarRightTabs", "sidebarRight"] as const;

interface PluginContext {
  readonly slots: {
    inject(key: string, run: () => unknown): unknown;
    register(options: Record<string, unknown>, component: unknown): unknown;
  };
  readonly sidebarRightTabs: {
    register(options: Record<string, unknown>): unknown;
  };
  readonly sidebarRight?: {
    openTab(kind: string, options?: Record<string, unknown>): void;
  };
  effect(run: () => unknown, label?: string): unknown;
}

const PLUGIN_ID = "@dshweb/files";
/** 官方文件页的 kind；`priority: "extension"` 让我们成为生效实现。 */
const FILES_KIND = "files";

/** tab 标题；真正的页面内容由 `sidebar.right.pane.tab` 的 keyed slot 决定。 */
function FilesTitle(): ReactNode {
  return <span className="df-title">文件</span>;
}

export function apply(ctx: PluginContext): void {
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: PLUGIN_ID,
        kind: FILES_KIND,
        priority: "extension",
        title: () => "文件",
        guide: [
          {
            id: "workspace",
            // 官方注册的快捷键（workspace.files）打开的还是同一个 kind，会落到我们。
            commandId: "workspace.files",
            order: 10,
            title: () => "文件",
            description: () => "浏览与编辑 guest 里的文件",
          },
        ],
      }),
    "dshweb-files: takeover files tab",
  );

  ctx.slots.inject("sidebar.right.pane.tab", () =>
    ctx.slots.register({ name: "sidebar.right.pane.tab", key: PLUGIN_ID }, FilesPanel),
  );
  ctx.slots.inject("sidebar.right.pane.tab.title", () =>
    ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: PLUGIN_ID }, FilesTitle),
  );

  // 页面（父窗口）收到 guest 的 `xdg-open` 后会把请求投进来。先确保文件页打开，
  // 再交给桥派发；面板没挂载时桥会排队。
  ctx.effect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown; path?: unknown } | undefined;
      if (data?.type !== "dshweb-open-path" || typeof data.path !== "string" || data.path === "") {
        return;
      }
      // 先确保文件页打开；打开失败不能吞掉请求（面板可能已经挂着）。
      try {
        ctx.sidebarRight?.openTab(FILES_KIND);
      } catch {
        // 没有右侧栏服务（测试/裁剪环境）：直接派发，已挂载的面板仍然能处理。
      }
      publishOpenPath(data.path);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, "dshweb-files: xdg-open requests");
}

/** 测试/调试面（cordis 不读多余键）。 */
export const __internals = {
  PLUGIN_ID,
  FILES_KIND,
  FilesTitle,
  FilesPanel,
  model,
  publishOpenPath,
  subscribeOpenPath,
};
