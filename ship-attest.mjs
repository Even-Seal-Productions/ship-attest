/**
 * Copyright (c) 2026 Alan Seales, Even Seal Productions
 * MIT License: see LICENSE.
 */
/*
 * ship-attest — every commit carries proof that /myship ran on exactly that change.
 *
 * WHAT IT RECORDS
 *   A commit trailer, written at commit time:
 *     Ship-Attest: v1 patch=<git patch-id --verbatim of the commit's diff> findings=<text>
 *     Ship-Attest: v1 tree=<tree id> findings=<text>          (merge commits only)
 *   A merge needs none when its tree is exactly git's automatic merge of its two
 *   parents (`git merge-tree --write-tree`, git 2.40+, repo merge drivers ignored); any other merge needs tree=.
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
 *                                       audited. Prints the trailer. Good for ONE commit
 *                                       attempt, within STAGE_TTL_MIN minutes.
 *   pre-commit                          hook: claim the stage for this attempt. A stage an
 *                                       earlier attempt claimed (a hook failed, the message
 *                                       was empty) is spent and is deleted here.
 *   commit-msg <file>                   hook: refuse a commit whose staged tree was
 *                                       not staged by `stage`; write the trailer. The
 *                                       stage is used up whatever the outcome.
 *   pre-push <remote>                   hook: refuse to push any unattested commit.
 *   verify <rev-range>...               check commits (e.g. origin/dev..HEAD).
 *   report <base>..<tip>                verify, then print the /myship report line.
 *   ci                                  verify the range of a GitHub Actions event.
 *   ci-prepare <config-out>             before `ci`, in a clone without file contents: write the
 *                                       config from BEFORE the push, and fetch only the contents
 *                                       `ci` reads. The one step that is given a token.
 *   --version                           prints `ship-attest <version>`
 *
 * WHAT IT IS NOT
 *   An honesty check, not a security boundary. Anyone can run `stage` without
 *   auditing, type a trailer, skip hooks with --no-verify, or backdate an author
 *   date past `enforceFrom`. It makes skipping /myship a deliberate, visible act
 *   (CI goes red, the history shows no trailer) instead of a silent omission.
 *
 * CONFIG  (.ship-attest.json at the repo root, optional)
 *   { "enforceFrom": "<ISO date>",           commits AUTHORED before this are exempt
 *     "exemptAuthors": [BOT_AUTHORS] }        regexes matched against "Name <email>";
 *                                           the default is GitHub's bot noreply form only.
 *   An author is self-asserted, so `report` names every commit an author rule exempted.
 *   SHIP_ATTEST_CONFIG=<path> reads the config from there instead (a missing file
 *   means defaults). The CI workflow uses it to judge a push by the config, and the
 *   verifier, as they stood BEFORE that push.
 *
 * ONE ATTEMPT PER STAGE
 *   A stage authorises the next commit attempt only. pre-commit marks it claimed;
 *   commit-msg deletes it before checking anything. So an attempt that dies anywhere
 *   (pre-commit, an empty message, a refusal) leaves nothing a later plain `git commit`
 *   of the identical change could use: the next attempt needs its own stage. A stage
 *   older than STAGE_TTL_MIN is refused and deleted.
 *
 * ONE COPY
 *   This file lives only in https://github.com/Even-Seal-Productions/ship-attest. A repo
 *   holds a small stub at scripts/ship-attest.mjs that runs this file from the local
 *   checkout ($SHIP_ATTEST_HOME, default ~/code/ship-attest), and its CI calls this
 *   repo's reusable workflow, which checks this file out at the workflow's own commit.
 *   A repo's .ship-attest.json names the "major" it was installed for; any other major
 *   refuses every command, so a checkout a major ahead or behind cannot judge it. Its
 *   "checker" is the oldest release the repo accepts (the installing one): the stub refuses
 *   an older checkout, so a stale or rolled-back clone never judges it (CI pins by commit).
 *   Within one major, a newer verifier accepts every trailer an older stager wrote
 *   (the trailer format is the major's contract; test/compat proves it per release).
 *
 *   A commit that stages nothing (a message-only `commit --amend`, `--allow-empty`)
 *   runs no lefthook pre-commit command, so its stage arrives unclaimed: commit-msg
 *   accepts it when the tree being committed is HEAD's. So does a conflicted merge
 *   resolved to exactly HEAD's tree, if the stage was made in that same merge.
 *
 * Dependency-free: Node >= 18 and git >= 2.40 (patch-id --verbatim). No npm install.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.3.9';
/** The trailer contract this checker speaks. A repo's .ship-attest.json "major" must equal it. */
export const MAJOR = 1;
/** GitHub's own bot identity, e.g. `dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>`.
 * Anchored: a name that merely ends in [bot] is not a bot. */
