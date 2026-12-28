/**
 * Copyright (c) 2026 Alan Seales, Even Seal Productions
 * MIT License: see LICENSE.
 */
// Tests for ship-attest.mjs, the repo stub, install-repo.sh, the reusable workflow's verify step and this repo's secret scan. Run: node --test test/
// Each test builds throwaway repos under the OS temp dir and drives REAL git commits
// through a commit-msg hook that calls the script, so removing any check (the commit
// gate, the content match, the merge rule, the push gate) turns a test red.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, chmodSync, rmSync, existsSync, realpathSync, cpSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SCRIPT = join(ROOT, 'ship-attest.mjs');
const INSTALL = join(ROOT, 'install-repo.sh');
const STAGERS = join(HERE, 'fixtures', 'stagers');
const VERSION = readFileSync(SCRIPT, 'utf8').match(/^export const VERSION = '([^']+)';$/m)[1];

// Git exports these to every hook it runs (pre-commit included). Left in place they point
// each `git init` and `git commit` below at the REAL repository the hook fired in, instead of
// the throwaway one in cwd: run from lefthook's pre-commit, this suite once re-initialised its
// own repo as bare and committed onto the checked-out branch. The list is
// `git rev-parse --local-env-vars`.
const REPO_LOCAL_GIT_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX',
  'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
];
const INHERITED = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !REPO_LOCAL_GIT_VARS.includes(k)),
);
const ENV = {
  ...INHERITED,
  GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

// Every throwaway dir goes through tmp() and is removed when the file finishes.
const made = [];
function tmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function sh(cwd, cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...ENV, ...opts.env }, encoding: 'utf8', input: opts.input });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function git(cwd, ...args) {
  const r = sh(cwd, 'git', args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.err}`);
  return r.out.trim();
}
const attest = (cwd, ...args) => sh(cwd, 'node', [join(cwd, 'scripts/ship-attest.mjs'), ...args]);

function newRepo({ hooks = true, config } = {}) {
  const dir = tmp('ship-attest-');
  git(dir, 'init', '-q', '-b', 'main');
  // Fail before the first write if git resolved anything but the throwaway repo.
  assert.equal(git(dir, 'rev-parse', '--absolute-git-dir'), join(realpathSync(dir), '.git'));
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts/ship-attest.mjs'), readFileSync(SCRIPT));
  const hookDir = join(dir, '.git', 'test-hooks');
  mkdirSync(hookDir);
  if (hooks) {
    writeFileSync(join(hookDir, 'pre-commit'), `#!/bin/sh\nexec node "${join(dir, 'scripts/ship-attest.mjs')}" pre-commit\n`);
    chmodSync(join(hookDir, 'pre-commit'), 0o755);
    writeFileSync(join(hookDir, 'commit-msg'), `#!/bin/sh\nexec node "${join(dir, 'scripts/ship-attest.mjs')}" commit-msg "$1"\n`);
    chmodSync(join(hookDir, 'commit-msg'), 0o755);
  }
  git(dir, 'config', 'core.hooksPath', hookDir);
  if (config) writeFileSync(join(dir, '.ship-attest.json'), JSON.stringify(config));
  // The script and config are infrastructure, not the change under test: commit them unhooked.
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'infra');
  return dir;
}
function write(dir, file, text) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}
/** The /myship path: stage, record, commit. Returns the commit result. */
function shipCommit(dir, file, text, msg = 'change', findings = 'none') {
  write(dir, file, text);
  git(dir, 'add', file);
  const s = attest(dir, 'stage', '--findings', findings);
  assert.equal(s.code, 0, s.err);
  return sh(dir, 'git', ['commit', '-q', '-m', msg]);
}
const head = (dir) => git(dir, 'rev-parse', 'HEAD');
const verify = (dir, range) => attest(dir, 'verify', range);

test('a commit without /myship is refused at commit time', () => {
  const dir = newRepo();
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  const r = sh(dir, 'git', ['commit', '-q', '-m', 'sneaky']);
  assert.notEqual(r.code, 0, 'commit must be refused');
  assert.match(r.err, /no \/myship attestation/);
});

test('stage + commit writes a trailer that verifies, and the token is single use', () => {
  const dir = newRepo();
  const base = head(dir);
  assert.equal(shipCommit(dir, 'a.txt', 'a\n', 'add a', '2 fixed').code, 0);
  const body = git(dir, 'show', '-s', '--format=%B', 'HEAD');
  assert.match(body, /^Ship-Attest: v1 patch=[0-9a-f]{40} findings=2 fixed$/m);
  assert.equal(verify(dir, `${base}..HEAD`).code, 0);
  // Second commit without a new stage: refused (token consumed).
  write(dir, 'b.txt', 'b\n');
  git(dir, 'add', 'b.txt');
  assert.notEqual(sh(dir, 'git', ['commit', '-q', '-m', 'again']).code, 0);
});

test('a stage is good for one attempt: an attempt that dies in pre-commit leaves nothing for a later plain commit', () => {
  const dir = newRepo();
  // Another pre-commit command (a linter) fails while .abort exists; ship-attest's claim runs beside it.
  const hook = join(dir, '.git', 'test-hooks', 'pre-commit');
  writeFileSync(hook, `#!/bin/sh\nnode "${join(dir, 'scripts/ship-attest.mjs')}" pre-commit; c=$?\n[ -f "${join(dir, '.abort')}" ] && exit 1\nexit $c\n`);
  chmodSync(hook, 0o755);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  writeFileSync(join(dir, '.abort'), '');
  assert.notEqual(sh(dir, 'git', ['commit', '-q', '-m', 'first try']).code, 0, 'the lint failure aborts the commit');
  rmSync(join(dir, '.abort'));
  // The identical change, committed plainly, without /myship staging it again: refused.
  const plain = sh(dir, 'git', ['commit', '-q', '-m', 'sneaky retry']);
  assert.notEqual(plain.code, 0, 'a stage spent on a failed attempt must not authorise a plain commit');
  assert.match(plain.err, /no \/myship attestation/);
  assert.match(plain.err, /after a failed attempt, run stage again/);
  // The honest retry: stage again, commit.
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'second try']).code, 0);
  assert.match(git(dir, 'show', '-s', '--format=%B', 'HEAD'), /^Ship-Attest: v1 patch=/m);
});

test('a refused commit uses the stage up too; a stage older than the limit is refused', () => {
  const dir = newRepo();
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  write(dir, 'a.txt', 'changed after stage\n');
  git(dir, 'add', 'a.txt');
  assert.match(sh(dir, 'git', ['commit', '-q', '-m', 'x']).err, /not the one \/myship staged/);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt'); // back to what was staged: the spent stage still does not count
  assert.match(sh(dir, 'git', ['commit', '-q', '-m', 'x']).err, /no \/myship attestation/);
  // An old stage: its recorded time is past the limit.
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  const tp = join(dir, '.git', 'ship-attest-pending.json');
  const rec = JSON.parse(readFileSync(tp, 'utf8'));
  writeFileSync(tp, JSON.stringify({ ...rec, at: new Date(Date.now() - 16 * 60_000).toISOString() }));
  const old = sh(dir, 'git', ['commit', '-q', '-m', 'x']);
  assert.notEqual(old.code, 0);
  assert.match(old.err, /no \/myship attestation/);
  assert.equal(existsSync(tp), false, 'the expired stage is deleted');
});

test('a commit whose stage no pre-commit claimed is refused, and says how to fix the install', () => {
  const dir = newRepo();
  rmSync(join(dir, '.git', 'test-hooks', 'pre-commit')); // an install from before 1.1.0: commit-msg only
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  const r = sh(dir, 'git', ['commit', '-q', '-m', 'x']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not claimed by this commit attempt[\s\S]*install-repo\.sh/);
});

test('a message-only amend, whose pre-commit lefthook skips (nothing staged), is accepted with its stage', () => {
  const dir = newRepo();
  assert.equal(shipCommit(dir, 'a.txt', 'a\n', 'one').code, 0);
  const before = git(dir, 'show', '-s', '--format=%B', 'HEAD').match(/^Ship-Attest: .*$/m)[0];
  // lefthook runs no pre-commit command when no file is staged: the stage arrives unclaimed.
  rmSync(join(dir, '.git', 'test-hooks', 'pre-commit'));
  assert.equal(attest(dir, 'stage', '--amend', '--findings', 'none').code, 0);
  const r = sh(dir, 'git', ['commit', '-q', '--amend', '-m', 'one, reworded']);
  assert.equal(r.code, 0, r.err);
  assert.equal(git(dir, 'show', '-s', '--format=%B', 'HEAD').match(/^Ship-Attest: .*$/m)[0], before);
  assert.equal(verify(dir, 'HEAD~1..HEAD').code, 0);
  // Not a way round the claim: an unclaimed stage of HEAD's tree still has to be the stage of this commit.
  write(dir, 'b.txt', 'b\n');
  git(dir, 'add', 'b.txt');
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  git(dir, 'reset', '-q', 'b.txt');
  const empty = sh(dir, 'git', ['commit', '-q', '--allow-empty', '-m', 'empty']);
  assert.notEqual(empty.code, 0, 'HEAD tree, but the stage recorded another tree');
});

