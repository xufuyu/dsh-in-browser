/**
 * 文件页主体：一条路径栏 + 单层目录列表（进入式导航，不是树），文件操作全在右键菜单里；
 * 点路径栏某一级回退、点空白处变输入框，`Ctrl+C/X/V`/`F2`/`Delete`/`Enter`/`Esc` 与菜单等价。
 * 数据全部来自 `fs.ts`（页面控制面 → capd）；只把 `/opt/dsh` 标成只读（9p 镜像树），
 * 其余路径按 capd 的真实响应显示。
 */
import React, { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Banner, Button, cx, BASE_CSS } from "@dshweb/plugin-kit";
import filesCss from "./styles.css";
import { CodeEditor } from "./editor.tsx";
import {
  createFs,
  errorText,
  resolveControl,
  type FsApi,
  type FsEntry,
  type FsStat,
} from "./fs.ts";
import { subscribeOpenPath } from "./bridge.ts";
import {
  baseName,
  copyName,
  countLines,
  crumbsOf,
  decodeUtf8,
  encodeUtf8,
  formatBytes,
  formatMtime,
  isBinaryPath,
  isImagePath,
  joinPath,
  normalizePath,
  parentPath,
  sortEntries,
} from "./model.ts";
import { IconFile, IconFolder, IconImage, IconLink } from "./icons.tsx";

/** 上次停留的目录（跨会话）；默认是 DSH 首次使用时创建的 workspace。 */
const PATH_KEY = "dshweb-files:root";
const DEFAULT_ROOT = "/data/dshhome/deepseek-harness/default-workspace";
const FALLBACK_ROOTS: readonly string[] = ["/data", "/"];
/** 9p 只读镜像树；写操作会被页面拒绝，这里只负责提前把按钮变灰。 */
const READONLY_ROOTS: readonly string[] = ["/opt/dsh"];
/** 下载分块大小（capd 的 read-range 单帧上限 8 MiB，这里留余量）。 */
const DOWNLOAD_CHUNK = 2 * 1024 * 1024;
/** 一次性下载的上限：再大就应该用终端/数据盘导出了。 */
const DOWNLOAD_MAX = 512 * 1024 * 1024;

export const STYLE_TEXT = `${BASE_CSS}\n${filesCss}`;

interface DirState {
  readonly path: string;
  readonly status: "loading" | "ready" | "error";
  readonly entries: readonly FsEntry[];
  readonly error?: string;
}

interface FileState {
  readonly path: string;
  readonly status: "loading" | "ready" | "image" | "binary" | "error";
  readonly stat: FsStat | null;
  readonly text: string;
  readonly original: string;
  readonly bytes?: Uint8Array;
  readonly imageUrl?: string;
  readonly error?: string;
}

interface ClipboardState {
  readonly mode: "copy" | "cut";
  readonly paths: readonly string[];
}

type MenuTarget =
  | { readonly kind: "empty" }
  | { readonly kind: "entry"; readonly entry: FsEntry; readonly path: string };

type MenuItem =
  | { readonly kind: "separator"; readonly id: string }
  | {
      readonly kind: "item";
      readonly id: string;
      readonly label: string;
      readonly hint: string;
      readonly danger: boolean;
      readonly disabled: boolean;
      readonly run: () => void;
    };

interface MenuState {
  readonly x: number;
  readonly y: number;
  readonly items: readonly MenuItem[];
}

type ConfirmState =
  | { readonly kind: "delete"; readonly path: string; readonly isDir: boolean }
  | { readonly kind: "discard"; readonly run: () => void }
  | null;

interface ConflictState {
  readonly path: string;
  readonly current: FsStat | null;
}

type NoticeState = { readonly kind: "error" | "info"; readonly text: string } | null;

function readStoredPath(): string {
  try {
    const stored = localStorage.getItem(PATH_KEY);
    if (stored !== null && stored.startsWith("/")) return normalizePath(stored);
  } catch {
    // localStorage 被禁用：用默认值。
  }
  return DEFAULT_ROOT;
}

