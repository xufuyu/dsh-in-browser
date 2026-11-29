//! 文件能力：把 workspace 根下的真实文件系统暴露成 op + query + body 形状的操作。
//!
//! 不变量：**任何路径都必须落在 workspace 根里**，且逐段解析符号链接 —— 只做词法
//! `starts_with` 会允许 `<root>/link -> /etc` 这类逃逸。

use crate::json;
use crate::request::Request;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

#[cfg(unix)]
use std::os::unix::fs::{
    DirBuilderExt, FileExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt,
};

/// 单次 range 读写的上限；与同步通道的 8 MiB 窗口对齐。
const MAX_RANGE_BYTES: usize = 8 * 1024 * 1024;

/// `/readv` 一次最多请求的路径数（防止畸形请求把 JSON 头撑爆；模块预取远小于这个数）。
const MAX_READV_PATHS: usize = 1024;

pub struct Reply {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
    /// 能力错误：响应帧带 error 位，体是 `{code,message,path?,syscall?}`。
    pub error: bool,
}

impl Reply {
    // 同 crate 的 `tcp` 模块复用这几个构造器：TCP 桥的端点必须与文件能力返回同一套
    // 错误形状（`{code,message}`），否则客户端要写第二套解析。
    pub(crate) fn json(status: u16, body: String) -> Self {
        Self {
            status,
            content_type: "application/json",
            body: body.into_bytes(),
            error: false,
        }
    }
    pub(crate) fn empty() -> Self {
        Self {
            status: 204,
            content_type: "text/plain",
            body: Vec::new(),
            error: false,
        }
    }
    fn bytes(body: Vec<u8>) -> Self {
        Self {
            status: 200,
            content_type: "application/octet-stream",
            body,
            error: false,
        }
    }
    fn text(body: &str) -> Self {
        Self {
            status: 200,
            content_type: "text/plain; charset=utf-8",
            body: body.as_bytes().to_vec(),
            error: false,
        }
    }
    pub(crate) fn error(error: CapError) -> Self {
        Self {
            status: error.status,
            content_type: "application/json",
            body: error.to_json().into_bytes(),
            error: true,
        }
    }
}

#[derive(Debug)]
pub struct CapError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub path: Option<String>,
    pub syscall: Option<String>,
}

impl CapError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            status: 500,
            code: code.to_string(),
            message: message.into(),
            path: None,
            syscall: None,
        }
    }
    pub fn with_path(mut self, path: &str) -> Self {
        self.path = Some(path.to_string());
        self
    }
    pub(crate) fn to_json(&self) -> String {
        let mut out = String::from("{\"code\":");
        out.push_str(&json_string(&self.code));
        out.push_str(",\"message\":");
        out.push_str(&json_string(&self.message));
        if let Some(path) = &self.path {
            out.push_str(",\"path\":");
            out.push_str(&json_string(path));
        }
        if let Some(syscall) = &self.syscall {
            out.push_str(",\"syscall\":");
            out.push_str(&json_string(syscall));
        }
        out.push('}');
        out
    }
}

impl From<std::io::Error> for CapError {
    fn from(error: std::io::Error) -> Self {
        let code = errno_name(error.raw_os_error());
        Self::new(code, error.to_string())
    }
}

/// 打开的文件表。
///
/// 不用内核 fd 当键：连接线程共享同一张表，自增 id 能明确释放，不会误关别人的 fd。
/// 号从 **3** 起：0/1/2 永远留给 stdio，和 Node 的 fd 语义对齐；跨表的号（realm 不同）
/// 自然落到 `EBADF`，不会读到别人的文件。
pub struct FdTable {
    files: Mutex<HashMap<u32, File>>,
    next: AtomicU32,
}

impl FdTable {
    pub fn new() -> Self {
        Self {
            files: Mutex::new(HashMap::new()),
            next: AtomicU32::new(3),
        }
    }
    fn insert(&self, file: File) -> u32 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.files.lock().expect("fd table").insert(id, file);
        id
    }
    fn take(&self, id: u32) -> Option<File> {
        self.files.lock().expect("fd table").remove(&id)
    }
    fn with<R>(&self, id: u32, run: impl FnOnce(&mut File) -> R) -> Option<R> {
        let mut files = self.files.lock().expect("fd table");
        files.get_mut(&id).map(run)
    }
}

/// 按 realm 分组的 fd 表（realm = 一个运行时/客户端的 fd 属主身份）。
///
/// capd 是 guest 里的单进程：所有运行时共享一条 vsock，但 fd 号必须按调用方隔离 ——
/// 否则一个运行时关掉/读到的可能是另一个运行时的文件。realm 0 是父侧/探针的默认表。
pub struct RealmFds {
    realms: Mutex<HashMap<u32, Arc<FdTable>>>,
}

impl RealmFds {
    pub fn new() -> Self {
        Self {
            realms: Mutex::new(HashMap::new()),
        }
    }

    /// 取（必要时创建）某个 realm 的 fd 表。
    pub fn of(&self, realm: u32) -> Arc<FdTable> {
        let mut realms = self.realms.lock().expect("realm fd tables");
        Arc::clone(realms.entry(realm).or_insert_with(|| Arc::new(FdTable::new())))
    }
}

pub struct Workspace {
    root: PathBuf,
    real: PathBuf,
}

impl Workspace {
    pub fn new(root: &str) -> std::io::Result<Self> {
        let root = PathBuf::from(root);
        fs::create_dir_all(&root)?;
        let real = fs::canonicalize(&root)?;
        Ok(Self { root, real })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 把请求里的路径解析成 guest 里的真实路径。
    ///
    /// 逐段走：符号链接先展开再继续，缺失的尾部按词法拼接（这样"创建新文件"也能
    /// 通过父目录的链接检查）。超过 32 层链接按 ELOOP 拒绝。
    pub fn guest_path(&self, raw: &str, follow_final: bool) -> Result<(PathBuf, String), CapError> {
        self.walk(raw, follow_final, 0)
    }

    fn walk(
        &self,
        raw: &str,
        follow_final: bool,
        depth: usize,
    ) -> Result<(PathBuf, String), CapError> {
        if raw.is_empty() {
            return Err(CapError::new("EINVAL", "path must be non-empty"));
        }
        if depth > 32 {
            return Err(
                CapError::new("ELOOP", format!("too many symlink levels: {raw}")).with_path(raw),
            );
        }
        let lexical = normalize(&self.root, raw);
        if !lexical.starts_with(&self.root) {
            return Err(
                CapError::new("EACCES", format!("path escapes workspace: {raw}")).with_path(raw),
            );
        }
        let relative = lexical.strip_prefix(&self.root).unwrap_or(Path::new(""));
        let parts: Vec<&std::ffi::OsStr> = relative.iter().collect();
        let mut current = self.real.clone();
        let mut missing = false;
        for (index, part) in parts.iter().enumerate() {
            let candidate = current.join(part);
            if missing {
                current = candidate;
                continue;
            }
            let meta = match fs::symlink_metadata(&candidate) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    missing = true;
                    current = candidate;
                    continue;
                }
                Err(error) => return Err(CapError::from(error).with_path(raw)),
            };
            if meta.file_type().is_symlink() {
                if !follow_final && index == parts.len() - 1 {
                    current = candidate;
                    continue;
                }
                let link = fs::read_link(&candidate)
                    .map_err(|error| CapError::from(error).with_path(raw))?;
                let target = if link.is_absolute() {
                    link
                } else {
                    candidate
                        .parent()
                        .map(|parent| parent.join(&link))
                        .unwrap_or(link)
                };
                // 符号链接只替换**这一个路径分量**，剩余分量必须接上继续走：丢掉的话
                // `/a/link/b/c` 会被解析成 `target`，软链目录下的 `package.json` 会被
                // 当成目录 stat。
                let mut combined = target;
                for rest in &parts[index + 1..] {
                    combined.push(rest);
                }
                let follow = if index == parts.len() - 1 {
                    follow_final
                } else {
                    true
                };
                return self.walk(&combined.to_string_lossy(), follow, depth + 1);
            }
            current = candidate;
        }
        Ok((current, raw.to_string()))
    }
}

/// `path.resolve(root, raw)` 的词法版本：`.` 丢掉，`..` 弹栈，其余照抄。
fn normalize(root: &Path, raw: &str) -> PathBuf {
    let joined = if raw.starts_with('/') {
        PathBuf::from(raw)
    } else {
        root.join(raw)
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `access(2)` 的可迁移版本：Windows 上只校验存在性（没有 unix mode）。
fn access_path(path: &std::path::Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let raw = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        let rc = unsafe { libc::access(raw.as_ptr(), mode as libc::c_int) };
        if rc == 0 {
            return Ok(());
        }
        return Err(std::io::Error::last_os_error());
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        fs::metadata(path).map(|_| ())
    }
}
fn errno_name(raw: Option<i32>) -> &'static str {
    match raw {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::EACCES) => "EACCES",
        Some(libc::EEXIST) => "EEXIST",
        Some(libc::ENOTDIR) => "ENOTDIR",
        Some(libc::EISDIR) => "EISDIR",
        Some(libc::ENOTEMPTY) => "ENOTEMPTY",
        Some(libc::EINVAL) => "EINVAL",
        Some(libc::ELOOP) => "ELOOP",
        Some(libc::EXDEV) => "EXDEV",
        Some(libc::EPERM) => "EPERM",
        Some(libc::EROFS) => "EROFS",
        Some(libc::ENOSPC) => "ENOSPC",
        Some(libc::ENAMETOOLONG) => "ENAMETOOLONG",
        Some(libc::ESRCH) => "ESRCH",
        _ => "EIO",
    }
}

/// JSON 字符串转义。按"连续无需转义的片段"整段拷而不是逐字符 push：`proc-dump` 一次
/// 要转义几十 KB 的 stat 文本，VM 里逐字符循环是实打实的开销。
pub(crate) fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    push_json_str(&mut out, value);
    out
}

/// 把 `value` 按 JSON 字符串（含两侧引号）追加到 `out`。
///
/// 与 `json_string` 分开是为了热路径省一次分配：`/proc-dump?level=stats` 的 stat 文本
/// 直接读在复用 buffer 里，转义时直接 append 到输出，不产生中间 String。
fn push_json_str(out: &mut String, value: &str) {
    out.push('"');
    let mut start = 0;
    for (index, ch) in value.char_indices() {
        let escape: &str = match ch {
            '"' => "\\\"",
            '\\' => "\\\\",
            '\n' => "\\n",
            '\r' => "\\r",
            '\t' => "\\t",
            ch if (ch as u32) < 0x20 => {
                out.push_str(&value[start..index]);
                out.push_str(&format!("\\u{:04x}", ch as u32));
                // 控制字符都是单字节，所以下一个片段从 index+1 开始。
                start = index + 1;
                continue;
            }
            // 非转义字符（含多字节 UTF-8）不打断片段，等下一个转义字符时整段拷。
            _ => continue,
        };
        out.push_str(&value[start..index]);
        out.push_str(escape);
        start = index + 1;
    }
    out.push_str(&value[start..]);
    out.push('"');
}

