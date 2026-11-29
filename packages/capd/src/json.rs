//! 极小的 JSON 读取器：只服务请求体解析。
//!
//! 不引 `serde_json`：capd 是静态 musl、零第三方依赖的守护进程（Cargo.toml 只有 libc），
//! 要读的只是 `statv` 的 `{"paths":[...],"follow":bool}` 这类小对象。手写递归下降仍按
//! JSON 规范处理转义/数组/对象，**不能**用"字符串里找 `"paths"`"这种替代品：路径本身
//! 带引号、反斜杠、`\uXXXX` 时会被解析坏。
//!
//! 只读不写：响应仍由各端点手写字符串。嵌套深度有上限，避免畸形输入打穿线程栈。

/// 递归深度上限。正常请求体只有两层（对象 → 数组 → 字符串）。
const MAX_DEPTH: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl Value {
    /// 读对象字段；非对象或没有该字段时返回 `None`。
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Object(entries) => entries
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(value) => Some(value),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(value) => Some(*value),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Value::Array(values) => Some(values),
            _ => None,
        }
    }
}

/// 解析一个完整的 JSON 值；输入末尾只允许空白。
pub fn parse(bytes: &[u8]) -> Result<Value, String> {
    let mut parser = Parser {
        bytes,
        index: 0,
        depth: 0,
    };
    let value = parser.parse_value()?;
    parser.skip_whitespace();
    if parser.index != bytes.len() {
        return Err(format!(
            "trailing bytes after the JSON value at byte {}",
            parser.index
        ));
    }
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    index: usize,
    depth: usize,
}

impl<'a> Parser<'a> {
    fn parse_value(&mut self) -> Result<Value, String> {
        self.skip_whitespace();
        let byte = self
            .peek()
            .ok_or_else(|| "unexpected end of input".to_string())?;
        match byte {
            b'n' => {
                self.expect_literal(b"null")?;
                Ok(Value::Null)
            }
            b't' => {
                self.expect_literal(b"true")?;
                Ok(Value::Bool(true))
            }
            b'f' => {
                self.expect_literal(b"false")?;
                Ok(Value::Bool(false))
            }
            b'"' => Ok(Value::String(self.parse_string()?)),
            b'[' => self.parse_array(),
            b'{' => self.parse_object(),
            b'-' | b'0'..=b'9' => self.parse_number(),
            other => Err(format!(
                "unexpected character {:?} at byte {}",
                other as char, self.index
            )),
        }
    }

