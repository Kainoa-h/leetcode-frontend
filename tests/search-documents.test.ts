import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { OpenRouterClient } from '../scripts/lib/openrouter';
import { problemPageSchema } from '../scripts/lib/schemas';
import {
  annotateSearchRevisions,
  buildSearchDocuments,
  readSearchAnnotations,
} from '../scripts/lib/search';

it('indexes single revisions and retries unannotated revisions on a later run', async () => {
  const page = problemPageSchema.parse(
    JSON.parse(
      await fs.readFile(
        new URL('../generated/problems/1/rust.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-documents-'));
  const model = 'annotation-model';
  const client = new OpenRouterClient({
    OPENROUTER_API_KEY: 'test-key',
    OPENROUTER_MODEL: 'narrative-model',
  });
  const annotation = {
    algorithms: ['Hash lookup'],
    techniques: ['Complement lookup'],
    structures: ['Hash map'],
    style: ['Iterator combinators'],
    description:
      'Scan the numbers once and remember the index of each value in a hash map. For each new value, look for the complement needed to reach the target. Stop the fold and return both indices when the complement is found.',
  };
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: JSON.stringify(annotation) } }],
      }),
    );
  vi.stubGlobal('fetch', fetchMock);
  try {
    const args = { root, pages: [page], client, model };
    const favorites = new Set([page.problem.id]);
    await annotateSearchRevisions(args);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await readSearchAnnotations(root)).toEqual({});
    expect(buildSearchDocuments([page], {}, favorites)).toMatchObject([
      {
        id: 1,
        language: 'rust',
        favorite: true,
        algorithms: [],
        description: expect.stringContaining('Two Sum'),
      },
    ]);

    await annotateSearchRevisions(args);
    const entries = await readSearchAnnotations(root);
    const documents = buildSearchDocuments([page], entries, favorites);
    expect(documents).toMatchObject([annotation]);
    expect(documents[0]?.code).toContain('HashMap');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1].body))).toMatchObject(
      { model, reasoning: { effort: 'low' } },
    );

    await annotateSearchRevisions(args);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('merges observed synonyms once after ten site-wide annotations without sending source', async () => {
  const { consolidateTags } = await import('../scripts/lib/consolidate');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-tags-'));
  const client = new OpenRouterClient();
  const generate = vi.spyOn(client, 'generateStructured').mockResolvedValue({
    merges: [
      { alias: 'dsu', canonical: 'union find' },
      { alias: 'dsu', canonical: 'invented' },
    ],
  });
  const entries = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      String(i),
      {
        algorithms: ['DSU'],
        techniques: [],
        style: [],
        structures: [],
        description: 'private detail',
        model: 'test',
        promptVersion: '1',
        inputHash: String(i),
      },
    ]),
  );
  try {
    await consolidateTags(root, entries, client, 'test');
    expect(generate).not.toHaveBeenCalled();
    entries['9'] = { ...entries['0']!, algorithms: ['Union find'] };
    await consolidateTags(root, entries, client, 'test');
    await consolidateTags(root, entries, client, 'test');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]?.[0]).not.toContain('private detail');
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(root, 'generated/search-concepts.json'),
          'utf8',
        ),
      ).aliases,
    ).toEqual({ dsu: 'union find' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
