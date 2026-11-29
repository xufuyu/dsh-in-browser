/**
 * `@dshweb/files` 的契约测试：用 Node `vm` 跑构建产物 `lib/client.js`（经典脚本）。
 *
 * 覆盖注册契约（`kind: "files"` + `priority: "extension"` 接管官方文件页，body/title 注册
 * 在我们的 id 下，父窗口的 `dshweb-open-path` 消息会打开文件页并派发路径）与纯函数
 * （路径/面包屑、排序、副本命名、时间/大小格式化、UTF-8 判定、行数）。
 * 不渲染组件，DOM 只是让 CodeMirror 的模块初始化通过；真交互不在本仓库提交。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const SOURCE = readFileSync(join(PKG, "lib", "client.js"), "utf8");

const element = () => ({
  style: {},
  classList: { add() {}, remove() {}, contains: () => false },
  setAttribute() {},
  removeAttribute() {},
  appendChild() {},
  remove() {},
  addEventListener() {},
  removeEventListener() {},
  getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
});

function loadBundle() {
  const loaded = {};
  const windowListeners = new Map();
  const parentWindow = { name: "parent" };
  const windowObject = {
    __ModuleLoader__: {
      load(definition) {
        loaded[definition.id] = definition.factory(() => ({
          createElement: () => null,
          Fragment: Symbol("Fragment"),
        }));
      },
    },
    parent: parentWindow,
    addEventListener(type, handler) {
      windowListeners.set(type, handler);
    },
    removeEventListener(type) {
      windowListeners.delete(type);
    },
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
    TextEncoder,
    URL,
    Blob,
    Promise,
    Math,
    Date,
    JSON,
    window: windowObject,
    document: {
      documentElement: element(),
      head: element(),
      body: element(),
      createElement: element,
      createTextNode: () => ({}),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
    },
    navigator: { userAgent: "node", platform: "linux" },
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SOURCE, sandbox);
  return { module: loaded["@dshweb/files"], parentWindow, windowListeners };
}

const { module: files, parentWindow, windowListeners } = loadBundle();

test("client bundle exposes the plugin surface", () => {
  assert.equal(typeof files.apply, "function");
  assert.deepEqual([...files.inject], ["slots", "sidebarRightTabs", "sidebarRight"]);
  assert.equal(files.__internals.PLUGIN_ID, "@dshweb/files");
  assert.equal(files.__internals.FILES_KIND, "files");
  assert.equal(typeof files.__internals.FilesPanel, "function");
});

test("apply takes over the builtin files kind instead of adding a second tab", () => {
  const tabDefinitions = [];
  const slotRegistrations = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(key, run) {
        injected.push(key);
        run();
      },
      register(options) {
        slotRegistrations.push(options);
        return () => {};
      },
    },
    sidebarRightTabs: {
      register(definition) {
        tabDefinitions.push(definition);
        return () => {};
      },
    },
    sidebarRight: { openTab() {} },
    effect(run) {
      return run();
    },
  };
  files.apply(ctx);

  assert.equal(tabDefinitions.length, 1);
  const definition = tabDefinitions[0];
  assert.equal(definition.id, "@dshweb/files");
  assert.equal(definition.kind, "files", "必须接管官方 files kind");
  assert.equal(definition.priority, "extension", "extension band 才能遮蔽 builtin");
  assert.equal(definition.guide[0].commandId, "workspace.files");
  assert.ok(!("patterns" in definition), "页面类型按 kind 打开，不声明资源地址");

  assert.deepEqual(slotRegistrations.map((entry) => entry.name).sort(), [
    "sidebar.right.pane.tab",
    "sidebar.right.pane.tab.title",
  ]);
  for (const entry of slotRegistrations) assert.equal(entry.key, "@dshweb/files");
  assert.deepEqual(injected.sort(), ["sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
  assert.equal(typeof windowListeners.get("message"), "function");
});

test("a parent dshweb-open-path message opens the files tab and queues the path", () => {
  const opened = [];
  const seen = [];
  files.apply({
    slots: {
      inject(key, run) {
        run();
      },
      register() {
        return () => {};
      },
    },
    sidebarRightTabs: {
      register() {
        return () => {};
      },
    },
    sidebarRight: {
      openTab(kind) {
        opened.push(kind);
      },
    },
    effect(run) {
      return run();
    },
  });
  const unsubscribe = files.__internals.subscribeOpenPath((path) => seen.push(path));
  const handler = windowListeners.get("message");
  assert.equal(typeof handler, "function");

  // 非父窗口来源：忽略。
  handler({ source: { name: "other" }, data: { type: "dshweb-open-path", path: "/etc/passwd" } });
  assert.deepEqual(seen, []);
  // 父窗口：打开文件页并派发。
  handler({ source: parentWindow, data: { type: "dshweb-open-path", path: "/data/a.txt" } });
  assert.deepEqual(opened, ["files"]);
  assert.deepEqual(seen, ["/data/a.txt"]);
  // 坏消息：忽略。
  handler({ source: parentWindow, data: { type: "dshweb-open-path", path: 42 } });
  assert.deepEqual(seen, ["/data/a.txt"]);
  unsubscribe();
});

test("path helpers normalize without touching the filesystem", () => {
  const m = files.__internals.model;
  assert.equal(m.normalizePath("/a//b/./c/../d"), "/a/b/d");
  assert.equal(m.normalizePath("relative/x"), "/relative/x");
  assert.equal(m.parentPath("/a/b.txt"), "/a");
  assert.equal(m.parentPath("/a"), "/");
  assert.equal(m.parentPath("/"), "/");
  assert.equal(m.joinPath("/", "x"), "/x");
  assert.equal(m.joinPath("/a", "b.txt"), "/a/b.txt");
  assert.equal(m.baseName("/a/b/c.md"), "c.md");
  assert.equal(m.baseName("/"), "");
  assert.equal(m.extensionOf("/a/B.TSX"), "tsx");
  assert.equal(m.extensionOf("/a/.env"), "");
});

test("breadcrumbs are one per level and each carries its absolute path", () => {
  const m = files.__internals.model;
  // 用字符串比较：`crumbsOf` 的数组来自 vm sandbox，跨 realm 的 Array 原型不同。
  assert.deepEqual(
    Array.from(m.crumbsOf("/data/dshhome/x"), (crumb) => `${crumb.name}|${crumb.path}`),
    ["/|/", "data|/data", "dshhome|/data/dshhome", "x|/data/dshhome/x"],
  );
  assert.deepEqual(
    Array.from(m.crumbsOf("/"), (crumb) => crumb.path),
    ["/"],
  );
  // 归一化后再切级：`..` 不会产生"往上跳"的假层级。
  assert.deepEqual(
    Array.from(m.crumbsOf("/a/../b"), (crumb) => crumb.path),
    ["/", "/b"],
  );
});

test("copy names keep the extension and never collide twice", () => {
  const m = files.__internals.model;
  assert.equal(m.copyName("a.txt", 1), "a 副本.txt");
  assert.equal(m.copyName("a.txt", 2), "a 副本 2.txt");
  assert.equal(m.copyName("archive.tar.gz", 1), "archive.tar 副本.gz");
  // 点开头的隐藏文件没有扩展名（与 extensionOf 同口径）。
  assert.equal(m.copyName(".env", 1), ".env 副本");
  assert.equal(m.copyName("LICENSE", 3), "LICENSE 副本 3");
});

test("mtime formatting is compact and year-aware", () => {
  const m = files.__internals.model;
  const now = Date.UTC(2026, 10, 27, 5, 0, 0);
  const sameYear = Date.UTC(2026, 10, 27, 5, 20, 0);
  const otherYear = Date.UTC(2025, 0, 3, 5, 20, 0);
  // 依赖本地时区：这里只断言"不含年份/含年份"这种稳定性质。
  assert.ok(!m.formatMtime(sameYear, now).includes("2026"));
  assert.ok(m.formatMtime(otherYear, now).includes("2025"));
  assert.equal(m.formatMtime(null, now), "");
  assert.equal(m.formatMtime(0, now), "");
});

test("language and binary classification follow the extension", () => {
  const m = files.__internals.model;
  assert.equal(m.languageOf("/x/a.ts"), "javascript");
  assert.equal(m.languageOf("/x/a.json"), "json");
  assert.equal(m.languageOf("/x/a.yaml"), "yaml");
  assert.equal(m.languageOf("/x/a.md"), "markdown");
  assert.equal(m.languageOf("/x/LICENSE"), "text");
  assert.equal(m.isImagePath("/x/a.PNG"), true);
  assert.equal(m.isImagePath("/x/a.txt"), false);
  assert.equal(m.isBinaryPath("/x/a.wasm"), true);
  assert.equal(m.isBinaryPath("/x/a.ts"), false);
});

test("utf8 decoding distinguishes text, binary and BOM", () => {
  const m = files.__internals.model;
  const encoder = new TextEncoder();
  const text = m.decodeUtf8(encoder.encode("hello\nworld"));
  assert.equal(text.text, "hello\nworld");
  assert.equal(text.binary, false);
  const bom = m.decodeUtf8(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]));
  assert.equal(bom.text, "a");
  assert.equal(bom.binary, false);
  assert.equal(m.decodeUtf8(Uint8Array.from([0xff, 0xfe, 0x61])).binary, true);
  assert.equal(m.decodeUtf8(Uint8Array.from([0x61, 0x00, 0x62])).binary, true);
  assert.deepEqual([...m.encodeUtf8("你好")], [...encoder.encode("你好")]);
});

test("line counting ignores the trailing newline", () => {
  const m = files.__internals.model;
  assert.equal(m.countLines(""), 1);
  assert.equal(m.countLines("a"), 1);
  assert.equal(m.countLines("a\n"), 1);
  assert.equal(m.countLines("a\nb"), 2);
  assert.equal(m.countLines("a\nb\n"), 2);
});

test("entries sort directories first and keep the rest by name", () => {
  const m = files.__internals.model;
  const entry = (name, kind) => ({ name, kind, link: false, size: 0, mtimeMs: 0 });
  const sorted = m.sortEntries([
    entry("zeta.txt", "file"),
    entry("Alpha", "directory"),
    entry("beta", "directory"),
    entry("alpha.txt", "file"),
  ]);
  assert.deepEqual(
    Array.from(sorted, (item) => item.name),
    ["Alpha", "beta", "alpha.txt", "zeta.txt"],
  );
  assert.equal(m.formatBytes(1536), "1.5 KiB");
  assert.equal(m.formatBytes(null), "—");
});
