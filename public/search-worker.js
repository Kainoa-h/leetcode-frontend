import init, { SearchEngine } from './search/search.js';

async function fetchAsset(name) {
  const response = await globalThis.fetch(
    new globalThis.URL(`./search/${name}`, import.meta.url),
  );
  if (!response.ok) throw new Error(`Could not load ${name}`);
  return response;
}

const engine = Promise.all([
  init({
    module_or_path: new globalThis.URL('./search/search.wasm', import.meta.url),
  }),
  fetchAsset('index.json').then((response) => response.text()),
]).then(([, data]) => new SearchEngine(data));

let latest;

function respond(search, { id, query }) {
  if (!query) return;
  try {
    const hits = JSON.parse(search.search(JSON.stringify({ query })));
    globalThis.postMessage({ id, hits });
  } catch {
    globalThis.postMessage({ id, error: true });
  }
}

async function loadSemantic() {
  try {
    const [search, files] = await Promise.all([
      engine,
      Promise.all(
        ['tokenizer.json', 'model.bin', 'model-config.json', 'vectors.bin'].map(
          async (name) =>
            new Uint8Array(await (await fetchAsset(name)).arrayBuffer()),
        ),
      ),
    ]);
    search.load_semantic(...files);
    globalThis.postMessage({ semanticStatus: 'ready' });
    if (latest?.query) respond(search, latest);
  } catch {
    globalThis.postMessage({ semanticStatus: 'unavailable' });
  }
}

loadSemantic();

globalThis.addEventListener('message', async ({ data }) => {
  latest = data;
  try {
    const search = await engine;
    if (latest === data) respond(search, data);
  } catch {
    globalThis.postMessage({ error: true });
  }
});