test('another git process holding index.lock does not refuse the commit (stage and commit-msg read a copy)', () => {
  for (const split of [false, true]) {
    const dir = newRepo();
    if (split) git(dir, 'config', 'core.splitIndex', 'true');
    const lock = join(dir, '.git', 'index.lock');
    // An editor's `git status` holds the lock through the stage and through commit-msg.
    const hook = join(dir, '.git', 'test-hooks', 'commit-msg');
    writeFileSync(hook, `#!/bin/sh\n: > "${lock}"\nnode "${join(dir, 'scripts/ship-attest.mjs')}" commit-msg "$1"; c=$?\nrm -f "${lock}"\nexit $c\n`);
    write(dir, 'a.txt', 'a\n');
    git(dir, 'add', 'a.txt');
    writeFileSync(lock, '');
    const s = attest(dir, 'stage', '--findings', 'none');
    rmSync(lock);
    assert.equal(s.code, 0, `stage with index.lock held${split ? ' (split index)' : ''}: ${s.err}`);
    const c = sh(dir, 'git', ['commit', '-q', '-m', 'locked']);
    assert.equal(c.code, 0, `commit with index.lock held in commit-msg${split ? ' (split index)' : ''}: ${c.err}`);
    assert.match(git(dir, 'show', '-s', '--format=%B', 'HEAD'), /^Ship-Attest: v1 /m);
    assert.deepEqual(readdirSync(join(dir, '.git')).filter((f) => f.includes('ship-attest-')), [], 'no copy left behind');
  }
  // `git commit -a` points GIT_INDEX_FILE at its own index.lock: the copy must be of that index, not the real one.
  const dir = newRepo();
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base');
  write(dir, 'a.txt', 'b\n');
  git(dir, 'add', 'a.txt');
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  write(dir, 'a.txt', 'c\n'); // unstaged: -a picks it up, so this is not what was staged
  const c = sh(dir, 'git', ['commit', '-a', '-q', '-m', 'all']);
  assert.notEqual(c.code, 0, 'commit -a of content the stage never saw must be refused');
  assert.match(c.err, /not the one \/myship staged/);
});

test('content changed after stage is refused (the commit is not what was audited)', () => {
  const dir = newRepo();
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  write(dir, 'a.txt', 'a\nextra\n');
  git(dir, 'add', 'a.txt');
  const r = sh(dir, 'git', ['commit', '-q', '-m', 'x']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not the one \/myship staged/);
});

test('stage requires --findings', () => {
  const dir = newRepo();
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  const r = attest(dir, 'stage');
  assert.equal(r.code, 1);
  assert.match(r.err, /--findings is required/);
});

test('a hand-written or stale trailer does not verify', () => {
  const dir = newRepo({ hooks: false });
  const base = head(dir);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', `forged\n\nShip-Attest: v1 patch=${'1'.repeat(40)} findings=none`);
  const r = verify(dir, `${base}..HEAD`);
  assert.equal(r.code, 1);
  assert.match(r.err, /does not match the change/);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'no trailer');
  assert.match(verify(dir, `${base}..HEAD`).err, /no Ship-Attest trailer/);
});

test('amend with new content invalidates; stage --amend re-attests', () => {
  const dir = newRepo();
  const base = head(dir);
  assert.equal(shipCommit(dir, 'a.txt', 'a\n').code, 0);
  // Amend content without re-staging, hooks bypassed (as a careless amend would be):
  write(dir, 'a.txt', 'a2\n');
  git(dir, 'add', 'a.txt');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '--no-edit');
  assert.equal(verify(dir, `${base}..HEAD`).code, 1);
  // The /myship path for an amend:
  assert.equal(attest(dir, 'stage', '--findings', 'none', '--amend').code, 0);
  assert.equal(sh(dir, 'git', ['commit', '-q', '--amend', '--no-edit']).code, 0);
  assert.equal(verify(dir, `${base}..HEAD`).code, 0);
  assert.equal(git(dir, 'show', '-s', '--format=%B', 'HEAD').match(/Ship-Attest:/g).length, 1, 'trailer replaced, not duplicated');
});

test('a clean rebase keeps the attestation; a conflict-resolved rebase loses it', () => {
  const dir = newRepo();
  const base = head(dir);
  write(dir, 'shared.txt', '1\n2\n3\n');
  git(dir, 'add', 'shared.txt');
  attest(dir, 'stage', '--findings', 'none');
  git(dir, 'commit', '-q', '-m', 'shared');
  const root = head(dir);
  git(dir, 'checkout', '-q', '-b', 'feat');
  assert.equal(shipCommit(dir, 'f.txt', 'feature\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  assert.equal(shipCommit(dir, 'other.txt', 'other\n').code, 0);
  git(dir, 'checkout', '-q', 'feat');
  git(dir, 'rebase', '-q', 'main');
  assert.equal(verify(dir, `${base}..HEAD`).code, 0, 'clean rebase stays attested');

  // Conflict: both sides edit line 2; resolving makes the commit's diff something nobody audited.
  git(dir, 'checkout', '-q', '-b', 'c1', root);
  assert.equal(shipCommit(dir, 'shared.txt', '1\nTWO-a\n3\n').code, 0);
  git(dir, 'checkout', '-q', '-b', 'c2', root);
  assert.equal(shipCommit(dir, 'shared.txt', '1\nTWO-b\n3\n').code, 0);
  assert.notEqual(sh(dir, 'git', ['rebase', '-q', 'c1']).code, 0);
  write(dir, 'shared.txt', '1\nTWO-merged\n3\n');
  git(dir, 'add', 'shared.txt');
  sh(dir, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.editor=true', 'rebase', '--continue']);
  const r = verify(dir, 'c1..HEAD');
  assert.equal(r.code, 1);
  assert.match(r.err, /re-run \/myship/);
});

test('a rebase that auto-resolves a clash (-X theirs) runs no commit hook, keeps the old trailer, and does not verify', () => {
  // The hook-respecting way to make an unattested commit: git runs no commit hook for a
  // rebase pick it resolves itself, so this is what CI is there to catch.
  const dir = newRepo();
  write(dir, 'shared.txt', '1\n2\n3\n');
  git(dir, 'add', 'shared.txt');
  attest(dir, 'stage', '--findings', 'none');
  git(dir, 'commit', '-q', '-m', 'shared');
  const root = head(dir);
  git(dir, 'checkout', '-q', '-b', 'up', root);
  assert.equal(shipCommit(dir, 'shared.txt', '1\nTWO-up\n3\n').code, 0);
  git(dir, 'checkout', '-q', '-b', 'mine', root);
  assert.equal(shipCommit(dir, 'shared.txt', '1\nTWO-mine\n3\nfour\n').code, 0);
  const r = sh(dir, 'git', ['rebase', '-q', '-X', 'ours', 'up']);
  assert.equal(r.code, 0, r.err);
  assert.match(git(dir, 'log', '-1', '--format=%B'), /Ship-Attest:/, 'the old trailer rode along');
  const v = verify(dir, 'up..HEAD');
  assert.equal(v.code, 1);
  assert.match(v.err, /re-run \/myship/);
});

test('clean merges need no attestation; a merge with its own changes does', () => {
  const dir = newRepo();
  const base = head(dir);
  git(dir, 'checkout', '-q', '-b', 'side');
  assert.equal(shipCommit(dir, 's.txt', 's\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  assert.equal(shipCommit(dir, 'm.txt', 'm\n').code, 0);
  // commit-msg runs during the merge; with no token it lets the merge through to the push check.
  assert.equal(sh(dir, 'git', ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']).code, 0);
  assert.equal(verify(dir, `${base}..HEAD`).code, 0, 'clean merge');

  // Evil merge: extra content smuggled into the merge commit.
  git(dir, 'checkout', '-q', '-b', 'side2', base);
  assert.equal(shipCommit(dir, 's2.txt', 's2\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'side2');
  write(dir, 'm.txt', 'm\nsmuggled\n');
  git(dir, 'add', 'm.txt');
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'evil merge']).code, 0);
  const evil = verify(dir, `${base}..HEAD`);
  assert.equal(evil.code, 1);
  assert.match(evil.err, /differs from git's automatic merge/);

  // A merge that quietly keeps one side shows nothing under `diff-tree --cc`; it must still be attested.
  git(dir, 'reset', '-q', '--hard', 'HEAD^');
  assert.equal(sh(dir, 'git', ['merge', '-q', '-s', 'ours', '-m', 'ours merge', 'side2']).code, 0);
  assert.equal(git(dir, 'diff-tree', '--cc', '--no-commit-id', 'HEAD'), '', 'the old check saw nothing');
  const ours = verify(dir, `${base}..HEAD`);
  assert.equal(ours.code, 1, '-s ours drops side2 unaudited');
  assert.match(ours.err, /differs from git's automatic merge/);
  git(dir, 'reset', '-q', '--hard', 'HEAD^');
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'side2');
  git(dir, 'rm', '-q', '-f', 's2.txt');
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'reverting merge']).code, 0);
  assert.equal(verify(dir, `${base}..HEAD`).code, 1, "a merge that reverts one side's file is refused");

  // A repo merge driver cannot make the reference merge agree with a dropped side either.
  git(dir, 'reset', '-q', '--hard', 'HEAD^');
  const beforeDriver = head(dir);
  write(dir, '.gitattributes', '* merge=keep\n');
  git(dir, 'add', '.gitattributes');
  assert.equal(shipCommit(dir, 'm.txt', 'm\n', 'attrs').code, 0);
  git(dir, 'config', 'merge.keep.driver', 'true');
  git(dir, 'checkout', '-q', '-b', 'side3', base);
  assert.equal(shipCommit(dir, 'm.txt', 'side3 edit\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  assert.equal(sh(dir, 'git', ['merge', '-q', '--no-ff', '-m', 'driver merge', 'side3']).code, 0);
  assert.equal(git(dir, 'show', 'HEAD:m.txt'), 'm', "the driver kept main's side");
  const drv = verify(dir, 'HEAD^..HEAD');
  assert.equal(drv.code, 1, 'a merge driver that drops a side is not a clean merge');
  git(dir, 'config', '--unset', 'merge.keep.driver');
  git(dir, 'reset', '-q', '--hard', beforeDriver);

  // The same merge, attested through stage (tree mode), passes.
  git(dir, 'reset', '-q', '--hard', 'HEAD^');
  git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'side2');
  write(dir, 'm.txt', 'm\nresolved\n');
  git(dir, 'add', 'm.txt');
  assert.match(attest(dir, 'stage', '--findings', 'none').out, /Ship-Attest: v1 tree=/);
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'attested merge']).code, 0);
  assert.equal(verify(dir, `${base}..HEAD`).code, 0);
});

/** main and side both edit m.txt; leaves main checked out, mid-merge, m.txt resolved to main's own text.
 * Nothing is then staged against HEAD, so lefthook runs no pre-commit command: the hook is taken away. */
function mergeResolvedToOurs() {
  const dir = newRepo();
  assert.equal(shipCommit(dir, 'm.txt', 'base\n').code, 0);
  git(dir, 'checkout', '-q', '-b', 'side');
  assert.equal(shipCommit(dir, 'm.txt', 'side\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  assert.equal(shipCommit(dir, 'm.txt', 'main\n').code, 0);
  assert.notEqual(sh(dir, 'git', ['merge', '-q', '--no-ff', 'side']).code, 0, 'the merge conflicts');
  git(dir, 'checkout', '-q', '--ours', 'm.txt');
  git(dir, 'add', 'm.txt');
  assert.equal(git(dir, 'write-tree'), git(dir, 'rev-parse', 'HEAD^{tree}'));
  rmSync(join(dir, '.git', 'test-hooks', 'pre-commit'));
  return dir;
}
const trailerOf = (dir) => git(dir, 'show', '-s', '--format=%B', 'HEAD').match(/^Ship-Attest: .*$/m)?.[0];

test("a conflicted merge resolved to its first parent's own tree gets the trailer of its stage", () => {
  const dir = mergeResolvedToOurs();
  const s = attest(dir, 'stage', '--findings', 'kept ours');
  assert.equal(s.code, 0, s.err);
  const r = sh(dir, 'git', ['commit', '-q', '-m', 'merge side']);
  assert.equal(r.code, 0, r.err);
  assert.equal(trailerOf(dir), s.out.trim());
  assert.match(trailerOf(dir), /^Ship-Attest: v1 tree=\S+ findings=kept ours$/);
  assert.equal(verify(dir, 'HEAD^..HEAD').code, 0);
});

test('the same merge without a stage gets no trailer and is refused at the push check', () => {
  const dir = mergeResolvedToOurs();
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'merge side']).code, 0);
  assert.equal(trailerOf(dir), undefined);
  const v = verify(dir, 'HEAD^..HEAD');
  assert.equal(v.code, 1);
  assert.match(v.err, /has no matching attestation/);
});

test('a stage made in one merge is not used by another merge, nor by an ordinary commit', () => {
  // Abandoned, then the same tree reached by a merge nobody audited.
  const dir = mergeResolvedToOurs();
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  git(dir, 'merge', '--abort');
  git(dir, 'branch', 'other', 'side~1');
  git(dir, 'checkout', '-q', 'other');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'other');
  git(dir, 'checkout', '-q', 'main');
  const m = sh(dir, 'git', ['merge', '-q', '-s', 'ours', '-m', 'merge other', 'other']);
  assert.equal(m.code, 0, m.err);
  assert.equal(trailerOf(dir), undefined);

  // Abandoned, then an ordinary commit with nothing staged: same tree, but not the merge that was audited.
  const two = mergeResolvedToOurs();
  assert.equal(attest(two, 'stage', '--findings', 'none').code, 0);
  git(two, 'merge', '--abort');
  const before = head(two);
  const r = sh(two, 'git', ['commit', '-q', '--allow-empty', '-m', 'empty']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /staged during a merge/);
  assert.equal(head(two), before);
});

