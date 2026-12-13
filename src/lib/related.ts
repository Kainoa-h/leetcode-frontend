import { readFileSync } from 'node:fs';
import { z } from 'zod';

const relatedSchema = z.record(
  z.string(),
  z.array(
    z.object({
      id: z.number().int().positive(),
      title: z.string(),
      language: z.string(),
      sha: z.string(),
      approach: z.string(),
    }),
  ),
);

function readRelated(): z.infer<typeof relatedSchema> {
  try {
    return relatedSchema.parse(
      JSON.parse(readFileSync('public/search/related.json', 'utf8')),
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return {};
    throw error;
  }
}

const related = readRelated();

export function relatedFor(id: number, language: string) {
  return related[`${id}/${language}`] ?? [];
}
