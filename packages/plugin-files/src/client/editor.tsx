/**
 * CodeMirror 6 包装：一个文件一个实例，值由上层受控。
 * 不要用受控 `value` 在每次 render 时 dispatch：那会把光标与撤销栈打散。只有外部值真的
 * 变了（切换文件、重新加载）才替换文档；用户输入经 updateListener 回流到 React。
 */
import React, { useEffect, useRef, type ReactNode } from "react";
import { basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { HighlightStyle, LanguageSupport, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { markdown } from "@codemirror/lang-markdown";
import { languageOf, type LanguageId } from "./model.ts";

const THEME = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "12px",
    color: "var(--dsw-alias-label-primary, #1f2329)",
    backgroundColor: "transparent",
  },
  ".cm-scroller": {
    fontFamily:
      "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace",
    lineHeight: "1.55",
    overflow: "auto",
  },
  ".cm-content": { caretColor: "var(--dsw-alias-label-primary, #1f2329)", padding: "4px 0" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--dsw-alias-label-tertiary, #8f959e)",
  },
  ".cm-activeLine": { backgroundColor: "var(--dsw-alias-bg-module-platform, #f5f6f7)" },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--dsw-alias-bg-module-platform, #f5f6f7)",
    color: "var(--dsw-alias-label-secondary, #646a73)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 18%, transparent)",
  },
  "&.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 24%, transparent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--dsw-alias-bg-module-platform, #f5f6f7)",
    color: "var(--dsw-alias-label-primary, #1f2329)",
  },
  ".cm-tooltip": { border: "0.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12))" },
});

const HIGHLIGHT = HighlightStyle.define([
  { tag: tags.keyword, color: "#7c3aed" },
  { tag: [tags.string, tags.special(tags.string)], color: "#16803c" },
  { tag: tags.comment, color: "#8f959e", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null], color: "#b45309" },
  { tag: [tags.typeName, tags.className], color: "#0b6bcb" },
  { tag: tags.propertyName, color: "#0f766e" },
  { tag: [tags.heading, tags.strong], fontWeight: "600" },
  { tag: tags.link, color: "#0b6bcb", textDecoration: "underline" },
  { tag: tags.invalid, color: "#d83931" },
]);

function languageExtension(language: LanguageId): readonly LanguageSupport[] {
  switch (language) {
    case "javascript":
      return [javascript({ typescript: true, jsx: true })];
    case "json":
      return [json()];
    case "yaml":
      return [yaml()];
    case "markdown":
      return [markdown()];
    default:
      return [];
  }
}

export interface CodeEditorProps {
  readonly path: string;
  readonly value: string;
  readonly readOnly: boolean;
  readonly onChange: (text: string) => void;
  readonly onSave: () => void;
}

export function CodeEditor(props: CodeEditorProps): ReactNode {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const saveRef = useRef(props.onSave);
  saveRef.current = props.onSave;
  const changeRef = useRef(props.onChange);
  changeRef.current = props.onChange;

  // 文件、只读状态变了才重建实例；普通输入不重建（否则撤销栈与光标会丢）。
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const state = EditorState.create({
      doc: props.value,
      extensions: [
        basicSetup,
        ...languageExtension(languageOf(props.path)),
        EditorView.lineWrapping,
        THEME,
        syntaxHighlighting(HIGHLIGHT),
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              saveRef.current();
              return true;
            },
          },
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) changeRef.current(update.state.doc.toString());
        }),
        EditorState.readOnly.of(props.readOnly),
        EditorView.editable.of(!props.readOnly),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // props.value 是初始文档；后续变化由下面的 effect 处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.path, props.readOnly]);

  // 外部值变化（切换文件、冲突后重新加载）→ 替换文档；与当前文档相同则不动。
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    const current = view.state.doc.toString();
    if (current === props.value) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: props.value },
    });
  }, [props.value]);

  return <div className="df-editor" ref={hostRef} />;
}