test('an unreadable stage is refused, not crashed on, even when the commit stages nothing', () => {
  const dir = newRepo();
  rmSync(join(dir, '.git', 'test-hooks', 'pre-commit'));
  writeFileSync(join(dir, '.git', 'ship-attest-pending.json'), 'not json');
  const r = sh(dir, 'git', ['commit', '-q', '--allow-empty', '-m', 'empty']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /ship-attest: refused/);
});

test('an unclaimed merge stage does not cover a resolution changed after it', () => {
  const dir = mergeResolvedToOurs();
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  write(dir, 'm.txt', 'edited after the stage\n');
  git(dir, 'add', 'm.txt');
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'merge side']).code, 0);
  assert.equal(trailerOf(dir), undefined);
  assert.equal(verify(dir, 'HEAD^..HEAD').code, 1);
});

test('.git/info/attributes, which nothing can override, means no merge passes without an attestation', () => {
  const dir = newRepo();
  const base = head(dir);
  git(dir, 'checkout', '-q', '-b', 'side');
  assert.equal(shipCommit(dir, 's.txt', 's\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  assert.equal(shipCommit(dir, 'm.txt', 'm\n').code, 0);
  assert.equal(sh(dir, 'git', ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']).code, 0);
  assert.equal(verify(dir, `${base}..HEAD`).code, 0, 'clean merge passes');
  write(dir, '.git/info/attributes', '* merge=keep\n');
  const r = verify(dir, `${base}..HEAD`);
  assert.equal(r.code, 1);
  assert.match(r.err, /needs tree=/);
});

test('a brand-new repo: the root commit can be attested', () => {
  const dir = tmp('ship-attest-root-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.hooksPath', '/dev/null');
  write(dir, 'scripts/ship-attest.mjs', readFileSync(SCRIPT, 'utf8'));
  write(dir, 'README.md', 'hi\n');
  git(dir, 'add', '-A');
  const s = attest(dir, 'stage', '--findings', 'none');
  assert.equal(s.code, 0, s.err);
  // No hook installed yet: /myship passes the printed trailer itself.
  git(dir, 'commit', '-q', '-m', 'first', '--trailer', s.out.trim());
  assert.equal(attest(dir, 'verify', 'HEAD').code, 0);
});

test("enforceFrom exempts older commits; GitHub's bot identities are exempt, a name ending in [bot] is not", () => {
  const dir = newRepo({ hooks: false, config: { enforceFrom: '2030-01-01T00:00:00Z' } });
  const base = head(dir);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'old work');
  assert.equal(verify(dir, `${base}..HEAD`).code, 0, 'authored before enforceFrom');

  const dir2 = newRepo({ hooks: false, config: { enforceFrom: '2000-01-01T00:00:00Z' } });
  const base2 = head(dir2);
  write(dir2, 'a.txt', 'a\n');
  git(dir2, 'add', 'a.txt');
  git(dir2, 'commit', '-q', '-m', 'new work');
  assert.equal(verify(dir2, `${base2}..HEAD`).code, 1, 'after enforceFrom: needs an attestation');
  write(dir2, 'b.txt', 'b\n');
  git(dir2, 'add', 'b.txt');
  const bot = { GIT_AUTHOR_NAME: 'dependabot[bot]', GIT_AUTHOR_EMAIL: '49699333+dependabot[bot]@users.noreply.github.com' };
  sh(dir2, 'git', ['commit', '-q', '-m', 'bump'], { env: bot });
  assert.equal(verify(dir2, 'HEAD^..HEAD').code, 0, 'bot author exempt');
  const r = attest(dir2, 'report', 'HEAD^..HEAD');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(not audited, exempt author: [0-9a-f]{7} dependabot\[bot\] <49699333\+dependabot\[bot\]@users\.noreply\.github\.com>\)/, 'report names it');
  // Self-asserted lookalikes are not bots.
  for (const env of [
    { GIT_AUTHOR_NAME: 'Mallory [bot]', GIT_AUTHOR_EMAIL: 'mallory@example.com' },
    { GIT_AUTHOR_NAME: 'Mallory', GIT_AUTHOR_EMAIL: '1+x[bot]@users.noreply.github.com' },
    { GIT_AUTHOR_NAME: 'x[bot]', GIT_AUTHOR_EMAIL: '1+x[bot]@users.noreply.github.com.evil.example' },
  ]) {
    write(dir2, 'c.txt', `${env.GIT_AUTHOR_NAME}\n`);
    git(dir2, 'add', 'c.txt');
    sh(dir2, 'git', ['commit', '-q', '-m', 'spoof'], { env });
    assert.equal(verify(dir2, 'HEAD^..HEAD').code, 1, `${env.GIT_AUTHOR_NAME} <${env.GIT_AUTHOR_EMAIL}> is not exempt`);
  }
});

test('pre-push refuses unattested commits not yet on the remote, and allows attested ones', () => {
  const remote = tmp('ship-attest-remote-');
  git(remote, 'init', '-q', '--bare');
  const dir = newRepo();
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main');
  git(dir, 'fetch', '-q', 'origin');
  const before = git(dir, 'rev-parse', 'origin/main');
  assert.equal(shipCommit(dir, 'a.txt', 'a\n').code, 0);
  const line = (tip) => `refs/heads/main ${tip} refs/heads/main ${before}\n`;
  const ok = sh(dir, 'node', ['scripts/ship-attest.mjs', 'pre-push', 'origin'], { input: line(head(dir)) });
  assert.equal(ok.code, 0, ok.err);
  write(dir, 'b.txt', 'b\n');
  git(dir, 'add', 'b.txt');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'no-verify commit');
  const bad = sh(dir, 'node', ['scripts/ship-attest.mjs', 'pre-push', 'origin'], { input: line(head(dir)) });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /being pushed/);
  // A branch delete pushes nothing.
  const del = sh(dir, 'node', ['scripts/ship-attest.mjs', 'pre-push', 'origin'],
    { input: `(delete) ${'0'.repeat(40)} refs/heads/x ${before}\n` });
  assert.equal(del.code, 0);
});