    fn parse_array(&mut self) -> Result<Value, String> {
        self.enter()?;
        self.index += 1; // '['
        let mut values = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.index += 1;
            self.depth -= 1;
            return Ok(Value::Array(values));
        }
        loop {
            values.push(self.parse_value()?);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.index += 1,
                Some(b']') => {
                    self.index += 1;
                    self.depth -= 1;
                    return Ok(Value::Array(values));
                }
                _ => return Err(format!("unterminated array at byte {}", self.index)),
            }
        }
    }

    fn parse_object(&mut self) -> Result<Value, String> {
        self.enter()?;
        self.index += 1; // '{'
        let mut entries = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.index += 1;
            self.depth -= 1;
            return Ok(Value::Object(entries));
        }
        loop {
            self.skip_whitespace();
            if self.peek() != Some(b'"') {
                return Err(format!(
                    "object key must be a string at byte {}",
                    self.index
                ));
            }
            let key = self.parse_string()?;
            self.skip_whitespace();
            if self.peek() != Some(b':') {
                return Err(format!("missing ':' at byte {}", self.index));
            }
            self.index += 1;
            let value = self.parse_value()?;
            entries.push((key, value));
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.index += 1,
                Some(b'}') => {
                    self.index += 1;
                    self.depth -= 1;
                    return Ok(Value::Object(entries));
                }
                _ => return Err(format!("unterminated object at byte {}", self.index)),
            }
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        debug_assert_eq!(self.peek(), Some(b'"'));
        self.index += 1;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let byte = self
                .peek()
                .ok_or_else(|| "unterminated string".to_string())?;
            self.index += 1;
            match byte {
                b'"' => return Ok(String::from_utf8_lossy(&out).into_owned()),
                b'\\' => {
                    let escape = self
                        .peek()
                        .ok_or_else(|| "unterminated escape sequence".to_string())?;
                    self.index += 1;
                    match escape {
                        b'"' => out.push(b'"'),
                        b'\\' => out.push(b'\\'),
                        b'/' => out.push(b'/'),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0c),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'u' => self.push_unicode_escape(&mut out)?,
                        other => return Err(format!("unknown escape \\{}", other as char)),
                    }
                }
                // JSON 不允许裸控制字符；直接拒绝，避免把终端/日志里的怪字节带进路径。
                byte if byte < 0x20 => {
                    return Err(format!("raw control character 0x{byte:02x} in string"));
                }
                byte => out.push(byte),
            }
        }
    }

    /// `\uXXXX`；成对的 UTF-16 代理项合并，单独出现时退化成替换字符。
    fn push_unicode_escape(&mut self, out: &mut Vec<u8>) -> Result<(), String> {
        let high = self.read_hex4()?;
        let code = if (0xd800..=0xdbff).contains(&high) {
            // 高代理项：后面必须是 `\uDC00`–`\uDFFF` 才算合法；否则按替换字符处理。
            if self.peek() == Some(b'\\') && self.bytes.get(self.index + 1) == Some(&b'u') {
                self.index += 2;
                let low = self.read_hex4()?;
                if (0xdc00..=0xdfff).contains(&low) {
                    0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)
                } else {
                    out.extend_from_slice("\u{fffd}".as_bytes());
                    return Ok(());
                }
            } else {
                out.extend_from_slice("\u{fffd}".as_bytes());
                return Ok(());
            }
        } else if (0xdc00..=0xdfff).contains(&high) {
            0xfffd
        } else {
            high
        };
        match char::from_u32(code) {
            Some(ch) => {
                let mut buffer = [0u8; 4];
                out.extend_from_slice(ch.encode_utf8(&mut buffer).as_bytes());
                Ok(())
            }
            None => {
                out.extend_from_slice("\u{fffd}".as_bytes());
                Ok(())
            }
        }
    }

    fn read_hex4(&mut self) -> Result<u32, String> {
        if self.index + 4 > self.bytes.len() {
            return Err("\\u escape needs 4 hex digits".to_string());
        }
        let mut value = 0u32;
        for _ in 0..4 {
            let digit = (self.bytes[self.index] as char)
                .to_digit(16)
                .ok_or_else(|| "\\u escape is not hexadecimal".to_string())?;
            value = value * 16 + digit;
            self.index += 1;
        }
        Ok(value)
    }

    fn parse_number(&mut self) -> Result<Value, String> {
        let start = self.index;
        if self.peek() == Some(b'-') {
            self.index += 1;
        }
        while matches!(
            self.peek(),
            Some(b'0'..=b'9') | Some(b'.') | Some(b'e') | Some(b'E') | Some(b'+') | Some(b'-')
        ) {
            self.index += 1;
        }
        let text = std::str::from_utf8(&self.bytes[start..self.index]).unwrap_or_default();
        text.parse::<f64>()
            .map(Value::Number)
            .map_err(|_| format!("invalid number: {text}"))
    }

    fn expect_literal(&mut self, literal: &[u8]) -> Result<(), String> {
        if self.bytes[self.index..].starts_with(literal) {
            self.index += literal.len();
            Ok(())
        } else {
            Err(format!(
                "expected {} at byte {}",
                String::from_utf8_lossy(literal),
                self.index
            ))
        }
    }

    fn enter(&mut self) -> Result<(), String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err("JSON nesting is too deep".to_string());
        }
        Ok(())
    }

    fn skip_whitespace(&mut self) {
        while matches!(
            self.peek(),
            Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r')
        ) {
            self.index += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.index).copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_statv_style_body() {
        let value = parse(br#"{"paths":["/a","/b/c"],"follow":false}"#).unwrap();
        let paths = value.get("paths").unwrap().as_array().unwrap();
        assert_eq!(paths[0].as_str(), Some("/a"));
        assert_eq!(paths[1].as_str(), Some("/b/c"));
        assert_eq!(value.get("follow").unwrap().as_bool(), Some(false));
    }

    #[test]
    fn parses_escapes_in_paths() {
        let value = parse(br#"{"paths":["a\"b\\c\n\u4e2d\u6587"]}"#).unwrap();
        let paths = value.get("paths").unwrap().as_array().unwrap();
        assert_eq!(paths[0].as_str(), Some("a\"b\\c\n中文"));
    }

    #[test]
    fn parses_surrogate_pairs() {
        // U+1F600 = \uD83D\uDE00
        let value = parse(br#"{"p":"\ud83d\ude00"}"#).unwrap();
        assert_eq!(value.get("p").unwrap().as_str(), Some("😀"));
    }

    #[test]
    fn parses_nested_and_numbers() {
        let value = parse(b"  [null, true, -12.5e2, {\"k\": []}] ").unwrap();
        let array = value.as_array().unwrap();
        assert_eq!(array[0], Value::Null);
        assert_eq!(array[1], Value::Bool(true));
        match &array[2] {
            Value::Number(number) => assert_eq!(*number, -1250.0),
            other => panic!("expected a number, got {other:?}"),
        }
    }

    #[test]
    fn rejects_broken_input() {
        assert!(parse(b"{\"paths\": [\"a\"]").is_err());
        assert!(parse(b"{\"paths\": [\"a\"]} trailing").is_err());
        assert!(parse(b"{paths: []}").is_err());
        assert!(parse(b"\"unterminated").is_err());
    }

    #[test]
    fn rejects_control_bytes_inside_strings() {
        assert!(parse(b"{\"paths\": [\"a\nb\"]}").is_err());
    }
}
