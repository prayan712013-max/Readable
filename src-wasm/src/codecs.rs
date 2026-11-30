#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OperatorKind {
    Base64,
    Base32,
    Base58,
    Base62,
    Base85,
    Hex,
    Hexdump,
    HexContent,
    Binary,
}

impl OperatorKind {
    pub fn from_str(id: &str) -> Result<Self, &'static str> {
        match id {
            "base64" => Ok(Self::Base64),
            "base32" => Ok(Self::Base32),
            "base58" => Ok(Self::Base58),
            "base62" => Ok(Self::Base62),
            "base85" => Ok(Self::Base85),
            "hex" => Ok(Self::Hex),
            "hexdump" => Ok(Self::Hexdump),
            "hex_content" | "hex-content" | "hexcontent" => Ok(Self::HexContent),
            "binary" => Ok(Self::Binary),
            _ => Err("Unknown operator block"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Encode,
    Decode,
}

impl Direction {
    pub fn from_str(dir: &str) -> Result<Self, &'static str> {
        match dir {
            "encode" | "right" | "->" | "→" => Ok(Self::Encode),
            "decode" | "left" | "<-" | "←" => Ok(Self::Decode),
            _ => Err("Invalid direction"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UpstreamContext {
    RawUtf8,
    Hex,
    Hexdump,
}

impl UpstreamContext {
    pub fn from_str(ctx: &str) -> Self {
        match ctx {
            "hex" => Self::Hex,
            "hexdump" => Self::Hexdump,
            _ => Self::RawUtf8,
        }
    }
}

#[derive(Clone)]
pub struct CarryoverBuffer {
    buf: [u8; 16],
    len: usize,
}

impl CarryoverBuffer {
    #[inline(always)]
    pub const fn new() -> Self {
        Self { buf: [0u8; 16], len: 0 }
    }
    #[inline(always)]
    pub fn len(&self) -> usize {
        self.len
    }
    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    #[inline(always)]
    pub fn as_slice(&self) -> &[u8] {
        &self.buf[..self.len]
    }
    #[inline(always)]
    pub fn clear(&mut self) {
        self.len = 0;
    }
    #[inline(always)]
    pub fn push(&mut self, byte: u8) -> Result<(), String> {
        if self.len >= 16 {
            return Err("Carryover overflow".into());
        }
        self.buf[self.len] = byte;
        self.len += 1;
        Ok(())
    }
    #[inline(always)]
    pub fn set_from_slice(&mut self, data: &[u8]) -> Result<(), String> {
        if data.len() > 16 {
            return Err("Carryover slice > 16 bytes".into());
        }
        self.buf[..data.len()].copy_from_slice(data);
        self.len = data.len();
        Ok(())
    }
}

pub fn recommended_read_window(op: OperatorKind, dir: Direction, arena_bytes: usize) -> usize {
    let factor = match (op, dir) {
        (OperatorKind::Binary, Direction::Encode) => 9.0,
        (OperatorKind::Hexdump, Direction::Encode) => 5.0,
        (OperatorKind::HexContent, Direction::Encode) => 4.0,
        (OperatorKind::Hex, Direction::Encode) => 2.0,
        (OperatorKind::Base32, Direction::Encode) => 1.65,
        (OperatorKind::Base58, Direction::Encode) => 1.45,
        (OperatorKind::Base62, Direction::Encode) => 1.40,
        (OperatorKind::Base64, Direction::Encode) => 1.35,
        (OperatorKind::Base85, Direction::Encode) => 1.28,
        (_, Direction::Decode) => 1.0,
    };
    let raw = (((arena_bytes as f64) * 0.95) / factor) as usize;
    raw.clamp(16 * 1024, arena_bytes) & !15
}

const B64_ALP: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B32_ALP: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const B58_ALP: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B62_ALP: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";
const POW85: [u32; 5] = [52_200_625, 614_125, 7_225, 85, 1];

const fn build_b64_dec() -> [u8; 256] {
    let mut t = [0xFFu8; 256];
    let mut i = 0;
    while i < 26 {
        t[b'A' as usize + i] = i as u8;
        t[b'a' as usize + i] = (26 + i) as u8;
        i += 1;
    }
    let mut d = 0;
    while d < 10 {
        t[b'0' as usize + d] = (52 + d) as u8;
        d += 1;
    }
    t[b'+' as usize] = 62;
    t[b'-' as usize] = 62;
    t[b'/' as usize] = 63;
    t[b'_' as usize] = 63;
    t
}

const fn build_b32_dec() -> [u8; 256] {
    let mut t = [0xFFu8; 256];
    let mut i = 0;
    while i < 26 {
        t[b'A' as usize + i] = i as u8;
        t[b'a' as usize + i] = i as u8;
        i += 1;
    }
    let mut d = 0;
    while d < 6 {
        t[b'2' as usize + d] = (26 + d) as u8;
        d += 1;
    }
    t
}

const fn build_hex_dec() -> [u8; 256] {
    let mut t = [0xFFu8; 256];
    let mut i = 0;
    while i < 10 {
        t[b'0' as usize + i] = i as u8;
        i += 1;
    }
    let mut j = 0;
    while j < 6 {
        t[b'a' as usize + j] = (10 + j) as u8;
        t[b'A' as usize + j] = (10 + j) as u8;
        j += 1;
    }
    t
}

const fn build_b58_dec() -> [u8; 256] {
    let mut t = [0xFFu8; 256];
    let mut i = 0;
    while i < 58 {
        t[B58_ALP[i] as usize] = i as u8;
        i += 1;
    }
    t
}

const fn build_b62_dec() -> [u8; 256] {
    let mut t = [0xFFu8; 256];
    let mut i = 0;
    while i < 62 {
        t[B62_ALP[i] as usize] = i as u8;
        i += 1;
    }
    t
}

const fn build_bin_table() -> [[u8; 8]; 256] {
    let mut table = [[b'0'; 8]; 256];
    let mut val = 0;
    while val < 256 {
        let mut bit = 0;
        while bit < 8 {
            if ((val >> (7 - bit)) & 1) == 1 {
                table[val][bit] = b'1';
            }
            bit += 1;
        }
        val += 1;
    }
    table
}

const B64_DEC: [u8; 256] = build_b64_dec();
const B32_DEC: [u8; 256] = build_b32_dec();
const HEX_DEC: [u8; 256] = build_hex_dec();
const B58_DEC: [u8; 256] = build_b58_dec();
const B62_DEC: [u8; 256] = build_b62_dec();
const BIN_TAB: [[u8; 8]; 256] = build_bin_table();

#[inline(always)]
fn b64_triple(b0: u8, b1: u8, b2: u8) -> [u8; 4] {
    let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
    [
        B64_ALP[((n >> 18) & 0x3F) as usize],
        B64_ALP[((n >> 12) & 0x3F) as usize],
        B64_ALP[((n >> 6) & 0x3F) as usize],
        B64_ALP[(n & 0x3F) as usize],
    ]
}

fn b64_enc_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(((carry.len() + input.len()) / 3) * 4 + 4);
    let mut idx = 0usize;
    if !carry.is_empty() {
        let need = 3 - carry.len();
        if input.len() < need {
            for &b in input {
                carry.push(b)?;
            }
            return Ok(out);
        }
        let mut tri = [0u8; 3];
        let clen = carry.len();
        tri[..clen].copy_from_slice(carry.as_slice());
        tri[clen..3].copy_from_slice(&input[..need]);
        carry.clear();
        out.extend_from_slice(&b64_triple(tri[0], tri[1], tri[2]));
        idx = need;
    }
    let chunks = input[idx..].chunks_exact(3);
    let rem = chunks.remainder();
    for c in chunks {
        out.extend_from_slice(&b64_triple(c[0], c[1], c[2]));
    }
    if !rem.is_empty() {
        carry.set_from_slice(rem)?;
    }
    Ok(out)
}

fn b64_enc_finish(carry: &mut CarryoverBuffer) -> Vec<u8> {
    let s = carry.as_slice();
    let out = match s.len() {
        1 => {
            let n = (s[0] as u32) << 16;
            vec![
                B64_ALP[((n >> 18) & 0x3F) as usize],
                B64_ALP[((n >> 12) & 0x3F) as usize],
                b'=',
                b'=',
            ]
        }
        2 => {
            let n = ((s[0] as u32) << 16) | ((s[1] as u32) << 8);
            vec![
                B64_ALP[((n >> 18) & 0x3F) as usize],
                B64_ALP[((n >> 12) & 0x3F) as usize],
                B64_ALP[((n >> 6) & 0x3F) as usize],
                b'=',
            ]
        }
        _ => Vec::new(),
    };
    carry.clear();
    out
}

#[inline]
fn b64_dec_quad(q: [u8; 4], out: &mut Vec<u8>) -> Result<(), String> {
    let v0 = B64_DEC[q[0] as usize];
    let v1 = B64_DEC[q[1] as usize];
    if (v0 | v1) == 0xFF {
        return Err("Invalid Base64 sequence".into());
    }
    if q[2] == b'=' {
        if q[3] != b'=' {
            return Err("Invalid Base64 padding".into());
        }
        out.push((v0 << 2) | (v1 >> 4));
        return Ok(());
    }
    let v2 = B64_DEC[q[2] as usize];
    if v2 == 0xFF {
        return Err("Invalid Base64 character".into());
    }
    if q[3] == b'=' {
        out.extend_from_slice(&[(v0 << 2) | (v1 >> 4), (v1 << 4) | (v2 >> 2)]);
        return Ok(());
    }
    let v3 = B64_DEC[q[3] as usize];
    if v3 == 0xFF {
        return Err("Invalid Base64 character".into());
    }
    out.extend_from_slice(&[(v0 << 2) | (v1 >> 4), (v1 << 4) | (v2 >> 2), (v2 << 6) | v3]);
    Ok(())
}

fn b64_dec_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(((carry.len() + input.len()) >> 2) * 3 + 3);
    let mut quad = [0u8; 4];
    let mut qlen = carry.len();
    if qlen > 0 {
        quad[..qlen].copy_from_slice(carry.as_slice());
        carry.clear();
    }
    for &b in input {
        if b.is_ascii_whitespace() {
            continue;
        }
        quad[qlen] = b;
        qlen += 1;
        if qlen == 4 {
            b64_dec_quad(quad, &mut out)?;
            qlen = 0;
        }
    }
    if qlen > 0 {
        carry.set_from_slice(&quad[..qlen])?;
    }
    Ok(out)
}

fn b64_dec_finish(carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let len = carry.len();
    if len == 0 {
        return Ok(Vec::new());
    }
    let s = carry.as_slice();
    let mut out = Vec::with_capacity(3);
    match len {
        2 => {
            let q = [s[0], s[1], b'=', b'='];
            carry.clear();
            b64_dec_quad(q, &mut out)?;
        }
        3 => {
            let q = [s[0], s[1], s[2], b'='];
            carry.clear();
            b64_dec_quad(q, &mut out)?;
        }
        _ => {
            carry.clear();
            return Err("Truncated Base64 input".into());
        }
    }
    Ok(out)
}

#[inline(always)]
fn b32_block5(b: [u8; 5]) -> [u8; 8] {
    [
        B32_ALP[(b[0] >> 3) as usize],
        B32_ALP[(((b[0] & 0x07) << 2) | (b[1] >> 6)) as usize],
        B32_ALP[((b[1] >> 1) & 0x1F) as usize],
        B32_ALP[(((b[1] & 0x01) << 4) | (b[2] >> 4)) as usize],
        B32_ALP[(((b[2] & 0x0F) << 1) | (b[3] >> 7)) as usize],
        B32_ALP[((b[3] >> 2) & 0x1F) as usize],
        B32_ALP[(((b[3] & 0x03) << 3) | (b[4] >> 5)) as usize],
        B32_ALP[(b[4] & 0x1F) as usize],
    ]
}

fn b32_enc_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(((carry.len() + input.len()) / 5) * 8 + 8);
    let mut idx = 0usize;
    if !carry.is_empty() {
        let need = 5 - carry.len();
        if input.len() < need {
            for &b in input {
                carry.push(b)?;
            }
            return Ok(out);
        }
        let mut blk = [0u8; 5];
        let clen = carry.len();
        blk[..clen].copy_from_slice(carry.as_slice());
        blk[clen..5].copy_from_slice(&input[..need]);
        carry.clear();
        out.extend_from_slice(&b32_block5(blk));
        idx = need;
    }
    let chunks = input[idx..].chunks_exact(5);
    let rem = chunks.remainder();
    for c in chunks {
        out.extend_from_slice(&b32_block5([c[0], c[1], c[2], c[3], c[4]]));
    }
    if !rem.is_empty() {
        carry.set_from_slice(rem)?;
    }
    Ok(out)
}

fn b32_enc_finish(carry: &mut CarryoverBuffer) -> Vec<u8> {
    let s = carry.as_slice();
    let mut out = Vec::with_capacity(8);
    if !s.is_empty() {
        let mut blk = [0u8; 5];
        blk[..s.len()].copy_from_slice(s);
        let full = b32_block5(blk);
        let keep = match s.len() {
            1 => 2,
            2 => 4,
            3 => 5,
            _ => 7,
        };
        out.extend_from_slice(&full[..keep]);
        out.resize(8, b'=');
    }
    carry.clear();
    out
}

#[inline]
fn b32_dec_oct(oct: [u8; 8], out: &mut Vec<u8>) -> Result<(), String> {
    let mut vals = [0u8; 8];
    let mut pad = 8usize;
    for (i, &c) in oct.iter().enumerate() {
        if c == b'=' {
            if pad == 8 {
                pad = i;
            }
        } else {
            if pad != 8 {
                return Err("Invalid Base32 padding".into());
            }
            let v = B32_DEC[c as usize];
            if v == 0xFF {
                return Err("Invalid Base32 character".into());
            }
            vals[i] = v;
        }
    }
    let b0 = (vals[0] << 3) | (vals[1] >> 2);
    let b1 = (vals[1] << 6) | (vals[2] << 1) | (vals[3] >> 4);
    let b2 = (vals[3] << 4) | (vals[4] >> 1);
    let b3 = (vals[4] << 7) | (vals[5] << 2) | (vals[6] >> 3);
    let b4 = (vals[6] << 5) | vals[7];
    match pad {
        8 => out.extend_from_slice(&[b0, b1, b2, b3, b4]),
        7 => out.extend_from_slice(&[b0, b1, b2, b3]),
        5 => out.extend_from_slice(&[b0, b1, b2]),
        4 => out.extend_from_slice(&[b0, b1]),
        2 => out.push(b0),
        _ => return Err("Invalid Base32 block length".into()),
    }
    Ok(())
}

fn b32_dec_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(((carry.len() + input.len()) >> 3) * 5 + 5);
    let mut oct = [0u8; 8];
    let mut olen = carry.len();
    if olen > 0 {
        oct[..olen].copy_from_slice(carry.as_slice());
        carry.clear();
    }
    for &b in input {
        if b.is_ascii_whitespace() {
            continue;
        }
        oct[olen] = b;
        olen += 1;
        if olen == 8 {
            b32_dec_oct(oct, &mut out)?;
            olen = 0;
        }
    }
    if olen > 0 {
        carry.set_from_slice(&oct[..olen])?;
    }
    Ok(out)
}

fn b32_dec_finish(carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let len = carry.len();
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut oct = [b'='; 8];
    oct[..len].copy_from_slice(carry.as_slice());
    carry.clear();
    let mut out = Vec::with_capacity(5);
    b32_dec_oct(oct, &mut out)?;
    Ok(out)
}

fn radix_encode(input: &[u8], base: u32, alp: &[u8], zero_ch: u8) -> Vec<u8> {
    if input.is_empty() {
        return Vec::new();
    }
    let lz = input.iter().take_while(|&&b| b == 0).count();
    let slice = &input[lz..];
    let mut digits = vec![0u8; (slice.len() * 138 / 100) + 1];
    let mut length = 0usize;
    for &byte in slice {
        let mut carry = byte as u32;
        let mut i = 0usize;
        for d in digits.iter_mut().rev() {
            if carry == 0 && i >= length {
                break;
            }
            carry += (*d as u32) << 8;
            *d = (carry % base) as u8;
            carry /= base;
            i += 1;
        }
        length = i;
    }
    let first = digits.iter().position(|&d| d != 0).unwrap_or(digits.len());
    let mut out = Vec::with_capacity(lz + (digits.len() - first));
    out.resize(lz, zero_ch);
    for &d in &digits[first..] {
        out.push(alp[d as usize]);
    }
    out
}

fn radix_decode(
    input: &[u8],
    base: u32,
    dec_tab: &[u8; 256],
    zero_ch: u8,
    err_msg: &'static str,
) -> Result<Vec<u8>, String> {
    let mut trimmed = Vec::with_capacity(input.len());
    for &b in input {
        if !b.is_ascii_whitespace() {
            trimmed.push(b);
        }
    }
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let lz = trimmed.iter().take_while(|&&b| b == zero_ch).count();
    let slice = &trimmed[lz..];
    let mut bytes = vec![0u8; (slice.len() * 3 / 4) + 2];
    let mut length = 0usize;
    for &ch in slice {
        let val = dec_tab[ch as usize];
        if val == 0xFF {
            return Err(err_msg.into());
        }
        let mut carry = val as u32;
        let mut i = 0usize;
        for b in bytes.iter_mut().rev() {
            if carry == 0 && i >= length {
                break;
            }
            carry += (*b as u32) * base;
            *b = (carry & 0xFF) as u8;
            carry >>= 8;
            i += 1;
        }
        length = i;
    }
    let first = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len());
    let mut out = Vec::with_capacity(lz + (bytes.len() - first));
    out.resize(lz, 0);
    out.extend_from_slice(&bytes[first..]);
    Ok(out)
}

