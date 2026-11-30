pub mod codecs;
pub mod zip;

use codecs::{recommended_read_window, CodecState, Direction, OperatorKind, UpstreamContext};
use wasm_bindgen::prelude::*;
use zip::{parse_central_directory, parse_eocd, parse_local_header_size, StreamingZipInflator};

pub const MAX_ARENA_BYTES: usize = 1024 * 1024 * 1024;

pub struct SlidingWindowArena {
    buffer: Vec<u8>,
}

impl SlidingWindowArena {
    #[inline]
    pub fn new(initial_bytes: usize) -> Self {
        let clamped = initial_bytes.min(MAX_ARENA_BYTES);
        let mut buffer = Vec::new();
        if clamped > 0 {
            let _ = buffer.try_reserve_exact(clamped);
        }
        Self { buffer }
    }

    #[inline]
    pub fn max_bytes(&self) -> usize {
        MAX_ARENA_BYTES
    }

    #[inline]
    pub fn ensure(&mut self, bytes: usize) {
        let target = bytes.min(MAX_ARENA_BYTES);
        if target > self.buffer.capacity() {
            let _ = self.buffer.try_reserve_exact(target - self.buffer.len());
        }
    }
}

#[wasm_bindgen]
pub fn recommended_chunk_bytes(
    operator: &str,
    direction: &str,
    arena_bytes: u32,
) -> Result<u32, JsValue> {
    let op = OperatorKind::from_str(operator).map_err(|e| JsValue::from_str(e))?;
    let dir = Direction::from_str(direction).map_err(|e| JsValue::from_str(e))?;
    let budget = if arena_bytes == 0 {
        MAX_ARENA_BYTES
    } else {
        arena_bytes as usize
    };
    Ok(recommended_read_window(op, dir, budget) as u32)
}

#[wasm_bindgen]
pub fn transform_once(
    operator: &str,
    direction: &str,
    upstream_context: &str,
    input: &[u8],
) -> Result<Vec<u8>, JsValue> {
    let op = OperatorKind::from_str(operator).map_err(|e| JsValue::from_str(e))?;
    let dir = Direction::from_str(direction).map_err(|e| JsValue::from_str(e))?;
    let ctx = UpstreamContext::from_str(upstream_context);
    let mut state = CodecState::new(op, dir, ctx);
    let mut out = state.update(input).map_err(|e| JsValue::from_str(&e))?;
    let tail = state.finish().map_err(|e| JsValue::from_str(&e))?;
    if !tail.is_empty() {
        out.extend_from_slice(&tail);
    }
    Ok(out)
}

#[wasm_bindgen]
pub struct StreamProcessor {
    state: CodecState,
    arena: SlidingWindowArena,
}

#[wasm_bindgen]
impl StreamProcessor {
    #[wasm_bindgen(constructor)]
    pub fn new(
        operator: &str,
        direction: &str,
        upstream_context: &str,
        initial_arena_bytes: u32,
    ) -> Result<StreamProcessor, JsValue> {
        let op = OperatorKind::from_str(operator).map_err(|e| JsValue::from_str(e))?;
        let dir = Direction::from_str(direction).map_err(|e| JsValue::from_str(e))?;
        let ctx = UpstreamContext::from_str(upstream_context);
        Ok(Self {
            state: CodecState::new(op, dir, ctx),
            arena: SlidingWindowArena::new(initial_arena_bytes as usize),
        })
    }

