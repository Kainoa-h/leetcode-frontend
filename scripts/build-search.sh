#!/usr/bin/env bash
set -euo pipefail

assets=public/search
model=.cache/potion
revision=389b9f64be5aa4ae7a6bc6fe95ef20ce485ae5da
mkdir -p "$model" "$assets"

fetch_model_file() {
  local name=$1 digest=$2
  if ! echo "$digest  $model/$name" | sha256sum -c --status 2>/dev/null; then
    curl -fsSL --retry 3 "https://huggingface.co/minishlab/potion-base-2M/resolve/$revision/$name" -o "$model/$name.tmp"
    echo "$digest  $model/$name.tmp" | sha256sum -c
    mv "$model/$name.tmp" "$model/$name"
  fi
}

fetch_model_file config.json b2a89173391ca774c2d7323090a993a9a1553faa5b40eb37bb7cec6685fbea47
fetch_model_file tokenizer.json e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50
fetch_model_file model.safetensors f95ffde02ad06f63ae38eb9d400038cd5ccaf8411ec3cb650c6025113f96cbb8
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
