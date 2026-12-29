#!/bin/sh
# The unit stage's list. UNITS_LIST picks what it prints; by default the three
# test files, with an empty line between them that names no unit.
#   fail   prints a name and exits 3
#   empty  prints only empty lines
#   twice  prints tests/a.test.sh twice
# UNITS_LEFTOVER_CACHED names a unit: in the run's directory, the list puts a
# directory that the run cannot remove at the place of the unit's <dir>.cached.
# UNITS_LOCK_STAGE set: in the run's directory, the list makes the unit
# stage's directory read-only, so no unit's directory can be made.
# UNITS_LINK_UNIT names a unit: in the run's directory, the list puts a
# symbolic link to $UNITS_OUTSIDE at the place of the unit's directory.
set -eu
if [ -n "${UNITS_LOCK_STAGE:-}" ]; then
  for run in .git/ci-cd/gate/*.run-??????; do
    mkdir -p "$run/unit"
    chmod a-w "$run/unit"
  done
fi
if [ -n "${UNITS_LEFTOVER_CACHED:-}" ]; then
  hash=$(sh units/dir-name.sh "$UNITS_LEFTOVER_CACHED")
  for run in .git/ci-cd/gate/*.run-??????; do
    mkdir -p "$run/unit/units/$hash.cached/sub"
    : >"$run/unit/units/$hash.cached/sub/f"
    chmod 555 "$run/unit/units/$hash.cached/sub"
  done
fi
if [ -n "${UNITS_LINK_UNIT:-}" ]; then
  hash=$(sh units/dir-name.sh "$UNITS_LINK_UNIT")
  for run in .git/ci-cd/gate/*.run-??????; do
    mkdir -p "$run/unit/units"
    ln -s "${UNITS_OUTSIDE:?}" "$run/unit/units/$hash"
  done
fi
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
