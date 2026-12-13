use search_engine::{Index, Metadata, Vectors, load_model, related};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    error::Error,
    fs,
    path::{Path, PathBuf},
};

type Cache = BTreeMap<String, Vec<f32>>;

#[derive(Deserialize)]
struct ConceptAliases {
    aliases: BTreeMap<String, String>,
}

fn read_cache(path: &Path) -> Cache {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            eprintln!(
                "Ignoring unreadable embedding cache {}: {error}",
                path.display()
            );
            Cache::new()
        }),
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                eprintln!(
                    "Ignoring unreadable embedding cache {}: {error}",
                    path.display()
                );
            }
            Cache::new()
        }
    }
}

fn write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temporary, bytes)?;
    fs::rename(temporary, path)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), Box<dyn Error>> {
    write(path, &serde_json::to_vec(value)?)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<_> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let [input, model_dir, output, cache_path] = arguments.as_slice() else {
        return Err("usage: build-index <metadata.json> <model-directory> <output-directory> <vector-cache.json>".into());
    };
    let mut metadata: Vec<Metadata> = serde_json::from_slice(&fs::read(input)?)?;
    metadata.sort_by(|a, b| {
        a.document
            .id
            .cmp(&b.document.id)
            .then_with(|| a.document.language.cmp(&b.document.language))
            .then_with(|| a.document.sha.cmp(&b.document.sha))
    });
    let tokenizer = fs::read(model_dir.join("tokenizer.json"))?;
    let weights = fs::read(model_dir.join("model.safetensors"))?;
    let config = fs::read(model_dir.join("config.json"))?;
    let model = load_model(&tokenizer, &weights, &config)?;
    let dimension = model.dim();

    let mut model_hash = Sha256::new();
    model_hash.update(b"leetcode-model2vec-rs-0.6.1-normalized-max100-v1");
    for asset in [&tokenizer, &weights, &config] {
        model_hash.update((asset.len() as u64).to_le_bytes());
        model_hash.update(asset);
    }
    let mut cache = read_cache(cache_path);
    let mut active = Cache::new();
    let mut vectors = Vec::with_capacity(metadata.len());
    let mut computed = 0;
    for record in &metadata {
        let description = record.description.trim();
        let mut hash = model_hash.clone();
        hash.update(description);
        let key = format!("{:x}", hash.finalize());
        let vector = active.entry(key.clone()).or_insert_with(|| {
            cache
                .remove(&key)
                .filter(|vector| {
                    vector.len() == dimension && vector.iter().all(|value| value.is_finite())
                })
                .unwrap_or_else(|| {
                    computed += 1;
                    model.encode_single(description)
                })
        });
        vectors.push(vector.clone());
    }
    let aliases = match fs::read("generated/search-concepts.json") {
        Ok(bytes) => serde_json::from_slice::<ConceptAliases>(&bytes)?.aliases,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(error) => return Err(error.into()),
    };
    let index = Index::build_with_aliases(metadata, aliases);
    let binary = Vectors::to_bytes(dimension, &vectors);
    let vectors = Vectors::from_bytes(&binary, dimension, index.documents.len())?;
    write_json(&output.join("index.json"), &index)?;
    write_json(&output.join("concepts.json"), &index.concepts())?;
    write(&output.join("vectors.bin"), &binary)?;
    write_json(&output.join("related.json"), &related(&index, &vectors))?;
    write_json(cache_path, &active)?;
    println!(
        "Indexed {} revisions and {} descriptions ({} newly embedded)",
        index.documents.len(),
        active.len(),
        computed
    );
    Ok(())
}