pub struct RadixStreamEncoder {
    buf: Vec<u8>,
    framed: bool,
    emitted: bool,
    is_b58: bool,
}

impl RadixStreamEncoder {
    const LIMIT: usize = 64 * 1024;
    const FRAME: usize = 1024;

    pub fn new(is_b58: bool) -> Self {
        Self {
            buf: Vec::new(),
            framed: false,
            emitted: false,
            is_b58,
        }
    }

    #[inline]
    fn enc(&self, s: &[u8]) -> Vec<u8> {
        if self.is_b58 {
            radix_encode(s, 58, B58_ALP, b'1')
        } else {
            radix_encode(s, 62, B62_ALP, b'0')
        }
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        self.buf.extend_from_slice(input);
        if !self.framed && self.buf.len() <= Self::LIMIT {
            return Ok(Vec::new());
        }
        self.framed = true;
        let mut out = Vec::new();
        let mut offset = 0usize;
        while self.buf.len() - offset >= Self::FRAME {
            if self.emitted {
                out.push(b'\n');
            }
            out.extend_from_slice(&self.enc(&self.buf[offset..offset + Self::FRAME]));
            self.emitted = true;
            offset += Self::FRAME;
        }
        if offset > 0 {
            self.buf.drain(..offset);
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        if self.buf.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        if self.framed && self.emitted {
            out.push(b'\n');
        }
        out.extend_from_slice(&self.enc(&self.buf));
        self.buf.clear();
        Ok(out)
    }
}

pub struct RadixStreamDecoder {
    line: Vec<u8>,
    is_b58: bool,
}

impl RadixStreamDecoder {
    pub fn new(is_b58: bool) -> Self {
        Self { line: Vec::new(), is_b58 }
    }

