/**
 * `@dshweb/status` 的 **mock 页面**验证：用 Node `vm` 造一个浏览器侧最小环境，跑真实的
 * `lib/client.js`，断言经典脚本的 `__ModuleLoader__.load` 契约、`apply(ctx)` 的注册结果、
 * 面板渲染（概览监控卡 / 设置草稿与保存 / 数据盘导入导出）与纯函数。
 *
 * 不跑真浏览器：仓库没有 react/react-dom 依赖，用 fake React（createElement + hooks +
 * 极简 renderer）覆盖本插件用到的 API；真 DOM 的 e2e 不在本仓库提交。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const CLIENT_SOURCE = readFileSync(join(PKG, "lib", "client.js"), "utf8");

// fake React：createElement + hooks + 极简 renderer。

function createFakeReact() {
  let currentInstance = null;
  let hookIndex = 0;
  const Fragment = Symbol("Fragment");

  function hook(factory) {
    if (currentInstance === null) throw new Error("hooks may only run during render");
    const index = hookIndex;
    hookIndex += 1;
    const hooks = currentInstance.hooks;
    if (hooks[index] === undefined) hooks[index] = factory();
    return hooks[index];
  }

  const sameDeps = (previous, next) =>
    previous.length === next.length &&
    previous.every((value, index) => Object.is(value, next[index]));

  function schedule(instance) {
    if (instance.rendering || instance.effecting) {
      instance.dirty = true;
      return;
    }
    instance.render();
  }

  const React = {
    Fragment,
    createElement(type, props) {
      const element = { type, props: props === null || props === undefined ? {} : { ...props } };
      const children = [];
      for (let index = 2; index < arguments.length; index += 1) children.push(arguments[index]);
      const flat = children
        .flat(Infinity)
        .filter((child) => child !== undefined && child !== null && child !== false);
      if (flat.length === 1) element.props.children = flat[0];
      else if (flat.length > 1) element.props.children = flat;
      return element;
    },
    useState(initial) {
      const slot = hook(() => ({
        kind: "state",
        value: typeof initial === "function" ? initial() : initial,
      }));
      const instance = currentInstance;
      const set = (next) => {
        const value = typeof next === "function" ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        schedule(instance);
      };
      return [slot.value, set];
    },
    useEffect(fn, deps) {
      const slot = hook(() => ({
        kind: "effect",
        deps: undefined,
        pending: undefined,
        cleanup: undefined,
      }));
      const changed = slot.deps === undefined || deps === undefined || !sameDeps(slot.deps, deps);
      if (changed) {
        slot.pending = fn;
        slot.deps = deps === undefined ? undefined : deps.slice();
      }
      currentInstance.pendingEffects.push(slot);
    },
    useRef(initial) {
      return hook(() => ({ kind: "ref", ref: { current: initial } })).ref;
    },
  };

  function renderText(text) {
    return { kind: "text", text: String(text) };
  }

  function renderChildren(children) {
    if (children === undefined || children === null || children === false) return [];
    const list = Array.isArray(children) ? children.flat(Infinity) : [children];
    return list
      .filter((child) => child !== undefined && child !== null && child !== false)
      .map(renderNode);
  }

  function renderNode(node) {
    if (node === null || node === undefined || node === false) return null;
    if (typeof node === "string" || typeof node === "number") return renderText(node);
    if (Array.isArray(node))
      return { kind: "fragment", children: node.map(renderNode).filter(Boolean) };
    const { type, props } = node;
    if (type === Fragment) return { kind: "fragment", children: renderChildren(props.children) };
    if (typeof type === "function") return renderNode(type(props));
    const element = {
      kind: "element",
      type,
      props,
      children: renderChildren(props.children),
      clicked: false,
      click() {
        this.clicked = true;
      },
    };
    if (props.ref !== undefined && props.ref !== null) {
      if (typeof props.ref === "function") props.ref(element);
      else props.ref.current = element;
    }
    return element;
  }

  function mount(component) {
    const instance = {
      hooks: [],
      pendingEffects: [],
      rendering: false,
      effecting: false,
      dirty: false,
      tree: null,
      unmounted: false,
    };

    function render() {
      if (instance.unmounted) return;
      let guard = 0;
      do {
        instance.dirty = false;
        currentInstance = instance;
        hookIndex = 0;
        instance.pendingEffects = [];
        instance.rendering = true;
        try {
          instance.tree = renderNode(React.createElement(component));
        } finally {
          instance.rendering = false;
        }
        instance.effecting = true;
        try {
          for (const slot of instance.pendingEffects) {
            if (typeof slot.pending !== "function") continue;
            const fn = slot.pending;
            slot.pending = undefined;
            if (typeof slot.cleanup === "function") slot.cleanup();
            const cleanup = fn();
            slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
          }
        } finally {
          instance.effecting = false;
          currentInstance = null;
        }
        guard += 1;
      } while (instance.dirty && guard < 10);
    }

    instance.render = render;

    function walk(node, visit) {
      if (node === null || node === undefined) return;
      visit(node);
      for (const child of node.children ?? []) walk(child, visit);
    }

    function visibleText(node) {
      if (node === null || node === undefined) return "";
      if (node.kind === "text") return node.text;
      // <style> 是插件自己的样式表，不属于可见文案；测试用 nodeText() 单独断言。
      if (node.kind === "element" && node.type === "style") return "";
      let out = "";
      for (const child of node.children ?? []) out += visibleText(child);
      return out;
    }

    return {
      render,
      /** 整棵树的可见文本（按渲染顺序拼接；跳过 <style>）。 */
      text() {
        return visibleText(instance.tree);
      },
      /** 找到第一个满足条件的宿主元素。 */
      find(predicate) {
        let found = null;
        walk(instance.tree, (node) => {
          if (found === null && node.kind === "element" && predicate(node)) found = node;
        });
        return found;
      },
      findAll(predicate) {
        const found = [];
        walk(instance.tree, (node) => {
          if (node.kind === "element" && predicate(node)) found.push(node);
        });
        return found;
      },
      unmount() {
        instance.unmounted = true;
        instance.tree = null;
        for (const slot of instance.hooks) {
          if (slot !== undefined && typeof slot.cleanup === "function") {
            slot.cleanup();
            slot.cleanup = undefined;
          }
        }
      },
    };
  }

  return { React, mount };
}

