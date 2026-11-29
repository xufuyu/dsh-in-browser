/**
 * `@dshweb/preview` 的浏览器半边：工具条 + iframe，用户只输入 URL。本机地址在
 * `address.ts` 里映射成 `/proxy/<port>`，这个内部实现不出现在 UI 里。
 * `lib/client.js` 由 `packages/image` 的 `build/client-bundles.ts` 打成单文件经典脚本，
 * 运行时只 `require('react')`。
 */
import { PreviewBody, PreviewTitle, STYLE_TEXT } from "./app.tsx";
import { displayUrlForLocal, initialUrlFromParams, resolvePreviewAddress } from "./address.ts";

/** 只依赖右侧边栏服务与 slot 服务；不需要页面控制面。 */
export const inject = ["slots", "sidebarRightTabs"] as const;

interface PluginContext {
  readonly slots: {
    inject(key: string, run: () => unknown): unknown;
    register(options: Record<string, unknown>, component: unknown): unknown;
  };
  readonly sidebarRightTabs: {
    register(options: Record<string, unknown>): unknown;
  };
  effect(run: () => unknown, label?: string): unknown;
}

const PLUGIN_ID = "@dshweb/preview";
const TAB_KIND = "preview";

export function apply(ctx: PluginContext): void {
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: PLUGIN_ID,
        kind: TAB_KIND,
        multiple: true,
        priority: "builtin",
        title: () => "预览",
        guide: [
          {
            id: "new",
            order: 35,
            title: () => "预览",
            description: () => "在侧边栏打开网页或本机服务",
          },
        ],
      }),
    "dshweb-preview: sidebar tab type",
  );

  ctx.slots.inject("sidebar.right.pane.tab", () =>
    ctx.slots.register({ name: "sidebar.right.pane.tab", key: PLUGIN_ID }, PreviewBody),
  );
  ctx.slots.inject("sidebar.right.pane.tab.title", () =>
    ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: PLUGIN_ID }, PreviewTitle),
  );
}

/** 测试/调试面（cordis 不读多余键）。 */
export const __internals = {
  PreviewBody,
  PreviewTitle,
  STYLE_TEXT,
  resolvePreviewAddress,
  initialUrlFromParams,
  displayUrlForLocal,
};
