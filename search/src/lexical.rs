use crate::{Concepts, Document, Hit, Query, Vectors, cosine, sort_hits};
use model2vec_rs::model::StaticModel;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
pub struct Metadata {
    #[serde(flatten)]
    pub document: Document,
    pub subject: String,
    pub body: String,
    pub code: String,
    pub summary: String,
    pub description: String,
}

#[derive(Deserialize, Serialize)]
pub struct Index {
    pub documents: Vec<Document>,
    postings: BTreeMap<String, Vec<(usize, f32)>>,
    aliases: BTreeMap<String, String>,
}

fn parts(input: &str) -> impl Iterator<Item = &str> {
    input
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|word| !word.is_empty())
}

fn tokens(input: &str) -> BTreeSet<String> {
    let mut output = BTreeSet::new();
    for word in parts(input) {
        output.insert(word.to_lowercase());
        for snake_part in word.split('_').filter(|part| !part.is_empty()) {
            let chars: Vec<_> = snake_part.char_indices().collect();
            let mut start = 0;
            for (index, &(offset, current)) in chars.iter().enumerate().skip(1) {
                let previous = chars[index - 1].1;
                let next = chars.get(index + 1).map(|(_, c)| *c);
                if current.is_uppercase()
                    && (previous.is_lowercase()
                        || (previous.is_uppercase() && next.is_some_and(char::is_lowercase)))
                {
                    output.insert(snake_part[start..offset].to_lowercase());
                    start = offset;
                }
            }
            output.insert(snake_part[start..].to_lowercase());
        }
    }

    // Prioritize multi-character operators; a `*` in `*=` is a different token.
    let mut chars = input.chars().peekable();
    while let Some(character) = chars.next() {
        if let Some(operator) = chars.peek().and_then(|next| match (character, *next) {
            (':', ':') => Some("::"),
            ('-', '>') => Some("->"),
            ('=', '>') => Some("=>"),
            ('=', '=') => Some("=="),
            ('!', '=') => Some("!="),
            ('<', '=') => Some("<="),
            ('>', '=') => Some(">="),
            ('<', '<') => Some("<<"),
            ('>', '>') => Some(">>"),
            ('&', '&') => Some("&&"),
            ('|', '|') => Some("||"),
            ('*', '=') => Some("*="),
            ('+', '=') => Some("+="),
            ('-', '=') => Some("-="),
            ('?', '?') => Some("??"),
            ('[', ']') => Some("[]"),
            _ => None,
        }) {
            output.insert(operator.to_owned());
            chars.next();
        } else if matches!(character, '*' | '&' | '^' | '%' | '|' | '!' | '?') {
            output.insert(character.to_string());
        }
    }
    for (first, second) in COMPOUNDS {
        if output.contains(first) && output.contains(second) {
            output.insert(format!("{first}{second}"));
        }
    }
    output
}

const COMPOUNDS: [(&str, &str); 3] = [("linked", "list"), ("hash", "map"), ("bit", "set")];

fn stop_word(term: &str) -> bool {
    matches!(
        term,
        "a" | "an"
            | "and"
            | "as"
            | "based"
            | "for"
            | "from"
            | "in"
            | "is"
            | "of"
            | "the"
            | "to"
            | "using"
            | "with"
    )
}

fn acronym_aliases(term: &str) -> &[&str] {
    match term {
        "dsu" => &["unionfind", "disjointset"],
        "unionfind" | "disjointset" | "disjointsetunion" => &["dsu"],
        "bfs" => &["breadthfirst"],
        "breadthfirst" | "breadthfirstsearch" => &["bfs"],
        "dfs" => &["depthfirst"],
        "depthfirst" | "depthfirstsearch" => &["dfs"],
        "dp" => &["dynamicprogramming"],
        "dynamicprogramming" => &["dp"],
        "heap" => &["priorityqueue", "binaryheap"],
        _ => &[],
    }
}