fn param<'a>(request: &'a Request, name: &str) -> Option<&'a str> {
    request
        .query
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn required_param<'a>(request: &'a Request, name: &str) -> Result<&'a str, CapError> {
    param(request, name)
        .ok_or_else(|| CapError::new("EINVAL", format!("missing query parameter: {name}")))
}

fn flag(request: &Request, name: &str) -> bool {
    matches!(param(request, name), Some("1") | Some("true"))
}

fn number(request: &Request, name: &str, default: i64) -> Result<i64, CapError> {
    match param(request, name) {
        None => Ok(default),
        Some(value) => value
            .parse::<i64>()
            .map_err(|_| CapError::new("EINVAL", format!("{name} must be an integer: {value}"))),
    }
}

fn parse_mode(request: &Request, default: u32) -> u32 {
    match param(request, "mode") {
        None => default,
        Some(value) => {
            let trimmed = value.trim();
            if let Some(octal) = trimmed.strip_prefix("0o") {
                u32::from_str_radix(octal, 8).unwrap_or(default)
            } else {
                trimmed.parse::<u32>().unwrap_or(default)
            }
        }
    }
}

/// 一条请求 → 一个响应。
pub fn handle(workspace: &Workspace, fds: &FdTable, request: &Request) -> Reply {
    match dispatch(workspace, fds, request) {
        Ok(reply) => reply,
        Err(error) => Reply::error(error),
    }
}

