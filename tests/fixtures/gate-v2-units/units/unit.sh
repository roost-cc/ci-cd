#!/bin/sh
# The command of one unit of the unit stage. It appends `start <unit> <dir>` and
# then `end <unit>` to the file $UNITS_MARKS, with $UNITS_SLEEP seconds (default
# 0.3) between them, prints one line to stdout and one to stderr, and writes
# junit.xml and coverage.lcov into $CI_CD_UNIT_DIR. Its inputs file,
# inputs.json there, names the unit's own file twice, as an absolute path and
# as a path from the directory of .ci-cd.json, and a file that git does not
# track. Its test IDs are
# <unit>::works and <unit>::slow network. It exits 1 when a test failed:
#   UNITS_FAIL         the unit it names fails "works" on every run
#   UNITS_FAIL_FORCED  the unit it names fails "works" while CI_CD_FORCE is set
#   UNITS_FLAKY        the unit it names fails "works" while the file
#                      $UNITS_FLAKY_MARKER is missing, and makes it
#   UNITS_QUARANTINED  the unit it names fails only "slow network"
#   UNITS_HANG         set: each unit starts a sleep of 30.5151 s after its
#                      start line, appends `pid <the sleep's PID>`, and waits
#   UNITS_HANG_TRAP    set: the same with a sleep of 30.6161 s that ignores
#                      SIGTERM and SIGINT
#   UNITS_NO_COVERAGE  the unit it names passes and writes no coverage.lcov
#   UNITS_NO_INPUTS    the unit it names writes no inputs file
#   UNITS_BAD_INPUTS   the unit it names writes an inputs file without files
#   UNITS_DIRTY        the unit it names writes the untracked file dirty.txt
#                      into the checkout
#   UNITS_REPORT_DIRS  the unit it names passes and leaves directories at the
#                      paths of both reports
#   UNITS_LOCK         the unit it names makes the directory above
#                      $CI_CD_UNIT_DIR read-only, so no later unit's directory
#                      can be made
#   UNITS_FIRST_TAKEN  the unit it names puts a file in the new directory
#                      $CI_CD_UNIT_DIR.first, so the run cannot keep its first
#                      run there
#   UNITS_LEFTOVER_STORE  the unit it names puts a directory that the run
#                      cannot remove in $CI_CD_UNIT_DIR.store
#   UNITS_LINK_REPORT  the unit it names leaves coverage.lcov as a symbolic
#                      link to a file beside it
#   UNITS_HARD_REPORT  the unit it names leaves coverage.lcov as a hard link
#                      to junit.xml
# The next three use the directory $UNITS_OUTSIDE, outside the run:
#   UNITS_LINK_DIR     the unit it names moves its whole directory to
#                      $UNITS_OUTSIDE/moved and leaves a symbolic link to it
#   UNITS_LINK_STORE   the unit it names makes $CI_CD_UNIT_DIR.store with
#                      junit.xml, a symbolic link to $UNITS_OUTSIDE/valuable,
#                      and a file named extra
set -eu
marks=${UNITS_MARKS:-/dev/null}
printf 'start %s %s\n' "$CI_CD_UNIT" "$CI_CD_UNIT_DIR" >>"$marks"
if [ "$CI_CD_UNIT" = "${UNITS_LOCK:-}" ]; then chmod a-w "$CI_CD_UNIT_DIR/.."; fi
if [ "$CI_CD_UNIT" = "${UNITS_FIRST_TAKEN:-}" ]; then mkdir -p "$CI_CD_UNIT_DIR.first" && : >"$CI_CD_UNIT_DIR.first/taken"; fi
if [ "$CI_CD_UNIT" = "${UNITS_LEFTOVER_STORE:-}" ]; then
  mkdir -p "$CI_CD_UNIT_DIR.store/sub" && : >"$CI_CD_UNIT_DIR.store/sub/f" && chmod 555 "$CI_CD_UNIT_DIR.store/sub"
fi
if [ -n "${UNITS_HANG:-}" ]; then
  sleep 30.5151 &
  printf 'pid %s\n' "$!" >>"$marks"
  wait "$!"
fi
if [ -n "${UNITS_HANG_TRAP:-}" ]; then
  sh -c "trap '' TERM INT; exec sleep 30.6161" &
  printf 'pid %s\n' "$!" >>"$marks"
  wait "$!"
