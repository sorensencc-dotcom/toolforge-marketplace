import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyStashes,
  countStatusSuppressedZ,
  hasSubmoduleGitlinkZ,
  parseArgs,
  parseReflogEpochIso,
  parseStatusPorcelainV2Z,
  parseWorktreeListZ,
  partitionIgnoredEntries,
} from './worktree-cleanup.mjs';

test('parseArgs: --dry-run and --audit always override --prune', () => {
  assert.equal(parseArgs(['--prune', '--dry-run']).shouldPrune, false);
  assert.equal(parseArgs(['--prune', '--audit']).shouldPrune, false);
  assert.equal(parseArgs(['--prune', '--yes']).shouldPrune, true);
  assert.equal(parseArgs([]).shouldPrune, false);
});

test('parseWorktreeListZ parses branch, detached, locked, prunable', () => {
  const raw = [
    'worktree /repo',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /wt-a',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked reason',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\0');
  const rows = parseWorktreeListZ(raw);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].branch, 'main');
  assert.equal(rows[1].detached, true);
  assert.equal(rows[1].locked, true);
  assert.equal(rows[1].prunable, true);
});

test('parseStatusPorcelainV2Z fails closed without branch.oid header', () => {
  assert.equal(parseStatusPorcelainV2Z('').ok, false);
  const ok = parseStatusPorcelainV2Z(
    '# branch.oid abcdef\0# branch.head feat/x\0! node_modules/\0! .env\0',
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.dirtyCount, 0);
  assert.deepEqual(ok.ignored, ['node_modules/', '.env']);
});

test('partitionIgnoredEntries keeps only real allowlisted dirs as rebuildable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'packages', 'app', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.env'), 'SECRET=1\n');
    const out = partitionIgnoredEntries(tmp, ['packages/app/node_modules/', 'dist/', '.env']);
    assert.deepEqual(out.rebuildable, ['packages/app/node_modules/']);
    assert.deepEqual(out.nonDependency, ['dist/', '.env']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('index suppression, submodules, reflog epoch, and stashes', () => {
  assert.equal(countStatusSuppressedZ('S foo.js\0h bar.js\0H baz.js\0'), 2);
  assert.equal(hasSubmoduleGitlinkZ('100644 abc 0\ta.txt\x00160000 def 0\tsub\x00'), true);
  assert.equal(hasSubmoduleGitlinkZ('100644 abc 0\ta.txt\x00'), false);
  assert.equal(parseReflogEpochIso('HEAD@{1700000000}'), '2023-11-14T22:13:20.000Z');
  assert.equal(parseReflogEpochIso(''), null);
  assert.deepEqual(classifyStashes('stash@{0}: WIP on feat/a: abc msg\n', 'feat/a'), {
    branchMatch: true,
    unknownOwner: false,
  });
  assert.deepEqual(classifyStashes('custom stash message\n', 'feat/a'), {
    branchMatch: false,
    unknownOwner: true,
  });
});
