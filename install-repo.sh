#!/usr/bin/env bash
#
# install-repo.sh — add (or convert to) the /myship attestation gate in one repository.
# Idempotent: re-running it on an installed repo changes nothing. It edits files only; it
# never commits and never runs `lefthook install`.
#
# Usage:
#   install-repo.sh <repo-dir> [--header <file>] [--enforce-from <ISO>] [--ci auto|yes|no]
#                              [--branches "dev, main"] [--runner <runs-on value>]
#                              [--env KEY=VALUE]... [--pin] [--agents auto|yes|no]
#   install-repo.sh <repo-dir> --check      exit 1 unless the repo matches what this writes
#
#   --branches  which branch pushes run the CI check. Default: every branch ('**'), because a
#               REQUIRED check on a branch that takes direct pushes only accepts a commit that
#               already passed the check, so it has to run on the branch the commit comes from.
#   --runner    the runs-on value. Default ubuntu-latest. Self-hosted: e.g.
#               --runner "\${{ vars.CI_RUNNER || 'ubuntu-latest' }}".
#   --env       an environment line every step of the check gets (repeatable), e.g. a runner's
#               FORCE_JAVASCRIPT_ACTIONS_TO_NODE24=true.
#   A re-run without --branches, --runner or --env keeps what the installed workflow has, and a
#   conversion from the vendored (pre-1.3) workflow carries its branches and runner over.
#   A repo whose CI rules need more edits the caller and adds `# ship-attest: repo-managed`;
#   the installer then never rewrites it, and --check still requires the @v1 call and no secrets.
#   --pin       call verify.yml at this checkout's commit (`@<sha> # v1.x.y`) instead of the
#               moving `@v1`, for a repo whose CI rules pin every action by commit. Such a repo
#               moves to a new release by re-running the installer (a re-run keeps --pin);
#               moving `v1` back does not roll it back.
#   --agents    write .cursor/rules/myship.mdc (the /myship steps for agents without /myship).
#               auto = only where the repo already has .cursor/. An existing file is kept.
#
# What it writes in <repo-dir>:
#   scripts/ship-attest.mjs          a stub that runs the checker from $SHIP_ATTEST_HOME
#                                    (default ~/code/ship-attest); replaces a vendored copy.
#                                    --header adds the repo's licence header (a #! line in it
#                                    stays first, then the Biome lines, then the rest)
#   .lefthook/ship-attest.yml        pre-commit + commit-msg + pre-push commands
#   lefthook.yml                     gains `extends: [.lefthook/ship-attest.yml]`; created
#                                    (with the ggshield secret scan) when the repo has none
#   .ship-attest.json                enforceFrom = now (or --enforce-from), "major": 1,
#                                    "checker": this checkout's version (the oldest checker
#                                    the stub will run; a re-run raises it, never lowers it)
#   .github/workflows/ship-attest.yml  the caller of this repo's verify.yml@v1, only when
#                                    the repo already has workflows (--ci auto)
#
set -euo pipefail
# bash 5.2+ treats '&' in a ${var//pat/repl} replacement as the match; a --runner value may
# contain '&&'. Keep the replacement literal on every bash (the option is absent before 5.2).
shopt -u patsub_replacement 2>/dev/null || true

KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$KIT/ship-attest.mjs"
STUB="$KIT/templates/stub.mjs"
MARK='ship-attest-stub-begin'
USES='uses: Even-Seal-Productions/ship-attest/.github/workflows/verify.yml@'
CALL="${USES}v1"
# The call --check accepts: the moving v1, or a commit pin (written by --pin).
CALL_RE='^ *uses: Even-Seal-Productions/ship-attest/\.github/workflows/verify\.yml@(v1|[0-9a-f]{40}( # v1\.[0-9]+\.[0-9]+)?)[[:space:]]*$'
WF_MANAGED='# ship-attest: repo-managed'
MAJOR="$(SA_SRC="$SRC" node --input-type=module -e 'const { MAJOR } = await import(process.env.SA_SRC); console.log(MAJOR)')"
VERSION="$(SA_SRC="$SRC" node --input-type=module -e 'const { VERSION } = await import(process.env.SA_SRC); console.log(VERSION)')"

die() { echo "install-repo: $*" >&2; exit 2; }

