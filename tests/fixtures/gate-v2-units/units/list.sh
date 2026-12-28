#!/bin/sh
# The unit stage's list. UNITS_LIST picks what it prints; by default the three
# test files, with an empty line between them that names no unit.
#   fail   prints a name and exits 3
#   empty  prints only empty lines
#   twice  prints tests/a.test.sh twice
set -eu
case "${UNITS_LIST:-three}" in
  three) printf 'tests/a.test.sh\n\ntests/b.test.sh\ntests/c.test.sh\n' ;;
  fail)
    echo tests/a.test.sh
    echo 'list-failed' >&2
    exit 3
    ;;
  empty) printf '\n\n' ;;
  twice) printf 'tests/a.test.sh\ntests/b.test.sh\ntests/a.test.sh\n' ;;
esac
