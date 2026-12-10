#!/usr/bin/env sh
# node-test.sh <name> <file or glob>... — the one runner of ci-cd's node:test
# tiers (F-218 Design §2). It runs `node --test` on the files with coverage on.
# The spec report goes to stdout, the JUnit report to reports/<name>.xml and
# the LCOV report to reports/<name>.lcov.
#
# Coverage counts ci-cd's own files only: tests/ and node_modules/ are left
# out, and so are the copies of bin/ and lib/ that tests/run.sh makes in temp
# directories. The reporter flags come before the files: `node --test` ignores
# a reporter flag after them.
#
# The tests run without git's repository variables (`git rev-parse
# --local-env-vars`: GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...). A pre-push
# hook or `git rebase -x` in a linked worktree sets GIT_DIR, and every git call
# of a test would then write to that repo instead of its temp repo.
set -eu
# shellcheck disable=SC2046 # one variable name per word
unset $(git rev-parse --local-env-vars)
name=$1
shift
# The real path: Node reports coverage by real path, so a symlinked checkout
# would match no include pattern.
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$root"
mkdir -p reports
exec node --test \
  --experimental-test-coverage \
  --test-coverage-include="$root/**" \
  --test-coverage-exclude="$root/tests/**" \
  --test-coverage-exclude="$root/node_modules/**" \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="reports/$name.xml" \
  --test-reporter=lcov --test-reporter-destination="reports/$name.lcov" \
  "$@"
