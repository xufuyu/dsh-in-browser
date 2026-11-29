# AGENTS.md

给在本仓库里干活的 agent：架构、边界、约束与踩坑依据。`README.md` 只讲“是什么、怎么跑”。

---

## 1. 不变量（改之前先读）

1. **浏览器 Worker 里原生跑 DSH 的 JS**。VM 只提供真实边界（文件系统、进程、内核），不要让
   DSH 回到模拟 CPU 上执行。
2. **官方 DSH 一行不改**。平台差异只能落在：构建期（`packages/image`）、guest（`capd`）、
   浏览器壳（`packages/app`）、Node 假面（`packages/node-runtime`）。
3. **不伪造能力**：跑不了就返回真实错误并写清缺什么，不静默成功；错误与日志用正式英文。
4. **Worker 里的 DSH webserver 不对网络暴露**。唯一客户端是页面桥；认证状态（launch token、
   browser-session secret）只在 Worker 内、从 cordis 上下文实时读，不解析日志、不读快照。
5. **每次改动都要能验证**（见 §9）。
6. `packages/image/dsh/package.json` 与根 `catalog` 的 DSH 版本必须一致（`install.ts` 强校验）。

---

## 2. 仓库结构

```text
packages/
  app/            浏览器壳：启动 UI、VM Worker、host-worker（Broker + RuntimeHost）、Service Worker、iframe
  runtime/        机器生命周期、数据盘租约、capability broker/client、vm-worker 入口
  node-runtime/   浏览器里的 Node：vendored Node 24 lib + bindings 假面 + 模块加载器
  capd/           Rust guest 守护进程（aarch64-musl），fs 能力 + AF_VSOCK
  image/          镜像目录（dist/image = /opt/dsh）+ 树容器 + 构建/探针
  guest/          guest 启动脚本 boot.sh / xdg-user-dir.sh
  tools/          开发期工具
```

| 位置                                 | 性质                                                        | 删了会怎样                                          |
| ------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------- |
| `packages/image/dsh/node_modules`    | 输入（约 470 MB / 42k 文件）                                | `pnpm image:tree` 重装                              |
| `packages/image/dist/image`          | 最终镜像目录（= guest 的 `/opt/dsh`）                       | `pnpm image:build` 重建                             |
| `packages/image/.work/deps/capd`     | capd 交叉编译产物                                           | `pnpm image:capd`                                   |
| `packages/image/dist/dsh-tree.bin`   | `/opt/dsh` 的宿主只读容器（**发布物**）                     | `pnpm image:blob`                                   |
| `packages/image/dist/alpine.erofs`   | 页面实际加载的 guest 发行版（worker:assets 发布为 hash 名） | `packages/image/distro/build-alpine.sh`             |
| `packages/image/distro/`             | 自建 Alpine 发行版构建脚本/pins                             | 用 `build-alpine.sh` 重建                           |
| `packages/node-runtime/vendor/`      | Node lib bundle（`index.json` + `node-lib.bundle`）         | `pnpm --filter @dshweb/node-runtime build:lib`      |
| `packages/node-runtime/rustls-wasm/` | `assets/rustls.wasm` 的 Rust 源码（rustls 客户端 TLS）      | `pnpm --filter @dshweb/node-runtime build:tls-wasm` |
| `packages/app/public/node-runtime/`  | 上面两份资源的拷贝                                          | `worker:assets` 重新拷                              |

---

## 3. 启动链路与线程模型

```text
main.ts（页面主线程）
  ├─ installServiceWorker()
  ├─ claimDataDisk()            ← 单主标签；拿不到锁 → follower（见多标签）
  ├─ vm-worker (Worker)         ← unkernel SMP VM；取 dsh-tree.bin 挂成 9p，起 capd
  ├─ host-worker (Worker)       ← 唯一的 host：Broker（SAB 同步/异步帧转发）
  │                               + 一个 RuntimeHost（DSH 与普通 guest `node` 都从这里 spawn）
  │                               + 每个子进程的线程服务 + 帧 relay
  ├─ node-host-worker ×N        ← 唯一 NodeRuntime（DSH 主进程、guest `node` 命令）
  │                               （线程是 node-thread-worker，由 host 侧 ThreadHost 起）
  └─ iframe(/proxy/<port>)      ← 官方 DSH 前端（同源反向代理）
```

| 环境             | 跑什么                                                                             | 关键约束                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 页面主线程       | 进度 UI、VM 生命周期、数据盘租约、桥接与 iframe 注入                               | 不能跑 unkernel（`Atomics.wait` 会冻死 UI）                                                                                               |
| VM Worker        | unkernel 内核、9p 服务端（`/opt/dsh` 宿主树）、vsock 代理、`exec`/`sync`           | 9p handler 必须是本 Worker 自己的树（同步调用会卡住它的事件循环，依赖它会死锁 capd）                                                      |
| host-worker      | Broker 转发循环 + supervisor + 一个 RuntimeHost + 每子进程线程服务、http/pty relay | **本线程绝不 `Atomics.wait`**（Broker 循环同线程，阻塞会死锁所有 lane）；`/data`、`/tmp` 走 capability（子进程用 async lane）；长任务要拆 |
| node-host-worker | 一个 NodeRuntime：DSH CLI、guest `node` 命令（**同参数同能力**）                   | 同步 fs 只在这里；pty open 的阻塞也只在这里                                                                                               |
| iframe           | 官方前端（`/proxy/<port>/` 同源反向代理）                                          | 静态资源走站点根/SW 缓存，`/api`、SSE、WS 走预览 relay                                                                                    |