function createSandboxDocument() {
  const styleTags = [];
  const head = {
    children: [],
    appendChild(node) {
      this.children.push(node);
    },
  };
  const document = {
    head,
    documentElement: head,
    querySelector() {
      return null;
    },
    createElement(tag) {
      const node = {
        tagName: String(tag).toUpperCase(),
        dataset: {},
        textContent: "",
        children: [],
        appendChild(child) {
          this.children.push(child);
        },
      };
      styleTags.push(node);
      return node;
    },
  };
  return { document, styleTags };
}

/**
 * 在最小环境里执行 client.js，返回模块注册与沙箱控制柄。
 * `options.parent` 不传表示同源但没有桥；`options.controlHandler` 用来模拟控制面。
 */
function loadClient(options = {}) {
  const registrations = [];
  const intervals = [];
  const clearedIntervals = [];
  const { document, styleTags } = createSandboxDocument();

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    document,
    URL: globalThis.URL,
    navigator: { hardwareConcurrency: 8 },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval(fn, ms) {
      const id = intervals.length + 1;
      intervals.push({ id, fn, ms });
      return id;
    },
    clearInterval(id) {
      clearedIntervals.push(id);
    },
  };
  vm.createContext(sandbox);
  sandbox.window = sandbox;
  sandbox.__ModuleLoader__ = {
    load(registration) {
      registrations.push(registration);
    },
  };

  const calls = [];
  let parent = options.parent;
  if (parent === undefined && options.controlHandler !== undefined) {
    parent = {
      __dshwebBridge: {
        control(op, payload) {
          calls.push({ op, payload });
          return options.controlHandler(op, payload);
        },
      },
    };
  }
  if (parent !== undefined) sandbox.parent = parent;

  vm.runInContext(CLIENT_SOURCE, sandbox, { filename: "packages/plugin-status/lib/client.js" });

  assert.equal(registrations.length, 1, "client.js 应该恰好注册一次 __ModuleLoader__.load");
  const registration = registrations[0];
  const fake = createFakeReact();
  const plugin = registration.factory((specifier) => {
    if (specifier === "react") return fake.React;
    throw new Error("client.js required a module outside the platform seed table: " + specifier);
  });

  return {
    plugin,
    registration,
    sandbox,
    styleTags,
    calls,
    intervals,
    clearedIntervals,
    mount: fake.mount,
  };
}

