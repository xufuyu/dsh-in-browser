import React, { type ReactNode } from "react";
import { Card, Row } from "@dshweb/plugin-kit";

/**
 * 关于页：项目入口 + GPL 源码入口。
 *
 * 仓库改名/迁移时只改 `PROJECT_URL`；`dshweb` 这个内部标识（包名、设置 section id、
 * `__dshwebBridge`）保持不变，避免破坏已有配置与插件注册。
 */
export const PROJECT_NAME = "DSH in Browser";
export const PROJECT_URL = "https://github.com/xiaosuawa/dsh-in-browser";
export const LICENSE_ID = "GPL-3.0-or-later";
export const LICENSE_URL = `${PROJECT_URL}/blob/main/LICENSE`;
export const THIRD_PARTY_URL = `${PROJECT_URL}/blob/main/THIRD-PARTY.md`;
export const ISSUES_URL = `${PROJECT_URL}/issues`;

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }): ReactNode {
  return (
    <a href={props.href} target="_blank" rel="noreferrer noopener">
      {props.children}
    </a>
  );
}

export function AboutPane(props: { readonly version: string }): ReactNode {
  return (
    <div className="dshweb-status__about">
      <Card title={PROJECT_NAME} aside={`v${props.version}`}>
        <p className="dshweb-status__aboutLead">
          把 DeepSeek Harness 原样跑在浏览器标签页里：unkernel Wasm aarch64 VM + Worker 内的 Node
          运行时，不需要远端 DSH 后端。
        </p>
        <Row
          label="源码"
          value={
            <ExternalLink href={PROJECT_URL}>
              {PROJECT_URL.replace(/^https:\/\//u, "")}
            </ExternalLink>
          }
        />
        <Row label="许可证" value={<ExternalLink href={LICENSE_URL}>{LICENSE_ID}</ExternalLink>} />
        <Row
          label="第三方组件"
          value={<ExternalLink href={THIRD_PARTY_URL}>DSH（MIT）/ unkernel / Alpine</ExternalLink>}
        />
        <Row
          label="问题反馈"
          value={<ExternalLink href={ISSUES_URL}>GitHub Issues</ExternalLink>}
        />
        <p className="dshweb-status__aboutNote">
          非官方项目，与 DeepSeek 无隶属关系。DeepSeek Harness 本身以 MIT 发布。
        </p>
      </Card>
    </div>
  );
}