请求路由：

| 流量                                          | 走哪条路                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `/`、`/app-assets/**`、`/images/**`、`/sw.js` | 页面自己的产物，SW 不拦                                                                    |
| `/assets/**`、manifest/icon                   | SW：cache → 网络（`dsh-frontend.mjs` 构建期发射到根）                                      |
| `/plugins/**`、插件绝对路径                   | SW → `clients.matchAll`（**必须 top-level**）→ 页面 `MessageChannel` → `pageFetch` → guest |
| `/api/*`、SSE、`/plugins/events`              | SW `/proxy/<port>/` → 页面 relay → guest 真 listener                                       |
| `ws://`                                       | `/proxy-ws.js` shim（SW 拦不到 WS）→ BroadcastChannel → 页面 relay → guest 原始 TCP        |

预览走同源 SW 反向代理：iframe 与父页面同源后，fetch/WebSocket/cookie 按普通网页语义走。

**SW 更新（永远不需要硬刷新）**：

- `sw.ts` 的 install 必须 `event.waitUntil(scope.skipWaiting())`：**不挂 `waitUntil`** 时 install
  事件返回即可判活结束，裸 `skipWaiting()` 的 promise 会被丢掉，新版停在 `waiting` ——
  表现就是"改了 SW 只有关掉所有标签页/硬刷新才生效"。activate 里的 `clients.claim()` 同理。
- 页面启动时 `register(…, { updateViaCache: "none" })` 之后**主动** `registration.update()`。
  module SW 的 import 默认按 `imports` 走 HTTP 缓存；浏览器自己的更新检查又按 24 h 节流，
  软刷新可能一整晚都拿不到新版。**没有新版时必须零等待**（`installing`/`waiting` 都空就立即
  返回），只有确实装上了新版才等它激活。
- 新 worker 一接手就在 **VM 启动之前**把页面重载一次（`sessionStorage` 10 s 防环）：SW 与
  应用是同一份协议的两半（预览 relay 的帧、`/plugins/**` 代取、`/proxy/<port>` 路由各写一份），
  旧页面配新 SW 才是"改完不生效"的来源。已经 live 之后被换掉**不重载**（那等于凭空重启一台
  正在跑的 VM），只打一条 warning，下一次刷新自动收敛。
- 注入 iframe 的 shim URL 带 `?v=<BUILD_ID>`：`/proxy-ws.js` 没有内容 hash，不带版本会被
  HTTP 缓存钉在旧版本 —— 页面换了而 shim 还是旧的，等于 WS 两端协议不一致。
- 测这条路径必须在**生产构建**上跑：dev 下改 `sw.ts` 会触发 Vite 自己的 `page reload`，把
  "页面自己发现新版"和"Vite 重载页面"混在一起（`tmp-sw-update-prod.mjs` 就是为这个写的）。

**多标签（owner + follower）**：

- owner 是唯一 VM/DSH 宿主（`claimDataDisk()` 抢 Web Lock）；follower 不建 VM。
- `multi-tab-broker.js` 只做端口交换机（SharedWorker 不能创建子 Worker），负责登记 owner、
  transfer `MessageChannel`、用 ping/pong 发现 owner 关闭/冻结。
- follower 经 `RemoteOwner` RPC 让 owner 调真实 `WorkerMachine`，把 VM 端口 transfer 回来；
  之后 HTTP/WS 数据面直连 VM。`owner-bye` 只会让 follower 进失败态，**不自动抢锁接管**
  （owner 可能只是被冻结，抢锁会损坏数据盘）。
- `/proxy-ws.js` 的 BroadcastChannel 是全标签共享的：每个 iframe 设置 `src` 前写入唯一
  `frame.name`，所有 `ws-*` 消息带 `tab`。
- **follower 的预览 WebSocket 要借 owner 的会话 cookie**（`preview-cookie` RPC）：cookie jar
  是每页的（由本页见过的 `Set-Cookie` 建立），而 SW 只把预览 HTTP 问 owner —— follower 一条
  响应都没见过，jar 永远空。它自己的 WS 却是本地数据面，升级请求于是不带会话，guest 的
  `admit()` 回 **401**、`remote.mux` 无限重连（HTTP 一切正常，很容易误判成数据面坏了）。
  guest 回 401 时丢掉本地缓存再借一次，否则一个轮换过的会话同样只能硬刷新恢复。

---

## 4. capability 协议（页面/子运行时 ↔ capd）

- 子运行时经 Broker 的 SAB lane 发**同步**请求（`Atomics.wait`，30 s 超时）→ VM Worker →
  AF_VSOCK → capd；`request()` 是异步面，`sync()` 是同步面。**host-worker 自己绝不
  `Atomics.wait`**：它只转发帧，页面只有异步 lane。
- **lane 由宿主注册**：`CapabilityBroker.registerLane(id, port)` / `detachLane(id)`，端口由
  宿主建、另一端随 boot 帧 transfer 给子 Worker。**没有"主客户端"特权**（没有
  `MAIN_CLIENT_ID`、没有 `attach-client`/`detach-client` 帧）：子运行时自己注册不了别人的 lane。
- **二进制帧，不是 HTTP**（`capability/wire.ts` / `capd/src/wire.rs`）：24 字节头（含 realm）+
  op + JSON meta（标量）+ 二进制 body。op 是短名（`stat`/`read`/`tcp-connect`…，不带前导
  斜杠，capd 的 `into_request()` 自己拼）；大块内容与批量 `statv`/`readv` 的 JSON 都放 body。