/** 让挂起的 promise 链（control 的 then、effect 里的 refresh）跑完。 */
async function settle(times = 8) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function findAction(handle, action) {
  const node = handle.find((element) => element.props["data-dshweb-action"] === action);
  assert.ok(node !== null, `找不到按钮 [data-dshweb-action=${action}]`);
  return node;
}

function findTab(handle, key) {
  const node = handle.find((element) => element.props["data-dshweb-tab"] === key);
  assert.ok(node !== null, `找不到 tab [data-dshweb-tab=${key}]`);
  return node;
}

function findChoice(handle, field, label) {
  const nodes = handle.findAll(
    (element) =>
      element.props["data-dshweb-choice"] === field && nodeText(element).trim() === label,
  );
  assert.ok(nodes.length > 0, `找不到选项 ${field}=${label}`);
  return nodes[0];
}

function nodeText(node) {
  let out = "";
  if (node === null || node === undefined) return out;
  if (node.kind === "text") return node.text;
  for (const child of node.children ?? []) out += nodeText(child);
  return out;
}

const STATUS = {
  phase: "live",
  version: "dev",
  timestamp: 1750000000000,
  startedAt: 1749999627655,
  uptimeMs: 372345,
  failure: null,
  vm: {
    state: "running",
    ready: true,
    startedAt: 1749999500000,
    startMs: 1234,
    path: "boot",
    capabilityPort: 5051,
    tcpDataPort: 5052,
    cpus: 2,
    memoryMiB: 2048,
  },
  dataDisk: {
    mode: "persistent",
    persistent: true,
    sizeMiB: 4096,
    identity: "dshweb-data-v1 size=4294967296 bs=4096",
    notice: null,
    storagePersisted: true,
  },
  dsh: {
    state: "ready",
    workerReady: true,
    readyAt: 1749999600000,
    bootMs: 2345,
    pid: 4242,
    runtime: "process",
    authority: "127.0.0.1:3080",
    port: 3080,
    failure: null,
  },
  network: {
    mode: "wisp",
    servers: ["wss://wisp.example.com/"],
    doh: "auto",
    applied: true,
    source: "config",
  },
  boot: {
    currentPhase: "启动 DSH",
    phases: [
      { phase: "启动内核", detail: "SMP", atMs: 900 },
      { phase: "启动 DSH", detail: null, atMs: 5200 },
    ],
    freshMs: null,
    assetsMs: 900,
    machineReadyMs: 3000,
    dshReadyMs: 5000,
    liveMs: 5200,
  },
  config: {
    dataDiskSizeMiB: 4096,
    cpus: 2,
    memoryMiB: 2048,
    network: { mode: "wisp", servers: ["wss://wisp.example.com/"], doh: "auto" },
  },
  restartRequired: [],
  page: { crossOriginIsolated: true, debug: true, serviceWorker: true },
};

