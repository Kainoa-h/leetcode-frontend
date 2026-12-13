#!/usr/bin/env bash
set -euo pipefail

assets=public/search
model=search/potion-base-2M
mkdir -p "$assets"
(cd "$model" && sha256sum -c SHA256SUMS)
cp "$model/model.safetensors" "$assets/model.bin"
cp "$model/config.json" "$assets/model-config.json"
cp "$model/tokenizer.json" "$assets/tokenizer.json"

node --import tsx scripts/build-search.ts
cargo run --manifest-path search/Cargo.toml --locked --release --bin build-index -- \
  "$assets/metadata.json" "$model" "$assets" .cache/vectors.json

RUSTFLAGS='--cfg getrandom_backend="wasm_js"' cargo build --manifest-path search/Cargo.toml \
  --locked --lib --release --target wasm32-unknown-unknown
wasm-bindgen --target web --no-typescript --out-dir "$assets" --out-name search \
  "${CARGO_TARGET_DIR:-search/target}/wasm32-unknown-unknown/release/search_engine.wasm"
mv "$assets/search_bg.wasm" "$assets/search.wasm"