- SAB 同步 lane 的控制字：0 state、1 请求帧字节数、6 requestId（**帧从偏移 0 连续存放**，
  没有 jsonOffset/JSON 区）；响应帧同样从 0 写入、长度在 word 3。
- **符号链接只替换一个路径分量**：`/a/link/b/c` → `target/b/c`，剩余分量不能丢。
- `/access` 要按 mode 真校验（`libc::access`），不能只看存在性。
- capd 的根是 `/`；**地址不做改写**（`0.0.0.0`/`localhost`/IPv4 字面量原样），host 侧只做
  非 loopback 拒绝与 IPv6 诚实报错。错误映射成 Node errno 名字，不返回裸数字。
- **进程能力不在 capd**：`proc-spawn/poll/stdin/kill/run` 由 VM Worker 直接服务
  （`runtime/src/guest-process.ts`），capability 分发处拦截；宿主侧适配在
  `node-runtime/src/process-vm.ts`。
- 页面也是一条普通客户端：Broker 的 `page` lane 只发异步 `cap-call`（主线程不能
  `Atomics.wait`），fs 语义仍全在 capd；页面只做参数校验、路径保护（`/proc|/sys|/dev` 拒绝、
  `/opt/dsh` 只读）与 errno 翻译。**不要**在 VM Worker 里另实现文件协议。

---

## 5. Node 运行时（`packages/node-runtime`）

**原则：不实现第二套标准库**。复用 Node 24 的 `lib/**`（约 392 模块 / 9.7 MB），只补
`internalBinding` 与宿主差异。

### 公共层（新增的东西都放这里，不要再各写一份）

- `src/bytes.ts`：`toBytes`/`toBytesOrNull`/`concatBytes`/`encodeString`/`decodeBytes`/
  `bytesFromBase64`/`base64FromBytes`/`hexFromBytes`/`utf8Encode`。编码语义对齐 Node：
  `ascii` **编码**取低 8 位（等价 latin1），只有**解码**抹最高位；hex/base64 遇非法字符宽松
  处理；`concatBytes` 总是返回独立副本（transfer 前必须复制）。
- `src/errno.ts`：唯一错误码表。
  - `UV_*` 是 **Linux 负数 errno**（`UV_ENOENT = -2`、`UV_ECONNREFUSED = -111`；libuv 在
    Unix 上就是 `-errno`），`EOF/-4095`、`UNKNOWN/-4094` 是 libuv 自定义码；
  - fs 错误对象用**同一域**（`errno: -2`），`errnoFromCode()` 兜底 `EIO/-5`（不要写 0，0 在
    Node 里等于成功）；
  - `os.constants.errno` 是从 `errno.ts` 生成的**正** POSIX 表；
  - `uv.getErrorMap()` 同时登记两个域（85 项，与 Node 一致），否则
    `util.getSystemErrorName()` 会翻译成 UNKNOWN；
  - `READV_ERRORS` 只在这里定义，`test/errno.test.mjs` 与 `capd/src/fs.rs` 逐字对表。
- `src/ast.ts`：`walkAst`/`applyEdits`/`declaredNames`/`hashbangEdit`/`stripHashBang`
  （transform、vm-shim、module-loader、image 的 module-index 共用）。
- `src/fs-local-route.ts`：异步 fs 的本地树路由（别名 + 挂载链祖先），父/子运行时共用；
  **不要**再手写“只判 `/opt/dsh` 前缀”，那会让 `fs.promises` 绕回 capd。
- fs 栈的模块边界（Stage 1 收口，`src/fs-capd.ts` 现在只是 re-export 的 barrel）：
  - `src/fs/semantics.ts`：两条 lane 共用的语义（错误形状/构造器、`stat`/`statv`/`readv` 载荷、
    `PrefetchedFile`、capability 统计）；改 fs 语义先改这里，别在某个 transport 里另写一份。
  - `src/fs/path-resolve.ts`：唯一的路径解析流水线（normalize → cwd → `/proc/self` → 树别名
    → backing 判定）。**异步 lane** 在 transport 里走它；**同步 lane** 的 cwd/proc/overlay 改写
    仍在组合层（`fs-cwd.ts` / `mapFsPaths` / `createOverlayFsHost` / `createTreeFsHost`），两层
    落点不同但语义一致（`fs-async-path` / `fs-fd-shared` 测试钉住）。要动其中一层，先确认
    另一层不需要对应改（重复改写 = 行为变化）。
  - `src/fs/sync-transport.ts` / `src/fs/async-transport.ts`：只负责“怎么等”（SAB 同步 /
    批量 `statv`+`readv`、并发闸门、预取）。新增 fs op：语义放 semantics，两边各接一次传输。
  - `src/fs/fd-table.ts`：运行时唯一的一张 fd 表（见下面“fd 虚拟化”）。

### 关键契约

- `primordials` 作为编译参数注入；`internalBinding`/`getInternalBinding`/`Buffer` 必须是全局。
- `internalBinding('options')` 的 CLI 选项表是生成物（`tools/generate-cli-options.mjs` → 219
  项）。缺失键会被 `getOptionValue()` 当 `undefined` 而 Node 代码当默认值用，静默换分支；
  我们没有的能力在生成器 `DOWNGRADES` 里关掉并写明原因。升级 pinned Node 后重跑
  `build:cli-options`（版本不符直接报错）。
- `internal/bootstrap/realm` 用 `requireBuiltin(selfId)` 导出，loader 要特殊处理。
- fs binding：同步调用没有 `req`，异步最后一个是 `FSReqCallback`，promise 模式是
  `kUsePromises`；stat 缓冲 **18 字段**（10 数值 + 4 对 `(sec, nsec)`）；`mkdir` 带
  `recursive`；`access` 要真校验 mode；`FileHandleHandle(fd, ops)` 的 `ops` **必传**
  （不再有模块级兜底，否则两个 runtime 会串）。
