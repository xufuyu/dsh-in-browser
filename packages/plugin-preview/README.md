# @dshweb/preview

DSH 右侧边栏的**预览** tab。交互对齐官方 `@deepseek-ai/dsh-client-ui-sidebar-browser`：

```text
┌ [←] [→] [⟳] [ 地址栏 ] [↗] ┐
│                            │
│  iframe / 空态 / 错误提示   │
└────────────────────────────┘
```

- **打开时是空态**，不会自动打开 DSH 自己，也不轮询任何页面控制面；
- 用户只输入 URL。本机地址（`localhost` / `127.0.0.1` / `[::1]` / `0.0.0.0` /
  `*.localhost`，必须带显式端口）会映射到同源 `/proxy/<port>/...`，**`/proxy` 不出现在
  UI 里**；其他 `http(s)` URL 直接作为 iframe `src`。
- 工具条只有后退/前进/刷新/地址/前往/在系统浏览器中打开。
- 外部页面用 `credentialless` iframe（页面壳是 COEP `require-corp`，否则跨源文档会被拦）；
  目标站点自己的 `X-Frame-Options`/CSP 仍可能拒绝，失败时显示真实原因。
- 历史是插件自己维护的栈：后退/前进只改 iframe `src`，**从不调用 `iframe.history.back()`**
  （会把顶层 DSHWeb 页面沿联合 session history 导航走）；刷新重建 iframe。

## 地址规则

| 输入                       | 结果                                                    |
| -------------------------- | ------------------------------------------------------- |
| `localhost:3000/a?x=1#h`   | `http://localhost:3000/a?x=1#h` → `/proxy/3000/a?x=1#h` |
| `8080/api`                 | `http://localhost:8080/api` → `/proxy/8080/api`         |
| `127.0.0.1:5173`           | 本机 → `/proxy/5173/`                                   |
| `https://example.com/x`    | 外部 → iframe 直接加载 `https://example.com/x`          |
| `example.com`              | 补 `https://`                                           |
| `https://localhost:3000`   | 拒绝：本机只支持 `http://`（预览通道是明文端口转发）    |
| `localhost`（无端口）      | 拒绝：本机地址需要显式端口                              |
| 应用自身 origin            | 拒绝：不能在预览里打开 DSH 自身                         |
| `ftp:` / 带用户名密码 / 空 | 拒绝并显示原因                                          |

本机地址的路径、查询串、hash 都保留；host 只用于显示（`/proxy` 按端口进 guest loopback）。
页面内跳转后，同源 iframe 的 `location` 可读，地址栏会还原成 `http://host:port/...`，
仍然不出现 `/proxy`。

## 契约与构建

- 包声明 `dsh.client.platform = "web"`、`exports["./client"]`、`dsh.bundle.patch`；
- `lib/client.js` 是**构建产物**：单文件经典脚本，入口 `src/client/index.tsx`；
- 源码 TSX，构建由 `packages/image/src/build/client-bundles.ts` 用 rolldown 完成：
  CJS 输出 + `factory(require)` 包壳、classic JSX、只 `require('react')`；
- `pnpm image:build` 会先重建插件的 `lib/client.js` 再装配镜像；单独重建用
  `pnpm client:build`，校验用 `pnpm client:check`。

注册：`kind: 'preview'`、`multiple: true`、guide 条目 order 35；两个 slot：
`sidebar.right.pane.tab` 与 `sidebar.right.pane.tab.title`。`inject: ['slots','sidebarRightTabs']`，
**不依赖页面控制面**。

## 验证

```bash
node --test "packages/plugin-preview/test/*.test.mjs"
pnpm typecheck
pnpm client:build && pnpm client:check
pnpm image:build && pnpm image:blob && pnpm --filter @dshweb/app worker:assets
```

真机手动验证（仓库当前没有提交 Playwright e2e）：右栏 → 预览 → 空态无 iframe；
输入 `localhost:<DSH 端口>` 后 iframe 经 `/proxy` 加载 DSH；输入 `https://example.com`
后 iframe 直连且 `credentialless`；地址栏始终不显示 `/proxy`。

## 已知限制

- `/proxy` 只到 guest 的 `127.0.0.1:<port>` 明文 HTTP/1.1；不支持 TLS、DNS、IPv6/UDP。
- 外部页面若 `X-Frame-Options: DENY/SAMEORIGIN` 或 CSP `frame-ancestors` 拒绝嵌入，
  浏览器不会给出可读错误（多数情况下连 `error` 事件都没有），只能看到空白/失败提示。
- 被预览的本机页面与页面壳**同源**，因此它能读 `parent.__dshwebBridge`。这是"只预览
  自己 guest 里的服务"的前提；不要把任意不可信内容映射进 `/proxy`。
- 外部页面内的跳转无法同步到地址栏（跨源读不到 `contentWindow.location`）。
