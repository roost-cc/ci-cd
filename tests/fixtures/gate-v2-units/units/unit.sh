#!/bin/sh
# The command of one unit of the unit stage. It appends `start <unit> <dir>` and
# then `end <unit>` to the file $UNITS_MARKS, with $UNITS_SLEEP seconds (default
# 0.3) between them, prints one line to stdout and one to stderr, and writes
# junit.xml and coverage.lcov into $CI_CD_UNIT_DIR. Its test IDs are
# <unit>::works and <unit>::slow network. It exits 1 when a test failed:
#   UNITS_FAIL         the unit it names fails "works" on every run
#   UNITS_FLAKY        the unit it names fails "works" while the file
#                      $UNITS_FLAKY_MARKER is missing, and makes it
#   UNITS_QUARANTINED  the unit it names fails only "slow network"
#   UNITS_HANG         set: each unit sleeps 30.5151 s after its start line
#   UNITS_NO_COVERAGE  the unit it names passes and writes no coverage.lcov
set -eu
marks=${UNITS_MARKS:-/dev/null}
printf 'start %s %s\n' "$CI_CD_UNIT" "$CI_CD_UNIT_DIR" >>"$marks"
if [ -n "${UNITS_HANG:-}" ]; then sleep 30.5151; fi
sleep "${UNITS_SLEEP:-0.3}"
echo "unit-output $CI_CD_UNIT"
echo "unit-error $CI_CD_UNIT" >&2

works=pass slow=pass
if [ "$CI_CD_UNIT" = "${UNITS_FAIL:-}" ]; then works=fail; fi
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
printf 'end %s\n' "$CI_CD_UNIT" >>"$marks"
[ "$works" = pass ] && [ "$slow" = pass ]