- `node:buffer`：`byteLength*`/`isUtf8`/`isAscii`/`copy`/`compare`/`fill`/`swap*`/`indexOf*`
  都是运行时真的会调的；缺项由 `binding-coverage` 门禁跟踪（缺 `copy` 会让所有
  `/plugins/**` 静态资源 Failed to fetch）。
- 全局定时器返回 Node 风格句柄（`unref/ref/hasRef/refresh`）：api-gateway 的心跳直接
  `setInterval(...).unref()`。
- 模块加载器（`module-loader.ts`）：
  - acorn 判 ESM；支持 `import.meta.*`、export getter、package subpath exports；
  - 静态 import 含 TLA 拒绝（`ERR_REQUIRE_ASYNC_MODULE`）；动态 `import()` 的 TLA 支持
    （`loadAsync()` + `asyncCache`），循环 TLA 抛 `ERR_TLA_CYCLE`；
  - 编译期只做区间编辑拼接，不重打印源码；
  - **纯 CJS 的 `await` 也要包 `__als.aw`**（否则 `getStore()` 读到别人的帧，DSH 的
    `runExclusive` 守卫假失败）；ALS 必须走 `AsyncContextFrame` 支路（`--async-context-frame`）；
  - `require.resolve.paths` 要给 Node 风格搜索链；
  - HMR 形状：`node-addon-require-builtin` 门面必须带 `loadCache`
    （`Map<url,{module:job}>`，job 有 `getStatus()/getNamespace()/linked`），
    `require.cache` 是加载器缓存的对象视图（枚举 + `delete` 逐出）；逐出只删条目，
    所以 `cascaded.import` 发现“发布过但 cache 没了”要 `loader.invalidate()` 重读。
- `crypto`：hash/hmac 用 `@noble/hashes`（非对称/证书/服务端 TLS 是桩）。
- `zlib`：fflate 做 gzip/deflate，fzstd 解真实 zstd，brotli 只解压；zstd 编码是合法 store 帧。
- `http`：子进程里就是真模块，`listen` 由 capd 在 guest 真 bind。
- `node:vm`：contextify/realm、`Script`/`compileFunction` 的 `importModuleDynamically`、
  `SourceTextModule`/`SyntheticModule` 可用；`{type:'default'}` 仍缺 `registerHooks`/
  `import.meta.resolve`。

### fetch 与无 wisp 回退

- 子运行时的全局 `fetch` 是**树内 undici**（`internal/deps/undici/undici`），经 `node:net`/`node:tls` →
  `NetworkRouter` → transport（wisp）。因此 Node 代码看到的是 Node 语义（不丢 `Host`/`User-Agent`、
  不受 CORS 限制）。装法见 `fetch-globals.ts`；**不要**整段跑 `internal/bootstrap/web/exposed-window-or-worker`
  ——它会把 timers/MessagePort/WebSocket/crypto 换成需要 binding 的假实现（`hasOpenSSL=false`、
  `wasm_web_api` 只有诚实的错误桩）。
- 没有 external transport（没配 wisp）时 `fetch` 回退宿主（浏览器）fetch，并按 host 记住；
  只有"transport 不可用"（`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`、wisp 握手超时、all wisp servers
  unavailable、退避窗口的 `wisp server unavailable`）才回退，目标自己拒绝（`wisp: connection
refused`）必须原样抛出。宿主响应要重建成 Node 世界（见下），所以两条路都要加载 undici。
- 宿主 fetch 必须 `.bind(globalThis)` 再用：`fetch` 是全局对象上的方法，`const f = fetch; f(url)` 在
  浏览器 `WorkerGlobalScope` 上直接抛 `Illegal invocation`（回退一条都走不通）。
- 装 fetch 的那段**必须放在所有 `setOverride` 之后**：`installHttpFetchFallback` 会加载
  `node:https`，而 `node:https` 在加载时就 `require("node:tls")` 并缓存 —— 早于 tls 覆盖装它，
  https 拿到的是真 `node:tls`（`SecureContext` 是报错桩），于是 `https.request` 全报
  "no TLS implementation"，同进程的 `tls.connect` 却是好的。
- 装 fetch 时**要把 Web Streams 相关全局换成 Node 实现**：`ReadableStream`/`WritableStream`/
  `TransformStream`（含两个 QueuingStrategy，来自 `node:stream/web`）+ `TextDecoderStream`/
  `TextEncoderStream`（`internal/webstreams/encoding`）+ `CompressionStream`/`DecompressionStream`
  （`internal/webstreams/compression`）。undici 的 fetch 是 Node 实现，响应体用全局
  `new ReadableStream(...)` 交付；浏览器 Worker 的实现换不上，表现为响应体永远不交付（`pull` 只
  来一次，连接随后被 fetch 自己 terminate）。而只换一部分更糟：`nodeBody.pipeThrough(new
TextDecoderStream())` 会 brand-check 失败——DSH 的 SSE 解析正是这个写法，报出来是
  "DeepSeek Messages transport failed"。见 `installNodeWebStreams`。
- 因此**整个子运行时只有"Node 流"一个世界**：宿主 fetch 的响应也要重建。`hostResponse` 把浏览器
  `Response.body` 泵成 Node `Readable` 再包一层 undici 的 `Response`（状态/头原样搬），
  `web-globals.ts` 的 `Response[Symbol.hasInstance]` 也因此要认 undici 的 Response 实例。