export const BOT_AUTHORS = '^[^<]*\\[bot\\] <\\d+\\+[^@<>]+\\[bot\\]@users\\.noreply\\.github\\.com>$';
export const STAGE_TTL_MIN = 15;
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

/**
 * The tree the index (GIT_INDEX_FILE, if git set one) holds, without taking index.lock. `git write-tree` on the
 * real index locks it, so an editor's `git status` running at that instant refused the commit (a
 * report, 2026-12-08). It works on a copy beside the index instead: the same directory, so a split index finds its
 * shared index file.
 */
export function indexTree() {
  const index = gitLine(['rev-parse', '--path-format=absolute', '--git-path', 'index']); // honours GIT_INDEX_FILE
  const copy = `${index}.ship-attest-${process.pid}`;
  try {
    if (existsSync(index)) copyFileSync(index, copy); // none yet (a new repo): write-tree on a missing copy is empty
    return git(['write-tree'], { env: { ...process.env, GIT_INDEX_FILE: copy } }).trim();
  } finally {
    rmSync(copy, { force: true });
    rmSync(`${copy}.lock`, { force: true });
  }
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
  const cfg = { enforceFrom: null, exemptAuthors: [BOT_AUTHORS] };
  if (existsSync(file)) {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw.enforceFrom) {
      const t = Date.parse(raw.enforceFrom);
      if (Number.isNaN(t)) throw new Error(`.ship-attest.json: enforceFrom is not a date: ${raw.enforceFrom}`);
      cfg.enforceFrom = t;
    }
    if (Array.isArray(raw.exemptAuthors)) cfg.exemptAuthors = raw.exemptAuthors;
    if (raw.major !== undefined) cfg.major = raw.major;
  }
  cfg.exemptRegexes = cfg.exemptAuthors.map((s) => new RegExp(s));
  return cfg;
}

