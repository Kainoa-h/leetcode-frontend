import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { GitRepository } from './git.js';
import { hash } from './hashing.js';
import {
  PARSER_VERSION,
  errorsSchema,
  type GeneratedPage,
  type SolutionRevision,
  manifestSchema,
  type BuildManifest,
} from './schemas.js';
export async function readManifest(
  root: string,
): Promise<BuildManifest | null> {
  try {
    return manifestSchema.parse(
      JSON.parse(
        await fs.readFile(path.join(root, 'generated/manifest.json'), 'utf8'),
      ),
    );
  } catch {
    return null;
  }
}
export async function writeStable(file: string, value: unknown, space = 2) {
  const text = JSON.stringify(value, null, space) + '\n';
  try {
    if ((await fs.readFile(file, 'utf8')) === text) return false;
  } catch {}
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, text);
  await fs.rename(temp, file);
  return true;
}

export async function loadSeed(
  root: string,
  git: GitRepository,
  old: BuildManifest,
  head: string,
  pages: Map<string, GeneratedPage>,
  fileCount: number,
) {
  const base = old.sourceHeadSha;
  if (
    !base ||
    !old.processedCommits[base] ||
    old.parserVersion !== PARSER_VERSION ||
    fileCount !== pages.size ||
    pages.size !== Object.keys(old.groups).length
  )
    return;
  const range = base + '..' + head;
  if (
    base !== head &&
    (!(await git.isAncestor(base, head)) || !(await git.isLinearRange(range)))
  )
    return;

  const groups = new Map<string, SolutionRevision[]>();
  const deleted = new Set<string>();
  for (const [key, page] of pages) {
    if (
      old.groups[key]?.inputHash !== page.analysis.inputHash ||
      page.source.repositoryUrl !== old.sourceRepository
    )
      return;
    // Approaches are presentation order, independent of Git chronology.
    const revisions = page.approaches
      .flatMap((a) => a.revisions)
      .sort((a, b) => a.chronologicalIndex - b.chronologicalIndex);
    if (
      !revisions.length ||
      revisions.length !== page.statistics.revisionCount ||
      !isDeepStrictEqual(
        revisions.map((r) => r.sha),
        page.chronologicalRevisionShas,
      ) ||
      revisions.some(
        (r) => !old.processedCommits[r.sha] || hash(r.code) !== r.codeHash,
      )
    )
      return;
    groups.set(key, revisions);
    if (page.source.deleted) deleted.add(key);
  }
  try {
    const diagnostics = errorsSchema.parse(
      JSON.parse(
        await fs.readFile(
          path.join(root, 'generated/ingestion-errors.json'),
          'utf8',
        ),
      ),
    );
    return {
      range,
      offset: Object.keys(old.processedCommits).length,
      processedCommits: old.processedCommits,
      groups,
      deleted,
      diagnostics,
    };
  } catch {
    return;
  }
}
