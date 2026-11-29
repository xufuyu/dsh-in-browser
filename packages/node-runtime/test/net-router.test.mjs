/**
 * `createNetworkRouter`：guest loopback → capd 桥、external → wisp 的路由规则，
 * 以及"没配置对应传输时诚实报 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM"。
 * 路由是 net/dns 假面之上唯一决定"走哪条网"的地方：写错就会把 guest 流量送去外网，
 * 或者把外网流量塞给只能到 guest loopback 的 capd 桥（后者只会得到 EINVAL）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import {
  createNetworkRouter,
  getActiveNetworkRouter,
  installNetworkRouter,
  isLoopbackAddress,
  uninstallNetworkRouter,
} from "../src/net/router.ts";
import { createMockCapdBridge } from "./net-capd-mock.mjs";

const FEATURE = "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";

/** 最小 external（wisp 替身）：记录调用并给假 IP。 */
const createExternalStub = () => {
  const calls = [];
  const external = {
    calls,
    async connect(host, port) {
      calls.push({ kind: "connect", host, port });
      return {
        remoteAddress: host,
        remotePort: port,
        readable: true,
        writable: true,
        destroyed: false,
        write() {},
        end() {},
        destroy() {},
        pause() {},
        resume() {},
        on() {
          return this;
        },
        once() {
          return this;
        },
        removeListener() {
          return this;
        },
      };
    },
    async resolve(host) {
      calls.push({ kind: "resolve", host });
      return ["198.18.0.7"];
    },
    close() {
      calls.push({ kind: "close" });
    },
  };
  return external;
};

const createGuestStub = () => {
  const calls = [];
  const guest = {
    calls,
    async connect(host, port) {
      calls.push({ kind: "connect", host, port });
      return { remoteAddress: host, remotePort: port };
    },
    async resolve(host) {
      calls.push({ kind: "resolve", host });
      return ["127.0.0.1"];
    },
    close() {
      calls.push({ kind: "close" });
    },
  };
  return guest;
};

test("classify：loopback/localhost/::1 → guest；其它 → external", () => {
  const router = createNetworkRouter({ guest: createGuestStub(), external: createExternalStub() });
  for (const host of [
    "localhost",
    "localhost.",
    "app.localhost",
    "127.0.0.1",
    "127.1.2.3",
    "0.0.0.0",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "::",
  ]) {
    assert.equal(router.classify(host), "guest", `${host} 应走 guest`);
  }
  for (const host of ["example.com", "8.8.8.8", "198.18.0.7", "::ffff:8.8.8.8", "guest.example"]) {
    assert.equal(router.classify(host), "external", `${host} 应走 external`);
  }
  router.close();
});

test("guestHosts / isGuestHost：自定义 host 策略归 guest", () => {
  const router = createNetworkRouter({
    guest: createGuestStub(),
    external: createExternalStub(),
    guestHosts: ["svc.internal", ".dsh.test"],
  });
  assert.equal(router.classify("svc.internal"), "guest");
  assert.equal(router.classify("SVc.Internal"), "guest");
  assert.equal(router.classify("api.dsh.test"), "guest");
  assert.equal(router.classify("dsh.test"), "guest");
  assert.equal(router.classify("other.test"), "external");

  const overridden = createNetworkRouter({
    guest: createGuestStub(),
    external: createExternalStub(),
    isGuestHost: (host) => (host === "pinned.example" ? true : undefined),
  });
  assert.equal(overridden.classify("pinned.example"), "guest");
  assert.equal(overridden.classify("127.0.0.1"), "guest");
  assert.equal(overridden.classify("example.com"), "external");
  router.close();
  overridden.close();
});

test("connect：guest 流量去 guest 桥，外网流量去 external", async () => {
  const guest = createGuestStub();
  const external = createExternalStub();
  const router = createNetworkRouter({ guest, external });
  const a = await router.connect("127.0.0.1", 3000);
  const b = await router.connect("example.com", 443);
  assert.equal(a.remotePort, 3000);
  assert.equal(b.remotePort, 443);
  assert.deepEqual(guest.calls, [{ kind: "connect", host: "127.0.0.1", port: 3000 }]);
  assert.deepEqual(external.calls, [{ kind: "connect", host: "example.com", port: 443 }]);
  router.close();
});

