/**
 * 生成 `dsh web --dump-config` 的产物 —— 构建第 2 步的输入：web profile 到底会拉起哪些包。
 *
 * 问 DSH 自己而不是读 yml：`--dump-config` 是**运行时真实组合**的结果，profile 继承、
 * `cordis.patch.yml` 覆盖、条件禁用全算进去了。它在宿主上跑：`--dump-config` 只做配置
 * 组合，不加载原生模块、不启动服务，宿主 Node 直接跑 arm64 树的纯 JS 即可。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROFILE_DUMP, WORK_DIR } from "../paths.ts";

export interface DumpOptions {
  /** DSH 树（`packages/image/dsh`）。 */
  treeDir: string;
  /** 输出路径，默认 `.work/profile-dump.txt`。 */
  outFile?: string;
  /** 强制重新生成。 */
  force?: boolean;
  log?: (message: string) => void;
}

/**
 * 生成（或复用）profile dump。
 *
 * 复用的判据是"文件存在且非空"：内容只由 DSH 版本决定，版本变了 `install.ts` 会重装整棵
 * 树。想强制重跑传 `force`。
 */
export function generateProfileDump(options: DumpOptions): {
  path: string;
  bytes: number;
  reused: boolean;
} {
  const log = options.log ?? (() => {});
  const out = options.outFile ?? PROFILE_DUMP;
  if (!options.force && existsSync(out)) {
    const bytes = readFileSync(out).byteLength;
    if (bytes > 0) {
      log(`reusing profile dump (${bytes} bytes)`);
      return { path: out, bytes, reused: true };
    }
  }

  const bin = join(options.treeDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  if (!existsSync(bin)) throw new Error(`no DSH entry point: ${bin} (run pnpm image:tree first)`);

  // DSH 会往 DSH_HOME 里初始化 profile（3 个小文件）。给它一个 .work 下的私有目录，
  // 别写到用户真实的 ~/.dsh 里。
  const home = join(WORK_DIR, "hosthome");
  mkdirSync(home, { recursive: true });

  log("running dsh web --dump-config (host Node, no native modules)");
  const t0 = performance.now();
  const stdout = execFileSync(process.execPath, [bin, "web", "--dump-config"], {
    env: { ...process.env, DSH_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 << 20,
  });
  const text = stdout.toString("utf8");
  if (text.trim() === "")
    throw new Error("--dump-config produced no output (DSH version mismatch?)");
  mkdirSync(WORK_DIR, { recursive: true });
  writeFileSync(out, text);
  log(`profile dump: ${text.length} bytes in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  return { path: out, bytes: text.length, reused: false };
}
