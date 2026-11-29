/**
 * `@dshweb/files` 的 Node（DSH 侧）半边：只需要给 Loader 一个能 import 的模块。
 * `@deepseek-ai/dsh-client-modules` 按 Loader 行解析包名、读 `package.json` 的
 * `dsh.client`，再把 `lib/client.js` 作为经典脚本发给浏览器。
 * 文件读写走页面控制面（`parent.__dshwebBridge.control("fs.*")`）→ Broker → capd；
 * 插件不直接拿 Node 的 fs，也不碰 `/opt/dsh` 树。
 */

/** Loader 行 id 之外的显示名（只有诊断会用到）。 */
export const name = "dshweb-files";

/** 没有 Node 侧行为：浏览器半边在 `lib/client.js`。 */
export function apply() {}
