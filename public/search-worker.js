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
let semantic;
let semanticStatus;

async function loadSemantic(search) {
  try {
    const files = await Promise.all(
      ['tokenizer.json', 'model.bin', 'model-config.json', 'vectors.bin'].map(
        async (name) =>
          new Uint8Array(await (await fetchAsset(name)).arrayBuffer()),
      ),
    );
    search.load_semantic(...files);
    semanticStatus = 'ready';
  } catch {
    semanticStatus = 'unavailable';
  }
  if (latest.request.query) respond(search, latest);
}

function respond(search, { id, request }) {
  try {
    const hits = JSON.parse(search.search(JSON.stringify(request)));
    globalThis.postMessage({ id, hits, semanticStatus });
  } catch {
    globalThis.postMessage({ id, error: true });
  }
}

globalThis.addEventListener('message', async ({ data }) => {
  latest = data;
  try {
    const search = await engine;
    if (latest !== data) return;
    if (data.request.query && !semantic) {
      semanticStatus = 'loading';
      semantic = loadSemantic(search);
    }
    respond(search, data);
  } catch {
    globalThis.postMessage({ id: data.id, error: true });
  }
});
