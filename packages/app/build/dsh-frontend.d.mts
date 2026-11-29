import type { Plugin } from "vite";

/** 把官方 DSH 前端 dist 变成站点根静态资源；`normalizePath` 把相对路径规整成站点路径。 */
export declare function dshFrontend(): Plugin;

/** 把相对路径规整成站点路径（`/` 分隔）。 */
export declare function normalizePath(pathname: string): string;