[[ $# -ge 1 ]] || die "usage: install-repo.sh <repo-dir> [options]"
REPO="$1"; shift
[[ -d "$REPO" ]] || die "no such directory: $REPO"
REPO="$(cd "$REPO" && pwd)"
git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git work tree: $REPO"

HEADER="" ENFORCE="" CI="auto" BRANCHES="" RUNNER="" AGENTS="auto" CHECK=0 ENVS=() PIN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --header) HEADER="$2"; shift 2 ;;
    --enforce-from) ENFORCE="$2"; shift 2 ;;
    --ci) CI="$2"; shift 2 ;;
    --branches) BRANCHES="$2"; shift 2 ;;
    --runner) RUNNER="$2"; shift 2 ;;
    --env) [[ "$2" == *=* ]] || die "--env needs KEY=VALUE: $2"; ENVS+=("$2"); shift 2 ;;
    --pin) PIN=1; shift ;;
    --agents) AGENTS="$2"; shift 2 ;;
    --check) CHECK=1; shift ;;
    *) die "unknown option: $1" ;;
  esac
done

body() { sed -n "/$MARK/,\$p" "$1"; }
# The lines that keep Biome off the file: its leading `// biome-ignore-all` lines, after a #! line
# if there is one (Biome honours a file-wide suppression only at the top; a shebang may precede it).
prelude() { awk 'NR == 1 && /^#!/ { next } /^\/\/ biome-ignore-all / { print; next } { exit }' "$1"; }

DEST="$REPO/scripts/ship-attest.mjs"
CFG="$REPO/.ship-attest.json"
WF="$REPO/.github/workflows/ship-attest.yml"
FRAG="$REPO/.lefthook/ship-attest.yml"
# The config's state: "legacy" (pre-1.2.0 [bot] rule), "nomajor", "wrongmajor", "nochecker"
# (no checker floor, or one below this release), or "ok"; with "fix", the [bot] rule is narrowed
# to BOT_AUTHORS, a missing major is set and the checker floor is raised to VERSION (all else kept).
config_state() {
  SA_SRC="$SRC" SA_CFG="$CFG" SA_MODE="$1" node --input-type=module -e '
    const { SA_SRC: src, SA_CFG: cfg, SA_MODE: mode } = process.env;
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { BOT_AUTHORS, MAJOR, VERSION } = await import(src);
    const text = readFileSync(cfg, "utf8");
    const raw = JSON.parse(text);
    const list = raw.exemptAuthors;
    const legacy = Array.isArray(list) && list.includes("\\[bot\\]");
    const num = (v) => (/^\d+\.\d+\.\d+$/.test(v ?? "") ? v.split(".").map(Number) : null);
    const below = (a, b) => { const i = a.findIndex((n, k) => n !== b[k]); return i !== -1 && a[i] < b[i]; };
    const floor = num(raw.checker);
    const lowFloor = !floor || below(floor, num(VERSION));
    if (mode !== "fix") {
      console.log(legacy ? "legacy" : raw.major === undefined ? "nomajor" : raw.major !== MAJOR ? "wrongmajor" : lowFloor ? "nochecker" : "ok");
      process.exit(0);
    }
    if (raw.major !== undefined && raw.major !== MAJOR) { console.log("wrongmajor"); process.exit(0); }
    const out = [];
    if (legacy) { raw.exemptAuthors = list.map((s) => (s === "\\[bot\\]" ? BOT_AUTHORS : s)); out.push("bot"); }
    if (raw.major === undefined) { raw.major = MAJOR; out.push("major"); }
    if (lowFloor) { out.push(raw.checker === undefined ? "checker" : "raise"); raw.checker = VERSION; }
    // Adding keys or raising the floor keeps the repo formatting (a formatter may lay arrays
    // out differently from JSON.stringify): edit the text in place instead of rewriting it.
    const close = /\s*\}\s*$/;
    if (!legacy && out.length && close.test(text) && Object.keys(raw).length > out.length) {
      let t = text;
      if (out.includes("raise")) t = t.replace(/("checker"\s*:\s*)"[^"]*"/, `$1"${VERSION}"`);
      const add = [out.includes("major") && `"major": ${MAJOR}`, out.includes("checker") && `"checker": "${VERSION}"`].filter(Boolean);
      if (add.length) t = t.replace(close, `,\n  ${add.join(",\n  ")}\n}\n`);
      writeFileSync(cfg, t);
    } else if (out.length) writeFileSync(cfg, JSON.stringify(raw, null, 2) + "\n");
    console.log(out.join(",") || "ok");'
}

