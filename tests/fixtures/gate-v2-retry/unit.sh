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
#   skipped-hook-failed
#                the quarantined "slow network" fails, and so does "skip then
#                hook": t.skip(), then its afterEach hook throws (node --test
#                exits 1 for it)
#   skipped-throw
#                the quarantined "slow network" fails, and so does "skip then
#                throw": t.skip(), then the test body throws (node --test exits
#                0 for it, but the gate counts it as failed)
#   skipped-after
#                the quarantined "slow network" fails, and so does "skip then
#                after": t.skip(), then its t.after hook throws (node --test
#                exits 0 for it, but the gate counts it as failed)
#   skipped-error
#                the quarantined tests.test_net::test_timeout fails, and so does
#                tests.test_db::test_cleanup: pytest.skip(), then its fixture
#                teardown raises (pytest exits 1 for it)
#   failure-skipped
#                the quarantined tests.test_net::test_timeout fails, and so does
#                tests.test_db::test_rollback: it fails, then its fixture
#                teardown calls pytest.skip() (pytest exits 1 for it)
#   crash        exits 1 with a report that has no testcase
#   truncated    exits 1 with a cut-off report while $RETRY_MARKER is missing,
#                and makes it; then passes
#   two-runners  as flaky, and a second runner writes reports/browser.lcov and
#                reports/browser.xml, where the quarantined
#                tests.test_net::test_timeout always fails; exits 1
#   two-runners-partial
#                as two-runners, and browser.xml also holds "adds" (one ID in
#                two reports), which fails and passes with the first report's;
#                the run that RETRY_DROP names (first or rerun) leaves out
#                reports/unit.xml
#   two-runners-blocked
#                as two-runners, and the first run makes a directory
#                unit/junit-$RETRY_BLOCK.first.xml in the gate's run directory,
#                so that report's rename to it fails
#   three-runners
#                as two-runners, and a third JUnit report reports/third.xml,
#                a copy of browser.xml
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
    # Nor on a todo test whose hook fails.
    printf '<testcase name="todo hook" classname="test" file="%s" failure="failed running afterEach hook"><skipped type="todo" message="x"/><failure type="hookFailed" message="failed running afterEach hook">Error</failure></testcase>\n' "$file"
    case "${3:-}" in
      skip-then-hook)
        printf '<testcase name="skip then hook" classname="test" file="%s" failure="failed running afterEach hook"><skipped type="skipped" message="x"/><failure type="hookFailed" message="failed running afterEach hook">Error</failure></testcase>\n' "$file"
        ;;
      skip-then-throw)
        printf '<testcase name="skip then throw" classname="test" file="%s" failure="body"><skipped type="skipped" message="x"/><failure type="testCodeFailure" message="body">Error</failure></testcase>\n' "$file"
        ;;
      skip-then-after)
        printf '<testcase name="skip then after" classname="test" file="%s" failure="failed running after hook"><skipped type="skipped" message="x"/><failure type="hookFailed" message="failed running after hook">Error</failure></testcase>\n' "$file"
        ;;
    esac
    printf '</testsuites>\n'
  } >reports/unit.xml
  [ "$1" = pass ] && [ "$2" = pass ] && [ -z "${3:-}" ]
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
  skipped-hook-failed) node_report pass fail skip-then-hook ;;
  skipped-throw) node_report pass fail skip-then-throw ;;
  skipped-after) node_report pass fail skip-then-after ;;
  failure-skipped)
    cat >reports/unit.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<testsuite name="pytest" tests="2" failures="2" skipped="1">
<testcase classname="tests.test_net" name="test_timeout" time="0.02"><failure message="timed out">TimeoutError</failure></testcase>
<testcase classname="tests.test_db" name="test_rollback" time="0.01"><failure message="assert 1 == 2">AssertionError</failure><skipped type="pytest.skip" message="later">tests/test_db.py:9: later</skipped></testcase>
</testsuite>
EOF
    exit 1
    ;;
  skipped-error)
    cat >reports/unit.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<testsuite name="pytest" tests="3" failures="1" errors="1" skipped="2">
<testcase classname="tests.test_net" name="test_timeout" time="0.02"><failure message="timed out">TimeoutError</failure></testcase>
<testcase classname="tests.test_db" name="test_cleanup" time="0.01"><skipped type="pytest.skip" message="later">tests/test_db.py:7: later</skipped><error message="failed on teardown with &quot;RuntimeError: teardown&quot;">RuntimeError</error></testcase>
<testcase classname="tests.test_db" name="test_xfail" time="0.01"><skipped type="pytest.xfail" message="" /><skipped type="pytest.xfail" message="" /></testcase>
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
  two-runners)
    printf 'end_of_record\n' >reports/browser.lcov
    cat >reports/browser.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<testsuite name="pytest" tests="1" failures="1">
<testcase classname="tests.test_net" name="test_timeout" time="0.02"><failure message="timed out">TimeoutError</failure></testcase>
</testsuite>
EOF
    if [ -e "${RETRY_MARKER:?}" ]; then
      node_report pass pass || true
    else
      : >"$RETRY_MARKER"
      node_report fail pass || true
    fi
    exit 1
    ;;
  two-runners-partial)
    printf 'end_of_record\n' >reports/browser.lcov
    if [ -e "${RETRY_MARKER:?}" ]; then
      run=rerun adds=pass
    else
      : >"$RETRY_MARKER"
      run=first adds=fail
    fi
    {
      printf '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testsuite name="browser">\n'
      testcase adds "$adds"
      printf '<testcase classname="tests.test_net" name="test_timeout"><failure message="timed out">TimeoutError</failure></testcase>\n'
      printf '</testsuite>\n</testsuites>\n'
    } >reports/browser.xml
    node_report "$adds" pass || true
    if [ "$run" = "${RETRY_DROP:?}" ]; then rm reports/unit.xml; fi
    exit 1
    ;;
  two-runners-blocked)
    for dir in .git/ci-cd/gate/*.run-*; do
      if [ -d "$dir" ]; then mkdir -p "$dir/unit/junit-${RETRY_BLOCK:?}.first.xml"; fi
    done
    RETRY_CASE=two-runners sh "$0"
    ;;
  three-runners)
    RETRY_CASE=two-runners sh "$0" || true
    cp reports/browser.xml reports/third.xml
    exit 1
    ;;
esac
