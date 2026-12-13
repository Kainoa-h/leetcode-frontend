import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { GitRepository } from '../scripts/lib/git.js';
import { collectHistory } from '../scripts/lib/history.js';

it('extends seeded history across edits, identical renames, and deletions', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'solution-history-'));
  try {
    const git = new GitRepository(directory);
    await git.git(['init', '--initial-branch=main']);
    await git.git(['config', 'user.email', 'test@example.com']);
    await git.git(['config', 'user.name', 'Test']);
    const commit = async (subject: string) => {
      await git.git(['add', '.']);
      await git.git(['-c', 'commit.gpgsign=false', 'commit', '-m', subject]);
      return git.verify();
    };

    const firstPath = path.join(directory, '1-first.rs');
    const renamedPath = path.join(directory, '1-renamed.rs');
    const updatedCode = 'fn main() { println!("updated"); }\n';
    await writeFile(firstPath, 'fn main() {}\n');
    const base = await commit('1: initial solution');
    const seed = await collectHistory(git);

    await writeFile(firstPath, updatedCode);
    const edit = await commit('1: edit solution');
    await git.git(['mv', '1-first.rs', '1-renamed.rs']);
    const rename = await commit('1: rename solution');
    await rm(renamedPath);
    const deletion = await commit('Remove inactive solution');

    const range = `${base}..${deletion}`;
    expect(await git.isLinearRange(range)).toBe(true);
    const incremental = await collectHistory(git, {
      range,
      offset: seed.commits.length,
      groups: seed.groups,
      deleted: seed.deleted,
    });
    const full = await collectHistory(git);

    expect(incremental.commits.map(({ sha }) => sha)).toEqual([
      edit,
      rename,
      deletion,
    ]);
    expect(incremental.commits).toEqual(full.commits.slice(1));
    expect(incremental.groups).toEqual(full.groups);
    expect(incremental.warnings).toEqual(full.warnings);
    expect(incremental.affectedGroups).toEqual(
      new Map([
        [edit, ['1/rust']],
        [deletion, ['1/rust']],
      ]),
    );
    expect(incremental.deleted.has('1/rust')).toBe(true);
    expect(incremental.groups.get('1/rust')?.at(-1)).toMatchObject({
      sha: edit,
      chronologicalIndex: 1,
      changedLineCounts: { additions: 1, deletions: 1 },
    });

    await writeFile(renamedPath, updatedCode);
    const restoration = await commit('1: restore solution');
    const restored = await collectHistory(git, {
      range: `${deletion}..${restoration}`,
      offset: full.commits.length,
      groups: incremental.groups,
      deleted: incremental.deleted,
    });
    expect(restored.deleted.has('1/rust')).toBe(false);
    expect(restored.affectedGroups.get(restoration)).toEqual(['1/rust']);
    expect(restored.groups.get('1/rust')).toHaveLength(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