    #[inline]
    fn dec(&self, s: &[u8]) -> Result<Vec<u8>, String> {
        if self.is_b58 {
            radix_decode(s, 58, &B58_DEC, b'1', "Invalid Base58 character")
        } else {
            radix_decode(s, 62, &B62_DEC, b'0', "Invalid Base62 character")
        }
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        for &b in input {
            if b == b'\n' {
                if !self.line.is_empty() {
                    out.extend_from_slice(&self.dec(&self.line)?);
                    self.line.clear();
                }
            } else {
                self.line.push(b);
            }
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        if self.line.is_empty() {
            return Ok(Vec::new());
        }
        let decoded = self.dec(&self.line)?;
        self.line.clear();
        Ok(decoded)
    }
}

#[inline]
fn b85_quad(b0: u8, b1: u8, b2: u8, b3: u8, out: &mut Vec<u8>) {
    let mut v = u32::from_be_bytes([b0, b1, b2, b3]);
    if v == 0 {
        out.push(b'z');
        return;
    }
    let mut chars = [0u8; 5];
    for i in (0..5).rev() {
        chars[i] = (v % 85) as u8 + 33;
        v /= 85;
    }
    out.extend_from_slice(&chars);
}

fn b85_enc_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(((carry.len() + input.len()) >> 2) * 5 + 5);
    let mut idx = 0usize;
    if !carry.is_empty() {
        let need = 4 - carry.len();
        if input.len() < need {
            for &b in input {
                carry.push(b)?;
            }
            return Ok(out);
        }
        let mut q = [0u8; 4];
        let clen = carry.len();
        q[..clen].copy_from_slice(carry.as_slice());
        q[clen..4].copy_from_slice(&input[..need]);
        carry.clear();
        b85_quad(q[0], q[1], q[2], q[3], &mut out);
        idx = need;
    }
    let chunks = input[idx..].chunks_exact(4);
    let rem = chunks.remainder();
    for c in chunks {
        b85_quad(c[0], c[1], c[2], c[3], &mut out);
    }
    if !rem.is_empty() {
        carry.set_from_slice(rem)?;
    }
    Ok(out)
}

fn b85_enc_finish(carry: &mut CarryoverBuffer) -> Vec<u8> {
    let len = carry.len();
    if len == 0 {
        return Vec::new();
    }
    let mut q = [0u8; 4];
    q[..len].copy_from_slice(carry.as_slice());
    carry.clear();
    let mut v = u32::from_be_bytes(q);
    let mut chars = [0u8; 5];
    for i in (0..5).rev() {
        chars[i] = (v % 85) as u8 + 33;
        v /= 85;
    }
    chars[..(len + 1)].to_vec()
}

pub struct Base85StreamDecoder {
    carry: CarryoverBuffer,
    started: bool,
    pending_lt: bool,
    pending_tilde: bool,
    ended: bool,
}

impl Base85StreamDecoder {
    pub fn new() -> Self {
        Self {
            carry: CarryoverBuffer::new(),
            started: false,
            pending_lt: false,
            pending_tilde: false,
            ended: false,
        }
    }

