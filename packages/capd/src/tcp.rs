//! guest TCP 桥：让浏览器里的 Node 运行时与 VM 双向互通真 TCP。
//!
//! 必须在 capd：只有 guest 里的用户态进程有真内核 socket，与 guest 里的 curl / pnpm 同在
//! 一个网络命名空间；`listen` 真 bind（P=0 返回内核分配的端口，冲突是真实 EADDRINUSE）、
//! `connect` 真连，拒绝/超时都是真实 errno。guest 进程看到的仍是普通 listener / 连接。
//!
//! 控制面复用 vsock 控制端口（与文件能力同一套帧与错误形状）；各 op 的请求/响应形状就是
//! `TcpService::handle` 的路由与各个 `*_endpoint`。
//!
//! 数据面在**第二个 vsock 端口**（`--data-port`）上；运行时拿到 token 后连它，首帧发
//! `token\n`。capd 按 token 找到 pending 的 guest socket，回一行 `OK\n`，之后这条 vsock
//! 连接上就是原始字节流。失败回 `ERR <CODE> <message>\n` 再关闭。
//!
//! `OK` 行不可省：运行时必须能区分"接上了"和"token 过期/不存在"，否则读到的 0 字节既可
//! 能是 guest 正常关闭、也可能是 capd 拒绝。token 行与首批数据在同一个 vsock 包里到达时，
//! 多出来的字节原样转给 guest，不丢。
//!
//! splice 每个方向一个阻塞线程：读端 EOF（半关闭）→ 对端 `shutdown(SHUT_WR)`；任一方向
//! read/write 出错（例如 guest 侧 RST）→ 两个 socket 都 `shutdown(RDWR)`。反压就是阻塞
//! write：发送缓冲/vsock credit 满时线程自然停住，不把数据无界缓存进内存。
//!
//! pending token 是"已建好 guest socket、等数据面接入"的短命状态，TTL 见 [`PENDING_TTL`]，
//! 超时（reaper 线程）或 `tcp-close` 都会关掉 guest socket，避免 guest 进程永远等一个没人
//! 接的连接。并发上限见 [`MAX_PENDING`] / [`MAX_CONNECTIONS`] / [`MAX_LISTENERS`] /
//! [`MAX_ACCEPT_QUEUE`]，超限返回真实 ENOBUFS/EMFILE，不静默丢。

use crate::fs::{json_string, CapError, Reply};
use crate::json::{self, Value};
use crate::request::Request;

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// 同时等待数据面接入的 pending 连接上限（每个占一个真实 guest socket）。
pub const MAX_PENDING: usize = 512;

/// 已接入（splice 中）的连接上限。
pub const MAX_CONNECTIONS: usize = 512;

/// 同时存在的 listener 上限。
pub const MAX_LISTENERS: usize = 64;

/// 单个 listener 的 accept 队列上限（运行时来不及 accept 时在这里排队）。
pub const MAX_ACCEPT_QUEUE: usize = 128;

/// pending 连接在**没有数据面接入**时的存活时间。运行时正常情况下是"控制面拿到
/// token 后立刻连数据面"，10 s 是异常兜底（页面卡顿/重连），不能无限占着 guest socket。
pub const PENDING_TTL: Duration = Duration::from_secs(10);

/// 数据面首帧 token 行的读超时。
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// `/tcp-accept` 默认与最大长轮询时长。
pub const DEFAULT_WAIT_MS: u64 = 15_000;
pub const MAX_WAIT_MS: u64 = 30_000;

/// connect 默认与最大超时（guest 回环连接失败通常是立即 ECONNREFUSED）。
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;
pub const MAX_CONNECT_TIMEOUT_MS: u64 = 30_000;

/// token 行最大字节数（32 位十六进制 + 余量）。
const MAX_TOKEN_LINE: usize = 128;

/// splice 每方向单次读的块大小。64 KiB 是 vsock 与 TCP 都舒服的粒度：
/// 再大只是多占内存，再小会把系统调用次数抬上去。
const SPLICE_BUF: usize = 64 * 1024;

/// `std::io::Error` → Node 风格 errno 名。
///
/// 为什么先按 `ErrorKind` 再退回 unix errno：capd 在宿主上也要能跑单测（Windows），
/// 而 Windows 的 raw errno 是 WSAE*（10061 之类），和 guest 的 linux errno 不是一套数。
/// `ErrorKind` 由 std 在两套平台上都映射好，是唯一可移植的一层；少数 `ErrorKind`
/// 覆盖不到的（EMFILE/ENFILE/ENOBUFS）只在 unix 下补。
pub fn io_code(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
        io::ErrorKind::ConnectionReset => "ECONNRESET",
        io::ErrorKind::ConnectionAborted => "ECONNABORTED",
        io::ErrorKind::NotConnected => "ENOTCONN",
        io::ErrorKind::TimedOut => "ETIMEDOUT",
        io::ErrorKind::AddrInUse => "EADDRINUSE",
        io::ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::BrokenPipe => "EPIPE",
        io::ErrorKind::WouldBlock => "EAGAIN",
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData => "EINVAL",
        io::ErrorKind::UnexpectedEof => "ECONNRESET",
        io::ErrorKind::NetworkUnreachable => "ENETUNREACH",
        io::ErrorKind::HostUnreachable => "EHOSTUNREACH",
        io::ErrorKind::OutOfMemory => "ENOMEM",
        _ => io_code_unix(error).unwrap_or("EIO"),
    }
}

#[cfg(unix)]
fn io_code_unix(error: &io::Error) -> Option<&'static str> {
    match error.raw_os_error() {
        Some(libc::EMFILE) => Some("EMFILE"),
        Some(libc::ENFILE) => Some("ENFILE"),
        Some(libc::ENOBUFS) => Some("ENOBUFS"),
        Some(libc::ENOMEM) => Some("ENOMEM"),
        Some(libc::EADDRINUSE) => Some("EADDRINUSE"),
        Some(libc::ECONNREFUSED) => Some("ECONNREFUSED"),
        Some(libc::ECONNRESET) => Some("ECONNRESET"),
        Some(libc::ETIMEDOUT) => Some("ETIMEDOUT"),
        Some(libc::EPIPE) => Some("EPIPE"),
        Some(libc::ECANCELED) => Some("ECANCELED"),
        _ => None,
    }
}

#[cfg(not(unix))]
fn io_code_unix(_error: &io::Error) -> Option<&'static str> {
    None
}

/// 把 io 错误包成能力错误（与文件能力同一套 `{code,message}` 形状）。
fn cap_error(error: io::Error) -> CapError {
    CapError::new(io_code(&error), error.to_string())
}

#[derive(Default)]
pub struct TcpStats {
    pub connect_requests: AtomicU64,
    pub connect_failures: AtomicU64,
    pub listens: AtomicU64,
    pub accepted: AtomicU64,
    pub attached: AtomicU64,
    pub handshake_failures: AtomicU64,
    pub dropped: AtomicU64,
    pub splice_ends: AtomicU64,
    pub splice_errors: AtomicU64,
    pub bytes_to_guest: AtomicU64,
    pub bytes_from_guest: AtomicU64,
}

impl TcpStats {
    fn snapshot(&self) -> String {
        use Ordering::Relaxed;
        format!(
            "{{\"connectRequests\":{},\"connectFailures\":{},\"listens\":{},\"accepted\":{},\"attached\":{},\"handshakeFailures\":{},\"dropped\":{},\"spliceEnds\":{},\"spliceErrors\":{},\"bytesToGuest\":{},\"bytesFromGuest\":{}}}",
            self.connect_requests.load(Relaxed),
            self.connect_failures.load(Relaxed),
            self.listens.load(Relaxed),
            self.accepted.load(Relaxed),
            self.attached.load(Relaxed),
            self.handshake_failures.load(Relaxed),
            self.dropped.load(Relaxed),
            self.splice_ends.load(Relaxed),
            self.splice_errors.load(Relaxed),
            self.bytes_to_guest.load(Relaxed),
            self.bytes_from_guest.load(Relaxed),
        )
    }
}

/// 一个已建立、等数据面接入的 guest TCP 连接。
struct Pending {
    stream: TcpStream,
    peer: SocketAddr,
    created: Instant,
}

/// listener 上 accept 线程与关闭逻辑共享的状态。
struct ListenerRuntime {
    id: u32,
    /// 监听地址。linux 上只用 `raw_fd` 叫醒 accept；这个字段给宿主单测的
    /// "自己连自己把 accept 叫醒"路径用，所以 linux 下读不到它。
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    address: SocketAddr,
    closed: AtomicBool,
    /// 用来从别的线程 `shutdown(2)` 这个 listening socket，把阻塞在 accept 的线程叫醒。
    #[cfg(target_os = "linux")]
    raw_fd: std::os::unix::io::RawFd,
}

/// listener 在全局状态里的部分（队列与全局 pending 表在同一个锁下，保序且好清理）。
struct ListenerData {
    runtime: Arc<ListenerRuntime>,
    /// 已 accept、等运行时 `/tcp-accept` 取走的 token（可能因超时/关闭失效）。
    queue: VecDeque<String>,
}

#[derive(Default)]
struct State {
    pending: HashMap<String, Pending>,
    listeners: HashMap<u32, ListenerData>,
    next_listener: u32,
}

