# LeetCode Solution History

[Browse the site](https://leet.kainoaho.com) or [view the source solutions](https://github.com/Kainoa-h/BOMBBOMBOBMOBOMBOMBOMBOMBBOMB). Each language has a history of attempts, grouped by approach. A `!` after the problem number marks an incorrect revision.

## Search

Search by problem ID or title on the home page. Turn on **Deep search** to look through code and commit history. Try `stack based dsu`, `clean functional`, or `try_fold`. Use the buttons to add `lang:java`, `lang:rust`, `is:favourite`, or `is:wrong` to the search. Deep search results link to the matching commits.

A single Rust WASM engine runs in a Web Worker when you turn on Deep search. It ranks code identifiers, commit subjects and bodies, summaries, and tags. Lexical results appear while the model loads. The same Rust crate builds the index and related links in CI. Only short descriptions are embedded, with a 100-token cap. All search runs locally.

## Develop

```sh
nix develop
pnpm install --frozen-lockfile
pnpm dev
```

The flake includes Node, pnpm, Rust, the WASM target and matching wasm-bindgen CLI. The build verifies the [pinned model](https://huggingface.co/minishlab/potion-base-2M/tree/389b9f64be5aa4ae7a6bc6fe95ef20ce485ae5da) checked into `search/potion-base-2M/`. No separate model download is needed. No API key is needed to build from committed data.

- `pnpm check` runs frontend checks and builds the static site in `dist/`.
- `cargo test --manifest-path search/Cargo.toml --lib` tests retrieval.
- `pnpm search:build` regenerates `public/search/` and reuses unchanged embeddings in `.cache/vectors.json`.

## Update history

```sh
git clone https://github.com/Kainoa-h/BOMBBOMBOBMOBOMBOMBOMBOMBBOMB source-solutions
pnpm ingest --source ./source-solutions --no-llm
pnpm build
```

Ingestion resumes from `generated/manifest.json`. Use `--full` to reread Git history. To enable model calls, omit `--no-llm` and set `OPENROUTER_API_KEY` and `OPENROUTER_MODEL`. Optionally set `OPENROUTER_ANNOTATION_MODEL` separately.

Each changed multi-revision history gets one narrative request. Each new revision gets one independent annotation request for algorithms, techniques, data structures, style, and a 50–100 token description. Once 10 or more new annotations accumulate site-wide, one tag-only request consolidates synonyms. Failed requests can be retried on a later run.

Use `pnpm search:annotate` to fill missing annotations without reading Git. To regenerate a specific history and its annotations, add `--refresh-llm --problem 2948 --language rust` to ingestion. GitHub Actions commits generated data and deploys static assets with Wrangler.

## Credits

Embeddings use [Potion Base 2M](https://huggingface.co/minishlab/potion-base-2M) and [Model2Vec-rs](https://github.com/MinishLab/model2vec-rs) by MinishLab’s Stéphan Tulkens and Thomas van Dongen. [MIT license](public/model2vec-LICENSE.txt).
