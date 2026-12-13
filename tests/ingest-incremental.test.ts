import { execFileSync, type StdioOptions } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  indexSchema,
  manifestSchema,
  problemPageSchema,
} from '../scripts/lib/schemas.js';

const ingestScript = fileURLToPath(
  new URL('../scripts/ingest.ts', import.meta.url),
);
const siteConfig = new URL('../config/site.json', import.meta.url);
const tsx = import.meta.resolve('tsx');
const stdio: StdioOptions = ['ignore', 'pipe', 'pipe'];
const temporaryRoots: string[] = [];
const firstSolution = '1-two-sum.rs';
const secondSolution = '2-add-two-numbers.rs';
const firstPage = 'problems/1/rust.json';
const secondPage = 'problems/2/rust.json';

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ingest-test-'));
  temporaryRoots.push(root);
  const source = path.join(root, 'source');
  const trace = path.join(root, 'git-trace');
  mkdirSync(source);
  let commitNumber = 0;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio }).trim();
  const commit = (subject: string) => {
    git('add', '-A');
    const timestamp = new Date(Date.UTC(2024, 0, ++commitNumber)).toISOString();
    execFileSync('git', ['commit', '--quiet', '-m', subject], {
      cwd: source,
      stdio,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: timestamp,
        GIT_COMMITTER_DATE: timestamp,
        GIT_AUTHOR_NAME: 'Ingest Test',
        GIT_AUTHOR_EMAIL: 'ingest@example.test',
        GIT_COMMITTER_NAME: 'Ingest Test',
        GIT_COMMITTER_EMAIL: 'ingest@example.test',
      },
    });
    return git('rev-parse', 'HEAD');
  };
  const write = (file: string, content: string) =>
    writeFileSync(path.join(source, file), content);

  git('init', '--quiet');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', path.join(root, 'no-hooks'));

  function frontend(name: string) {
    const cwd = path.join(root, name);
    const generated = path.join(cwd, 'generated');
    mkdirSync(path.join(cwd, 'config'), { recursive: true });
    copyFileSync(siteConfig, path.join(cwd, 'config/site.json'));
    return {
      generated,
      ingest(...flags: string[]) {
        writeFileSync(trace, '');
        execFileSync(
          process.execPath,
          [
            '--import',
            tsx,
            ingestScript,
            '--source',
            source,
            '--no-llm',
            ...flags,
          ],
          {
            cwd,
            encoding: 'utf8',
            stdio,
            env: { ...process.env, GIT_TRACE: trace },
          },
        );
        return readFileSync(trace, 'utf8');
      },
      read(file: string): unknown {
        return JSON.parse(readFileSync(path.join(generated, file), 'utf8'));
      },
    };
  }

  return {
    commit,
    frontend,
    git,
    remove: (file: string) => rmSync(path.join(source, file)),
    write,
  };
}

function generatedFiles(generated: string) {
  return readdirSync(generated, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(generated, path.join(entry.parentPath, entry.name)),
    )
    .sort();
}

function stampGeneratedFiles(
  generated: string,
  files = generatedFiles(generated),
) {
  return files.map((file) => {
    const filename = path.join(generated, file);
    const sentinel = new Date('2000-01-01T00:00:00.000Z');
    utimesSync(filename, sentinel, sentinel);
    return {
      file,
      bytes: readFileSync(filename, 'utf8'),
      mtime: statSync(filename).mtimeMs,
    };
  });
}

function expectUnchanged(
  generated: string,
  files: ReturnType<typeof stampGeneratedFiles>,
) {
  for (const { file, bytes, mtime } of files) {
    const filename = path.join(generated, file);
    expect(readFileSync(filename, 'utf8'), file).toBe(bytes);
    expect(statSync(filename).mtimeMs, file).toBe(mtime);
  }
}

function withoutIngestionTimestamps(generated: string) {
  return Object.fromEntries(
    generatedFiles(generated).map((file) => [
      file,
      JSON.parse(
        readFileSync(path.join(generated, file), 'utf8'),
        (key, value: unknown) =>
          ['generatedAt', 'processedAt', 'updatedAt'].includes(key)
            ? undefined
            : value,
      ) as unknown,
    ]),
  );
}