const METRICS = {
  timestamp: 1750000000000,
  kernel: { uptimeMs: 123456, cpus: 2, memoryMiB: 2048, switches: 100, idles: 200, yields: 300 },
  guest: {
    cpuBusyPct: 42,
    memoryTotalMiB: 2000,
    memoryUsedMiB: 1200,
    diskTotalMiB: 4096,
    diskUsedMiB: 128,
    sampled: true,
    error: null,
  },
  block: { reads: 10, writes: 20, readBytes: 4096, writeBytes: 8192 },
  net: { rx: 123456, tx: 65432, tcpOpened: 3, dns: 1 },
  vsock: { open: 1, accepted: 2, connected: 1 },
  dshPid: 4242,
};

const CONFIG_READ = {
  config: STATUS.config,
  defaults: {
    dataDiskSizeMiB: 4096,
    cpus: 2,
    memoryMiB: 2048,
    network: { mode: "off", servers: [], doh: "auto" },
  },
  persisted: true,
  restartRequired: [],
  warnings: [],
};

/** 标准控制面：status/metrics/config.get 都有，其余按 handler 覆盖。 */
function standardControl(overrides = {}) {
  return async (op, payload) => {
    if (op === "status") return STATUS;
    if (op === "metrics") return METRICS;
    if (op === "config.get") return CONFIG_READ;
    if (op === "config.set") {
      return {
        config: {
          dataDiskSizeMiB: payload.dataDiskSizeMiB,
          cpus: payload.cpus,
          memoryMiB: payload.memoryMiB,
          network: payload.network,
        },
        defaults: CONFIG_READ.defaults,
        persisted: true,
        changed: [],
        restartRequired: [],
        warnings: [],
      };
    }
    if (typeof overrides[op] === "function") return overrides[op](payload);
    throw new Error("unexpected op " + op);
  };
}

test("经典脚本注册：id 与包名一致，factory 返回插件面", () => {
  const loaded = loadClient();
  assert.equal(loaded.registration.id, "@dshweb/status");
  assert.equal(typeof loaded.registration.factory, "function");
  assert.equal(typeof loaded.plugin.apply, "function");
  assert.deepEqual([...loaded.plugin.inject], ["slots"]);
});

test("apply(ctx)：在 settings.section 注册 DSH in Browser 行（内部 id 仍是 dshweb）", () => {
  const loaded = loadClient();
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(name, factory) {
        injected.push(name);
        return factory();
      },
      register(options, component) {
        registered.push({ options, component });
        return { options, component };
      },
    },
  };
  loaded.plugin.apply(ctx);
  assert.deepEqual(injected, ["settings.section"]);
  assert.equal(registered.length, 1);
  const options = registered[0].options;
  assert.equal(options.name, "settings.section");
  assert.equal(options.id, "dshweb");
  assert.equal(options.order, 25);
  assert.equal(options.label, "DSH in Browser");
  assert.equal(registered[0].component, loaded.plugin.__internals.StatusSection);
});

test("factory 无副作用：样式随组件挂载（factory 不写 document.head）", async () => {
  const loaded = loadClient({ controlHandler: standardControl() });
  assert.equal(loaded.styleTags.length, 0, "factory 不应直接创建 <style>");

  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  const style = handle.find((element) => element.type === "style");
  assert.ok(style !== null, "组件必须渲染 <style>");
  assert.equal(style.props["data-plugin-css"], "@dshweb/status/SettingsSection.module.css");
  assert.match(nodeText(style), /dshweb-kit__tabs/u);
  assert.match(nodeText(style), /--dsw-alias-settings-card-fill/u);

  handle.unmount();
  assert.equal(
    handle.find((element) => element.type === "style"),
    null,
    "卸载后样式元素应从树里消失",
  );
});

