import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenRouterClient } from '../scripts/lib/openrouter.js';
import { buildPage, needsAnalysis } from '../scripts/lib/page.js';
import type { SolutionRevision } from '../scripts/lib/schemas.js';

function revision(index: number): SolutionRevision {
  return {
    sha: String(index),
    shortSha: String(index),
    parentSha: index ? String(index - 1) : null,
    authoredAt: '2025-01-01T00:00:00.000Z',
    committedAt: '2025-01-01T00:00:00.000Z',
    chronologicalIndex: index,
    problemId: 1,
    language: 'rust',
    sourcePath: '1.Two Sum.rs',
    sourceFilename: '1.Two Sum.rs',
    code: '// solution',
    codeHash: 'code-hash',
    markedWrong: false,
    commitComment: 'Updated.',
    rawCommitSubject: '1 rust Updated.',
    commitBody: '',
    diffFromPreviousRelevantRevision: null,
    changedLineCounts: null,
    approachId: '',
    narrativeIndex: 0,
    shortChangeSummary: '',
    warnings: [],
  };
}

function setup() {
  const client = new OpenRouterClient();
  const generate = vi.spyOn(client, 'generate').mockResolvedValue({
    approaches: [
      {
        id: 'hash-map',
        title: 'Hash map',
        summary: 'Looks up the complement.',
        order: 0,
        revisions: [1, 2].map((revisionId) => ({
          revisionId,
          order: revisionId - 1,
          shortChange: 'Updates the lookup.',
        })),
      },
    ],
  });
  const build = (options: Partial<Parameters<typeof buildPage>[0]> = {}) =>
    buildPage({
      key: '1/rust',
      revisions: [revision(0), revision(1)],
      deleted: false,
      site: { sourceRepositoryUrl: 'https://example.com/source' },
      client,
      existing: undefined,
      noLlm: false,
      refresh: false,
      ...options,
    });
  return { build, generate };
}

beforeEach(() => {
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  vi.stubEnv('OPENROUTER_MODEL', 'test-model');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('page analysis cache', () => {
  it('reuses successful analysis and updates source metadata without a request', async () => {
    const { build, generate } = setup();
    const existing = await build();
    const deleted = await build({ existing, deleted: true });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(needsAnalysis(existing)).toBe(false);
    expect(deleted).toEqual({
      ...existing,
      source: { ...existing.source, deleted: true },
    });
    vi.stubEnv('OPENROUTER_MODEL', undefined);
    vi.stubEnv('OPENROUTER_API_KEY', undefined);
    expect(await build({ existing })).toEqual(existing);
  });

  it('retries skipped, failed, and legacy fallback analysis when configured', async () => {
    const { build, generate } = setup();
    const skipped = await build({ noLlm: true });
    expect(skipped.analysis.status).toBe('fallback');
    expect(needsAnalysis(skipped)).toBe(true);
    expect(generate).not.toHaveBeenCalled();

    const legacyFallback = {
      ...skipped,
      analysis: { ...skipped.analysis, status: 'cached' as const },
    };
    expect(needsAnalysis(legacyFallback)).toBe(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    generate.mockRejectedValueOnce(new Error('Provider unavailable'));
    const failed = await build({ existing: legacyFallback });
    expect(failed).toEqual(skipped);
    expect(needsAnalysis(failed)).toBe(true);
    expect((await build({ existing: failed })).analysis.status).toBe('llm');
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('requests a fresh narrative for changed model, prompt, or input', async () => {
    const { build, generate } = setup();
    const existing = await build();
    vi.stubEnv('OPENROUTER_MODEL', 'new-model');
    expect(needsAnalysis(existing)).toBe(true);
    const newModel = await build({ existing });
    expect(newModel.analysis.model).toBe('new-model');

    const oldPrompt = {
      ...newModel,
      analysis: { ...newModel.analysis, promptVersion: 'old' },
    };
    expect(needsAnalysis(oldPrompt)).toBe(true);
    const newPrompt = await build({ existing: oldPrompt });
    expect(newPrompt).toEqual(newModel);
    const changed = await build({
      existing: newPrompt,
      revisions: [revision(0), { ...revision(1), codeHash: 'new-code-hash' }],
    });
    expect(changed.analysis.inputHash).not.toBe(newPrompt.analysis.inputHash);
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it('requests on explicit refresh and keeps matching analysis if refresh fails', async () => {
    const { build, generate } = setup();
    const existing = await build();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    generate.mockRejectedValueOnce(new Error('Provider unavailable'));
    expect(await build({ existing, refresh: true })).toEqual(existing);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('keeps a previous model result available until its replacement succeeds', async () => {
    const { build, generate } = setup();
    const existing = await build();
    vi.stubEnv('OPENROUTER_MODEL', 'replacement');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    generate.mockRejectedValueOnce(new Error('Provider unavailable'));
    const retained = await build({ existing });
    expect(retained).toEqual(existing);
    expect(needsAnalysis(retained)).toBe(true);
    expect((await build({ existing: retained })).analysis.model).toBe(
      'replacement',
    );
  });

  it('uses deterministic fallback for a single revision even with refresh enabled', async () => {
    const { build, generate } = setup();
    const page = await build({ revisions: [revision(0)], refresh: true });
    expect(page.analysis.status).toBe('fallback');
    expect(needsAnalysis(page)).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(page.approaches[0]?.revisions[0]?.shortChangeSummary).toBe(
      'Updated.',
    );
  });
});
