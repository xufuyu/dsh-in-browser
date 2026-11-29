/**
 * 运行时引导：capability 传输 → FsHost → NodeRuntime + ModuleLoader + smoke。
 * 这里用宿主 fs 的传输，验证的是"把 VM 换成宿主"之后同样能跑。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createHash } from "node:crypto";
import { assembleRuntime } from "../src/index.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

test("bootstrap：fs/path/crypto 在 capability 传输之上可用", () => {
  const dir = mkdtempSync(join(tmpdir(), "dshweb-boot-"));
  writeFileSync(join(dir, "package.json"), "{}");
  try {
    const boot = assembleRuntime({
      transport: createHostTransport(),
      assets: { index, bytes },
      cwd: dir,
      env: { DSH_HOME: dir },
      argv: ["/opt/dsh/bin/dsh", "web"],
    });
    const smoke = boot.smoke();
    // 运行时 platform 是 linux，`node:path` 走 posix 分支。
    assert.equal(smoke.path.replaceAll("\\", "/"), join(dir, "package.json").replaceAll("\\", "/"));
    assert.equal(smoke.packageJsonBytes, 2);
    assert.equal(smoke.hash, createHash("sha256").update("dshweb").digest("hex"));
    assert.equal(boot.runtime.process.cwd(), dir);
    assert.equal(boot.runtime.process.argv.at(-1), "web");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