fn dispatch(workspace: &Workspace, fds: &FdTable, request: &Request) -> Result<Reply, CapError> {
    let path = request.path.as_str();
    match path {
        "/ping" => Ok(Reply::text("pong")),

        "/read" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let bytes = fs::read(&target).map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::bytes(bytes))
        }

        "/read-range" => {
            let raw = required_param(request, "path")?;
            let offset = number(request, "offset", 0)?;
            let requested = number(request, "length", MAX_RANGE_BYTES as i64)?;
            if offset < 0 {
                return Err(CapError::new(
                    "EINVAL",
                    "read-range offset must be a non-negative integer",
                )
                .with_path(raw));
            }
            if requested < 0 || requested as usize > MAX_RANGE_BYTES {
                return Err(CapError::new(
                    "EINVAL",
                    format!("read-range length must be between 0 and {MAX_RANGE_BYTES}"),
                )
                .with_path(raw));
            }
            let (target, _) = workspace.guest_path(raw, true)?;
            let mut file =
                File::open(&target).map_err(|error| CapError::from(error).with_path(raw))?;
            let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
            let available = size.saturating_sub(offset as u64);
            let length = (requested as u64).min(available) as usize;
            let mut buffer = vec![0u8; length];
            file.seek(SeekFrom::Start(offset as u64))
                .map_err(|error| CapError::from(error).with_path(raw))?;
            let read = file
                .read(&mut buffer)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            buffer.truncate(read);
            Ok(Reply::bytes(buffer))
        }

        // 批量读（模块预取）：一次请求读多个文件，响应是紧凑二进制（契约见 `readv` 文档）。
        "/readv" => readv(workspace, request),

        "/write" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| CapError::from(error).with_path(raw))?;
            }
            fs::write(&target, &request.body)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::empty())
        }

        "/write-range" => {
            let raw = required_param(request, "path")?;
            let offset = number(request, "offset", 0)?;
            if offset < 0 {
                return Err(CapError::new(
                    "EINVAL",
                    "write-range offset must be a non-negative integer",
                )
                .with_path(raw));
            }
            if request.body.len() > MAX_RANGE_BYTES {
                return Err(CapError::new(
                    "EINVAL",
                    format!("write-range body exceeds {MAX_RANGE_BYTES} bytes"),
                )
                .with_path(raw));
            }
            let (target, _) = workspace.guest_path(raw, true)?;
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| CapError::from(error).with_path(raw))?;
            }
            let create = flag(request, "create");
            let mut options = OpenOptions::new();
            options.write(true).read(true);
            if create {
                options.create(true);
            }
            let mut file = options
                .open(&target)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            file.seek(SeekFrom::Start(offset as u64))
                .map_err(|error| CapError::from(error).with_path(raw))?;
            let written = file
                .write(&request.body)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::json(200, format!("{{\"bytesWritten\":{written}}}")))
        }

        "/append" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| CapError::from(error).with_path(raw))?;
            }
            let mut file = OpenOptions::new()
                .append(true)
                .create(true)
                .open(&target)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            file.write_all(&request.body)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::empty())
        }

        "/stat" | "/lstat" => {
            let raw = required_param(request, "path")?;
            let follow = path == "/stat";
            let (target, _) = workspace.guest_path(raw, follow)?;
            let meta = if follow {
                fs::metadata(&target)
            } else {
                fs::symlink_metadata(&target)
            }
            .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::json(200, stat_json(&meta)))
        }

        // 批量 stat：模块加载器一次要问几十上百个路径，逐次往返的 vsock 成本远大于
        // 一次解析带来的开销。请求体形状见 `statv`，单条失败只进 `error`，不整单失败。
        "/statv" => statv(workspace, request),

        "/readdir" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let entries =
                fs::read_dir(&target).map_err(|error| CapError::from(error).with_path(raw))?;
            let mut out = String::from("[");
            let mut first = true;
            for entry in entries {
                let entry = entry.map_err(|error| CapError::from(error).with_path(raw))?;
                let name = entry.file_name().to_string_lossy().into_owned();
                let file_type = entry
                    .file_type()
                    .map_err(|error| CapError::from(error).with_path(raw))?;
                if !first {
                    out.push(',');
                }
                first = false;
                out.push_str(&format!(
                    "{{\"name\":{},\"file\":{},\"directory\":{},\"symlink\":{}}}",
                    json_string(&name),
                    file_type.is_file(),
                    file_type.is_dir(),
                    file_type.is_symlink()
                ));
            }
            out.push(']');
            Ok(Reply::json(200, out))
        }

        "/mkdir" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let recursive = flag(request, "recursive");
            let mode = parse_mode(request, 0o755);
            if recursive {
                fs::create_dir_all(&target)
                    .map_err(|error| CapError::from(error).with_path(raw))?;
            } else {
                let mut builder = fs::DirBuilder::new();
                #[cfg(unix)]
                builder.mode(mode);
                builder
                    .create(&target)
                    .map_err(|error| CapError::from(error).with_path(raw))?;
            }
            Ok(Reply::empty())
        }

        "/rm" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, false)?;
            let recursive = flag(request, "recursive");
            let force = flag(request, "force");
            let result = if recursive {
                fs::remove_dir_all(&target)
            } else {
                fs::remove_file(&target)
            };
            match result {
                Ok(()) => Ok(Reply::empty()),
                Err(error) if force && error.kind() == std::io::ErrorKind::NotFound => {
                    Ok(Reply::empty())
                }
                Err(error) => Err(CapError::from(error).with_path(raw)),
            }
        }

        "/rename" => {
            let from = required_param(request, "from")?;
            let to = required_param(request, "to")?;
            let (from_path, _) = workspace.guest_path(from, false)?;
            let (to_path, _) = workspace.guest_path(to, false)?;
            fs::rename(&from_path, &to_path)
                .map_err(|error| CapError::from(error).with_path(from))?;
            Ok(Reply::empty())
        }

        "/link" => {
            let existing = required_param(request, "existing")?;
            let next = required_param(request, "next")?;
            let (existing_path, _) = workspace.guest_path(existing, false)?;
            let (next_path, _) = workspace.guest_path(next, false)?;
            fs::hard_link(&existing_path, &next_path)
                .map_err(|error| CapError::from(error).with_path(existing))?;
            Ok(Reply::empty())
        }

        "/chmod" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let mode = parse_mode(request, 0o644);
            #[cfg(unix)]
            {
                let permissions = fs::Permissions::from_mode(mode);
                fs::set_permissions(&target, permissions)
                    .map_err(|error| CapError::from(error).with_path(raw))?;
                Ok(Reply::empty())
            }
            #[cfg(not(unix))]
            {
                let _ = (target, mode);
                Err(CapError::new("ENOSYS", "chmod is only available on unix"))
            }
        }

        "/truncate" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let length = number(request, "length", 0)?.max(0) as u64;
            let file = OpenOptions::new()
                .write(true)
                .create(true)
                .open(&target)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            file.set_len(length)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::empty())
        }

        "/realpath" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let real =
                fs::canonicalize(&target).map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::json(
                200,
                format!("{{\"path\":{}}}", json_string(&real.to_string_lossy())),
            ))
        }

        "/access" => {
            let raw = required_param(request, "path")?;
            let mode = parse_mode(request, 0);
            let (target, _) = workspace.guest_path(raw, true)?;
            // Node 的 `fs.accessSync(p, X_OK)` 语义是"能否访问"，不是"是否存在"；
            // auto 目录选择器靠它找 zenity/kdialog，忽略 mode 会把无 GUI 误判成有 GUI。
            access_path(&target, mode).map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::empty())
        }

        "/symlink" => {
            let raw = required_param(request, "path")?;
            let target = required_param(request, "target")?;
            let (path, _) = workspace.guest_path(raw, false)?;
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(target, &path)
                    .map_err(|error| CapError::from(error).with_path(raw))?;
                Ok(Reply::empty())
            }
            #[cfg(not(unix))]
            {
                let _ = (path, target);
                Err(CapError::new("ENOSYS", "symlink is only available on unix"))
            }
        }

        "/readlink" => {
            let raw = required_param(request, "path")?;
            let (path, _) = workspace.guest_path(raw, false)?;
            let target =
                fs::read_link(&path).map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::json(
                200,
                format!("{{\"target\":{}}}", json_string(&target.to_string_lossy())),
            ))
        }

        "/chown" => {
            let raw = required_param(request, "path")?;
            let uid = number(request, "uid", 0)? as u32;
            let gid = number(request, "gid", 0)? as u32;
            let (path, _) = workspace.guest_path(raw, true)?;
            #[cfg(unix)]
            {
                std::os::unix::fs::chown(&path, Some(uid), Some(gid))
                    .map_err(|error| CapError::from(error).with_path(raw))?;
                Ok(Reply::empty())
            }
            #[cfg(not(unix))]
            {
                let _ = (path, uid, gid);
                Err(CapError::new("ENOSYS", "chown is only available on unix"))
            }
        }

        "/utimes" => {
            let raw = required_param(request, "path")?;
            let atime = number(request, "atime", 0)?;
            let mtime = number(request, "mtime", 0)?;
            let (path, _) = workspace.guest_path(raw, true)?;
            let times = fs::FileTimes::new()
                .set_accessed(UNIX_EPOCH + std::time::Duration::from_secs_f64(atime.max(0) as f64))
                .set_modified(UNIX_EPOCH + std::time::Duration::from_secs_f64(mtime.max(0) as f64));
            let file = OpenOptions::new()
                .read(true)
                .open(&path)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            file.set_times(times)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::empty())
        }

        "/mkdtemp" => {
            let prefix = required_param(request, "prefix")?;
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            for _ in 0..32 {
                let suffix = format!(
                    "{}{:06}",
                    std::time::SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|value| value.subsec_nanos() % 1_000_000)
                        .unwrap_or(0),
                    COUNTER.fetch_add(1, Ordering::Relaxed) % 1_000_000
                );
                let candidate = format!("{prefix}{suffix}");
                let (path, _) = workspace.guest_path(&candidate, true)?;
                let mut builder = fs::DirBuilder::new();
                #[cfg(unix)]
                builder.mode(0o700);
                if builder.create(&path).is_ok() {
                    return Ok(Reply::json(
                        200,
                        format!("{{\"path\":{}}}", json_string(&candidate)),
                    ));
                }
            }
            Err(CapError::new(
                "EEXIST",
                "mkdtemp could not allocate a unique name in 32 attempts",
            ))
        }

        "/copy-file" => {
            let from = required_param(request, "from")?;
            let to = required_param(request, "to")?;
            let (from_path, _) = workspace.guest_path(from, true)?;
            let (to_path, _) = workspace.guest_path(to, true)?;
            fs::copy(&from_path, &to_path)
                .map_err(|error| CapError::from(error).with_path(from))?;
            Ok(Reply::empty())
        }

        "/statfs" => {
            let raw = required_param(request, "path")?;
            let (path, _) = workspace.guest_path(raw, true)?;
            #[cfg(unix)]
            {
                use std::ffi::CString;
                use std::os::unix::ffi::OsStrExt;
                let c_path = CString::new(path.as_os_str().as_bytes())
                    .map_err(|_| CapError::new("EINVAL", "path contains NUL"))?;
                let mut buffer: libc::statvfs = unsafe { std::mem::zeroed() };
                if unsafe { libc::statvfs(c_path.as_ptr(), &mut buffer) } != 0 {
                    return Err(CapError::from(std::io::Error::last_os_error()).with_path(raw));
                }
                let value = format!(
                    "{{\"type\":0,\"bsize\":{},\"blocks\":{},\"bfree\":{},\"bavail\":{},\"files\":{},\"ffree\":{}}}",
                    buffer.f_bsize, buffer.f_blocks, buffer.f_bfree, buffer.f_bavail, buffer.f_files, buffer.f_ffree
                );
                Ok(Reply::json(200, value))
            }
            #[cfg(not(unix))]
            {
                let _ = path;
                Ok(Reply::json(200, "{\"type\":0,\"bsize\":4096,\"blocks\":0,\"bfree\":0,\"bavail\":0,\"files\":0,\"ffree\":0}".to_string()))
            }
        }
        #[cfg(unix)]
        "/fd-chown" => {
            use std::os::unix::io::AsRawFd;
            let fd = number(request, "fd", -1)?;
            let uid = number(request, "uid", 0)? as libc::uid_t;
            let gid = number(request, "gid", 0)? as libc::gid_t;
            let result = fds.with(fd.max(0) as u32, |file| {
                let rc = unsafe { libc::fchown(file.as_raw_fd(), uid, gid) };
                if rc != 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(())) => Ok(Reply::empty()),
            }
        }

        #[cfg(unix)]
        "/fd-futimes" => {
            let fd = number(request, "fd", -1)?;
            let atime = number(request, "atime", 0)?;
            let mtime = number(request, "mtime", 0)?;
            let times = fs::FileTimes::new()
                .set_accessed(UNIX_EPOCH + std::time::Duration::from_secs_f64(atime.max(0) as f64))
                .set_modified(UNIX_EPOCH + std::time::Duration::from_secs_f64(mtime.max(0) as f64));
            let result = fds.with(fd.max(0) as u32, |file| file.set_times(times));
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(())) => Ok(Reply::empty()),
            }
        }
        #[cfg(unix)]
        "/fd-open" => {
            let raw = required_param(request, "path")?;
            let (target, _) = workspace.guest_path(raw, true)?;
            let flags = number(request, "flags", 0)? as i32;
            let mode = parse_mode(request, 0o666);
            let mut options = OpenOptions::new();
            let access = flags & 3;
            // access == 3 不是合法的 O_ACCMODE，但按"读写"处理更宽容（客户端可能拼错常量）。
            options.read(access != 1);
            options.write(access != 0);
            if flags & 64 != 0 {
                options.create(true);
            }
            if flags & 128 != 0 {
                options.create_new(true);
            }
            if flags & 512 != 0 {
                options.truncate(true);
            }
            if flags & 1024 != 0 {
                options.append(true);
            }
            #[cfg(unix)]
            options.mode(mode);
            let file = options
                .open(&target)
                .map_err(|error| CapError::from(error).with_path(raw))?;
            Ok(Reply::json(200, format!("{{\"fd\":{}}}", fds.insert(file))))
        }

        #[cfg(unix)]
        "/fd-close" => {
            let fd = number(request, "fd", -1)?;
            if fd >= 0 {
                fds.take(fd as u32);
            }
            Ok(Reply::empty())
        }

        #[cfg(unix)]
        "/fd-read" => {
            let fd = number(request, "fd", -1)?;
            if fd < 0 {
                return Err(CapError::new("EBADF", "fd is required"));
            }
            let length =
                number(request, "length", 65536)?.clamp(0, MAX_RANGE_BYTES as i64) as usize;
            let position = number(request, "position", -1)?;
            let result = fds.with(fd as u32, |file| {
                let mut buffer = vec![0u8; length];
                let read = if position < 0 {
                    file.read(&mut buffer)
                } else {
                    file.read_at(&mut buffer, position as u64)
                };
                read.map(|count| {
                    buffer.truncate(count);
                    buffer
                })
            });
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(bytes)) => Ok(Reply::bytes(bytes)),
            }
        }

        #[cfg(unix)]
        "/fd-write" => {
            let fd = number(request, "fd", -1)?;
            if fd < 0 {
                return Err(CapError::new("EBADF", "fd is required"));
            }
            let position = number(request, "position", -1)?;
            let result = fds.with(fd as u32, |file| {
                if position < 0 {
                    file.write(&request.body)
                } else {
                    file.write_at(&request.body, position as u64)
                }
            });
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(written)) => {
                    Ok(Reply::json(200, format!("{{\"bytesWritten\":{written}}}")))
                }
            }
        }

        #[cfg(unix)]
        "/fd-fstat" => {
            let fd = number(request, "fd", -1)?;
            let meta = if fd < 0 {
                return Err(CapError::new("EBADF", "fd is required"));
            } else {
                fds.with(fd as u32, |file| file.metadata())
                    .ok_or_else(|| CapError::new("EBADF", "unknown fd"))?
                    .map_err(CapError::from)?
            };
            Ok(Reply::json(200, stat_json(&meta)))
        }

        #[cfg(unix)]
        "/fd-truncate" => {
            let fd = number(request, "fd", -1)?;
            let length = number(request, "length", 0)?.max(0) as u64;
            let result = fds.with(fd as u32, |file| file.set_len(length));
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(())) => Ok(Reply::empty()),
            }
        }

        #[cfg(unix)]
        "/fd-chmod" => {
            let fd = number(request, "fd", -1)?;
            let mode = parse_mode(request, 0o644);
            #[cfg(unix)]
            {
                let result = fds.with(fd as u32, |file| {
                    let permissions = fs::Permissions::from_mode(mode);
                    file.set_permissions(permissions)
                });
                match result {
                    None => Err(CapError::new("EBADF", "unknown fd")),
                    Some(Err(error)) => Err(CapError::from(error)),
                    Some(Ok(())) => Ok(Reply::empty()),
                }
            }
            #[cfg(not(unix))]
            {
                let _ = (fd, mode);
                Err(CapError::new("ENOSYS", "chmod is only available on unix"))
            }
        }

        #[cfg(unix)]
        "/fd-sync" => {
            let fd = number(request, "fd", -1)?;
            let result = fds.with(fd as u32, |file| file.sync_all());
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(())) => Ok(Reply::empty()),
            }
        }

        #[cfg(unix)]
        "/fd-datasync" => {
            let fd = number(request, "fd", -1)?;
            let result = fds.with(fd as u32, |file| file.sync_data());
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(())) => Ok(Reply::empty()),
            }
        }
        #[cfg(unix)]
        "/fd-flock" => {
            use std::os::unix::io::AsRawFd;
            let fd = number(request, "fd", -1)?;
            let op = number(request, "op", 0)? as i32;
            let result = fds.with(fd.max(0) as u32, |file| {
                let rc = unsafe { libc::flock(file.as_raw_fd(), op) };
                if rc != 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
            match result {
                None => Err(CapError::new("EBADF", "unknown fd")),
                Some(Err(error)) => Err(CapError::from(error)),
                Some(Ok(())) => Ok(Reply::empty()),
            }
        }
        #[cfg(not(unix))]
        "/fd-flock" => Err(CapError::new("ENOSYS", "flock is only available on unix")),

        // 进程能力：终端 inspector / process.kill / Ctrl-C 用。直接读 guest 的 procfs、
        // 直接发信号，不经过 workspace 的路径校验（它们操作的本来就不是文件路径）；
        // `proc-dump` 的 stats 档与 `proc-detail` 只依赖文件读取，宿主上也能跑（便于单测）。
        "/proc-dump" => proc_dump(workspace, request),
        "/proc-detail" => proc_detail(workspace, request),

        #[cfg(unix)]
        "/kill" => kill_request(request),
        #[cfg(not(unix))]
        "/kill" => Err(CapError::new("ENOSYS", "kill is only available on unix")),

        _ => Ok(Reply {
            status: 404,
            content_type: "text/plain; charset=utf-8",
            body: b"not found".to_vec(),
            error: false,
        }),
    }
}

