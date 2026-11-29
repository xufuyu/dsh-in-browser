# rustls-wasm

`packages/node-runtime/assets/rustls.wasm` 的源码：`node:tls` 在浏览器 Worker 里的客户端
TLS 实现（rustls + rustls-rustcrypto + webpki-roots），编译成 `wasm32-unknown-unknown`。

**产物是发布物**（`assets/rustls.wasm` 入库）；改这里之后必须重建并跑验证：

```bash
pnpm --filter @dshweb/node-runtime build:tls-wasm     # cargo build + 拷到 assets/rustls.wasm
node --test packages/node-runtime/test/tls-*.test.mjs # 握手/写入/ALPN 形状
node tmp-net-probe.mjs                                # 真 wisp + 真 TLS：example.com 200 / deepseek 401
```

## 为什么是手写 ABI

wasm 里没有系统调用：随机数、时间、socket 都必须由宿主（`src/tls-shim.ts`）驱动。这里只
暴露一组扁平的 `probe_*` 函数（一个 `Instance` 服务一条连接），JS 侧用 `probe_alloc` 准备
缓冲、循环 `probe_flush`/`probe_read` 收发字节。契约见 `src/lib.rs` 的文件头注释与
`WasmExports` 类型。

## 版本

依赖版本**钉死**在 `Cargo.toml`（rustls `0.23.46`、rustls-rustcrypto `0.1.0-pre.0`、
webpki-roots `1.0.12`、getrandom `0.3.4`、log `0.4.35`）——这些是从原产物里残留的 registry
路径反推出来的。升级依赖时同步改这里，并重新验证 TLS 1.2/1.3 与证书校验。

## 注意

- `panic = "abort"`、`strip = "symbols"`：控制体积（产物约 1 MB）。
- 编译前请确认 `rustup target list --installed` 里有 `wasm32-unknown-unknown`。
- `target/` 已被根 `.gitignore` 忽略，可以放心重建。