/// guest TCP 桥的共享状态，挂在 capd 上（控制面的每个连接线程都会用到）。
pub struct TcpService {
    /// 数据面是否可用：`--data-port` 起来之后才是 true。
    data_plane: AtomicBool,
    /// 数据面 vsock 端口（0 = 未配置）。
    data_port: AtomicU64,
    state: Mutex<State>,
    /// pending 入队 / listener 关闭 / token 过期时唤醒长轮询的 `/tcp-accept`。
    changed: Condvar,
    rng: Mutex<u64>,
    token_counter: AtomicU64,
    live: AtomicUsize,
    stats: Arc<TcpStats>,
}

/// `raw_connect` 的结果（控制面响应与单测都用它）。
#[derive(Debug)]
struct ConnectInfo {
    token: String,
    local: SocketAddr,
    peer: SocketAddr,
}

/// `/tcp-accept` 的三种结果。
#[derive(Debug)]
enum AcceptOutcome {
    Token { token: String, peer: SocketAddr },
    Closed,
    Timeout,
}

impl TcpService {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            data_plane: AtomicBool::new(false),
            data_port: AtomicU64::new(0),
            state: Mutex::new(State {
                next_listener: 1,
                ..State::default()
            }),
            changed: Condvar::new(),
            rng: Mutex::new(seed_rng()),
            token_counter: AtomicU64::new(0),
            live: AtomicUsize::new(0),
            stats: Arc::new(TcpStats::default()),
        })
    }

    /// 数据面端口（`--data-port` 生效后才有值）。
    pub fn data_port(&self) -> Option<u32> {
        match self.data_port.load(Ordering::Relaxed) {
            0 => None,
            port => Some(port as u32),
        }
    }

    pub fn data_plane_ready(&self) -> bool {
        self.data_plane.load(Ordering::Relaxed)
    }

    fn require_data_plane(&self) -> Result<(), CapError> {
        if self.data_plane_ready() {
            Ok(())
        } else {
            Err(CapError::new(
                "ENODEV",
                "capd was started without --data-port: the TCP bridge data plane is unavailable",
            ))
        }
    }

    #[cfg(target_os = "linux")]
    fn stats_arc(&self) -> Arc<TcpStats> {
        Arc::clone(&self.stats)
    }

    fn next_rng(&self) -> u64 {
        let mut state = self.rng.lock().expect("tcp rng");
        // xorshift64：token 不是安全凭证，只需要"不会和现有 token 撞"。
        let mut value = *state;
        value ^= value << 13;
        value ^= value >> 7;
        value ^= value << 17;
        *state = value;
        value
    }

    fn fresh_token(&self) -> String {
        let counter = self.token_counter.fetch_add(1, Ordering::Relaxed);
        format!("{:016x}{:016x}", counter, self.next_rng())
    }

    /// 在 guest 内真的 connect，成功则把 socket 挂成 pending。
    ///
    /// 注意这里**不**检查数据面：单测直接用宿主回环验证 connect/attach 语义，
    /// 端点层（[`Self::connect_endpoint`]）负责 ENODEV 的诚实报错。
    fn raw_connect(
        &self,
        host: Ipv4Addr,
        port: u16,
        timeout: Duration,
        no_delay: bool,
    ) -> Result<ConnectInfo, CapError> {
        let target = SocketAddr::new(IpAddr::V4(host), port);
        // connect_timeout 的零超时在部分平台会立刻失败/断言；统一抬到 1ms。
        let timeout = timeout.max(Duration::from_millis(1));
        let stream = TcpStream::connect_timeout(&target, timeout).map_err(cap_error)?;
        if no_delay {
            // 桥接路径上 Nagle 只会让小包多等一轮 ACK；Node 的 setNoDelay 会再覆盖它。
            let _ = stream.set_nodelay(true);
        }
        let peer = stream.peer_addr().unwrap_or(target);
        let local = stream.local_addr().unwrap_or(target);

        let mut state = self.state.lock().expect("tcp state");
        if state.pending.len() >= MAX_PENDING {
            return Err(CapError::new(
                "ENOBUFS",
                format!("pending TCP connections reached the limit {MAX_PENDING}: the data plane is not attaching, or previous tokens were not reclaimed"),
            ));
        }
        let token = loop {
            let candidate = self.fresh_token();
            if !state.pending.contains_key(&candidate) {
                break candidate;
            }
        };
        state.pending.insert(
            token.clone(),
            Pending {
                stream,
                peer,
                created: Instant::now(),
            },
        );
        Ok(ConnectInfo { token, local, peer })
    }

    /// 在 guest 内 bind/listen 一个真实 TCP 端口（port=0 → 内核分配）。
    fn raw_listen(
        self: &Arc<Self>,
        host: Ipv4Addr,
        port: u16,
        backlog: u16,
    ) -> Result<(u32, SocketAddr), CapError> {
        let listener = bind_listener(host, port, i32::from(backlog)).map_err(cap_error)?;
        let address = listener.local_addr().map_err(cap_error)?;
        #[cfg(target_os = "linux")]
        let raw_fd = {
            use std::os::unix::io::AsRawFd;
            listener.as_raw_fd()
        };

        let (id, runtime) = {
            let mut state = self.state.lock().expect("tcp state");
            if state.listeners.len() >= MAX_LISTENERS {
                return Err(CapError::new(
                    "EMFILE",
                    format!("TCP listener limit reached ({MAX_LISTENERS})"),
                ));
            }
            let id = state.next_listener;
            state.next_listener = state.next_listener.wrapping_add(1).max(1);
            #[cfg(target_os = "linux")]
            let runtime = Arc::new(ListenerRuntime {
                id,
                address,
                closed: AtomicBool::new(false),
                raw_fd,
            });
            #[cfg(not(target_os = "linux"))]
            let runtime = Arc::new(ListenerRuntime {
                id,
                address,
                closed: AtomicBool::new(false),
            });
            state.listeners.insert(
                id,
                ListenerData {
                    runtime: Arc::clone(&runtime),
                    queue: VecDeque::new(),
                },
            );
            (id, runtime)
        };

        let service = Arc::clone(self);
        let accept_runtime = Arc::clone(&runtime);
        let spawned = std::thread::Builder::new()
            .name(format!("capd-tcp-accept-{id}"))
            .spawn(move || {
                loop {
                    match listener.accept() {
                        Ok((stream, peer)) => {
                            if accept_runtime.closed.load(Ordering::Relaxed) {
                                break;
                            }
                            service.accept_into_queue(&accept_runtime, stream, peer);
                        }
                        Err(error) => {
                            if accept_runtime.closed.load(Ordering::Relaxed) {
                                break;
                            }
                            if error.kind() == io::ErrorKind::Interrupted {
                                continue;
                            }
                            eprintln!("capd: TCP listener #{id} accept failed: {error}");
                            std::thread::sleep(Duration::from_millis(20));
                        }
                    }
                }
                // accept 线程退出即释放 listening socket：端口从此刻起空出来。
            });
        if let Err(error) = spawned {
            let mut state = self.state.lock().expect("tcp state");
            state.listeners.remove(&id);
            return Err(CapError::new(
                "EMFILE",
                format!("failed to start the listener thread: {error}"),
            ));
        }
        Ok((id, address))
    }

    /// accept 线程把一条新连接放进该 listener 的队列。
    fn accept_into_queue(
        &self,
        runtime: &Arc<ListenerRuntime>,
        stream: TcpStream,
        peer: SocketAddr,
    ) {
        // nodelay 对入站由运行时通过服务端语义决定；这里先关掉 Nagle（桥接低延迟优先）。
        let _ = stream.set_nodelay(true);
        let token = self.fresh_token();

        let mut state = self.state.lock().expect("tcp state");
        let still_open = state
            .listeners
            .get(&runtime.id)
            .map(|data| !data.runtime.closed.load(Ordering::Relaxed))
            .unwrap_or(false);
        let queue_full = state
            .listeners
            .get(&runtime.id)
            .map(|data| data.queue.len() >= MAX_ACCEPT_QUEUE)
            .unwrap_or(true);
        let over_limit = state.pending.len() >= MAX_PENDING
            || self.live.load(Ordering::Relaxed) >= MAX_CONNECTIONS;
        if !still_open || queue_full || over_limit {
            self.stats.dropped.fetch_add(1, Ordering::Relaxed);
            drop(state);
            // 关掉：guest 进程看到连接被重置，而不是永远等一个没人接的 accept。
            drop(stream);
            return;
        }
        self.stats.accepted.fetch_add(1, Ordering::Relaxed);
        state.pending.insert(
            token.clone(),
            Pending {
                stream,
                peer,
                created: Instant::now(),
            },
        );
        if let Some(data) = state.listeners.get_mut(&runtime.id) {
            data.queue.push_back(token);
        }
        drop(state);
        self.changed.notify_all();
    }

    /// 长轮询：等到一条 pending 连接 / listener 被关 / 超时。
    ///
    /// 注意这里**不**把 pending 从表里取走：真正取走发生在数据面握手时（[`Self::attach`]）。
    /// 在这里取走会让随后到达的数据面 attach 找不到 token。
    fn raw_accept(&self, listener: u32, wait: Duration) -> Result<AcceptOutcome, CapError> {
        let deadline = Instant::now() + wait;
        let mut state = self.state.lock().expect("tcp state");
        // 已经见过这个 listener、之后它从表里消失 = 被 tcp-unlisten 关掉，是正常
        // 生命周期事件；从来没见过 id 才是调用方给了错 id。
        let mut observed = false;
        loop {
            let runtime = match state.listeners.get(&listener) {
                Some(data) => Arc::clone(&data.runtime),
                None => {
                    if observed {
                        return Ok(AcceptOutcome::Closed);
                    }
                    return Err(CapError::new(
                        "ENOENT",
                        format!(
                            "unknown TCP listener: {listener} (already closed by tcp-unlisten?)"
                        ),
                    ));
                }
            };
            observed = true;
            if runtime.closed.load(Ordering::Relaxed) {
                return Ok(AcceptOutcome::Closed);
            }
            // 队列里可能有刚过期/被 tcp-close 的 token，跳过它们再等。
            loop {
                let next = state
                    .listeners
                    .get_mut(&listener)
                    .and_then(|data| data.queue.pop_front());
                match next {
                    Some(token) => match state.pending.get(&token) {
                        Some(pending) => {
                            return Ok(AcceptOutcome::Token {
                                token,
                                peer: pending.peer,
                            });
                        }
                        None => continue,
                    },
                    None => break,
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(AcceptOutcome::Timeout);
            }
            let waited = self
                .changed
                .wait_timeout(state, deadline - now)
                .expect("tcp condvar");
            state = waited.0;
        }
    }

    /// 关闭 listener（停止 accept、唤醒等待者、释放端口）。返回 false 表示没有这个 listener。
    fn raw_unlisten(&self, listener: u32) -> bool {
        let runtime = {
            let mut state = self.state.lock().expect("tcp state");
            match state.listeners.remove(&listener) {
                Some(data) => data.runtime,
                None => return false,
            }
        };
        runtime.closed.store(true, Ordering::Relaxed);
        wake_listener(&runtime);
        // 等长轮询的 `tcp-accept` 立刻看到 closed。
        self.changed.notify_all();
        true
    }

    /// 数据面握手成功后取走 pending（每个 token 只能接一次）。
    fn attach(&self, token: &str) -> Option<Pending> {
        let mut state = self.state.lock().expect("tcp state");
        state.pending.remove(token)
    }

    /// `tcp-close`：取消一个还没接入数据面的 pending 连接。
    fn raw_close(&self, token: &str) -> bool {
        let removed = {
            let mut state = self.state.lock().expect("tcp state");
            state.pending.remove(token).is_some()
        };
        if removed {
            self.changed.notify_all();
        }
        removed
    }

    /// 清理过期 pending（reaper 与单测都调它）。返回清掉的条数。
    fn expire_at(&self, now: Instant) -> usize {
        let mut state = self.state.lock().expect("tcp state");
        let expired: Vec<String> = state
            .pending
            .iter()
            .filter(|(_, pending)| now.duration_since(pending.created) >= PENDING_TTL)
            .map(|(token, _)| token.clone())
            .collect();
        if expired.is_empty() {
            return 0;
        }
        for token in &expired {
            // drop 掉 Pending 即关闭 guest socket。
            state.pending.remove(token);
        }
        for data in state.listeners.values_mut() {
            data.queue.retain(|token| !expired.contains(token));
        }
        expired.len()
    }

    /// 后台 reaper：pending 没有数据面接入时不能永远占着 guest socket。
    ///
    /// 用 Weak 持有 service：单测/`--tcp` 调试模式不启动它，正常退出时也不会卡住进程。
    #[cfg(target_os = "linux")]
    pub fn spawn_reaper(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("capd-tcp-reaper".to_string())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(200));
                let Some(service) = weak.upgrade() else {
                    return;
                };
                service.expire_at(Instant::now());
            });
        if let Err(error) = spawned {
            eprintln!("capd: failed to start the TCP pending reaper thread: {error}");
        }
    }

    fn connect_endpoint(self: &Arc<Self>, params: &Params) -> Result<Reply, CapError> {
        let port = params.port("port", false)?;
        let host = params.host(Ipv4Addr::LOCALHOST)?;
        let timeout = Duration::from_millis(params.milliseconds(
            "timeoutMs",
            DEFAULT_CONNECT_TIMEOUT_MS,
            MAX_CONNECT_TIMEOUT_MS,
        )?);
        let no_delay = params.flag("noDelay", true)?;
        self.require_data_plane()?;
        self.stats.connect_requests.fetch_add(1, Ordering::Relaxed);
        let info = match self.raw_connect(host, port, timeout, no_delay) {
            Ok(info) => info,
            Err(error) => {
                self.stats.connect_failures.fetch_add(1, Ordering::Relaxed);
                return Err(error);
            }
        };
        Ok(Reply::json(
            200,
            format!(
                "{{\"token\":{},\"localPort\":{},\"remoteAddress\":{},\"remotePort\":{}}}",
                json_string(&info.token),
                info.local.port(),
                json_string(&info.peer.ip().to_string()),
                info.peer.port(),
            ),
        ))
    }

    fn listen_endpoint(self: &Arc<Self>, params: &Params) -> Result<Reply, CapError> {
        let port = params.port("port", true)?;
        let host = params.host(Ipv4Addr::LOCALHOST)?;
        let backlog = params.milliseconds("backlog", 128, 1024)? as u16;
        self.require_data_plane()?;
        let (listener, address) = self.raw_listen(host, port, backlog.max(1))?;
        self.stats.listens.fetch_add(1, Ordering::Relaxed);
        Ok(Reply::json(
            200,
            format!(
                "{{\"listener\":{},\"port\":{},\"address\":{}}}",
                listener,
                address.port(),
                json_string(&address.ip().to_string()),
            ),
        ))
    }

    fn accept_endpoint(&self, params: &Params) -> Result<Reply, CapError> {
        let listener = params.u32_value("listener")?;
        let wait = params.milliseconds("waitMs", DEFAULT_WAIT_MS, MAX_WAIT_MS)?;
        self.require_data_plane()?;
        match self.raw_accept(listener, Duration::from_millis(wait))? {
            AcceptOutcome::Token { token, peer } => Ok(Reply::json(
                200,
                format!(
                    "{{\"token\":{},\"listener\":{},\"remoteAddress\":{},\"remotePort\":{}}}",
                    json_string(&token),
                    listener,
                    json_string(&peer.ip().to_string()),
                    peer.port(),
                ),
            )),
            // listener 已经关了：运行时该停下 accept 循环。用 200 + `closed` 而不是 4xx，
            // 因为它不是错误，是正常生命周期事件。
            AcceptOutcome::Closed => Ok(Reply::json(200, "{\"closed\":true}".to_string())),
            AcceptOutcome::Timeout => Ok(Reply::empty()),
        }
    }

    fn close_endpoint(&self, params: &Params) -> Result<Reply, CapError> {
        let token = params.required("token")?.to_string();
        if self.raw_close(&token) {
            Ok(Reply::empty())
        } else {
            Err(CapError::new(
                "ENOENT",
                format!(
                    "token not found or already attached to the data plane: {token} (close the data-plane connection instead)"
                ),
            ))
        }
    }

    fn unlisten_endpoint(&self, params: &Params) -> Result<Reply, CapError> {
        let listener = params.u32_value("listener")?;
        if self.raw_unlisten(listener) {
            Ok(Reply::empty())
        } else {
            Err(CapError::new(
                "ENOENT",
                format!("unknown TCP listener: {listener}"),
            ))
        }
    }

    fn stats_endpoint(&self) -> Result<Reply, CapError> {
        let state = self.state.lock().expect("tcp state");
        let body = format!(
            "{{\"dataPort\":{},\"pending\":{},\"listeners\":{},\"liveConnections\":{},\"stats\":{}}}",
            match self.data_port() {
                Some(port) => port.to_string(),
                None => "null".to_string(),
            },
            state.pending.len(),
            state.listeners.len(),
            self.live.load(Ordering::Relaxed),
            self.stats.snapshot(),
        );
        Ok(Reply::json(200, body))
    }

    /// 控制面路由。`main` 只把 `/tcp-` 前缀的请求交给这里。
    pub fn handle(self: &Arc<Self>, request: &Request) -> Reply {
        let outcome = (|| -> Result<Reply, CapError> {
            let params = Params::from_request(request)?;
            match request.path.as_str() {
                "/tcp-connect" => self.connect_endpoint(&params),
                "/tcp-listen" => self.listen_endpoint(&params),
                "/tcp-accept" => self.accept_endpoint(&params),
                "/tcp-close" => self.close_endpoint(&params),
                "/tcp-unlisten" => self.unlisten_endpoint(&params),
                "/tcp-stats" => self.stats_endpoint(),
                other => Ok(Reply {
                    status: 404,
                    content_type: "text/plain; charset=utf-8",
                    body: format!("unknown tcp endpoint: {other}").into_bytes(),
                    error: false,
                }),
            }
        })();
        match outcome {
            Ok(reply) => reply,
            Err(error) => Reply::error(error),
        }
    }
}