test('ci verifies the push range and a pull request range', () => {
  const dir = newRepo({ hooks: false });
  const base = head(dir);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'unattested');
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head(dir), GITHUB_EVENT_BEFORE: base, GITHUB_REF_NAME: 'main' };
  assert.equal(sh(dir, 'node', ['scripts/ship-attest.mjs', 'ci'], { env }).code, 1);
  const pr = { GITHUB_EVENT_NAME: 'pull_request', PR_BASE: base, PR_HEAD: head(dir) };
  assert.equal(sh(dir, 'node', ['scripts/ship-attest.mjs', 'ci'], { env: pr }).code, 1);
  const empty = { ...env, GITHUB_EVENT_BEFORE: head(dir) };
  assert.equal(sh(dir, 'node', ['scripts/ship-attest.mjs', 'ci'], { env: empty }).code, 0);
});

test("ci on a new branch's first push checks every commit not on another remote branch, not zero", () => {
  // actions/checkout with fetch-depth 0 fetches the pushed branch itself as
  // refs/remotes/origin/<branch>. Unless that ref is excluded, the branch's own
  // tip hides every commit and the check passes vacuously.
  const dir = newRepo();
  const base = head(dir);
  git(dir, 'update-ref', 'refs/remotes/origin/main', base);
  git(dir, 'checkout', '-q', '-b', 'feature');
  assert.equal(shipCommit(dir, 'a.txt', 'a\n').code, 0);
  assert.equal(shipCommit(dir, 'b.txt', 'b\n').code, 0);
  git(dir, 'update-ref', 'refs/remotes/origin/feature', head(dir));
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head(dir), GITHUB_EVENT_BEFORE: '0'.repeat(40), GITHUB_REF_NAME: 'feature' };
  const ok = sh(dir, 'node', ['scripts/ship-attest.mjs', 'ci'], { env });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /ship-attest: 2 commit\(s\) ok/, 'both unlanded commits checked; the one on origin/main is not');
  write(dir, 'c.txt', 'c\n');
  git(dir, 'add', 'c.txt');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'no-verify commit');
  git(dir, 'update-ref', 'refs/remotes/origin/feature', head(dir));
  const bad = sh(dir, 'node', ['scripts/ship-attest.mjs', 'ci'], { env: { ...env, GITHUB_SHA: head(dir) } });
  assert.equal(bad.code, 1, 'an unattested commit on a new branch is refused');
  assert.match(bad.err, /1 commit\(s\)/);
});

test('SHIP_ATTEST_CONFIG judges by the config it names, not the pushed one', () => {
  const dir = newRepo({ hooks: false });
  const base = head(dir);
  // The push widens its own exemptions.
  write(dir, '.ship-attest.json', JSON.stringify({ exemptAuthors: ['.*'] }));
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'exempt myself');
  assert.equal(verify(dir, `${base}..HEAD`).code, 0, 'the pushed config alone lets it through');
  const missing = join(dir, '.git', 'no-such-config.json');
  const r = sh(dir, 'node', ['scripts/ship-attest.mjs', 'verify', `${base}..HEAD`], { env: { SHIP_ATTEST_CONFIG: missing } });
  assert.equal(r.code, 1, 'judged by the base (absent -> defaults), it is refused');
});

/** One step of the reusable workflow: the `run: |` block of the step with this name. */
function workflowStep(title) {
  const lines = readFileSync(join(ROOT, '.github/workflows/verify.yml'), 'utf8').split('\n');
  const name = lines.findIndex((l) => l.trim() === `- name: ${title}`);
  const start = lines.findIndex((l, i) => i > name && /^\s+run: \|\s*$/.test(l));
  assert.ok(name > 0 && start > name, `verify.yml has the step "${title}"`);
  const indent = lines[start + 1].match(/^\s*/)[0];
  const body = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() && !l.startsWith(indent)) break;
    body.push(l.slice(indent.length));
  }
  return body.join('\n');
}
const PREPARE = 'Fetch what the check reads';
const VERIFY = 'Verify /myship attestations';
/** Run the prepare step, then the verify step, as GitHub does: each in its own `bash -e`, stopping at a failure. */
function runSteps(dir, env, { token, checker = SCRIPT } = {}) {
  write(dir, '.ship-attest-checker/ship-attest.mjs', readFileSync(checker, 'utf8'));
  const common = { RUNNER_TEMP: tmp('ship-attest-rt-'), DEFAULT_BRANCH: 'main', CHECKER_SHA: 'f'.repeat(40), ...env };
  const step = (title, extra) => sh(dir, 'bash', ['-e', '-c', workflowStep(title)], { env: { ...common, ...extra } });
  const prepared = step(PREPARE, { SHIP_ATTEST_TOKEN: token });
  if (prepared.code !== 0) return { ...prepared, stoppedAt: PREPARE };
  const r = step(VERIFY, { GIT_NO_LAZY_FETCH: '1' });
  return { code: r.code, out: prepared.out + r.out, err: prepared.err + r.err };
}

test('the CI step judges by the config from BEFORE the push with the checker it was given, never a pushed copy', () => {
  const dir = newRepo({ hooks: false, config: {} });
  const base = head(dir);
  git(dir, 'update-ref', 'refs/remotes/origin/main', base);
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, 'scripts/ship-attest.mjs', 'process.exit(0)\n');
  write(dir, '.ship-attest.json', JSON.stringify({ exemptAuthors: ['.*'] }));
  write(dir, 'evil.txt', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'swap the verifier and widen the config');
  const run = (env) => runSteps(dir, { GITHUB_SHA: head(dir), ...env });
  const zero = '0'.repeat(40);
  assert.equal(run({ GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: base }).code, 1, 'push onto an attested base');
  assert.equal(run({ GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: zero, GITHUB_REF_NAME: 'feature' }).code, 1, 'new branch: default branch config');
  assert.equal(run({ GITHUB_EVENT_NAME: 'pull_request', PR_BASE: base, PR_HEAD: head(dir) }).code, 1, 'pull request');
  const none = run({ GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: base, CHECKER_SHA: '' });
  assert.equal(none.code, 1, 'no checker commit: refused, not guessed');
  assert.match(none.out, /no job\.workflow_sha/);
  const bare = sh(dir, 'bash', ['-e', '-c', workflowStep(VERIFY)], { env: { RUNNER_TEMP: tmp('ship-attest-rt-'), CHECKER_SHA: 'f'.repeat(40) } });
  assert.equal(bare.code, 1, 'a config that was never written is refused, not read as the defaults');
  assert.match(bare.out, /left no config/);
});

// ---- the clone CI has: history and trees, no file contents, from a private repo
const TOKEN = 'job-token-for-tests';
const servers = [];
after(() => { for (const s of servers) s.kill(); });

/** Serve `dir` as a private repo would be, and return ways to clone it. */
async function privateHost(dir) {
  const root = tmp('ship-attest-host-');
  const log = join(root, 'requests.log');
  writeFileSync(log, '');
  git(root, 'clone', '-q', '--bare', dir, 'r.git');
  git(join(root, 'r.git'), 'config', 'uploadpack.allowFilter', 'true');
  git(join(root, 'r.git'), 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const server = spawn('node', [join(HERE, 'fixtures', 'git-server.mjs'), root, TOKEN, log], { stdio: ['ignore', 'pipe', 'inherit'] });
  servers.push(server);
  const port = await new Promise((done, fail) => {
    server.stdout.once('data', (d) => done(String(d).trim()));
    server.once('exit', () => fail(new Error('the git server stopped')));
  });
  const url = `http://127.0.0.1:${port}`;
  const header = `http.${url}/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
  // What actions/checkout leaves behind: origin set, no credentials, and only the root files asked for.
  const clone = (light, sha = head(dir)) => {
    const to = join(tmp('ship-attest-clone-'), 'r');
    git(dirname(to), '-c', header, 'clone', '-q', '--no-checkout', ...(light ? ['--filter=blob:none'] : []), `${url}/r.git`, to);
    git(to, 'remote', 'set-head', 'origin', '--delete'); // checkout never makes origin/HEAD
    git(to, 'sparse-checkout', 'set', '--no-cone', '/.ship-attest.json');
    git(to, '-c', header, 'checkout', '-q', '--detach', sha);
    return to;
  };
  return { url, clone, server, requests: () => readFileSync(log, 'utf8').split('\n').filter(Boolean), reset: () => writeFileSync(log, '') };
}
/** Every file under .git, to look for the token in. */
const gitFiles = (dir) => readdirSync(join(dir, '.git'), { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile()).map((f) => join(f.parentPath ?? f.path, f.name));
const absent = (dir) => git(dir, 'rev-list', '--objects', '--all', '--missing=print').split('\n').filter((l) => l.startsWith('?')).length;

test('a clone without file contents gets the same verdicts as a full one: a large binary, a rename, a submodule, merges', async () => {
  const dir = newRepo({ config: { enforceFrom: '2020-01-01T00:00:00Z' } });
  const lines = (n, from = 0) => Array.from({ length: n }, (_, i) => `line ${i + from}\n`).join('');
  const base = head(dir);
  // Checked, but never read: from before enforceFrom.
  write(dir, 'old.bin', Buffer.alloc(300_000, 7));
  write(dir, 'shared.txt', lines(60));
  git(dir, 'add', '-A');
  assert.equal(sh(dir, 'git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'old'], { env: { GIT_AUTHOR_DATE: '2019-01-01T00:00:00Z' } }).code, 0);
  const oldBin = git(dir, 'rev-parse', 'HEAD:old.bin');
  const noise = (seed) => { const b = Buffer.alloc(1_000_000); let x = seed; for (let i = 0; i < b.length; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; b[i] = x >>> 16; } return b; };
  assert.equal(shipCommit(dir, 'big.bin', noise(1), 'large binary').code, 0);
  assert.equal(shipCommit(dir, 'big.bin', noise(2), 'large binary changed').code, 0);
  git(dir, 'checkout', '-q', '-b', 'side');
  assert.equal(shipCommit(dir, 'shared.txt', lines(60).replace('line 50\n', 'side\n'), 'side edit').code, 0);
  git(dir, 'checkout', '-q', 'main');
  // A rename on one side and an edit on the other: git's own merge has to read both files to match them up.
  git(dir, 'mv', 'shared.txt', 'moved.txt');
  assert.equal(shipCommit(dir, 'moved.txt', lines(60).replace('line 5\n', 'main\n'), 'rename and edit').code, 0);
  assert.equal(sh(dir, 'git', ['merge', '-q', '--no-ff', '-m', 'clean merge', 'side']).code, 0);
  assert.match(git(dir, 'show', 'HEAD:moved.txt'), /main[\s\S]*side/, 'the merge took both edits');
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},sub`);
  assert.equal(attest(dir, 'stage', '--findings', 'none').code, 0);
  assert.equal(sh(dir, 'git', ['commit', '-q', '-m', 'submodule']).code, 0);
  const good = head(dir);
  // One of each kind of refusal.
  git(dir, 'checkout', '-q', '-b', 'evil', 'HEAD~2');
  assert.equal(sh(dir, 'git', ['merge', '-q', '-s', 'ours', '-m', 'ours merge', 'side']).code, 0);
  write(dir, 'big.bin', noise(3));
  git(dir, 'add', 'big.bin');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', `forged\n\nShip-Attest: v1 patch=${'b'.repeat(40)} findings=none`);
  const bad = head(dir);

  const host = await privateHost(dir);
  for (const [sha, code] of [[good, 0], [bad, 1]]) {
    const env = { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha, GITHUB_EVENT_BEFORE: base, GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: host.url };
    const [full, light] = [false, true].map((l) => runSteps(host.clone(l, sha), env, { token: TOKEN }));
    assert.equal(full.code, code, full.err);
    assert.equal(light.code, code, light.err);
    assert.equal(light.err, full.err, 'the same refusals, with the same ids');
    assert.match(full.out, /fetched 0 file\(s\)/, 'a full clone has nothing to fetch');
    assert.match(light.out, /fetched [1-9]\d* file\(s\)/);
    assert.equal(light.out.match(/\d+ commit\(s\) ok/)?.[0], full.out.match(/\d+ commit\(s\) ok/)?.[0]);
  }
  const clone = host.clone(true, good);
  assert.equal(runSteps(clone, { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: good, GITHUB_EVENT_BEFORE: base, GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: host.url }, { token: TOKEN }).code, 0);
  assert.notEqual(sh(clone, 'git', ['cat-file', '-e', oldBin], { env: { GIT_NO_LAZY_FETCH: '1' } }).code, 0, 'a file the check never reads was not downloaded');
});

