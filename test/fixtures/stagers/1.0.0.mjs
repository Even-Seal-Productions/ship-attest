#!/usr/bin/env node
/**
 * Copyright (c) 2026 Alan Seales, Even Seal Productions
 * All rights reserved.
 */
// ship-attest-body-begin — everything below this line is the canonical body from
// claude-kit/ship-attest/ship-attest.mjs. Do not edit a vendored copy: change the
// kit and re-run claude-kit/ship-attest/install-repo.sh, which re-copies it.
/*
 * ship-attest — every commit carries proof that /myship ran on exactly that change.
 *
 * WHAT IT RECORDS
 *   A commit trailer, written at commit time:
 *     Ship-Attest: v1 patch=<git patch-id --verbatim of the commit's diff> findings=<text>
 *     Ship-Attest: v1 tree=<tree id> findings=<text>          (merge commits only)
 *   The trailer lives in the commit itself, so there is no side file, no notes ref,
 *   and nothing that needs its own commit (no recursion). Any clone — a second
 *   machine, CI — verifies it from history alone.
 *
 *   The patch-id binds the trailer to the CONTENT of the change: edit the commit
 *   (amend with new content, a rebase that resolves a conflict) and the id no longer
 *   matches, so it must be re-shipped. A clean rebase or cherry-pick keeps the same
 *   patch-id, so the attestation travels with the change, as it should.
 *
 * COMMANDS
 *   stage --findings <text> [--amend]   /myship: record that the STAGED change was
 *                                       audited. Single use. Prints the trailer.
 *   commit-msg <file>                   hook: refuse a commit whose staged tree was
 *                                       not staged by `stage`; write the trailer.
 *   pre-push <remote>                   hook: refuse to push any unattested commit.
 *   verify <rev-range>...               check commits (e.g. origin/dev..HEAD).
 *   report <base>..<tip>                verify, then print the /myship report line.
 *   ci                                  verify the range of a GitHub Actions event.
 *   --version
 *
 * WHAT IT IS NOT
 *   An honesty check, not a security boundary. Anyone can run `stage` without
 *   auditing, type a trailer, skip hooks with --no-verify, or backdate an author
 *   date past `enforceFrom`. It makes skipping /myship a deliberate, visible act
 *   (CI goes red, the history shows no trailer) instead of a silent omission.
 *
 * CONFIG  (.ship-attest.json at the repo root, optional)
 *   { "enforceFrom": "<ISO date>",           commits AUTHORED before this are exempt
 *     "exemptAuthors": ["\\[bot\\]"] }       regexes matched against "Name <email>"
 *   SHIP_ATTEST_CONFIG=<path> reads the config from there instead (a missing file
 *   means defaults). The CI workflow uses it to judge a push by the config, and the
 *   verifier, as they stood BEFORE that push.
 *
 * Dependency-free: Node >= 18 and git >= 2.40 (patch-id --verbatim). No npm install.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.0.0';
const TRAILER = 'Ship-Attest';
const ZERO = /^0+$/;
// Every flag that a user's git config could otherwise change is pinned, so the diff —
// and therefore the patch-id — is identical on every machine and in CI.
const DIFF_FLAGS = [
  '-p', '--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff',
  '--no-textconv', '--diff-algorithm=myers', '--src-prefix=a/', '--dst-prefix=b/',
];
const GIT_PINS = ['-c', 'core.quotePath=true', '-c', 'diff.noprefix=false', '-c', 'diff.relative=false'];

class Refusal extends Error {}

function git(args, opts = {}) {
  return execFileSync('git', [...GIT_PINS, ...args], {
    encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'], ...opts,
  });
}
const gitLine = (args) => git(args).trim();
function gitOk(args) {
  try { git(args); return true; } catch { return false; }
}

function patchIdOf(diffText) {
  if (diffText.trim() === '') return 'empty';
  const out = git(['patch-id', '--verbatim'], { input: diffText }).trim();
  return out.split(/\s+/)[0] || 'empty';
}

function emptyTree() {
  return gitLine(['hash-object', '-t', 'tree', '/dev/null']);
}

/** patch-id of what is staged now, relative to `parent` (or the empty tree). */
export function stagedPatchId(parent) {
  const base = parent ?? emptyTree();
  return patchIdOf(git(['diff', '--cached', ...DIFF_FLAGS, base]));
}