- 换了流全局之后，`web-globals.ts` 的 `Response`/`Request` 垫片**必须把外来流桥接成宿主流**
  （`toNativeBody`）：浏览器原生 Response 按 WebIDL 的 `BodyInit` 会把不认识的流当字符串，
  `new Response(nodeStream)` 的 body 变成 `"[object ReadableStream]"` —— DSH 的 client-modules
  正是这样交付插件 bundle，前端把这段当 JS 解析会报
  `Unexpected identifier 'ReadableStream'`。
- `tls.connect` 的握手在 **TCP connect 时就发起**（Node 语义）。推迟到第一次 `_write` 会让
  undici 的 connector 互等（它 `socket.once("secureConnect")` 之后才写请求头）——所有 HTTPS
  请求挂死、上层只看到 timeout。
- `TLSSocket._write` 必须**分片 + 排队**：rustls 的 writer 一次只接受 64 KiB（超出返回
  `Ok(0)`，wasm 侧报 `writer returned 0`），而 Node 的 `socket.write()` 经常一次交出整个
  请求体；握手完成前它还不接受应用数据。所以按 16 KiB 分片、逐片 flush，握手前的写排队到
  `secureConnect` 之前放行。否则超过 64 KiB 的 HTTPS POST（DSH 的 Messages 请求体）整条失败，
  上层只剩 `fetch failed`，DSH 再裹成 "DeepSeek Messages transport failed"。
- wisp 的"目标拒绝"发生在流上（CLOSE 0x44）；`transport.connect()` 自己 reject 只可能是**代理
  不可用**。`tcp-wrap` 对外网路由的 `TransportError` 原样上抛（不被压成
  `connect ECONNREFUSED <假IP>:<port>`），fetch 的回退判定才有依据。
- `http.request`/`https.request` 在无 wisp 时走 `net/http-fetch.ts`：缓冲请求 → 宿主 fetch →
  合成 `IncomingMessage`。限制：HTTP/1.1 子集、无 upgrade/WS/h2、响应受 CORS；loopback 仍走 guest。
  失败码 `ERR_FETCH_FALLBACK`（带下一步提示）。
- guest 侧的无 wisp 回退是 unkernel 的 `fetchRoutes`：`network.routes`（host → baseURL），
  只有 **HTTP:80**；有 routes 时即使 `mode=off` 也装网卡（`vm-worker.ts` 的 `wantsNetwork`）。
- DoH 必须显式注入宿主 fetch（`doh.ts` 的 `fetch` 选项，`node-host-worker.ts` 的 `BROWSER_FETCH`），
  否则换成 undici 后会 fetch→net→DoH→fetch 递归，解析永不返回。

### 装配

- `assembleRuntime()`（测试/探针/宿主 transport）与 `createChildRuntime()`（runtime-host）装配同一套 fs 栈
  （capd → tree → overlay → proc → 子进程的 cwd/selfProc/stdio）；异步 lane 走
  `fs-local-route.ts`。
- 异步宿主**显式传**：`createNodeRuntime({ asyncFs })` / `BindingHost.asyncFs`；不要往
  `FsHost` 上挂隐藏属性。
- 路径改写用 `mapFsPaths(base, mapPath, { mapTarget })`（cwd、`/proc/self`）；新增 `FsHost`
  路径方法时生成器会编译报错——按它补，不要写 `{...base}` 静默漏映射。

### DSH 集成（app 侧 `dsh-launcher.ts` + `host-worker.ts`）

node-runtime 不含 DSH 逻辑（`grep -r "@deepseek-ai" packages/node-runtime/src` 为空）。DSH
就是一个普通 guest `node` 进程：页面 `dsh-spawn` → VM `spawn("/run/kw/bin/node", [..bin.js,
"web"])` → runtime-host 子运行时跑真 CLI。

- **通用 supervisor**：start 帧按 `exec.script` 查“受管启动注册表”（DSH launcher 注册它自己
  的 `bin.js`），其余走普通 `node` 路径；**没有 `name === "dsh"` 之类的特判**。
- **guest pid 锚定**：子运行时 `process.pid` == guest pid（`ps` 可见、`kill` 可停）。
- 启动前准备 `$DSH_HOME/profiles/web`、软链 `node_modules/<scope>`、清理坏 manifest、写 LLM
  provider patch、算 tree aliases、注入 `dshweb/status.patch.yml`（存在才加，不静默失败）。
- **一个 host、一套能力**：`host-worker` 只建一个 `createRuntimeHost`，`channels: ["pty",
"threads"]`、外网、lane 大小都在 host 上；DSH 主进程与普通 guest `node` 从同一个
  `spawnChild()` 出来，**同参数同能力**（唯一差异是 DSH 多一份 `features.treeAliases`，
  那是 profile 的过程性覆盖）。加能力不要写 `spawn({channels})` 这类逐进程开关。
- **线程**：`createChannel("threads")` 给每个子进程建一份线程服务（独立 `ThreadHost` 线程表），
  `new Worker(...)` 由宿主起真浏览器线程、给独立 capability lane + boot 资产，子运行时通过
  控制帧拿 user lane 直连。worker 默认 `ref`（顶住事件循环，Node 语义），`unref()` 后才允许
  进程先退出。
- **事件循环存活**：`loadEntry()` 返回后等 `activity`（有 ref 的 timer/immediate、listen 中的
  server、未结束子进程、ref 的线程 Worker）归零再多等两拍才 `sendExit`；`unref()` 减计数。