test("概览：状态行 + 四张监控卡（CPU/内存/数据盘/网络）", async () => {
  const loaded = loadClient({ controlHandler: standardControl() });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();

  const text = handle.text();
  assert.match(text, /^DSH in Browser/u);
  assert.match(text, /概览/u);
  assert.match(text, /设置/u);
  assert.match(text, /数据盘/u);
  assert.match(text, /关于/u);

  // 状态投影：页面/VM/DSH/端口/guest pid/uptime/网络。
  assert.match(text, /已就绪/u);
  assert.match(text, /127\.0\.0\.1:3080/u);
  assert.match(text, /4242/u, "guest pid 必须显示真实值");
  assert.match(text, /6 分 12 秒/u);
  assert.match(text, /wisp 已启用/u);

  // 监控卡：42% CPU、1.2 GiB / 2 GiB 内存、128 MiB / 4 GiB 数据盘。
  const cpuCard = handle.find((element) => element.props["data-dshweb-metric"] === "cpu");
  assert.ok(cpuCard !== null);
  assert.match(nodeText(cpuCard), /42/u);
  assert.match(nodeText(cpuCard), /2 vCPU/u);
  const memCard = handle.find((element) => element.props["data-dshweb-metric"] === "memory");
  assert.match(nodeText(memCard), /1\.2 GiB/u);
  assert.match(nodeText(memCard), /2 GiB/u);
  const diskCard = handle.find((element) => element.props["data-dshweb-metric"] === "disk");
  assert.match(nodeText(diskCard), /128 MiB/u);
  assert.match(nodeText(diskCard), /4 GiB/u);
  const netCard = handle.find((element) => element.props["data-dshweb-metric"] === "network");
  assert.match(nodeText(netCard), /120\.6 KiB/u);
  assert.match(nodeText(netCard), /63\.9 KiB/u);
  assert.equal(
    handle.findAll((element) => element.type === "svg").length,
    3,
    "CPU/内存/数据盘三条曲线",
  );

  assert.ok(
    loaded.calls.some((call) => call.op === "metrics"),
    "概览必须请求真实 metrics",
  );
  assert.ok(
    loaded.calls.some((call) => call.op === "config.get"),
    "设置草稿数据来自 config.get",
  );
  assert.equal(loaded.intervals.length, 1);
  assert.equal(loaded.intervals[0].ms, 2000);
});

