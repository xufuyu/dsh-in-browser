import { defineConfig } from "vite";
import { dshFrontend } from "./build/dsh-frontend.mjs";
import { previewStaticAssets } from "./build/preview-static.mjs";
import { runtimeAssets } from "./build/runtime-assets-plugin.ts";

/**
 * cross-origin isolation 是硬要求：unkernel 的 kernel 用 SharedArrayBuffer，浏览器只在
 * 同时有 COOP: same-origin 与 COEP: require-corp 时给 `crossOriginIsolated = true`。
 * dev 与 preview 都要设，生产部署的静态服务器也必须有。
 */
const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export default defineConfig({
  /**
   * 别让构建期把 `globalThis.process.env` 折成 `{}`：Vite 8 的 `vite:define` 对 client 构建
   * 默认注入 `{ "process.env": "{}" }`，dev 不替换，于是 build 里
   * `packages/node-runtime/src/process-shim.ts` 的 `combinedEnv()` 变成 `{}`，guest 命令
   * 会丢掉 DSH 的环境表（HOME/PATH/DSH_*），guest 命令只剩 capd 的默认值。把键映射回自身；
   * 不要改成 `keepProcessEnv: true`（第三方浏览器包里的 `process.env` 会原样留下，而主页面
   * 没有 `process`）。替换值带可选链，保留"没装 process 时拿到空 env"的原语义。
   */
  define: {
    "globalThis.process.env": "globalThis.process?.env",
  },
  /**
   * DSH 前端静态资源发射到站点根（`/assets/**`、manifest/icon），页面自己的产物让到
   * `/app-assets/`。DSH 文档里的相对资源（`/proxy/<port>/assets/…`）由 SW 按
   * `/dsh-frontend.json` 的精确清单本地供给；`/plugins/**` 走 capability，其余回投端口。
   */
  plugins: [
    // 把 worker:assets 生成的带 hash 运行时资产嵌进页面/Worker/SW。
    runtimeAssets(),
    // 把 `packages/image/dsh` 里的官方前端 dist 直出到站点根（dev 中间件 / build emit）
    dshFrontend(),
    // `vite preview` 会压缩响应；`*.erofs`（unkernel 按 Range 读的发行版镜像）不能被压缩，
    // 否则 206 语义坏掉、浏览器报 ERR_CONTENT_LENGTH_MISMATCH（dev 没有压缩中间件）。
    previewStaticAssets(),
    // 注意：不要引入 gzip 容器当镜像。发行版镜像是 `*.erofs`，直接以原始字节 + Range
    // 交给 worker；若换成 `.gz`，必须自己按原始字节直出，否则 Vite/sirv 会按扩展名加
    // `Content-Encoding: gzip`，浏览器替 Worker 先解一次。
  ],
  server: {
    headers: ISOLATION_HEADERS,
    // 本地 OpenAI 兼容测试服务的同源转发（生产部署要按需替换成自己的网关），仅供手工调试。
    proxy: {
      "/llm": {
        target: process.env.DSHWEB_LLM_UPSTREAM ?? "http://127.0.0.1:3425",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/llm/u, ""),
      },
    },
    /**
     * Windows 上用轮询，别用原生 `fs.watch`：文件正被写入时会抛 `EBUSY`，那是个未处理的
     * `error` 事件，整个 dev server 直接退出。轮询不会持有句柄，代价可以忽略。
     */
    watch: { usePolling: true, interval: 300 },
  },
  preview: { headers: ISOLATION_HEADERS },
  worker: {
    // VM worker 是 ES module（`new Worker(url, { type: "module" })`）。
    format: "es",
    // Vite 的 worker 子构建不继承主 build 的虚拟模块插件链；单独挂一次。
    plugins: () => [runtimeAssets()],
  },
  /**
   * 不要把 unkernel 预构建：它的 kernel/GL 渲染器用 `new URL("unkernel.wasm", import.meta.url)`
   * 定位，Vite 的依赖预构建会把包挪进 `.vite/deps/`，相对 URL 失效后 dev server 回落
   * SPA fallback 返回 text/html，浏览器报 `expected magic word 00 61 73 6d`。
   */
  optimizeDeps: { exclude: ["unkernel"] },
  // 生产构建时把 wasm 当静态资源产出，`new URL(...)` 才能被 rollup 重写成产物路径。
  assetsInclude: ["**/*.wasm"],
  build: {
    target: "esnext",
    assetsDir: "app-assets",
    // Service Worker 必须单独一个入口，不能被主 bundle 内联。
    rollupOptions: {
      input: {
        main: "index.html",
        sw: "sw.ts",
      },
      output: {
        entryFileNames: (chunk) => (chunk.name === "sw" ? "sw.js" : "app-assets/[name]-[hash].js"),
        assetFileNames: "app-assets/[name]-[hash][extname]",
      },
    },
  },
});