if [[ $CHECK -eq 1 ]]; then
  fail() { echo "install-repo: DRIFT — $*"; exit 1; }
  [[ -f "$DEST" ]] || { echo "install-repo: not installed: $DEST missing"; exit 1; }
  grep -qF "$MARK" "$DEST" || fail "$DEST is not the stub (a vendored checker?); re-run install-repo.sh"
  diff -q <(body "$STUB") <(body "$DEST") >/dev/null && diff -q <(prelude "$STUB") <(prelude "$DEST") >/dev/null \
    || fail "$DEST differs from the stub; re-run install-repo.sh"
  [[ -f "$FRAG" ]] && diff -q "$KIT/templates/lefthook-ship-attest.yml" "$FRAG" >/dev/null \
    || fail "$FRAG differs from the template; re-run install-repo.sh"
  [[ -f "$CFG" ]] || fail "$CFG missing; re-run install-repo.sh"
  case "$(config_state check)" in
    legacy) fail "$CFG exempts any author containing [bot]; re-run install-repo.sh" ;;
    nomajor) fail "$CFG names no \"major\"; re-run install-repo.sh" ;;
    wrongmajor) fail "$CFG is for another ship-attest major than $MAJOR" ;;
    nochecker) fail "$CFG names no \"checker\" floor, or one older than this release; re-run install-repo.sh" ;;
  esac
  if [[ -f "$WF" ]]; then
    grep -qE -- "$CALL_RE" "$WF" || fail "$WF does not call verify.yml@v1 (or a commit pin); re-run install-repo.sh"
    ! grep -qE '^[[:space:]]*secrets:' "$WF" || fail "$WF passes secrets to the check; it needs none, remove them"
    ! grep -qF 'scripts/ship-attest.mjs' "$WF" || fail "$WF still runs a vendored checker; re-run install-repo.sh"
  fi
  echo "install-repo: up to date (checker: $(node "$DEST" --version 2>&1 | tail -n 1))"; exit 0
fi

# 1. The stub. With --header: a #! line from it first, the Biome lines, the rest of the header, the body.
mkdir -p "$REPO/scripts"
was=""
if [[ -f "$DEST" ]] && ! grep -qF "$MARK" "$DEST"; then was=" (replaced the vendored checker)"; fi
{
  if [[ -n "$HEADER" ]]; then
    [[ -f "$HEADER" ]] || die "no such header file: $HEADER"
    head -n 1 "$HEADER" | grep '^#!' || true
    prelude "$STUB"
    awk 'NR == 1 && /^#!/ { next } { print }' "$HEADER"
  else
    prelude "$STUB"
  fi
  body "$STUB"
} > "$DEST.tmp"
mv "$DEST.tmp" "$DEST"; chmod 644 "$DEST"
echo "  WROTE scripts/ship-attest.mjs (stub)$was"

# 2. The lefthook fragment.
mkdir -p "$REPO/.lefthook"
cp "$KIT/templates/lefthook-ship-attest.yml" "$FRAG"
echo "  WROTE .lefthook/ship-attest.yml"

# 3. Wire it into lefthook.yml through `extends:`.
LH=""
for f in lefthook.yml lefthook.yaml .lefthook.yml .lefthook.yaml; do
  [[ -f "$REPO/$f" ]] && { LH="$f"; break; }
done
ENTRY=".lefthook/ship-attest.yml"
if [[ -z "$LH" ]]; then
  LH="lefthook.yml"
  cat > "$REPO/$LH" <<'LHEOF'
# Git hooks. Install once per clone with `lefthook install` (from the main checkout).
extends:
  - .lefthook/ship-attest.yml

pre-commit:
  commands:
    # Required on every machine (house rule): brew install ggshield && ggshield auth login.
    secrets:
      run: ggshield secret scan pre-commit
LHEOF
  echo "  CREATED $LH (secret scan + ship-attest)"
elif grep -qF -- "- $ENTRY" "$REPO/$LH"; then
  echo "  OK    $LH already extends $ENTRY"
elif grep -qE '^extends:[[:space:]]*\[' "$REPO/$LH"; then
  die "$LH uses an inline extends: [...] list — add $ENTRY to it by hand"