- **调度纪律**：日志按 tick 合批（`host-task.ts` 的 `createLogBatcher`；DSH 退出/失败/worker
  错误时显式 flush，溢出丢最旧并补一条摘要）；spawn/terminate·kill 走容量 1 的串行队列
  （`createSerialQueue`，前一个失败不会卡住后续）；同步段用 `measureTask` 计时，>5 ms 记进
  `__dshwebHostStats().tasks.slow`、>50 ms 额外告警。host 里**不再解析 `/opt/dsh` 树**：那个
  `TreeVolume` 在父运行时删除后已无消费者，树在每个子运行时 boot 时从 boot 帧 SAB 解析
  （host 上最大的一笔同步任务就此消失；当前实测 host 单任务 max <4 ms）。
- **fd 虚拟化**：capd `/fd-open` 从 3 起发号、按 realm 分表；宿主侧每个运行时一张 `FdTable`（fd = `(ownerTag<<24)|index`），capd fd 只作为表项句柄。新增 host 侧 fs 不要直接透传 fd。
  本地 backing（树/proc/stdio）的 fd 与 capd fd 同表：close 必须先让 backing 处理再清表项
  （顺序反了会读成 EBADF）。
- 收尾：从 stdout 抓 `http://127.0.0.1:<port>/?token=…`；cookie 由首跳 303 + Set-Cookie 建立；
  失败时把 stdout/stderr 尾部回传页面。
- **401 根因**：浏览器原生 `Headers/Request/Response` 按 Fetch 规范丢 forbidden headers
  （请求 `Host`、响应 `Set-Cookie`），DSH 用 `request.headers.get("host")` 推 authority。
  修复在 `web-globals.ts` 装 Node 语义垫片，**不是给 DSH 打补丁**。
- `/usr/bin/node` 是 kwbox 包装器；`process.versions` 的 `nbytes`/`merve` 是 pinned Node
  24.22.3 真值，`amaro`/`sqlite` 有意省略（见 `process.ts` 注释）。

---

## 6. 插件（`packages/plugin-*`）

三套插件共用 `packages/plugin-kit`，`lib/client.js` 是 rolldown 产物（单文件经典脚本、
CJS 包壳、classic JSX、只 `require('react')`）。改源码后 `pnpm image:build` 会先重建；
单独重建 `pnpm client:build`，校验 `pnpm client:check`。

- **status**：设置页 `dshweb` section（概览/设置/数据盘）。`PageConfig` v2 全是启动参数，
  `config.set` 只落 localStorage，UI 必须显示“重启后生效”；数据盘下限 4 GiB 且只增不减；
  网络只有 `wisp + ≥1 服务器`（或 ≥1 条 `network.routes`）才装网卡；`metrics` 由 VM Worker 合并 `vm.stats()` 与一次
  `/proc` 采样（1.5 s 复用、单飞，失败给 `sampled:false + error`，不伪造 0）。
- **preview**：右栏 tab（`kind:'preview'`，默认空态）。地址解析：本机必须带端口 → 同源
  `/proxy/<port><path>`，其他 `http(s)` 直连；`/proxy` 不出现在地址栏/标题/错误文案。
  历史是插件自己的栈，后退/前进只换 `src`，**绝不调用 iframe history**。外部 iframe 加
  `credentialless`，失败显示真实原因。
- **files**：以 `priority:"extension"` 接管官方 `kind:"files"` tab（不新增第二个文件页；
  官方 `sidebar.right.tab.files.actions` 的按钮不会出现）。单层目录 + 路径栏；所有写操作在
  右键菜单；`fs.*` 走页面控制面 → Broker `page` lane → capd。`fs.list` = `readdir` + 批量
  `statv`；`fs.write` 用临时文件 + `/rename` 原子替换（`expectedVersion` 冲突返回
  `{status:"conflict"}`）；copy/move 在页面侧实现（capd 只有 rename，`EXDEV` 才退化）。
  限制：可编辑 ≤ 2 MiB、下载 ≤ 512 MiB、二进制只下载不预览、符号链接按内容复制；
  `xdg-open` 是 host command（`vm.addCommand`），2 s 无回执即退出码 4。

---

## 7. 持久化

- 数据盘：unkernel `CowDisk`（IndexedDB `kwdisk:dshweb-data-v1`）挂 `/data`，`$DSH_HOME` =
  `/data/dshhome`。
- 单主标签：`claimDataDisk()` 用 Web Lock `dshweb-data-disk-owner`；拿不到锁走 follower
  （SharedWorker broker）。不支持 Web Locks/SharedWorker 时退回临时内存盘并提示。
- 生命周期：IDB `dshweb-data` 的 `kv/lifecycle` 标记；启动标 unclean，`pagehide` 先写 clean
  再 `machine.sync()`。`reload` 导航不显示“上次未正常关闭”。
- 重置数据盘：`control("clearData")` 写 `sessionStorage`，下次启动、创建 Worker 之前
  `resetPersistentData()` 删 `dshweb-data` 与所有 `kwdisk:*`。

---

## 8. 树容器与镜像构建（`packages/image`）

```bash
pnpm image:tree    # 安装并校验输入树
pnpm image:capd    # 交叉编译 capd（aarch64-musl）
pnpm image:build   # 保留集合 → rolldown 依赖图 → 装配 dist/image（+ 差分审计/自洽检查）
pnpm image:blob    # 封成宿主只读容器 → dist/dsh-tree.bin
pnpm image:probe   # 在 unkernel/node 里验证 capd 与 fd/软链语义
```

