/**
 * 构建 `assets/rustls.wasm`（`node:tls` 的 rustls WASM 包装）。
 *
 * Rust 源码在 `rustls-wasm/`；产物是**发布物**（入库），所以这里只做三件事：
 * 跑 cargo、把产物拷到 `assets/rustls.wasm`、打印大小与 sha256（提交时对照）。
 * ABI 与 getrandom 后端配置见 `rustls-wasm/README.md`、`rustls-wasm/.cargo/config.toml`。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const CRATE = join(ROOT, "rustls-wasm");
const ARTIFACT = join(CRATE, "target", "wasm32-unknown-unknown", "release", "dshweb_rustls.wasm");
const OUTPUT = join(ROOT, "assets", "rustls.wasm");

if (!existsSync(join(CRATE, "Cargo.toml"))) {
  console.error(`[tls-wasm] the crate is missing: ${CRATE}`);
  process.exit(1);
}

console.log(`[tls-wasm] cargo build --release (${CRATE})`);
const build = spawnSync("cargo", ["build", "--release"], {
  cwd: CRATE,
  stdio: "inherit",
  // Windows 上 cargo 是 cargo.exe，shell 解析没必要；保留 env 让用户设置 CARGO_TARGET_DIR。
  shell: false,
});
if (build.error !== undefined) {
  console.error(`[tls-wasm] could not run cargo: ${build.error.message}`);
  console.error("[tls-wasm] install Rust and run `rustup target add wasm32-unknown-unknown`");
  process.exit(1);
}
if (build.status !== 0) {
  console.error(`[tls-wasm] cargo build failed with exit code ${String(build.status)}`);
  process.exit(1);
}
if (!existsSync(ARTIFACT)) {
  console.error(`[tls-wasm] the build did not produce ${ARTIFACT}`);
  process.exit(1);
}

copyFileSync(ARTIFACT, OUTPUT);
const bytes = readFileSync(OUTPUT);
const digest = createHash("sha256").update(bytes).digest("hex");
const size = statSync(OUTPUT).size;
console.log(
  `[tls-wasm] ${OUTPUT}\n` +
    `  ${String(size)} bytes · sha256 ${digest}\n` +
    "  verify: node --test packages/node-runtime/test/tls-*.test.mjs && node tmp-net-probe.mjs",
);
