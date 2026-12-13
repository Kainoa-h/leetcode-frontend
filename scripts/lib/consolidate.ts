import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeStable } from './manifest.js';
import type { OpenRouterClient } from './openrouter.js';
import type { AnnotationEntries } from './search.js';

const stateSchema = z.object({
  processed: z.array(z.string()),
  aliases: z.record(z.string(), z.string()),
});
const resultSchema = z.strictObject({
  merges: z.array(z.strictObject({ alias: z.string(), canonical: z.string() })),
});

// Never edit the original annotations. Aliases can be reviewed or removed independently.
export async function consolidateTags(
  root: string,
  entries: AnnotationEntries,
  client: OpenRouterClient,
  model: string,
) {
  const file = path.join(root, 'generated/search-concepts.json');
  const previous = await fs
    .readFile(file, 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '{"processed":[],"aliases":{}}';
      throw error;
    });
  const { processed, aliases } = stateSchema.parse(JSON.parse(previous));
  const seen = new Set(processed);
  const pending = Object.keys(entries).filter((key) => !seen.has(key));
  if (pending.length < 10) return;

  const established = new Set<string>();
  const fresh = new Set<string>();
  for (const [key, entry] of Object.entries(entries)) {
    for (const tag of [
      ...entry.algorithms,
      ...entry.structures,
      ...entry.techniques,
      ...entry.style,
    ]) {
      const name = tag.trim().toLowerCase();
      if (!name || Object.hasOwn(aliases, name)) continue;
      (seen.has(key) ? established : fresh).add(name);
    }
  }
  for (const name of established) fresh.delete(name);
  // Resolve punctuation-only variants locally before asking the model.
  const normalize = (name: string) => name.replace(/[ _-]/g, '');
  const spellings = new Map(
    [...established].map((tag) => [normalize(tag), tag]),
  );
  for (const tag of [...fresh].sort()) {
    const normalized = normalize(tag);
    const previous = spellings.get(normalized);
    if (previous && tag !== '__proto__') {
      aliases[tag] = previous;
      fresh.delete(tag);
    } else {
      spellings.set(normalized, tag);
    }
  }
  if (fresh.size) {
    // Avoid sending the whole growing vocabulary on every ten-revision update.
    // Prefer prior labels that share terms with the incoming set.
    const words = (label: string) => label.split(/[^a-z0-9]+/).filter(Boolean);
    const terms = new Set([...fresh].flatMap(words));
    const known = [...established]
      .map((label) => {
        const parts = words(label);
        return {
          label,
          score:
            parts.filter((term) => terms.has(term)).length /
            Math.max(1, parts.length),
        };
      })
      .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label, 'en'))
      .slice(0, 250)
      .map(({ label }) => label);
    try {
      const { merges } = await client.generateStructured(
        JSON.stringify({ known, incoming: [...fresh].sort() }),
        {
          name: 'synonyms',
          system:
            'Return only exact synonyms and spelling variants of algorithm and code tags. Use incoming tags as aliases and prefer known tags as canonical. Copy both strings exactly. Never merge broader, related or uncertain concepts. Return an empty list if unsure.',
          schema: z.toJSONSchema(resultSchema, { target: 'openapi-3.0' }),
          parse: (value) => resultSchema.parse(value),
        },
        { model, reasoning: 'low' },
      );
      const canonicalNames = new Set(Object.values(aliases));
      for (const { alias, canonical } of merges) {
        if (
          alias === canonical ||
          !fresh.has(alias) ||
          (!established.has(canonical) && !fresh.has(canonical)) ||
          Object.hasOwn(aliases, canonical) ||
          Object.hasOwn(aliases, alias) ||
          canonicalNames.has(alias) ||
          alias === '__proto__'
        )
          continue;
        aliases[alias] = canonical;
        canonicalNames.add(canonical);
      }
    } catch (error) {
      console.warn('[search] Tag consolidation deferred', error);
      return;
    }
  }
  await writeStable(file, { processed: [...processed, ...pending], aliases });
}