impl Index {
    pub fn build_with_aliases(metadata: Vec<Metadata>, aliases: BTreeMap<String, String>) -> Self {
        let aliases: BTreeMap<_, _> = aliases
            .into_iter()
            .map(|(alias, concept)| (alias.to_lowercase(), concept))
            .collect();
        let mut reversed = BTreeMap::<String, Vec<&str>>::new();
        for (alias, concept) in &aliases {
            reversed
                .entry(concept.to_lowercase())
                .or_default()
                .push(alias);
        }
        let mut postings = BTreeMap::<_, Vec<_>>::new();
        let mut documents = Vec::with_capacity(metadata.len());
        for record in metadata {
            let index = documents.len();
            let mut document = record.document;
            for labels in [
                &mut document.algorithms,
                &mut document.techniques,
                &mut document.structures,
                &mut document.style,
            ] {
                for label in labels.iter_mut() {
                    let normalized = label.trim().to_lowercase();
                    *label = aliases.get(&normalized).cloned().unwrap_or(normalized);
                }
                labels.sort();
                labels.dedup();
            }
            let mut weights = BTreeMap::new();
            for (input, weight) in [
                (document.title.as_str(), 8.0),
                (document.approach.as_str(), 6.0),
                (record.summary.as_str(), 3.5),
                (document.change.as_str(), 3.0),
                (record.subject.as_str(), 3.0),
                (record.body.as_str(), 2.0),
                (record.description.as_str(), 2.0),
                (record.code.as_str(), 3.0),
            ] {
                for token in tokens(input) {
                    *weights.entry(token).or_default() += weight;
                }
            }
            for concept in document.concepts() {
                let mut concept_tokens = tokens(concept);
                if let Some(names) = reversed.get(&concept.to_lowercase()) {
                    for alias in names {
                        concept_tokens.extend(tokens(alias));
                    }
                }
                let joined = parts(concept).collect::<String>().to_lowercase();
                for token in concept_tokens.into_iter().chain(std::iter::once(joined)) {
                    *weights.entry(token.clone()).or_default() += 8.0;
                    for alias in acronym_aliases(&token) {
                        *weights.entry((*alias).to_owned()).or_default() += 6.0;
                    }
                }
            }
            weights.insert(document.id.to_string(), 16.0);
            for (token, weight) in weights {
                postings.entry(token).or_default().push((index, weight));
            }
            documents.push(document);
        }
        Self {
            documents,
            postings,
            aliases,
        }
    }

    pub fn concepts(&self) -> Concepts {
        let mut result = Concepts {
            aliases: self.aliases.clone(),
            ..Concepts::default()
        };
        for document in &self.documents {
            result
                .algorithms
                .extend(document.algorithms.iter().cloned());
            result
                .techniques
                .extend(document.techniques.iter().cloned());
            result
                .structures
                .extend(document.structures.iter().cloned());
            result.style.extend(document.style.iter().cloned());
        }
        result
    }

