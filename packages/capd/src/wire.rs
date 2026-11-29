//! capability 二进制帧协议（与 `packages/runtime/src/capability/wire.ts` 同一布局）。
//!
//! 24 字节头：magic 'D' / version 2 / type / flags / id u32 / opLen u16 / status u16 /
//! metaLen u32 / bodyLen u32，随后 op（request）+ meta JSON + body。
//!
//! meta 只承载标量参数，数组/对象与批量 op（statv/readv）的 JSON 都放 body；handler 只
//! 看到 op + query + body，不感知传输层。

use std::io::{self, Read, Write};

use crate::fs::Reply;
use crate::request::Request;

const MAGIC: u8 = 0x44;
const VERSION: u8 = 2;
const HEADER: usize = 24;
const TYPE_REQUEST: u8 = 0;
const TYPE_RESPONSE: u8 = 1;
const FLAG_ERROR: u8 = 1;
const FLAG_JSON: u8 = 2;
const FLAG_BINARY: u8 = 4;
const MAX_OP: usize = 0xff;
const MAX_META: usize = 16 * 1024 * 1024;
const MAX_BODY: usize = 32 * 1024 * 1024;

pub struct Frame {
    pub id: u32,
    pub op: String,
    pub meta: Vec<u8>,
    pub body: Vec<u8>,
    /// fd 属主 realm（每个运行时一个，0 = 父侧/探针）；capd 按 realm 分 fd 表。
    pub realm: u32,
}

fn read_exact_or_eof<S: Read>(stream: &mut S, buffer: &mut [u8]) -> io::Result<bool> {
    let mut filled = 0;
    while filled < buffer.len() {
        match stream.read(&mut buffer[filled..]) {
            Ok(0) => {
                if filled == 0 {
                    return Ok(false);
                }
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated capability frame",
                ));
            }
            Ok(read) => filled += read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}
fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// 读一条 request 帧；对端干净关闭返回 `Ok(None)`。
pub fn read_request<S: Read>(stream: &mut S) -> io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER];
    if !read_exact_or_eof(stream, &mut header)? {
        return Ok(None);
    }
    if header[0] != MAGIC || header[1] != VERSION || header[2] != TYPE_REQUEST {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid capability frame header: {:02x?}", &header[..8]),
        ));
    }
    let id = u32_at(&header, 4);
    let realm = u32_at(&header, 20);
    let op_len = u16_at(&header, 8) as usize;
    let meta_len = u32_at(&header, 12) as usize;
    let body_len = u32_at(&header, 16) as usize;
    if op_len == 0 || op_len > MAX_OP || meta_len > MAX_META || body_len > MAX_BODY {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "capability frame length out of range",
        ));
    }
    let mut op = vec![0u8; op_len];
    let mut meta = vec![0u8; meta_len];
    let mut body = vec![0u8; body_len];
    if !read_exact_or_eof(stream, &mut op)?
        || !read_exact_or_eof(stream, &mut meta)?
        || !read_exact_or_eof(stream, &mut body)?
    {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "incomplete capability frame payload",
        ));
    }
    Ok(Some(Frame {
        id,
        op: String::from_utf8(op)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "op is not valid UTF-8"))?,
        meta,
        body,
        realm,
    }))
}

/// meta JSON 对象 → 标量 query 对（数组/对象由 body 承载）。
fn meta_query(meta: &[u8]) -> io::Result<Vec<(String, String)>> {
    if meta.is_empty() {
        return Ok(Vec::new());
    }
    let value = crate::json::parse(meta).map_err(|error| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid meta JSON: {error}"),
        )
    })?;
    let crate::json::Value::Object(entries) = value else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "meta must be a JSON object",
        ));
    };
    let mut query = Vec::with_capacity(entries.len());
    for (key, value) in entries {
        let text = match value {
            crate::json::Value::String(text) => text,
            crate::json::Value::Number(number) => {
                if number.fract() == 0.0 && number >= i64::MIN as f64 && number <= i64::MAX as f64 {
                    format!("{}", number as i64)
                } else {
                    format!("{number}")
                }
            }
            crate::json::Value::Bool(flag) => {
                if flag {
                    "1".to_string()
                } else {
                    "0".to_string()
                }
            }
            crate::json::Value::Null => continue,
            crate::json::Value::Array(_) | crate::json::Value::Object(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "meta only supports scalar parameters",
                ));
            }
        };
        query.push((key, text));
    }
    Ok(query)
}

impl Frame {
    pub fn into_request(self) -> io::Result<Request> {
        let query = meta_query(&self.meta)?;
        Ok(Request {
            method: self.op.clone(),
            path: format!("/{}", self.op),
            query,
            body: self.body,
            keep_alive: true,
        })
    }
}

/// 写一条 response 帧（capd 的 Reply 直接映射：json/octet-stream/error 三种）。
pub fn write_reply<S: Write>(stream: &mut S, realm: u32, id: u32, reply: &Reply) -> io::Result<()> {
    let flags = (if reply.error { FLAG_ERROR } else { 0 })
        | (if reply.content_type.starts_with("application/json") {
            FLAG_JSON
        } else if reply.content_type.starts_with("application/octet-stream") {
            FLAG_BINARY
        } else {
            0
        });
    let body_len = reply.body.len();
    if body_len > MAX_BODY {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "capability response exceeds the frame limit",
        ));
    }
    let mut header = [0u8; HEADER];
    header[0] = MAGIC;
    header[1] = VERSION;
    header[2] = TYPE_RESPONSE;
    header[3] = flags;
    header[4..8].copy_from_slice(&id.to_le_bytes());
    header[8..10].copy_from_slice(&0u16.to_le_bytes());
    header[10..12].copy_from_slice(&reply.status.to_le_bytes());
    header[12..16].copy_from_slice(&0u32.to_le_bytes());
    header[16..20].copy_from_slice(&(body_len as u32).to_le_bytes());
    header[20..24].copy_from_slice(&realm.to_le_bytes());
    stream.write_all(&header)?;
    stream.write_all(&reply.body)?;
    stream.flush()
}

