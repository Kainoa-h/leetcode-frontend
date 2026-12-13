import type { GeneratedPage } from './schemas.js';

// Some early multi-file commits repeat the same snapshot under one SHA.
// Render and index it once without changing ingestion's Git checkpoint.
export function revisionView(page: GeneratedPage): GeneratedPage {
  const seen = new Set<string>();
  const approaches = page.approaches
    .map((approach) => ({
      ...approach,
      revisions: approach.revisions.filter(({ sha }) => {
        if (seen.has(sha)) return false;
        seen.add(sha);
        return true;
      }),
    }))
    .filter((approach) => approach.revisions.length);
  return {
    ...page,
    approaches,
    statistics: {
      ...page.statistics,
      approachCount: approaches.length,
      revisionCount: seen.size,
      incorrectRevisionCount: approaches
        .flatMap((a) => a.revisions)
        .filter((r) => r.markedWrong).length,
    },
  };
}
