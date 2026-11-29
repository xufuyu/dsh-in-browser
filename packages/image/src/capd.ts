/**
 * 交叉编译 capd（guest 侧的能力守护进程），产物放到 `.work/deps/capd`。
 *
 * linker 用 Rust 自带的 `rust-lld`：目标是 `aarch64-unknown-linux-musl`，Windows 上没有
 * `cc`；rust-lld + musl 的 self-contained crt 就能静态链接。产物要在 kwemu 的 ARMv8.0-A
 * + 既有扩展上可执行，可用 `ref/unkernel/test/a64-coverage.mjs` 扫一遍（人工步骤）。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CAPD_PATH, REPO } from "./paths.ts";

const TARGET = "aarch64-unknown-linux-musl";

function run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ?? process.env,
  });
}

function findRustLld(): string {
  const sysroot = run("rustc", ["--print", "sysroot"], REPO).trim();
  const version = run("rustc", ["-vV"], REPO);
  const host = /^host:\s*(\S+)$/mu.exec(version)?.[1];
  if (host === undefined) throw new Error("capd: rustc -vV has no host triple");
  const name = process.platform === "win32" ? "rust-lld.exe" : "rust-lld";
  const candidates = [
    join(sysroot, "lib", "rustlib", host, "bin", name),
    join(sysroot, "lib", "rustlib", host, "bin", "rust-lld"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined)
    throw new Error(`capd: cannot find rust-lld (tried ${candidates.join(", ")})`);
  return found;
}

const crate = join(REPO, "packages", "capd");
const linker = findRustLld();
console.log(`[capd] cross-compiling ${TARGET} (linker=${linker})`);
execFileSync("cargo", ["build", "--release", "--target", TARGET], {
  cwd: crate,
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER: linker },
});

const built = join(crate, "target", TARGET, "release", "capd");
if (!existsSync(built))
  throw new Error(`capd: build finished but the artifact is missing: ${built}`);
mkdirSync(dirname(CAPD_PATH), { recursive: true });
copyFileSync(built, CAPD_PATH);
console.log(`[capd] ${built} -> ${CAPD_PATH} (${(statSync(CAPD_PATH).size / 1024).toFixed(0)} KB)`);