| 步骤     | 文件                | 做什么                                                         |
| -------- | ------------------- | -------------------------------------------------------------- |
| 保留集合 | `build/keep.ts`     | profile dump ∪ 所有官方 bundle 及其 patch 引用 ∪ `ALWAYS_KEEP` |
| 打包计划 | `build/plan.ts`     | 一次 rolldown build，入口反向追依赖；位置敏感包整包 external   |
| 装配     | `build/assemble.ts` | 输入树只读；硬链接整包 + 写内联产物 → `dist/image`             |

约束：

1. **以 `lib/*.js` 为入口**（用 `src/*.ts` 会出现同模块两份实例，`instanceof` 静默失效）。
2. 经典脚本 / `.cjs` / 通配出口 / 所有条件分支都不重打：`dsh.client` 的 `./client` 是
   `<script src>` 的 IIFE，同目录 `client.*.js` 全部照抄；`exports` 里每个条件目标都在公开面上。
3. **`.md` 是运行时数据**：被 `locale/*.json` 的 `meta.detail` 点名的 `docs/`/`doc/` 目录整目录
   保留（含图片），否则详情页报 `named by meta.detail, does not exist`。
4. 保留集合必须覆盖安装能打开的一切（插件管理器会无条件列出并解析所有官方 bundle）。
5. 原生包按 `os`/`cpu`/`libc` 带上（`sharp`/`koffi`/`node-addon-system` 是拼名字 resolve 的）；
   wasm 替身（`sharp → @img/sharp-wasm32`）必须显式列进 `WASM_TWINS`。不要给
   `supportedArchitectures` 加 `wasm32`。
6. 自检两件都要过：`auditDiff` + `verifyInstallation`。
7. **容器格式只有一处定义**：`node-runtime/src/fs-tree.ts` 的 `encodeTreeBlob`/`parseTreeBlob`。
8. `dist/image` 就是 `/opt/dsh` 的全部内容（9p 挂载会盖住整棵目录）；`tree-blob.ts` 只编码。
9. 不要重装第二棵树：输入树只读，装配写新树。
10. 产物树里的 JS 可能是构建期降级过的：`image:blob` 把格式写进容器索引（`f`: cjs/esm/json），
    ESM 替换成 `lowerModule()` 输出（`lv` = `TRANSFORM_VERSION`，版本不符运行期回退降级）；
    `client*.js` 经典脚本跳过。**只改容器不改 `dist/image`**，也不要手改产物或 `dsh-tree.bin`。

**guest 发行版**：`dist/alpine.erofs` 由 unkernel `guest/build.sh distro alpine` 构建，pins 在
`distro/alpine-extra-apks.txt`，入口 `distro/build-alpine.sh`；必须在 Linux/WSL2 ext4 上用
`git archive` 导出源码（直接拷工作树会把 symlink 变普通文件），工作目录 `/tmp/dshweb-alpine-build`。
rootfs 自带真 bash/bwrap 与 pnpm 10 + 真 npm（装配在 `build/{pnpm,npm}.ts` +
`distro/stage-node-tools.mjs`，用 terser minify）；改 rootfs 后必须重建 `alpine.erofs`。

---

## 9. 测试与约定

- `pnpm typecheck` 覆盖 8 个包。node-runtime 单测**必须用仓库里的 pinned
  `node_modules/.bin/node`（v24.22.3）**：PATH 里的 Node 22 会有假失败（Buffer/MessagePort
  行为不同）。套件含 42 case 的 `http-parser` parity（对真 C++ binding）与
  `audit:bindings` 门禁。
- `test:upstream` 跑 Node 上游用例；当前 checkout 里 vendored 用例会因适配层解析
  `./vendored/test/common/index.js` 失败（环境问题，与代码无关）。
- 端到端用 Playwright（`tmp-*` 脚本不入库）：打开 `/` 等 `body.live`，`navigator.webdriver`
  下自动挂 `__dshwebControl`/`__dshweb`（如 `__dshweb.exec("ls /opt/dsh")`）。
- 中文注释、英文标识符；日志与报错用正式英文。格式：`pnpm format` / `format:check`
  （生成物/输入树/上游用例在 `.prettierignore` 里，不格式化）；Rust 用
  `cargo fmt --manifest-path packages/capd/Cargo.toml`。
- Lint：`pnpm lint`（oxlint）/ `pnpm lint:fix`（只自动删未使用 import，其它留给 `pnpm lint`）。
  规则面**刻意收窄**：`no-unused-vars` + 几条经典错误（`.oxlintrc.json`），格式交给 Prettier；
  不启用需要类型信息的规则。**不要**直接摊开 `categories.recommended`：`unicorn` 的建设性
  建议里有改语义的（例如把 `for (const x of [...set])` 改成直接迭代，边迭代边删就崩），
  要扩大规则面时一类一类加、每次都跑全量测试。
- 测试夹具在 `packages/node-runtime/test/lib/`（`host-transport.ts` 把 capability 换成宿主
  `node:fs`），不要为了测试往 `src/` 里加不参与 typecheck 的文件。
- 不要在 Worker 消息热点或 vsock 读循环里做无超时阻塞等待；同步 capability 调用要设超时。
- 改 `boot.sh`/capd 后必须重建树容器（`pnpm image:blob` + `pnpm worker:assets`）。
- 改 `packages/node-runtime/rustls-wasm/` 后必须重建 TLS wasm 并验证：
  `pnpm --filter @dshweb/node-runtime build:tls-wasm` → `node --test packages/node-runtime/test/tls-*.test.mjs`
  → `node tmp-net-probe.mjs`（真 wisp + 真 TLS：`example.com` 200 / `api.deepseek.com` 401）。
  Rust 格式：`cargo fmt --manifest-path packages/node-runtime/rustls-wasm/Cargo.toml`。
