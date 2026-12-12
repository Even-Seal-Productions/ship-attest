// biome-ignore-all format: written by ship-attest's install-repo.sh; its --check compares it byte for byte
// biome-ignore-all lint: written by ship-attest's install-repo.sh
// biome-ignore-all assist: written by ship-attest's install-repo.sh
// ship-attest-stub-begin — everything below is the stub from
// https://github.com/Even-Seal-Productions/ship-attest (templates/stub.mjs). Do not edit it
// here: re-run that repo's install-repo.sh, which rewrites it.
/*
 * The /myship attestation gate. This stub only finds the checker: the one copy lives in
 * the ship-attest checkout at $SHIP_ATTEST_HOME (default ~/code/ship-attest), and every
 * argument, stdin and the exit code pass straight through. Without that checkout no
 * commit or push can be checked, so it refuses and says how to get it.
 * The repo's .ship-attest.json "checker" is the oldest checker release it accepts (the one
 * it was installed with): an older checkout, or one whose version cannot be read, is refused
 * too, so a stale or rolled-back clone never judges this repo's commits.
 * Run as `node scripts/ship-attest.mjs <command>`; `--version` names the checker in use.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const home = process.env.SHIP_ATTEST_HOME || join(homedir(), 'code', 'ship-attest');
const checker = join(home, 'ship-attest.mjs');
if (!existsSync(checker)) {
  console.error(
    `ship-attest: refused — the checker is not installed (no ${checker}).\n`
      + `  git clone https://github.com/Even-Seal-Productions/ship-attest ${home}`,
  );
  process.exit(1);
}
const semver = (v) => (/^\d+\.\d+\.\d+$/.test(v ?? '') ? v.split('.').map(Number) : null);
let floor;
try {
  floor = JSON.parse(readFileSync(new URL('../.ship-attest.json', import.meta.url), 'utf8')).checker;
} catch {
  // No readable config or no floor in it: the checker itself reports a broken config.
}
if (floor !== undefined) {
  const want = semver(floor);
  const have = semver(readFileSync(checker, 'utf8').match(/^export const VERSION = '([^']*)';$/m)?.[1]);
  const older = want && have && have.findIndex((n, i) => n !== want[i]);
  if (!want || !have || (older !== -1 && have[older] < want[older])) {
    console.error(
      `ship-attest: refused — this repo wants checker ${floor} or newer; ${checker} is ${have ? have.join('.') : 'unreadable'}.\n`
        + `  git -C ${home} pull --ff-only`,
    );
    process.exit(1);
  }
}
const r = spawnSync(process.execPath, [checker, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
