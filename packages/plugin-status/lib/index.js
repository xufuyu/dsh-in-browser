/**
 * `@dshweb/status` 的 Node（DSH 侧）半边：只给 Loader 一个能 import 的入口。
 * `@deepseek-ai/dsh-client-modules` 按 Loader 行解析包名、读 `package.json` 的
 * `dsh.client` 与 `exports["./client"]`，再把 `lib/client.js` 作为经典脚本发给浏览器。
 * 状态与数据盘操作全在父页面（IndexedDB、Web Lock、unkernel 数据盘），插件只调
 * `parent.__dshwebBridge.control(op)`；不注册服务、不读配置。
 */

/** Loader 行 id 之外的显示名（DSH 的 Loader 只有诊断会用到）。 */
export const name = "dshweb-status";

/** 没有 Node 侧行为：浏览器半边在 `lib/client.js`。 */
export function apply() {}
