/**
 * 构建流水线：**算保留集合 → 打包计划 → 装配镜像目录**，然后交给 `tree-blob.ts` 封装。
 *
 * 输入树（`dsh/node_modules`）**只读**：rolldown 从所有入口反向追踪依赖图，能内联的内联、
 * 位置敏感的整包原样保留，直接装配出**唯一**的最终镜像目录。不需要"重装一份"——装配本来
 * 就是写一棵新树，输入只被读。
 *
 * 用法：
 *   node packages/image/src/build/index.ts                # 全量
 *   node packages/image/src/build/index.ts --dry          # 只算计划，不动磁盘
 *   node packages/image/src/build/index.ts --no-prune     # 不剪枝（调试）
 *   node packages/image/src/build/index.ts --only dsh-llm --only dsh-app-boot
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assembleTree, treeStats } from "./assemble.ts";
import { auditDiff, formatDiff } from "./audit.ts";
import { rewriteBundleCatalogFiles } from "./bundle-catalog.ts";
import { buildClientBundles } from "./client-bundles.ts";
import { EXCLUDED_PACKAGES } from "./exclusions.ts";
import { installGuestExtras } from "./extras.ts";
import { computeKeepSet, verifyInstallation } from "./keep.ts";
import { stripOfficeToolRows } from "./office.ts";
import { packageOf } from "./profile-set.ts";
import { formatSummary, judge, makeManifest, type Manifest } from "./manifest.ts";
import { formatPlan, planBundle } from "./plan.ts";
import { formatRuntimeDepProblem, verifyRuntimeDeps } from "./runtime-deps.ts";
import { installTree } from "../install.ts";
import { BUILD_MANIFEST, DSH_TREE, IMAGE_DIR, WORK_DIR } from "../paths.ts";
import { generateProfileDump } from "../profile/dump.ts";

export interface BuildOptions {
  /** DSH 的输入树，默认 `packages/image/dsh`。**一个字节都不动。** */
  treeDir?: string;
  /** 最终镜像目录，默认 `packages/image/dist/image`。 */
  imageDir?: string;
  /** 只处理这些包（按完整包名或短名匹配）。调试用：其余包会原样整包拷。 */
  only?: readonly string[];
  /** 只算不改磁盘。 */
  dry?: boolean;
  /** 跑不跑打包，**默认跑**。关掉 = 所有入口都原样照抄（对照用）。 */
  bundle?: boolean;
  /** 跑不跑剪枝，默认跑（体积最大的一笔，且零风险）。 */
  prune?: boolean;
  /** `dsh web --dump-config` 的输出文件（调试/对比用）。 */
  profileDump?: string;
  log?: (message: string) => void;
}

export interface BuildResult {
  manifest: Manifest;
  manifestPath: string;
  ok: boolean;
}

/**
 * 构建镜像目录，返回构建清单与门禁结论。
 */
