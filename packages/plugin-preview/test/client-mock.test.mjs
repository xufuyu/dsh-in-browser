/**
 * `@dshweb/preview` 的 mock 页面验证：用 Node `vm` 跑构建产物 `lib/client.js`，断言注册
 * 契约（preview tab + 两个 slot）、地址解析、空态、提交/后退/前进/刷新/外部打开，以及
 * iframe 的 credentialless、按 target 重建与卸载清理。
 *
 * 不跑真浏览器：fake React + fake iframe 足够把交互钉死，真 DOM 的 e2e 不在本仓库提交。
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

  const renderText = (text) => ({ kind: "text", text: String(text) });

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
      hostNodes: [],
      replaceChildren(...nodes) {
        this.hostNodes = nodes;
      },
    };
    if (props.ref !== undefined && props.ref !== null) {
      if (typeof props.ref === "function") props.ref(element);
      else props.ref.current = element;
    }
    return element;
  }

  function mount(component, props) {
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
          instance.tree = renderNode(React.createElement(component, props));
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

    return {
      render,
      text() {
        let out = "";
        walk(instance.tree, (node) => {
          if (node.kind === "text" && !(node.parentType === "style")) out += node.text;
        });
        return out;
      },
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

function createIframe() {
  const attrs = {};
  const listeners = {};
  return {
    tagName: "IFRAME",
    attrs,
    listeners,
    src: "",
    className: "",
    title: "",
    referrerPolicy: "",
    contentWindow: null,
    removed: false,
    setAttribute(name, value) {
      attrs[name] = String(value);
    },
    getAttribute(name) {
      return attrs[name];
    },
    removeAttribute(name) {
      delete attrs[name];
    },
    addEventListener(type, fn) {
      listeners[type] = [...(listeners[type] ?? []), fn];
    },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] ?? []).filter((item) => item !== fn);
    },
    remove() {
      this.removed = true;
    },
    dispatch(type) {
      for (const fn of listeners[type] ?? []) fn();
    },
  };
}

function createSandboxDocument() {
  const styleTags = [];
  const iframes = [];
  const head = {
    children: [],
    appendChild(node) {
      this.children.push(node);
    },
  };
  const document = {
    head,
    documentElement: head,
    visibilityState: "visible",
    querySelector() {
      return null;
    },
    createElement(tag) {
      if (String(tag).toLowerCase() === "iframe") {
        const frame = createIframe();
        iframes.push(frame);
        return frame;
      }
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
  return { document, styleTags, iframes };
}

function loadClient() {
  const registrations = [];
  const { document, styleTags, iframes } = createSandboxDocument();
  const opened = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    document,
    URL: globalThis.URL,
    location: { origin: "http://localhost:5173", href: "http://localhost:5173/proxy/3000/" },
    navigator: { hardwareConcurrency: 8 },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    open(url, target, features) {
      opened.push({ url, target, features });
      return null;
    },
  };
  vm.createContext(sandbox);
  sandbox.window = sandbox;
  sandbox.__ModuleLoader__ = {
    load(registration) {
      registrations.push(registration);
    },
  };
  vm.runInContext(CLIENT_SOURCE, sandbox, { filename: "packages/plugin-preview/lib/client.js" });
  assert.equal(registrations.length, 1);
  const registration = registrations[0];
  const fake = createFakeReact();
  const plugin = registration.factory((specifier) => {
    if (specifier === "react") return fake.React;
    throw new Error(`client.js required a module outside the platform seed table: ${specifier}`);
  });
  return { plugin, registration, sandbox, styleTags, iframes, opened, mount: fake.mount };
}

async function settle(times = 8) {
  for (let index = 0; index < times; index += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

const findAction = (handle, action) => {
  const node = handle.find((element) => element.props["data-dshweb-action"] === action);
  assert.ok(node !== null, `找不到按钮 ${action}`);
  return node;
};
const findAddress = (handle) => {
  const node = handle.find((element) => element.props["data-dshweb-address"] !== undefined);
  assert.ok(node !== null, "找不到地址输入框");
  return node;
};
const liveFrames = (loaded) => loaded.iframes.filter((frame) => !frame.removed);

test("经典脚本注册 + preview tab/slot 契约", () => {
  const loaded = loadClient();
  assert.equal(loaded.registration.id, "@dshweb/preview");
  assert.deepEqual([...loaded.plugin.inject], ["slots", "sidebarRightTabs"]);
  const registered = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(name, factory) {
        injected.push(name);
        return factory();
      },
      register(options, component) {
        registered.push({ options, component });
        return options;
      },
    },
    sidebarRightTabs: {
      register(options) {
        registered.push({ tab: options });
        return options;
      },
    },
    effect(run) {
      return run();
    },
  };
  loaded.plugin.apply(ctx);
  const tab = registered.find((item) => item.tab !== undefined)?.tab;
  assert.equal(tab.id, "@dshweb/preview");
  assert.equal(tab.kind, "preview");
  assert.equal(tab.multiple, true);
  assert.equal(tab.title(), "预览");
  assert.deepEqual([...injected], ["sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
});

test("factory 无副作用；样式随组件挂载", async () => {
  const loaded = loadClient();
  assert.equal(loaded.styleTags.length, 0);
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  const style = handle.find((element) => element.type === "style");
  assert.ok(style !== null);
  assert.equal(style.props["data-plugin-css"], "@dshweb/preview/PreviewPane.module.css");
});

test("地址解析：本机走 /proxy，外部直连", () => {
  const resolve = loadClient().plugin.__internals.resolvePreviewAddress;
  const local = resolve("localhost:3000/a?x=1#h", "http://localhost:5173");
  assert.equal(local.ok, true);
  assert.equal(local.target.kind, "local");
  assert.equal(local.target.src, "/proxy/3000/a?x=1#h");
  assert.equal(local.target.url, "http://localhost:3000/a?x=1#h");
  assert.equal(local.target.port, 3000);

  const bare = resolve("8080/api", "http://localhost:5173");
  assert.equal(bare.ok, true);
  assert.equal(bare.target.src, "/proxy/8080/api");

  const external = resolve("https://example.com/x", "http://localhost:5173");
  assert.equal(external.ok, true);
  assert.equal(external.target.kind, "external");
  assert.equal(external.target.src, "https://example.com/x");

  const display = loadClient().plugin.__internals.displayUrlForLocal(
    { kind: "local", url: "http://localhost:3000/", src: "/proxy/3000/", port: 3000 },
    "/proxy/3000/a%20b",
    "?x=1",
    "#h",
  );
  assert.equal(display, "http://localhost:3000/a%20b?x=1#h");

  const noScheme = resolve("example.com", "http://localhost:5173");
  assert.equal(noScheme.ok, true);
  assert.equal(noScheme.target.src, "https://example.com/");

  for (const [input, pattern] of [
    ["", /请输入地址/u],
    ["localhost", /显式端口/u],
    ["https://localhost:3000", /只支持 http/u],
    ["ftp://example.com", /只支持 HTTP/u],
    ["https://user:secret@example.com", /用户名或密码/u],
    ["http://localhost:5173/x", /DSH 应用自身/u],
  ]) {
    const result = resolve(input, "http://localhost:5173");
    assert.equal(result.ok, false, `应拒绝 ${input}`);
    assert.match(result.reason, pattern);
  }
});

test("空态：不自动打开 DSH，也不请求控制面", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  assert.match(handle.text(), /输入 HTTP\(S\) 地址开始浏览/u);
  assert.equal(liveFrames(loaded).length, 0);
  assert.equal(findAddress(handle).props.value, "");
});

test("提交本机地址：iframe src 映射成 /proxy/<port>", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  findAddress(handle).props.onChange({ target: { value: "localhost:8080/a?x=1" } });
  await settle();
  handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  const frame = liveFrames(loaded).at(-1);
  assert.equal(frame.src, "/proxy/8080/a?x=1");
  assert.equal(frame.getAttribute("credentialless"), undefined);
  assert.equal(findAddress(handle).props.value, "http://localhost:8080/a?x=1");
});

test("提交外部地址：iframe 直连 + credentialless", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  findAddress(handle).props.onChange({ target: { value: "https://example.com/x" } });
  await settle();
  handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  const frame = liveFrames(loaded).at(-1);
  assert.equal(frame.src, "https://example.com/x");
  assert.equal(frame.getAttribute("credentialless"), "");
});

test("非法地址只显示真实原因，不创建 iframe", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  findAddress(handle).props.onChange({ target: { value: "https://localhost:3000" } });
  await settle();
  handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(liveFrames(loaded).length, 0);
  assert.match(handle.text(), /本机地址只支持 http/u);
});

test("后退/前进只换 src，不调用 iframe 的 history", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  const submit = (value) => {
    findAddress(handle).props.onChange({ target: { value } });
    handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  };
  submit("localhost:3000/a");
  await settle();
  submit("https://example.com/b");
  await settle();
  findAction(handle, "back").props.onClick();
  await settle();
  assert.equal(liveFrames(loaded).at(-1).src, "/proxy/3000/a");
  findAction(handle, "forward").props.onClick();
  await settle();
  assert.equal(liveFrames(loaded).at(-1).src, "https://example.com/b");
  assert.equal(liveFrames(loaded).at(-1).contentWindow?.history, undefined);
});

test("刷新重建 iframe；外部打开只对外部目标可用", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  findAddress(handle).props.onChange({ target: { value: "localhost:3000" } });
  handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  findAction(handle, "reload").props.onClick();
  await settle();
  assert.equal(loaded.iframes.length, 2, "刷新应重建一次 iframe");
  assert.equal(liveFrames(loaded).length, 1, "上一个 iframe 应被移除");
  assert.equal(findAction(handle, "external").props.disabled, true);

  findAddress(handle).props.onChange({ target: { value: "https://example.com/x" } });
  handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(findAction(handle, "external").props.disabled, false);
  findAction(handle, "external").props.onClick();
  assert.equal(loaded.opened.at(-1).url, "https://example.com/x");
});

test("params.url：带参打开直接加载", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody, {
    useTabInfo: () => ({ tab: { id: "t", navigation: { params: { url: "localhost:3000/app" } } } }),
  });
  handle.render();
  await settle();
  assert.equal(liveFrames(loaded).at(-1).src, "/proxy/3000/app");
});

test("标题：不显示端口/代理", () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewTitle);
  handle.render();
  assert.match(handle.text(), /预览/u);
  assert.doesNotMatch(handle.text(), /proxy|端口/u);
});

test("卸载移除 iframe 与样式", async () => {
  const loaded = loadClient();
  const handle = loaded.mount(loaded.plugin.__internals.PreviewBody);
  handle.render();
  await settle();
  findAddress(handle).props.onChange({ target: { value: "localhost:3000" } });
  handle.find((element) => element.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  assert.equal(liveFrames(loaded).length, 1);
  handle.unmount();
  assert.equal(liveFrames(loaded).length, 0);
  assert.equal(
    handle.find((element) => element.type === "style"),
    null,
  );
});