/** patch-id of commit `c` against its first parent (or the empty tree for a root). */
export function commitPatchId(c) {
  return patchIdOf(git(['diff-tree', '--root', '--no-commit-id', ...DIFF_FLAGS, c]));
}

function repoRoot() {
  return gitLine(['rev-parse', '--show-toplevel']);
}
function tokenPath() {
  // Per-worktree git dir: one worktree's stage never satisfies another's commit.
  const p = gitLine(['rev-parse', '--git-path', 'ship-attest-pending.json']);
  return p.startsWith('/') ? p : join(process.cwd(), p);
}

export function loadConfig(root = repoRoot()) {
  // CI points SHIP_ATTEST_CONFIG at the config as it stood BEFORE the push, so a push
  // cannot exempt itself by widening exemptAuthors or moving enforceFrom.
  const override = process.env.SHIP_ATTEST_CONFIG;
  const file = override !== undefined ? override : join(root, '.ship-attest.json');
  const cfg = { enforceFrom: null, exemptAuthors: ['\\[bot\\]'] };
  if (existsSync(file)) {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw.enforceFrom) {
      const t = Date.parse(raw.enforceFrom);
      if (Number.isNaN(t)) throw new Error(`.ship-attest.json: enforceFrom is not a date: ${raw.enforceFrom}`);
      cfg.enforceFrom = t;
    }
    if (Array.isArray(raw.exemptAuthors)) cfg.exemptAuthors = raw.exemptAuthors;
  }
  cfg.exemptRegexes = cfg.exemptAuthors.map((s) => new RegExp(s));
  return cfg;
}

function cleanFindings(text) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!one) throw new Refusal('--findings is required: the audit outcome, or "none".');
  return one.length > 160 ? `${one.slice(0, 157)}...` : one;
}

export function formatTrailer({ kind, id, findings }) {
  return `${TRAILER}: v1 ${kind}=${id} findings=${findings}`;
}

export function parseTrailer(message) {
  // The LAST Ship-Attest trailer wins (an amend replaces it, but be lenient).
  const lines = message.split('\n').filter((l) => l.startsWith(`${TRAILER}:`));
  if (!lines.length) return null;
  const m = lines.at(-1).match(/^Ship-Attest:\s*v1\s+(patch|tree)=(\S+)\s+findings=(.*)$/);
  if (!m) return { malformed: lines.at(-1) };
  return { kind: m[1], id: m[2], findings: m[3].trim() };
}