/// `/readv` 的错误码表（v1，客户端按同一张表把 code 映射回 errno 名；0 = 成功）。
const READV_ERRORS: [&str; 18] = [
    "OK",
    "ENOENT",
    "EACCES",
    "EEXIST",
    "ENOTDIR",
    "EISDIR",
    "ENOTEMPTY",
    "EINVAL",
    "ELOOP",
    "EXDEV",
    "EPERM",
    "EROFS",
    "ENOSPC",
    "ENAMETOOLONG",
    "ESRCH",
    "EIO",
    "EFBIG",
    "ENOBUFS",
];
/// 单文件超过 8 MiB。
const READV_EFBIG: u8 = 16;
/// 累计 payload 将超过 8 MiB（同步通道窗口）。
const READV_ENOBUFS: u8 = 17;

/// errno 名字 → [`READV_ERRORS`] 的下标（未知统一 EIO，与 `errno_name` 的兜底一致）。
fn readv_error_index(code: &str) -> u8 {
    READV_ERRORS
        .iter()
        .position(|name| *name == code)
        .map(|index| index as u8)
        .unwrap_or(15)
}

fn readv_io_error_index(error: &std::io::Error) -> u8 {
    readv_error_index(errno_name(error.raw_os_error()))
}

/// `openat2(RESOLVE_BENEATH)` 的结果。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
enum Beneath {
    Opened(File),
    /// 这个路径不适合走 openat2（中间软链/绝对软链/内核不支持），退回逐段解析。
    Fallback,
    /// 确定的读失败（ENOENT/EACCES/EISDIR…），直接作为该项错误。
    Failed(u8),
}

/// `/readv` 的路径解析器（一次请求内复用）。
struct ReadvResolver<'a> {
    workspace: &'a Workspace,
    /// 已解析的目录前缀（raw 前缀 → 真实路径），同一目录下的多个文件只解析一次。
    prefixes: HashMap<String, PathBuf>,
    /// workspace root 的目录 fd（openat2 的 dirfd），首次用到时打开。
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    root_fd: Option<File>,
    /// 内核不支持 openat2（ENOSYS）时置 false，整单走兼容路径。
    try_openat2: bool,
}

impl<'a> ReadvResolver<'a> {
    fn new(workspace: &'a Workspace) -> Self {
        Self {
            workspace,
            prefixes: HashMap::new(),
            root_fd: None,
            try_openat2: cfg!(target_os = "linux"),
        }
    }

    /// 打开一项：先试 openat2（一次 syscall 由内核完成逐段解链 + 根边界校验），
    /// 不行再走"前缀缓存 + 逐段 lstat + O_NOFOLLOW"的兼容路径。
    fn open(&mut self, raw: &str) -> Result<File, u8> {
        if self.try_openat2 {
            if let Some(relative) = clean_relative_path(raw) {
                match self.open_beneath(relative) {
                    Beneath::Opened(file) => return Ok(file),
                    Beneath::Failed(code) => return Err(code),
                    Beneath::Fallback => {}
                }
            }
        }
        self.open_with_prefix_cache(raw)
    }

    #[cfg(target_os = "linux")]
    fn open_beneath(&mut self, relative: &str) -> Beneath {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd};

        // `linux/openat2.h` 的 struct open_how（三个 u64）。libc 里那个是 non_exhaustive，
        // 不能直接构造，这里按内核 ABI 自己定义一份。
        #[repr(C)]
        struct OpenHow {
            flags: u64,
            mode: u64,
            resolve: u64,
        }

        if self.root_fd.is_none() {
            // root 是目录，File::open 在 linux 上能打开目录 fd。
            match File::open(&self.workspace.real) {
                Ok(file) => self.root_fd = Some(file),
                Err(_) => {
                    self.try_openat2 = false;
                    return Beneath::Fallback;
                }
            }
        }
        let Some(root_fd) = self.root_fd.as_ref().map(|file| file.as_raw_fd()) else {
            return Beneath::Fallback;
        };
        let Ok(path) = CString::new(relative.as_bytes()) else {
            return Beneath::Fallback;
        };
        let how = OpenHow {
            flags: (libc::O_RDONLY | libc::O_CLOEXEC) as u64,
            mode: 0,
            // BENEATH：解析结果必须落在 root 内（绝对软链 / `..` 逃逸会被拒）；
            // NO_MAGICLINKS：拒绝 /proc 里那些 magic link（与我们 root 边界语义一致）。
            resolve: libc::RESOLVE_BENEATH | libc::RESOLVE_NO_MAGICLINKS,
        };
        let fd = unsafe {
            libc::syscall(
                libc::SYS_openat2,
                root_fd,
                path.as_ptr(),
                &how as *const OpenHow,
                std::mem::size_of::<OpenHow>(),
            )
        };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            return match error.raw_os_error() {
                // 内核太老 / 没编 openat2：置 false，整单走兼容路径。
                Some(libc::ENOSYS) | Some(libc::EINVAL) => {
                    self.try_openat2 = false;
                    Beneath::Fallback
                }
                // 绝对软链、`..` 逃逸、软链层数过多：通用解析能处理（并有同样的根校验）。
                Some(libc::EXDEV) | Some(libc::ELOOP) | Some(libc::ENAMETOOLONG) => {
                    Beneath::Fallback
                }
                _ => Beneath::Failed(readv_io_error_index(&error)),
            };
        }
        Beneath::Opened(unsafe { File::from_raw_fd(fd as i32) })
    }

    #[cfg(not(target_os = "linux"))]
    fn open_beneath(&mut self, _relative: &str) -> Beneath {
        Beneath::Fallback
    }

    /// 兼容路径：父目录（及更长的目录前缀）解析结果按请求缓存，最后一段用 `O_NOFOLLOW`
    /// 打开；最终分量是软链时回退到通用解析（按 `/read` 语义跟随并重新校验根边界）。
    fn open_with_prefix_cache(&mut self, raw: &str) -> Result<File, u8> {
        let Some(relative) = clean_relative_path(raw) else {
            return open_generic(self.workspace, raw);
        };
        let parts: Vec<&str> = relative.split('/').collect();
        let dir_count = parts.len() - 1;
        let mut resolved = self.workspace.real.clone();
        let mut resolved_count = 0usize;
        if dir_count > 0 {
            // 找最长已缓存目录前缀（只查内存，不产生 syscall）。
            let mut key = String::new();
            for (index, part) in parts.iter().take(dir_count).enumerate() {
                if index > 0 {
                    key.push('/');
                }
                key.push_str(part);
                if let Some(path) = self.prefixes.get(&key) {
                    resolved = path.clone();
                    resolved_count = index + 1;
                }
            }
            // 补齐还没解析的目录分量（逐段 lstat 以便发现软链）。
            while resolved_count < dir_count {
                let part = parts[resolved_count];
                let candidate = resolved.join(part);
                match fs::symlink_metadata(&candidate) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        // 中间有软链：交给通用解析（逐段解链 + 根校验），语义与 /read 一致。
                        return open_generic(self.workspace, raw);
                    }
                    Ok(_) => {
                        resolved = candidate;
                        resolved_count += 1;
                        let mut key = String::new();
                        for (index, piece) in parts.iter().take(resolved_count).enumerate() {
                            if index > 0 {
                                key.push('/');
                            }
                            key.push_str(piece);
                        }
                        self.prefixes.insert(key, resolved.clone());
                    }
                    Err(_) => return open_generic(self.workspace, raw),
                }
            }
        }
        let candidate = resolved.join(parts[parts.len() - 1]);
        match open_no_follow(&candidate) {
            Ok(file) => Ok(file),
            Err(error) if is_symlink_loop(&error) => open_generic(self.workspace, raw),
            Err(error) => Err(readv_io_error_index(&error)),
        }
    }
}

/// 只有"干净的绝对路径"才适合走快路径：去掉开头 `/` 后不能有空分量 / `.` / `..`。
/// 其它形状退回通用解析，保证与 `/read` 完全一致的语义。
fn clean_relative_path(raw: &str) -> Option<&str> {
    let relative = raw.strip_prefix('/')?;
    if relative.is_empty()
        || relative
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    Some(relative)
}

/// 通用解析（与 `/read` 同一条路）：逐段解软链 + 根边界校验。
fn open_generic(workspace: &Workspace, raw: &str) -> Result<File, u8> {
    let (target, _) = workspace
        .guest_path(raw, true)
        .map_err(|error| readv_error_index(&error.code))?;
    File::open(&target).map_err(|error| readv_io_error_index(&error))
}

/// `readv`：一次请求批量读文件（模块加载器/预取用）。
///
/// 不用「N 次 `read`」：每次往返 1–3 ms，几十个模块文件就是几十到上百 ms。内容走二进制
/// body 而不是 JSON+base64：base64 体积 +33%，两端还要 `btoa`/`atob`。
///
/// 请求体（JSON）：`{"paths":["/a","/b",...]}`，1..=1024 项，顺序即响应顺序。
///
/// 响应体格式 **v1**（content-type `application/octet-stream`）：
///
/// ```text
/// u8  version = 1
/// u16 count                       (little-endian)
/// count × [u32 length][u8 code]   (little-endian；失败项 length=0)
/// payload                         (成功项内容按 items 顺序首尾相接)
/// ```
///
/// `code` 是错误码表的下标（0=成功，其余见 [`READV_ERRORS`]）：1 ENOENT、2 EACCES、
/// 5 EISDIR、7 EINVAL、8 ELOOP、10 EPERM、16 EFBIG（单文件 >8 MiB）、
/// 17 ENOBUFS（累计 payload 将 >8 MiB，同步通道窗口）—— 16/17 应回退 `read-range`。
/// 请求体非法（坏 JSON / 缺 paths / 非字符串 / 空数组 / >1024 项）→ 整单 EINVAL。
fn readv(workspace: &Workspace, request: &Request) -> Result<Reply, CapError> {
    let body = json::parse(&request.body).map_err(|error| {
        CapError::new(
            "EINVAL",
            format!("readv request body is not valid JSON: {error}"),
        )
    })?;
    let entries = body
        .get("paths")
        .and_then(|value| value.as_array())
        .ok_or_else(|| CapError::new("EINVAL", "readv request body is missing the paths array"))?;
    if entries.is_empty() {
        return Err(CapError::new("EINVAL", "readv paths must not be empty"));
    }
    if entries.len() > MAX_READV_PATHS {
        return Err(CapError::new(
            "EINVAL",
            format!(
                "readv accepts at most {MAX_READV_PATHS} paths, got {}",
                entries.len()
            ),
        ));
    }
    let mut paths: Vec<&str> = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(raw) = entry.as_str() else {
            return Err(CapError::new("EINVAL", "readv paths must be strings"));
        };
        paths.push(raw);
    }

    let mut payload: Vec<u8> = Vec::new();
    let mut records: Vec<(u32, u8)> = Vec::with_capacity(paths.len());
    // 复用的读缓冲：小文件通常一次 read 就够。
    let mut scratch = vec![0u8; 64 * 1024];
    let mut resolver = ReadvResolver::new(workspace);
    for raw in &paths {
        let record = match resolver.open(raw) {
            Ok(mut file) => match readv_read_file(&mut file, &mut payload, &mut scratch) {
                Ok(length) => (u32::try_from(length).unwrap_or(u32::MAX), 0u8),
                Err(code) => (0, code),
            },
            Err(code) => (0, code),
        };
        records.push(record);
    }

    let count = u16::try_from(records.len()).unwrap_or(u16::MAX);
    let mut body = Vec::with_capacity(3 + records.len() * 5 + payload.len());
    body.push(1); // version
    body.extend_from_slice(&count.to_le_bytes());
    for (length, code) in &records {
        body.extend_from_slice(&length.to_le_bytes());
        body.push(*code);
    }
    body.extend_from_slice(&payload);
    Ok(Reply::bytes(body))
}

