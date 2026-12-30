#!/bin/sh
# The command of one unit of the unit stage. The unit tests/<name>.test.sh
# reads its data file, data/<name>.txt, with cat: only the record of opened
# files names that file. Its inputs file, inputs.json in $CI_CD_UNIT_DIR,
# names only data/shared.txt, a file that no unit opens. It writes junit.xml
# and coverage.lcov into $CI_CD_UNIT_DIR, with one test that passes.
#
# With FAKE_RECORD, the unit appends to that file what a real recorder would
# write for its opens of units/unit.sh, of its data file and of its standard
# error when that has no path: one pair for each, with the number of its own
# cgroup (tests/fixtures/recorder-tools). It also
# appends `<unit> <cgroup path>` to $FAKE_RECORD.units. These variables are for
# the tests of the gate, and each one acts on the unit that it names:
#
# - FAKE_FAIL_ONCE: the first run fails, and reads data/b.txt too. The file
#   $FAKE_RECORD.failed says that it ran.
# - FAKE_LEAVE: the unit leaves a sleep running in a session of its own, and
#   appends `pid <pid>` to $FAKE_RECORD.units.
# - FAKE_HANG: after that, the unit sleeps until something stops it.
set -eu
name=${CI_CD_UNIT#tests/}
name=${name%.test.sh}
# Appends the pair of the file $1, taken from the working directory. A run
# with no cgroup number, such as a run with no scope on a machine with no
# cgroup v2, appends none: no recorder reads it.
record() {
  if [ -z "$number" ]; then return 0; fi
  printf '{"type":"value","data":[%s,"%s"]}\n' "$number" "$(pwd -P)/$1" >>"$FAKE_RECORD"
}
if [ -n "${FAKE_RECORD:-}" ]; then
  cgroup=
  number=
  { IFS=: read -r _ _ cgroup </proc/self/cgroup; } 2>/dev/null || cgroup=
  if [ -n "$cgroup" ]; then number=$(stat -c %i "/sys/fs/cgroup$cgroup" 2>/dev/null) || number=; fi
  printf '%s %s\n' "$CI_CD_UNIT" "$cgroup" >>"$FAKE_RECORD.units"
  record units/unit.sh
  record "data/$name.txt"
  # An open of /dev/stderr when it is a pipe or a socket: a real recorder
  # writes the name that the kernel gives such a file, such as socket:[N].
  if [ -n "$number" ]; then
    nameless=$(readlink /proc/self/fd/2) || nameless=
    case "$nameless" in
      *:\[*) printf '{"type":"value","data":[%s,"%s"]}\n' "$number" "$nameless" >>"$FAKE_RECORD" ;;
    esac
  fi
  if [ "${FAKE_FAIL_ONCE:-}" = "$CI_CD_UNIT" ] && [ ! -e "$FAKE_RECORD.failed" ]; then
    : >"$FAKE_RECORD.failed"
    record data/b.txt
    exit 1
  fi
  if [ "${FAKE_LEAVE:-}" = "$CI_CD_UNIT" ]; then
    setsid sh -c 'printf "pid %s\n" "$$" >>"$1"; exec sleep 300' sh "$FAKE_RECORD.units" </dev/null >/dev/null 2>&1 &
  fi
  if [ "${FAKE_HANG:-}" = "$CI_CD_UNIT" ]; then sleep 300; fi
fi
cat "data/$name.txt" >/dev/null
printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuite name="unit">\n<testcase classname="%s" name="works"/>\n</testsuite>\n' \
  "$CI_CD_UNIT" >"$CI_CD_UNIT_DIR/junit.xml"
printf 'SF:%s\nend_of_record\n' "$CI_CD_UNIT" >"$CI_CD_UNIT_DIR/coverage.lcov"
printf '{ "schema": "ci-cd-inputs/v1", "files": ["data/shared.txt"] }\n' >"$CI_CD_UNIT_DIR/inputs.json"