function inMerge() {
  return gitOk(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
}

// ---------------------------------------------------------------- stage
export function stage({ findings, amend = false }) {
  const f = cleanFindings(findings);
  const tree = gitLine(['write-tree']);
  const merge = inMerge();
  let token;
  if (merge) {
    token = { kind: 'tree', id: tree };
  } else {
    let parent = null;
    if (gitOk(['rev-parse', '-q', '--verify', 'HEAD'])) {
      parent = amend ? (gitOk(['rev-parse', '-q', '--verify', 'HEAD^']) ? 'HEAD^' : null) : 'HEAD';
    } else if (amend) {
      throw new Refusal('--amend given but there is no commit to amend.');
    }
    token = { kind: 'patch', id: stagedPatchId(parent ? gitLine(['rev-parse', parent]) : null) };
  }
  const record = { ...token, findings: f, tree, at: new Date().toISOString(), version: VERSION };
  writeFileSync(tokenPath(), JSON.stringify(record, null, 2) + '\n');
  return { record, trailer: formatTrailer({ ...token, findings: f }) };
}

// ---------------------------------------------------------------- commit-msg
export function commitMsg(msgFile) {
  const tp = tokenPath();
  if (!existsSync(tp)) {
    if (inMerge()) return { ok: true, note: 'merge commit: verified at push (a clean merge needs no attestation)' };
    throw new Refusal(
      'no /myship attestation for this commit.\n'
      + '  Run /myship. Its Commit step stages the change, then runs\n'
      + '    node scripts/ship-attest.mjs stage --findings "<audit findings, or none>"\n'
      + '  and commits with a plain `git commit` (not -a, not with paths).',
    );
  }
  const token = JSON.parse(readFileSync(tp, 'utf8'));
  const tree = gitLine(['write-tree']); // honours GIT_INDEX_FILE, i.e. what is being committed
  if (tree !== token.tree) {
    throw new Refusal(
      'the change being committed is not the one /myship staged.\n'
      + `  staged by /myship: tree ${token.tree}\n  being committed:   tree ${tree}\n`
      + '  (a fixer hook re-staged files, or `git commit -a`/paths changed the index.)\n'
      + '  Re-run `node scripts/ship-attest.mjs stage --findings ...` on the final index.',
    );
  }
  const trailer = formatTrailer(token);
  git(['interpret-trailers', '--in-place', '--if-exists', 'replace', '--trailer', trailer, msgFile]);
  unlinkSync(tp); // single use: the next commit needs its own stage
  return { ok: true, trailer };
}

// ---------------------------------------------------------------- verify
function commitInfo(c) {
  const [parents, authorTs, author] = git(['show', '-s', '--format=%P%x00%at%x00%an <%ae>', c]).split('\0');
  const body = git(['show', '-s', '--format=%B', c]);
  return { parents: parents.trim() ? parents.trim().split(' ') : [], authorTs: Number(authorTs) * 1000, author: author.trim(), body };
}

export function verifyCommit(c, cfg) {
  const info = commitInfo(c);
  const short = c.slice(0, 10);
  if (cfg.enforceFrom !== null && info.authorTs < cfg.enforceFrom) return { c, ok: true, why: 'before enforceFrom' };
  if (cfg.exemptRegexes.some((r) => r.test(info.author))) return { c, ok: true, why: `exempt author ${info.author}` };
  const t = parseTrailer(info.body);
  if (t?.malformed) return { c, ok: false, why: `${short}: malformed trailer: ${t.malformed}` };
  if (info.parents.length > 1) {
    const cc = git(['diff-tree', '--cc', '--no-commit-id', ...DIFF_FLAGS, c]).trim();
    if (cc === '') return { c, ok: true, why: 'clean merge', findings: t?.findings };
    const tree = gitLine(['rev-parse', `${c}^{tree}`]);
    if (t?.kind === 'tree' && t.id === tree) return { c, ok: true, why: 'attested merge resolution', findings: t.findings };
    return { c, ok: false, why: `${short}: merge with conflict resolution has no matching attestation (needs tree=${tree})` };
  }
  if (!t) return { c, ok: false, why: `${short}: no Ship-Attest trailer — /myship did not run on this commit` };
  const want = commitPatchId(c);
  if (t.kind !== 'patch' || t.id !== want) {
    return { c, ok: false, why: `${short}: trailer does not match the change (attested ${t.kind}=${t.id}, commit is patch=${want}) — re-run /myship after the amend/rebase` };
  }
  return { c, ok: true, why: 'attested', findings: t.findings };
}

export function commitsIn(revArgs) {
  const out = gitLine(['rev-list', '--reverse', ...revArgs]);
  return out ? out.split('\n') : [];
}

export function verifyRevs(revArgs, cfg = loadConfig()) {
  const results = commitsIn(revArgs).map((c) => verifyCommit(c, cfg));
  return { results, bad: results.filter((r) => !r.ok) };
}

function printBad(bad, context) {
  console.error(`ship-attest: refused — ${bad.length} commit(s) ${context} lack a valid /myship attestation:`);
  for (const b of bad) console.error(`  ${b.why}`);
  console.error('Run /myship on them (it re-stages and re-commits with the trailer). There is no bypass but --no-verify, which CI re-checks.');
}

// ---------------------------------------------------------------- pre-push
export function prePush(remote, stdinText) {
  const cfg = loadConfig();
  const lines = stdinText.split('\n').map((l) => l.trim()).filter(Boolean);
  const tips = [];
  for (const l of lines) {
    const [, localSha, , remoteSha] = l.split(/\s+/);
    if (!localSha || ZERO.test(localSha)) continue; // a delete pushes no commits
    const revs = [localSha];
    if (remoteSha && !ZERO.test(remoteSha) && gitOk(['cat-file', '-e', `${remoteSha}^{commit}`])) revs.push(`^${remoteSha}`);
    tips.push(revs);
  }
  if (!lines.length) tips.push(['HEAD']); // run without stdin (manual): check HEAD
  const bad = [];
  for (const revs of tips) {
    const { bad: b } = verifyRevs([...revs, '--not', `--remotes=${remote || 'origin'}`], cfg);
    bad.push(...b);
  }
  if (bad.length) { printBad(bad, 'being pushed'); return false; }
  return true;
}

// ---------------------------------------------------------------- ci
export function ciRange(env = process.env) {
  const ev = env.GITHUB_EVENT_NAME;
  const sha = env.GITHUB_SHA;
  if (ev === 'pull_request' || ev === 'pull_request_target') {
    if (!env.PR_BASE || !env.PR_HEAD) throw new Error('PR_BASE and PR_HEAD must be set for pull_request events');
    return [env.PR_HEAD, `^${env.PR_BASE}`];
  }
  if (ev === 'push') {
    const before = env.GITHUB_EVENT_BEFORE;
    if (before && !ZERO.test(before) && gitOk(['cat-file', '-e', `${before}^{commit}`])) return [sha, `^${before}`];
    // New branch: everything not already on another remote branch.
    const branch = env.GITHUB_REF_NAME;
    return [sha, '--not', `--exclude=refs/remotes/origin/${branch}`, '--remotes=origin'];
  }
  throw new Error(`unsupported event: ${ev}`);
}

// ---------------------------------------------------------------- report
export function report(range) {
  const { results, bad } = verifyRevs([range]);
  if (bad.length) { printBad(bad, `in ${range}`); return null; }
  const findings = [...new Set(results.map((r) => r.findings).filter(Boolean))];
  const nonNone = findings.filter((f) => f.toLowerCase() !== 'none');
  return `/ship run on ${range}: ${nonNone.length ? nonNone.join('; ') : 'none'}`;
}

// ---------------------------------------------------------------- cli
function arg(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export function main(argv, stdinText = '') {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'stage': {
        const { trailer } = stage({ findings: arg(rest, '--findings'), amend: rest.includes('--amend') });
        console.log(trailer);
        console.error('ship-attest: staged change recorded; the next `git commit` carries this trailer.');
        return 0;
      }
      case 'commit-msg': {
        const r = commitMsg(rest[0]);
        if (r.note) console.error(`ship-attest: ${r.note}`);
        return 0;
      }
      case 'pre-push':
        return prePush(rest[0], stdinText) ? 0 : 1;
      case 'verify': {
        if (!rest.length) throw new Error('usage: verify <rev-range>...');
        const { results, bad } = verifyRevs(rest);
        if (bad.length) { printBad(bad, `in ${rest.join(' ')}`); return 1; }
        console.log(`ship-attest: ${results.length} commit(s) ok`);
        return 0;
      }
      case 'report': {
        if (!rest[0]?.includes('..')) throw new Error('usage: report <base>..<tip>');
        const line = report(rest[0]);
        if (!line) return 1;
        console.log(line);
        return 0;
      }
      case 'ci': {
        const revs = ciRange();
        const { results, bad } = verifyRevs(revs);
        if (bad.length) { printBad(bad, 'in this event'); return 1; }
        console.log(`ship-attest: ${results.length} commit(s) ok`);
        return 0;
      }
      case '--version':
        console.log(VERSION);
        return 0;
      default:
        console.error('usage: ship-attest.mjs stage|commit-msg|pre-push|verify|report|ci|--version (see header)');
        return 2;
    }
  } catch (e) {
    if (e instanceof Refusal) { console.error(`ship-attest: refused — ${e.message}`); return 1; }
    console.error(`ship-attest: error — ${e.stderr?.toString().trim() || e.message}`);
    return 2;
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const needsStdin = process.argv[2] === 'pre-push' && !process.stdin.isTTY;
  const stdinText = needsStdin ? readFileSync(0, 'utf8') : '';
  process.exitCode = main(process.argv.slice(2), stdinText);
}