    pub fn update(&mut self, chunk: &[u8]) -> Result<Vec<u8>, JsValue> {
        if chunk.len() > self.arena.max_bytes() {
            return Err(JsValue::from_str("Chunk exceeds 1 GiB WASM arena ceiling"));
        }
        self.arena.ensure(chunk.len());
        self.state.update(chunk).map_err(|e| JsValue::from_str(&e))
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, JsValue> {
        self.state.finish().map_err(|e| JsValue::from_str(&e))
    }
}

fn push_u64_dec(mut v: u64, out: &mut String) {
    let mut buf = [0u8; 20];
    let mut i = 20;
    if v == 0 {
        out.push('0');
        return;
    }
    while v > 0 {
        i -= 1;
        buf[i] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    out.push_str(unsafe { core::str::from_utf8_unchecked(&buf[i..]) });
}

fn push_escaped_json(s: &str, out: &mut String) {
    for &b in s.as_bytes() {
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            0..=0x1F => {
                const H: &[u8; 16] = b"0123456789abcdef";
                out.push_str("\\u00");
                out.push(H[(b >> 4) as usize] as char);
                out.push(H[(b & 0xF) as usize] as char);
            }
            _ => out.push(b as char),
        }
    }
}

#[wasm_bindgen]
pub fn zip_parse_eocd_json(tail: &[u8], archive_size: f64) -> Result<String, JsValue> {
    let info = parse_eocd(tail, archive_size as u64).map_err(|e| JsValue::from_str(e))?;
    let mut out = String::with_capacity(96);
    out.push_str("{\"totalEntries\":");
    push_u64_dec(info.total_entries as u64, &mut out);
    out.push_str(",\"cdSize\":");
    push_u64_dec(info.cd_size, &mut out);
    out.push_str(",\"cdOffset\":");
    push_u64_dec(info.cd_offset, &mut out);
    out.push_str(",\"isZip64\":");
    out.push_str(if info.is_zip64 { "true}" } else { "false}" });
    Ok(out)
}

#[wasm_bindgen]
pub fn zip_parse_central_directory_json(cd_bytes: &[u8]) -> Result<String, JsValue> {
    let entries = parse_central_directory(cd_bytes).map_err(|e| JsValue::from_str(e))?;
    let mut json = String::with_capacity(entries.len() * 128 + 2);
    json.push('[');
    for (idx, e) in entries.iter().enumerate() {
        if idx > 0 {
            json.push(',');
        }
        json.push_str("{\"name\":\"");
        push_escaped_json(&e.name, &mut json);
        json.push_str("\",\"compressionMethod\":");
        push_u64_dec(e.compression_method as u64, &mut json);
        json.push_str(",\"crc32\":");
        push_u64_dec(e.crc32 as u64, &mut json);
        json.push_str(",\"compressedSize\":");
        push_u64_dec(e.compressed_size, &mut json);
        json.push_str(",\"uncompressedSize\":");
        push_u64_dec(e.uncompressed_size, &mut json);
        json.push_str(",\"localHeaderOffset\":");
        push_u64_dec(e.local_header_offset, &mut json);
        json.push_str(",\"isDir\":");
        json.push_str(if e.is_dir { "true}" } else { "false}" });
    }
    json.push(']');
    Ok(json)
}

#[wasm_bindgen]
pub fn zip_local_header_size(header_prefix: &[u8]) -> Result<u32, JsValue> {
    parse_local_header_size(header_prefix)
        .map(|n| n as u32)
        .map_err(|e| JsValue::from_str(e))
}

#[wasm_bindgen]
pub struct ZipEntryDecompressor {
    inflator: StreamingZipInflator,
}

#[wasm_bindgen]
impl ZipEntryDecompressor {
    #[wasm_bindgen(constructor)]
    pub fn new(compression_method: u16) -> Result<ZipEntryDecompressor, JsValue> {
        let inflator =
            StreamingZipInflator::new(compression_method).map_err(|e| JsValue::from_str(e))?;
        Ok(Self { inflator })
    }

    pub fn push_chunk(&mut self, compressed: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.inflator
            .push_chunk(compressed)
            .map_err(|e| JsValue::from_str(e))
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, JsValue> {
        self.inflator.finish().map_err(|e| JsValue::from_str(e))
    }
}

#[cfg(test)]
mod tests {
    use super::codecs::{CodecState, Direction, OperatorKind, UpstreamContext};
    use super::zip::{
        parse_central_directory, parse_eocd, parse_local_header_size, StreamingZipInflator,
    };
    use flate2::write::DeflateEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn run_chunked(
        op: OperatorKind,
        dir: Direction,
        ctx: UpstreamContext,
        input: &[u8],
        chunk_size: usize,
    ) -> Vec<u8> {
        let mut st = CodecState::new(op, dir, ctx);
        let mut out = Vec::new();
        for chunk in input.chunks(chunk_size) {
            out.extend_from_slice(&st.update(chunk).expect("chunk update failed"));
        }
        out.extend_from_slice(&st.finish().expect("finish failed"));
        out
    }