/// 控制面路径判定（`main` 用它分派给 [`TcpService`] 还是文件能力）。
pub fn is_tcp_path(path: &str) -> bool {
    path.starts_with("/tcp-")
}

/// 绑定并 listen 一个 AF_VSOCK 端口。
///
/// 抽出来给两处用：主控制端口（文件能力 + TCP 控制面）与 TCP 数据面端口；两处必须
/// 用同一套 sockaddr_vm 初始化，漏一个字段就变成"bind 成功但连不上"。
#[cfg(target_os = "linux")]
pub fn bind_vsock(port: u32) -> io::Result<std::fs::File> {
    use std::os::unix::io::FromRawFd;
    unsafe {
        let fd = libc::socket(libc::AF_VSOCK, libc::SOCK_STREAM, 0);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let address = libc::sockaddr_vm {
            svm_family: libc::AF_VSOCK as libc::sa_family_t,
            svm_reserved1: 0,
            svm_port: port,
            svm_cid: libc::VMADDR_CID_ANY,
            svm_zero: [0; 4],
        };
        let length = std::mem::size_of::<libc::sockaddr_vm>() as libc::socklen_t;
        if libc::bind(fd, &address as *const _ as *const libc::sockaddr, length) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        if libc::listen(fd, 128) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        Ok(std::fs::File::from_raw_fd(fd))
    }
}