fi
sleep "${UNITS_SLEEP:-0.3}"
echo "unit-output $CI_CD_UNIT"
echo "unit-error $CI_CD_UNIT" >&2

works=pass slow=pass
if [ "$CI_CD_UNIT" = "${UNITS_FAIL:-}" ]; then works=fail; fi
if [ "$CI_CD_UNIT" = "${UNITS_FAIL_FORCED:-}" ] && [ -n "${CI_CD_FORCE:-}" ]; then works=fail; fi
if [ "$CI_CD_UNIT" = "${UNITS_FLAKY:-}" ] && [ ! -e "${UNITS_FLAKY_MARKER:?}" ]; then
  : >"$UNITS_FLAKY_MARKER"
  works=fail
fi
if [ "$CI_CD_UNIT" = "${UNITS_QUARANTINED:-}" ]; then slow=fail; fi

testcase() {
  if [ "$2" = fail ]; then
    printf '<testcase classname="%s" name="%s"><failure message="no">AssertionError</failure></testcase>\n' "$CI_CD_UNIT" "$1"
  else
    printf '<testcase classname="%s" name="%s"/>\n' "$CI_CD_UNIT" "$1"
  fi
}
{
  printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuite name="unit">\n'
  testcase works "$works"
  testcase 'slow network' "$slow"
  printf '</testsuite>\n'
} >"$CI_CD_UNIT_DIR/junit.xml"
if [ "$CI_CD_UNIT" != "${UNITS_NO_COVERAGE:-}" ]; then
  printf 'SF:%s\nend_of_record\n' "$CI_CD_UNIT" >"$CI_CD_UNIT_DIR/coverage.lcov"
fi
case "$CI_CD_UNIT" in
  "${UNITS_NO_INPUTS:-}") ;;
  "${UNITS_BAD_INPUTS:-}") printf '{ "schema": "ci-cd-inputs/v1" }\n' >"$CI_CD_UNIT_DIR/inputs.json" ;;
  *)
    printf '{ "schema": "ci-cd-inputs/v1", "files": ["%s/%s", "%s", "tests/not-tracked.txt"] }\n' \
      "$PWD" "$CI_CD_UNIT" "$CI_CD_UNIT" >"$CI_CD_UNIT_DIR/inputs.json"
    ;;
esac
if [ "$CI_CD_UNIT" = "${UNITS_DIRTY:-}" ]; then : >dirty.txt; fi
if [ "$CI_CD_UNIT" = "${UNITS_REPORT_DIRS:-}" ]; then
  rm -f "$CI_CD_UNIT_DIR/junit.xml" "$CI_CD_UNIT_DIR/coverage.lcov"
  mkdir "$CI_CD_UNIT_DIR/junit.xml" "$CI_CD_UNIT_DIR/coverage.lcov"
fi
if [ "$CI_CD_UNIT" = "${UNITS_LINK_REPORT:-}" ]; then
  mv "$CI_CD_UNIT_DIR/coverage.lcov" "$CI_CD_UNIT_DIR/data.lcov"
  ln -s data.lcov "$CI_CD_UNIT_DIR/coverage.lcov"
fi
if [ "$CI_CD_UNIT" = "${UNITS_HARD_REPORT:-}" ]; then ln -f "$CI_CD_UNIT_DIR/junit.xml" "$CI_CD_UNIT_DIR/coverage.lcov"; fi
if [ "$CI_CD_UNIT" = "${UNITS_LINK_STORE:-}" ]; then
  mkdir -p "$CI_CD_UNIT_DIR.store"
  ln -s "${UNITS_OUTSIDE:?}/valuable" "$CI_CD_UNIT_DIR.store/junit.xml"
  : >"$CI_CD_UNIT_DIR.store/extra"
fi
if [ "$CI_CD_UNIT" = "${UNITS_LINK_DIR:-}" ]; then
  mv "$CI_CD_UNIT_DIR" "${UNITS_OUTSIDE:?}/moved"
  ln -s "$UNITS_OUTSIDE/moved" "$CI_CD_UNIT_DIR"
fi
printf 'end %s\n' "$CI_CD_UNIT" >>"$marks"
[ "$works" = pass ] && [ "$slow" = pass ]