    #[test]
    fn all_nine_codecs_roundtrip_and_chunk_boundary_equivalence() {
        let payload =
            "Readable Zero-Server Workbench — UTF-8: 日本語, Ω\nLine 2: |pipe| & \x00\x01\x7f bytes!"
                .as_bytes();
        let all_ops = [
            OperatorKind::Base64,
            OperatorKind::Base32,
            OperatorKind::Base58,
            OperatorKind::Base62,
            OperatorKind::Base85,
            OperatorKind::Hex,
            OperatorKind::Hexdump,
            OperatorKind::HexContent,
            OperatorKind::Binary,
        ];

        for op in all_ops {
            let single_enc = run_chunked(
                op,
                Direction::Encode,
                UpstreamContext::RawUtf8,
                payload,
                payload.len(),
            );
            for split in [1usize, 3, 7, 13] {
                let chunked_enc =
                    run_chunked(op, Direction::Encode, UpstreamContext::RawUtf8, payload, split);
                assert_eq!(single_enc, chunked_enc);
                let chunked_dec = run_chunked(
                    op,
                    Direction::Decode,
                    UpstreamContext::RawUtf8,
                    &chunked_enc,
                    split,
                );
                assert_eq!(payload, chunked_dec.as_slice());
            }
        }
    }

    #[test]
    fn hex_content_context_awareness_from_hex_and_hexdump() {
        let raw = b"GET /\x00\x0a|test|\xff";
        let as_hex = run_chunked(OperatorKind::Hex, Direction::Encode, UpstreamContext::RawUtf8, raw, 5);
        let as_hexdump = run_chunked(OperatorKind::Hexdump, Direction::Encode, UpstreamContext::RawUtf8, raw, 5);

        let direct_hc = run_chunked(OperatorKind::HexContent, Direction::Encode, UpstreamContext::RawUtf8, raw, 4);
        let from_hex_hc = run_chunked(OperatorKind::HexContent, Direction::Encode, UpstreamContext::Hex, &as_hex, 3);
        let from_hexdump_hc = run_chunked(OperatorKind::HexContent, Direction::Encode, UpstreamContext::Hexdump, &as_hexdump, 7);

        assert_eq!(direct_hc, from_hex_hc);
        assert_eq!(direct_hc, from_hexdump_hc);
        assert_eq!(String::from_utf8(direct_hc.clone()).unwrap(), "GET /|00 0a 7c|test|7c ff|");

        let restored = run_chunked(OperatorKind::HexContent, Direction::Decode, UpstreamContext::RawUtf8, &direct_hc, 3);
        assert_eq!(restored, raw);
    }

    #[test]
    fn streaming_zip_eocd_and_deflate_extraction() {
        let name = b"hello.txt";
        let plain = b"Streaming ZIP EOCD extraction inside Readable WASM! ".repeat(25);
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&plain).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut zip = Vec::new();
        zip.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&8u16.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(plain.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(name);
        zip.extend_from_slice(&compressed);

        let cd_offset = zip.len() as u32;
        zip.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&20u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&8u16.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(plain.len() as u32).to_le_bytes());
        zip.extend_from_slice(&(name.len() as u16).to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(&0u32.to_le_bytes());
        zip.extend_from_slice(name);

        let cd_size = (zip.len() as u32) - cd_offset;
        zip.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&1u16.to_le_bytes());
        zip.extend_from_slice(&cd_size.to_le_bytes());
        zip.extend_from_slice(&cd_offset.to_le_bytes());
        zip.extend_from_slice(&0u16.to_le_bytes());

        let eocd = parse_eocd(&zip, zip.len() as u64).unwrap();
        let cd_slice = &zip[eocd.cd_offset as usize..(eocd.cd_offset + eocd.cd_size) as usize];
        let entries = parse_central_directory(cd_slice).unwrap();
        let lh_off = entries[0].local_header_offset as usize;
        let lh_size = parse_local_header_size(&zip[lh_off..lh_off + 30]).unwrap();
        let data_start = lh_off + lh_size;
        let data_end = data_start + entries[0].compressed_size as usize;

        let mut inflator = StreamingZipInflator::new(entries[0].compression_method).unwrap();
        let mut extracted = Vec::new();
        for chunk in zip[data_start..data_end].chunks(17) {
            extracted.extend_from_slice(&inflator.push_chunk(chunk).unwrap());
        }
        extracted.extend_from_slice(&inflator.finish().unwrap());
        assert_eq!(extracted, plain);
    }
}