/// accept 一条 AF_VSOCK 连接。
#[cfg(target_os = "linux")]
pub fn accept_vsock(listener: &std::fs::File) -> io::Result<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let fd = unsafe {
        libc::accept(
            listener.as_raw_fd(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// 设置/清除 socket 读写超时（`None` = 恢复无限阻塞）。
///
/// 为什么需要它：数据面首帧 token 必须有时限（运行时连上却不发 token 会永远占着线程），
/// 握手成功后必须清掉（长连接可能几小时没有字节，splice 不能被超时打断）。
#[cfg(target_os = "linux")]
fn set_vsock_timeout(stream: &std::fs::File, timeout: Option<Duration>) -> io::Result<()> {
    use std::os::unix::io::AsRawFd;
    let timeval = match timeout {
        Some(duration) => libc::timeval {
            tv_sec: duration.as_secs() as libc::c_long,
            tv_usec: duration.subsec_micros() as libc::c_long,
        },
        None => libc::timeval {
            tv_sec: 0,
            tv_usec: 0,
        },
    };
    let fd = stream.as_raw_fd();
    for option in [libc::SO_RCVTIMEO, libc::SO_SNDTIMEO] {
        let rc = unsafe {
            libc::setsockopt(
                fd,
                libc::SOL_SOCKET,
                option,
                &timeval as *const _ as *const libc::c_void,
                std::mem::size_of::<libc::timeval>() as libc::socklen_t,
            )
        };
        if rc < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
impl TcpService {
    /// 起数据面 vsock 监听（`--data-port`）。
    pub fn start_data(self: &Arc<Self>, port: u32) -> io::Result<()> {
        let listener = bind_vsock(port)?;
        self.data_port.store(u64::from(port), Ordering::Relaxed);
        self.data_plane.store(true, Ordering::Relaxed);
        let service = Arc::clone(self);
        std::thread::Builder::new()
            .name("capd-tcp-data".to_string())
            .spawn(move || loop {
                match accept_vsock(&listener) {
                    Ok(stream) => {
                        let connection = Arc::clone(&service);
                        let spawned = std::thread::Builder::new()
                            .name("capd-tcp-conn".to_string())
                            .spawn(move || connection.handle_data(stream));
                        if let Err(error) = spawned {
                            eprintln!("capd: failed to spawn the TCP data-plane connection thread: {error}");
                        }
                    }
                    Err(error) => {
                        eprintln!("capd: TCP data-plane accept failed: {error}");
                        std::thread::sleep(Duration::from_millis(20));
                    }
                }
            })
            .map_err(|error| {
                io::Error::new(io::ErrorKind::Other, format!("failed to start the data-plane thread: {error}"))
            })?;
        Ok(())
    }

    /// 一条数据面连接：读 token → 找到 pending guest socket → `OK` → 双向 splice。
    fn handle_data(self: Arc<Self>, stream: std::fs::File) {
        if let Err(error) = set_vsock_timeout(&stream, Some(HANDSHAKE_TIMEOUT)) {
            eprintln!("capd: failed to set the TCP data-plane handshake timeout: {error}");
            return;
        }
        let mut reader: &std::fs::File = &stream;
        let (token, leftover) = match read_handshake(&mut reader) {
            Ok(value) => value,
            Err(error) => {
                self.stats
                    .handshake_failures
                    .fetch_add(1, Ordering::Relaxed);
                self.write_data_error(&stream, &cap_error(error));
                return;
            }
        };
        let pending = match self.attach(&token) {
            Some(pending) => pending,
            None => {
                self.stats
                    .handshake_failures
                    .fetch_add(1, Ordering::Relaxed);
                self.write_data_error(
                    &stream,
                    &CapError::new(
                        "ENOENT",
                        format!("token not found or expired: {token} (pending connections expire after 10s)"),
                    ),
                );
                return;
            }
        };
        if self.live.load(Ordering::Relaxed) >= MAX_CONNECTIONS {
            self.stats
                .handshake_failures
                .fetch_add(1, Ordering::Relaxed);
            self.write_data_error(
                &stream,
                &CapError::new(
                    "EMFILE",
                    format!("attached TCP connections reached the limit ({MAX_CONNECTIONS})"),
                ),
            );
            return;
        }
        // 握手成功后清掉超时：长连接可能长时间空闲，splice 必须能无限阻塞。
        let _ = set_vsock_timeout(&stream, None);
        // 先回 OK，再开始搬字节。运行时靠这一行区分"接上了"和"token 失效"。
        let mut writer: &std::fs::File = &stream;
        if writer.write_all(b"OK\n").is_err() {
            return;
        }
        self.live.fetch_add(1, Ordering::Relaxed);
        self.stats.attached.fetch_add(1, Ordering::Relaxed);
        // vsock（A 侧）⇄ pending.stream（guest TCP，B 侧）：A 读 → B 写（含 token 行后
        // 同一包里多出来的 leftover），B 读 → A 写。
        splice_bridge(stream, pending.stream, leftover, self.stats_arc());
        self.live.fetch_sub(1, Ordering::Relaxed);
        self.stats.splice_ends.fetch_add(1, Ordering::Relaxed);
    }

    /// 数据面失败时回一行可诊断的错误（尽力而为，写不出去就关）。
    fn write_data_error(&self, stream: &std::fs::File, error: &CapError) {
        let _ = set_vsock_timeout(stream, Some(Duration::from_secs(2)));
        let message = error.message.replace(['\r', '\n'], " ");
        let line = format!("ERR {} {}\n", error.code, message);
        let mut writer: &std::fs::File = stream;
        let _ = writer.write_all(line.as_bytes());
        let _ = writer.flush();
    }
}

/// 读数据面首帧 `token\n`；返回 token 与**同一批读到、属于载荷的剩余字节**。
///
/// 最后这点很关键：vsock 一次 read 完全可能把 `token\n` 和运行时已经写出的请求字节
/// （比如 HTTP 请求头）一起送上来；只取第一行、把剩下的丢掉会导致请求永远不完整。
fn read_token_line<R: Read>(reader: &mut R) -> io::Result<(String, Vec<u8>)> {
    let mut collected: Vec<u8> = Vec::with_capacity(64);
    let mut chunk = [0u8; 256];
    loop {
        if let Some(index) = collected.iter().position(|byte| *byte == b'\n') {
            let line = &collected[..index];
            let leftover = collected[index + 1..].to_vec();
            // 行长检查必须在找到换行之后也做一遍：一次 read 可能把超长行连同换行一起
            // 送上来，只在"没找到换行"的分支里检查会漏掉。
            if index > MAX_TOKEN_LINE {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("data-plane first frame exceeds {MAX_TOKEN_LINE} bytes"),
                ));
            }
            let token = String::from_utf8_lossy(line).trim().to_string();
            if token.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "data-plane first frame carries an empty token",
                ));
            }
            if !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("data-plane first frame is not a hex token: {token}"),
                ));
            }
            return Ok((token, leftover));
        }
        if collected.len() > MAX_TOKEN_LINE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("data-plane first frame exceeds {MAX_TOKEN_LINE} bytes without a newline"),
            ));
        }
        let read = reader.read(&mut chunk)?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "data plane closed before the token line",
            ));
        }
        collected.extend_from_slice(&chunk[..read]);
    }
}

/// 握手读：把 socket 超时映射成对运行时诚实的 ETIMEDOUT。
fn read_handshake<R: Read>(reader: &mut R) -> io::Result<(String, Vec<u8>)> {
    match read_token_line(reader) {
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            ) =>
        {
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!(
                    "data-plane first frame timed out: no token line within {}ms",
                    HANDSHAKE_TIMEOUT.as_millis()
                ),
            ))
        }
        other => other,
    }
}

/// 一条可半关闭的双工字节流（TCP 与 vsock fd 都能实现）。
pub trait Duplex: Read + Write + Send + 'static {
    fn try_clone_duplex(&self) -> io::Result<Self>
    where
        Self: Sized;
    /// 只关发送方向（对端读到 EOF，自己仍能收）。
    fn shutdown_write(&self);
    /// 两个方向都关（RST/放弃时用，唤醒另一条阻塞的线程）。
    fn shutdown_both(&self);
}

impl Duplex for TcpStream {
    fn try_clone_duplex(&self) -> io::Result<Self> {
        self.try_clone()
    }
    fn shutdown_write(&self) {
        let _ = self.shutdown(std::net::Shutdown::Write);
    }
    fn shutdown_both(&self) {
        let _ = self.shutdown(std::net::Shutdown::Both);
    }
}

#[cfg(target_os = "linux")]
impl Duplex for std::fs::File {
    fn try_clone_duplex(&self) -> io::Result<Self> {
        self.try_clone()
    }
    fn shutdown_write(&self) {
        use std::os::unix::io::AsRawFd;
        unsafe {
            libc::shutdown(self.as_raw_fd(), libc::SHUT_WR);
        }
    }
    fn shutdown_both(&self) {
        use std::os::unix::io::AsRawFd;
        unsafe {
            libc::shutdown(self.as_raw_fd(), libc::SHUT_RDWR);
        }
    }
}