test('in a private repo, no token or a refused fetch fails the check by name; it never passes or falls back to the pushed config', async () => {
  // The base has a config, and the push widens it to exempt everyone.
  const dir = newRepo({ hooks: false, config: { major: 1 } });
  const base = head(dir);
  write(dir, '.ship-attest.json', JSON.stringify({ major: 1, exemptAuthors: ['.*'] }));
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'exempt myself');
  const host = await privateHost(dir);
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head(dir), GITHUB_EVENT_BEFORE: base, GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: host.url };
  const clone = host.clone(true);
  assert.ok(absent(clone) > 0, 'the clone is missing contents');
  for (const token of [undefined, 'wrong']) {
    host.reset();
    const r = runSteps(clone, env, { token });
    assert.equal(r.code, 2, r.out);
    assert.equal(r.stoppedAt, PREPARE);
    assert.match(r.err, /ship-attest: error — could not fetch 1 file\(s\) the check reads: [\s\S]*(Authentication failed|could not read Username)/);
    assert.doesNotMatch(r.out, /config:/, 'no config was chosen');
    assert.ok(host.requests().length && host.requests().every((l) => l.startsWith('401')), 'the host was asked and refused');
  }
  // With the token it is judged by the base's config, and refused for the right reason.
  const judged = runSteps(clone, env, { token: TOKEN });
  assert.equal(judged.code, 1);
  assert.match(judged.out, new RegExp(`config: from ${base}`));
  assert.match(judged.err, /no Ship-Attest trailer/);
  // The network going away is the same kind of failure.
  const cut = host.clone(true);
  host.server.kill();
  await new Promise((done) => { host.server.once('exit', done); if (host.server.exitCode !== null || host.server.signalCode) done(); });
  const gone = runSteps(cut, env, { token: TOKEN });
  assert.equal(gone.code, 2);
  assert.match(gone.err, /could not fetch 1 file\(s\) the check reads/);
});

test('changed files and merges that cannot be fetched are errors too, in either step', async () => {
  const dir = newRepo();
  const base = head(dir);
  assert.equal(shipCommit(dir, 'a.txt', 'one\ntwo\nthree\nfour\nfive\n').code, 0);
  const start = head(dir);
  git(dir, 'checkout', '-q', '-b', 'side');
  assert.equal(shipCommit(dir, 'a.txt', 'ONE\ntwo\nthree\nfour\nfive\n').code, 0);
  git(dir, 'checkout', '-q', 'main');
  assert.equal(shipCommit(dir, 'a.txt', 'one\ntwo\nthree\nfour\nFIVE\n').code, 0);
  assert.equal(sh(dir, 'git', ['merge', '-q', '--no-ff', '-m', 'merge', 'side']).code, 0);
  const merge = head(dir);
  const host = await privateHost(dir);
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: host.url };
  const change = { ...env, GITHUB_SHA: start, GITHUB_EVENT_BEFORE: base };
  // Only the merge is new, so its parents' files are what is missing.
  const merged = { ...env, GITHUB_EVENT_NAME: 'pull_request', PR_BASE: `${merge}^1`, PR_HEAD: merge, GITHUB_SHA: merge };
  for (const [name, e] of [['change', change], ['merge', merged]]) {
    const clone = host.clone(true, e.GITHUB_SHA);
    const r = runSteps(clone, e, {});
    assert.equal(r.code, 2, `${name}: ${r.out}`);
    assert.equal(r.stoppedAt, PREPARE);
    // The verify step alone never fetches, even where it could.
    const alone = sh(clone, 'node', [SCRIPT, 'ci'], { env: { ...e, GIT_NO_LAZY_FETCH: '1' } });
    assert.equal(alone.code, 2, `${name}: ${alone.out}`);
    assert.equal(runSteps(clone, e, { token: TOKEN }).code, 0, name);
  }
});

test('a missing config and a force-pushed old tip behave as they did in a full clone', async () => {
  const dir = newRepo({ hooks: false });
  const base = head(dir);
  write(dir, '.ship-attest.json', JSON.stringify({ exemptAuthors: ['.*'] }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'install');
  const install = head(dir);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'later');
  const host = await privateHost(dir);
  const run = (light, sha, before) => runSteps(host.clone(light, sha), {
    GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha, GITHUB_EVENT_BEFORE: before, GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: host.url, DEFAULT_BRANCH: '',
  }, { token: TOKEN });
  for (const light of [false, true]) {
    const first = run(light, install, base);
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /no earlier copy \(install commit\), using the pushed one/);
    const none = run(light, base, '0'.repeat(40));
    assert.match(none.out, /config: none anywhere, using the defaults/);
    const forced = run(light, head(dir), 'c'.repeat(40));
    assert.match(forced.out, /using the pushed one/, 'an old tip the clone does not have is passed over');
    assert.match(forced.out, /3 commit\(s\) ok/, 'and every commit is checked, as for a new branch');
  }
});

test('the token reaches git only in the prepare step, only for its own server, and is written nowhere', async () => {
  const dir = newRepo();
  const base = head(dir);
  assert.equal(shipCommit(dir, 'a.txt', 'a\n').code, 0);
  const host = await privateHost(dir);
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head(dir), GITHUB_EVENT_BEFORE: base, GITHUB_REF_NAME: 'main' };
  const clone = host.clone(true);
  const other = runSteps(clone, { ...env, GITHUB_SERVER_URL: 'https://github.com' }, { token: TOKEN });
  assert.equal(other.code, 2, 'a token for github.com is not sent to another host');
  const ok = runSteps(clone, { ...env, GITHUB_SERVER_URL: host.url, GIT_TRACE_CURL: '1' }, { token: TOKEN });
  assert.equal(ok.code, 0, ok.err);
  const secret = [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString('base64')];
  for (const s of secret) {
    assert.ok(!(ok.out + ok.err).includes(s), 'not in the log');
    for (const f of gitFiles(clone)) assert.ok(!readFileSync(f).includes(s), `not in ${f}`);
  }
  const wf = readFileSync(join(ROOT, '.github/workflows/verify.yml'), 'utf8');
  assert.equal(wf.match(/github\.token/g).length, 1, 'one step is given the token');
  const [, prepare, check] = wf.split(new RegExp(`- name: (?:${PREPARE}|${VERIFY})\n`));
  assert.match(prepare, /SHIP_ATTEST_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(check, /GIT_NO_LAZY_FETCH: '1'/);
  assert.equal(wf.match(/persist-credentials: false/g).length, 2, 'neither checkout keeps its token');
  assert.match(wf, /filter: blob:none/);
});