export async function buildImage(options: BuildOptions = {}): Promise<BuildResult> {
  const log = options.log ?? (() => {});
  const treeDir = options.treeDir ?? DSH_TREE;
  const imageDir = options.imageDir ?? IMAGE_DIR;
  const nodeModules = join(treeDir, "node_modules");
  const imageNodeModules = join(imageDir, "node_modules");

  // ① 输入树：只复用/校验，**不重装**。
  const install = installTree({ treeDir, log });
  if (!install.arm64Native)
    throw new Error(`incomplete input tree: ${treeDir} (run pnpm image:tree first)`);

  // ② 保留集合：profile + 所有官方 bundle 及其 patch 引用。
  const dump = generateProfileDump({
    treeDir,
    ...(options.profileDump === undefined ? {} : { outFile: options.profileDump }),
    log,
  }).path;
  const keep = computeKeepSet({ nodeModules, profileDump: dump, log });

  // ③ 打包计划：只读输入树，产物留在内存里。
  const plan =
    options.bundle === false
      ? {
          files: [],
          entries: 0,
          chunks: 0,
          bytes: 0,
          chunkBytes: 0,
          durationMs: 0,
          externalPackages: [] as string[],
          bareSpecs: [] as string[],
          touchedPackages: [] as string[],
          runtimeDeps: [],
          keepFiles: [] as string[],
          wildcardDirs: [] as string[],
          entriesByPackage: new Map<string, number>(),
          failures: [] as string[],
        }
      : await planBundle(nodeModules, {
          keepPackages: keep.packages,
          outputNodeModules: imageNodeModules,
          ...(options.only === undefined ? {} : { only: options.only }),
          log,
        });
  log(`\n${formatPlan(plan)}`);

  // 构建期排除的包不能被“仍然保留的包”从裸依赖/运行时闭包里带回来。
  // 真被带回来就说明还有启用中的 row/静态 import 引用了它，先修入口，再放宽排除。
  const excludedLeaks = [
    ...new Set([...plan.bareSpecs, ...plan.runtimeDeps.map((dep) => dep.name)]),
  ].filter((spec) => EXCLUDED_PACKAGES.has(packageOf(spec)));
  if (excludedLeaks.length > 0) {
    throw new Error(
      `[image] excluded packages are still referenced by the bundle plan: ${[...new Set(excludedLeaks)].sort().join(", ")}`,
    );
  }

  if (options.dry) {
    log("\n(--dry: plan only, nothing is assembled)");
    const manifest = makeManifest({
      dshVersion: install.dshVersion,
      keep,
      plan,
      assemble: {
        copied: 0,
        pruned: { files: 0, bytes: 0, byCategory: {} },
        rawPackages: [],
        platformPackages: [],
        missing: [],
        linking: { linked: 0, copied: 0 },
      },
      audit: { baselineRefs: 0, builtRefs: 0, broken: [] },
      verify: [],
      runtime: { deps: plan.runtimeDeps.map((dep) => dep.name), missing: [] },
      files: 0,
      bytes: 0,
    });
    return { manifest, manifestPath: "(dry)", ok: plan.failures.length === 0 };
  }

  // ④ 装配：一棵全新的 node_modules。输入树只读，拷贝走硬链接（见 assemble.ts）。
  log("\nassembling the image directory...");
  const assembled = assembleTree({
    inputNodeModules: nodeModules,
    outputNodeModules: imageNodeModules,
    plan,
    keep,
    ...(options.prune === false ? { prune: false } : {}),
    log,
  });
  // ④.4 官方 bundle 目录裁剪：插件页不提供必然跑不起来的可选/按需 bundle。
  //      Host 表在装配后的独立文件里改；client 的 HIDDEN_BUNDLES 是预打包 classic
  //      script 里的内联表，也在这里改。两步都必须成功（见 bundle-catalog.ts）。
  //      Office 的 tool-office 在两处 preset 里同 id，先删行；office-kit/skill-office
  //      的唯一 id 行由 dshweb/office.patch.yml 在运行时 disable。
  const office = stripOfficeToolRows(imageNodeModules);
  log(
    `  office: removed ${String(office.removed)} tool-office rows from ` +
      `${String(office.files.length)} preset/patch files`,
  );
  const catalog = rewriteBundleCatalogFiles(imageNodeModules);
  log(
    `  official bundle catalog: dropped ${catalog.dropped.length} bundles ` +
      `(host ${catalog.host ? "rewritten" : "unchanged"}, client ${catalog.client ? "rewritten" : "unchanged"})`,
  );
  // ④.5 先把两个插件的浏览器半边从 TS/TSX 重打出来，再拷进镜像。
  // 为什么必须在这里：extras 是整包 cpSync；如果顺序反了，"改了 src 没重建"会以
  // "镜像里的 client.js 与仓库里的 client.js 逐字节一致"这种假绿灯通过。
  const clients = await buildClientBundles({ log });
  if (clients.rebuilt.length > 0) log(`  client bundles: ${clients.rebuilt.join(", ")}`);

  // 启动层（capd / boot.sh / xdg-user-dir）也摆进镜像目录：它才是 `/opt/dsh` 的全部内容。
  const extras = await installGuestExtras(imageDir, log);
  log(`  startup layer: ${extras.copied.join(", ")}`);

  // ⑤ 运行时依赖门禁：plan 算出的闭包（`sharp → detect-libc / semver / @img/colour`…）
  //    必须在镜像里解析得到。这类包是**运行时按名字**加载的，静态依赖图与 bundle patch
  //    自检都覆盖不到；只装种子（sharp 自己）会让缺依赖只在 guest 里真做图片附件时炸成
  //    `MODULE_NOT_FOUND`。缺失就是构建错误，交 `judge()` 判失败。
  //
  //    注意 `inlined` 传空集：闭包里的包**按定义**要从盘上按名字解析（整包原样装配的
  //    `sharp` 里那句 `require("semver")`，内联到别的 chunk 里不算数），所以"内联"不能
  //    当通过判据 —— 传 `touchedPackages` 会让 semver/fflate 这类"进了图但没装成包"的
  //    缺口正好被放过，门禁就瞎了。
  const runtimeMissing = verifyRuntimeDeps({
    imageNodeModules,
    deps: plan.runtimeDeps,
    inlined: new Set<string>(),
  });
  if (runtimeMissing.length === 0) {
    log(`runtime dep closure: all ${plan.runtimeDeps.length} packages resolve in the image`);
  } else {
    log(
      `\nruntime dep closure: ${runtimeMissing.length} packages do not resolve in the image (pnpm image:build fails)`,
    );
    for (const problem of runtimeMissing) log(`  ${formatRuntimeDepProblem(problem)}`);
  }

  // ⑥ 差额自检：拿**未改动的输入树**当基线，只报"我们构建弄坏的"相对引用。
  const audit = auditDiff(nodeModules, imageNodeModules);
  log(`\n${formatDiff(audit)}`);

  // ⑦ 安装自洽：每个官方 bundle 的 patch 引用在产物树里都解析得到吗（见 verifyInstallation）。
  const verify = verifyInstallation(imageNodeModules);
  if (verify.length === 0) {
    log(`installation self-check: all patch references of ${keep.bundles.length} bundles resolve`);
  } else {
    log(
      `\ninstallation self-check: ${verify.length} references do not resolve in the output tree (an official install may also miss platform-specific packages):`,
    );
    for (const item of verify.slice(0, 12)) log(`  ${item}`);
  }

  const totals = treeStats(imageNodeModules);
  const manifest = makeManifest({
    dshVersion: install.dshVersion,
    keep,
    plan,
    assemble: assembled,
    audit,
    verify,
    runtime: {
      deps: plan.runtimeDeps.map((dep) => dep.name),
      missing: runtimeMissing.map((problem) => formatRuntimeDepProblem(problem)),
    },
    files: totals.files,
    bytes: totals.bytes,
  });
  mkdirSync(WORK_DIR, { recursive: true });
  writeFileSync(BUILD_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

  log(`\n${formatSummary(manifest)}`);
  const verdict = judge(manifest);
  for (const problem of verdict.problems) log(`  error: ${problem}`);
  log(verdict.ok ? `\nimage directory: ${imageDir}` : "\nbuild verdict: FAILED");
  return { manifest, manifestPath: BUILD_MANIFEST, ok: verdict.ok };
}

function argOf(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const onlyIdx = args.indexOf("--only");
  const only =
    onlyIdx >= 0
      ? args.slice(onlyIdx + 1).filter((argument) => !argument.startsWith("--"))
      : undefined;
  void buildImage({
    ...(only === undefined ? {} : { only }),
    dry: args.includes("--dry"),
    bundle: !args.includes("--no-bundle"),
    prune: !args.includes("--no-prune"),
    ...(argOf("--profile") === undefined ? {} : { profileDump: argOf("--profile") }),
    log: (message) => console.log(message),
  }).then((result) => {
    if (!result.ok) process.exitCode = 1;
  });
}

// `image:build` 之后还要封容器、拷资源，页面才能加载。
export const BLOB_HINT = `next: pnpm image:blob (pack ${IMAGE_DIR} into the tree container), then pnpm --filter @dshweb/app worker:assets`;