    pub fn search(
        &self,
        mut query: Query,
        semantic: Option<(&StaticModel, &Vectors)>,
    ) -> Vec<Hit<'_>> {
        let languages = self
            .documents
            .iter()
            .map(|document| document.language.as_str())
            .collect();
        let text = query.parse_filters(&languages);
        if let Some(value) = query.concept.as_mut()
            && let Some(concept) = self.aliases.get(&value.to_lowercase())
        {
            *value = concept.clone();
        }
        // Keep a compound data structure from matching on "list" or "map" alone.
        let mut raw_terms = tokens(&text);
        for (first, second) in COMPOUNDS {
            if raw_terms.contains(&format!("{first}{second}")) {
                raw_terms.remove(first);
                raw_terms.remove(second);
            }
        }
        let mut terms: Vec<_> = raw_terms.iter().filter(|term| !stop_word(term)).collect();
        if terms.is_empty() {
            terms.extend(&raw_terms);
        }
        let exact_id = text.trim().parse::<u32>().ok();
        let lower_text = text.to_lowercase();
        let mut lexical = vec![(0.0_f32, 0_usize); self.documents.len()];
        for term in &terms {
            if let Some(postings) = self.postings.get(*term) {
                let idf = (1.0
                    + (self.documents.len() as f32 + 1.0) / (postings.len() as f32 + 1.0))
                    .ln();
                for &(index, weight) in postings {
                    lexical[index].0 += weight.min(24.0) / 24.0 * idf.min(3.0);
                    lexical[index].1 += 1;
                }
            }
        }
        let semantic = semantic.filter(|_| !terms.is_empty() && exact_id.is_none());
        let embedding = semantic.map(|(model, _)| model.encode_single(&text));
        let mut hits = Vec::new();
        for (index, document) in self.documents.iter().enumerate() {
            if !query.matches(document) || exact_id.is_some_and(|id| id != document.id) {
                continue;
            }
            let (weighted, matched) = lexical[index];
            let score = if terms.is_empty() {
                0.0
            } else {
                let matched_fraction = matched as f32 / terms.len() as f32;
                let lexical_score =
                    (weighted / (terms.len() as f32 * 3.0)) * (0.5 + 0.5 * matched_fraction);
                let semantic_score = semantic
                    .zip(embedding.as_ref())
                    .map_or(0.0, |((_, vectors), query)| {
                        cosine(query, vectors.row(index))
                    });
                let phrase_bonus = if document.title.eq_ignore_ascii_case(&text)
                    || exact_id == Some(document.id)
                {
                    1.0
                } else if document.title.to_lowercase().contains(&lower_text)
                    || document
                        .concepts()
                        .any(|concept| concept.eq_ignore_ascii_case(&text))
                {
                    0.2
                } else {
                    0.0
                };
                if matched == 0 && phrase_bonus == 0.0 && semantic_score < 0.45 {
                    continue;
                }
                lexical_score + phrase_bonus + semantic_score.max(0.0) * 0.25
            };
            hits.push(Hit { document, score });
        }
        sort_hits(&mut hits);
        if let Some(limit) = query.limit {
            hits.truncate(limit);
        }
        hits
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_tokens_include_identifier_parts_and_keep_operators() {
        let tokens = tokens("HashMap::new max_queue findDSURoot x <<= 1; *ptr != 0");
        for token in [
            "hashmap", "hash", "map", "::", "new", "max", "queue", "dsu", "root", "<<", "*", "!=",
        ] {
            assert!(tokens.contains(token), "missing {token}");
        }
        assert!(!tokens.contains("!"));
    }

    #[test]
    fn searches_index_and_applies_inline_filters() {
        let mut metadata = Vec::new();
        for (id, language, wrong, favorite, code) in [
            (1, "rust", false, true, "VecDeque::new()"),
            (2, "rust", true, false, "VecDeque::new()"),
            (3, "java", false, false, "ArrayDeque.new()"),
        ] {
            metadata.push(Metadata {
                document: Document {
                    id,
                    title: format!("Problem {id}"),
                    language: language.into(),
                    sha: format!("sha{id}"),
                    wrong,
                    favorite,
                    approach: String::new(),
                    change: String::new(),
                    algorithms: vec!["Breadth-first search".into()],
                    techniques: vec![],
                    structures: vec![],
                    style: vec![],
                },
                code: code.into(),
                description: String::new(),
                subject: String::new(),
                body: String::new(),
                summary: String::new(),
            });
        }
        let index = Index::build_with_aliases(metadata, BTreeMap::new());
        let query = |text: &str| {
            index
                .search(
                    Query {
                        query: text.into(),
                        ..Query::default()
                    },
                    None,
                )
                .iter()
                .map(|hit| hit.document.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(query("bfs"), vec![1, 2, 3]);
        assert_eq!(query("VecDeque in rust is:favorite"), vec![1]);
        assert_eq!(query("VecDeque in rust is:favourite"), vec![1]);
        assert_eq!(query("is:wrong language:rust"), vec![2]);
        assert_eq!(query("3"), vec![3]);
        assert_eq!(query("roblem 2"), vec![2]);
        assert_eq!(query("star deque in rust"), vec![1]);
    }
}
