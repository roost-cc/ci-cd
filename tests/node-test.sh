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
set -eu
name=$1
shift
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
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