test("设置：改 vCPU/服务器并保存，restartRequired 显示为重启提示", async () => {
  const loaded = loadClient({
    controlHandler: async (op, payload) => {
      if (op === "config.set") {
        return {
          config: {
            dataDiskSizeMiB: payload.dataDiskSizeMiB,
            cpus: payload.cpus,
            memoryMiB: payload.memoryMiB,
            network: payload.network,
          },
          defaults: CONFIG_READ.defaults,
          persisted: true,
          changed: ["cpus"],
          restartRequired: ["cpus"],
          warnings: [],
        };
      }
      return standardControl()(op, payload);
    },
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();

  findTab(handle, "settings").props.onClick();
  await settle();
  assert.match(handle.text(), /计算/u);
  assert.match(handle.text(), /本次启动：2 核/u);
  assert.match(handle.text(), /数据盘大小/u);

  findChoice(handle, "cpus", "4").props.onClick();
  await settle();
  const textarea = handle.find((element) => element.type === "textarea");
  assert.ok(textarea !== null, "wisp 服务器要能编辑");
  textarea.props.onChange({ target: { value: "wss://a.example/\nwss://b.example/" } });
  await settle();

  const save = findAction(handle, "save");
  assert.equal(save.props.disabled, false, "有改动且合法时保存按钮应可用");
  save.props.onClick();
  await settle();

  const call = loaded.calls.find((entry) => entry.op === "config.set");
  assert.ok(call !== undefined, "必须调用 config.set");
  assert.equal(call.payload.cpus, 4);
  assert.equal(call.payload.memoryMiB, 2048);
  assert.equal(call.payload.dataDiskSizeMiB, 4096);
  assert.equal(call.payload.network.mode, "wisp");
  assert.deepEqual([...call.payload.network.servers], ["wss://a.example/", "wss://b.example/"]);
  assert.equal(call.payload.network.doh, "auto");

  assert.match(handle.text(), /设置已保存/u);
  assert.match(handle.text(), /vCPU/u, "重启提示要列出键的中文名");
  assert.ok(handle.find((element) => element.props["data-dshweb-banner"] === "warn") !== null);

  // 两段式重启：第一次只是确认文案，第二次才发 restart。
  const restart = findAction(handle, "restart");
  restart.props.onClick();
  await settle();
  assert.equal(
    loaded.calls.some((entry) => entry.op === "restart"),
    false,
  );
  assert.match(handle.text(), /确认重启/u);
  findAction(handle, "restart").props.onClick();
  await settle();
  assert.ok(
    loaded.calls.some((entry) => entry.op === "restart"),
    "第二次点击必须真的重启",
  );
});

test("设置：客户端校验阻止保存（数据盘越界 / wisp 无服务器）", async () => {
  const loaded = loadClient({ controlHandler: standardControl() });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "settings").props.onClick();
  await settle();

  const disk = handle.find((element) => element.props["data-dshweb-input"] === "disk-size");
  assert.ok(disk !== null);
  disk.props.onChange({ target: { value: "" } });
  await settle();
  assert.match(handle.text(), /数据盘必须是 4–64 GiB 的整数/u);
  assert.equal(findAction(handle, "save").props.disabled, true);

  // 再填回合法值，关掉 wisp 再打开（清空服务器）验证第二个校验。
  disk.props.onChange({ target: { value: "8" } });
  await settle();
  const switchNode = handle.find((element) => element.props["data-dshweb-field"] === "network");
  switchNode.props.onClick();
  await settle();
  // 当前配置是 wisp：第一次点击关闭（textarea 隐藏），再点一次打开后才可编辑。
  handle.find((element) => element.props["data-dshweb-field"] === "network").props.onClick();
  await settle();
  const textarea = handle.find((element) => element.type === "textarea");
  assert.ok(textarea !== null, "重新打开 wisp 后应出现服务器输入框");
  textarea.props.onChange({ target: { value: "" } });
  await settle();
  assert.match(handle.text(), /启用 wisp 需要至少一个服务器地址/u);
  assert.equal(findAction(handle, "save").props.disabled, true);
  assert.equal(
    loaded.calls.some((entry) => entry.op === "config.set"),
    false,
  );
});

test("设置：服务端 warnings 原样显示（非法值被忽略时用户必须看得到）", async () => {
  const warning = 'network.doh 只能是 "auto"、"off" 或 http(s) 地址，收到 "ftp://x"，已忽略';
  const loaded = loadClient({
    controlHandler: async (op, payload) => {
      if (op === "config.set") {
        return {
          config: CONFIG_READ.config,
          defaults: CONFIG_READ.defaults,
          persisted: true,
          changed: ["cpus"],
          restartRequired: ["cpus"],
          warnings: [warning],
        };
      }
      return standardControl()(op, payload);
    },
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "settings").props.onClick();
  await settle();
  findChoice(handle, "cpus", "4").props.onClick();
  await settle();
  findAction(handle, "save").props.onClick();
  await settle();
  assert.ok(handle.text().includes(warning), "warnings 必须原样展示：" + handle.text());
});

test("设置：测试 wisp 连接（network.probe）显示每个服务器的结果", async () => {
  const loaded = loadClient({
    controlHandler: standardControl({
      "network.probe": () => ({
        results: [{ server: "wss://wisp.example.com/", ok: true, ms: 120, error: null }],
      }),
    }),
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "settings").props.onClick();
  await settle();
  findAction(handle, "probe").props.onClick();
  await settle();
  const call = loaded.calls.find((entry) => entry.op === "network.probe");
  assert.ok(call !== undefined);
  assert.deepEqual([...call.payload.servers], ["wss://wisp.example.com/"]);
  assert.match(handle.text(), /可连接/u);
  assert.match(handle.text(), /120 ms/u);
});

test("数据盘：导出成功显示文件名/大小，下载由页面触发", async () => {
  const loaded = loadClient({
    controlHandler: standardControl({
      exportDataDisk: () => ({
        bytes: new Uint8Array(0),
        sizeBytes: 268435456,
        filename: "dshweb-data.2026-11-26.kwsparse",
      }),
    }),
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "data").props.onClick();
  await settle();
  findAction(handle, "export").props.onClick();
  await settle();
  assert.match(handle.text(), /已导出数据盘/u);
  assert.match(handle.text(), /dshweb-data\.2026-11-26\.kwsparse/u);
  assert.match(handle.text(), /256\.0 MiB/u);
  const call = loaded.calls.find((entry) => entry.op === "exportDataDisk");
  assert.equal(call.payload.download, true);
});

test("数据盘：导出失败原样显示真实 message（跨 realm 的 Error 形状）", async () => {
  const reason = "本页数据盘不是持久盘（另一个标签页持有持久数据盘）；没有可导出的已落盘数据";
  const loaded = loadClient({
    controlHandler: standardControl({
      exportDataDisk: () => Promise.reject({ message: reason }),
    }),
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "data").props.onClick();
  await settle();
  findAction(handle, "export").props.onClick();
  await settle();
  assert.match(handle.text(), /导出失败/u);
  assert.ok(handle.text().includes(reason));
});

test('数据盘：导入把 File 原样交给 control("importDataDisk")', async () => {
  const file = {
    name: "dshweb-data.kwsparse",
    size: 3,
    arrayBuffer: async () => new ArrayBuffer(3),
  };
  const loaded = loadClient({
    controlHandler: standardControl({
      importDataDisk: () => ({ blocks: 65536, sizeBytes: 268435456 }),
    }),
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "data").props.onClick();
  await settle();

  findAction(handle, "import").props.onClick();
  const input = handle.find((element) => element.props["data-dshweb-status-file"] !== undefined);
  assert.ok(input !== null);
  input.props.onChange({ target: { files: [file], value: "" } });
  await settle();

  const call = loaded.calls.find((entry) => entry.op === "importDataDisk");
  assert.ok(call !== undefined);
  assert.equal(call.payload, file);
  assert.match(handle.text(), /已导入数据盘/u);
});

test("数据盘：清空两段式确认，第二次才发 clearData", async () => {
  const loaded = loadClient({
    controlHandler: standardControl({
      clearData: () => ({ scheduled: true, url: "http://127.0.0.1:53100/?fresh=" }),
    }),
  });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  findTab(handle, "data").props.onClick();
  await settle();

  findAction(handle, "clear").props.onClick();
  await settle();
  assert.equal(
    loaded.calls.some((entry) => entry.op === "clearData"),
    false,
  );
  assert.match(handle.text(), /确认清空（不可恢复）/u);

  findAction(handle, "clear-confirm").props.onClick();
  await settle();
  assert.ok(loaded.calls.some((entry) => entry.op === "clearData"));
  assert.match(handle.text(), /已安排清空/u);
  assert.match(handle.text(), /\?fresh/u);
});

test("没有控制面（独立 DSH 前端 / 桥未装）：显示 CONTROL_MISSING", async () => {
  const loaded = loadClient({ parent: undefined });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  assert.ok(handle.text().includes("control plane unavailable"), "实际文本：" + handle.text());
  findTab(handle, "data").props.onClick();
  await settle();
  findAction(handle, "export").props.onClick();
  await settle();
  assert.match(handle.text(), /control plane unavailable/u);
});

test("卸载时清理轮询 timer（设置页关掉后停止轮询）", async () => {
  const loaded = loadClient({ controlHandler: standardControl() });
  const handle = loaded.mount(loaded.plugin.__internals.StatusSection);
  handle.render();
  await settle();
  assert.equal(loaded.intervals.length, 1);
  handle.unmount();
  assert.deepEqual(loaded.clearedIntervals, [loaded.intervals[0].id]);
});

test("纯函数：草稿/patch/校验/状态投影", () => {
  const internals = loadClient().plugin.__internals;
  assert.equal(internals.formatUptime(372345), "6 分 12 秒");
  assert.equal(internals.formatUptime(45_000), "45 秒");
  assert.equal(internals.formatUptime(3_723_000), "1 小时 2 分");
  assert.equal(internals.formatUptime(null), "—");
  assert.equal(internals.formatDuration(1234), "1.2 s");
  assert.equal(internals.formatDuration(480), "480 ms");
  assert.equal(internals.formatBytes(268435456), "256.0 MiB");
  assert.equal(internals.formatBytes(1536), "1.5 KiB");
  assert.equal(internals.formatGiB(4096), "4 GiB");
  assert.equal(internals.formatGiB(128), "128 MiB");
  assert.equal(internals.errorText({ message: "真实原因" }), "真实原因");
  assert.equal(internals.errorText("bare string"), "bare string");

  const draft = internals.draftFromConfig(STATUS.config);
  assert.deepEqual(
    { ...draft },
    {
      cpus: 2,
      memoryMiB: 2048,
      dataDiskGiB: 4,
      networkMode: "wisp",
      wispText: "wss://wisp.example.com/",
      dohMode: "auto",
      dohCustom: "",
    },
  );
  const patch = internals.draftToPatch(draft);
  assert.equal(patch.dataDiskSizeMiB, 4096);
  assert.deepEqual([...patch.network.servers], ["wss://wisp.example.com/"]);

  assert.deepEqual(
    [...internals.parseServers(" wss://a \nwss://b, wss://a\n")],
    ["wss://a", "wss://b"],
  );
  assert.equal(internals.isDraftDirty(draft, STATUS.config), false);
  assert.equal(internals.isDraftDirty({ ...draft, cpus: 4 }, STATUS.config), true);

  assert.deepEqual([...internals.validateDraft(draft)], []);
  const bad = internals.validateDraft({
    ...draft,
    cpus: 0,
    memoryMiB: 100,
    dataDiskGiB: 1,
    networkMode: "wisp",
    wispText: "",
  });
  assert.deepEqual([...bad.map((issue) => issue.field)], ["cpus", "memory", "disk", "servers"]);

  const projection = internals.describeStatus(STATUS);
  assert.deepEqual(
    [...projection.runtime.map((row) => row.label)],
    ["页面", "虚拟机", "DSH", "webserver", "guest pid", "运行时长", "数据盘", "网络", "跨源隔离"],
  );
  assert.equal(projection.runtime.find((row) => row.label === "guest pid").value, "4242");
  assert.deepEqual(
    [...projection.boot.map((row) => row.label)],
    ["机器就绪", "DSH 就绪", "界面就绪"],
  );
  assert.equal(projection.phases.length, 2);
});

test("控制面：沿同源父链探测（最多 8 层），同步抛出归一成 rejected Promise", async () => {
  const bridgeHolder = {
    __dshwebBridge: {
      control() {
        throw new Error("bridge boom");
      },
    },
  };
  const loaded = loadClient({ parent: { parent: bridgeHolder } });
  const control = loaded.plugin.__internals.resolveControl();
  assert.equal(typeof control, "function");
  await assert.rejects(control("status"), /bridge boom/u);

  const aliasLoaded = loadClient({ parent: {} });
  aliasLoaded.sandbox.__dshwebControl = async () => STATUS;
  const aliasControl = aliasLoaded.plugin.__internals.resolveControl();
  assert.equal(typeof aliasControl, "function");
  const value = await aliasControl("status");
  assert.equal(value.phase, "live");
});
