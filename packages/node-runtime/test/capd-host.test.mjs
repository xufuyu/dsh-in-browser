/**
 * `FsHost` 的 capd 实现：Node 的 fs → 同步能力通道 → capd。
 *
 * transport 在测试里是"宿主 node:fs"（见 host-fs.mjs）；生产里是 Broker 的 SAB 通道。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createCapdFsHost } from "../src/fs-capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(hostFs.readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(hostFs.readFileSync(join(vendor, "node-lib.bundle")));

const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  fs: createCapdFsHost(createHostTransport()),
});

test("capd FsHost：Path → fd → 读写", () => {
  const fs = runtime.require("node:fs");
  const dir = hostFs.mkdtempSync(join(tmpdir(), "dshweb-capd-"));
  const file = join(dir, "a.txt");
  fs.writeFileSync(file, "via-capd");
  assert.equal(fs.readFileSync(file, "utf8"), "via-capd");
  assert.equal(fs.statSync(file).isFile(), true);
  assert.deepEqual(fs.readdirSync(dir), ["a.txt"]);
  hostFs.rmSync(dir, { recursive: true, force: true });
});

test("capd FsHost：promise API 走 fd 句柄", async () => {
  const fs = runtime.require("node:fs");
  const dir = hostFs.mkdtempSync(join(tmpdir(), "dshweb-capd-"));
  const file = join(dir, "b.txt");
  await fs.promises.writeFile(file, "async-capd");
  assert.equal(await fs.promises.readFile(file, "utf8"), "async-capd");
  const handle = await fs.promises.open(file, "r");
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, 0);
    assert.equal(bytesRead, 4);
    assert.equal(buffer.toString("utf8"), "asyn");
  } finally {
    await handle.close();
  }
  hostFs.rmSync(dir, { recursive: true, force: true });
});