/** Refuse when the repo was installed for another major: its trailers are not this checker's to judge. */
export function checkMajor(cfg = loadConfig()) {
  if (cfg.major !== undefined && cfg.major !== MAJOR) {
    throw new Refusal(
      `.ship-attest.json is for ship-attest major ${cfg.major}; this checker is ${VERSION} (major ${MAJOR}).\n`
      + '  Check out the matching major in $SHIP_ATTEST_HOME (default ~/code/ship-attest).',
    );
  }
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

/** The commit being merged in, or null outside a merge. */
function mergeHead() {
  return gitOk(['rev-parse', '-q', '--verify', 'MERGE_HEAD']) ? gitLine(['rev-parse', 'MERGE_HEAD']) : null;
}

// ---------------------------------------------------------------- stage
export function stage({ findings, amend = false }) {
  const f = cleanFindings(findings);
  const tree = indexTree();
  const merging = mergeHead();
  let token;
  if (merging) {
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
  const record = { ...token, findings: f, tree, ...(merging && { mergeHead: merging }), at: new Date().toISOString(), version: VERSION };
  writeFileSync(tokenPath(), JSON.stringify(record, null, 2) + '\n');
  return { record, trailer: formatTrailer({ ...token, findings: f }) };
}

// ---------------------------------------------------------------- pre-commit
function readToken(tp) {
  try {
    return JSON.parse(readFileSync(tp, 'utf8'));
  } catch {
    return null; // unreadable: treated as no stage
  }
}
function expired(token, now = Date.now()) {
  const at = Date.parse(token?.at);
  return Number.isNaN(at) || now - at > STAGE_TTL_MIN * 60_000;
}

/** Claim the stage for this commit attempt; a stage already claimed belongs to an attempt that died. */
export function preCommit(now = Date.now()) {
  const tp = tokenPath();
  if (!existsSync(tp)) return { ok: true };
  const token = readToken(tp);
  if (!token || token.claimed || expired(token, now)) {
    unlinkSync(tp);
    return { ok: true, note: 'a stage left by an earlier commit attempt (or an expired one) was discarded; run stage again' };
  }
  writeFileSync(tp, JSON.stringify({ ...token, claimed: new Date(now).toISOString() }, null, 2) + '\n');
  return { ok: true };
}

// ---------------------------------------------------------------- commit-msg
const NO_STAGE =
  'no /myship attestation for this commit.\n'
  + '  Run /myship. Its Commit step stages the change, then runs\n'
  + '    node scripts/ship-attest.mjs stage --findings "<audit findings, or none>"\n'
  + '  and commits with a plain `git commit` (not -a, not with paths).\n'
  + '  A stage is good for one commit attempt: after a failed attempt, run stage again.';

export function commitMsg(msgFile, now = Date.now()) {
  const tp = tokenPath();
  const merging = mergeHead();
  const unattestedMerge = { ok: true, note: 'merge commit: verified at push (a clean merge needs no attestation)' };
  if (!existsSync(tp)) {
    if (merging) return unattestedMerge;
    throw new Refusal(NO_STAGE);
  }
  const token = readToken(tp);
  unlinkSync(tp); // one attempt per stage: used up here, whatever happens next
  const tree = indexTree(); // honours GIT_INDEX_FILE, i.e. what is being committed
  if (!token?.claimed) {
    // lefthook skips its pre-commit commands when nothing is staged, so a commit of HEAD's own tree
    // (a message-only amend, --allow-empty, a conflicted merge resolved to our side) never claims its
    // stage. The tree match below still applies.
    const headTree = gitOk(['rev-parse', '-q', '--verify', 'HEAD^{tree}']) ? gitLine(['rev-parse', 'HEAD^{tree}']) : null;
    // `git merge` runs no pre-commit either, so a merge takes only a stage made in that same merge.
    if (merging && !(token?.mergeHead === merging && token.tree === tree && tree === headTree)) return unattestedMerge;
    if (tree !== headTree) throw new Refusal(
      'the stage was not claimed by this commit attempt (no ship-attest pre-commit hook ran).\n'
      + '  Re-run ship-attest/install-repo.sh and `lefthook install`, then stage again.',
    );
  }
  if (token?.kind === 'tree' && !merging) {
    throw new Refusal('the change was staged during a merge, and this commit is not one. Run stage again.');
  }
  if (expired(token, now)) {
    throw new Refusal(`the /myship stage is older than ${STAGE_TTL_MIN} min. Run stage again on the final index.`);
  }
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
  return { ok: true, trailer };
}

// ---------------------------------------------------------------- verify
function commitInfo(c) {
  const [parents, authorTs, author] = git(['show', '-s', '--format=%P%x00%at%x00%an <%ae>', c]).split('\0');
  const body = git(['show', '-s', '--format=%B', c]);
  return { parents: parents.trim() ? parents.trim().split(' ') : [], authorTs: Number(authorTs) * 1000, author: author.trim(), body };
}

/** The passing verdict of a commit the config exempts, whose contents are never read; otherwise null. */
function exemption(c, info, cfg) {
  if (cfg.enforceFrom !== null && info.authorTs < cfg.enforceFrom) return { c, ok: true, why: 'before enforceFrom' };
  if (cfg.exemptRegexes.some((r) => r.test(info.author))) return { c, ok: true, why: `exempt author ${info.author}`, exempt: info.author };
  return null;
}

export function verifyCommit(c, cfg) {
  const info = commitInfo(c);
  const short = c.slice(0, 10);
  const exempt = exemption(c, info, cfg);
  if (exempt) return exempt;
  const t = parseTrailer(info.body);
  if (t?.malformed) return { c, ok: false, why: `${short}: malformed trailer: ${t.malformed}` };
  if (info.parents.length > 1) {
    const tree = gitLine(['rev-parse', `${c}^{tree}`]);
    // Clean means exactly what git's own merge of the parents gives. `diff-tree --cc` is not enough:
    // it is also empty for a merge that silently keeps one side (`-s ours`, a hand-reverted hunk).
    if (info.parents.length === 2 && autoMergeTree(info.parents) === tree) return { c, ok: true, why: 'clean merge', findings: t?.findings };
    if (t?.kind === 'tree' && t.id === tree) return { c, ok: true, why: 'attested merge resolution', findings: t.findings };
    return { c, ok: false, why: `${short}: merge differs from git's automatic merge of its parents and has no matching attestation (needs tree=${tree})` };
  }
  if (!t) return { c, ok: false, why: `${short}: no Ship-Attest trailer — /myship did not run on this commit` };
  const want = commitPatchId(c);
  if (t.kind !== 'patch' || t.id !== want) {
    return { c, ok: false, why: `${short}: trailer does not match the change (attested ${t.kind}=${t.id}, commit is patch=${want}) — re-run /myship after the amend/rebase` };
  }
  return { c, ok: true, why: 'attested', findings: t.findings };
}

/** The tree `git merge-tree` produces for two parents, or null when it conflicts. Needs git 2.40+.
 * The merge is git's plain one, whatever the repo says: a `.gitattributes` merge driver (`merge=keep`
 * with `merge.keep.driver=true`) would otherwise make the reference merge drop a side too. Attributes
 * come from the empty tree, no attributes file, merge settings at their defaults; a repo that sets
 * attributes in .git/info/attributes (which nothing overrides) gets no automatic pass at all. */
function autoMergeTree([p1, p2]) {
  const info = gitLine(['rev-parse', '--git-path', 'info/attributes']);
  if (existsSync(info) && readFileSync(info, 'utf8').trim() !== '') return null;
  const r = spawnSync('git', [
    ...GIT_PINS, `--attr-source=${emptyTree()}`, '-c', 'core.attributesFile=/dev/null',
    '-c', 'merge.renormalize=false', '-c', 'merge.renames=true', '-c', 'merge.directoryRenames=conflict',
    'merge-tree', '--write-tree', p1, p2,
  ], { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status === 0) return r.stdout.split('\n')[0].trim();
  if (r.status === 1) return null; // conflicts: only an attested resolution passes
  throw new Error(`git merge-tree --write-tree failed (git 2.40 or later is required to verify merges): ${(r.stderr || '').trim()}`);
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
    // New branch: everything not already on another remote branch. --remotes
    // matches --exclude against the name without refs/remotes/, so the pattern is
    // origin/<branch>; the full ref name never matches, and the pushed branch's
    // own tip would then hide every commit (0 checked).
    const branch = env.GITHUB_REF_NAME;
    return [sha, '--not', `--exclude=origin/${branch}`, '--remotes=origin'];
  }
  throw new Error(`unsupported event: ${ev}`);
}

// ---------------------------------------------------------------- ci-prepare
/** Give git the token for its server alone, through the environment: never in argv, never on disk. */
function useToken() {
  const token = process.env.SHIP_ATTEST_TOKEN;
  delete process.env.SHIP_ATTEST_TOKEN;
  if (!token) return;
  const n = Number(process.env.GIT_CONFIG_COUNT || 0);
  process.env[`GIT_CONFIG_KEY_${n}`] = `http.${process.env.GITHUB_SERVER_URL || 'https://github.com'}/.extraheader`;
  process.env[`GIT_CONFIG_VALUE_${n}`] = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  process.env.GIT_CONFIG_COUNT = String(n + 1);
  process.env.GIT_TRACE_REDACT = '1';
}

/** Run `fn` with git told not to fetch what is missing, so absent means absent, not "the network failed". */
function offline(fn) {
  const before = process.env.GIT_NO_LAZY_FETCH;
  process.env.GIT_NO_LAZY_FETCH = '1';
  try { return fn(); } finally {
    if (before === undefined) delete process.env.GIT_NO_LAZY_FETCH;
    else process.env.GIT_NO_LAZY_FETCH = before;
  }
}

/** The contents `diff-tree -p` reads for a commit: both sides of every changed file, from the trees alone. */
function changedBlobs(c) {
  const raw = git(['diff-tree', '--root', '--no-commit-id', '-r', '--raw', '-z', '--no-renames', '--no-abbrev', c]);
  return [...raw.matchAll(/(?:^|\0):(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*(?=\0)/g)].flatMap(([, m1, m2, a, b]) =>
    // A submodule's commit is not in this repo.
    [[m1, a], [m2, b]].filter(([mode, id]) => mode !== '160000' && !ZERO.test(id)).map(([, id]) => id));
}

/** Fetch the given objects in one go. Anything still missing afterwards is an error, never a guess. */
function fetchObjects(ids) {
  const missing = () => offline(() => {
    if (!ids.length) return [];
    const out = git(['cat-file', '--batch-check'], { input: `${ids.join('\n')}\n` });
    return out.split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]);
  });
  const want = missing();
  if (!want.length) return 0;
  try {
    git(['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
      '--recurse-submodules=no', '--filter=blob:none', '--stdin', 'origin'], { input: `${want.join('\n')}\n` });
  } catch (e) {
    throw new Error(`could not fetch ${want.length} file(s) the check reads: ${e.stderr?.toString().trim() || e.message}`);
  }
  const still = missing();
  if (still.length) throw new Error(`${still.length} file(s) the check reads are still missing after a fetch (${still[0]})`);
  return want.length;
}

/** The config as it stood before this event: the PR base, the pre-push tip or the default branch. Only where
 * none has one (the install commit itself) does the pushed config apply. Whether a commit has the file comes
 * from its tree, which is always here, so a failed fetch can never look like "no config". */
function earlierConfig() {
  const { PR_BASE, GITHUB_EVENT_BEFORE, DEFAULT_BRANCH } = process.env;
  const earlier = [PR_BASE, GITHUB_EVENT_BEFORE, DEFAULT_BRANCH && `refs/remotes/origin/${DEFAULT_BRANCH}`];
  for (const ref of [...earlier, 'HEAD']) {
    if (!ref || ZERO.test(ref)) continue;
    // A force push's old tip is not in the clone, as in a full one.
    if (!offline(() => gitOk(['rev-parse', '-q', '--verify', `${ref}^{commit}`]))) continue;
    const entry = git(['ls-tree', '-z', '--full-tree', ref, '--', '.ship-attest.json']);
    if (!entry) continue;
    const id = entry.split(/\s/)[2];
    fetchObjects([id]);
    const from = ref === 'HEAD' ? 'no earlier copy (install commit), using the pushed one' : `from ${ref}`;
    return { from, text: git(['cat-file', 'blob', id]) };
  }
  return { from: 'none anywhere, using the defaults', text: '{}\n' };
}

export function ciPrepare(out) {
  const revs = offline(() => ciRange());
  useToken();
  process.env.GIT_TERMINAL_PROMPT = '0';
  const { from, text } = earlierConfig();
  writeFileSync(out, text);
  process.env.SHIP_ATTEST_CONFIG = out;
  const cfg = loadConfig();
  checkMajor(cfg);
  const commits = commitsIn(revs).map((c) => ({ c, info: commitInfo(c) })).filter(({ c, info }) => !exemption(c, info, cfg));
  const single = commits.filter(({ info }) => info.parents.length < 2);
  const fetched = fetchObjects([...new Set(single.flatMap(({ c }) => changedBlobs(c)))]);
  // Which files a merge reads is git's to say, so do each merge here once and let git fetch them.
  for (const { info } of commits) if (info.parents.length === 2) autoMergeTree(info.parents);
  return { from, fetched };
}

// ---------------------------------------------------------------- report
export function report(range) {
  const { results, bad } = verifyRevs([range]);
  if (bad.length) { printBad(bad, `in ${range}`); return null; }
  const findings = [...new Set(results.map((r) => r.findings).filter(Boolean))];
  const nonNone = findings.filter((f) => f.toLowerCase() !== 'none');
  // An author is self-asserted: say which commits a rule let through unaudited.
  const exempt = results.filter((r) => r.exempt).map((r) => `${r.c.slice(0, 7)} ${r.exempt}`);
  const tail = exempt.length ? ` (not audited, exempt author: ${exempt.join(', ')})` : '';
  return `/ship run on ${range}: ${nonNone.length ? nonNone.join('; ') : 'none'}${tail}`;
}

// ---------------------------------------------------------------- cli
function arg(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export function main(argv, stdinText = '') {
  const [cmd, ...rest] = argv;
  try {
    // ci-prepare checks the config it writes; the pushed one is not what judges this event.
    if (cmd !== '--version' && cmd !== 'ci-prepare') checkMajor();
    switch (cmd) {
      case 'stage': {
        const { trailer } = stage({ findings: arg(rest, '--findings'), amend: rest.includes('--amend') });
        console.log(trailer);
        console.error('ship-attest: staged change recorded; the next `git commit` carries this trailer.');
        return 0;
      }
      case 'pre-commit': {
        const r = preCommit();
        if (r.note) console.error(`ship-attest: ${r.note}`);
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
      case 'ci-prepare': {
        if (!rest[0]) throw new Error('usage: ci-prepare <config-out>');
        const { from, fetched } = ciPrepare(rest[0]);
        console.log(`config: ${from}\nfetched ${fetched} file(s) to check`);
        return 0;
      }
      case '--version':
        console.log(`ship-attest ${VERSION}`);
        return 0;
      default:
        console.error('usage: ship-attest.mjs stage|pre-commit|commit-msg|pre-push|verify|report|ci|ci-prepare|--version (see header)');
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