function isReadOnlyPath(path: string): boolean {
  return READONLY_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

function mimeOf(path: string): string {
  switch (path.slice(path.lastIndexOf(".") + 1).toLowerCase()) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    case "avif":
      return "image/avif";
    case "bmp":
      return "image/bmp";
    case "ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

/** Blob 只接受 ArrayBuffer 视图；复制成独立的 ArrayBuffer（也避免持有别人的大 buffer）。 */
function blobPartOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // 立刻 revoke 会让某些浏览器的下载拿不到数据；留两秒。
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 行内输入框：自己保存草稿（父组件不会因为每次按键重渲染整个列表）。 */
interface InlineInputProps {
  readonly initialValue: string;
  readonly className: string;
  readonly placeholder?: string;
  readonly selectAll?: boolean;
  readonly onCommit: (value: string) => void;
  readonly onCancel: () => void;
}

function InlineInput(props: InlineInputProps): ReactNode {
  const [value, setValue] = useState(props.initialValue);
  const ref = useRef<HTMLInputElement | null>(null);
  const focused = useRef(false);

  useEffect(() => {
    if (focused.current) return;
    focused.current = true;
    const element = ref.current;
    if (element === null) return;
    element.focus();
    if (props.selectAll === true) element.select();
    else element.setSelectionRange(element.value.length, element.value.length);
    // 只在挂载时聚焦一次：每次 render 都 focus/select 会打断用户输入。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <input
      ref={ref}
      className={props.className}
      value={value}
      placeholder={props.placeholder}
      spellCheck={false}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          props.onCommit(value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          props.onCancel();
        }
      }}
      onBlur={() => props.onCancel()}
    />
  );
}

/* 路径栏 */

interface PathBarProps {
  readonly path: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly onNavigate: (path: string) => void;
  readonly onOpenPath: (path: string) => Promise<boolean>;
  readonly onSave: () => void;
}

function PathBar(props: PathBarProps): ReactNode {
  const [editing, setEditing] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const crumbs = crumbsOf(props.path);

  // 路径变长时把当前目录滚到可见处（横向滚动不改变语义，只是别让用户瞎猜）。
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    element.scrollLeft = element.scrollWidth;
  }, [props.path, editing]);

  const submit = (value: string): void => {
    void props.onOpenPath(value).then((ok) => {
      if (ok) setEditing(false);
    });
  };

  return (
    <div
      className="df-path"
      ref={scrollRef}
      title={editing ? undefined : props.path}
      onClick={
        editing
          ? undefined
          : () => {
              setEditing(true);
            }
      }
    >
      {editing ? (
        <InlineInput
          className="df-path__input"
          initialValue={props.path}
          selectAll
          onCommit={submit}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          {crumbs.map((crumb, index) => (
            <React.Fragment key={crumb.path}>
              {index > 0 ? <span className="df-path__sep">›</span> : null}
              <button
                type="button"
                className={cx("df-path__crumb", index === crumbs.length - 1 && "is-current")}
                onClick={(event) => {
                  event.stopPropagation();
                  // 最后一级是"当前"：再点它没有可回的地方，改成编辑路径。
                  if (index === crumbs.length - 1) setEditing(true);
                  else props.onNavigate(crumb.path);
                }}
              >
                {index === crumbs.length - 1 && props.dirty ? (
                  <span className="df-path__dot" />
                ) : null}
                {crumb.name === "/" ? "/" : crumb.name}
              </button>
            </React.Fragment>
          ))}
          <span className="df-path__spacer" />
          {props.readOnly ? <span className="df-path__badge">只读</span> : null}
          {props.dirty ? (
            <button
              type="button"
              className="df-path__save"
              onClick={(event) => {
                event.stopPropagation();
                props.onSave();
              }}
            >
              保存
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

/* 右键菜单 */

interface ContextMenuProps {
  readonly x: number;
  readonly y: number;
  readonly items: readonly MenuItem[];
  readonly onClose: () => void;
}

function ContextMenu(props: ContextMenuProps): ReactNode {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (
        ref.current !== null &&
        event.target instanceof Node &&
        ref.current.contains(event.target)
      ) {
        return;
      }
      props.onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // 捕获阶段吃掉 Esc：面板自己的快捷键会"回上一级"，不要顺带触发。
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", props.onClose);
    window.addEventListener("scroll", props.onClose, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", props.onClose);
      window.removeEventListener("scroll", props.onClose, true);
    };
  }, [props.onClose]);

  return (
    <div className="df-menu" ref={ref} style={{ left: props.x, top: props.y }} role="menu">
      {props.items.map((entry) =>
        entry.kind === "separator" ? (
          <div key={entry.id} className="df-menu__sep" />
        ) : (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className={cx("df-menu__item", entry.danger && "is-danger")}
            disabled={entry.disabled}
            onClick={() => {
              props.onClose();
              entry.run();
            }}
          >
            <span>{entry.label}</span>
            {entry.hint === "" ? null : <span className="df-menu__hint">{entry.hint}</span>}
          </button>
        ),
      )}
    </div>
  );
}

/* 面板 */

export function FilesPanel(): ReactNode {
  const control = useMemo(() => resolveControl(), []);
  const api = useMemo<FsApi | null>(
    () => (control === undefined ? null : createFs(control)),
    [control],
  );

  const [dir, setDir] = useState<DirState>(() => ({
    path: readStoredPath(),
    status: "loading",
    entries: [],
  }));
  const [file, setFile] = useState<FileState | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [creating, setCreating] = useState<{ readonly kind: "file" | "dir" } | null>(null);
  const [renaming, setRenaming] = useState<{ readonly path: string } | null>(null);
  const [notice, setNotice] = useState<NoticeState>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const imageUrlRef = useRef<string | null>(null);
  const dirToken = useRef(0);
  const fileToken = useRef(0);
  const busyRef = useRef(false);

  // 给事件/异步回调读最新状态（闭包里的 dir/file 可能已经过期）。
  const dirRef = useRef(dir);
  dirRef.current = dir;
  const fileRef = useRef(file);
  fileRef.current = file;

  const releaseImage = (): void => {
    if (imageUrlRef.current === null) return;
    URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = null;
  };

  const closeFile = (): void => {
    fileToken.current += 1;
    releaseImage();
    setFile(null);
    setConflict(null);
  };

  const loadDir = async (path: string): Promise<void> => {
    if (api === null) return;
    const token = dirToken.current + 1;
    dirToken.current = token;
    setDir({ path, status: "loading", entries: [] });
    setSelection(null);
    setCreating(null);
    setRenaming(null);
    setMenu(null);
    try {
      const result = await api.list(path);
      if (dirToken.current !== token) return;
      setDir({ path, status: "ready", entries: sortEntries(result.entries) });
    } catch (error) {
      if (dirToken.current !== token) return;
      setDir({ path, status: "error", entries: [], error: errorText(error) });
    }
  };

  const loadFile = async (path: string): Promise<void> => {
    if (api === null) return;
    const token = fileToken.current + 1;
    fileToken.current = token;
    releaseImage();
    setFile({ path, status: "loading", stat: null, text: "", original: "" });
    try {
      const { stat, data } = await api.read(path);
      if (fileToken.current !== token) return;
      if (isImagePath(path)) {
        const url = URL.createObjectURL(new Blob([blobPartOf(data)], { type: mimeOf(path) }));
        releaseImage();
        imageUrlRef.current = url;
        setFile({
          path,
          status: "image",
          stat,
          text: "",
          original: "",
          bytes: data,
          imageUrl: url,
        });
        return;
      }
      if (isBinaryPath(path)) {
        setFile({ path, status: "binary", stat, text: "", original: "", bytes: data });
        return;
      }
      const decoded = decodeUtf8(data);
      if (decoded.binary) {
        setFile({ path, status: "binary", stat, text: "", original: "", bytes: data });
        return;
      }
      setFile({ path, status: "ready", stat, text: decoded.text, original: decoded.text });
    } catch (error) {
      if (fileToken.current !== token) return;
      setFile({
        path,
        status: "error",
        stat: null,
        text: "",
        original: "",
        error: errorText(error),
      });
    }
  };

  /** 打开/跳转会丢未保存内容时先问一句；返回是否真的执行了。 */
  const runGuarded = (run: () => void): void => {
    const current = fileRef.current;
    if (current !== null && current.status === "ready" && current.text !== current.original) {
      setConfirm({ kind: "discard", run });
      return;
    }
    run();
  };

  const navigate = (path: string): void => {
    const target = normalizePath(path);
    runGuarded(() => {
      closeFile();
      void loadDir(target);
    });
  };

  const openFile = (path: string): void => {
    const target = normalizePath(path);
    runGuarded(() => {
      setMenu(null);
      setSelection(target);
      void loadFile(target);
    });
  };

  const openEntry = (entry: FsEntry): void => {
    const path = joinPath(dirRef.current.path, entry.name);
    if (entry.kind === "directory") navigate(path);
    else openFile(path);
  };

  /** 路径栏回车：目录就进，文件就开；不存在就报真实错误并留在输入态。 */
  const openPath = async (raw: string): Promise<boolean> => {
    if (api === null) return false;
    const trimmed = raw.trim();
    const path = normalizePath(trimmed === "" ? "/" : trimmed);
    try {
      const stat = await api.stat(path);
      if (stat === null) {
        setNotice({ kind: "error", text: `路径不存在：${path}` });
        return false;
      }
      if (stat.kind === "directory") navigate(path);
      else openFile(path);
      return true;
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
      return false;
    }
  };

  const saveFile = async (): Promise<void> => {
    const current = fileRef.current;
    if (current === null || current.status !== "ready" || api === null) return;
    if (isReadOnlyPath(current.path)) {
      setNotice({ kind: "error", text: `${current.path} 在只读镜像树里，不能保存` });
      return;
    }
    try {
      const result = await api.write(
        current.path,
        encodeUtf8(current.text),
        current.stat === null ? null : current.stat.version,
      );
      if (result.status === "conflict") {
        setConflict({ path: current.path, current: result.stat });
        return;
      }
      setFile((next) =>
        next !== null && next.path === current.path
          ? { ...next, stat: result.stat, original: current.text }
          : next,
      );
      setNotice(null);
    } catch (error) {
      setNotice({ kind: "error", text: `保存 ${current.path} 失败：${errorText(error)}` });
    }
  };

  const reloadFile = async (): Promise<void> => {
    const current = fileRef.current;
    if (current === null) return;
    setConflict(null);
    await loadFile(current.path);
  };

  const overwriteFile = async (): Promise<void> => {
    const target = conflict;
    const current = fileRef.current;
    if (target === null || current === null || api === null) return;
    try {
      const result = await api.write(target.path, encodeUtf8(current.text), undefined);
      if (result.status !== "ok") {
        setNotice({ kind: "error", text: "覆盖保存失败：文件仍被外部修改" });
        return;
      }
      setFile((next) =>
        next !== null && next.path === current.path
          ? { ...next, stat: result.stat, original: current.text }
          : next,
      );
      setConflict(null);
    } catch (error) {
      setNotice({ kind: "error", text: `覆盖保存失败：${errorText(error)}` });
    }
  };

  const withBusy = async (label: string, run: () => Promise<void>): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(label);
    try {
      await run();
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  /** 粘贴目标名：原目录里同名就用 `a 副本.txt` / `a 副本 2.txt`（同 Finder 的直觉）。 */
  const uniqueTarget = async (targetDir: string, name: string): Promise<string> => {
    if (api === null) throw new Error("file channel is not connected");
    const direct = joinPath(targetDir, name);
    if ((await api.stat(direct)) === null) return direct;
    for (let index = 1; index <= 64; index += 1) {
      const candidate = joinPath(targetDir, copyName(name, index));
      if ((await api.stat(candidate)) === null) return candidate;
    }
    throw new Error(`cannot find a free name for: ${name}`);
  };

  const pasteInto = (targetDir: string): void => {
    const clip = clipboard;
    if (clip === null || api === null) return;
    setMenu(null);
    void withBusy(clip.mode === "cut" ? "移动" : "粘贴", async () => {
      let done = 0;
      let skipped = 0;
      for (const source of clip.paths) {
        // 剪切到原目录等于什么都不做（不要退化成一个奇怪的改名）。
        if (clip.mode === "cut" && parentPath(source) === targetDir) {
          skipped += 1;
          continue;
        }
        const dest = await uniqueTarget(targetDir, baseName(source));
        if (clip.mode === "cut") await api.move(source, dest);
        else await api.copy(source, dest);
        done += 1;
      }
      if (clip.mode === "cut") setClipboard(null);
      if (done === 0) {
        setNotice({
          kind: "info",
          text: skipped > 0 ? "源文件已经在这个目录里" : "没有可粘贴的内容",
        });
      } else {
        setNotice({
          kind: "info",
          text: `已${clip.mode === "cut" ? "移动" : "粘贴"} ${String(done)} 项`,
        });
      }
      await loadDir(dirRef.current.path);
    });
  };

  const copySelection = (entry: FsEntry, mode: "copy" | "cut"): void => {
    const path = joinPath(dirRef.current.path, entry.name);
    setClipboard({ mode, paths: [path] });
    setNotice({ kind: "info", text: `${mode === "cut" ? "已剪切" : "已复制"} ${entry.name}` });
  };

  const downloadPath = (path: string): void => {
    if (api === null) return;
    setMenu(null);
    void withBusy(`下载 ${baseName(path)}`, async () => {
      const stat = await api.stat(path);
      if (stat === null) throw new Error(`ENOENT: file not found: ${path}`);
      if (stat.kind !== "file") throw new Error(`EISDIR: only files can be downloaded: ${path}`);
      if (stat.size > DOWNLOAD_MAX) {
        throw new Error(
          `EFBIG: ${formatBytes(stat.size)} exceeds the download limit of ${formatBytes(DOWNLOAD_MAX)}; use the terminal or export the data disk`,
        );
      }
      const parts: ArrayBuffer[] = [];
      for (let offset = 0; offset < stat.size; offset += DOWNLOAD_CHUNK) {
        const chunk = await api.readRange(
          path,
          offset,
          Math.min(DOWNLOAD_CHUNK, stat.size - offset),
        );
        parts.push(chunk.data.buffer as ArrayBuffer);
      }
      if (parts.length === 0) parts.push(new ArrayBuffer(0));
      saveBlob(new Blob(parts, { type: mimeOf(path) }), baseName(path));
      setNotice({ kind: "info", text: `已下载 ${baseName(path)}（${formatBytes(stat.size)}）` });
    });
  };

  const commitRename = async (path: string, value: string): Promise<void> => {
    if (api === null) return;
    const name = value.trim();
    if (name === "" || name.includes("/")) {
      setNotice({ kind: "error", text: "名字不能为空，也不能包含 /" });
      return;
    }
    const target = joinPath(parentPath(path), name);
    if (target === path) {
      setRenaming(null);
      return;
    }
    try {
      await api.rename(path, target);
      await loadDir(dirRef.current.path);
    } catch (error) {
      setNotice({ kind: "error", text: `重命名失败：${errorText(error)}` });
    }
  };

  const commitCreate = async (kind: "file" | "dir", value: string): Promise<void> => {
    if (api === null) return;
    const name = value.trim();
    if (name === "" || name.includes("/")) {
      setNotice({ kind: "error", text: "名字不能为空，也不能包含 /" });
      return;
    }
    const path = joinPath(dirRef.current.path, name);
    try {
      if (kind === "dir") {
        await api.mkdir(path);
        await loadDir(dirRef.current.path);
      } else {
        const result = await api.write(path, new Uint8Array(0), null);
        if (result.status !== "ok") throw new Error(`EEXIST: already exists: ${path}`);
        await loadDir(dirRef.current.path);
        openFile(path);
      }
    } catch (error) {
      setNotice({ kind: "error", text: `新建失败：${errorText(error)}` });
    }
  };

  const uploadFiles = async (files: FileList | null): Promise<void> => {
    if (api === null || files === null || files.length === 0) return;
    const targetDir = dirRef.current.path;
    const items = Array.from(files);
    await withBusy("上传", async () => {
      let count = 0;
      for (const item of items) {
        const dest = await uniqueTarget(targetDir, item.name);
        const result = await api.write(dest, new Uint8Array(await item.arrayBuffer()), null);
        if (result.status !== "ok") throw new Error(`EEXIST: already exists: ${dest}`);
        count += 1;
      }
      setNotice({ kind: "info", text: `已上传 ${String(count)} 个文件` });
      await loadDir(targetDir);
    });
    if (uploadRef.current !== null) uploadRef.current.value = "";
  };

  const removePath = (path: string): void => {
    if (api === null) return;
    void withBusy("删除", async () => {
      await api.remove(path, true);
      await loadDir(dirRef.current.path);
      setNotice({ kind: "info", text: `已删除 ${baseName(path)}` });
    });
  };

  const moveSelection = (delta: number): void => {
    const entries = dirRef.current.entries;
    if (entries.length === 0) return;
    const current = dirRef.current.path;
    const index = entries.findIndex((entry) => joinPath(current, entry.name) === selection);
    const raw = index === -1 ? (delta > 0 ? 0 : entries.length - 1) : index + delta;
    const next = Math.max(0, Math.min(entries.length - 1, raw));
    const entry = entries[next];
    if (entry === undefined) return;
    const path = joinPath(current, entry.name);
    setSelection(path);
    const element = rowRefs.current.get(path);
    if (element === undefined) return;
    element.focus();
    element.scrollIntoView({ block: "nearest" });
  };

  /* 右键菜单内容 */

  const menuItem = (
    id: string,
    label: string,
    run: () => void,
    extra: { readonly hint?: string; readonly danger?: boolean; readonly disabled?: boolean } = {},
  ): MenuItem => ({
    kind: "item",
    id,
    label,
    run,
    hint: extra.hint ?? "",
    danger: extra.danger === true,
    disabled: extra.disabled === true,
  });

  const buildMenu = (target: MenuTarget): readonly MenuItem[] => {
    const clip = clipboard;
    const hasClip = clip !== null && clip.paths.length > 0;
    const items: MenuItem[] = [];
    const separator = (): void => {
      items.push({ kind: "separator", id: `sep-${String(items.length)}` });
    };

    if (target.kind === "empty") {
      const readOnly = isReadOnlyPath(dir.path);
      items.push(
        menuItem(
          "new-file",
          "新建文件",
          () => {
            setMenu(null);
            setCreating({ kind: "file" });
          },
          { disabled: readOnly },
        ),
        menuItem(
          "new-dir",
          "新建文件夹",
          () => {
            setMenu(null);
            setCreating({ kind: "dir" });
          },
          { disabled: readOnly },
        ),
        menuItem(
          "upload",
          "上传文件…",
          () => {
            setMenu(null);
            uploadRef.current?.click();
          },
          { disabled: readOnly },
        ),
      );
      separator();
      items.push(
        menuItem("paste", "粘贴", () => pasteInto(dir.path), {
          hint: "Ctrl+V",
          disabled: readOnly || !hasClip,
        }),
      );
      separator();
      items.push(menuItem("refresh", "刷新", () => void loadDir(dir.path)));
      return items;
    }

    const entry = target.entry;
    const isDir = entry.kind === "directory";
    const readOnly = isReadOnlyPath(dir.path);
    items.push(menuItem("open", "打开", () => openEntry(entry), { hint: "Enter" }));
    if (!isDir) items.push(menuItem("download", "下载", () => downloadPath(target.path)));
    separator();
    if (isDir) {
      items.push(
        menuItem("paste-into", "粘贴到这里", () => pasteInto(target.path), {
          hint: "Ctrl+V",
          disabled: isReadOnlyPath(target.path) || !hasClip,
        }),
      );
      separator();
    }
    items.push(
      menuItem(
        "copy",
        "复制",
        () => {
          setMenu(null);
          copySelection(entry, "copy");
        },
        { hint: "Ctrl+C" },
      ),
      menuItem(
        "cut",
        "剪切",
        () => {
          setMenu(null);
          copySelection(entry, "cut");
        },
        { hint: "Ctrl+X" },
      ),
    );
    separator();
    items.push(
      menuItem(
        "rename",
        "重命名",
        () => {
          setMenu(null);
          setRenaming({ path: target.path });
        },
        { hint: "F2", disabled: readOnly },
      ),
      menuItem(
        "delete",
        "删除",
        () => {
          setMenu(null);
          setConfirm({ kind: "delete", path: target.path, isDir });
        },
        { hint: "Del", danger: true, disabled: readOnly },
      ),
    );
    separator();
    items.push(
      menuItem("copy-path", "复制路径", () => {
        setMenu(null);
        const clipboard = navigator.clipboard;
        const copied = clipboard?.writeText(target.path);
        if (copied === undefined) {
          setNotice({ kind: "error", text: "这个页面没有剪贴板权限" });
          return;
        }
        void copied.then(
          () => setNotice({ kind: "info", text: `已复制路径 ${target.path}` }),
          () => setNotice({ kind: "error", text: "浏览器拒绝写剪贴板" }),
        );
      }),
    );
    return items;
  };

  const openMenu = (event: React.MouseEvent, target: MenuTarget): void => {
    const items = buildMenu(target);
    const width = 196;
    const height = items.reduce(
      (total, entry) => total + (entry.kind === "separator" ? 9 : 26),
      10,
    );
    const rect = rootRef.current?.getBoundingClientRect();
    const left = event.clientX - (rect?.left ?? 0);
    const top = event.clientY - (rect?.top ?? 0);
    const maxLeft = Math.max(4, (rect?.width ?? 320) - width - 4);
    const maxTop = Math.max(4, (rect?.height ?? 400) - height - 4);
    setMenu({
      x: Math.max(4, Math.min(left, maxLeft)),
      y: Math.max(4, Math.min(top, maxTop)),
      items,
    });
  };

  /* 键盘 */

  const onKeyDown = (event: KeyboardEvent): void => {
    // CodeMirror / 输入框已经处理过（例如编辑器自己的 Mod-s），别再执行一遍。
    if (event.defaultPrevented) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "s") {
      if (file !== null) {
        event.preventDefault();
        void saveFile();
      }
      return;
    }
    if (confirm !== null) {
      if (event.key === "Escape") {
        event.preventDefault();
        setConfirm(null);
      }
      return;
    }
    if (conflict !== null) {
      if (event.key === "Escape") {
        event.preventDefault();
        setConflict(null);
      }
      return;
    }
    if (menu !== null) return;
    if (creating !== null || renaming !== null) return;
    const element = event.target as HTMLElement | null;
    if (element !== null) {
      const tag = element.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || element.isContentEditable) return;
    }
    if (file !== null) {
      if (event.key === "Escape") {
        event.preventDefault();
        navigate(parentPath(file.path));
      }
      return;
    }
    const selected = dir.entries.find((entry) => joinPath(dir.path, entry.name) === selection);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      navigate(parentPath(dir.path));
      return;
    }
    if (selected === undefined) return;
    if (event.key === "Enter") {
      event.preventDefault();
      openEntry(selected);
      return;
    }
    if (event.key === "F2") {
      event.preventDefault();
      setRenaming({ path: joinPath(dir.path, selected.name) });
      return;
    }
    if (event.key === "Delete") {
      event.preventDefault();
      setConfirm({
        kind: "delete",
        path: joinPath(dir.path, selected.name),
        isDir: selected.kind === "directory",
      });
      return;
    }
    if (!mod) return;
    const lower = event.key.toLowerCase();
    if (lower === "c") {
      event.preventDefault();
      copySelection(selected, "copy");
    } else if (lower === "x") {
      event.preventDefault();
      copySelection(selected, "cut");
    } else if (lower === "v") {
      event.preventDefault();
      pasteInto(dir.path);
    }
  };

  /** 事件监听/异步回调统一从这里取最新实现，effect 不必跟着闭包重建。 */
  const handlersRef = useRef({ openPath, onKeyDown });
  handlersRef.current = { openPath, onKeyDown };

  /* effects */

  // 首次挂载：默认 workspace 可能还没创建（全新数据盘），按真实 list 结果回退。
  useEffect(() => {
    if (api === null) return;
    let cancelled = false;
    const probe = async (): Promise<void> => {
      const candidates = [dirRef.current.path, ...FALLBACK_ROOTS];
      for (const candidate of candidates) {
        try {
          const result = await api.list(candidate);
          if (cancelled) return;
          setDir({ path: candidate, status: "ready", entries: sortEntries(result.entries) });
          return;
        } catch {
          // 下一个候选
        }
      }
      if (cancelled) return;
      setDir({
        path: DEFAULT_ROOT,
        status: "error",
        entries: [],
        error: `打不开 ${DEFAULT_ROOT}、/data 和 /：文件通道可能还没接上`,
      });
    };
    void probe();
    return () => {
      cancelled = true;
    };
    // 只在拿到 api 时探测一次；之后的导航由用户操作驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  // 记住停留过的目录（跨会话）。
  useEffect(() => {
    try {
      localStorage.setItem(PATH_KEY, dir.path);
    } catch {
      // 存不了就算了：下次回到默认目录。
    }
  }, [dir.path]);

  useEffect(
    () => () => {
      if (imageUrlRef.current !== null) URL.revokeObjectURL(imageUrlRef.current);
    },
    [],
  );

  // 提示条自动消失（错误留久一点，方便读完）。
  useEffect(() => {
    if (notice === null) return;
    const timer = window.setTimeout(() => setNotice(null), notice.kind === "error" ? 8000 : 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(
    () =>
      subscribeOpenPath((path) => {
        void handlersRef.current.openPath(path);
      }),
    [],
  );

  useEffect(() => {
    const listener = (event: KeyboardEvent): void => {
      handlersRef.current.onKeyDown(event);
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  /* 渲染 */

  const iconFor = (entry: FsEntry): ReactNode => {
    if (entry.kind === "directory") return <IconFolder />;
    if (isImagePath(entry.name)) return <IconImage />;
    return <IconFile />;
  };

  const renderRow = (entry: FsEntry): ReactNode => {
    const path = joinPath(dir.path, entry.name);
    const isDir = entry.kind === "directory";
    if (renaming !== null && renaming.path === path) {
      return (
        <div key={path} className={cx("df-row", "is-editing", isDir && "is-dir")}>
          <span className="df-row__icon">{iconFor(entry)}</span>
          <InlineInput
            className="df-row__input"
            initialValue={entry.name}
            onCommit={(value) => void commitRename(path, value)}
            onCancel={() => setRenaming(null)}
          />
        </div>
      );
    }
    const size = isDir ? "" : formatBytes(entry.size);
    const time = formatMtime(entry.mtimeMs);
    return (
      <div
        key={path}
        role="option"
        aria-selected={selection === path}
        tabIndex={0}
        ref={(element) => {
          if (element === null) rowRefs.current.delete(path);
          else rowRefs.current.set(path, element);
        }}
        className={cx("df-row", isDir && "is-dir", selection === path && "is-selected")}
        title={[path, size, time].filter((part) => part !== "").join(" · ")}
        onClick={(event) => {
          // 单击即打开；双击的第二次 click（detail=2）必须忽略，否则会误开新目录里的条目。
          if (event.detail > 1) return;
          openEntry(entry);
        }}
        onFocus={() => setSelection(path)}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setSelection(path);
          openMenu(event, { kind: "entry", entry, path });
        }}
      >
        <span className="df-row__icon">{iconFor(entry)}</span>
        <span className="df-row__name">{entry.name}</span>
        {entry.link ? (
          <span className="df-row__link" title="符号链接">
            <IconLink />
          </span>
        ) : null}
        <span className="df-row__size">{size}</span>
        <span className="df-row__time">{time}</span>
      </div>
    );
  };

  const renderList = (): ReactNode => {
    if (dir.status === "loading") return <div className="df-note">读取中…</div>;
    if (dir.status === "error") {
      return (
        <div className="df-note df-note--error">
          <p>{dir.error ?? "目录打不开"}</p>
          <div className="df-note__actions">
            <Button size="small" onClick={() => void loadDir(dir.path)}>
              重试
            </Button>
            <Button size="small" onClick={() => navigate("/")}>
              回到 /
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div
        className="df-list"
        role="listbox"
        tabIndex={0}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(event, { kind: "empty" });
        }}
      >
        {creating !== null ? (
          <div className={cx("df-row", "is-editing", creating.kind === "dir" && "is-dir")}>
            <span className="df-row__icon">
              {creating.kind === "dir" ? <IconFolder /> : <IconFile />}
            </span>
            <InlineInput
              className="df-row__input"
              initialValue=""
              placeholder={creating.kind === "dir" ? "新文件夹名字" : "新文件名字"}
              onCommit={(value) => void commitCreate(creating.kind, value)}
              onCancel={() => setCreating(null)}
            />
          </div>
        ) : null}
        {dir.entries.length === 0 && creating === null ? (
          <div className="df-note">
            <p>空目录</p>
            <p>右键新建文件或文件夹</p>
          </div>
        ) : null}
        {dir.entries.map((entry) => renderRow(entry))}
      </div>
    );
  };

  const renderFile = (current: FileState): ReactNode => {
    if (current.status === "loading") return <div className="df-note">读取中…</div>;
    if (current.status === "error") {
      return (
        <div className="df-note df-note--error">
          <p>{current.error ?? "打开失败"}</p>
          <div className="df-note__actions">
            <Button size="small" onClick={() => void loadFile(current.path)}>
              重试
            </Button>
            <Button size="small" onClick={() => downloadPath(current.path)}>
              下载
            </Button>
          </div>
        </div>
      );
    }
    if (current.status === "image" && current.imageUrl !== undefined) {
      return (
        <div className="df-image">
          <img src={current.imageUrl} alt={baseName(current.path)} />
        </div>
      );
    }
    if (current.status === "binary") {
      return (
        <div className="df-note">
          <p>二进制文件（{formatBytes(current.stat?.size ?? null)}）</p>
          <p>不能在编辑器里打开</p>
          <div className="df-note__actions">
            <Button size="small" onClick={() => downloadPath(current.path)}>
              下载
            </Button>
          </div>
        </div>
      );
    }
    return (
      <CodeEditor
        path={current.path}
        value={current.text}
        readOnly={isReadOnlyPath(current.path)}
        onChange={(text) =>
          setFile((next) =>
            next !== null && next.path === current.path ? { ...next, text } : next,
          )
        }
        onSave={() => void saveFile()}
      />
    );
  };

  const dirty = file !== null && file.status === "ready" && file.text !== file.original;
  const readOnly = isReadOnlyPath(file === null ? dir.path : file.path);
  const footText =
    busy !== null
      ? `正在${busy}…`
      : notice !== null
        ? notice.text
        : file !== null && file.status === "ready"
          ? `${formatBytes(file.stat?.size ?? null)} · ${String(countLines(file.text))} 行${dirty ? " · 未保存" : ""}`
          : file === null && dir.status === "ready"
            ? `${String(dir.entries.length)} 项${clipboard === null ? "" : ` · 剪贴板：${clipboard.paths.map((path) => baseName(path)).join("、")}`}`
            : "";

  if (api === null) {
    return (
      <div className="df-root df-root--nobridge">
        <style data-plugin-css="@dshweb/files">{STYLE_TEXT}</style>
        <Banner kind="bad">
          文件面板需要页面控制面（`parent.__dshwebBridge.control`），当前页面没有。 请从 DSHWeb
          页面打开 DSH，而不是直接访问预览地址。
        </Banner>
      </div>
    );
  }

  return (
    <div className="df-root" ref={rootRef}>
      <style data-plugin-css="@dshweb/files">{STYLE_TEXT}</style>
      <PathBar
        path={file === null ? dir.path : file.path}
        dirty={dirty}
        readOnly={readOnly}
        onNavigate={navigate}
        onOpenPath={handlersRef.current.openPath}
        onSave={() => void saveFile()}
      />
      {file === null ? renderList() : renderFile(file)}
      <div className={cx("df-foot", notice !== null && "is-clickable")}>
        <span
          className={cx("df-foot__text", notice?.kind === "error" && "is-error")}
          title={notice === null ? undefined : "点击关闭"}
          onClick={() => {
            if (notice !== null) setNotice(null);
          }}
        >
          {footText}
        </span>
      </div>
      {menu !== null ? (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      ) : null}
      {confirm !== null ? (
        <div className="df-modal" role="dialog" aria-modal="true" onClick={() => setConfirm(null)}>
          <div className="df-modal__card" onClick={(event) => event.stopPropagation()}>
            {confirm.kind === "delete" ? (
              <>
                <h3 className="df-modal__title">删除{confirm.isDir ? "文件夹" : "文件"}</h3>
                <p className="df-modal__text">
                  <code>{confirm.path}</code>
                  {confirm.isDir ? " 会和里面的所有内容一起删除。" : " 将被删除。"}
                  此操作不可撤销。
                </p>
                <div className="df-modal__actions">
                  <Button size="small" onClick={() => setConfirm(null)}>
                    取消
                  </Button>
                  <Button
                    size="small"
                    variant="danger"
                    onClick={() => {
                      const path = confirm.path;
                      setConfirm(null);
                      removePath(path);
                    }}
                  >
                    删除
                  </Button>
                </div>
              </>
            ) : (
              <>
                <h3 className="df-modal__title">未保存的修改</h3>
                <p className="df-modal__text">当前文件有未保存的修改，继续会丢失它们。</p>
                <div className="df-modal__actions">
                  <Button size="small" onClick={() => setConfirm(null)}>
                    取消
                  </Button>
                  <Button
                    size="small"
                    variant="danger"
                    onClick={() => {
                      const run = confirm.run;
                      setConfirm(null);
                      run();
                    }}
                  >
                    放弃修改
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
      {conflict !== null ? (
        <div className="df-modal" role="dialog" aria-modal="true" onClick={() => setConflict(null)}>
          <div className="df-modal__card" onClick={(event) => event.stopPropagation()}>
            <h3 className="df-modal__title">文件已被外部修改</h3>
            <p className="df-modal__text">
              <code>{conflict.path}</code> 在你编辑期间被别的进程改动过
              {conflict.current === null ? "（现在已被删除）" : ""}。
            </p>
            <div className="df-modal__actions">
              <Button size="small" onClick={() => setConflict(null)}>
                取消
              </Button>
              <Button size="small" onClick={() => void reloadFile()}>
                重新加载
              </Button>
              <Button size="small" variant="danger" onClick={() => void overwriteFile()}>
                覆盖保存
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      <input
        ref={uploadRef}
        type="file"
        multiple
        className="df-upload"
        onChange={(event) => void uploadFiles(event.target.files)}
      />
    </div>
  );
}