- 本地 wisp：`pnpm wisp`（`ws://127.0.0.1:6001`），`pnpm test:wisp`。
- guest 里 pnpm 10 的 `view`/`search` 等 pass-through 给真 npm；`GUEST_COMMAND_MAX_PROCS`
  （16）限制并发 guest node 进程。

---

## 10. 已知缺陷与限制

1. `child_process.fork` 没有真实实现（IPC 未做）；`import.meta.resolve` 仍缺数组件。pnpm 11
   不可用（启动即 `require("node:sqlite")`，缺 `crypto.getCurves`），不要在镜像里升级。
2. `http_parser` 复用树内 undici 的 llhttp wasm（内联 base64）+ 移植 `node_http_parser.cc`
   的映射层；`http2` 能加载，真帧/nghttp2 诚实报不可用。
3. `crypto` 非对称与 TLS 服务端是桩；zstd 解码真实、编码是 store 帧；brotli 只解压。
   TLS 客户端走 rustls wasm（资产 SAB 投递），`tls.connect` 支持 Node 三种调用形态；
   `new TLSSocket(stream)` 第一个参数是流不是 options（http2-wrapper 的 hack 依赖它）；
   没有 server name 就不握手，用到才报错。
4. WebSocket 只支持单帧（continuation 帧会被丢弃）；AsyncLocalStorage 是近似上下文。
5. `packages/guest` 只有 `boot.sh` / `xdg-user-dir.sh`。
6. `/opt/dsh` 全部来自 `dsh-tree.bin`（约 5.4 千文件 / 28 MB），首屏后整份下载（缓存命中不重下）。
7. `worker_threads` 是真 Worker 线程：host-worker 建线程表（每个子进程一份 `ThreadHost`）、
   给独立 capability lane 与 boot 资产，子运行时通过 `threads` 控制通道拿 user lane 直连；
   DSH 主进程与普通 guest `node` 命令都能用（`node /tmp/x.cjs` 里的 `new Worker(...)` 已验证）。
   Worker 默认 `ref` 顶住事件循环、`unref()` 后可提前退出。入口既支持文件路径，也支持
   `new Worker(code, {eval: true})`（源码当线程主模块跑：`__filename` 是 `[worker eval]`、
   `execArgv` 带 `--input-type=module` 时按 ESM 跑）。仍缺：线程里再起线程
   （`ERR_THREAD_SPAWN_UNSUPPORTED`）、`data:` URL / `postMessageToThread` /
   `receiveMessageOnPort` / `BroadcastChannel` 诚实报不可用。
8. 预览路由全走 guest（listen 由 capd 真 bind）：SW 单一路由 + 页面 relay + 静态分流 + WS
   shim。**预览连接走 capd 的 TCP 数据面**（`/tcp-connect` → token → 第二 vsock 端口
   `token\n`/`OK\n` 握手 + 信用窗口），**不再用 `vm.connect`（kwtty）**：那条路 guest 里为每条
   连接 fork 一个 relay 进程，capd 自己 `connect(2)` 再 splice，只有线程没有进程。协议细节
   （token 行、`OK`/`ERR` 行、**`OK\n` 同批多读到的字节属于载荷**）只有一份，在
   `node-runtime/src/net/capd-tcp.ts`，VM 侧连接器是 `runtime/src/capd-connect.ts`。
   连接池：每端口 12 条、idle 3 s —— idle 必须**小于** guest keep-alive（DSH 回 `timeout=5`），
   否则借出去的是对端已关的连接；池越大越要靠 `borrowed/idle/waiting` 那份报错看清是不是泄漏。
   **transfer Buffer 前必须独立复制**（`slice()` 是 subarray，会把 64 KiB 池整个传给 VM）。
   **页面必须每 15 s 给 VM 打 `ping`**（`PreviewFetchReply` 与 `PreviewSocketFrame` 都有这一帧）：
   `MessagePort` 对端关闭后 `postMessage` 是静默丢弃，VM 没有别的办法知道消费者已经走了；
   **5 min** 收不到任何帧才按"消费者消失"abort（阈值不能只有几十秒：后台标签页的 intensive
   throttling 会把 15 s 定时器压到 1 分钟一次），否则被放弃的 SSE/大响应会永久占住连接池的
   格子，被放弃的 WebSocket 会永久占着 guest 的一条 TCP 连接和 capd 的 splice 线程，都只能硬刷新。
   它与 SSE 自身的心跳间隔无关——`idleMs` 只作用于**已归还**的连接，借出中的长流永远不在空闲
   计时器上。
   WebSocket 还多一条**升级超时**（`WS_HANDSHAKE_TIMEOUT_MS`，10 s）：guest 收到升级请求却
   不回应时（路由不处理 upgrade），少了它会话会永远停在 CONNECTING —— shim 既不 open 也不
   error，那条 guest 连接同样永久泄漏。
   **SW 不要广播预览请求**：页面装好 relay 后登记 `dshweb-preview-ready`（owner 标记），SW 先
   只问 owner（`PREVIEW_OWNER_ACCEPT_MS`），超时才退回问所有顶层页面 —— 广播时输的那一页也会
   真的开一条 guest 连接，而它无从得知自己输了，那条连接同样是永久泄漏。
   `GuestConnectionPool.reset()` 必须"整代作废"（递增 generation，旧租约只关 socket 不碰计数）。
   仍缺：IPv6/UDP/unix socket、TLS 服务端、HTTP/2。
