import { deriveTitle, slugify } from './filename-parser.js';
import { hash } from './hashing.js';
import { languageInfo } from './language.js';
import {
  fallbackNarrative,
  narrativePrompt,
  shouldRequestLlm,
  validateNarrative,
  validateRevisionIdNarrative,
} from './narrative.js';
import type { OpenRouterClient } from './openrouter.js';
import {
  SCHEMA_VERSION,
  PROMPT_VERSION,
  problemPageSchema,
  type GeneratedPage,
  type NarrativeResult,
  type SolutionRevision,
} from './schemas.js';

function cachedNarrative(
  page: GeneratedPage,
  shas: string[],
): NarrativeResult | undefined {
  const analysis = page.analysis;
  // Legacy fallback pages were sometimes saved with cached status and a null model.
  if (
    page.schemaVersion !== SCHEMA_VERSION ||
    (analysis.status !== 'llm' && analysis.status !== 'cached') ||
    !analysis.model
  )
    return undefined;

  try {
    return validateNarrative(
      {
        approaches: page.approaches.map((approach) => ({
          id: approach.id,
          title: approach.title,
          summary: approach.summary,
          order: approach.order,
          revisions: approach.revisions.map((revision) => ({
            sha: revision.sha,
            order: revision.narrativeIndex,
            shortChange: revision.shortChangeSummary,
          })),
        })),
      },
      shas,
    );
  } catch {
    return undefined;
  }
}

function isCurrent(page: GeneratedPage) {
  const model = process.env.OPENROUTER_MODEL;
  return (
    page.analysis.promptVersion === PROMPT_VERSION &&
    (!model || page.analysis.model === model)
  );
}

export function needsAnalysis(page: GeneratedPage, refresh = false): boolean {
  return (
    shouldRequestLlm(page.statistics.revisionCount) &&
    (refresh ||
      !isCurrent(page) ||
      !cachedNarrative(page, page.chronologicalRevisionShas))
  );
}

export async function buildPage({
  key,
  revisions,
  deleted,
  site,
  client,
  existing,
  noLlm,
  refresh,
}: {
  key: string;
  revisions: SolutionRevision[];
  deleted: boolean;
  site: { sourceRepositoryUrl: string };
  client: OpenRouterClient;
  existing: GeneratedPage | undefined;
  noLlm: boolean;
  refresh: boolean;
}): Promise<GeneratedPage> {
  const [id, language] = key.split('/') as [string, string];
  const problemId = Number(id);
  const latest = revisions.at(-1)!;
  const title = deriveTitle(latest.sourceFilename, problemId);
  const inputHash = hash({
    problemId,
    language,
    title,
    revisions: revisions.map((revision) => ({
      sha: revision.sha,
      codeHash: revision.codeHash,
      subject: revision.rawCommitSubject,
      body: revision.commitBody,
      diff: revision.diffFromPreviousRelevantRevision,
    })),
  });
  const eligible = shouldRequestLlm(revisions.length);
  const model = process.env.OPENROUTER_MODEL;
  let narrative: NarrativeResult | undefined;
  let analysis: GeneratedPage['analysis'] = {
    status: 'fallback',
    model: null,
    promptVersion: PROMPT_VERSION,
    inputHash,
  };
  if (eligible && existing?.analysis.inputHash === inputHash) {
    narrative = cachedNarrative(
      existing,
      revisions.map((r) => r.sha),
    );
    if (narrative) analysis = existing.analysis;
  }

  if (
    eligible &&
    !noLlm &&
    model &&
    process.env.OPENROUTER_API_KEY &&
    (refresh || !narrative || !existing || !isCurrent(existing))
  ) {
    try {
      narrative = validateRevisionIdNarrative(
        await client.generate(
          narrativePrompt(problemId, title, language, revisions),
        ),
        revisions,
      );
      analysis = {
        status: 'llm',
        model,
        promptVersion: PROMPT_VERSION,
        inputHash,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[llm] ${key}: ${message}; ${narrative ? 'keeping cached narrative' : 'using fallback'}`,
      );
    }
  }
  narrative ??= fallbackNarrative(revisions);
  const bySha = new Map(revisions.map((r) => [r.sha, r]));
  const approaches = narrative.approaches
    .sort((a, b) => a.order - b.order)
    .map((a, ai) => ({
      id: a.id,
      title: a.title,
      summary: a.summary,
      order: ai,
      revisions: a.revisions
        .sort((x, y) => x.order - y.order)
        .map((n, ri) => ({
          ...bySha.get(n.sha)!,
          approachId: a.id,
          narrativeIndex: ri,
          shortChangeSummary: n.shortChange,
        })),
    }));
  const dates = revisions.map((r) => r.committedAt);
  const info = languageInfo[language] ?? {
    label: language,
    shikiLanguage: 'text',
  };
  const page: GeneratedPage = {
    schemaVersion: SCHEMA_VERSION,
    problem: { id: problemId, title, slug: slugify(title) },
    language: {
      id: language,
      label: info.label,
      shikiLanguage: info.shikiLanguage,
    },
    source: {
      repositoryUrl: site.sourceRepositoryUrl,
      latestPath: latest.sourcePath,
      latestSha: latest.sha,
      deleted,
    },
    statistics: {
      revisionCount: revisions.length,
      approachCount: approaches.length,
      incorrectRevisionCount: revisions.filter((r) => r.markedWrong).length,
      firstCommittedAt: dates[0] ?? null,
      lastCommittedAt: dates.at(-1) ?? null,
    },
    analysis,
    approaches,
    chronologicalRevisionShas: revisions.map((r) => r.sha),
    warnings: revisions.flatMap((r) => r.warnings),
  };
  return problemPageSchema.parse(page);
}