/// 把一项文件内容追加到 payload；失败时回滚已追加的部分，返回错误码。
///
/// 单文件 8 MiB 上限（`EFBIG`）与整单 8 MiB 预算（`ENOBUFS`）都在这里收口。
fn readv_read_file(
    file: &mut File,
    payload: &mut Vec<u8>,
    scratch: &mut [u8],
) -> Result<usize, u8> {
    let start = payload.len();
    loop {
        let read = match file.read(scratch) {
            Ok(read) => read,
            Err(error) => {
                payload.truncate(start);
                return Err(readv_io_error_index(&error));
            }
        };
        if read == 0 {
            break;
        }
        if payload.len() - start + read > MAX_RANGE_BYTES {
            payload.truncate(start);
            return Err(READV_EFBIG);
        }
        if payload.len() + read > MAX_RANGE_BYTES {
            payload.truncate(start);
            return Err(READV_ENOBUFS);
        }
        payload.extend_from_slice(&scratch[..read]);
        if read < scratch.len() {
            break;
        }
    }
    Ok(payload.len() - start)
}

/// 打开文件但不跟随最终软链（`O_NOFOLLOW`）。非 unix 宿主没有这个标志，退化为普通 open
/// —— 这条分支只服务宿主单测，capd 生产只跑 linux。
fn open_no_follow(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW);
    options.open(path)
}

/// `ELOOP` 表示最终分量是软链（`O_NOFOLLOW` 拒绝跟随），要回退到通用解析。
fn is_symlink_loop(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

/// `/statv`：一次往返批量 stat。
///
/// 请求体：`{"paths":["/a","/b"],"follow":true}`；响应：
/// `{"items":[{"path":"/a","stat":{...}|null,"error":"ENOENT"|null}, ...]}`。
/// 顺序与请求一致，单条失败只填 `error`（capd 侧读不到一个路径不该让整批失败）。
fn statv(workspace: &Workspace, request: &Request) -> Result<Reply, CapError> {
    let body = json::parse(&request.body).map_err(|error| {
        CapError::new(
            "EINVAL",
            format!("statv request body is not valid JSON: {error}"),
        )
    })?;
    let paths = body
        .get("paths")
        .and_then(|value| value.as_array())
        .ok_or_else(|| CapError::new("EINVAL", "statv request body is missing the paths array"))?;
    let follow = match body.get("follow") {
        None => true,
        Some(value) => value
            .as_bool()
            .ok_or_else(|| CapError::new("EINVAL", "statv follow must be a boolean"))?,
    };

    let mut out = String::with_capacity(48 + paths.len() * 256);
    out.push_str("{\"items\":[");
    for (index, entry) in paths.iter().enumerate() {
        let raw = entry
            .as_str()
            .ok_or_else(|| CapError::new("EINVAL", "statv paths must be strings"))?;
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"path\":");
        out.push_str(&json_string(raw));
        // 路径校验失败（越界/坏路径）与 stat 失败都只影响这一项，错误码用 Node 风格的
        // errno 名字（与 `/stat` 的错误体里 `code` 一致）。
        match workspace.guest_path(raw, follow) {
            Ok((target, _)) => {
                let meta = if follow {
                    fs::metadata(&target)
                } else {
                    fs::symlink_metadata(&target)
                };
                match meta {
                    Ok(meta) => {
                        out.push_str(",\"stat\":");
                        out.push_str(&stat_json(&meta));
                        out.push_str(",\"error\":null");
                    }
                    Err(error) => {
                        out.push_str(",\"stat\":null,\"error\":");
                        out.push_str(&json_string(errno_name(error.raw_os_error())));
                    }
                }
            }
            Err(error) => {
                out.push_str(",\"stat\":null,\"error\":");
                out.push_str(&json_string(&error.code));
            }
        }
        out.push('}');
    }
    out.push_str("]}");
    Ok(Reply::json(200, out))
}

/// Linux 标准信号编号（0 是 `kill(2)` 的 liveness check，不投递信号）。
///
/// 不直接用 `libc::SIG*`：capd 只跑 linux，写死数字让这段逻辑在宿主（Windows）上也能
/// 单测；aarch64/x86 的标准信号编号是一致的（1–31）。
fn parse_signal(raw: &str) -> Result<i32, CapError> {
    let trimmed = raw.trim();
    // Node 的 `process.kill(pid, signal)` 既接受 `"SIGINT"`，也接受 `"int"` 和数字；
    // 数字 0 表示"只检查进程/进程组是否存在"，必须原样透传给 `kill(2)`。
    if let Ok(number) = trimmed.parse::<i32>() {
        if (0..=64).contains(&number) {
            return Ok(number);
        }
        return Err(CapError::new(
            "EINVAL",
            format!("unsupported signal: {raw}"),
        ));
    }
    let upper = trimmed.to_ascii_uppercase();
    let name = upper.strip_prefix("SIG").unwrap_or(&upper);
    let signal = match name {
        "HUP" => 1,
        "INT" => 2,
        "QUIT" => 3,
        "ILL" => 4,
        "TRAP" => 5,
        "ABRT" | "IOT" => 6,
        "BUS" => 7,
        "FPE" => 8,
        "KILL" => 9,
        "USR1" => 10,
        "SEGV" => 11,
        "USR2" => 12,
        "PIPE" => 13,
        "ALRM" => 14,
        "TERM" => 15,
        "STKFLT" => 16,
        "CHLD" | "CLD" => 17,
        "CONT" => 18,
        "STOP" => 19,
        "TSTP" => 20,
        "TTIN" => 21,
        "TTOU" => 22,
        "URG" => 23,
        "XCPU" => 24,
        "XFSZ" => 25,
        "VTALRM" => 26,
        "PROF" => 27,
        "WINCH" => 28,
        "IO" | "POLL" => 29,
        "PWR" => 30,
        "SYS" => 31,
        _ => {
            return Err(CapError::new(
                "EINVAL",
                format!("unsupported signal: {raw}"),
            ))
        }
    };
    Ok(signal)
}

/// `/kill?pid=<pid>&signal=<SIGTERM|0>`：`kill(2)` 的薄封装。
///
/// `pid` 可以是负数（进程组）：Node 的 `process.kill(-pid, sig)` 与 Ctrl-C 都靠它。
/// `signal=0` 是 Node `process.kill(pid, 0)` 的 liveness check：不投递信号，进程存在
/// 返回 `{"ok":true}`、不存在返回 `ESRCH`（僵尸进程按 `kill(2)` 语义仍算存在）。
/// 成功返回 `{"ok":true}`；失败返回真实 errno（ESRCH / EPERM / EINVAL）。
#[cfg(unix)]
fn kill_request(request: &Request) -> Result<Reply, CapError> {
    let raw_pid = required_param(request, "pid")?;
    let pid = raw_pid
        .parse::<i64>()
        .map_err(|_| CapError::new("EINVAL", format!("kill pid must be an integer: {raw_pid}")))?;
    // pid 0 在 `kill(2)` 里表示"我所在的进程组"。capd 自己就是这条链的最底层，
    // 放过去只会把 capd（和 boot.sh）一起打死，而那不是调用者想要的进程组 —— 拒绝。
    if pid == 0 {
        return Err(CapError::new(
            "EINVAL",
            "kill does not accept pid 0: it would signal capd's own process group",
        ));
    }
    let pid = i32::try_from(pid)
        .map_err(|_| CapError::new("EINVAL", format!("kill pid out of range: {raw_pid}")))?;
    let signal = parse_signal(param(request, "signal").unwrap_or("SIGTERM"))?;
    let rc = unsafe { libc::kill(pid, signal) };
    if rc != 0 {
        return Err(CapError::from(std::io::Error::last_os_error()));
    }
    Ok(Reply::json(200, String::from("{\"ok\":true}")))
}

/// `/proc-dump?level=stats|full`：进程表快照（终端 inspector 用）。
///
/// 拆档的原因：full 每进程要 read stat + readlink fd/0 + lstat + 读 task 目录与每个线程
/// 的 syscall，inspector 每 50 ms 刷一轮会超预算。所以：
///
///   - `level=stats`（**缺省**）：只读 `/proc/<pid>/stat`（open+read+close，复用 buffer），
///     返回 `{"pids":[...],"stats":{"<pid>":"<原样 stat 文本>"}}` —— 统计字段全在这里；
///   - `level=full`（显式）：`stat` + `fd0` + `threads` 全量，诊断用。
///
/// 少数进程的 fd0/线程信息走 `proc-detail?pids=...`，不要为了两个终端进程全量扫。
/// 单个文件读不到（进程刚退出、权限不足）stats 档跳过、full 档给 `null`，绝不整单失败。
fn proc_dump(workspace: &Workspace, request: &Request) -> Result<Reply, CapError> {
    let level = param(request, "level").unwrap_or("stats");
    let proc_root = workspace.root().join("proc");
    let pids = proc_pids(&proc_root)?;
    match level {
        "stats" => Ok(Reply::json(200, proc_stats_json(&proc_root, &pids))),
        "full" => {
            #[cfg(unix)]
            return Ok(Reply::json(200, proc_full_json(&proc_root, &pids)));
            #[cfg(not(unix))]
            return Err(CapError::new(
                "ENOSYS",
                "proc-dump level=full is only available on unix",
            ));
        }
        other => Err(CapError::new(
            "EINVAL",
            format!("proc-dump level must be stats or full: {other}"),
        )),
    }
}

