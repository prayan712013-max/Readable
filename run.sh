#!/usr/bin/env zsh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"
export PATH="$ROOT_DIR/.toolchains/node/bin:$ROOT_DIR/.toolchains/cargo/bin:$ROOT_DIR/.toolchains/bin:$PATH"
export RUSTUP_HOME="$ROOT_DIR/.toolchains/rustup"
export CARGO_HOME="$ROOT_DIR/.toolchains/cargo"
export npm_config_cache="$ROOT_DIR/.toolchains/npm-cache"

CMD="${1:-preview}"
shift || true

case "$CMD" in
  dev)
    exec npm run dev "$@"
    ;;
  preview)
    exec npm run preview "$@"
    ;;
  build)
    exec npm run build "$@"
    ;;
  wasm)
    wasm-pack build "$ROOT_DIR/src-wasm" --target web --release --out-dir "$ROOT_DIR/public/wasm" --no-opt
    node "$ROOT_DIR/scripts/bundle-wasm.mjs"
    rm -f "$ROOT_DIR/public/wasm/.gitignore" \
          "$ROOT_DIR/public/wasm/package.json" \
          "$ROOT_DIR/public/wasm/readable_wasm.js" \
          "$ROOT_DIR/public/wasm/readable_wasm.d.ts" \
          "$ROOT_DIR/public/wasm/readable_wasm_bg.wasm.d.ts" \
          "$ROOT_DIR/public/wasm/sql-wasm.wasm"
    ;;
  test)
    cargo test --manifest-path "$ROOT_DIR/src-wasm/Cargo.toml"
    exec "$ROOT_DIR/node_modules/.bin/tsc" --project "$ROOT_DIR/tsconfig.json" --noEmit
    ;;
  *)
    exec "$CMD" "$@"
    ;;
esac