    fn dec_five(g: &[u8; 5], out: &mut Vec<u8>) -> Result<(), String> {
        let mut acc: u64 = 0;
        for (i, &c) in g.iter().enumerate() {
            if !(b'!'..=b'u').contains(&c) {
                return Err("Invalid Base85 character".into());
            }
            acc += ((c - b'!') as u64) * (POW85[i] as u64);
        }
        if acc > u32::MAX as u64 {
            return Err("Base85 block overflow".into());
        }
        out.extend_from_slice(&(acc as u32).to_be_bytes());
        Ok(())
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        if self.ended {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(((self.carry.len() + input.len()) / 5) * 4 + 4);
        let mut group = [0u8; 5];
        let mut glen = self.carry.len();
        if glen > 0 {
            group[..glen].copy_from_slice(self.carry.as_slice());
            self.carry.clear();
        }
        for &b in input {
            if b.is_ascii_whitespace() {
                continue;
            }
            if !self.started {
                if self.pending_lt {
                    self.pending_lt = false;
                    self.started = true;
                    if b == b'~' {
                        continue;
                    }
                    group[glen] = b'<';
                    glen += 1;
                } else if b == b'<' {
                    self.pending_lt = true;
                    continue;
                } else {
                    self.started = true;
                }
            }
            if self.pending_tilde {
                self.pending_tilde = false;
                if b == b'>' {
                    self.ended = true;
                    break;
                }
                return Err("Unexpected '~' in Base85".into());
            }
            if b == b'~' {
                self.pending_tilde = true;
                continue;
            }
            if b == b'z' {
                if glen != 0 {
                    return Err("Invalid 'z' inside Base85 group".into());
                }
                out.extend_from_slice(&[0u8; 4]);
                continue;
            }
            group[glen] = b;
            glen += 1;
            if glen == 5 {
                Self::dec_five(&group, &mut out)?;
                glen = 0;
            }
        }
        if glen > 0 {
            self.carry.set_from_slice(&group[..glen])?;
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        let len = self.carry.len();
        if len == 0 {
            return Ok(Vec::new());
        }
        if len == 1 {
            self.carry.clear();
            return Err("Truncated Base85 input".into());
        }
        let mut group = [b'u'; 5];
        group[..len].copy_from_slice(self.carry.as_slice());
        self.carry.clear();
        let mut tmp = Vec::with_capacity(4);
        Self::dec_five(&group, &mut tmp)?;
        tmp.truncate(len - 1);
        Ok(tmp)
    }
}

fn hex_enc_chunk(input: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; input.len() * 2];
    for (pair, &b) in out.chunks_exact_mut(2).zip(input.iter()) {
        pair[0] = HEX_LOWER[(b >> 4) as usize];
        pair[1] = HEX_LOWER[(b & 0x0F) as usize];
    }
    out
}

fn hex_dec_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((carry.len() + input.len()) >> 1);
    let mut high = if !carry.is_empty() {
        let nib = carry.as_slice()[0];
        carry.clear();
        nib
    } else {
        0xFF
    };
    let len = input.len();
    let mut i = 0usize;
    while i < len {
        let b = input[i];
        let nib = HEX_DEC[b as usize];
        if nib != 0xFF {
            if high == 0xFF {
                high = nib;
            } else {
                out.push((high << 4) | nib);
                high = 0xFF;
            }
            i += 1;
            continue;
        }
        if b.is_ascii_whitespace() || b == b':' || b == b'-' || b == b',' {
            i += 1;
            continue;
        }
        if high == 0xFF && b == b'0' && i + 1 < len && (input[i + 1] | 0x20) == b'x' {
            i += 2;
            continue;
        }
        return Err("Invalid Hex character".into());
    }
    if high != 0xFF {
        carry.push(high)?;
    }
    Ok(out)
}

fn hex_dec_finish(carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    if !carry.is_empty() {
        carry.clear();
        return Err("Odd number of hex nibbles".into());
    }
    Ok(Vec::new())
}

pub struct HexdumpStreamEncoder {
    carry: CarryoverBuffer,
    offset: u64,
    emitted: bool,
}

impl HexdumpStreamEncoder {
    pub fn new() -> Self {
        Self {
            carry: CarryoverBuffer::new(),
            offset: 0,
            emitted: false,
        }
    }