/// 扫 `/proc` 下的数字目录，升序返回 pid。
fn proc_pids(proc_root: &Path) -> Result<Vec<i32>, CapError> {
    let mut pids: Vec<i32> = Vec::new();
    let entries =
        fs::read_dir(proc_root).map_err(|error| CapError::from(error).with_path("/proc"))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(pid) = name.to_str().and_then(|name| name.parse::<i32>().ok()) {
            if pid > 0 {
                pids.push(pid);
            }
        }
    }
    pids.sort_unstable();
    Ok(pids)
}

/// procfs 小文件读法：`/proc` 的 `size` 报 0，`read_to_string` 为了等 EOF 会多一次 read；
/// VM 里每次 syscall 都是实打实的成本，所以只 read 一次、复用 buffer。
/// 超过 buffer 的极端情况（正常 `/proc/<pid>/stat`、`syscall` 都远小于 4 KiB）回退到完整读。
fn read_proc_small(path: &str, buffer: &mut [u8]) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let read = file.read(buffer).ok()?;
    if read == buffer.len() {
        let mut text = String::with_capacity(buffer.len() * 2);
        text.push_str(std::str::from_utf8(&buffer[..read]).ok()?);
        file.read_to_string(&mut text).ok()?;
        return Some(text);
    }
    Some(String::from_utf8_lossy(&buffer[..read]).into_owned())
}

/// 读 procfs 小文件到复用 buffer，只做一次 read，返回有效字节数。
///
/// 与 `read_proc_small` 的区别：不建 String —— `/proc-dump?level=stats` 的热路径直接把
/// buffer 里的字节转义进输出。8 KiB 还装不下的 `/proc` 小文件不存在（stat 约 300 B、
/// syscall 一行），真遇到就按"读不到"跳过。
fn read_proc_into(path: &str, buffer: &mut [u8]) -> Option<usize> {
    let mut file = File::open(path).ok()?;
    let read = file.read(buffer).ok()?;
    if read == 0 || read == buffer.len() {
        return None;
    }
    Some(read)
}

/// `level=stats`：只读每个 pid 的 `/proc/<pid>/stat`（每进程 3 次 syscall）。
fn proc_stats_json(proc_root: &Path, pids: &[i32]) -> String {
    // 57 进程 × (stat 约 300 B + pid 键) ≈ 20 KiB，一次留够避免扩容。
    let mut out = String::with_capacity(64 + pids.len() * 384);
    out.push_str("{\"pids\":[");
    for (index, pid) in pids.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&pid.to_string());
    }
    out.push_str("],\"stats\":{");
    let root = proc_root.to_string_lossy();
    let mut path = String::with_capacity(root.len() + 24);
    let mut buffer = [0u8; 4096];
    let mut first = true;
    for pid in pids {
        path.clear();
        path.push_str(&root);
        path.push('/');
        path.push_str(&pid.to_string());
        path.push_str("/stat");
        let Some(read) = read_proc_into(&path, &mut buffer) else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(&buffer[..read]) else {
            continue;
        };
        if !first {
            out.push(',');
        }
        first = false;
        out.push('"');
        out.push_str(&pid.to_string());
        out.push_str("\":");
        push_json_str(&mut out, text);
    }
    out.push_str("}}");
    out
}

/// `level=full`：`stat` + `fd0` + `threads` 全量，逐 pid 读 procfs。
#[cfg(unix)]
fn proc_full_json(proc_root: &Path, pids: &[i32]) -> String {
    let mut out = String::with_capacity(64 + pids.len() * 512);
    out.push_str("{\"pids\":[");
    for (index, pid) in pids.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&pid.to_string());
    }
    out.push_str("],\"procs\":{");
    let root = proc_root.to_string_lossy().into_owned();
    let mut path = String::with_capacity(root.len() + 32);
    let mut buffer = [0u8; 4096];
    for (index, pid) in pids.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&json_string(&pid.to_string()));
        out.push_str(":{\"stat\":");
        path.clear();
        path.push_str(&root);
        path.push('/');
        path.push_str(&pid.to_string());
        let base_len = path.len();
        path.push_str("/stat");
        match read_proc_small(&path, &mut buffer) {
            Some(text) => out.push_str(&json_string(&text)),
            None => out.push_str("null"),
        }
        out.push_str(",\"fd0\":");
        path.truncate(base_len);
        path.push_str("/fd/0");
        write_fd0_json(&mut out, &path);
        out.push_str(",\"threads\":{");
        path.truncate(base_len);
        path.push_str("/task");
        write_threads_json(&mut out, &path, &mut buffer);
        out.push_str("}}");
    }
    out.push_str("}}");
    out
}

/// `/proc-detail?pids=101,102,...`（逗号分隔，最多 64 个）：只读指定进程的 fd0 与线程。
///
/// 第一屏/轮询用 `level=stats`；用户真正看某个终端 pane 时才查这几项，避免全量扫。
fn proc_detail(workspace: &Workspace, request: &Request) -> Result<Reply, CapError> {
    let raw = required_param(request, "pids")?;
    let mut pids: Vec<i32> = Vec::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pid = trimmed.parse::<i32>().map_err(|_| {
            CapError::new(
                "EINVAL",
                format!("proc-detail pids contains a non-integer: {trimmed}"),
            )
        })?;
        if pid <= 0 {
            return Err(CapError::new(
                "EINVAL",
                format!("proc-detail pid must be a positive integer: {pid}"),
            ));
        }
        if !pids.contains(&pid) {
            pids.push(pid);
        }
    }
    if pids.is_empty() {
        return Err(CapError::new(
            "EINVAL",
            "proc-detail requires the pids parameter",
        ));
    }
    if pids.len() > 64 {
        return Err(CapError::new(
            "EINVAL",
            format!("proc-detail accepts at most 64 pids, got {}", pids.len()),
        ));
    }

    let proc_root = workspace.root().join("proc").to_string_lossy().into_owned();
    let mut out = String::with_capacity(48 + pids.len() * 256);
    out.push_str("{\"procs\":{");
    let mut base = String::with_capacity(proc_root.len() + 24);
    let mut buffer = [0u8; 4096];
    for (index, pid) in pids.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push('"');
        out.push_str(&pid.to_string());
        out.push_str("\":{\"fd0\":");
        base.clear();
        base.push_str(&proc_root);
        base.push('/');
        base.push_str(&pid.to_string());
        let base_len = base.len();
        base.push_str("/fd/0");
        write_fd0_json(&mut out, &base);
        out.push_str(",\"threads\":{");
        base.truncate(base_len);
        base.push_str("/task");
        write_threads_json(&mut out, &base, &mut buffer);
        out.push_str("}}");
    }
    out.push_str("}}");
    Ok(Reply::json(200, out))
}

/// 写 `threads` 映射：tid → 原样 `syscall` 文本（读不到给 `null`），按 tid 升序。
fn write_threads_json(out: &mut String, task_dir: &str, buffer: &mut [u8]) {
    let mut threads: Vec<(i32, Option<String>)> = Vec::new();
    if let Ok(entries) = fs::read_dir(task_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(tid) = name.to_str().and_then(|name| name.parse::<i32>().ok()) else {
                continue;
            };
            let syscall_path = format!("{task_dir}/{tid}/syscall");
            threads.push((tid, read_proc_small(&syscall_path, buffer)));
        }
    }
    // 线程按 tid 排序：输出稳定，探针/回归对比不用处理 read_dir 的任意顺序。
    threads.sort_unstable_by_key(|(tid, _)| *tid);
    for (index, (tid, syscall)) in threads.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push('"');
        out.push_str(&tid.to_string());
        out.push_str("\":");
        match syscall {
            Some(text) => out.push_str(&json_string(text)),
            None => out.push_str("null"),
        }
    }
}

/// 写 `fd0`：`/proc/<pid>/fd/0` 的软链目标 + 目标的字符设备信息。
///
/// 终端判断要的是 `rdev` 与 `isChar`：pty 的 fd 指向 `/dev/pts/N`（字符设备），
/// 管道/套接字则是 `pipe:[N]` / `socket:[N]`（`symlink_metadata` 会 ENOENT，按非字符处理）。
/// 软链本身都读不到（进程已退出）才给 `null`；非 unix 宿主没有字符设备语义，恒为 `null`。
fn write_fd0_json(out: &mut String, link_path: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        let link = match fs::read_link(link_path) {
            Ok(link) => link,
            Err(_) => {
                out.push_str("null");
                return;
            }
        };
        let (is_char, rdev) = match fs::symlink_metadata(&link) {
            Ok(meta) => (meta.file_type().is_char_device(), meta.rdev()),
            Err(_) => (false, 0),
        };
        out.push_str("{\"link\":");
        out.push_str(&json_string(&link.to_string_lossy()));
        out.push_str(&format!(",\"isChar\":{is_char},\"rdev\":{rdev}}}"));
        return;
    }
    #[cfg(not(unix))]
    {
        let _ = link_path;
        out.push_str("null");
    }
}

#[cfg(unix)]
fn stat_json(meta: &fs::Metadata) -> String {
    let file_type = meta.file_type();
    let ns = |secs: i64, nsecs: i64| secs.saturating_mul(1_000_000_000).saturating_add(nsecs);
    let ms = |secs: i64, nsecs: i64| secs.saturating_mul(1000).saturating_add(nsecs / 1_000_000);
    format!(
        concat!(
            "{{",
            "\"size\":\"{size}\",\"mode\":\"{mode}\",\"dev\":\"{dev}\",\"rdev\":\"{rdev}\",",
            "\"ino\":\"{ino}\",\"nlink\":\"{nlink}\",\"uid\":\"{uid}\",\"gid\":\"{gid}\",",
            "\"mtimeMs\":\"{mtime_ms}\",\"mtimeNs\":\"{mtime_ns}\",",
            "\"ctimeMs\":\"{ctime_ms}\",\"ctimeNs\":\"{ctime_ns}\",",
            "\"atimeMs\":\"{atime_ms}\",\"atimeNs\":\"{atime_ns}\",",
            "\"birthtimeMs\":\"0\",\"birthtimeNs\":\"0\",",
            "\"file\":{file},\"directory\":{directory},\"symlink\":{symlink},",
            "\"fifo\":{fifo},\"socket\":{socket},\"block\":{block},\"character\":{character}",
            "}}"
        ),
        size = meta.size(),
        mode = meta.mode(),
        dev = meta.dev(),
        // rdev 是"设备号"：只有块设备/字符设备有意义，`/proc/<pid>/fd/0` 的终端判断靠它。
        rdev = meta.rdev(),
        ino = meta.ino(),
        nlink = meta.nlink(),
        uid = meta.uid(),
        gid = meta.gid(),
        mtime_ms = ms(meta.mtime(), meta.mtime_nsec()),
        mtime_ns = ns(meta.mtime(), meta.mtime_nsec()),
        ctime_ms = ms(meta.ctime(), meta.ctime_nsec()),
        ctime_ns = ns(meta.ctime(), meta.ctime_nsec()),
        atime_ms = ms(meta.atime(), meta.atime_nsec()),
        atime_ns = ns(meta.atime(), meta.atime_nsec()),
        file = file_type.is_file(),
        directory = file_type.is_dir(),
        symlink = file_type.is_symlink(),
        fifo = file_type.is_fifo(),
        socket = file_type.is_socket(),
        block = file_type.is_block_device(),
        character = file_type.is_char_device(),
    )
}

