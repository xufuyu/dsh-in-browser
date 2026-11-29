// @ts-nocheck
// 经典脚本：在预览 iframe 里替换 window.WebSocket，必须保持 IIFE 且不能有 ESM 语法。
// 这段代码刻意返回原生 WebSocket 实例、动态挂 `_id`，TS 的类构造器返回类型无法表达；
// 由 `classic:check` 保证它能按目标编译，行为由浏览器端 e2e 覆盖。
// SPDX-License-Identifier: GPL-3.0-or-later
// 由 ref/unkernel/web/public/vm-ws.js（MIT, Copyright (C) 2026 Pooya Parsa）改写；
// 路由从 /vm/<vmId>/<port>/ 换成单一路由 /proxy/<port>/（见 packages/app/sw.ts）。
//
// ── 为什么需要这个脚本 ───────────────────────────────────────────────
//
// WebSocket 的握手是 HTTP 升级，Service Worker 的 fetch 事件收不到它（浏览器直接交给
// 网络）。所以 SW 在代理的 HTML 里注入这个**普通脚本**（必须是经典脚本，不能是 module：
// 它要先于页面脚本执行）：替换 `window.WebSocket`，把连接请求经 BroadcastChannel
// 交给顶层页面的 relay（页面 relay 用 DSH Worker 的合成 socket，或 guest 的原始 TCP）。
//
// ── URL 怎么解析 ────────────────────────────────────────────────────
//
//   same-origin /proxy/<port>/...   → 该 port（显式前缀）
//   same-origin 其它路径             → 本文档的端口（root-relative /api/stream 等）
//   localhost/127.0.0.1:<port>      → 该 port（`new WebSocket("ws://127.0.0.1:3080/x")`）
//   其它 origin                      → 浏览器自己的 WebSocket（不接管）
//
// 消息（id 是 socket 的随机 id）：
//   here -> page: ws-open {id, port, path, protocols}、ws-send {id, data}、
//                 ws-ack {id}、ws-close {id, code, reason}
//   page -> here: ws-accept {id}、ws-opened {id, protocol}、ws-msg {id, data}、
//                 ws-sent {id, n}、ws-closed {id, code, reason, wasClean}、ws-error {id, message}
(() => {
  "use strict";
  const script = document.currentScript;
  const docPort = Number(script?.dataset.dshwebPort);
  const Native = window.WebSocket;
  if (!(docPort > 0) || !Native || typeof BroadcastChannel !== "function" || Native.__dshwebPreview)
    return;

  /** /proxy/<port>（单一路由，与 SW 的 PREVIEW_RE 一致）。 */
  const PREVIEW_RE = /^\/proxy\/(\d{1,5})(\/.*)?$/;
  const ACCEPT_MS = 5000;
  const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
  const enc = new TextEncoder();
  // 每个 iframe 一个唯一名字（父页面在设置 src 前写 frame.name）。BroadcastChannel 是
  // 同源全标签共享的，如果所有 iframe 都用同一个频道，owner 和 follower 会各自为对方的
  // WS 打开一条 guest 连接（DSH 会看到重复控制流）。tab 只用于消息过滤，不参与认证。
  const TAB = typeof window.name === "string" ? window.name : "";
  const chan = new BroadcastChannel("dshweb-preview");
  /** id -> socket */
  const sockets = new Map();

  chan.onmessage = (e) => {
    const d = e.data;
    // 旧页面/未设名的 iframe 没有 tab；为了兼容仍然接收，但新页面必须带 tab。
    if (d && typeof d.tab === "string" && d.tab !== TAB) return;
    const s = d && typeof d.id === "string" && sockets.get(d.id);
    if (s) s._fromPage(d);
  };
  const post = (m) => {
    try {
      chan.postMessage({ ...m, tab: TAB });
    } catch {
      /* 通道关了 */
    }
  };

  addEventListener("pagehide", () => {
    for (const s of [...sockets.values()]) {
      post({ t: "ws-close", id: s._id });
      s._end(1001, "", false);
    }
  });

  /** URL → {port, path}；null 表示"不归预览管"，用浏览器自己的 WebSocket。 */
  function target(u) {
    if (u.host === location.host) {
      const m = PREVIEW_RE.exec(u.pathname);
      if (!m) return { port: docPort, path: u.pathname + u.search }; // root-relative：本文档的端口
      return { port: Number(m[1]), path: (m[2] ?? "/") + u.search };
    }
    if (LOCAL.has(u.hostname)) {
      const port = Number(u.port) || (u.protocol === "wss:" ? 443 : 80);
      return { port, path: u.pathname + u.search };
    }
    return null;
  }

  const domError = (msg, name) => new DOMException(msg, name);
  const byteLength = (d) =>
    typeof d === "string" ? enc.encode(d).length : d instanceof Blob ? d.size : d.byteLength;
  const newId = () =>
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");

  class WebSocket extends EventTarget {
    #url;
    #origin;
    #state = 0;
    #protocol = "";
    #binaryType = "blob";
    #buffered = 0;
    #timer = 0;
    /** 发送顺序：Blob 读取串行化。 */
    #chain = null;

    constructor(url, protocols) {
      let u;
      try {
        u = new URL(String(url), document.baseURI);
      } catch {
        throw domError(
          `Failed to construct 'WebSocket': The URL '${url}' is invalid.`,
          "SyntaxError",
        );
      }
      if (u.protocol === "http:") u.protocol = "ws:";
      else if (u.protocol === "https:") u.protocol = "wss:";
      if (u.protocol !== "ws:" && u.protocol !== "wss:")
        throw domError(
          `Failed to construct 'WebSocket': The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '${u.protocol}' is not allowed.`,
          "SyntaxError",
        );
      if (u.hash)
        throw domError(
          `Failed to construct 'WebSocket': The URL contains a fragment identifier ('${u.hash}').`,
          "SyntaxError",
        );
      const t = target(u);
      if (!t) return protocols === undefined ? new Native(u.href) : new Native(u.href, protocols);
      const list =
        protocols === undefined
          ? []
          : typeof protocols === "string"
            ? [protocols]
            : [...protocols].map(String);
      for (const p of list)
        if (!TOKEN.test(p))
          throw domError(
            `Failed to construct 'WebSocket': The subprotocol '${p}' is invalid.`,
            "SyntaxError",
          );
      if (new Set(list).size !== list.length)
        throw domError(
          "Failed to construct 'WebSocket': The subprotocol is duplicated.",
          "SyntaxError",
        );
      if (!(t.port >= 1 && t.port <= 65535))
        throw domError(`Failed to construct 'WebSocket': Bad port in '${u.href}'.`, "SyntaxError");
      super();
      this.#url = u.href;
      this.#origin = u.origin;
      this._id = newId();
      sockets.set(this._id, this);
      post({ t: "ws-open", id: this._id, port: t.port, path: t.path, protocols: list });
      this.#timer = setTimeout(
        () =>
          this._end(1006, "", false, "没有 DSHWeb 页面接管这条连接（请保留运行这台机器的页面）"),
        ACCEPT_MS,
      );
    }

    static [Symbol.hasInstance](o) {
      return Function.prototype[Symbol.hasInstance].call(this, o) || o instanceof Native;
    }

    get url() {
      return this.#url;
    }
    get readyState() {
      return this.#state;
    }
    get protocol() {
      return this.#protocol;
    }
    get extensions() {
      return "";
    }
    get bufferedAmount() {
      return this.#buffered;
    }
    get binaryType() {
      return this.#binaryType;
    }
    set binaryType(v) {
      if (v === "blob" || v === "arraybuffer") this.#binaryType = v;
    }

    send(data) {
      if (this.#state === 0)
        throw domError(
          "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.",
          "InvalidStateError",
        );
      if (
        typeof data !== "string" &&
        !(data instanceof Blob) &&
        !(data instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(data)
      )
        data = String(data);
      this.#buffered += byteLength(data);
      if (this.#state !== 1) return;
      const go = (d) => {
        if (this.#state === 1) post({ t: "ws-send", id: this._id, data: d });
      };
      const copy = (d) =>
        typeof d === "string"
          ? d
          : d instanceof ArrayBuffer
            ? d.slice(0)
            : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
      if (data instanceof Blob || this.#chain) {
        const prev = this.#chain ?? Promise.resolve();
        const mine = prev.then(async () =>
          go(data instanceof Blob ? await data.arrayBuffer() : copy(data)),
        );
        this.#chain = mine;
        mine.finally(() => {
          if (this.#chain === mine) this.#chain = null;
        });
      } else go(copy(data));
    }

    close(code, reason) {
      if (code !== undefined) {
        code = Number(code);
        if (code !== 1000 && !(code >= 3000 && code <= 4999))
          throw domError(
            `Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
            "InvalidAccessError",
          );
      }
      reason = reason === undefined ? "" : String(reason);
      if (enc.encode(reason).length > 123)
        throw domError(
          "Failed to execute 'close' on 'WebSocket': The close reason must not be greater than 123 UTF-8 bytes.",
          "SyntaxError",
        );
      if (this.#state >= 2) return;
      if (this.#state === 0) {
        post({ t: "ws-close", id: this._id });
        this._end(1006, "", false, "");
        return;
      }
      this.#state = 2;
      post({ t: "ws-close", id: this._id, code, reason });
    }

    _fromPage(d) {
      switch (d.t) {
        case "ws-accept":
          clearTimeout(this.#timer);
          break;
        case "ws-opened":
          if (this.#state !== 0) break;
          this.#state = 1;
          this.#protocol = typeof d.protocol === "string" ? d.protocol : "";
          this.dispatchEvent(new Event("open"));
          break;
        case "ws-msg": {
          if (this.#state !== 1) break;
          const data =
            typeof d.data === "string"
              ? d.data
              : this.#binaryType === "blob"
                ? new Blob([d.data])
                : d.data;
          this.dispatchEvent(new MessageEvent("message", { data, origin: this.#origin }));
          post({ t: "ws-ack", id: this._id });
          break;
        }
        case "ws-sent":
          this.#buffered = Math.max(0, this.#buffered - (Number(d.n) || 0));
          break;
        case "ws-closed":
          this._end(
            Number(d.code) || 1006,
            typeof d.reason === "string" ? d.reason : "",
            !!d.wasClean,
          );
          break;
        case "ws-error":
          this._end(
            1006,
            "",
            false,
            typeof d.message === "string" ? d.message : "the connection failed",
          );
          break;
      }
    }

    _end(code, reason, wasClean, error) {
      if (this.#state === 3) return;
      clearTimeout(this.#timer);
      this.#state = 3;
      sockets.delete(this._id);
      if (typeof error === "string") {
        if (error) console.warn(`WebSocket connection to '${this.#url}' failed: ${error}`);
        this.dispatchEvent(new Event("error"));
      }
      this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }));
    }
  }

  for (const [i, name] of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].entries()) {
    Object.defineProperty(WebSocket, name, { value: i, enumerable: true });
    Object.defineProperty(WebSocket.prototype, name, { value: i, enumerable: true });
  }
  for (const type of ["open", "message", "error", "close"]) {
    const handlers = new WeakMap();
    Object.defineProperty(WebSocket.prototype, `on${type}`, {
      configurable: true,
      enumerable: true,
      get() {
        return handlers.get(this) ?? null;
      },
      set(f) {
        if (!handlers.has(this))
          this.addEventListener(type, (e) => {
            const h = handlers.get(this);
            if (typeof h === "function") h.call(this, e);
          });
        handlers.set(this, typeof f === "function" ? f : null);
      },
    });
  }
  Object.defineProperty(WebSocket, "__dshwebPreview", { value: true });
  Object.defineProperty(window, "WebSocket", {
    value: WebSocket,
    writable: true,
    configurable: true,
    enumerable: false,
  });
})();
