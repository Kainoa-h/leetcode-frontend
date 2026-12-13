#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { GitRepository } from './lib/git.js';
import { collectHistory } from './lib/history.js';
import { hash } from './lib/hashing.js';
import { buildPage, needsAnalysis } from './lib/page.js';
import { OpenRouterClient } from './lib/openrouter.js';
import { loadSeed, readManifest, writeStable } from './lib/manifest.js';
import {
  annotateSearchRevisions,
  configuredAnnotationModel,
} from './lib/search.js';
import {
  SCHEMA_VERSION,
  PARSER_VERSION,
  PROMPT_VERSION,
  problemPageSchema,
  indexSchema,
  manifestSchema,
  errorsSchema,
  siteSchema,
  type BuildManifest,
  type GeneratedPage,
  type GeneratedIndex,
} from './lib/schemas.js';
function args(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    source: get('--source'),
    full: argv.includes('--full'),
    refresh: argv.includes('--refresh-llm'),
    dryRun: argv.includes('--dry-run'),
    noLlm: argv.includes('--no-llm'),
    problem: get('--problem'),
    language: get('--language'),
    verbose: argv.includes('--verbose'),
  };
}
async function main() {
  const flags = args(process.argv.slice(2));
  if (!flags.source)
    throw new Error('Missing --source <path> (a full Git clone)');
  const root = process.cwd();
  const source = path.resolve(flags.source);
  console.log(`[ingest] Validating source repository at ${source}`);
  try {
    if (!(await fs.stat(source)).isDirectory()) throw new Error();
  } catch {
    throw new Error(
      `Source path does not exist or is not a directory: ${source}`,
    );
  }
  console.log(
    '[ingest] Reading site configuration and previous generated state',
  );
  const site = siteSchema.parse(
    JSON.parse(await fs.readFile(path.join(root, 'config/site.json'), 'utf8')),
  );
  const git = new GitRepository(source);
  const head = await git.verify();
  const old = await readManifest(root);
  console.log(`[git] Source HEAD ${head}`);
  const directory = path.join(root, 'generated/problems');
  const files = await listJson(directory);
  const existing = new Map<string, GeneratedPage>();
  for (const file of files) {
    try {
      const page = problemPageSchema.parse(
        JSON.parse(await fs.readFile(file, 'utf8')),
      );
      const key = page.problem.id + '/' + page.language.id;
      if (file === path.join(directory, key + '.json')) existing.set(key, page);
    } catch {
      console.warn('[cache] Invalid page', file);
    }
  }

  const seed =
    !flags.full && old && old.sourceRepository === site.sourceRepositoryUrl
      ? await loadSeed(root, git, old, head, existing, files.length)
      : undefined;
  console.log(
    '[history]',
    seed ? 'Incremental ' + seed.range : 'Full re-index',
  );
  const history = await collectHistory(git, seed);
  const affected = new Set([...history.affectedGroups.values()].flat());
  const client = new OpenRouterClient();
  const pages: GeneratedPage[] = [];
  const changed = new Set<string>();
  const canRequest =
    !flags.noLlm &&
    process.env.OPENROUTER_API_KEY &&
    process.env.OPENROUTER_MODEL;
  const isSelected = (id: string, language: string) =>
    (!flags.problem || Number(id) === Number(flags.problem)) &&
    (!flags.language || flags.language === language);
  for (const key of [...history.groups.keys()].sort()) {
    const [id, language] = key.split('/') as [string, string];
    const selected = isSelected(id, language);
    const previous = existing.get(key);
    if (
      seed &&
      previous &&
      !affected.has(key) &&
      !(selected && canRequest && needsAnalysis(previous, flags.refresh))
    ) {
      pages.push(previous);
      continue;
    }
    if (flags.verbose) console.log('[group]', key);
    const page = await buildPage({
      key,
      revisions: history.groups.get(key)!,
      deleted: history.deleted.has(key),
      site,
      client,
      existing: previous,
      noLlm: flags.noLlm || !selected,
      refresh: flags.refresh,
    });
    if (!isDeepStrictEqual(previous, page)) changed.add(key);
    pages.push(page);
  }
  const questionMap = new Map<number, GeneratedIndex['questions'][number]>();
  for (const p of pages) {
    let q = questionMap.get(p.problem.id);
    if (!q) {
      q = {
        id: p.problem.id,
        title: p.problem.title,
        slug: p.problem.slug,
        languages: [],
        firstCommittedAt: p.statistics.firstCommittedAt,
        lastCommittedAt: p.statistics.lastCommittedAt,
      };
      questionMap.set(p.problem.id, q);
    }
    if ((p.statistics.lastCommittedAt ?? '') > (q.lastCommittedAt ?? '')) {
      q.title = p.problem.title;
      q.slug = p.problem.slug;
      q.lastCommittedAt = p.statistics.lastCommittedAt;
    }
    if ((p.statistics.firstCommittedAt ?? '') < (q.firstCommittedAt ?? '~'))
      q.firstCommittedAt = p.statistics.firstCommittedAt;
    q.languages.push({
      id: p.language.id,
      label: p.language.label,
      route: `/problems/${p.problem.id}/${p.language.id}/`,
      revisionCount: p.statistics.revisionCount,
      approachCount: p.statistics.approachCount,
      incorrectRevisionCount: p.statistics.incorrectRevisionCount,
      lastCommittedAt: p.statistics.lastCommittedAt,
    });
  }
  const now = new Date().toISOString();
  const generatedAt =
    old &&
    old.sourceHeadSha === head &&
    !changed.size &&
    old.parserVersion === PARSER_VERSION &&
    old.promptVersion === PROMPT_VERSION
      ? old.generatedAt
      : now;
  const index: GeneratedIndex = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    sourceHeadSha: head,
    questions: [...questionMap.values()].sort((a, b) => a.id - b.id),
  };
  indexSchema.parse(index);
  const groups: BuildManifest['groups'] = {};
  for (const p of pages) {
    const key = p.problem.id + '/' + p.language.id;
    const previous = old?.groups[key];
    groups[key] = {
      problemId: p.problem.id,
      language: p.language.id,
      inputHash: p.analysis.inputHash,
      outputPath: 'generated/problems/' + key + '.json',
      promptVersion: p.analysis.promptVersion,
      model: p.analysis.model,
      analysisStatus: p.analysis.status,
      updatedAt: previous && !changed.has(key) ? previous.updatedAt : now,
    };
  }
  const processedCommits: BuildManifest['processedCommits'] = {
    ...seed?.processedCommits,
  };
  for (const c of history.commits)
    processedCommits[c.sha] = {
      contentHash: hash({
        subject: c.rawSubject,
        body: c.rawBody,
        files: c.changedFiles,
      }),
      affectedGroups: history.affectedGroups.get(c.sha) ?? [],
      processedAt: old?.processedCommits[c.sha]?.processedAt ?? now,
    };
  const manifest: BuildManifest = {
    schemaVersion: SCHEMA_VERSION,
    sourceRepository: site.sourceRepositoryUrl,
    sourceHeadSha: head,
    generatedAt,
    parserVersion: PARSER_VERSION,
    promptVersion: PROMPT_VERSION,
    processedCommits,
    groups,
  };
  const diagnostics = errorsSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    warnings: [...(seed?.diagnostics.warnings ?? []), ...history.warnings],
    errors: seed?.diagnostics.errors ?? [],
  });
  if (!flags.dryRun) {
    const annotationModel = flags.noLlm
      ? undefined
      : configuredAnnotationModel();
    if (annotationModel)
      await annotateSearchRevisions({
        root,
        pages: pages.filter((page) =>
          isSelected(String(page.problem.id), page.language.id),
        ),
        client,
        model: annotationModel,
        refresh: flags.refresh,
      });
    for (const page of pages) {
      const key = page.problem.id + '/' + page.language.id;
      if (changed.has(key))
        await writeStable(path.join(directory, key + '.json'), page);
    }
    if (!seed) {
      const expected = new Set(
        Object.keys(groups).map((key) => path.join(directory, key + '.json')),
      );
      for (const file of files) if (!expected.has(file)) await fs.unlink(file);
    }
    await writeStable(path.join(root, 'generated/index.json'), index);
    await writeStable(
      path.join(root, 'generated/ingestion-errors.json'),
      diagnostics,
    );
    // Advance the checkpoint only after all dependent files are in place.
    await writeStable(
      path.join(root, 'generated/manifest.json'),
      manifestSchema.parse(manifest),
    );
  }
  console.log(
    `[done] ${history.commits.length} commits parsed, ${changed.size} pages changed, ${client.calls.count} LLM calls, ${diagnostics.warnings.length} warnings; HEAD ${head}`,
  );
}

async function listJson(dir: string): Promise<string[]> {
  try {
    const out: string[] = [];
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...(await listJson(p)));
      else if (e.name.endsWith('.json')) out.push(p);
    }
    return out;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}
main().catch((e) => {
  console.error(`[error] ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
