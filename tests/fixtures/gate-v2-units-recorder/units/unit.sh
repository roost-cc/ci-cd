#!/bin/sh
# The command of one unit of the unit stage. The unit tests/<name>.test.sh
# reads its data file, data/<name>.txt, with cat: only the record of opened
# files names that file. Its inputs file, inputs.json in $CI_CD_UNIT_DIR,
# names only data/shared.txt, a file that no unit opens. It writes junit.xml
# and coverage.lcov into $CI_CD_UNIT_DIR, with one test that passes.
set -eu
name=${CI_CD_UNIT#tests/}
name=${name%.test.sh}
cat "data/$name.txt" >/dev/null
printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuite name="unit">\n<testcase classname="%s" name="works"/>\n</testsuite>\n' \
  "$CI_CD_UNIT" >"$CI_CD_UNIT_DIR/junit.xml"
printf 'SF:%s\nend_of_record\n' "$CI_CD_UNIT" >"$CI_CD_UNIT_DIR/coverage.lcov"
printf '{ "schema": "ci-cd-inputs/v1", "files": ["data/shared.txt"] }\n' >"$CI_CD_UNIT_DIR/inputs.json"
