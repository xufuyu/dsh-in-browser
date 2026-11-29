/// capability handler 的请求形状。
///
/// 二进制帧（`wire.rs`）把 op 转成 `path`、meta JSON 标量转成 `query`，body 原样；
/// fs/tcp 的 handler 只依赖这个结构，不需要知道传输层是二进制帧还是别的。
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub keep_alive: bool,
}