describe('incremental ingestion CLI', () => {
  it('processes only appended commits and preserves unrelated pages and records', () => {
    const source = fixture();
    const incremental = source.frontend('incremental');
    const full = source.frontend('full');
    source.write(firstSolution, 'fn two_sum() -> i32 { 1 }\n');
    const first = source.commit('rust 1: first solution');
    source.write(secondSolution, 'fn add() -> i32 { 2 }\n');
    const previousHead = source.commit('malformed subject');
    incremental.ingest();
    const before = manifestSchema.parse(incremental.read('manifest.json'));
    const untouched = stampGeneratedFiles(incremental.generated, [secondPage]);

    source.write(firstSolution, 'fn two_sum() -> i32 { 3 }\n');
    const edit = source.commit('rust 1: revise solution');
    source.remove(firstSolution);
    const head = source.commit('rust 1: remove solution');
    const trace = incremental.ingest('--problem', '2');

    expect(trace).toContain(`${previousHead}..${head}`);
    expect(trace.match(/git diff-tree /g)).toHaveLength(2);
    expectUnchanged(incremental.generated, untouched);
    const after = manifestSchema.parse(incremental.read('manifest.json'));
    expect(after.sourceHeadSha).toBe(head);
    expect(after.groups['2/rust']).toEqual(before.groups['2/rust']);
    expect(after.processedCommits[first]).toEqual(
      before.processedCommits[first],
    );
    expect(after.processedCommits[previousHead]).toEqual(
      before.processedCommits[previousHead],
    );
    expect(after.processedCommits[head]?.affectedGroups).toContain('1/rust');
    const firstProblem = problemPageSchema.parse(incremental.read(firstPage));
    expect(firstProblem.source.deleted).toBe(true);
    expect(firstProblem.chronologicalRevisionShas).toEqual([first, edit]);
    expect(
      firstProblem.approaches[0]?.revisions[1]
        ?.diffFromPreviousRelevantRevision,
    ).toContain('+fn two_sum() -> i32 { 3 }');

    const fullTrace = full.ingest('--full');
    expect(fullTrace.match(/git diff-tree /g)).toHaveLength(4);
    expect(withoutIngestionTimestamps(incremental.generated)).toEqual(
      withoutIngestionTimestamps(full.generated),
    );

    const generatedBeforeNoOp = stampGeneratedFiles(incremental.generated);
    const noOpTrace = incremental.ingest();
    expect(noOpTrace).not.toContain('git diff-tree ');
    expect(generatedFiles(incremental.generated)).toEqual(
      generatedBeforeNoOp.map(({ file }) => file),
    );
    expectUnchanged(incremental.generated, generatedBeforeNoOp);

    const forcedTrace = incremental.ingest('--full');
    expect(forcedTrace.match(/git diff-tree /g)).toHaveLength(4);
    expect(withoutIngestionTimestamps(incremental.generated)).toEqual(
      withoutIngestionTimestamps(full.generated),
    );
  }, 20_000);

  it('recovers missing pages and incompatible parser checkpoints at unchanged HEAD', () => {
    const source = fixture();
    const frontend = source.frontend('recovery');
    source.write(firstSolution, 'fn two_sum() {}');
    source.commit('rust 1: first');
    frontend.ingest();
    const expected = withoutIngestionTimestamps(frontend.generated);
    rmSync(path.join(frontend.generated, firstPage));
    expect(frontend.ingest()).toContain('git diff-tree ');
    expect(withoutIngestionTimestamps(frontend.generated)).toEqual(expected);
    const manifest = manifestSchema.parse(frontend.read('manifest.json'));
    manifest.parserVersion = 'previous';
    writeFileSync(
      path.join(frontend.generated, 'manifest.json'),
      JSON.stringify(manifest),
    );
    expect(frontend.ingest()).toContain('git diff-tree ');
    expect(withoutIngestionTimestamps(frontend.generated)).toEqual(expected);
  }, 20_000);

  it('rebuilds after a history rewrite and removes pages absent from the new history', () => {
    const source = fixture();
    const incremental = source.frontend('incremental');
    const full = source.frontend('full');
    source.write(firstSolution, 'fn two_sum() -> i32 { 1 }\n');
    const base = source.commit('rust 1: first solution');
    source.write(secondSolution, 'fn add() -> i32 { 2 }\n');
    const discarded = source.commit('rust 2: second solution');
    incremental.ingest();
    expect(generatedFiles(incremental.generated)).toContain(secondPage);

    source.git('reset', '--hard', base);
    source.write(firstSolution, 'fn two_sum() -> i32 { 3 }\n');
    const replacement = source.commit('rust 1: replacement revision');
    incremental.ingest('--problem', '2');
    full.ingest('--full');

    expect(generatedFiles(incremental.generated)).not.toContain(secondPage);
    const manifest = manifestSchema.parse(incremental.read('manifest.json'));
    expect(manifest.sourceHeadSha).toBe(replacement);
    expect(manifest.processedCommits).not.toHaveProperty(discarded);
    const index = indexSchema.parse(incremental.read('index.json'));
    expect(index.questions.map(({ id }) => id)).toEqual([1]);
    expect(withoutIngestionTimestamps(incremental.generated)).toEqual(
      withoutIngestionTimestamps(full.generated),
    );
  }, 20_000);
});