test("resolve：guest 用 guest 解析器，外网用 external 解析器（假 IP）", async () => {
  const guest = createGuestStub();
  const external = createExternalStub();
  const router = createNetworkRouter({ guest, external });
  assert.deepEqual(await router.resolve("localhost"), ["127.0.0.1"]);
  assert.deepEqual(await router.resolve("example.com"), ["198.18.0.7"]);
  // 假 IP 本身是"外网地址"：后续 connect 仍走 external（wisp 再反查成主机名）。
  assert.equal(router.classify("198.18.0.7"), "external");
  router.close();
});

test("没有 external：外网 connect/resolve 诚实报 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", async () => {
  const router = createNetworkRouter({ guest: createGuestStub() });
  await assert.rejects(router.connect("example.com", 443), (error) => {
    assert.equal(error.code, FEATURE);
    assert.match(error.message, /configured no external transport \(wisp\)/u);
    assert.match(error.message, /example\.com:443/u);
    return true;
  });
  await assert.rejects(router.resolve("example.com"), (error) => {
    assert.equal(error.code, FEATURE);
    assert.match(error.message, /cannot be resolved/u);
    return true;
  });
  router.close();
});

test("没有 guest：loopback connect/resolve 诚实报缺 guest 桥", async () => {
  const router = createNetworkRouter({ external: createExternalStub() });
  await assert.rejects(router.connect("127.0.0.1", 80), (error) => {
    assert.equal(error.code, FEATURE);
    assert.match(error.message, /injected no guest TCP bridge/u);
    return true;
  });
  await assert.rejects(router.resolve("localhost"), (error) => {
    assert.equal(error.code, FEATURE);
    return true;
  });
  router.close();
});

test("listen：只能落在 guest 传输；非 loopback 地址诚实拒绝", async () => {
  const bridge = createMockCapdBridge();
  const guest = createCapdTransport({
    control: bridge.control,
    openData: bridge.openData,
    acceptWaitMs: 5,
  });
  const router = createNetworkRouter({ guest });
  assert.equal(router.classify("localhost"), "guest");
  const listener = router.listen({ host: "0.0.0.0", port: 0 });
  assert.ok(listener.port > 0);
  assert.equal(typeof listener.closed, "boolean");
  router.unlisten(listener);
  assert.equal(listener.closed, true);

  assert.throws(
    () => router.listen({ host: "203.0.113.7", port: 80 }),
    (error) => {
      assert.equal(error.code, FEATURE);
      assert.match(error.message, /cannot listen on non-loopback address/u);
      return true;
    },
  );

  const externalOnly = createNetworkRouter({ external: createExternalStub() });
  assert.throws(
    () => externalOnly.listen({ host: "127.0.0.1", port: 0 }),
    (error) => {
      assert.equal(error.code, FEATURE);
      assert.match(error.message, /guest TCP bridge/u);
      return true;
    },
  );
  router.close();
  bridge.close();
});

test("installNetworkRouter：全局活动路由 + 反注册关闭", () => {
  assert.equal(getActiveNetworkRouter(), null);
  const external = createExternalStub();
  const router = createNetworkRouter({ external });
  const uninstall = installNetworkRouter(router);
  assert.equal(getActiveNetworkRouter(), router);
  uninstall();
  assert.equal(getActiveNetworkRouter(), null);

  // 反注册后再次 install 新路由；之前的 uninstall 函数不应把新路由干掉。
  const router2 = createNetworkRouter({ external: createExternalStub() });
  const uninstallFirst = installNetworkRouter(router);
  installNetworkRouter(router2);
  uninstallFirst();
  assert.equal(getActiveNetworkRouter(), router2);
  uninstallNetworkRouter();
  assert.equal(getActiveNetworkRouter(), null);
  assert.ok(external.calls.some((call) => call.kind === "close"));
});

test("工具函数：isLoopbackAddress", () => {
  assert.equal(isLoopbackAddress("localhost"), true);
  assert.equal(isLoopbackAddress("[::1]"), true);
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("0.0.0.0"), true);
  assert.equal(isLoopbackAddress("128.0.0.1"), false);
  assert.equal(isLoopbackAddress("example.com"), false);
});