elif grep -qE '^extends:[[:space:]]*$' "$REPO/$LH"; then
  awk -v e="  - $ENTRY" '{print} /^extends:[[:space:]]*$/ && !d {print e; d=1}' "$REPO/$LH" > "$REPO/$LH.tmp"
  mv "$REPO/$LH.tmp" "$REPO/$LH"
  echo "  EDIT  $LH: added $ENTRY to extends"
elif grep -qE '^extends:' "$REPO/$LH"; then
  die "$LH has an extends: value in a form this script does not edit — add $ENTRY by hand"
else
  { printf 'extends:\n  - %s\n\n' "$ENTRY"; cat "$REPO/$LH"; } > "$REPO/$LH.tmp"
  mv "$REPO/$LH.tmp" "$REPO/$LH"
  echo "  EDIT  $LH: added extends: [$ENTRY]"
fi
if ! grep -q 'ggshield' "$REPO/$LH"; then
  echo "  WARN  $LH has no ggshield secret scan (house rule) — not added automatically to an existing config"
fi

# 4. Config: commits authored before enforceFrom are exempt (the history that predates the gate).
if [[ -f "$CFG" ]]; then
  case "$(config_state fix)" in
    ok) echo "  OK    .ship-attest.json exists (enforceFrom kept)" ;;
    wrongmajor) die ".ship-attest.json is for another ship-attest major than $MAJOR; use that major's installer" ;;
    *) echo "  FIXED .ship-attest.json: major $MAJOR, checker floor $VERSION, any [bot] rule narrowed to GitHub's bot addresses (enforceFrom kept)" ;;
  esac
else
  [[ -n "$ENFORCE" ]] || ENFORCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  SA_SRC="$SRC" SA_CFG="$CFG" SA_ENFORCE="$ENFORCE" node --input-type=module -e '
    const { SA_SRC: src, SA_CFG: cfg, SA_ENFORCE: enforceFrom } = process.env;
    const { writeFileSync } = await import("node:fs");
    const { BOT_AUTHORS, MAJOR, VERSION } = await import(src);
    writeFileSync(cfg, JSON.stringify({ enforceFrom, exemptAuthors: [BOT_AUTHORS], major: MAJOR, checker: VERSION }, null, 2) + "\n");' \
    || die "could not write $CFG"
  echo "  WROTE .ship-attest.json (enforceFrom $ENFORCE)"
fi

