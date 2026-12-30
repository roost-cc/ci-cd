#!/bin/sh
# Tests the real recorder of this machine (README "The recorder"): the one
# that the deployment config named by CI_CD_DEPLOYMENT_CONFIG sets. It makes a
# git repo from tests/fixtures/gate-v2-units-recorder in a temporary
# directory, runs `ci gate` there, commits a change to data/a.txt, which only
# the unit tests/a.test.sh opens, and runs the gate again. The second gate
# must run a and reuse b. Prints `recorder: ok` and exits 0 when it does;
# else prints the gate's `no record of opened files` line, or the gate's
# output, and exits 1. It needs no root of its own: the recorder's command
# starts what it needs. It is not part of `npm test`.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
# The variables of a caller's gate or hook; CI_CD_DEPLOYMENT_CONFIG stays.
. "$ROOT/tests/isolated-env.sh"
if [ -z "${CI_CD_DEPLOYMENT_CONFIG:-}" ]; then
  echo 'recorder-live: CI_CD_DEPLOYMENT_CONFIG must name the deployment config of this machine' >&2
  exit 1
fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
REPO="$WORK/repo"

# The fixture, with the stages that need other tools skipped, as a repo of one commit.
cp -R "$ROOT/tests/fixtures/gate-v2-units-recorder" "$REPO"
node -e '
  const fs = require("node:fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.stages.coverage = { skip: "the recorder test reads no coverage" };
  c.stages.vulns = { skip: "the recorder test scans nothing" };
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$REPO/.ci-cd.json"
git init -q -b main "$REPO"
commit() {
  git -C "$REPO" add -A
  git -C "$REPO" -c user.name=recorder-live -c user.email=recorder-live@localhost -c commit.gpgsign=false \
    commit -q -m "$1"
}
commit 'the fixture'

# A deployment config with a cache of its own and the recorder of the machine's config.
node -e '
  const fs = require("node:fs");
  const [from, dir] = process.argv.slice(1);
  const { recorder } = JSON.parse(fs.readFileSync(from, "utf8"));
  fs.writeFileSync(`${dir}/policy.json`, JSON.stringify({ releaseAge: "7 days" }));
  fs.writeFileSync(`${dir}/config.json`, JSON.stringify({
    release_age: { file: "policy.json", key: "releaseAge" },
    cache: { location: `${dir}/cache`, keep_days: 1, run_log: "runs" },
    recorder: recorder ?? null,
  }));
' "$CI_CD_DEPLOYMENT_CONFIG" "$WORK"
CI_CD_DEPLOYMENT_CONFIG="$WORK/config.json"
export CI_CD_DEPLOYMENT_CONFIG

# Runs the gate; its output goes to $WORK/$1.out. A failed gate ends the test.
gate() {
  if ! "$ROOT/bin/ci" gate --working-directory "$REPO" --mode full >"$WORK/$1.out" 2>&1; then
    cat "$WORK/$1.out" >&2
    echo "recorder-live: the $1 gate failed" >&2
    exit 1
  fi
}
gate first
echo 'changed' >>"$REPO/data/a.txt"
commit 'a change to data/a.txt'
gate second

HEAD=$(git -C "$REPO" rev-parse HEAD)
if node -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const units = r.stages.find((stage) => stage.name === "unit").units;
  process.exit(units.map((u) => `${u.name}:${u.cache}`).join(" ") === "tests/a.test.sh:ran tests/b.test.sh:reused" ? 0 : 1);
' "$REPO/.git/ci-cd/gate/$HEAD/gate.json"; then
  echo 'recorder: ok'
  exit 0
fi
if grep 'no record of opened files' "$WORK/second.out" >&2; then exit 1; fi
cat "$WORK/second.out" >&2
echo 'recorder-live: the second gate must run tests/a.test.sh and reuse tests/b.test.sh' >&2
exit 1
