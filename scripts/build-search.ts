import { revisionView } from './lib/revision-view.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeStable } from './lib/manifest.js';
import { OpenRouterClient } from './lib/openrouter.js';
import {
  favoritesSchema,
  indexSchema,
  problemPageSchema,
} from './lib/schemas.js';
import {
  annotateSearchRevisions,
  buildSearchDocuments,
  configuredAnnotationModel,
  readSearchAnnotations,
} from './lib/search.js';

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function main() {
  const root = process.cwd();
  const args = process.argv.slice(2);
  const index = indexSchema.parse(
    await readJson(path.join(root, 'generated/index.json')),
  );
  const pages = [];
  for (const { id, languages } of index.questions) {
    for (const { id: language } of languages) {
      pages.push(
        problemPageSchema.parse(
          await readJson(
            path.join(
              root,
              'generated/problems',
              String(id),
              language + '.json',
            ),
          ),
        ),
      );
    }
  }

  if (args.includes('--annotate')) {
    const model = configuredAnnotationModel();
    if (!model) {
      throw new Error(
        '--annotate requires OPENROUTER_API_KEY and OPENROUTER_ANNOTATION_MODEL or OPENROUTER_MODEL',
      );
    }
    await annotateSearchRevisions({
      root,
      pages,
      client: new OpenRouterClient(),
      model,
      refresh: args.includes('--refresh-llm'),
    });
  }

  const favorites = favoritesSchema.parse(
    await readJson(path.join(root, 'config/favorites.json')),
  );
  const documents = buildSearchDocuments(
    pages.map(revisionView),
    await readSearchAnnotations(root),
    new Set(favorites.problemIds),
  );
  await writeStable(
    path.join(root, 'public/search/metadata.json'),
    documents,
    0,
  );
  console.log(`[search] Generated ${documents.length} revision documents`);
}

main().catch((error) => {
  console.error(
    `[search] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