test('the reusable workflow checks out this repo at its own commit, holds no secrets and writes nothing', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/verify.yml'), 'utf8');
  assert.match(wf, /repository: Even-Seal-Productions\/ship-attest\n\s+ref: \$\{\{ job\.workflow_sha \}\}/);
  assert.match(wf, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(wf, /^\s*secrets:|secrets\.[A-Za-z]/m, 'no secrets declared or read');
  assert.match(wf, /node \.ship-attest-checker\/ship-attest\.mjs ci/);
  assert.ok(wf.indexOf('Pin the checker') < wf.indexOf('actions/checkout'), 'an empty sha stops the job before checkout could fall back to the default branch');
  for (const u of wf.match(/^\s+(?:- )?uses: [^\s]+/gm)) assert.match(u, /@[0-9a-f]{40}$/, `${u}: every action pinned by commit`);
  const setups = wf.split('actions/setup-node').slice(1);
  assert.equal(setups.length, 2);
  for (const s of setups) assert.match(s.slice(0, 200), /package-manager-cache: false/, 'a pnpm repo has no pnpm on the runner');
});

test('report prints the /myship line with the recorded findings', () => {
  const dir = newRepo();
  const base = head(dir);
  shipCommit(dir, 'a.txt', 'a\n', 'one', 'none');
  shipCommit(dir, 'b.txt', 'b\n', 'two', '1 minor fixed');
  const r = attest(dir, 'report', `${base}..HEAD`);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `/ship run on ${base}..HEAD: 1 minor fixed`);
});

const CALL = 'uses: Even-Seal-Productions/ship-attest/.github/workflows/verify.yml@v1';
const inst = (dir, ...args) => sh(dir, 'bash', [INSTALL, dir, ...args], { env: { SHIP_ATTEST_HOME: ROOT } });
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
function bareRepo(prefix, files = {}) {
  const dir = tmp(prefix);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [f, t] of Object.entries(files)) write(dir, f, t);
  return dir;
}

test('install-repo.sh is idempotent, preserves an existing extends list, and --check finds drift', () => {
  const dir = bareRepo('ship-attest-install-', {
    'lefthook.yml': 'extends:\n  - other.yml\npre-commit:\n  commands:\n    secrets:\n      run: ggshield secret scan pre-commit\n',
    '.github/workflows/ci.yml': 'name: ci\n',
  });
  const hdr = join(dir, 'hdr.txt');
  writeFileSync(hdr, '/** Product header */\n');
  const run = () => inst(dir, '--header', hdr, '--enforce-from', '2026-12-02T00:00:00Z');
  assert.equal(run().code, 0);
  const files = ['lefthook.yml', 'scripts/ship-attest.mjs', '.lefthook/ship-attest.yml', '.ship-attest.json', '.github/workflows/ship-attest.yml'];
  const snapshot = () => files.map((f) => read(dir, f));
  const first = snapshot();
  assert.match(first[0], /^extends:\n {2}- \.lefthook\/ship-attest\.yml\n {2}- other\.yml\n/);
  assert.match(first[1], /^\/\/ biome-ignore-all format[^\n]*\n(?:\/\/ biome-ignore-all [^\n]*\n){2}\/\*\* Product header \*\/\n\/\/ ship-attest-stub-begin/);
  assert.ok(first[4].includes(`    ${CALL}\n`), first[4]);
  assert.match(first[4], /branches: \['\*\*'\]/, 'every branch by default, so a required check can gate direct pushes');
  assert.match(first[4], /\n {6}runs-on: ubuntu-latest\n?$/);
  assert.doesNotMatch(first[4], /__[A-Z]+__/, 'no placeholder left in the workflow');
  assert.deepEqual(JSON.parse(first[3]), { enforceFrom: '2026-12-02T00:00:00Z', exemptAuthors: [JSON.parse(first[3]).exemptAuthors[0]], major: 1, checker: VERSION });
  assert.equal(run().code, 0);
  assert.deepEqual(snapshot(), first, 'second run changes nothing');
  const ok = inst(dir, '--check');
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /up to date \(checker: ship-attest \d+\.\d+\.\d+\)/);
  // A repo on self-hosted runners sets its own; a later plain re-run must not put ubuntu-latest back.
  const runner = "${{ vars.CI_RUNNER || 'ubuntu-latest' }}";
  assert.equal(inst(dir, '--header', hdr, '--runner', runner, '--branches', 'dev, main', '--env', 'FORCE_JAVASCRIPT_ACTIONS_TO_NODE24=true').code, 0);
  const custom = read(dir, '.github/workflows/ship-attest.yml');
  assert.ok(custom.includes(`      runs-on: ${runner}\n`), custom);
  assert.match(custom, /branches: \[dev, main\]/);
  assert.match(custom, /\n {6}env: \|\n {8}FORCE_JAVASCRIPT_ACTIONS_TO_NODE24=true\n$/);
  assert.equal(run().code, 0);
  assert.equal(read(dir, '.github/workflows/ship-attest.yml'), custom, 're-run keeps the runner, branches and env');
  writeFileSync(join(dir, 'scripts/ship-attest.mjs'), first[1].replace("'node:fs'", "'node:fs' "));
  assert.equal(inst(dir, '--check').code, 1, 'an edited stub is drift');
});

