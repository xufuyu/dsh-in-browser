/**
 * VM worker 的入口（app 侧薄壳）：实现只有一份，在 `@dshweb/runtime`。
 *
 * 必须有这个文件：Vite 只为"字面量 URL + 真实存在的文件"产出 worker 入口，跨包相对
 * 路径在 dev 下会落到 SPA fallback（返回 text/html，worker 直接加载失败）。
 */
import "@dshweb/runtime/vm-worker";
