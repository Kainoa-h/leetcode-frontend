use model2vec_rs::model::StaticModel;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

mod lexical;
pub use lexical::{Index, Metadata};

#[cfg(target_arch = "wasm32")]
mod wasm;

#[derive(Default, Serialize)]
pub struct Concepts {
    pub algorithms: BTreeSet<String>,
    pub techniques: BTreeSet<String>,
    pub structures: BTreeSet<String>,
    pub style: BTreeSet<String>,
    pub aliases: BTreeMap<String, String>,
}

#[derive(Deserialize, Serialize)]
pub struct Document {
    pub id: u32,
    pub title: String,
    pub language: String,
    pub sha: String,
    pub wrong: bool,
    pub favorite: bool,
    pub approach: String,
    pub change: String,
    pub algorithms: Vec<String>,
    pub techniques: Vec<String>,
    pub structures: Vec<String>,
    pub style: Vec<String>,
}

#[derive(Serialize)]
pub struct Hit<'a> {
    #[serde(flatten)]
    pub document: &'a Document,
    pub score: f32,
}

impl Document {
    fn concepts(&self) -> impl Iterator<Item = &str> {
        self.algorithms
            .iter()
            .chain(&self.techniques)
            .chain(&self.structures)
            .chain(&self.style)
            .map(String::as_str)
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Query {
    pub query: String,
    pub language: Option<String>,
    pub wrong: Option<bool>,
    pub favorite: Option<bool>,
    pub concept: Option<String>,
    pub limit: Option<usize>,
}

fn yes_no(value: &str) -> Option<bool> {
    match value {
        "true" | "yes" | "1" => Some(true),
        "false" | "no" | "0" => Some(false),
        _ => None,
    }
}

impl Query {
    fn parse_filters(&mut self, languages: &BTreeSet<&str>) -> String {
        let mut words = Vec::new();
        let mut input = self.query.split_whitespace().peekable();
        while let Some(word) = input.next() {
            let lower = word.to_ascii_lowercase();
            if let Some((field, value)) = lower.split_once(':') {
                let recognized = match field {
                    "lang" | "language" if !value.is_empty() => {
                        self.language.get_or_insert(value.to_owned());
                        true
                    }
                    "is" if matches!(
                        value,
                        "favorite" | "favorites" | "favourite" | "favourites"
                    ) =>
                    {
                        self.favorite.get_or_insert(true);
                        true
                    }
                    "is" if matches!(value, "wrong" | "incorrect" | "correct") => {
                        self.wrong.get_or_insert(value != "correct");
                        true
                    }
                    "favorite" | "favorites" | "favourite" | "favourites"
                        if yes_no(value).is_some() =>
                    {
                        self.favorite.get_or_insert(yes_no(value).unwrap_or(false));
                        true
                    }
                    "wrong" | "incorrect" if yes_no(value).is_some() => {
                        self.wrong.get_or_insert(yes_no(value).unwrap_or(false));
                        true
                    }
                    _ => false,
                };
                if recognized {
                    continue;
                }
            }
            if languages.contains(lower.as_str()) {
                self.language.get_or_insert(lower);
                continue;
            }
            if words.is_empty()
                && matches!(
                    lower.as_str(),
                    "star" | "starred" | "favorites" | "favourites"
                )
            {
                self.favorite.get_or_insert(true);
                continue;
            }
            if lower == "in"
                && input
                    .peek()
                    .is_some_and(|next| languages.contains(next.to_ascii_lowercase().as_str()))
            {
                continue;
            }
            words.push(word);
        }
        words.join(" ")
    }

    fn matches(&self, document: &Document) -> bool {
        self.language
            .as_ref()
            .is_none_or(|value| document.language.eq_ignore_ascii_case(value))
            && self.wrong.is_none_or(|value| document.wrong == value)
            && self.favorite.is_none_or(|value| document.favorite == value)
            && self.concept.as_ref().is_none_or(|value| {
                document
                    .concepts()
                    .any(|concept| concept.eq_ignore_ascii_case(value))
            })
    }
}

pub fn load_model(tokenizer: &[u8], weights: &[u8], config: &[u8]) -> Result<StaticModel, String> {
    StaticModel::from_bytes(tokenizer, weights, config, Some(true))
        .map(|model| model.with_max_length(Some(100)))
        .map_err(|error| error.to_string())
}

const VECTOR_MAGIC: &[u8; 4] = b"LSV1";

pub struct Vectors {
    dimension: usize,
    values: Vec<f32>,
}

impl Vectors {
    pub fn from_bytes(data: &[u8], dimension: usize, rows: usize) -> Result<Self, String> {
        let values = dimension
            .checked_mul(rows)
            .and_then(|size| size.checked_mul(4))
            .and_then(|size| size.checked_add(8))
            .filter(|size| *size == data.len() && dimension > 0);
        if values.is_none()
            || &data[..4] != VECTOR_MAGIC
            || u32::from_le_bytes(data[4..8].try_into().unwrap()) as usize != dimension
        {
            return Err("Search vector dimensions do not match the index and model".to_owned());
        }
        let (chunks, _) = data[8..].as_chunks::<4>();
        let values: Vec<_> = chunks.iter().copied().map(f32::from_le_bytes).collect();
        if values.iter().any(|value| !value.is_finite()) {
            return Err("Search vectors contain non-finite values".to_owned());
        }
        Ok(Self { dimension, values })
    }

    pub fn to_bytes(dimension: usize, rows: &[Vec<f32>]) -> Vec<u8> {
        VECTOR_MAGIC
            .iter()
            .copied()
            .chain((dimension as u32).to_le_bytes())
            .chain(rows.iter().flatten().flat_map(|value| value.to_le_bytes()))
            .collect()
    }

    fn row(&self, index: usize) -> &[f32] {
        &self.values[index * self.dimension..][..self.dimension]
    }
}

fn cosine(left: &[f32], right: &[f32]) -> f32 {
    left.iter()
        .zip(right)
        .map(|(a, b)| a * b)
        .sum::<f32>()
        .clamp(-1.0, 1.0)
}

pub fn related<'a>(index: &'a Index, vectors: &Vectors) -> BTreeMap<String, Vec<Hit<'a>>> {
    let concepts: Vec<BTreeSet<_>> = index
        .documents
        .iter()
        .map(|document| document.concepts().collect())
        .collect();
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for (i, document) in index.documents.iter().enumerate() {
        groups
            .entry((document.id, document.language.as_str()))
            .or_default()
            .push(i);
    }
    let mut related = BTreeMap::new();
    for ((id, language), source) in groups {
        let mut candidates = BTreeMap::<_, Hit<'_>>::new();
        for (j, document) in index.documents.iter().enumerate() {
            if document.id == id || document.wrong {
                continue;
            }
            let score = source
                .iter()
                .map(|&i| {
                    let common = concepts[i].intersection(&concepts[j]).count() as f32;
                    let union = concepts[i].union(&concepts[j]).count() as f32;
                    let semantic = cosine(vectors.row(i), vectors.row(j)).max(0.0);
                    semantic * 0.7 + (common / union.max(1.0)) * 0.3
                })
                .fold(0.0, f32::max);
            if score < 0.25 {
                continue;
            }
            let hit = candidates
                .entry(document.id)
                .or_insert(Hit { document, score });
            if score > hit.score || (score == hit.score && document.language == language) {
                *hit = Hit { document, score };
            }
        }
        let mut hits: Vec<_> = candidates.into_values().collect();
        sort_hits(&mut hits);
        hits.truncate(5);
        related.insert(format!("{id}/{language}"), hits);
    }
    related
}

fn sort_hits(hits: &mut [Hit<'_>]) {
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.document.id.cmp(&b.document.id))
            .then_with(|| a.document.language.cmp(&b.document.language))
            .then_with(|| a.document.sha.cmp(&b.document.sha))
    });
}