    fn fmt_line(offset: u64, bytes: &[u8], out: &mut Vec<u8>) {
        let digits = if offset <= 0xFFFF_FFFF { 8 } else { 10 };
        for s in (0..digits).rev() {
            out.push(HEX_LOWER[((offset >> (s * 4)) & 0xF) as usize]);
        }
        out.extend_from_slice(b"  ");
        for i in 0..16 {
            if i == 8 {
                out.push(b' ');
            }
            if i < bytes.len() {
                let b = bytes[i];
                out.extend_from_slice(&[
                    HEX_LOWER[(b >> 4) as usize],
                    HEX_LOWER[(b & 0x0F) as usize],
                    b' ',
                ]);
            } else {
                out.extend_from_slice(b"   ");
            }
        }
        out.extend_from_slice(b" |");
        for &b in bytes {
            out.push(if (0x20..=0x7E).contains(&b) { b } else { b'.' });
        }
        out.push(b'|');
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity((((self.carry.len() + input.len()) >> 4) + 1) * 79);
        let mut idx = 0usize;
        if !self.carry.is_empty() {
            let need = 16 - self.carry.len();
            if input.len() < need {
                for &b in input {
                    self.carry.push(b)?;
                }
                return Ok(out);
            }
            let mut line = [0u8; 16];
            let clen = self.carry.len();
            line[..clen].copy_from_slice(self.carry.as_slice());
            line[clen..16].copy_from_slice(&input[..need]);
            self.carry.clear();
            if self.emitted {
                out.push(b'\n');
            }
            Self::fmt_line(self.offset, &line, &mut out);
            self.offset += 16;
            self.emitted = true;
            idx = need;
        }
        let chunks = input[idx..].chunks_exact(16);
        let rem = chunks.remainder();
        for c in chunks {
            if self.emitted {
                out.push(b'\n');
            }
            Self::fmt_line(self.offset, c, &mut out);
            self.offset += 16;
            self.emitted = true;
        }
        if !rem.is_empty() {
            self.carry.set_from_slice(rem)?;
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Vec<u8> {
        if self.carry.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(80);
        if self.emitted {
            out.push(b'\n');
        }
        Self::fmt_line(self.offset, self.carry.as_slice(), &mut out);
        self.offset += self.carry.len() as u64;
        self.emitted = true;
        self.carry.clear();
        out
    }
}

pub struct HexdumpStreamDecoder {
    line: Vec<u8>,
}

impl HexdumpStreamDecoder {
    pub fn new() -> Self {
        Self { line: Vec::new() }
    }

    fn parse_line(raw: &[u8], out: &mut Vec<u8>) -> Result<(), String> {
        let end = raw.iter().position(|&b| b == b'|').unwrap_or(raw.len());
        let slice = &raw[..end];
        let mut i = 0usize;
        while i < slice.len() && slice[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= slice.len() {
            return Ok(());
        }
        let mut first_token = true;
        while i < slice.len() {
            while i < slice.len() && slice[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= slice.len() {
                break;
            }
            let start = i;
            while i < slice.len() && !slice[i].is_ascii_whitespace() {
                i += 1;
            }
            let mut tok = &slice[start..i];
            if first_token {
                first_token = false;
                if tok.last() == Some(&b':') {
                    tok = &tok[..tok.len() - 1];
                }
                if tok.len() >= 4 && tok.iter().all(|&b| HEX_DEC[b as usize] != 0xFF) {
                    continue;
                }
            }
            if tok.len() == 2 {
                let hi = HEX_DEC[tok[0] as usize];
                let lo = HEX_DEC[tok[1] as usize];
                if (hi | lo) == 0xFF {
                    return Err("Invalid hex byte in hexdump".into());
                }
                out.push((hi << 4) | lo);
            } else if tok.len() == 4 {
                let h0 = HEX_DEC[tok[0] as usize];
                let l0 = HEX_DEC[tok[1] as usize];
                let h1 = HEX_DEC[tok[2] as usize];
                let l1 = HEX_DEC[tok[3] as usize];
                if (h0 | l0 | h1 | l1) == 0xFF {
                    return Err("Invalid 16-bit hex group in hexdump".into());
                }
                out.extend_from_slice(&[(h0 << 4) | l0, (h1 << 4) | l1]);
            } else {
                return Err("Unexpected token in hexdump".into());
            }
        }
        Ok(())
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity((input.len() >> 2) + 16);
        for &b in input {
            if b == b'\n' {
                Self::parse_line(&self.line, &mut out)?;
                self.line.clear();
            } else if b != b'\r' {
                self.line.push(b);
            }
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        if self.line.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(16);
        Self::parse_line(&self.line, &mut out)?;
        self.line.clear();
        Ok(out)
    }
}

pub struct HexContentStreamEncoder {
    upstream: UpstreamContext,
    hex_carry: CarryoverBuffer,
    hexdump_dec: HexdumpStreamDecoder,
    in_hex: bool,
}

impl HexContentStreamEncoder {
    pub fn new(upstream: UpstreamContext) -> Self {
        Self {
            upstream,
            hex_carry: CarryoverBuffer::new(),
            hexdump_dec: HexdumpStreamDecoder::new(),
            in_hex: false,
        }
    }

    fn emit(&mut self, bytes: &[u8], out: &mut Vec<u8>) {
        for &b in bytes {
            if (0x20..=0x7E).contains(&b) && b != b'|' {
                if self.in_hex {
                    out.push(b'|');
                    self.in_hex = false;
                }
                out.push(b);
            } else {
                if self.in_hex {
                    out.push(b' ');
                } else {
                    out.push(b'|');
                    self.in_hex = true;
                }
                out.push(HEX_LOWER[(b >> 4) as usize]);
                out.push(HEX_LOWER[(b & 0x0F) as usize]);
            }
        }
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        let owned: Vec<u8>;
        let raw: &[u8] = match self.upstream {
            UpstreamContext::RawUtf8 => input,
            UpstreamContext::Hex => {
                owned = hex_dec_chunk(input, &mut self.hex_carry)?;
                &owned
            }
            UpstreamContext::Hexdump => {
                owned = self.hexdump_dec.update(input)?;
                &owned
            }
        };
        let mut out = Vec::with_capacity(raw.len() * 2 + 8);
        self.emit(raw, &mut out);
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        match self.upstream {
            UpstreamContext::RawUtf8 => {}
            UpstreamContext::Hex => {
                let tail = hex_dec_finish(&mut self.hex_carry)?;
                self.emit(&tail, &mut out);
            }
            UpstreamContext::Hexdump => {
                let tail = self.hexdump_dec.finish()?;
                self.emit(&tail, &mut out);
            }
        }
        if self.in_hex {
            out.push(b'|');
            self.in_hex = false;
        }
        Ok(out)
    }
}

pub struct HexContentStreamDecoder {
    in_pipe: bool,
    hi: u8,
}

impl HexContentStreamDecoder {
    pub fn new() -> Self {
        Self { in_pipe: false, hi: 0xFF }
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity(input.len());
        for &b in input {
            if b == b'|' {
                if self.in_pipe && self.hi != 0xFF {
                    return Err("Odd hex nibbles inside |...|".into());
                }
                self.in_pipe = !self.in_pipe;
                continue;
            }
            if self.in_pipe {
                if b.is_ascii_whitespace() {
                    continue;
                }
                let nib = HEX_DEC[b as usize];
                if nib == 0xFF {
                    return Err("Invalid hex inside |...|".into());
                }
                if self.hi == 0xFF {
                    self.hi = nib;
                } else {
                    out.push((self.hi << 4) | nib);
                    self.hi = 0xFF;
                }
            } else {
                out.push(b);
            }
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        if self.in_pipe {
            self.in_pipe = false;
            self.hi = 0xFF;
            return Err("Unterminated |...| delimiter".into());
        }
        Ok(Vec::new())
    }
}

fn bin_enc_chunk(input: &[u8], emitted_any: &mut bool) -> Vec<u8> {
    if input.is_empty() {
        return Vec::new();
    }
    let has_prev = *emitted_any;
    let mut out = vec![b' '; input.len() * 9 - usize::from(!has_prev)];
    let mut pos = usize::from(has_prev);
    for &b in input {
        out[pos..pos + 8].copy_from_slice(&BIN_TAB[b as usize]);
        pos += 9;
    }
    *emitted_any = true;
    out
}

fn bin_dec_chunk(input: &[u8], carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((carry.len() + input.len()) >> 3);
    let mut bits = [0u8; 8];
    let mut blen = carry.len();
    if blen > 0 {
        bits[..blen].copy_from_slice(carry.as_slice());
        carry.clear();
    }
    for &b in input {
        if (b & !1) == b'0' {
            bits[blen] = b;
            blen += 1;
            if blen == 8 {
                out.push(
                    ((bits[0] & 1) << 7)
                        | ((bits[1] & 1) << 6)
                        | ((bits[2] & 1) << 5)
                        | ((bits[3] & 1) << 4)
                        | ((bits[4] & 1) << 3)
                        | ((bits[5] & 1) << 2)
                        | ((bits[6] & 1) << 1)
                        | (bits[7] & 1),
                );
                blen = 0;
            }
            continue;
        }
        if b.is_ascii_whitespace() || b == b'_' || b == b',' || b == b'-' {
            continue;
        }
        return Err("Invalid Binary digit".into());
    }
    if blen > 0 {
        carry.set_from_slice(&bits[..blen])?;
    }
    Ok(out)
}

fn bin_dec_finish(carry: &mut CarryoverBuffer) -> Result<Vec<u8>, String> {
    if !carry.is_empty() {
        carry.clear();
        return Err("Incomplete 8-bit group".into());
    }
    Ok(Vec::new())
}

pub enum CodecState {
    Base64Encode(CarryoverBuffer),
    Base64Decode(CarryoverBuffer),
    Base32Encode(CarryoverBuffer),
    Base32Decode(CarryoverBuffer),
    Base58Encode(RadixStreamEncoder),
    Base58Decode(RadixStreamDecoder),
    Base62Encode(RadixStreamEncoder),
    Base62Decode(RadixStreamDecoder),
    Base85Encode(CarryoverBuffer),
    Base85Decode(Base85StreamDecoder),
    HexEncode,
    HexDecode(CarryoverBuffer),
    HexdumpEncode(HexdumpStreamEncoder),
    HexdumpDecode(HexdumpStreamDecoder),
    HexContentEncode(HexContentStreamEncoder),
    HexContentDecode(HexContentStreamDecoder),
    BinaryEncode(bool),
    BinaryDecode(CarryoverBuffer),
}

impl CodecState {
    pub fn new(op: OperatorKind, dir: Direction, upstream: UpstreamContext) -> Self {
        match (op, dir) {
            (OperatorKind::Base64, Direction::Encode) => Self::Base64Encode(CarryoverBuffer::new()),
            (OperatorKind::Base64, Direction::Decode) => Self::Base64Decode(CarryoverBuffer::new()),
            (OperatorKind::Base32, Direction::Encode) => Self::Base32Encode(CarryoverBuffer::new()),
            (OperatorKind::Base32, Direction::Decode) => Self::Base32Decode(CarryoverBuffer::new()),
            (OperatorKind::Base58, Direction::Encode) => Self::Base58Encode(RadixStreamEncoder::new(true)),
            (OperatorKind::Base58, Direction::Decode) => Self::Base58Decode(RadixStreamDecoder::new(true)),
            (OperatorKind::Base62, Direction::Encode) => Self::Base62Encode(RadixStreamEncoder::new(false)),
            (OperatorKind::Base62, Direction::Decode) => Self::Base62Decode(RadixStreamDecoder::new(false)),
            (OperatorKind::Base85, Direction::Encode) => Self::Base85Encode(CarryoverBuffer::new()),
            (OperatorKind::Base85, Direction::Decode) => Self::Base85Decode(Base85StreamDecoder::new()),
            (OperatorKind::Hex, Direction::Encode) => Self::HexEncode,
            (OperatorKind::Hex, Direction::Decode) => Self::HexDecode(CarryoverBuffer::new()),
            (OperatorKind::Hexdump, Direction::Encode) => Self::HexdumpEncode(HexdumpStreamEncoder::new()),
            (OperatorKind::Hexdump, Direction::Decode) => Self::HexdumpDecode(HexdumpStreamDecoder::new()),
            (OperatorKind::HexContent, Direction::Encode) => {
                Self::HexContentEncode(HexContentStreamEncoder::new(upstream))
            }
            (OperatorKind::HexContent, Direction::Decode) => {
                Self::HexContentDecode(HexContentStreamDecoder::new())
            }
            (OperatorKind::Binary, Direction::Encode) => Self::BinaryEncode(false),
            (OperatorKind::Binary, Direction::Decode) => Self::BinaryDecode(CarryoverBuffer::new()),
        }
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        match self {
            Self::Base64Encode(c) => b64_enc_chunk(input, c),
            Self::Base64Decode(c) => b64_dec_chunk(input, c),
            Self::Base32Encode(c) => b32_enc_chunk(input, c),
            Self::Base32Decode(c) => b32_dec_chunk(input, c),
            Self::Base58Encode(e) | Self::Base62Encode(e) => e.update(input),
            Self::Base58Decode(d) | Self::Base62Decode(d) => d.update(input),
            Self::Base85Encode(c) => b85_enc_chunk(input, c),
            Self::Base85Decode(d) => d.update(input),
            Self::HexEncode => Ok(hex_enc_chunk(input)),
            Self::HexDecode(c) => hex_dec_chunk(input, c),
            Self::HexdumpEncode(e) => e.update(input),
            Self::HexdumpDecode(d) => d.update(input),
            Self::HexContentEncode(e) => e.update(input),
            Self::HexContentDecode(d) => d.update(input),
            Self::BinaryEncode(emitted) => Ok(bin_enc_chunk(input, emitted)),
            Self::BinaryDecode(c) => bin_dec_chunk(input, c),
        }
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        match self {
            Self::Base64Encode(c) => Ok(b64_enc_finish(c)),
            Self::Base64Decode(c) => b64_dec_finish(c),
            Self::Base32Encode(c) => Ok(b32_enc_finish(c)),
            Self::Base32Decode(c) => b32_dec_finish(c),
            Self::Base58Encode(e) | Self::Base62Encode(e) => e.finish(),
            Self::Base58Decode(d) | Self::Base62Decode(d) => d.finish(),
            Self::Base85Encode(c) => Ok(b85_enc_finish(c)),
            Self::Base85Decode(d) => d.finish(),
            Self::HexEncode | Self::BinaryEncode(_) => Ok(Vec::new()),
            Self::HexDecode(c) => hex_dec_finish(c),
            Self::HexdumpEncode(e) => Ok(e.finish()),
            Self::HexdumpDecode(d) => d.finish(),
            Self::HexContentEncode(e) => e.finish(),
            Self::HexContentDecode(d) => d.finish(),
            Self::BinaryDecode(c) => bin_dec_finish(c),
        }
    }
}