test('install-repo.sh converts a vendored install: stub in, branches and runner kept, what it drops is named', () => {
  const vendoredWf = [
    'name: ship-attest', 'on:', '  push:', '    branches: [dev]', '  pull_request:', 'jobs:', '  ship-attest:',
    '    name: ship-attest', '    runs-on: self-hosted', '    steps:', '      - name: Repo preamble', '        run: echo hi',
    '      - name: Verify /myship attestations', '        run: |', '          node "$RUNNER_TEMP/ship-attest.mjs" ci',
    '          # from scripts/ship-attest.mjs', '',
  ].join('\n');
  const dir = bareRepo('ship-attest-convert-', {
    'scripts/ship-attest.mjs': readFileSync(join(STAGERS, '1.2.1.mjs'), 'utf8'),
    '.github/workflows/ship-attest.yml': vendoredWf,
    '.ship-attest.json': JSON.stringify({ enforceFrom: '2026-12-01T00:00:00Z', exemptAuthors: ['^Renovate '] }),
  });
  const pre = inst(dir, '--check');
  assert.equal(pre.code, 1);
  assert.match(pre.out, /not the stub/);
  const r = inst(dir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /replaced the vendored checker/);
  assert.match(r.out, /WARN {2}\.github\/workflows\/ship-attest\.yml is being rewritten[\s\S]*Repo preamble/);
  const dropped = r.out.slice(r.out.indexOf('being rewritten'), r.out.indexOf('WROTE .github'));
  assert.doesNotMatch(dropped, /runs-on|name: ship-attest|# from/, 'kept lines (at any indent) and comments are not reported as dropped');
  const wf = read(dir, '.github/workflows/ship-attest.yml');
  assert.match(wf, /branches: \[dev\]/);
  assert.match(wf, /\n {6}runs-on: self-hosted\n?$/);
  assert.doesNotMatch(wf, /scripts\/ship-attest\.mjs/);
  assert.deepEqual(JSON.parse(read(dir, '.ship-attest.json')), { enforceFrom: '2026-12-01T00:00:00Z', exemptAuthors: ['^Renovate '], major: 1, checker: VERSION });
  assert.equal(inst(dir, '--check').code, 0);
  assert.doesNotMatch(inst(dir).out, /WARN {2}\.github/, 'a re-run over its own output warns about nothing');
});

test('a --header beginning with #! keeps the shebang first, and --check still reads the Biome lines', () => {
  const dir = bareRepo('ship-attest-shebang-');
  const hdr = join(dir, 'hdr.txt');
  writeFileSync(hdr, '#!/usr/bin/env node\n/** Licence */\n');
  assert.equal(inst(dir, '--header', hdr).code, 0);
  const stub = read(dir, 'scripts/ship-attest.mjs');
  assert.match(stub, /^#!\/usr\/bin\/env node\n\/\/ biome-ignore-all format[^\n]*\n(?:\/\/ biome-ignore-all [^\n]*\n){2}\/\*\* Licence \*\/\n\/\/ ship-attest-stub-begin/);
  assert.equal(inst(dir, '--check').code, 0);
  writeFileSync(join(dir, 'scripts/ship-attest.mjs'), stub.replace(/\/\/ biome-ignore-all lint[^\n]*\n/, ''));
  assert.equal(inst(dir, '--check').code, 1, 'a dropped Biome line is drift');
});

test('the stub runs the checker from SHIP_ATTEST_HOME, passes exit codes through, and refuses without it', () => {
  const dir = newRepo();
  // enforceFrom before the infra commit: left at the install's "now", a second boundary between the two
  // exempted that commit and the empty-stdin pre-push below passed (flaky on CI, 2026-12-12)
  assert.equal(inst(dir, '--ci', 'no', '--enforce-from', '2000-01-01T00:00:00Z').code, 0);
  const stub = join(dir, 'scripts/ship-attest.mjs');
  const v = sh(dir, 'node', [stub, '--version'], { env: { SHIP_ATTEST_HOME: ROOT } });
  assert.equal(v.out.trim(), `ship-attest ${readFileSync(SCRIPT, 'utf8').match(/VERSION = '([^']+)'/)[1]}`);
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  const bad = sh(dir, 'node', [stub, 'stage'], { env: { SHIP_ATTEST_HOME: ROOT } });
  assert.equal(bad.code, 1, 'a refusal stays a refusal through the stub');
  assert.match(bad.err, /--findings is required/);
  const gone = sh(dir, 'node', [stub, 'stage', '--findings', 'none'], { env: { SHIP_ATTEST_HOME: join(dir, 'nowhere') } });
  assert.equal(gone.code, 1);
  assert.match(gone.err, /checker is not installed[\s\S]*git clone https:\/\/github\.com\/Even-Seal-Productions\/ship-attest /);
  // stdin reaches the checker: a push that only deletes a branch carries no commits. Without the
  // stdin the checker would judge HEAD (an unattested infra commit) and refuse.
  const del = `refs/heads/x ${'0'.repeat(40)} refs/heads/x ${head(dir)}\n`;
  assert.equal(sh(dir, 'node', [stub, 'pre-push', 'origin'], { env: { SHIP_ATTEST_HOME: ROOT }, input: del }).code, 0);
  assert.equal(sh(dir, 'node', [stub, 'pre-push', 'origin'], { env: { SHIP_ATTEST_HOME: ROOT }, input: '' }).code, 1);
});

test('the stub refuses a checker older than the repo\'s "checker" floor, or one whose version it cannot read', () => {
  const dir = newRepo();
  assert.equal(inst(dir, '--ci', 'no', '--enforce-from', '2000-01-01T00:00:00Z').code, 0);
  const stub = join(dir, 'scripts/ship-attest.mjs');
  const cfg = () => JSON.parse(read(dir, '.ship-attest.json'));
  assert.equal(cfg().checker, VERSION, 'the installer records the release it installed with');
  const run = (home) => sh(dir, 'node', [stub, '--version'], { env: { SHIP_ATTEST_HOME: home } });
  assert.equal(run(ROOT).code, 0, 'the installing release passes its own floor');
  // an older checkout (a stale clone, or one rolled back by hand)
  const old = tmp('ship-attest-old-');
  copyFileSync(join(STAGERS, '1.3.4.mjs'), join(old, 'ship-attest.mjs'));
  const stale = run(old);
  assert.equal(stale.code, 1);
  assert.match(stale.err, new RegExp(`wants checker ${VERSION.replaceAll('.', '\\.')} or newer; .* is 1\\.3\\.4[\\s\\S]*git -C .* pull --ff-only`));
  // a checker whose VERSION line is not there is not trusted either
  writeFileSync(join(old, 'ship-attest.mjs'), 'console.log("anything")\n');
  assert.match(run(old).err, /is unreadable/);
  // numeric, not string, comparison: 1.10.0 is newer than 1.9.9
  writeFileSync(join(old, 'ship-attest.mjs'), "export const VERSION = '1.10.0';\nconsole.log('ran')\n");
  write(dir, '.ship-attest.json', JSON.stringify({ ...cfg(), checker: '1.9.9' }));
  assert.equal(run(old).out.trim(), 'ran');
  write(dir, '.ship-attest.json', JSON.stringify({ ...cfg(), checker: '1.10.1' }));
  assert.equal(run(old).code, 1);
  write(dir, '.ship-attest.json', JSON.stringify({ ...cfg(), checker: 'latest' }));
  assert.equal(run(ROOT).code, 1, 'a floor that is not x.y.z refuses rather than being ignored');
  // no floor at all (an install from before 1.3.5) runs whatever is there, as before
  const { checker: _, ...noFloor } = cfg();
  write(dir, '.ship-attest.json', JSON.stringify(noFloor));
  assert.equal(run(old).code, 0);
});

test('the stub has no empty block, which ESLint\'s recommended no-empty rule refuses in the repos that hold it', () => {
  const stub = readFileSync(join(ROOT, 'templates/stub.mjs'), 'utf8');
  assert.doesNotMatch(stub, /(?:\)|\belse|\btry|\bcatch|\bfinally|\bdo)\s*\{\s*\}/);
});

test('install-repo.sh adds the checker floor in place, raises it on a re-run, never lowers it, and --check wants it', () => {
  const dir = bareRepo('ship-attest-floor-');
  const text = '{\n  "enforceFrom": "2026-12-01T00:00:00Z",\n  "exemptAuthors": [\n    "^Renovate "\n  ],\n  "major": 1\n}\n';
  write(dir, '.ship-attest.json', text);
  assert.equal(inst(dir, '--ci', 'no').code, 0);
  const check0 = () => inst(dir, '--check');
  assert.equal(read(dir, '.ship-attest.json'), text.replace('"major": 1\n}', `"major": 1,\n  "checker": "${VERSION}"\n}`), 'the repo layout is kept');
  assert.equal(check0().code, 0);
  write(dir, '.ship-attest.json', text.replace('"major": 1\n}', '"major": 1,\n  "checker": "1.0.0"\n}'));
  const low = check0();
  assert.equal(low.code, 1);
  assert.match(low.out, /no "checker" floor, or one older than this release/);
  assert.equal(inst(dir, '--ci', 'no').code, 0);
  assert.equal(JSON.parse(read(dir, '.ship-attest.json')).checker, VERSION, 'raised');
  write(dir, '.ship-attest.json', text.replace('"major": 1\n}', '"major": 1,\n  "checker": "1.99.0"\n}'));
  assert.match(inst(dir, '--ci', 'no').out, /OK {4}\.ship-attest\.json exists/);
  assert.equal(JSON.parse(read(dir, '.ship-attest.json')).checker, '1.99.0', 'never lowered');
});

test('a repo installed for another major is refused by every command but --version', () => {
  const dir = newRepo({ config: { major: 2 } });
  write(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  const r = attest(dir, 'stage', '--findings', 'none');
  assert.equal(r.code, 1);
  assert.match(r.err, /major 2; this checker is [\d.]+ \(major 1\)/);
  assert.equal(attest(dir, 'verify', 'HEAD').code, 1);
  assert.equal(attest(dir, '--version').code, 0);
  const ok = newRepo({ config: { major: 1 } });
  assert.equal(shipCommit(ok, 'a.txt', 'a\n').code, 0);
});

test('compatibility: every earlier 1.x stager writes trailers this verifier accepts', () => {
  const versions = readdirSync(STAGERS).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4));
  assert.ok(versions.length >= 4, versions.join());
  const current = readFileSync(SCRIPT, 'utf8').match(/VERSION = '([^']+)'/)[1];
  const cmp = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
  for (const v of versions) {
    assert.ok(v.startsWith('1.') && cmp(v, current) <= 0, `fixture ${v} is not an earlier 1.x`);
    const dir = newRepo();
    writeFileSync(join(dir, 'scripts/ship-attest.mjs'), readFileSync(join(STAGERS, `${v}.mjs`)));
    if (cmp(v, '1.1.0') < 0) rmSync(join(dir, '.git', 'test-hooks', 'pre-commit')); // no pre-commit command before 1.1.0
    const base = head(dir);
    assert.equal(shipCommit(dir, 'a.txt', `${v}\n`, `by ${v}`, 'none').code, 0, `${v} commits`);
    assert.equal(shipCommit(dir, 'b.txt', 'two\n', 'second').code, 0);
    const r = sh(dir, 'node', [SCRIPT, 'verify', `${base}..HEAD`]);
    assert.equal(r.code, 0, `${v}: ${r.err}`);
    assert.match(r.out, /2 commit\(s\) ok/);
  }
});

test('the release being tested has its own stager fixture, so the next release tests against it', () => {
  const current = readFileSync(SCRIPT, 'utf8').match(/VERSION = '([^']+)'/)[1];
  assert.ok(existsSync(join(STAGERS, `${current}.mjs`)), `add test/fixtures/stagers/${current}.mjs (a copy of ship-attest.mjs)`);
  assert.equal(readFileSync(join(STAGERS, `${current}.mjs`), 'utf8'), readFileSync(SCRIPT, 'utf8'), 'the fixture is the released file');
});

test('install-repo.sh creates a lefthook.yml with the secret scan where none exists', () => {
  const dir = bareRepo('ship-attest-install2-');
  assert.equal(inst(dir).code, 0);
  const lh = read(dir, 'lefthook.yml');
  assert.match(lh, /ggshield secret scan pre-commit/);
  assert.match(lh, /- \.lefthook\/ship-attest\.yml/);
  assert.equal(existsSync(join(dir, '.prettierignore')), false, 'no .prettierignore invented');
  assert.equal(existsSync(join(dir, '.cursor')), false, 'no agent rules where the repo has no .cursor/');
  assert.equal(existsSync(join(dir, '.github/workflows/ship-attest.yml')), false, 'no CI where the repo has none');
});

test('the caller reads the Node version from .nvmrc where the repo has one, else leaves Node 24 to verify.yml', () => {
  const plain = bareRepo('ship-attest-node-', { '.github/workflows/ci.yml': 'name: ci\n' });
  assert.equal(inst(plain).code, 0);
  assert.doesNotMatch(read(plain, '.github/workflows/ship-attest.yml'), /node-version/);
  const pinned = bareRepo('ship-attest-nvmrc-', { '.github/workflows/ci.yml': 'name: ci\n', '.nvmrc': '22\n' });
  assert.equal(inst(pinned).code, 0);
  assert.match(read(pinned, '.github/workflows/ship-attest.yml'), /\n {6}node-version-file: \.nvmrc\n/);
  assert.equal(inst(pinned, '--check').code, 0);
});

// A kit of its own: the working copy's installer and checker, committed, so a pin has a clean commit to name.
function kitCopy() {
  const kit = tmp('ship-attest-kit-');
  for (const f of ['install-repo.sh', 'ship-attest.mjs', '.github/workflows/verify.yml']) write(kit, f, read(ROOT, f));
  cpSync(join(ROOT, 'templates'), join(kit, 'templates'), { recursive: true });
  git(kit, 'init', '-q', '-b', 'main');
  git(kit, 'add', '-A');
  git(kit, 'commit', '-q', '--no-verify', '-m', 'kit');
  return kit;
}

test("adding the major and the checker floor to .ship-attest.json keeps the repo's own formatting", () => {
  const cfg = '{\n  "enforceFrom": "2026-12-01T00:00:00Z",\n  "exemptAuthors": ["^Renovate "]\n}\n';
  const dir = bareRepo('ship-attest-fmt-', { '.github/workflows/ci.yml': 'name: ci\n', '.ship-attest.json': cfg });
  assert.equal(inst(dir).code, 0);
  assert.equal(read(dir, '.ship-attest.json'), cfg.replace('"]\n}', `"],\n  "major": 1,\n  "checker": "${VERSION}"\n}`));
  assert.equal(inst(dir, '--check').code, 0);
});