#[cfg(not(unix))]
fn stat_json(meta: &fs::Metadata) -> String {
    format!(
        "{{\"size\":\"{}\",\"mode\":\"0\",\"dev\":\"0\",\"rdev\":\"0\",\"ino\":\"0\",\"nlink\":\"1\",\"uid\":\"0\",\"gid\":\"0\",\"mtimeMs\":\"0\",\"mtimeNs\":\"0\",\"ctimeMs\":\"0\",\"ctimeNs\":\"0\",\"atimeMs\":\"0\",\"atimeNs\":\"0\",\"birthtimeMs\":\"0\",\"birthtimeNs\":\"0\",\"file\":{},\"directory\":{},\"symlink\":{},\"fifo\":false,\"socket\":false,\"block\":false,\"character\":false}}",
        meta.len(),
        meta.is_file(),
        meta.is_dir(),
        meta.file_type().is_symlink()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 建一个隔离的 workspace 目录；用 `Drop` 之外的方式清理（测试失败时也留着无妨）。
    fn temp_workspace(label: &str) -> (Workspace, PathBuf) {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "capd-test-{}-{}-{}",
            std::process::id(),
            label,
            unique
        ));
        let _ = fs::remove_dir_all(&dir);
        let root = dir.to_string_lossy().into_owned();
        let workspace = Workspace::new(&root).expect("create the test workspace");
        (workspace, dir)
    }

    fn make_request(method: &str, path: &str, body: &[u8]) -> Request {
        Request {
            method: method.to_string(),
            path: path.to_string(),
            query: Vec::new(),
            body: body.to_vec(),
            keep_alive: true,
        }
    }

    fn with_query(mut request: Request, pairs: &[(&str, &str)]) -> Request {
        for (key, value) in pairs {
            request.query.push((key.to_string(), value.to_string()));
        }
        request
    }

    /// 解析 `/readv` 的 v1 二进制响应：返回 ([(length, code)], payload)。
    fn parse_readv(body: &[u8]) -> (Vec<(u32, u8)>, &[u8]) {
        assert!(body.len() >= 3, "readv response is too short");
        assert_eq!(body[0], 1, "readv version must be 1");
        let count = u16::from_le_bytes([body[1], body[2]]) as usize;
        let header_len = 3 + count * 5;
        assert!(body.len() >= header_len, "readv header out of bounds");
        let mut records = Vec::with_capacity(count);
        for index in 0..count {
            let at = 3 + index * 5;
            let length = u32::from_le_bytes([body[at], body[at + 1], body[at + 2], body[at + 3]]);
            records.push((length, body[at + 4]));
        }
        (records, &body[header_len..])
    }

    #[test]
    fn normalize_resolves_dot_segments() {
        let root = Path::new("/workspace");
        assert_eq!(normalize(root, "a/./b"), PathBuf::from("/workspace/a/b"));
        assert_eq!(normalize(root, "a/../b"), PathBuf::from("/workspace/b"));
        assert_eq!(normalize(root, "/etc/passwd"), PathBuf::from("/etc/passwd"));
    }

    #[test]
    fn json_string_escapes_control_characters() {
        assert_eq!(json_string("a\"b\\c\n"), "\"a\\\"b\\\\c\\n\"");
    }

    /// `/statv`：批量、保序、单项失败不整单失败。
    ///
    /// 用相对路径是因为宿主 Windows 上 `/x` 会被当成"当前盘根"，只有 guest（root 为 `/`）
    /// 里绝对路径才落进 workspace；生产请求全是 guest 绝对路径。
    #[test]
    fn statv_batches_paths_and_keeps_order() {
        let (workspace, dir) = temp_workspace("statv");
        fs::write(dir.join("a.txt"), b"hello").unwrap();
        let fds = FdTable::new();
        let body = br#"{"paths":["a.txt","missing.txt","a.txt"],"follow":true}"#;
        let reply = handle(&workspace, &fds, &make_request("POST", "/statv", body));
        assert_eq!(reply.status, 200);
        let value = crate::json::parse(&reply.body).unwrap();
        let items = value.get("items").unwrap().as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].get("path").unwrap().as_str(), Some("a.txt"));
        let stat = items[0].get("stat").unwrap();
        assert_eq!(stat.get("size").unwrap().as_str(), Some("5"));
        // 与 /stat 同一套字段：设备号/uid/gid 都在。
        for field in ["dev", "rdev", "uid", "gid", "mode", "ino", "mtimeMs"] {
            assert!(
                stat.get(field).is_some(),
                "statv stat is missing field {field}"
            );
        }
        assert_eq!(items[1].get("stat").unwrap(), &crate::json::Value::Null);
        assert_eq!(items[1].get("error").unwrap().as_str(), Some("ENOENT"));
        assert_eq!(items[2].get("path").unwrap().as_str(), Some("a.txt"));
    }

    #[test]
    fn statv_rejects_bad_bodies() {
        let (workspace, _dir) = temp_workspace("statv-bad");
        let fds = FdTable::new();
        let bodies: [&[u8]; 5] = [
            b"not json",
            br#"{"paths":"a"}"#,
            br#"{"paths":[1]}"#,
            br#"{"follow":true}"#,
            br#"{"paths":["a"],"follow":"yes"}"#,
        ];
        for body in bodies {
            let reply = handle(&workspace, &fds, &make_request("POST", "/statv", body));
            assert_ne!(
                reply.status,
                200,
                "request body {:?} should be rejected",
                String::from_utf8_lossy(body)
            );
            let value = crate::json::parse(&reply.body).unwrap();
            assert_eq!(value.get("code").unwrap().as_str(), Some("EINVAL"));
        }
    }

    /// `/stat`、`/lstat`、`/fd-fstat` 共用 `stat_json`：必须带 `dev`/`rdev`/uid/gid。
    #[test]
    fn stat_json_has_device_fields() {
        let (workspace, dir) = temp_workspace("stat-fields");
        fs::write(dir.join("f"), b"x").unwrap();
        let fds = FdTable::new();
        let mut request = make_request("GET", "/stat", &[]);
        request.query.push(("path".to_string(), "f".to_string()));
        let reply = handle(&workspace, &fds, &request);
        assert_eq!(reply.status, 200);
        let value = crate::json::parse(&reply.body).unwrap();
        for field in [
            "dev", "rdev", "uid", "gid", "mode", "size", "ino", "nlink", "mtimeMs",
        ] {
            assert!(value.get(field).is_some(), "stat is missing field {field}");
        }
    }

    #[test]
    fn parses_signal_names_and_numbers() {
        assert_eq!(parse_signal("SIGINT").unwrap(), 2);
        assert_eq!(parse_signal("int").unwrap(), 2);
        assert_eq!(parse_signal("sigterm").unwrap(), 15);
        assert_eq!(parse_signal("9").unwrap(), 9);
        assert_eq!(parse_signal("KILL").unwrap(), 9);
        assert_eq!(parse_signal(" chld ").unwrap(), 17);
        // signal 0 是 liveness check（不投递信号），必须透传。
        assert_eq!(parse_signal("0").unwrap(), 0);
        assert!(parse_signal("SIGFOO").is_err());
        assert!(parse_signal("-2").is_err());
        assert!(parse_signal("65").is_err());
    }

    /// `/kill` 的参数校验在宿主上也能测（真正的 `kill(2)` 在 guest 探针里验证）。
    #[test]
    fn kill_rejects_unsafe_or_invalid_pids() {
        let (workspace, _dir) = temp_workspace("kill-args");
        let fds = FdTable::new();
        let cases: [&str; 4] = ["", "pid=0&signal=SIGTERM", "pid=abc", "pid=1&signal=NOPE"];
        for query in cases {
            let mut request = make_request("POST", "/kill", &[]);
            for pair in query.split('&').filter(|pair| !pair.is_empty()) {
                let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                request.query.push((key.to_string(), value.to_string()));
            }
            let reply = handle(&workspace, &fds, &request);
            #[cfg(unix)]
            assert_ne!(reply.status, 200, "arguments {query:?} should be rejected");
            // 非 unix 宿主直接 ENOSYS，同样不是 200。
            #[cfg(not(unix))]
            {
                let _ = &reply;
                assert_ne!(reply.status, 200);
            }
        }
    }

    /// 真实 `/proc` 的形状由 guest 探针验证；这里用一棵假 procfs 覆盖"读不到给 null"。
    #[cfg(unix)]
    #[test]
    fn proc_dump_handles_missing_files_as_null() {
        let (workspace, _dir) = temp_workspace("proc-dump");
        let pid_dir = workspace.root().join("proc").join("123");
        fs::create_dir_all(pid_dir.join("task").join("123")).unwrap();
        fs::create_dir_all(pid_dir.join("fd")).unwrap();
        fs::write(pid_dir.join("stat"), "123 (fake) S 1 123 123 0 -1 0\n").unwrap();
        std::os::unix::fs::symlink("/dev/null", pid_dir.join("fd").join("0")).unwrap();
        fs::write(
            pid_dir.join("task").join("123").join("syscall"),
            "running\n",
        )
        .unwrap();
        // 没有 fd/0 的进程：该项必须是 null，而不是让整个响应失败。
        fs::create_dir_all(workspace.root().join("proc").join("456")).unwrap();
        let fds = FdTable::new();
        let request = with_query(make_request("GET", "/proc-dump", &[]), &[("level", "full")]);
        let reply = handle(&workspace, &fds, &request);
        assert_eq!(reply.status, 200);
        let value = crate::json::parse(&reply.body).unwrap();
        let pids = value.get("pids").unwrap().as_array().unwrap();
        assert_eq!(pids.len(), 2);
        assert_eq!(pids[0], crate::json::Value::Number(123.0));
        let procs = value.get("procs").unwrap();
        let first = procs.get("123").unwrap();
        assert_eq!(
            first.get("stat").unwrap().as_str(),
            Some("123 (fake) S 1 123 123 0 -1 0\n")
        );
        let fd0 = first.get("fd0").unwrap();
        assert_eq!(fd0.get("link").unwrap().as_str(), Some("/dev/null"));
        assert_eq!(fd0.get("isChar").unwrap().as_bool(), Some(true));
        assert!(matches!(
            fd0.get("rdev"),
            Some(crate::json::Value::Number(_))
        ));
        let threads = first.get("threads").unwrap();
        assert_eq!(threads.get("123").unwrap().as_str(), Some("running\n"));
        let second = procs.get("456").unwrap();
        assert_eq!(second.get("stat"), Some(&crate::json::Value::Null));
        assert_eq!(second.get("fd0"), Some(&crate::json::Value::Null));
        assert_eq!(second.get("threads").unwrap().as_array(), None);
        assert_eq!(
            second.get("threads").unwrap(),
            &crate::json::Value::Object(Vec::new())
        );
    }

    /// `level=stats`：只读 `/proc/<pid>/stat`，不输出 `procs`（不碰 fd0/task/syscall）。
    #[test]
    fn proc_dump_stats_level_reads_only_stat() {
        let (workspace, _dir) = temp_workspace("proc-stats");
        let root = workspace.root().join("proc");
        fs::create_dir_all(root.join("101")).unwrap();
        fs::write(
            root.join("101").join("stat"),
            "101 (alpha) S 1 101 101 0 -1 0\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("202")).unwrap();
        fs::write(
            root.join("202").join("stat"),
            "202 (beta) R 1 202 202 0 -1 0\n",
        )
        .unwrap();
        // 没有 stat 的目录：仍算一个 pid（目录存在），但 stats 里没有它的条目（跳过）。
        fs::create_dir_all(root.join("303")).unwrap();
        // 非数字目录（/proc/self、/proc/sys 之类）：不算 pid。
        fs::create_dir_all(root.join("self")).unwrap();
        let fds = FdTable::new();
        let request = with_query(
            make_request("GET", "/proc-dump", &[]),
            &[("level", "stats")],
        );
        let reply = handle(&workspace, &fds, &request);
        assert_eq!(reply.status, 200);
        let value = crate::json::parse(&reply.body).unwrap();
        let pids = value.get("pids").unwrap().as_array().unwrap();
        assert_eq!(pids.len(), 3);
        assert_eq!(pids[0], crate::json::Value::Number(101.0));
        assert_eq!(pids[1], crate::json::Value::Number(202.0));
        assert_eq!(pids[2], crate::json::Value::Number(303.0));
        let stats = value.get("stats").unwrap();
        assert_eq!(
            stats.get("101").unwrap().as_str(),
            Some("101 (alpha) S 1 101 101 0 -1 0\n")
        );
        assert_eq!(
            stats.get("202").unwrap().as_str(),
            Some("202 (beta) R 1 202 202 0 -1 0\n")
        );
        assert_eq!(stats.get("303"), None);
        assert_eq!(value.get("procs"), None);
    }

    #[test]
    fn proc_dump_rejects_unknown_level() {
        let (workspace, _dir) = temp_workspace("proc-level");
        fs::create_dir_all(workspace.root().join("proc")).unwrap();
        let fds = FdTable::new();
        let request = with_query(
            make_request("GET", "/proc-dump", &[]),
            &[("level", "bogus")],
        );
        let reply = handle(&workspace, &fds, &request);
        assert_ne!(reply.status, 200);
        assert_eq!(
            crate::json::parse(&reply.body)
                .unwrap()
                .get("code")
                .unwrap()
                .as_str(),
            Some("EINVAL")
        );
    }

    /// `/proc-detail`：只读指定 pid 的 fd0/线程；不存在的 pid 给条目但内容是 null/空。
    #[test]
    fn proc_detail_reads_threads_for_requested_pids() {
        let (workspace, _dir) = temp_workspace("proc-detail");
        let root = workspace.root().join("proc");
        fs::create_dir_all(root.join("101").join("task").join("102")).unwrap();
        fs::create_dir_all(root.join("101").join("task").join("101")).unwrap();
        fs::write(
            root.join("101").join("task").join("101").join("syscall"),
            "running\n",
        )
        .unwrap();
        fs::write(
            root.join("101").join("task").join("102").join("syscall"),
            "0 0x1 0x2 0x3\n",
        )
        .unwrap();
        let fds = FdTable::new();
        let request = with_query(
            make_request("GET", "/proc-detail", &[]),
            &[("pids", "101,999,101")],
        );
        let reply = handle(&workspace, &fds, &request);
        assert_eq!(reply.status, 200);
        let value = crate::json::parse(&reply.body).unwrap();
        let procs = value.get("procs").unwrap();
        let first = procs.get("101").unwrap();
        // 没有 fd/0：给 null（非 unix 宿主也恒为 null）。
        assert_eq!(first.get("fd0"), Some(&crate::json::Value::Null));
        let threads = first.get("threads").unwrap();
        assert_eq!(threads.get("101").unwrap().as_str(), Some("running\n"));
        assert_eq!(
            threads.get("102").unwrap().as_str(),
            Some("0 0x1 0x2 0x3\n")
        );
        match threads {
            crate::json::Value::Object(entries) => {
                // 线程按 tid 升序，输出稳定。
                assert_eq!(entries[0].0, "101");
                assert_eq!(entries[1].0, "102");
            }
            other => panic!("threads should be an object: {other:?}"),
        }
        let missing = procs.get("999").unwrap();
        assert_eq!(missing.get("fd0"), Some(&crate::json::Value::Null));
        assert_eq!(
            missing.get("threads").unwrap(),
            &crate::json::Value::Object(Vec::new())
        );
    }

    #[test]
    fn proc_detail_rejects_bad_pid_lists() {
        let (workspace, _dir) = temp_workspace("proc-detail-bad");
        fs::create_dir_all(workspace.root().join("proc")).unwrap();
        let fds = FdTable::new();
        let too_many = (1..=65)
            .map(|index| index.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let cases: [&str; 4] = ["", "101,abc", "0,101", too_many.as_str()];
        for pids in cases {
            let request = with_query(make_request("GET", "/proc-detail", &[]), &[("pids", pids)]);
            let reply = handle(&workspace, &fds, &request);
            assert_ne!(reply.status, 200, "pids={pids:?} should be rejected");
            assert_eq!(
                crate::json::parse(&reply.body)
                    .unwrap()
                    .get("code")
                    .unwrap()
                    .as_str(),
                Some("EINVAL")
            );
        }
    }

    /// `proc-dump` 缺省走 stats，full 必须显式请求。
    #[test]
    fn proc_dump_defaults_to_stats() {
        let (workspace, _dir) = temp_workspace("proc-default");
        let root = workspace.root().join("proc");
        fs::create_dir_all(root.join("101")).unwrap();
        fs::write(
            root.join("101").join("stat"),
            "101 (alpha) S 1 101 101 0 -1 0\n",
        )
        .unwrap();
        let fds = FdTable::new();
        let reply = handle(&workspace, &fds, &make_request("GET", "/proc-dump", &[]));
        assert_eq!(reply.status, 200);
        let value = crate::json::parse(&reply.body).unwrap();
        assert!(
            value.get("stats").is_some(),
            "the default level must be stats"
        );
        assert!(
            value.get("procs").is_none(),
            "the default level must not read fd0/task/syscall"
        );
        assert_eq!(
            value.get("stats").unwrap().get("101").unwrap().as_str(),
            Some("101 (alpha) S 1 101 101 0 -1 0\n")
        );
    }

    /// `/readv`：保序、单项失败不整单失败、空文件 length=0/code=0。
    #[test]
    fn readv_reads_files_in_order_with_partial_errors() {
        let (workspace, dir) = temp_workspace("readv");
        fs::write(dir.join("a.bin"), b"alpha").unwrap();
        fs::write(dir.join("b.bin"), b"beta!").unwrap();
        fs::write(dir.join("empty.bin"), b"").unwrap();
        let fds = FdTable::new();
        let body = br#"{"paths":["a.bin","missing.bin","b.bin","empty.bin"]}"#;
        let reply = handle(&workspace, &fds, &make_request("POST", "/readv", body));
        assert_eq!(reply.status, 200);
        assert_eq!(reply.content_type, "application/octet-stream");
        let (records, payload) = parse_readv(&reply.body);
        assert_eq!(records.len(), 4);
        // a.bin：成功、5 字节；missing.bin：ENOENT；b.bin：成功；empty.bin：成功、0 字节。
        assert_eq!(records[0], (5, 0));
        assert_eq!(records[1], (0, readv_error_index("ENOENT")));
        assert_eq!(records[2], (5, 0));
        assert_eq!(records[3], (0, 0));
        assert_eq!(payload.len(), 10);
        assert_eq!(&payload[0..5], b"alpha");
        assert_eq!(&payload[5..10], b"beta!");
    }

    #[test]
    fn readv_error_table_mapping_is_stable() {
        assert_eq!(READV_ERRORS.len(), 18);
        assert_eq!(READV_ERRORS[0], "OK");
        assert_eq!(READV_ERRORS[READV_EFBIG as usize], "EFBIG");
        assert_eq!(READV_ERRORS[READV_ENOBUFS as usize], "ENOBUFS");
        assert_eq!(readv_error_index("ENOENT"), 1);
        assert_eq!(readv_error_index("EISDIR"), 5);
        assert_eq!(readv_error_index("WHATEVER"), 15);
    }

    #[test]
    fn readv_rejects_bad_requests() {
        let (workspace, _dir) = temp_workspace("readv-bad");
        let fds = FdTable::new();
        let cases: [&[u8]; 6] = [
            b"",
            b"not json",
            br#"{}"#,
            br#"{"paths":"a"}"#,
            br#"{"paths":[]}"#,
            br#"{"paths":[1]}"#,
        ];
        for body in cases {
            let reply = handle(&workspace, &fds, &make_request("POST", "/readv", body));
            assert_ne!(
                reply.status,
                200,
                "request body {:?} should be rejected",
                String::from_utf8_lossy(body)
            );
            assert_eq!(
                crate::json::parse(&reply.body)
                    .unwrap()
                    .get("code")
                    .unwrap()
                    .as_str(),
                Some("EINVAL")
            );
        }
        let too_many = format!(
            "{{\"paths\":[{}]}}",
            (0..1025)
                .map(|index| format!("\"f{index}.txt\""))
                .collect::<Vec<_>>()
                .join(",")
        );
        let reply = handle(
            &workspace,
            &fds,
            &make_request("POST", "/readv", too_many.as_bytes()),
        );
        assert_ne!(reply.status, 200);
        assert_eq!(
            crate::json::parse(&reply.body)
                .unwrap()
                .get("code")
                .unwrap()
                .as_str(),
            Some("EINVAL")
        );
    }
}

