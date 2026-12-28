#!/bin/sh
# pre-commit: GitGuardian scan of the staged changes. Required on every machine;
# a machine without ggshield fails the commit on purpose. Never bypass it with
# --no-verify, LEFTHOOK=0 or core.hooksPath.
if ! command -v ggshield >/dev/null 2>&1; then
  cat >&2 <<'MSG'

✋ Commit blocked: ggshield (the GitGuardian secret scanner) isn't installed.

Every commit to this repo is scanned for passwords, API keys and tokens.
Install it once on this machine (a person has to do the login step):
  brew install ggshield
  ggshield auth login        # opens the browser; free GitGuardian account

Then commit again. Don't skip the hook.
MSG
  exit 1
fi

if ! ggshield api-status >/dev/null 2>&1; then
  cat >&2 <<'MSG'

✋ Commit blocked: ggshield can't reach GitGuardian, or isn't signed in to it.

If you haven't signed in on this machine yet, run this once (it opens the browser):
  ggshield auth login

Then commit again. Don't skip the hook.
MSG
  exit 1
fi

# GitGuardian's monthly quota can run out, and then ggshield refuses every scan. Until it
# resets, scan with gitleaks instead of not scanning at all.
# --verbose names the file, line and rule of a finding; --redact keeps the value out of the output.
if ggshield quota --json 2>/dev/null | tr -d ' \n\r\t' | grep -q '"remaining":0[,}]'; then
  if ! command -v gitleaks >/dev/null 2>&1; then
    cat >&2 <<'MSG'

✋ Commit blocked: GitGuardian's quota is used up for this month, and gitleaks (the fallback
scanner) isn't installed. Install it once: brew install gitleaks
Then commit again. Don't skip the hook.
MSG
    exit 1
  fi
  echo "GitGuardian's quota is used up; scanning with gitleaks until it resets." >&2
  exec gitleaks git --pre-commit --staged --redact --verbose --no-banner .
fi

exec ggshield secret scan pre-commit