# 5. CI re-check, where the repo already runs GitHub Actions.
has_wf=0
if compgen -G "$REPO/.github/workflows/*.y*ml" >/dev/null; then has_wf=1; fi
if [[ "$CI" == "yes" || ( "$CI" == "auto" && $has_wf -eq 1 ) ]]; then
  if [[ -f "$WF" ]] && grep -qF -- "$WF_MANAGED" "$WF" && grep -qE -- "$CALL_RE" "$WF"; then
    echo "  OK    .github/workflows/ship-attest.yml is repo-managed (kept; --check requires the verify.yml call and no secrets)"
  else
    # Flags win; otherwise the installed workflow's values (a caller's or a vendored-era one's); otherwise defaults.
    if [[ -z "$BRANCHES" && -f "$WF" ]]; then
      BRANCHES="$(sed -n 's/^    branches: \[\(.*\)\][[:space:]]*$/\1/p' "$WF" | head -n 1)"
    fi
    if [[ -z "$RUNNER" && -f "$WF" ]]; then
      RUNNER="$(sed -n 's/^ *runs-on: \(.*\)$/\1/p' "$WF" | head -n 1)"
    fi
    if [[ ${#ENVS[@]} -eq 0 && -f "$WF" ]]; then
      while IFS= read -r l; do [[ -n "$l" ]] && ENVS+=("$l"); done < <(awk '/^      env: \|$/ {on=1; next} on && /^        / {sub(/^        /, ""); print; next} {on=0}' "$WF")
    fi
    # A re-run keeps a commit pin (moved to this checkout's commit: that is how a pinned repo upgrades).
    if [[ $PIN -eq 0 && -f "$WF" ]] && grep -qE "${USES//./\\.}[0-9a-f]{40}" "$WF"; then PIN=1; fi
    [[ -n "$BRANCHES" ]] || BRANCHES="'**'"
    [[ -n "$RUNNER" ]] || RUNNER="ubuntu-latest"
    TPL="$(cat "$KIT/templates/caller.yml")"
    TPL="${TPL//__BRANCHES__/$BRANCHES}"
    TPL="${TPL//__RUNNER__/$RUNNER}"
    if [[ $PIN -eq 1 ]]; then
      # The pin names a commit, so what CI runs must be that commit, not edits on top of it.
      git -C "$KIT" diff --quiet HEAD -- ship-attest.mjs .github/workflows/verify.yml \
        || die "--pin: $KIT has uncommitted changes to the checker; pin a released commit"
      PIN_SHA="$(git -C "$KIT" rev-parse HEAD)"
      [[ -n "$(git -C "$KIT" branch -r --contains "$PIN_SHA" 2>/dev/null)" ]] \
        || echo "  WARN  pinned commit ${PIN_SHA:0:7} is not on the remote yet; CI cannot run it until it is pushed"
      PIN_VER="$(node "$SRC" --version | sed 's/^ship-attest /v/')"
      TPL="${TPL//$CALL/${USES}${PIN_SHA} # ${PIN_VER}}"
    fi
    # A repo that pins Node in .nvmrc gets setup-node reading it (some repos' own CI guards refuse
    # any setup-node that does not); otherwise the verify workflow's Node 24.
    [[ -f "$REPO/.nvmrc" ]] && TPL+=$'\n      node-version-file: .nvmrc'
    if [[ ${#ENVS[@]} -gt 0 ]]; then
      TPL+=$'\n      env: |'
      for e in "${ENVS[@]}"; do TPL+=$'\n        '"$e"; done
    fi
    mkdir -p "$REPO/.github/workflows"
    # Say what a rewrite drops: a hand-edited workflow's changes are lost unless it is repo-managed.
    if [[ -f "$WF" ]] && ! diff -q <(printf '%s\n' "$TPL") "$WF" >/dev/null; then
      # Compared line by line with indentation and comments ignored: what is listed did something.
      dropped="$(awk 'NR == FNR { sub(/^[ \t]+/, ""); sub(/[ \t]+$/, ""); have[$0] = 1; next }
        { line = $0; sub(/^[ \t]+/, "", line); sub(/[ \t]+$/, "", line)
          if (line != "" && line !~ /^#/ && !(line in have)) print "          " $0 }' <(printf '%s\n' "$TPL") "$WF")"
      if [[ -n "$dropped" ]]; then
        echo "  WARN  .github/workflows/ship-attest.yml is being rewritten; lines it had that the new one lacks"
        echo "        (a vendored install's own verify steps now run inside verify.yml):"
        printf '%s\n' "$dropped"
      fi
    fi
    printf '%s\n' "$TPL" > "$WF"
    echo "  WROTE .github/workflows/ship-attest.yml (push: $BRANCHES; all PRs; runs-on: $RUNNER)"
  fi
else
  echo "  SKIP  CI workflow (repo has no GitHub Actions; pass --ci yes to add one)"
fi

# 6. Formatters must not rewrite the stub: --check compares it byte for byte.
if [[ -f "$REPO/.prettierignore" ]]; then
  if grep -qxF 'scripts/ship-attest.mjs' "$REPO/.prettierignore"; then
    echo "  OK    .prettierignore already lists scripts/ship-attest.mjs"
  else
    [[ -z "$(tail -c 1 "$REPO/.prettierignore")" ]] || echo >> "$REPO/.prettierignore"
    printf '%s\n' '# Written by ship-attest install-repo.sh; reformatting it makes --check report drift.' 'scripts/ship-attest.mjs' >> "$REPO/.prettierignore"
    echo "  EDIT  .prettierignore: added scripts/ship-attest.mjs"
  fi
fi

# 7. The /myship steps for agents with no /myship command.
if [[ "$AGENTS" == "yes" || ( "$AGENTS" == "auto" && -d "$REPO/.cursor" ) ]]; then
  if [[ -f "$REPO/.cursor/rules/myship.mdc" ]]; then
    echo "  OK    .cursor/rules/myship.mdc exists (kept)"
  else
    mkdir -p "$REPO/.cursor/rules"
    cp "$KIT/templates/myship-agents.mdc" "$REPO/.cursor/rules/myship.mdc"
    echo "  WROTE .cursor/rules/myship.mdc (adapt its Verify and Docs sections to this repo)"
  fi
fi

echo "install-repo: done. Next, from the repo's MAIN checkout: lefthook install"
