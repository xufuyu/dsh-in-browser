/**
 * Office 工具行的镜像装配期删除。
 *
 * `tool-office` 在 `preset-standard` 和 `preset-ptc` 里各有一行，id 相同；DSH 的
 * patch 按 id 找唯一 entry，没有 remove 语义，所以不能用一条 `cordis.patch.yml`
 * 同时关掉两行。这里在装配后的 YAML 上精确删掉两段（以及 `dsh-sdk-app` 的同名行），
 * 运行时就不会加载 `dsh-tool-office`。
 *
 * `office-kit` / `skill-office` 是唯一 id，由 `dshweb/office.patch.yml` 在运行时
 * disable；它们的包同时列在 `exclusions.ts` 里，不进入镜像。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 结果用于构建日志。 */
export interface OfficeRowRewrite {
  readonly files: readonly string[];
  readonly removed: number;
}

/** 匹配一个 `- id: tool-office` + `name:` 行；两侧缩进跟随 YAML。 */
const TOOL_OFFICE_ROW =
  /^[ \t]*- id: tool-office\r?\n[ \t]*name: ['"]@deepseek-ai\/dsh-tool-office['"]\r?\n/gm;

/**
 * 删除装配树里的 `tool-office` 行。
 *
 * @param nodeModules 镜像的 `node_modules`。
 * @returns 改写过的文件和删除行数。
 * @throws 目标文件缺失，或某个文件里不是恰好一行（上游结构变化）。
 */
export function stripOfficeToolRows(nodeModules: string): OfficeRowRewrite {
  const targets = [
    join(nodeModules, "@deepseek-ai", "dsh-web-app", "presets", "standard.patch.yml"),
    join(nodeModules, "@deepseek-ai", "dsh-web-app", "presets", "ptc.patch.yml"),
    join(nodeModules, "@deepseek-ai", "dsh-sdk-app", "cordis.patch.yml"),
  ];
  const files: string[] = [];
  let removed = 0;
  for (const file of targets) {
    if (!existsSync(file)) {
      throw new Error(`[image] office: expected preset/patch file is missing: ${file}`);
    }
    const before = readFileSync(file, "utf8");
    const matches = before.match(TOOL_OFFICE_ROW) ?? [];
    if (matches.length !== 1) {
      throw new Error(
        `[image] office: expected exactly one tool-office row in ${file}, found ${String(matches.length)}`,
      );
    }
    const after = before.replace(TOOL_OFFICE_ROW, "");
    const temp = `${file}.dsh-tmp`;
    writeFileSync(temp, after);
    renameSync(temp, file);
    files.push(file);
    removed += matches.length;
  }
  return { files, removed };
}
