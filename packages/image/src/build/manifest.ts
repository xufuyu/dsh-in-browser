/**
 * 构建清单：把"这次构建到底做了什么"变成数据（`dist/image-manifest.json`）。
 *
 * 每个文件为什么在镜像里，必须能回答：保留集合（按什么判据进来）、打包计划（内联了什么、
 * 哪些包原样保留）、装配账（拷了多少、剪了什么）、差额自检（有没有把相对引用搬坏）。
 *
 * 门禁只认**正确性**，不认"更少模块"：打包的意义是**体积**，不是启动速度。
 */
import type { AssembleResult } from "./assemble.ts";
import type { DiffResult } from "./audit.ts";
import type { KeepSet } from "./keep.ts";
import type { BundlePlan } from "./plan.ts";

export interface Manifest {
  dshVersion: string;
  /** 构建时间（ISO）。 */
  builtAt: string;
  /** 保留集合：为什么这些包在镜像里。 */
  keep: { packages: number; bundles: number; sources: KeepSet["sources"] };
  /** 打包计划：入口/共享块/原样保留的包。 */
  plan: {
    entries: number;
    chunks: number;
    bytes: number;
    chunkBytes: number;
    durationMs: number;
    externalPackages: string[];
    bareSpecs: string[];
  };
  /** 装配账。 */
  assemble: {
    copied: number;
    linked: number;
    rawPackages: number;
    platformPackages: string[];
    missing: string[];
    pruned: AssembleResult["pruned"];
  };
  /** 差额自检：基线能解析、产物不能指空。 */
  audit: DiffResult;
  /** 安装自洽：bundle patch 引用里解析不到的那些（平台相关，可能官方安装也缺）。 */
  verify: string[];
  /**
   * 运行时依赖闭包（声明但未进图的包 + 它们的传递依赖，如 `sharp → detect-libc`）。
   * `missing` 由装配后门禁 `verifyRuntimeDeps` 填；**非空即构建失败**（错误在构建期说清楚）。
   */
  runtime: {
    /** 闭包全集（含平台原生包），全部整包装配进镜像。 */
    deps: string[];
    /** 装配后仍解析不到的包（人类可读："缺哪个包、被谁依赖"）。 */
    missing: string[];
  };
  totals: {
    /** 最终镜像：文件数 / 字节。 */
    files: number;
    bytes: number;
  };
}

export function makeManifest(input: {
  dshVersion: string;
  keep: KeepSet;
  plan: BundlePlan;
  assemble: AssembleResult;
  audit: DiffResult;
  verify: string[];
  runtime: Manifest["runtime"];
  files: number;
  bytes: number;
}): Manifest {
  return {
    dshVersion: input.dshVersion,
    builtAt: new Date().toISOString(),
    keep: {
      packages: input.keep.packages.size,
      bundles: input.keep.bundles.length,
      sources: input.keep.sources,
    },
    plan: {
      entries: input.plan.entries,
      chunks: input.plan.chunks,
      bytes: input.plan.bytes,
      chunkBytes: input.plan.chunkBytes,
      durationMs: input.plan.durationMs,
      externalPackages: input.plan.externalPackages,
      bareSpecs: input.plan.bareSpecs,
    },
    assemble: {
      copied: input.assemble.copied,
      linked: input.assemble.linking.linked,
      rawPackages: input.assemble.rawPackages.length,
      platformPackages: input.assemble.platformPackages,
      missing: input.assemble.missing,
      pruned: input.assemble.pruned,
    },
    audit: input.audit,
    verify: input.verify,
    runtime: input.runtime,
    totals: { files: input.files, bytes: input.bytes },
  };
}

export interface Verdict {
  ok: boolean;
  problems: string[];
}

/** 门禁：打包失败 + audit 的"新增指空引用" + 运行时依赖闭包在镜像里解析不到。 */
export function judge(manifest: Manifest): Verdict {
  const problems: string[] = [];
  if (manifest.plan.entries === 0) problems.push("no entry reached the output");
  if (manifest.audit.broken.length > 0) {
    problems.push(
      `${manifest.audit.broken.length} relative references were broken by inlining (import.meta.url / static import)`,
    );
  }
  if (manifest.runtime.missing.length > 0) {
    problems.push(
      `${manifest.runtime.missing.length} runtime dependencies cannot be resolved in the image (build gate, see runtime-deps.ts)`,
    );
  }
  return { ok: problems.length === 0, problems };
}

export function formatSummary(manifest: Manifest): string {
  const mb = (value: number): string => (value / 1048576).toFixed(1);
  const p = manifest.plan;
  const a = manifest.assemble;
  const lines = [
    `DSH ${manifest.dshVersion}  ·  image ${manifest.totals.files} files / ${mb(manifest.totals.bytes)} MB`,
    `  keep set    ${manifest.keep.packages} packages (${manifest.keep.bundles} bundles)`,
    `  plan        ${p.entries} entries + ${p.chunks} shared chunks = ${mb(p.bytes)} MB (chunks ${mb(p.chunkBytes)} MB, ${(p.durationMs / 1000).toFixed(1)} s)`,
    `  assemble    ${a.copied} files copied (${a.linked} hard-linked), ${a.rawPackages} whole packages`,
    `  prune       skipped ${a.pruned.files} files / ${mb(a.pruned.bytes)} MB`,
  ];
  if (p.externalPackages.length > 0) lines.push(`  external    ${p.externalPackages.join(", ")}`);
  if (a.platformPackages.length > 0) lines.push(`  platform    ${a.platformPackages.join(", ")}`);
  if (manifest.runtime.deps.length > 0) {
    lines.push(
      `  runtime deps ${manifest.runtime.deps.length} packages (closure, incl. transitive)`,
    );
  }
  if (manifest.runtime.missing.length > 0) {
    lines.push(`  error: runtime deps not resolved: ${manifest.runtime.missing.join("; ")}`);
  }
  if (a.missing.length > 0) lines.push(`  warning: missing deps: ${a.missing.join(", ")}`);
  if (manifest.verify.length > 0)
    lines.push(`  warning: ${manifest.verify.length} bundle references cannot be resolved`);
  lines.push(
    `  audit       baseline ${manifest.audit.baselineRefs} relative refs, built ${manifest.audit.builtRefs}, newly dangling ${manifest.audit.broken.length}`,
  );
  return lines.join("\n");
}
