# @dshweb/files

DSH 右侧边栏的「文件」页：一条路径栏 + 单层目录列表 + CodeMirror 文本编辑，文件操作走
右键菜单。它**接管官方的 `files` tab**，所以侧边栏里不会出现两份文件页。

```text
DSH iframe（本插件）
  │ parent.__dshwebBridge.control("fs.list" / "fs.read" / "fs.write" / "fs.copy" …)
页面主线程（packages/app/main.ts 的 fs.* 控制面）
  │ Broker 的 page lane（异步 cap-call；没有 SAB）
dsh-worker 里的 Broker → VM Worker → AF_VSOCK → capd（guest，root=/）
                                       ├─ /data、/tmp：可写
                                       └─ /opt/dsh：9p 只读
```

## 交互形态

只有一条路径栏 + 单层目录列表 + 编辑器，层级保持扁平：

- **只有一条路径栏**：点任意一级回到那一级；点路径栏空白处，整条路径变成输入框（回车跳转，
  Esc 取消）。路径太长时横向滚动，当前目录始终滚到可见处。
- **打开文件夹就是进入它**（单层列表，不做可展开的树）；点文件直接进编辑器，没有内嵌标签页。
  双击的第二次 click（`detail > 1`）会被忽略，避免“进目录后第二击误开新目录里的条目”。
- **所有文件操作在右键菜单里**：打开、下载、复制、剪切、粘贴（含“粘贴到这里”）、重命名、
  删除、新建文件/文件夹、上传、刷新、复制路径。等价快捷键：`Ctrl+C/X/V`、`F2`、`Delete`、
  `Enter`、`Esc`（回上一级）。
- 文件视图里，路径栏最后一级是文件名（有未保存修改时前面一个圆点），右侧只在需要时出现
  「保存」按钮或「只读」徽标。
- 底部只有一条 10.5 px 的信息行：目录项数/剪贴板、文件大小与行数、操作进度、错误提示。

## 为什么接管而不是新增 tab

`@deepseek-ai/dsh-client-ui-sidebar-right` 的 tab 注册表允许同一个 `kind` 同时有一个
`builtin` 和一个 `priority: "extension"` 的实现：**extension 生效、builtin 被遮蔽**，
extension 卸载时 builtin 自动恢复。官方文件页用的是 `kind: "files"`、`priority: "builtin"`，
所以我们注册：

```ts
ctx.sidebarRightTabs.register({
  id: "@dshweb/files",
  kind: "files",
  priority: "extension",
  title: () => "文件",
  guide: [{ id: "workspace", commandId: "workspace.files", order: 10, … }],
})
```

再把页面主体/标题注册到 `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title`，key 用
我们自己的 id（seat 按"当前生效定义的 id"取组件）。好处：

- 只有一份文件页；
- 官方插件不卸载、不改源码、不加 `disabled`；
- 我们的 bundle 加载失败时，官方文件页会自己回来（自带回退）。

代价：官方页面通过 `sidebar.right.tab.files.actions` 贡献的按钮（例如 "open in app"）
不会出现；要保留就得自己渲染那个 slot，当前未实现。

## 数据面

- `fs.list`：一次 `readdir` + 一次批量 `statv`（页面侧合并），列表因此能显示大小和时间，
  而不用对每个条目各发一次 `fs.stat`。符号链接按解引用后的类型展示（指向目录就是目录）。
- `fs.read`：不带 offset/length 时读整个文件（编辑器，≤ 2 MiB）；带的时候是分块读，
  下载大文件用（单块 ≤ 8 MiB，与 capd 的 `read-range` 一致）。
- `fs.write`：读时记版本（`ino:mtimeNs:size`），写前重新 stat；不一致弹"重新加载 / 覆盖保存"。
  写入是**临时文件 + rename** 的原子替换，并保留原 mode。
- `fs.copy` / `fs.move`：页面侧递归实现（capd 只有 rename）。文件按 1 MiB 分块
  `read-range` → `write-range` 到临时文件，再 `chmod` + `rename`；目录递归建目录并保留 mode，
  深度上限 64（防符号链接成环）。`fs.move` 先试 `rename`（同盘原子、保留 inode），
  只有 `EXDEV`（`/data` 与 `/tmp` 是不同挂载）才退化成复制 + 删源。
- 粘贴重名：目标目录已有同名条目时按 `a 副本.txt` / `a 副本 2.txt` 递增；剪切到原目录是
  空操作（不会退化成一个奇怪的改名）。

## 限制

- 可编辑文件 ≤ 2 MiB（capd 单帧 8 MiB，页面控制面留余量）；更大的文件请用终端或下载。
- 单次下载 ≤ 512 MiB（浏览器内存）；再大请用终端或数据盘导出。
- 二进制/PDF/Office 只给"下载"，不在这里预览（官方预览只认会话内的资源地址，
  任意绝对路径进不去）。
- 复制符号链接时按内容复制（capd 没有 readlink）；坏链接会以真实错误失败。
- 没有跨文件搜索、没有 git 状态；每个会话标签各自持有一份状态，只持久化最后停留的目录
  （localStorage `dshweb-files:root`）。

## 启用接线

1. `packages/image/src/build/client-bundles.ts` 把 `src/client/index.tsx` 打成
   `lib/client.js`（单文件经典脚本、只 `require("react")`）。
2. `packages/image/src/build/extras.ts` 把整包拷到镜像的
   `node_modules/@dshweb/files`，并把 `dshweb-files.patch.yml` 摆到
   `dshweb/files.patch.yml`。
3. `packages/app/src/dsh-launcher.ts` 的 `ownPatches` 把 `dshweb/files.patch.yml` 作为
   `--patch` overlay 交给 `runProfile`。

## 验证

```bash
pnpm typecheck
pnpm client:build && pnpm client:check
node --test "packages/plugin-files/test/*.test.mjs"
```

真浏览器：`pnpm dev` → 打开 `/` → 右侧「文件」页：点目录进入、点面包屑回退、点路径栏空白处
输入绝对路径回车跳转；右键新建文件夹/文件、复制粘贴（副本命名）、剪切粘贴（移动）、重命名、
删除、下载；编辑文件 `Ctrl+S` 后与 `__dshweb.exec("cat <path>")` 对比；再验证 `/opt/dsh`
保存被拒、外部改动触发冲突。
