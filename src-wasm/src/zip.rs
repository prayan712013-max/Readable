use flate2::write::DeflateDecoder;
use std::io::Write;

const EOCD_SIG: u32 = 0x0605_4b50;
const CD_HEADER_SIG: u32 = 0x0201_4b50;
const LOCAL_HEADER_SIG: u32 = 0x0403_4b50;
const ZIP64_EOCD_LOCATOR_SIG: u32 = 0x0706_4b50;

pub struct EocdInfo {
    pub total_entries: u32,
    pub cd_size: u64,
    pub cd_offset: u64,
    pub is_zip64: bool,
}

pub struct ZipEntryMeta {
    pub name: String,
    pub compression_method: u16,
    pub crc32: u32,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
    pub local_header_offset: u64,
    pub is_dir: bool,
}

#[inline(always)]
fn u16_le(b: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([b[o], b[o + 1]])
}

#[inline(always)]
fn u32_le(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

pub fn parse_eocd(tail: &[u8], archive_size: u64) -> Result<EocdInfo, &'static str> {
    if tail.len() < 22 {
        return Err("ZIP tail too small for EOCD");
    }
    for pos in (0..=tail.len() - 22).rev() {
        if u32_le(tail, pos) == EOCD_SIG {
            let comment_len = u16_le(tail, pos + 20) as usize;
            if pos + 22 + comment_len == tail.len() {
                let entries_16 = u16_le(tail, pos + 10);
                let cd_size_32 = u32_le(tail, pos + 12);
                let cd_offset_32 = u32_le(tail, pos + 16);
                let is_zip64 = entries_16 == 0xFFFF
                    || cd_size_32 == 0xFFFF_FFFF
                    || cd_offset_32 == 0xFFFF_FFFF
                    || (pos >= 20 && u32_le(tail, pos - 20) == ZIP64_EOCD_LOCATOR_SIG);
                let cd_offset = cd_offset_32 as u64;
                let cd_size = cd_size_32 as u64;
                if !is_zip64 && cd_offset + cd_size > archive_size {
                    return Err("ZIP EOCD points outside archive bounds");
                }
                return Ok(EocdInfo {
                    total_entries: entries_16 as u32,
                    cd_size,
                    cd_offset,
                    is_zip64,
                });
            }
        }
    }
    Err("Could not locate ZIP EOCD signature")
}

pub fn parse_central_directory(cd: &[u8]) -> Result<Vec<ZipEntryMeta>, &'static str> {
    let mut entries = Vec::new();
    let mut pos = 0usize;
    while pos + 46 <= cd.len() {
        if u32_le(cd, pos) != CD_HEADER_SIG {
            break;
        }
        let compression_method = u16_le(cd, pos + 10);
        let crc32 = u32_le(cd, pos + 16);
        let compressed_size = u32_le(cd, pos + 20) as u64;
        let uncompressed_size = u32_le(cd, pos + 24) as u64;
        let name_len = u16_le(cd, pos + 28) as usize;
        let extra_len = u16_le(cd, pos + 30) as usize;
        let comment_len = u16_le(cd, pos + 32) as usize;
        let local_header_offset = u32_le(cd, pos + 42) as u64;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        if name_end > cd.len() {
            return Err("Truncated ZIP Central Directory filename");
        }
        let name = String::from_utf8_lossy(&cd[name_start..name_end]).into_owned();
        let is_dir = name.ends_with('/');
        entries.push(ZipEntryMeta {
            name,
            compression_method,
            crc32,
            compressed_size,
            uncompressed_size,
            local_header_offset,
            is_dir,
        });
        pos = name_end + extra_len + comment_len;
    }
    Ok(entries)
}

pub fn parse_local_header_size(header: &[u8]) -> Result<usize, &'static str> {
    if header.len() < 30 {
        return Err("Local File Header slice < 30 bytes");
    }
    if u32_le(header, 0) != LOCAL_HEADER_SIG {
        return Err("Invalid ZIP Local File Header signature");
    }
    Ok(30 + (u16_le(header, 26) as usize) + (u16_le(header, 28) as usize))
}

pub enum StreamingZipInflator {
    Store,
    Deflate(DeflateDecoder<Vec<u8>>),
}

impl StreamingZipInflator {
    pub fn new(method: u16) -> Result<Self, &'static str> {
        match method {
            0 => Ok(Self::Store),
            8 => Ok(Self::Deflate(DeflateDecoder::new(Vec::new()))),
            _ => Err("Unsupported ZIP compression method (only Store=0 and Deflate=8)"),
        }
    }

    pub fn push_chunk(&mut self, compressed: &[u8]) -> Result<Vec<u8>, &'static str> {
        match self {
            Self::Store => Ok(compressed.to_vec()),
            Self::Deflate(dec) => {
                dec.write_all(compressed).map_err(|_| "ZIP Deflate stream error")?;
                dec.flush().map_err(|_| "ZIP Deflate flush error")?;
                Ok(core::mem::take(dec.get_mut()))
            }
        }
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, &'static str> {
        match self {
            Self::Store => Ok(Vec::new()),
            Self::Deflate(dec) => {
                dec.try_finish().map_err(|_| "ZIP Deflate finish error")?;
                Ok(core::mem::take(dec.get_mut()))
            }
        }
    }
}