/// 单向泵：读到 EOF 就把 EOF（半关闭）传给对端；出错返回错误由调用方收拾两个 socket。
fn pump<R: Duplex, W: Duplex>(
    reader: &mut R,
    writer: &mut W,
    prelude: Vec<u8>,
    counter: &AtomicU64,
) -> io::Result<()> {
    if !prelude.is_empty() {
        writer.write_all(&prelude)?;
        counter.fetch_add(prelude.len() as u64, Ordering::Relaxed);
    }
    let mut buffer = vec![0u8; SPLICE_BUF];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => {
                // 读端 EOF = 对端半关/关闭；必须把 FIN 传到写端，否则对端永远等不到
                // 响应结束（最常见的挂死原因）。
                writer.shutdown_write();
                return Ok(());
            }
            Ok(read) => {
                writer.write_all(&buffer[..read])?;
                counter.fetch_add(read as u64, Ordering::Relaxed);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

/// 双向 splice：阻塞到两个方向都结束（EOF 或出错）。
///
/// `a` 是 vsock 侧、`b` 是 guest TCP 侧；`prelude_to_b` 是首包里跟在 token 行后的载荷。
pub fn splice_bridge<A: Duplex, B: Duplex>(
    a: A,
    b: B,
    prelude_to_b: Vec<u8>,
    stats: Arc<TcpStats>,
) {
    let clone = |stream: &A| stream.try_clone_duplex();
    let a_read = match clone(&a) {
        Ok(value) => value,
        Err(_) => return abort_splice(&a, &b, &stats),
    };
    let a_write = match clone(&a) {
        Ok(value) => value,
        Err(_) => return abort_splice(&a, &b, &stats),
    };
    let b_read = match b.try_clone_duplex() {
        Ok(value) => value,
        Err(_) => return abort_splice(&a, &b, &stats),
    };
    let b_write = match b.try_clone_duplex() {
        Ok(value) => value,
        Err(_) => return abort_splice(&a, &b, &stats),
    };

    let to_guest = Arc::clone(&stats);
    let up = std::thread::Builder::new()
        .name("capd-tcp-up".to_string())
        .spawn(move || {
            let mut reader = a_read;
            let mut writer = b_write;
            if pump(
                &mut reader,
                &mut writer,
                prelude_to_b,
                &to_guest.bytes_to_guest,
            )
            .is_err()
            {
                reader.shutdown_both();
                writer.shutdown_both();
                to_guest.splice_errors.fetch_add(1, Ordering::Relaxed);
            }
        });
    let from_guest = Arc::clone(&stats);
    let down = std::thread::Builder::new()
        .name("capd-tcp-down".to_string())
        .spawn(move || {
            let mut reader = b_read;
            let mut writer = a_write;
            if pump(
                &mut reader,
                &mut writer,
                Vec::new(),
                &from_guest.bytes_from_guest,
            )
            .is_err()
            {
                reader.shutdown_both();
                writer.shutdown_both();
                from_guest.splice_errors.fetch_add(1, Ordering::Relaxed);
            }
        });

    match (up, down) {
        (Ok(up), Ok(down)) => {
            // 克隆的 fd 已经把 socket 保住了，原始句柄可以丢。
            drop(a);
            drop(b);
            let _ = up.join();
            let _ = down.join();
        }
        (up, down) => {
            // 线程起不来（极端资源耗尽）：先唤醒/终止已起来的那个，再收尾。
            a.shutdown_both();
            b.shutdown_both();
            if let Ok(handle) = up {
                let _ = handle.join();
            }
            if let Ok(handle) = down {
                let _ = handle.join();
            }
            stats.splice_errors.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn abort_splice<A: Duplex, B: Duplex>(a: &A, b: &B, stats: &TcpStats) {
    a.shutdown_both();
    b.shutdown_both();
    stats.splice_errors.fetch_add(1, Ordering::Relaxed);
}

/// 绑定 guest 的 TCP 监听 socket。
///
/// 为什么 linux 上手写 socket 而不用 `TcpListener::bind`：要在 bind **之前** 打开
/// SO_REUSEADDR。Node/libuv 的 listener 默认带这个选项，所以"关掉再立刻 listen 同一端口"
/// 在 Node 里能成功；std 的 bind 不带，TIME_WAIT 期间会假 EADDRINUSE，把运行时的
/// server 重启语义弄坏。
#[cfg(target_os = "linux")]
fn bind_listener(host: Ipv4Addr, port: u16, backlog: i32) -> io::Result<TcpListener> {
    use std::os::unix::io::FromRawFd;
    unsafe {
        let fd = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let enable: libc::c_int = 1;
        if libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_REUSEADDR,
            &enable as *const _ as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        ) < 0
        {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as libc::sa_family_t;
        address.sin_port = port.to_be();
        address.sin_addr.s_addr = u32::from_ne_bytes(host.octets());
        if libc::bind(
            fd,
            &address as *const _ as *const libc::sockaddr,
            std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
        ) < 0
        {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        if libc::listen(fd, backlog) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        Ok(TcpListener::from_raw_fd(fd))
    }
}

#[cfg(not(target_os = "linux"))]
fn bind_listener(host: Ipv4Addr, port: u16, _backlog: i32) -> io::Result<TcpListener> {
    // 宿主单测路径（Windows）：std 的 bind 已足够验证端口分配/EADDRINUSE 语义。
    TcpListener::bind(SocketAddr::new(IpAddr::V4(host), port))
}

#[cfg(target_os = "linux")]
fn wake_listener(runtime: &ListenerRuntime) {
    // `shutdown(2)` 一个 listening socket 会让阻塞中的 accept 返回 EINVAL —— 这是
    // linux 上唯一不用 poll/超时轮询就能叫醒 accept 线程的便携做法。
    unsafe {
        libc::shutdown(runtime.raw_fd, libc::SHUT_RDWR);
    }
}

#[cfg(not(target_os = "linux"))]
fn wake_listener(runtime: &ListenerRuntime) {
    // 宿主单测没有 shutdown(listen fd) 的便携写法：自己连一次把 accept 叫醒，
    // accept 线程随后看到 closed 标志退出（真实数据面只在 linux guest 里跑）。
    let target = if runtime.address.ip().is_unspecified() {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), runtime.address.port())
    } else {
        runtime.address
    };
    let _ = TcpStream::connect_timeout(&target, Duration::from_millis(50));
}

/// TCP 端点的参数：query 与 JSON body 合并（query 优先），数字/布尔都归一成字符串。
#[derive(Debug)]
struct Params {
    values: HashMap<String, String>,
}

impl Params {
    fn from_request(request: &Request) -> Result<Self, CapError> {
        let mut values: HashMap<String, String> = request.query.iter().cloned().collect();
        if !request.body.is_empty() {
            let parsed = json::parse(&request.body).map_err(|error| {
                CapError::new(
                    "EINVAL",
                    format!("tcp endpoint request body is not valid JSON: {error}"),
                )
            })?;
            let Value::Object(entries) = parsed else {
                return Err(CapError::new(
                    "EINVAL",
                    "tcp endpoint request body must be a JSON object",
                ));
            };
            for (key, value) in entries {
                let text = match value {
                    Value::String(text) => text,
                    Value::Number(number) => {
                        if number.fract() == 0.0
                            && number >= i64::MIN as f64
                            && number <= i64::MAX as f64
                        {
                            format!("{}", number as i64)
                        } else {
                            format!("{number}")
                        }
                    }
                    Value::Bool(flag) => {
                        if flag {
                            "1".to_string()
                        } else {
                            "0".to_string()
                        }
                    }
                    Value::Null => continue,
                    _ => {
                        return Err(CapError::new(
                            "EINVAL",
                            format!("tcp endpoint parameter {key} must be a scalar"),
                        ))
                    }
                };
                values.insert(key, text);
            }
        }
        Ok(Self { values })
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.values.get(name).map(String::as_str)
    }

    fn required(&self, name: &str) -> Result<&str, CapError> {
        self.get(name)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| CapError::new("EINVAL", format!("missing parameter: {name}")))
    }

    fn u32_value(&self, name: &str) -> Result<u32, CapError> {
        let raw = self.required(name)?;
        raw.parse::<u32>().map_err(|_| {
            CapError::new(
                "EINVAL",
                format!("{name} must be a non-negative integer: {raw}"),
            )
        })
    }

    /// 端口。`allow_zero` 只给 listen 用（0 = 让内核分配一个真实端口）。
    fn port(&self, name: &str, allow_zero: bool) -> Result<u16, CapError> {
        let raw = self.required(name)?;
        let port = raw.parse::<u16>().map_err(|_| {
            CapError::new(
                "EINVAL",
                format!("{name} must be an integer in 0..65535: {raw}"),
            )
        })?;
        if port == 0 && !allow_zero {
            return Err(CapError::new("EINVAL", format!("{name} must not be 0")));
        }
        Ok(port)
    }

    /// 毫秒数：缺省用 `default`，超过 `max` 截到 `max`，负数/非数字报 EINVAL。
    fn milliseconds(&self, name: &str, default: u64, max: u64) -> Result<u64, CapError> {
        match self.get(name) {
            None => Ok(default),
            Some(raw) => {
                let value = raw.parse::<i64>().map_err(|_| {
                    CapError::new(
                        "EINVAL",
                        format!("{name} must be an integer number of milliseconds: {raw}"),
                    )
                })?;
                if value < 0 {
                    return Err(CapError::new(
                        "EINVAL",
                        format!("{name} must not be negative: {raw}"),
                    ));
                }
                Ok((value as u64).min(max))
            }
        }
    }

    fn flag(&self, name: &str, default: bool) -> Result<bool, CapError> {
        match self.get(name) {
            None => Ok(default),
            Some("1") | Some("true") | Some("yes") => Ok(true),
            Some("0") | Some("false") | Some("no") => Ok(false),
            Some(other) => Err(CapError::new(
                "EINVAL",
                format!("{name} must be true or false: {other}"),
            )),
        }
    }

    fn host(&self, default: Ipv4Addr) -> Result<Ipv4Addr, CapError> {
        match self.get("host") {
            None => Ok(default),
            Some("localhost") => Ok(Ipv4Addr::LOCALHOST),
            Some(raw) => raw.parse::<Ipv4Addr>().map_err(|_| {
                CapError::new(
                    "EINVAL",
                    format!(
                        "host only accepts IPv4 literals or localhost (guest loopback only): {raw}"
                    ),
                )
            }),
        }
    }
}

/// token 的随机种子：时间 + pid。token 不是凭证，只要不同 capd 实例的 token 不会
/// 撞（撞了也只是"接错连接"这种内部错误，不是安全问题）。
fn seed_rng() -> u64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    nanos ^ (u64::from(std::process::id()) << 32) ^ 0x9e37_79b9_7f4a_7c15
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Shutdown;
    use std::sync::mpsc;

    /// 起一个回环 echo 服务（单连接），返回端口与 join 柄。
    fn spawn_echo_server() -> (u16, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind echo");
        let port = listener.local_addr().expect("echo addr").port();
        let handle = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut buffer = [0u8; 64];
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        if stream.write_all(&buffer[..read]).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        (port, handle)
    }

    /// 回环上的一对已连接 socket：`(客户端, 服务端)`。
    fn connected_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind pair");
        let address = listener.local_addr().expect("pair addr");
        let accepted = std::thread::spawn(move || listener.accept().expect("accept pair").0);
        let client = TcpStream::connect(address).expect("connect pair");
        let server = accepted.join().expect("join accept");
        (client, server)
    }

    fn make_request(path: &str, query: &[(&str, &str)], body: &[u8]) -> Request {
        Request {
            method: if body.is_empty() {
                "GET".to_string()
            } else {
                "POST".to_string()
            },
            path: path.to_string(),
            query: query
                .iter()
                .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
                .collect(),
            body: body.to_vec(),
            keep_alive: true,
        }
    }

    fn reply_json(reply: &Reply) -> Value {
        json::parse(&reply.body).expect("reply is json")
    }

    fn reply_field<'a>(reply: &'a Value, key: &str) -> &'a Value {
        reply
            .get(key)
            .unwrap_or_else(|| panic!("reply is missing field {key}"))
    }

    #[test]
    fn io_errors_map_to_node_errno_names() {
        let refused = io::Error::new(io::ErrorKind::ConnectionRefused, "refused");
        assert_eq!(io_code(&refused), "ECONNREFUSED");
        let reset = io::Error::new(io::ErrorKind::ConnectionReset, "reset");
        assert_eq!(io_code(&reset), "ECONNRESET");
        let timeout = io::Error::new(io::ErrorKind::TimedOut, "timeout");
        assert_eq!(io_code(&timeout), "ETIMEDOUT");
        let in_use = io::Error::new(io::ErrorKind::AddrInUse, "in use");
        assert_eq!(io_code(&in_use), "EADDRINUSE");
        let unreachable = io::Error::new(io::ErrorKind::NetworkUnreachable, "unreachable");
        assert_eq!(io_code(&unreachable), "ENETUNREACH");
        assert_eq!(cap_error(timeout).code, "ETIMEDOUT");
    }

    #[test]
    fn tokens_are_hex_and_unique() {
        let service = TcpService::new();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..1000 {
            let token = service.fresh_token();
            assert_eq!(token.len(), 32);
            assert!(token.bytes().all(|byte| byte.is_ascii_hexdigit()));
            assert!(seen.insert(token));
        }
    }

    #[test]
    fn pending_token_can_be_attached_only_once() {
        let (port, server) = spawn_echo_server();
        let service = TcpService::new();
        let info = service
            .raw_connect(Ipv4Addr::LOCALHOST, port, Duration::from_secs(2), true)
            .expect("connect");
        assert!(service.attach(&info.token).is_some());
        assert!(
            service.attach(&info.token).is_none(),
            "a token must not be attached twice"
        );
        drop(service);
        let _ = server.join();
    }

    #[test]
    fn expired_pending_is_reaped_and_never_attached() {
        let (port, server) = spawn_echo_server();
        let service = TcpService::new();
        let info = service
            .raw_connect(Ipv4Addr::LOCALHOST, port, Duration::from_secs(2), true)
            .expect("connect");
        // 把 created 拨回 TTL 之前：控制面拿到 token 后数据面一直不来。
        {
            let mut state = service.state.lock().expect("state");
            let pending = state.pending.get_mut(&info.token).expect("pending");
            pending.created = Instant::now() - PENDING_TTL - Duration::from_secs(1);
        }
        assert_eq!(service.expire_at(Instant::now()), 1);
        assert!(service.attach(&info.token).is_none());
        let _ = server.join();
    }

    #[test]
    fn close_cancels_pending_once() {
        let (port, server) = spawn_echo_server();
        let service = TcpService::new();
        let info = service
            .raw_connect(Ipv4Addr::LOCALHOST, port, Duration::from_secs(2), true)
            .expect("connect");
        assert!(service.raw_close(&info.token));
        assert!(
            !service.raw_close(&info.token),
            "the second close should return false"
        );
        assert!(service.attach(&info.token).is_none());
        let _ = server.join();
    }

    #[test]
    fn connect_roundtrips_through_guest_loopback() {
        let (port, server) = spawn_echo_server();
        let service = TcpService::new();
        let info = service
            .raw_connect(Ipv4Addr::LOCALHOST, port, Duration::from_secs(2), true)
            .expect("connect");
        let mut pending = service.attach(&info.token).expect("attach");
        pending.stream.write_all(b"ping").expect("write");
        let mut buffer = [0u8; 4];
        pending.stream.read_exact(&mut buffer).expect("read echo");
        assert_eq!(&buffer, b"ping");
        drop(pending);
        let _ = server.join();
    }

    /// 真实内核的 ECONNREFUSED 只在 guest（linux）上验证。
    ///
    /// 真实拒绝语义只在 guest（linux 内核，立即 RST）里成立：Windows 宿主连未监听的
    /// 回环端口是 SYN 超时（ETIMEDOUT），拒绝语义由 `probe/tcp.ts` 在 Alpine guest 里断言。
    #[test]
    #[cfg(target_os = "linux")]
    fn connect_to_closed_port_is_connection_refused() {
        // 拿一个刚空出来的回环端口：绑定后立刻释放，连它应当被拒。
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);
        let service = TcpService::new();
        let error = service
            .raw_connect(Ipv4Addr::LOCALHOST, port, Duration::from_secs(2), true)
            .expect_err("a closed port must be refused");
        assert_eq!(error.code, "ECONNREFUSED", "error={error:?}");
    }

    #[test]
    fn pending_limit_reports_enobufs() {
        let (port, server) = spawn_echo_server();
        let service = TcpService::new();
        {
            let mut state = service.state.lock().expect("state");
            for index in 0..MAX_PENDING {
                let (client, _peer) = connected_pair();
                state.pending.insert(
                    format!("filler{index}"),
                    Pending {
                        stream: client,
                        peer: "127.0.0.1:1".parse().expect("addr"),
                        created: Instant::now(),
                    },
                );
            }
        }
        let error = service
            .raw_connect(Ipv4Addr::LOCALHOST, port, Duration::from_secs(2), true)
            .expect_err("a full pending table must report an error");
        assert_eq!(error.code, "ENOBUFS");
        drop(service);
        let _ = server.join();
    }

    #[test]
    fn listen_port_zero_returns_real_port_and_accepts_guest_connection() {
        let service = TcpService::new();
        let (listener, address) = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 128)
            .expect("listen 0");
        assert_ne!(
            address.port(),
            0,
            "port=0 must return a real kernel-assigned port"
        );
        assert_eq!(address.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));

        let mut client = TcpStream::connect(address).expect("guest connect");
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        client
            .write_all(b"GET /inbound HTTP/1.1\r\nHost: capd\r\n\r\n")
            .expect("write request");

        let outcome = service
            .raw_accept(listener, Duration::from_millis(2000))
            .expect("accept");
        let AcceptOutcome::Token { token, peer } = outcome else {
            panic!("expected a token, got {outcome:?}");
        };
        assert_eq!(peer.port(), client.local_addr().expect("local").port());

        let mut pending = service.attach(&token).expect("attach");
        // 请求可能分多次 read 到达，累计到整条请求头再比对。
        let expected = b"GET /inbound HTTP/1.1\r\nHost: capd\r\n\r\n";
        let mut got = Vec::new();
        while got.len() < expected.len() {
            let mut buffer = [0u8; 64];
            let read = pending.stream.read(&mut buffer).expect("read request");
            assert!(read > 0, "incomplete request header: {got:?}");
            got.extend_from_slice(&buffer[..read]);
        }
        assert_eq!(&got[..expected.len()], expected);
        pending
            .stream
            .write_all(b"HTTP/1.1 204 No Content\r\n\r\n")
            .expect("write response");
        let mut response = [0u8; 26];
        client.read_exact(&mut response).expect("client read");
        assert!(response.starts_with(b"HTTP/1.1 204"));
        drop(client);
        drop(pending);
        let _ = service.raw_unlisten(listener);
    }

    #[test]
    fn listen_same_port_twice_reports_eaddrinuse() {
        let squatter = TcpListener::bind(("127.0.0.1", 0)).expect("squatter");
        let port = squatter.local_addr().expect("addr").port();
        let service = TcpService::new();
        let error = service
            .raw_listen(Ipv4Addr::LOCALHOST, port, 8)
            .expect_err("the port is already in use");
        assert_eq!(error.code, "EADDRINUSE", "error={error:?}");
        drop(squatter);
        let _ = service;
    }

    #[test]
    fn accept_times_out_after_wait_ms() {
        let service = TcpService::new();
        let (listener, _address) = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
            .expect("listen");
        let started = Instant::now();
        let outcome = service
            .raw_accept(listener, Duration::from_millis(120))
            .expect("accept");
        let elapsed = started.elapsed();
        assert!(matches!(outcome, AcceptOutcome::Timeout));
        assert!(elapsed >= Duration::from_millis(100), "elapsed={elapsed:?}");
        let _ = service.raw_unlisten(listener);
    }

    #[test]
    fn unlisten_wakes_waiter_and_frees_port() {
        let service = TcpService::new();
        let (listener, address) = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
            .expect("listen");
        let waiter = {
            let service = Arc::clone(&service);
            std::thread::spawn(move || service.raw_accept(listener, Duration::from_secs(5)))
        };
        std::thread::sleep(Duration::from_millis(50));
        assert!(service.raw_unlisten(listener));

        let outcome = waiter.join().expect("join waiter").expect("accept result");
        assert!(
            matches!(outcome, AcceptOutcome::Closed),
            "outcome={outcome:?}"
        );
        assert!(
            !service.raw_unlisten(listener),
            "closing twice should return false"
        );

        // 端口最终必须真的空出来：accept 线程被叫醒后会释放 listening socket。
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if TcpStream::connect_timeout(&address, Duration::from_millis(50)).is_err() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "the port is still connectable after unlisten: {address}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn unlisten_unknown_listener_is_false() {
        let service = TcpService::new();
        assert!(!service.raw_unlisten(424242));
    }

    #[test]
    fn accept_unknown_listener_reports_enoent() {
        let service = TcpService::new();
        let error = service
            .raw_accept(7, Duration::from_millis(10))
            .expect_err("unknown listener");
        assert_eq!(error.code, "ENOENT");
    }

    #[test]
    fn token_line_keeps_payload_from_the_same_read() {
        let mut input: &[u8] = b"deadbeef\nGET / HTTP/1.1\r\n\r\n";
        let (token, leftover) = read_token_line(&mut input).expect("token");
        assert_eq!(token, "deadbeef");
        assert_eq!(leftover, b"GET / HTTP/1.1\r\n\r\n");
    }

    #[test]
    fn token_line_is_tolerant_of_crlf() {
        let mut input: &[u8] = b"abcd\r\npayload";
        let (token, leftover) = read_token_line(&mut input).expect("token");
        assert_eq!(token, "abcd");
        assert_eq!(leftover, b"payload");
    }

    #[test]
    fn token_line_rejects_garbage() {
        let mut empty: &[u8] = b"\n";
        assert_eq!(
            read_token_line(&mut empty).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        let mut not_hex: &[u8] = b"zzz\n";
        assert_eq!(
            read_token_line(&mut not_hex).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        let mut too_long: Vec<u8> = vec![b'a'; MAX_TOKEN_LINE + 10];
        too_long.extend_from_slice(b"\n");
        let mut cursor: &[u8] = &too_long;
        assert_eq!(
            read_token_line(&mut cursor).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn token_line_reports_early_eof() {
        let mut input: &[u8] = b"deadbeef";
        assert_eq!(
            read_token_line(&mut input).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn handshake_maps_socket_timeout_to_etimedout() {
        let (mut client, _server) = connected_pair();
        client
            .set_read_timeout(Some(Duration::from_millis(80)))
            .expect("read timeout");
        let error = read_handshake(&mut client).expect_err("nobody sent a token");
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert_eq!(io_code(&error), "ETIMEDOUT");
    }

    #[test]
    fn splice_forwards_both_directions_and_half_close() {
        // 两对回环 socket：a 侧模拟运行时数据面，b 侧模拟 guest 进程。
        let (mut a_runtime, a_guest) = connected_pair();
        let (mut b_runtime, b_guest) = connected_pair();
        a_runtime
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        b_runtime
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");

        let stats = Arc::new(TcpStats::default());
        let bridge = {
            let stats = Arc::clone(&stats);
            std::thread::spawn(move || splice_bridge(a_guest, b_guest, b"prelude".to_vec(), stats))
        };

        // 1. 首包 leftover（token 行后同包到达的载荷）必须先到 guest 侧。
        let mut prelude = [0u8; 7];
        b_runtime.read_exact(&mut prelude).expect("prelude");
        assert_eq!(&prelude, b"prelude");

        // 2. 双向数据。
        a_runtime.write_all(b"to-guest").expect("a write");
        let mut buffer = [0u8; 8];
        b_runtime.read_exact(&mut buffer).expect("b read");
        assert_eq!(&buffer, b"to-guest");
        b_runtime.write_all(b"to-node").expect("b write");
        let mut buffer = [0u8; 7];
        a_runtime.read_exact(&mut buffer).expect("a read");
        assert_eq!(&buffer, b"to-node");

        // 3. a 半关写端 → b 读到 EOF，但 b→a 方向还能发。
        a_runtime
            .shutdown(Shutdown::Write)
            .expect("shutdown a write");
        let mut eof = [0u8; 4];
        let read = b_runtime.read(&mut eof).expect("b read eof");
        assert_eq!(read, 0, "b must read EOF after a half-closes");
        b_runtime.write_all(b"still").expect("b write after a eof");
        let mut buffer = [0u8; 5];
        a_runtime
            .read_exact(&mut buffer)
            .expect("a read after own half close");
        assert_eq!(&buffer, b"still");

        // 4. b 也半关 → a 读到 EOF，splice 结束。
        b_runtime
            .shutdown(Shutdown::Write)
            .expect("shutdown b write");
        let read = a_runtime.read(&mut eof).expect("a read eof");
        assert_eq!(read, 0);
        bridge.join().expect("bridge thread");
        assert!(stats.bytes_to_guest.load(Ordering::Relaxed) >= 15);
        assert!(stats.bytes_from_guest.load(Ordering::Relaxed) >= 12);
    }

    #[test]
    fn splice_cleans_up_when_one_side_resets() {
        let (a_runtime, a_guest) = connected_pair();
        let (mut b_runtime, b_guest) = connected_pair();
        a_runtime
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        b_runtime
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        let stats = Arc::new(TcpStats::default());
        let bridge = {
            let stats = Arc::clone(&stats);
            std::thread::spawn(move || splice_bridge(a_guest, b_guest, Vec::new(), stats))
        };
        // RST 一侧：a_runtime 直接以 SO_LINGER=0 关闭太依赖平台；用 shutdown(Both) 让
        // 两个方向都变成 EOF/错误，splice 必须把两边都收掉，不留下挂死的线程。
        a_runtime.shutdown(Shutdown::Both).expect("shutdown a");
        b_runtime.write_all(b"x").ok();
        b_runtime.shutdown(Shutdown::Both).expect("shutdown b");
        bridge.join().expect("bridge thread");
        assert!(
            stats.splice_ends.load(Ordering::Relaxed) == 0,
            "splice itself does not count splice_ends (the caller records it)"
        );
    }

    #[test]
    fn tcp_paths_are_recognized() {
        assert!(is_tcp_path("/tcp-connect"));
        assert!(is_tcp_path("/tcp-accept"));
        assert!(!is_tcp_path("/stat"));
        assert!(!is_tcp_path("/tcp"));
    }

    #[test]
    fn connect_endpoint_without_data_plane_is_enodev() {
        let service = TcpService::new();
        let reply = service.handle(&make_request(
            "/tcp-connect",
            &[],
            br#"{"host":"127.0.0.1","port":1234}"#,
        ));
        assert_eq!(reply.status, 500);
        assert!(reply.error);
        let body = reply_json(&reply);
        assert_eq!(reply_field(&body, "code").as_str(), Some("ENODEV"));
    }

    #[test]
    fn connect_endpoint_validates_params_before_data_plane() {
        let service = TcpService::new();
        let reply = service.handle(&make_request("/tcp-connect", &[("port", "70000")], b""));
        assert_eq!(reply.status, 500);
        let body = reply_json(&reply);
        assert_eq!(reply_field(&body, "code").as_str(), Some("EINVAL"));

        let reply = service.handle(&make_request("/tcp-connect", &[("port", "0")], b""));
        let body = reply_json(&reply);
        assert_eq!(reply_field(&body, "code").as_str(), Some("EINVAL"));

        let reply = service.handle(&make_request(
            "/tcp-connect",
            &[("port", "1234"), ("host", "example.com")],
            b"",
        ));
        let body = reply_json(&reply);
        assert_eq!(reply_field(&body, "code").as_str(), Some("EINVAL"));
    }

    #[test]
    fn close_and_unlisten_report_enoent_for_unknown_ids() {
        let service = TcpService::new();
        let reply = service.handle(&make_request("/tcp-close", &[], br#"{"token":"deadbeef"}"#));
        assert_eq!(
            reply_json(&reply).get("code").and_then(Value::as_str),
            Some("ENOENT")
        );
        let reply = service.handle(&make_request("/tcp-unlisten", &[("listener", "9")], b""));
        assert_eq!(
            reply_json(&reply).get("code").and_then(Value::as_str),
            Some("ENOENT")
        );
        let reply = service.handle(&make_request("/tcp-close", &[], b""));
        assert_eq!(
            reply_json(&reply).get("code").and_then(Value::as_str),
            Some("EINVAL")
        );
    }

    #[test]
    fn stats_endpoint_reports_registry_state() {
        let service = TcpService::new();
        let reply = service.handle(&make_request("/tcp-stats", &[], b""));
        assert_eq!(reply.status, 200);
        let body = reply_json(&reply);
        assert!(body.get("pending").is_some());
        assert!(body.get("listeners").is_some());
        assert!(body.get("stats").is_some());
    }

    #[test]
    fn unknown_tcp_endpoint_is_404() {
        let service = TcpService::new();
        let reply = service.handle(&make_request("/tcp-nope", &[], b""));
        assert_eq!(reply.status, 404);
    }

    /// 打开 data_plane 标志（宿主上没有 vsock），验证端点层的成功路径与 JSON 形状。
    fn service_with_fake_data_plane() -> Arc<TcpService> {
        let service = TcpService::new();
        service.data_plane.store(true, Ordering::Relaxed);
        service
    }

    #[test]
    fn listen_accept_and_close_endpoints_work_through_http_shapes() {
        let service = service_with_fake_data_plane();
        let reply = service.handle(&make_request("/tcp-listen", &[], br#"{"port":0}"#));
        assert_eq!(
            reply.status,
            200,
            "body={}",
            String::from_utf8_lossy(&reply.body)
        );
        let body = reply_json(&reply);
        let listener = match reply_field(&body, "listener") {
            Value::Number(number) => *number as u32,
            other => panic!("listener is not a number: {other:?}"),
        };
        let port = match reply_field(&body, "port") {
            Value::Number(number) => *number as u16,
            other => panic!("port is not a number: {other:?}"),
        };
        assert_ne!(port, 0);

        // guest 连上来，长轮询立刻返回 token。
        let mut client = TcpStream::connect(("127.0.0.1", port)).expect("guest connect");
        client.write_all(b"hello").expect("client write");
        let listener_text = listener.to_string();
        let reply = service.handle(&make_request(
            "/tcp-accept",
            &[("listener", listener_text.as_str()), ("waitMs", "2000")],
            b"",
        ));
        assert_eq!(
            reply.status,
            200,
            "body={}",
            String::from_utf8_lossy(&reply.body)
        );
        let body = reply_json(&reply);
        let token = reply_field(&body, "token")
            .as_str()
            .expect("token")
            .to_string();

        // accept 只交 token，不取走 pending：数据面还没接入前 /tcp-close 仍能取消它。
        let reply = service.handle(&make_request(
            "/tcp-close",
            &[],
            format!("{{\"token\":{}}}", json_string(&token)).as_bytes(),
        ));
        assert_eq!(reply.status, 204);
        let reply = service.handle(&make_request(
            "/tcp-close",
            &[],
            format!("{{\"token\":{}}}", json_string(&token)).as_bytes(),
        ));
        assert_eq!(reply.status, 500);

        let reply = service.handle(&make_request(
            "/tcp-unlisten",
            &[("listener", listener_text.as_str())],
            b"",
        ));
        assert_eq!(reply.status, 204);
    }

    #[test]
    fn accept_endpoint_returns_204_when_nothing_arrives() {
        let service = service_with_fake_data_plane();
        let reply = service.handle(&make_request("/tcp-listen", &[], br#"{"port":0}"#));
        let body = reply_json(&reply);
        let listener = match reply_field(&body, "listener") {
            Value::Number(number) => *number as u32,
            other => panic!("listener is not a number: {other:?}"),
        };
        let listener_text = listener.to_string();
        let reply = service.handle(&make_request(
            "/tcp-accept",
            &[("listener", listener_text.as_str()), ("waitMs", "60")],
            b"",
        ));
        assert_eq!(reply.status, 204);
        let reply = service.handle(&make_request(
            "/tcp-unlisten",
            &[("listener", listener_text.as_str())],
            b"",
        ));
        assert_eq!(reply.status, 204);
    }

    #[test]
    fn close_endpoint_cancels_pending_token() {
        let (port, server) = spawn_echo_server();
        let service = service_with_fake_data_plane();
        let reply = service.handle(&make_request(
            "/tcp-connect",
            &[],
            format!("{{\"port\":{port}}}").as_bytes(),
        ));
        assert_eq!(
            reply.status,
            200,
            "body={}",
            String::from_utf8_lossy(&reply.body)
        );
        let body = reply_json(&reply);
        let token = reply_field(&body, "token")
            .as_str()
            .expect("token")
            .to_string();
        let reply = service.handle(&make_request(
            "/tcp-close",
            &[],
            format!("{{\"token\":{}}}", json_string(&token)).as_bytes(),
        ));
        assert_eq!(reply.status, 204);
        let reply = service.handle(&make_request(
            "/tcp-close",
            &[],
            format!("{{\"token\":{}}}", json_string(&token)).as_bytes(),
        ));
        assert_eq!(reply.status, 500);
        let _ = server.join();
    }

    #[test]
    fn params_merge_query_and_json_body() {
        let request = make_request(
            "/tcp-connect",
            &[("host", "127.0.0.2")],
            br#"{"port":8080,"noDelay":false}"#,
        );
        let params = Params::from_request(&request).expect("params");
        assert_eq!(params.get("host"), Some("127.0.0.2"));
        assert_eq!(params.port("port", false).expect("port"), 8080);
        assert!(!params.flag("noDelay", true).expect("flag"));
        assert_eq!(params.milliseconds("waitMs", 15, 30).expect("wait"), 15);
    }

    #[test]
    fn params_reject_bad_json() {
        let request = make_request("/tcp-connect", &[], b"{not json}");
        assert_eq!(Params::from_request(&request).unwrap_err().code, "EINVAL");
        let request = make_request("/tcp-connect", &[], b"[1,2]");
        assert_eq!(Params::from_request(&request).unwrap_err().code, "EINVAL");
    }

    #[test]
    fn accept_queue_limit_drops_connections_without_leaking_pending() {
        let service = TcpService::new();
        let (listener, address) = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
            .expect("listen");
        // 用私有的 accept_into_queue 直接灌队列直到上限。
        let runtime = {
            let state = service.state.lock().expect("state");
            Arc::clone(&state.listeners.get(&listener).expect("listener").runtime)
        };
        let mut clients = Vec::new();
        for _ in 0..(MAX_ACCEPT_QUEUE + 8) {
            let client = TcpStream::connect(address).expect("connect");
            let _ = client.set_nodelay(true);
            // 让 accept 线程先拿到这条连接：用 raw_accept 的等待来同步太绕，直接睡一下。
            clients.push(client);
        }
        // 等到 accept 线程把连接放进队列（或丢弃）。
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let (queue_len, pending_len) = {
                let state = service.state.lock().expect("state");
                (
                    state
                        .listeners
                        .get(&listener)
                        .map(|data| data.queue.len())
                        .unwrap_or(0),
                    state.pending.len(),
                )
            };
            if queue_len >= MAX_ACCEPT_QUEUE {
                assert!(pending_len <= MAX_PENDING);
                assert_eq!(
                    queue_len, MAX_ACCEPT_QUEUE,
                    "the queue must not exceed its limit"
                );
                break;
            }
            assert!(
                Instant::now() < deadline,
                "the queue did not reach its limit (currently {queue_len})"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        drop(clients);
        let _ = service.raw_unlisten(listener);
        let _ = runtime;
    }

    #[test]
    fn multiple_accept_waiters_are_woken_by_one_connection() {
        let service = TcpService::new();
        let (listener, address) = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
            .expect("listen");
        let mut waiters = Vec::new();
        for _ in 0..2 {
            let service = Arc::clone(&service);
            waiters.push(std::thread::spawn(move || {
                service.raw_accept(listener, Duration::from_millis(3000))
            }));
        }
        std::thread::sleep(Duration::from_millis(30));
        let mut client = TcpStream::connect(address).expect("connect");
        client.write_all(b"x").expect("write");

        let outcomes: Vec<AcceptOutcome> = waiters
            .into_iter()
            .map(|waiter| waiter.join().expect("join").expect("accept"))
            .collect();
        assert_eq!(outcomes.len(), 2);
        // 一条连接只会被一个 waiter 取走，另一个正常超时。
        assert_eq!(
            outcomes
                .iter()
                .filter(|outcome| matches!(outcome, AcceptOutcome::Token { .. }))
                .count(),
            1
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(|outcome| matches!(outcome, AcceptOutcome::Timeout))
                .count(),
            1
        );
        let _ = service.raw_unlisten(listener);
    }

    #[test]
    fn listener_limit_reports_emfile() {
        let service = TcpService::new();
        let mut listeners = Vec::new();
        for _ in 0..MAX_LISTENERS {
            listeners.push(
                service
                    .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
                    .expect("listen"),
            );
        }
        let error = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
            .expect_err("listener limit reached");
        assert_eq!(error.code, "EMFILE");
        for (listener, _address) in listeners {
            let _ = service.raw_unlisten(listener);
        }
    }

    #[test]
    fn stats_channel_is_sendable_across_threads() {
        // 编译期保证：splice 线程拿 Arc<TcpStats> 是安全的。
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<TcpService>();
        assert_send_sync::<TcpStats>();
        let (sender, receiver) = mpsc::channel::<u64>();
        let stats = Arc::new(TcpStats::default());
        stats.bytes_to_guest.fetch_add(7, Ordering::Relaxed);
        let clone = Arc::clone(&stats);
        std::thread::spawn(move || {
            sender
                .send(clone.bytes_to_guest.load(Ordering::Relaxed))
                .expect("send");
        });
        assert_eq!(receiver.recv().expect("recv"), 7);
    }
}
