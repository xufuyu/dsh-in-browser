/**
 * `@dshweb/preview` 的 Node（DSH 侧）半边：只给 Loader 一个能 import 的入口。
 * `@deepseek-ai/dsh-client-modules` 按 Loader 行解析包名、读 `package.json` 的
 * `dsh.client` 与 `exports["./client"]`，再把 `lib/client.js` 作为经典脚本发给浏览器。
 * 预览内容与目标端口全在浏览器侧（页面壳的 `/proxy/<port>/`、`parent.__dshwebBridge`），
 * 这里没有服务端行为，也不注册服务或读配置。
 */

/** Loader 行 id 之外的显示名（DSH 的 Loader 只有诊断会用到）。 */
export const name = "dshweb-preview";

/** 没有 Node 侧行为：浏览器半边在 `lib/client.js`。 */
export function apply() {}
