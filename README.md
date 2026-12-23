# ship-attest

Every commit carries proof that `/myship` ran on exactly that change.

`/myship` audits the staged change, then records it:

```
node scripts/ship-attest.mjs stage --findings "<what the audit fixed, or none>"
git commit            # plain: not -a, not with paths
```

The commit-msg hook writes a trailer bound to the change's content:

```
Ship-Attest: v1 patch=<git patch-id --verbatim> findings=<text>
```

The trailer is checked in three places:

- the pre-push hook refuses to push an unattested commit;
- this repo's reusable workflow re-checks every push and pull request on GitHub;
- `report <base>..<tip>` prints the `/myship` line for a range.

It is an honesty check, not a security boundary: skipping `/myship` becomes a deliberate, visible act (CI goes red) instead of a silent one. The header of [`ship-attest.mjs`](ship-attest.mjs) has the full rules: merges, amends, rebases, `enforceFrom` and bot authors.

## One copy

This repo is the only copy of the checker.

| Where | What |
| --- | --- |
| each machine | a clone at `~/code/ship-attest`, or anywhere `$SHIP_ATTEST_HOME` names |
| each repo | `scripts/ship-attest.mjs`, a stub that runs the checker from that clone |
| each repo's CI | a short caller of `.github/workflows/verify.yml@v1`, which checks out this repo at the commit `v1` points to |

**Fail-closed cost:** a machine without the clone cannot commit or push in any installed repo. The stub refuses and prints the fix:

```
git clone https://github.com/Even-Seal-Productions/ship-attest ~/code/ship-attest
```

## Install in a repo

```
~/code/ship-attest/install-repo.sh <repo> [--branches "dev, main"] [--runner <runs-on>] [--env KEY=VALUE] [--pin]
cd <repo> && lefthook install
~/code/ship-attest/install-repo.sh <repo> --check
```

The same command converts a repo that vendored the checker (1.2.x and earlier).

- The vendored copy is replaced by the stub.
- `.ship-attest.json` keeps `enforceFrom` and gains `"major": 1` and the `"checker"` floor.
- The CI workflow becomes the caller, and the old workflow's branches and runner carry over.
- The installer prints every line of the old workflow that the caller drops.
- A caller marked `# ship-attest: repo-managed` is never rewritten.
- `--check` still requires the `@v1` call (or a commit pin) and refuses any `secrets:`.
- **`--pin`** is for a repo whose own rules pin every action by commit (DropShop). The caller names this checkout's commit, `verify.yml@<sha> # v1.x.y`, instead of `@v1`. A re-run keeps the pin and moves it to the current checkout, which is how a pinned repo takes a release. Moving `v1` does not roll it back; re-run the installer from the older tag instead.

**The required status check is renamed.** A reusable workflow reports `ship-attest / ship-attest`, not `ship-attest`. Branch protection that requires the old name must be changed to the new one in the same change, or merges block.

## What CI downloads

A repo can hold hundreds of megabytes that the check never reads, and fetching them all used to run it out of time.

- **Checkout** fetches every commit and tree, but no file contents.
- **The prepare step** (`ship-attest.mjs ci-prepare`) fetches the config from before the push and the contents of the files the new commits changed. It's the only one of our steps given the job's token, which can only read. Git gets it through the environment, so it's never on disk.
- **The verify step** has no token and may not fetch.
- **A failed fetch fails the check.** Whether a commit has a config is read from its tree, which is always there, so a network error can't pass for "no config".

## Versions

- **The major is the contract.** The trailer format belongs to the major (`v1`). A repo's `.ship-attest.json` names its major, and a checker of any other major refuses every command.
- **Each repo names its oldest checker.** `.ship-attest.json` `"checker"` is the release the repo was installed with. The stub refuses a local checkout older than that, or one whose version it cannot read, and says to `git pull`; a re-run of the installer raises it, never lowers it. CI needs no floor: it pins the checker by commit.
- **Newer verifiers accept older stagers.** Within a major, any newer verifier accepts every trailer an older stager wrote. `test/fixtures/stagers/` holds every released 1.x, and the compatibility test commits with each one and verifies with the current checker.
- **Callers use `@v1`.** `v1` is a moving tag on the latest 1.x release. Each release also gets an immutable `v1.x.y` tag.
- **Releasing:**
  1. Bump `VERSION`.
  2. Copy `ship-attest.mjs` to `test/fixtures/stagers/<version>.mjs`. A test fails until you do.
  3. Commit, then push the `v1.x.y` tag.
  4. Move `v1` to the release.
- **Rollback:** move `v1` back to the previous `v1.x.y`. Every caller runs that version on its next check.

## Settings this repo depends on (owner only)

- A tag ruleset:
  - Only the owner may create, move or delete `v1`.
  - `v1.*` tags may not be updated or deleted.
- Branch protection on `main`: required `test` and `ship-attest / ship-attest` checks, and no force-push.
- Actions: callers in other repositories may use this repo's workflows. It is public for exactly this reason: a private reusable workflow is reachable only from its own organisation.

## Licence

MIT: see [LICENSE](LICENSE). The test fixtures under `test/fixtures/stagers/` are byte-for-byte copies of earlier releases and keep the header those releases shipped with.

## Tests

```
node --test --test-concurrency=1 test/ship-attest.test.mjs
```

Needs Node 18+ and git 2.40+. No dependencies.
