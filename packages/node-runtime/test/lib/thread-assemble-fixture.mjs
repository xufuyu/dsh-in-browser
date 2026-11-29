/**
 * 线程模式的装配测试脚本：在真 Node 线程里跑 assembleThreadRuntime，
 * 用宿主 transport（node:fs）当 capd 后端，加载一个真实脚本并回传其 stdout。
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";

import { assembleThreadRuntime } from "../../src/assemble.ts";
import { createHostTransport } from "./host-transport.ts";

const vendor = join(import.meta.dirname, "..", "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const dir = mkdtempSync(join(tmpdir(), "dshweb-thread-assemble-"));
const script = join(dir, "entry.cjs");
writeFileSync(
  script,
  [
    'const { readFileSync } = require("node:fs");',
    "const own = readFileSync(__filename);",
    "process.stdout.write(JSON.stringify({",
    "  threadId: process.threadId,",
    "  isMainThread: process.isMainThread,",
    "  pid: process.pid,",
    "  cwd: process.cwd(),",
    "  envTag: process.env.TAG,",
    "  ownBytes: own.length,",
    "  hasRequire: typeof require,",
    "}));",
  ].join("\n"),
);

const out = [];
const boot = assembleThreadRuntime({
  transport: createHostTransport(),
  assets: { index, bytes },
  cwd: dir,
  env: { TAG: "t1" },
  stdout: {
    write: (chunk) => {
      out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    },
  },
  proc: false,
  threadId: 5,
});
try {
  await boot.loader.loadEntry(script);
  parentPort.postMessage({ ok: true, out: out.join("") });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error), out: out.join("") });
}
