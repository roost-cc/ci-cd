#!/bin/sh
# The unit stage of the retry cases. RETRY_CASE picks the outcome; it writes
# reports/unit.xml and reports/unit.lcov and exits 1 when a test failed.
#   flaky        "adds" fails while the file $RETRY_MARKER is missing, and makes it
#   broken       "adds" always fails
#   quarantined  only the quarantined "slow network" fails
#   quarantined-no-coverage
#                as quarantined, but writes no coverage report
#   mixed        "slow network" and "adds" fail
#   quarantined-then-passes
#                "slow network" and "adds" fail while the file $RETRY_MARKER
#                is missing, and makes it; then both pass
#   pytest       only the quarantined tests.test_net::test_timeout fails, in
#                pytest's shape (no file attribute, a lone testsuite root),
#                beside an empty <testcase/>
#   duplicate-id two testcases share the ID of "adds": one passes, one fails
#   entities     two quarantined tests fail; their name, classname and file
#                attributes hold numeric character references
#   crash        exits 1 with a report that has no testcase
#   truncated    exits 1 with a cut-off report while $RETRY_MARKER is missing,
#                and makes it; then passes
# The node cases write node --test's shape: an absolute file attribute, or
# $RETRY_FILE when it is set.
set -eu
mkdir -p reports
printf 'end_of_record\n' >reports/unit.lcov
file="${RETRY_FILE:-$PWD/test/math.test.js}"

testcase() {
  if [ "$2" = fail ]; then
    printf '<testcase name="%s" classname="test" file="%s" failure="1 == 2"><failure type="testCodeFailure" message="1 == 2">AssertionError</failure></testcase>\n' "$1" "$file"
  else
    printf '<testcase name="%s" classname="test" file="%s"/>\n' "$1" "$file"
  fi
}

# node --test writes a suite's testcases inside a nested testsuite, and a
# top-level test's testcase straight under testsuites.
node_report() {
  {
    printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testsuite name="math">\n'
    testcase adds "$1"
    testcase 'slow network' "$2"
    printf '</testsuite>\n'
    testcase top pass
    printf '<testcase name="later" classname="test" file="%s"><skipped type="skipped" message="true"/></testcase>\n' "$file"
    # A failing todo test: node --test writes skipped and failure, and does not fail on it.
    printf '<testcase name="someday" classname="test" file="%s"><skipped type="todo" message="not yet"/><failure type="testCodeFailure" message="1 == 2">AssertionError</failure></testcase>\n' "$file"
    printf '</testsuites>\n'
  } >reports/unit.xml
  [ "$1" = pass ] && [ "$2" = pass ]
}

case "${RETRY_CASE:?}" in
  flaky)
    if [ -e "${RETRY_MARKER:?}" ]; then
      node_report pass pass
    else
      : >"$RETRY_MARKER"
      node_report fail pass
    fi
    ;;
  broken) node_report fail pass ;;
  quarantined) node_report pass fail ;;
  quarantined-no-coverage)
    rm reports/unit.lcov
    node_report pass fail
    ;;
  mixed) node_report fail fail ;;
  quarantined-then-passes)
    if [ -e "${RETRY_MARKER:?}" ]; then
      node_report pass pass
    else
      : >"$RETRY_MARKER"
      node_report fail fail
    fi
    ;;
  pytest)
    cat >reports/unit.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<testsuite name="pytest" tests="2" failures="1">
<testcase classname="tests.test_net" name="test_connect" time="0.01"/>
<testcase/>
<testcase classname="tests.test_net" name="test_timeout" time="0.02"><failure message="timed out">TimeoutError</failure></testcase>
</testsuite>
EOF
    exit 1
    ;;
  duplicate-id)
    {
      printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testsuite name="math">\n'
      testcase adds pass
      testcase adds fail
      printf '</testsuite>\n</testsuites>\n'
    } >reports/unit.xml
    exit 1
    ;;
  entities)
    cat >reports/unit.xml <<EOF
<?xml version="1.0" encoding="utf-8"?>
<testsuite name="entities" tests="2" failures="2">
<testcase classname="tests.it&#39;s" name="says &#34;hi&#34; &#x3E; 1&#10;twice"><failure message="no">AssertionError</failure></testcase>
<testcase classname="test" name="file &#39;attr&#39;" file="$PWD/test/it&#39;s.test.js"><failure message="no">AssertionError</failure></testcase>
</testsuite>
EOF
    exit 1
    ;;
  crash)
    printf '<testsuites/>\n' >reports/unit.xml
    exit 1
    ;;
  truncated)
    if [ -e "${RETRY_MARKER:?}" ]; then
      node_report pass pass
    else
      : >"$RETRY_MARKER"
      printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testsuite name="math">\n<testcase name="adds"' >reports/unit.xml
      exit 1
    fi
    ;;
esac