test('--pin calls verify.yml by commit, a re-run keeps the pin, and --check accepts it', () => {
  const kit = kitCopy();
  const pinInst = (dir, ...args) => sh(dir, 'bash', [join(kit, 'install-repo.sh'), dir, ...args], { env: { SHIP_ATTEST_HOME: kit } });
  const dir = bareRepo('ship-attest-pin-', { '.github/workflows/ci.yml': 'name: ci\n' });
  const first = pinInst(dir, '--pin');
  assert.equal(first.code, 0);
  assert.match(first.out, /not on the remote yet/);
  const sha = git(kit, 'rev-parse', 'HEAD');
  const ver = sh(kit, 'node', [join(kit, 'ship-attest.mjs'), '--version']).out.trim().replace('ship-attest ', 'v');
  const pinned = `uses: Even-Seal-Productions/ship-attest/.github/workflows/verify.yml@${sha} # ${ver}`;
  const wf = () => read(dir, '.github/workflows/ship-attest.yml');
  assert.ok(wf().includes(pinned), 'pinned by commit, release named');
  assert.ok(!wf().includes(CALL), 'no moving tag left');
  assert.equal(pinInst(dir, '--check').code, 0);
  assert.equal(pinInst(dir).code, 0);
  assert.ok(wf().includes(pinned), 'a plain re-run keeps the pin');
  writeFileSync(join(kit, 'ship-attest.mjs'), `${read(kit, 'ship-attest.mjs')}\n// edit\n`);
  const dirty = pinInst(dir);
  assert.equal(dirty.code, 2);
  assert.match(dirty.err, /uncommitted changes to the checker/);
  writeFileSync(join(dir, '.github/workflows/ship-attest.yml'), wf().replace(sha, 'f'.repeat(39)));
  assert.match(pinInst(dir, '--check').out, /does not call verify\.yml@v1/);
});

test("install-repo.sh narrows a pre-1.2.0 [bot] exemption and keeps the repo's other entries; --check flags one left", () => {
  const dir = bareRepo('ship-attest-bot-');
  assert.equal(inst(dir).code, 0);
  const fresh = JSON.parse(read(dir, '.ship-attest.json'));
  assert.equal(fresh.exemptAuthors.length, 1);
  assert.ok(new RegExp(fresh.exemptAuthors[0]).test('github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>'));
  assert.ok(!new RegExp(fresh.exemptAuthors[0]).test('x[bot] <x@example.com>'));
  write(dir, '.ship-attest.json', JSON.stringify({ enforceFrom: '2020-01-01T00:00:00Z', exemptAuthors: ['\\[bot\\]', '^Renovate '], major: 1 }));
  const check = inst(dir, '--check');
  assert.equal(check.code, 1);
  assert.match(check.out, /exempts any author containing \[bot\]/);
  assert.match(inst(dir).out, /FIXED \.ship-attest\.json/);
  assert.deepEqual(JSON.parse(read(dir, '.ship-attest.json')), { enforceFrom: '2020-01-01T00:00:00Z', exemptAuthors: [fresh.exemptAuthors[0], '^Renovate '], major: 1, checker: VERSION });
  assert.equal(inst(dir, '--check').code, 0);
  assert.match(inst(dir).out, /OK {4}\.ship-attest\.json exists/, 'a re-run changes nothing');
  write(dir, '.ship-attest.json', JSON.stringify({ major: 2 }));
  assert.match(inst(dir, '--check').out, /another ship-attest major/);
  assert.equal(inst(dir).code, 2, 'the installer will not convert a repo of another major');
});

test('the suite never acts on the repository of the hook it runs under', () => {
  // The names git itself reports must all be scrubbed; a new git adding one turns this red.
  const reported = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n');
  for (const name of reported) assert.ok(REPO_LOCAL_GIT_VARS.includes(name), `${name} is not scrubbed`);
  for (const name of REPO_LOCAL_GIT_VARS) assert.equal(ENV[name], undefined, `${name} leaked into the test env`);
  // Behaviour: with a hook's variables pointing at a decoy repo, helpers still use the one in cwd.
  const decoy = tmp('ship-attest-decoy-');
  git(decoy, 'init', '-q', '-b', 'main');
  const before = readFileSync(join(decoy, '.git', 'config'), 'utf8');
  const hookEnv = { ...process.env, GIT_DIR: join(decoy, '.git'), GIT_INDEX_FILE: join(decoy, '.git', 'index'), GIT_WORK_TREE: decoy };
  const r = spawnSync(process.execPath, ['--test', '--test-name-pattern', 'the token is single use', fileURLToPath(import.meta.url)], { env: hookEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(decoy, '.git', 'config'), 'utf8'), before, 'the decoy repo config was rewritten');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'HEAD'], { cwd: decoy, env: ENV }).status !== 0, true, 'a commit landed in the decoy repo');
});

test('install-repo.sh keeps formatters off the stub and writes the agent rules once', () => {
  const dir = bareRepo('ship-attest-install3-');
  writeFileSync(join(dir, '.prettierignore'), 'dist'); // no trailing newline
  mkdirSync(join(dir, '.cursor'));
  assert.equal(inst(dir).code, 0);
  const ignore = read(dir, '.prettierignore');
  assert.match(ignore, /^dist\n# Written by ship-attest[^\n]*\nscripts\/ship-attest\.mjs\n$/);
  const rules = join(dir, '.cursor/rules/myship.mdc');
  assert.match(readFileSync(rules, 'utf8'), /ship-attest\.mjs stage --findings/);
  writeFileSync(rules, 'repo-specific edit\n');
  assert.equal(inst(dir).code, 0);
  assert.equal(read(dir, '.prettierignore'), ignore, 'the ignore line is added once');
  assert.equal(readFileSync(rules, 'utf8'), 'repo-specific edit\n', "a repo's own edits to the rules survive a re-install");
});

test('a repo-managed caller survives a re-install; --check still requires the @v1 call and refuses secrets', () => {
  const dir = bareRepo('ship-attest-install4-', { '.github/workflows/ci.yml': 'name: ci\n' });
  assert.equal(inst(dir).code, 0);
  const wf = join(dir, '.github/workflows/ship-attest.yml');
  const own = `# ship-attest: repo-managed\n${readFileSync(wf, 'utf8')}    concurrency: ship-attest\n`;
  writeFileSync(wf, own);
  assert.equal(inst(dir, '--runner', 'other').code, 0);
  assert.equal(readFileSync(wf, 'utf8'), own, 'the installer left the repo-managed workflow alone');
  assert.equal(inst(dir, '--check').code, 0);
  writeFileSync(wf, own.replace('    uses:', '    secrets: inherit\n    uses:'));
  const leak = inst(dir, '--check');
  assert.equal(leak.code, 1);
  assert.match(leak.out, /passes secrets/);
  writeFileSync(wf, own.replace('@v1', '@main'));
  assert.match(inst(dir, '--check').out, /does not call verify\.yml@v1/);
});

test('the secret scan uses GitGuardian, and gitleaks only while the monthly quota is used up', () => {
  // The real script, with stand-in scanners on PATH that record how they were called.
  const scan = (tools) => {
    const bin = tmp('ship-attest-scan-');
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${join(bin, 'calls')}"\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const r = spawnSync('/bin/sh', [join(ROOT, 'scripts/hooks/secret-scan.sh')], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
    const calls = existsSync(join(bin, 'calls')) ? read(bin, 'calls').trim().split('\n') : [];
    return { code: r.status, err: r.stderr, last: calls.at(-1) };
  };
  const ggshield = (quota, found = 0) => `[ "$1" = quota ] && printf '${quota}'\n[ "$1" = secret ] && exit ${found}\nexit 0`;
  const left = (n) => `{"count": 1, "limit": 10000, "remaining": ${n}, "since": "2026-10-13"}`;
  const GG = 'ggshield secret scan pre-commit';
  const GL = 'gitleaks git --pre-commit --staged --redact --verbose --no-banner .';

  for (const quota of [left(9000), left(10), '']) { // '' = the quota cannot be read
    const r = scan({ ggshield: ggshield(quota), gitleaks: 'exit 0' });
    assert.deepEqual([r.code, r.last], [0, GG], `quota: ${quota}`);
  }
  assert.equal(scan({ ggshield: ggshield(left(9000), 1) }).code, 1, 'a GitGuardian finding fails the commit');
  for (const quota of [left(0), '{\\n  "count": 1,\\n  "remaining": 0\\n}\\n']) {
    const r = scan({ ggshield: ggshield(quota), gitleaks: 'exit 0' });
    assert.deepEqual([r.code, r.last], [0, GL], `quota: ${quota}`);
    assert.match(r.err, /scanning with gitleaks/);
  }
  assert.equal(scan({ ggshield: ggshield(left(0)), gitleaks: 'exit 1' }).code, 1, 'a gitleaks finding fails the commit');
  const blocked = [[{ ggshield: ggshield(left(0)) }, /brew install gitleaks/], [{}, /brew install ggshield/], [{ ggshield: 'exit 3' }, /ggshield auth login/]];
  for (const [tools, hint] of blocked) {
    const r = scan(tools);
    assert.equal(r.code, 1);
    assert.match(r.err, hint);
  }
  assert.match(readFileSync(join(ROOT, 'lefthook.yml'), 'utf8'), /^ +run: sh scripts\/hooks\/secret-scan\.sh$/m, 'the hook runs the script');
});
