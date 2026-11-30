# Readable

Client-side cryptographic and data transformation workbench built with **Astro**, **Rust WebAssembly**, **OPFS**, and **Drizzle ORM** (local SQLite).

- **Zero server calls:** Enforced via `Content-Security-Policy: ... connect-src 'none'`.
- **Up to 8 GB OPFS files:** Streams `.txt`, folders, and `.zip` archives (via a custom Rust WASM EOCD extractor) through a 1 GB sliding-window arena with 16-byte chunk carryover.
- **Horizontal pipeline & spatial playground:** Side-by-side CyberChef-style workbench (`/main`) and an empty freeform grid (`/playground`) with zero-block passthrough and parallel Web Workers.

## Operators

| Code | Operator | Direction (`→` / `←`) |
| --- | --- | --- |
| `B64` | Base64 | UTF-8 ↔ RFC 4648 Base64 |
| `B32` | Base32 | UTF-8 ↔ RFC 4648 Base32 |
| `B58` | Base58 | UTF-8 ↔ Bitcoin Base58 |
| `B62` | Base62 | UTF-8 ↔ Alphanumeric Base62 |
| `B85` | Base85 | UTF-8 ↔ ASCII85 / Base85 |
| `HEX` | Hex | UTF-8 ↔ Hexadecimal |
| `DMP` | Hexdump | UTF-8 ↔ `Offset \| Hex \| ASCII` |
| `\|XX\|` | Hex Content | Bytes / Hex / Hexdump ↔ Snort `\|XX\|` |
| `BIN` | Binary | UTF-8 ↔ 8-bit Binary |

## Local Development

```zsh
./run.sh dev       # Start local Astro dev server
./run.sh build     # Build static site to dist/ (Cloudflare Pages / Drop ready)
./run.sh preview   # Preview static dist/ build
./run.sh wasm      # Rebuild Rust WASM and regenerate SHA-256 manifests
./run.sh test      # Run Rust unit tests + strict TypeScript check
```

## License

[Apache License 2.0](./LICENSE)
