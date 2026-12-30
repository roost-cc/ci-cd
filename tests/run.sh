#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
. "$ROOT/tests/assertions.sh"

# The fixtures sit inside this repo's history. Git stops looking at tests/, so
# here they are not a git checkout; `vulns compares` builds real histories.
GIT_CEILING_DIRECTORIES=$(CDPATH= cd -- "$ROOT/tests" && pwd -P)
export GIT_CEILING_DIRECTORIES
# The variables of a caller's gate or hook.
. "$ROOT/tests/isolated-env.sh"
# The operator's shell may name a real deployment config. The suite's gates use
# none, and the cases that need one write their own.
unset CI_CD_DEPLOYMENT_CONFIG

TMP_ROOT=${TMPDIR:-/tmp}/ci-cd-tests.$$
ARTIFACTS_DIR="$TMP_ROOT/artifacts"
mkdir -p "$ARTIFACTS_DIR"
trap 'rm -rf "$TMP_ROOT"' EXIT

# The npm dependencies of the version 2 code paths (package.json).
npm ci --prefix "$ROOT" --no-audit --no-fund --loglevel=error

# This clone's own records: the suite must add none (see the end).
OWN_CHECKS="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/ci-cd/checks"
OWN_CHECKS_BEFORE=$(ls -A "$OWN_CHECKS" 2>/dev/null || true)

run_ci() {
  fixture=$1
  shift
  "$ROOT/bin/ci" "$@" --working-directory "$ROOT/tests/fixtures/$fixture"
}

# The PID of the sleep that a step printed as step-pid=<pid> in the file $1.
step_pid() {
  sed -n 's/.*step-pid=\([0-9][0-9]*\).*/\1/p' "$1" | head -n 1
}
# Whether the sleep that a step printed in $1 still runs; it is stopped if so.
# The tests of ci check and of ci gate both use it, each in a subshell of its own.
step_running() {
  pid=$(step_pid "$1")
  test -n "$pid" || fail "no step-pid in $1: $(cat "$1")"
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
    return 0
  fi
  return 1
}
# Stops the sleep that a step printed in $1, which nothing else stops.
stop_step() {
  step_running "$1" || true
}

printf 'test: generic validate/run/artifacts\n'
run_ci generic-command validate --target local --platform linux/amd64
CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/generic" run_ci generic-command run test --target local --platform linux/amd64
assert_file_exists "$ARTIFACTS_DIR/generic/result.txt"
assert_contains "$ARTIFACTS_DIR/generic/result.txt" "generic-ok"
run_ci generic-command run deploy --target local --platform linux/amd64 >/tmp/ci-cd-repo-script.out
assert_contains /tmp/ci-cd-repo-script.out "repo-script-ok:local"

printf 'test: node helper scripts\n'
run_ci node-package-scripts validate --target ci --platform linux/amd64
run_ci node-package-scripts run lint --target ci --platform linux/amd64
run_ci node-package-scripts run test --target ci --platform linux/amd64

printf 'test: python helper commands\n'
run_ci python-basic validate --target ci --platform linux/amd64
run_ci python-basic run test --target ci --platform linux/amd64

printf 'test: go helper commands\n'
run_ci go-basic validate --target ci --platform linux/amd64
run_ci go-basic run test --target ci --platform linux/amd64

printf 'test: selected and detected toolchain profiles\n'
run_ci toolchain-selected validate --target ci
run_ci toolchain-selected run format --target ci >/tmp/ci-cd-toolchain-format.out
assert_contains /tmp/ci-cd-toolchain-format.out "profile-format"
run_ci toolchain-selected run lint --target ci >/tmp/ci-cd-toolchain-lint.out
assert_contains /tmp/ci-cd-toolchain-lint.out "explicit-lint"
if grep -F "profile-lint" /tmp/ci-cd-toolchain-lint.out >/dev/null; then
  fail "explicit action should override selected toolchain action"
fi
run_ci auto-node validate --target ci
run_ci auto-node explain lint --target ci >/tmp/ci-cd-auto-node.out
assert_contains /tmp/ci-cd-auto-node.out "npm run lint"

printf 'test: detection by default and no-target warnings\n'
run_ci empty-repo-minimal validate
run_ci empty-repo-minimal run lint >/tmp/ci-cd-no-targets.out 2>/tmp/ci-cd-no-targets.err
assert_contains /tmp/ci-cd-no-targets.err "no lint targets found"
if grep -F "action=lint" /tmp/ci-cd-no-targets.out >/dev/null; then
  fail "no-target run should not print the action banner"
fi
run_ci empty-repo-minimal explain lint >/tmp/ci-cd-no-targets-explain.out 2>&1
assert_contains /tmp/ci-cd-no-targets-explain.out "no lint targets found"
run_ci empty-repo-minimal run release >/tmp/ci-cd-no-targets-release.out 2>&1
assert_contains /tmp/ci-cd-no-targets-release.out "no release targets found"
if run_ci empty-repo-minimal run bogus-action >/tmp/ci-cd-bogus-action.out 2>&1; then
  fail "unknown action should fail on minimal config"
fi
assert_contains /tmp/ci-cd-bogus-action.out "Unknown action 'bogus-action'"
run_ci empty-repo-minimal list-actions >/tmp/ci-cd-minimal-list.out

run_ci detected-python explain lint >/tmp/ci-cd-detected-python.out
assert_contains /tmp/ci-cd-detected-python.out "uv run ruff check ."
run_ci detected-python list-actions >/tmp/ci-cd-detected-python-list.out
assert_contains /tmp/ci-cd-detected-python-list.out "lint"

run_ci detection-disabled run lint >/tmp/ci-cd-detection-disabled.out 2>/tmp/ci-cd-detection-disabled.err
assert_contains /tmp/ci-cd-detection-disabled.err "no lint targets found"
if grep -F "npm" /tmp/ci-cd-detection-disabled.out /tmp/ci-cd-detection-disabled.err >/dev/null; then
  fail "disabled detection should not resolve the node toolchain"
fi
run_ci detection-disabled run test >/tmp/ci-cd-detection-disabled-test.out
assert_contains /tmp/ci-cd-detection-disabled-test.out "explicit-test-ok"

if "$ROOT/bin/ci" validate --working-directory "$ROOT/tests/fixtures/detection-disabled" --config inert.json >/tmp/ci-cd-inert.out 2>&1; then
  fail "detection disabled with no actions or use_toolchains should fail"
fi
assert_contains /tmp/ci-cd-inert.out "actions is required"

if "$ROOT/bin/ci" validate --working-directory "$ROOT/tests/fixtures/detection-disabled" --config unknown-toolchain.json >/tmp/ci-cd-unknown-toolchain.out 2>&1; then
  fail "unknown use_toolchains name should fail"
fi
assert_contains /tmp/ci-cd-unknown-toolchain.out "Unknown toolchain 'team:does-not-exist'"

printf 'test: deploy and stack dry run\n'
run_ci deploy-stack-dry-run validate --target staging --platform linux/amd64
run_ci deploy-stack-dry-run run deploy --target staging --platform linux/amd64
run_ci deploy-stack-dry-run run stack --target local --platform linux/amd64

printf 'test: release action\n'
run_ci release-basic validate
run_ci release-basic explain release >/tmp/ci-cd-release-explain.out
assert_contains /tmp/ci-cd-release-explain.out "run syft"
assert_contains /tmp/ci-cd-release-explain.out "cosign sign-blob --yes"

RELEASE_ARTIFACTS_DIR="$ARTIFACTS_DIR/release"
RELEASE_LOG="$TMP_ROOT/release-gh.log"
PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=tag CI_REF=refs/tags/v1.2.3 CI_REF_NAME=v1.2.3 CI_TAG=v1.2.3 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$RELEASE_ARTIFACTS_DIR" CI_RELEASE_TEST_LOG="$RELEASE_LOG" run_ci release-basic run release
assert_file_exists "$RELEASE_ARTIFACTS_DIR/release-basic.tar.gz"
assert_file_exists "$RELEASE_ARTIFACTS_DIR/release-basic-sbom.cdx.json"
assert_file_exists "$RELEASE_ARTIFACTS_DIR/release-basic.tar.gz.sig"
assert_file_exists "$RELEASE_ARTIFACTS_DIR/release-basic.tar.gz.pem"
assert_file_exists "$RELEASE_ARTIFACTS_DIR/release-basic-sbom.cdx.json.sig"
assert_file_exists "$RELEASE_ARTIFACTS_DIR/release-basic-sbom.cdx.json.pem"
assert_contains "$RELEASE_LOG" "release upload v1.2.3 --clobber"

PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=tag CI_REF=refs/tags/v1.2.4 CI_REF_NAME=v1.2.4 CI_TAG=v1.2.4 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-dry-run" CI_RELEASE_DRY_RUN=true run_ci release-basic run release >/tmp/ci-cd-release-dry-run.out
assert_contains /tmp/ci-cd-release-dry-run.out "dry-run syft"
assert_contains /tmp/ci-cd-release-dry-run.out "dry-run cosign sign-blob --yes"
assert_contains /tmp/ci-cd-release-dry-run.out "dry-run gh release upload v1.2.4 --clobber"

if PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=push CI_REF=refs/heads/main CI_REF_NAME=main CI_TAG=v1.2.3 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-non-tag" run_ci release-basic run release >/tmp/ci-cd-release-non-tag.out 2>&1; then
  fail "release outside a tag event should fail"
fi
assert_contains /tmp/ci-cd-release-non-tag.out "must run on a tag event"

if PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=tag CI_REF=refs/tags/v1.2.3 CI_REF_NAME=v1.2.3 CI_TAG=v1.2.3 CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-no-oidc" run_ci release-basic run release >/tmp/ci-cd-release-no-oidc.out 2>&1; then
  fail "release without OIDC token should fail"
fi
assert_contains /tmp/ci-cd-release-no-oidc.out "requires CI_OIDC_TOKEN"

if PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=tag CI_TAG=v1.2.3 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-no-ref" run_ci release-basic run release >/tmp/ci-cd-release-no-ref.out 2>&1; then
  fail "release without a tag ref should fail"
fi
assert_contains /tmp/ci-cd-release-no-ref.out "requires CI_REF"

if PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=tag CI_REF=refs/tags/v1.2.3 CI_REF_NAME=v1.2.3 CI_TAG=v1.2.3 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-missing-artifact" run_ci release-missing-artifact run release >/tmp/ci-cd-release-missing-artifact.out 2>&1; then
  fail "release with a missing artifact should fail"
fi
assert_contains /tmp/ci-cd-release-missing-artifact.out "Declared artifact is missing"

if PATH="$ROOT/tests/fixtures/release-tools/bin:$PATH" CI_EVENT=tag CI_REF=refs/tags/v1.2.3 CI_REF_NAME=v1.2.3 CI_TAG=v1.2.3 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-no-artifacts" run_ci release-no-artifacts run release >/tmp/ci-cd-release-no-artifacts.out 2>&1; then
  fail "release with no declared artifacts should fail"
fi
assert_contains /tmp/ci-cd-release-no-artifacts.out "produced no release artifacts"

if PATH="/usr/bin:/bin" CI_EVENT=tag CI_REF=refs/tags/v1.2.3 CI_REF_NAME=v1.2.3 CI_TAG=v1.2.3 CI_OIDC_TOKEN=present CI_ARTIFACTS_DIR="$ARTIFACTS_DIR/release-missing-tool" run_ci release-missing-tool run release >/tmp/ci-cd-release-missing-tool.out 2>&1; then
  fail "release with missing tools should fail"
fi
assert_contains /tmp/ci-cd-release-missing-tool.out "requires missing tool"

printf 'test: validation failures\n'
if run_ci generic-command run missing --target local --platform linux/amd64 >/tmp/ci-cd-missing-action.out 2>&1; then
  fail "unknown action should fail"
fi
assert_contains /tmp/ci-cd-missing-action.out "Unknown action 'missing'"

if "$ROOT/bin/ci" validate --working-directory "$ROOT/tests/fixtures/generic-command" --config missing.json >/tmp/ci-cd-missing-config.out 2>&1; then
  fail "missing config should fail"
fi
assert_contains /tmp/ci-cd-missing-config.out "Config file not found"

if "$ROOT/bin/ci" validate --working-directory "$ROOT/tests/fixtures/generic-command" --config malformed.json >/tmp/ci-cd-malformed.out 2>&1; then
  fail "malformed config should fail"
fi
assert_contains /tmp/ci-cd-malformed.out "Malformed JSON"

if run_ci deploy-stack-dry-run run deploy --platform linux/amd64 >/tmp/ci-cd-target.out 2>&1; then
  fail "deploy without target should fail"
fi
assert_contains /tmp/ci-cd-target.out "requires --target"

if run_ci generic-command validate --target missing --platform linux/amd64 >/tmp/ci-cd-target-missing.out 2>&1; then
  fail "unknown target should fail"
fi
assert_contains /tmp/ci-cd-target-missing.out "Unknown target 'missing'"

if run_ci generic-command validate --target local --platform solaris/sparc >/tmp/ci-cd-platform-missing.out 2>&1; then
  fail "unknown platform should fail"
fi
assert_contains /tmp/ci-cd-platform-missing.out "Unknown platform 'solaris/sparc'"

if "$ROOT/bin/ci" run test --working-directory "$ROOT/tests/fixtures/missing-tool" >/tmp/ci-cd-tool.out 2>&1; then
  fail "missing tool should fail"
fi
assert_contains /tmp/ci-cd-tool.out "requires missing tool"

if run_ci missing-default-tool run lint >/tmp/ci-cd-default-tool.out 2>&1; then
  fail "missing default tool should fail"
fi
assert_contains /tmp/ci-cd-default-tool.out "selected toolchain 'team:missing-tool'"
assert_contains /tmp/ci-cd-default-tool.out "override actions.lint"

printf 'test: validate checks a version 2 file against its schema\n'
(
  V2_DIR="$TMP_ROOT/v2"
  mkdir -p "$V2_DIR"
  run_ci gate-v2-valid validate --target local --platform linux/amd64 >"$V2_DIR/valid.out"
  assert_contains "$V2_DIR/valid.out" "ci-cd: config valid:"
  # A test stage's reports.junit and reports.coverage each take a list of paths.
  run_ci gate-v2-valid validate --config report-lists.json --target local --platform linux/amd64 >"$V2_DIR/lists.out"
  assert_contains "$V2_DIR/lists.out" "ci-cd: config valid:"

  # Each file of gate-v2-invalid breaks one rule: validate refuses it with
  # exactly one error, which names the path at fault.
  refuses() {
    if run_ci gate-v2-invalid validate --config "$1.json" >"$V2_DIR/$1.out" 2>&1; then
      fail "validate must refuse gate-v2-invalid/$1.json"
    fi
    assert_contains "$V2_DIR/$1.out" "- $2"
    test "$(grep -c '^- ' "$V2_DIR/$1.out")" = 1 || fail "expected one error for $1.json: $(cat "$V2_DIR/$1.out")"
  }
  refuses stage-neither-commands-nor-skip 'stages.lint.commands: is required'
  refuses stage-skip-and-commands 'stages.typecheck.commands: is not allowed here'
  # A stage that runs commands runs at least one, and takes only the fields of the schema's `stage-fields`.
  refuses stage-empty-commands 'stages.lint.commands: must NOT have fewer than 1 items'
  refuses stage-empty-helpers 'stages.lint.helpers: must NOT have fewer than 1 properties'
  refuses stage-empty-helper-list 'stages.lint.helpers.node: must NOT have fewer than 1 items'
  refuses stage-skip-if-missing 'stages.lint.skip_if_missing: is not allowed here'
  refuses stage-custom 'stages.lint.custom: is not allowed here'
  refuses stage-mistyped-key 'stages.lint.working_dir: is not allowed here'
  refuses setup-target-required 'stages.setup.target_required: is not allowed here'
  refuses test-stage-artifacts 'stages.unit.artifacts: is not allowed here'
  refuses missing-stage 'stages.e2e: is required'
  refuses test-stage-no-junit 'stages.unit.reports.junit: is required'
  refuses test-stage-no-coverage 'stages.integration.reports.coverage: is required'
  refuses setup-no-lockfiles 'stages.setup.lockfiles: is required'
  refuses no-promotion 'promotion: is required'
  refuses no-quarantine 'quarantine: is required'
  refuses coverage-no-floor 'stages.coverage.floor: is required'
  refuses actions-test 'actions.test: version 2 declares'
  refuses top-level-vulns 'vulns: version 2 declares vulns as stages.vulns'
  refuses mixed-coverage-formats 'stages: all test stages write one coverage format'
  # A list of report paths is not empty, holds no empty or repeated path, and keeps to one coverage format.
  refuses test-stage-empty-junit-list 'stages.unit.reports.junit: must NOT have fewer than 1 items'
  refuses test-stage-blank-junit-item 'stages.unit.reports.junit[1]: must NOT have fewer than 1 characters'
  refuses test-stage-repeated-coverage-item 'stages.unit.reports.coverage: must NOT have duplicate items'
  refuses test-stage-mixed-coverage-list 'stages: all test stages write one coverage format'
  # A command, a script, a skip reason or a name of spaces and line breaks is blank.
  refuses stage-blank-command 'stages.lint.commands[0]: must not be blank'
  refuses stage-blank-required-tool 'stages.lint.required_tools[0]: must not be blank'
  refuses stage-blank-required-env 'stages.lint.required_env[0]: must not be blank'
  refuses stage-blank-command-object 'stages.lint.commands[0].command: must not be blank'
  refuses stage-blank-helper-script 'stages.lint.helpers.node[0].script: must not be blank'
  refuses stage-blank-skip 'stages.lint.skip: must not be blank'
  refuses blank-detect-file 'toolchains.x.detect.files[0]: must not be blank'
  refuses blank-toolchain-name 'toolchains[" "]: must not be blank'
  refuses blank-action-name 'actions[" "]: must not be blank'
  refuses blank-project-name 'project.name: must not be blank'

  # A test stage with units sets the seven keys of units, no commands and no
  # helpers, and one path for each report. Each variant of gate-v2-units below
  # applies the JS statements $2 to its .ci-cd.json, as `c`: accepts_units
  # checks that the variant is valid, and refuses_units that it breaks one rule.
  run_ci gate-v2-units validate >"$V2_DIR/units.out"
  assert_contains "$V2_DIR/units.out" "ci-cd: config valid:"
  run_ci gate-v2-units-recorder validate >"$V2_DIR/units-recorder.out"
  assert_contains "$V2_DIR/units-recorder.out" "ci-cd: config valid:"
  units_variant() {
    node -e '
      const fs = require("node:fs");
      const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      eval(process.argv[3]);
      fs.writeFileSync(process.argv[2], JSON.stringify(c));
    ' "$ROOT/tests/fixtures/gate-v2-units/.ci-cd.json" "$V2_DIR/units-$1.json" "$2"
  }
  accepts_units() {
    units_variant "$1" "$2"
    "$ROOT/bin/ci" validate --config "$V2_DIR/units-$1.json" >"$V2_DIR/units-$1.out"
    assert_contains "$V2_DIR/units-$1.out" "ci-cd: config valid:"
  }
  refuses_units() {
    units_variant "$1" "$2"
    if "$ROOT/bin/ci" validate --config "$V2_DIR/units-$1.json" >"$V2_DIR/units-$1.out" 2>&1; then
      fail "validate must refuse units-$1.json"
    fi
    assert_contains "$V2_DIR/units-$1.out" "- $3"
    test "$(grep -c '^- ' "$V2_DIR/units-$1.out")" = 1 || fail "expected one error for units-$1.json: $(cat "$V2_DIR/units-$1.out")"
  }
  for key in list command concurrency inputs discovered ignored whole_tree; do
    refuses_units "no-$key" "delete c.stages.unit.units.$key" "stages.unit.units.$key: is required"
  done
  refuses_units commands 'c.stages.unit.commands = ["true"]' 'stages.unit.commands: is not allowed here'
  refuses_units helpers 'c.stages.unit.helpers = { node: [{ script: "test" }] }' 'stages.unit.helpers: is not allowed here'
  refuses_units concurrency-0 'c.stages.unit.units.concurrency = 0' 'stages.unit.units.concurrency: must be >= 1'
  # units.inputs sets at least one of file, v8_coverage and recorder, at most
  # one of file and v8_coverage, and recorder only as true.
  accepts_units inputs-recorder 'c.stages.unit.units.inputs = { recorder: true }'
  accepts_units inputs-recorder-file 'c.stages.unit.units.inputs = { recorder: true, file: "inputs.json" }'
  accepts_units inputs-recorder-v8 'c.stages.unit.units.inputs = { recorder: true, v8_coverage: "v8" }'
  accepts_units inputs-v8 'c.stages.unit.units.inputs = { v8_coverage: "v8" }'
  sources='stages.unit.units.inputs: inputs sets file, v8_coverage or recorder, and not both file and v8_coverage'
  refuses_units inputs-both 'c.stages.unit.units.inputs.v8_coverage = "v8"' "$sources"
  refuses_units inputs-both-recorder 'c.stages.unit.units.inputs = { recorder: true, file: "i.json", v8_coverage: "v8" }' \
    "$sources"
  refuses_units inputs-none 'c.stages.unit.units.inputs = {}' 'stages.unit.units.inputs: must NOT have fewer than 1 properties'
  refuses_units inputs-recorder-false 'c.stages.unit.units.inputs = { recorder: false, file: "inputs.json" }' \
    'stages.unit.units.inputs.recorder: must be equal to constant'
  refuses_units inputs-recorder-text 'c.stages.unit.units.inputs = { recorder: "true" }' \
    'stages.unit.units.inputs.recorder: must be equal to constant'
  refuses_units junit-list 'c.stages.unit.reports.junit = ["junit.xml"]' 'stages.unit.reports.junit: must be string'
  refuses_units coverage-list 'c.stages.unit.reports.coverage = ["coverage.lcov"]' 'stages.unit.reports.coverage: must be string'
  # A unit's report and inputs paths stay inside CI_CD_UNIT_DIR: no absolute path, and no . or .. segment.
  inside='must be a relative path inside CI_CD_UNIT_DIR, with no . or .. segment'
  refuses_units junit-up 'c.stages.unit.reports.junit = "../junit.xml"' "stages.unit.reports.junit: $inside"
  refuses_units junit-absolute 'c.stages.unit.reports.junit = "/tmp/junit.xml"' "stages.unit.reports.junit: $inside"
  refuses_units coverage-up 'c.stages.unit.reports.coverage = "out/../../coverage.lcov"' "stages.unit.reports.coverage: $inside"
  refuses_units coverage-absolute 'c.stages.unit.reports.coverage = "/tmp/coverage.lcov"' "stages.unit.reports.coverage: $inside"
  refuses_units inputs-file-up 'c.stages.unit.units.inputs.file = ".."' "stages.unit.units.inputs.file: $inside"
  refuses_units inputs-v8-absolute 'c.stages.unit.units.inputs = { v8_coverage: "/tmp/v8" }' \
    "stages.unit.units.inputs.v8_coverage: $inside"
  # The run removes the V8 coverage directory after it has read it, so that
  # directory is never CI_CD_UNIT_DIR itself, a report, or a directory above one.
  n=0
  for v8 in . ./ a/. ./v8; do
    n=$((n + 1))
    refuses_units "inputs-v8-dot-$n" "c.stages.unit.units.inputs = { v8_coverage: \"$v8\" }" \
      "stages.unit.units.inputs.v8_coverage: $inside"
  done
  holds='because the run removes the directory after it has read it'
  refuses_units inputs-v8-junit 'c.stages.unit.units.inputs = { v8_coverage: "junit.xml" }' \
    "stages.unit.units.inputs.v8_coverage: must not be or hold reports.junit, $holds"
  refuses_units inputs-v8-coverage 'c.stages.unit.units.inputs = { v8_coverage: "coverage.lcov/" }' \
    "stages.unit.units.inputs.v8_coverage: must not be or hold reports.coverage, $holds"
  refuses_units inputs-v8-above-junit \
    'c.stages.unit.reports.junit = "out//junit.xml"; c.stages.unit.units.inputs = { v8_coverage: "out" }' \
    "stages.unit.units.inputs.v8_coverage: must not be or hold reports.junit, $holds"
  # Each report is a file of its own: junit and coverage never name the same path.
  refuses_units reports-shared 'c.stages.unit.reports.junit = "out//r.lcov"; c.stages.unit.reports.coverage = "out/r.lcov"' \
    'stages.unit.reports: junit and coverage must not name the same file: out/r.lcov'
  refuses_units reports-shared-list \
    'c.stages.integration.reports.junit = ["out/a.xml", "out/b.info"]; c.stages.integration.reports.coverage = ["out/./b.info"]' \
    'stages.integration.reports: junit and coverage must not name the same file: out/./b.info'
  # A pathspec of discovered or ignored stays inside the directory of .ci-cd.json:
  # no pathspec magic, no absolute path and no .. segment.
  pathspec='must be a glob inside the directory of .ci-cd.json, with no leading : or /, and no .. segment'
  refuses_units discovered-magic 'c.stages.unit.units.discovered = [":(nosuchmagic)tests/**"]' \
    "stages.unit.units.discovered[0]: $pathspec"
  refuses_units discovered-top 'c.stages.unit.units.discovered = [":/**/*.sh"]' "stages.unit.units.discovered[0]: $pathspec"
  refuses_units discovered-up 'c.stages.unit.units.discovered = ["../shared/*.js"]' \
    "stages.unit.units.discovered[0]: $pathspec"
  refuses_units ignored-absolute 'c.stages.unit.units.ignored = ["/tmp/*"]' "stages.unit.units.ignored[0]: $pathspec"
  refuses_units ignored-up 'c.stages.unit.units.ignored = ["docs/../../x"]' "stages.unit.units.ignored[0]: $pathspec"
  # A name that only starts with two dots is inside the directory.
  accepts_units dots 'c.stages.unit.reports.junit = "out/..junit.xml"'

  # promotion queue: the queue lands the repo's changes (v1 and v2).
  printf '{ "version": 1, "project": { "name": "queue" }, "promotion": "queue", "actions": {} }\n' >"$V2_DIR/queue-v1.json"
  "$ROOT/bin/ci" validate --config "$V2_DIR/queue-v1.json"
  node -e '
    const fs = require("node:fs");
    const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    fs.writeFileSync(process.argv[2], JSON.stringify({ ...config, promotion: "queue" }));
  ' "$ROOT/tests/fixtures/gate-v2-valid/.ci-cd.json" "$V2_DIR/queue-v2.json"
  "$ROOT/bin/ci" validate --config "$V2_DIR/queue-v2.json"

  # The quarantine list has its own schema.
  quarantine_errors() {
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const { validateQuarantine } = await import(process.argv[1]);
      for (const line of await validateQuarantine(JSON.parse(readFileSync(process.argv[2], "utf8")))) console.log(line);
    ' "$ROOT/lib/schemas.mjs" "$ROOT/tests/fixtures/quarantine/$1.json"
  }
  quarantine_errors valid >"$V2_DIR/quarantine-valid.out"
  test ! -s "$V2_DIR/quarantine-valid.out" || fail "a valid quarantine list has no errors: $(cat "$V2_DIR/quarantine-valid.out")"
  quarantine_errors no-bug >"$V2_DIR/quarantine-no-bug.out"
  assert_contains "$V2_DIR/quarantine-no-bug.out" "tests[0].bug: is required"
  quarantine_errors blank-bug >"$V2_DIR/quarantine-blank-bug.out"
  assert_contains "$V2_DIR/quarantine-blank-bug.out" "tests[0].bug: must not be blank"
) || exit 1

printf 'test: without node_modules, version 1 runs and version 2 names npm ci\n'
(
  # A copy of ci-cd with no node_modules, outside this checkout: node looks for
  # a package in every parent directory, and one of this checkout's may hold it.
  NM_DIR="$TMP_ROOT/no-node-modules"
  mkdir -p "$NM_DIR/ci-cd"
  cp -R "$ROOT/bin" "$ROOT/lib" "$ROOT/schema" "$ROOT/package.json" "$NM_DIR/ci-cd/"
  COPY=$(CDPATH= cd -- "$NM_DIR/ci-cd" && pwd -P)
  copy_ci() {
    fixture=$1
    shift
    "$COPY/bin/ci" "$@" --working-directory "$ROOT/tests/fixtures/$fixture"
  }
  set +e
  copy_ci gate-promotion-pre-push validate >"$NM_DIR/v1-validate.out" 2>&1
  v1_validate=$?
  copy_ci gate-promotion-pre-push gate --target local --platform linux/amd64 >"$NM_DIR/v1-gate.out" 2>&1
  v1_gate=$?
  copy_ci gate-v2-valid validate >"$NM_DIR/v2-validate.out" 2>&1
  v2_validate=$?
  # The run fails before it writes a gate result, and leaves none of an earlier run.
  mkdir -p "$NM_DIR/artifacts/gate"
  printf '{}\n' >"$NM_DIR/artifacts/gate/gate.json"
  env CI_ARTIFACTS_DIR="$NM_DIR/artifacts" "$COPY/bin/ci" gate --working-directory "$ROOT/tests/fixtures/gate-v2-valid" \
    >"$NM_DIR/v2-gate.out" 2>&1
  v2_gate=$?
  set -e
  test ! -e "$NM_DIR/artifacts/gate/gate.json" || fail "v2 gate without node_modules must leave no earlier gate.json"

  hint="ci-cd: v2 needs its npm dependencies: npm ci --prefix $COPY"
  test "$v1_validate" -eq 0 || fail "v1 validate needs no node_modules: $(cat "$NM_DIR/v1-validate.out")"
  test "$v1_gate" -eq 0 || fail "v1 gate needs no node_modules: $(cat "$NM_DIR/v1-gate.out")"
  assert_contains "$NM_DIR/v1-gate.out" "gate-ran-test"
  test "$v2_validate" -eq 1 || fail "v2 validate without node_modules must exit 1, got $v2_validate"
  test "$(cat "$NM_DIR/v2-validate.out")" = "$hint" || fail "expected only '$hint', got: $(cat "$NM_DIR/v2-validate.out")"
  test "$v2_gate" -eq 1 || fail "v2 gate without node_modules must exit 1, got $v2_gate"
  test "$(grep -cF 'npm ci --prefix' "$NM_DIR/v2-gate.out")" = 1 || fail "expected one npm ci line"
  assert_contains "$NM_DIR/v2-gate.out" "$hint"
) || exit 1

printf 'test: gate runs the declared subset of {lint,typecheck,test}\n'
run_ci gate-test-only gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-test-only.out
assert_contains /tmp/ci-cd-gate-test-only.out "gate actions: test"
assert_contains /tmp/ci-cd-gate-test-only.out "gate-ran-test"
assert_contains /tmp/ci-cd-gate-test-only.out "gate passed"

run_ci gate-lint-and-test gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-both.out
assert_contains /tmp/ci-cd-gate-both.out "gate actions: lint, test"
assert_contains /tmp/ci-cd-gate-both.out "gate-ran-lint"
assert_contains /tmp/ci-cd-gate-both.out "gate-ran-test"
if grep -F "gate-ran-format" /tmp/ci-cd-gate-both.out >/dev/null; then
  fail "gate must not run the format action (it mutates)"
fi
if grep -F "gate-ran-build" /tmp/ci-cd-gate-both.out >/dev/null; then
  fail "gate must not run the build action (wrong stage for pre-push)"
fi

run_ci gate-empty-actions gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-empty.out
assert_contains /tmp/ci-cd-gate-empty.out "no gate actions declared"

# Gap-1 guard: a repo with package.json but no declared actions must not have
# the auto-detected node:npm profile's lint/test leak into the gate.
run_ci gate-detected-not-declared gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-detected.out 2>&1
assert_contains /tmp/ci-cd-gate-detected.out "no gate actions declared"
if grep -F "gate-detected-test-should-not-run" /tmp/ci-cd-gate-detected.out >/dev/null; then
  fail "gate must not run a detected-but-undeclared action"
fi
if grep -E "Missing script|npm run|action=lint|action=test" /tmp/ci-cd-gate-detected.out >/dev/null; then
  fail "gate must not resolve detected toolchain actions"
fi

# A declared gate action that fails makes the gate fail with its exit code.
if run_ci gate-failing gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-failing.out 2>&1; then
  fail "gate must fail when a declared action fails"
fi
assert_contains /tmp/ci-cd-gate-failing.out "gate-ran-lint"
assert_contains /tmp/ci-cd-gate-failing.out "gate failed on 'test'"
# The fixture is not a git checkout (GIT_CEILING_DIRECTORIES), so the gate has no place for a record.
assert_contains /tmp/ci-cd-gate-failing.out "ci-cd: gate wrote no record: "

printf 'test: gate steps run without the hook GIT_DIR (linked-worktree push)\n'
(
  HOOK_DIR="$TMP_ROOT/hook-env"
  mkdir -p "$HOOK_DIR/step-tmp"
  # The step's temp repo goes under TMP_ROOT, so the exit trap removes it.
  export CI_FIXTURE_TMP="$HOOK_DIR/step-tmp"
  git init -q --bare "$HOOK_DIR/remote.git"
  git init -q -b main "$HOOK_DIR/main"
  cat >"$HOOK_DIR/main/.ci-cd.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "hook-env" },
  "targets": { "local": {} },
  "platforms": ["linux/amd64"],
  "actions": {
    "test": {
      "commands": [
        "d=$(mktemp -d \"$CI_FIXTURE_TMP/step.XXXXXX\") && cd \"$d\" && git init -q && echo x >x && git add x && git -c user.name=t -c user.email=t@t commit -qm fixture && echo gate-step-git-done"
      ],
      "env": { "GIT_DIR": "action-git-dir", "GIT_WORK_TREE": "action-wt", "GIT_INDEX_FILE": "action-index" }
    }
  }
}
EOF
  git -C "$HOOK_DIR/main" add .ci-cd.json
  git -C "$HOOK_DIR/main" -c user.name=t -c user.email=t@t commit -qm init
  git -C "$HOOK_DIR/main" remote add origin "$HOOK_DIR/remote.git"
  git -C "$HOOK_DIR/main" worktree add -q -b wt "$HOOK_DIR/wt"
  printf '#!/bin/sh\nexec "%s/bin/ci" gate --target local --platform linux/amd64\n' "$ROOT" \
    >"$HOOK_DIR/main/.git/hooks/pre-push"
  chmod +x "$HOOK_DIR/main/.git/hooks/pre-push"
  head_before=$(git -C "$HOOK_DIR/wt" rev-parse HEAD)
  index_before=$(git -C "$HOOK_DIR/wt" ls-files --stage)
  git -C "$HOOK_DIR/wt" push -q origin wt >/tmp/ci-cd-hook-env.out 2>&1 ||
    fail "push from the linked worktree must pass the gate"
  assert_contains /tmp/ci-cd-hook-env.out "gate-step-git-done"
  test "$(git -C "$HOOK_DIR/wt" rev-parse HEAD)" = "$head_before" ||
    fail "a gate step moved the pushing worktree's HEAD"
  test "$(git -C "$HOOK_DIR/wt" ls-files --stage)" = "$index_before" ||
    fail "a gate step rewrote the pushing worktree's index"
) || exit 1

printf 'test: gate steps strip each git variable independently\n'
# Every step of `ci run` and `ci gate` fails if GIT_DIR, GIT_WORK_TREE or
# GIT_INDEX_FILE reaches it, whether the caller or the action env sets it.
(
  STRIP_DIR="$TMP_ROOT/strip-git-vars"
  mkdir -p "$STRIP_DIR"
  probe='for v in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; do if env | grep -q \"^$v=\"; then echo leaked-$v >&2; exit 17; fi; done; echo vars-absent'
  write_config() {
    cat >|"$STRIP_DIR/.ci-cd.json" <<EOF
{
  "version": 1,
  "project": { "name": "strip-git-vars" },
  "targets": { "local": {} },
  "platforms": ["linux/amd64"],
  "actions": {
    "test": { "commands": ["$probe", "$probe"], "env": { $1 } },
    "lint": { "commands": ["$probe"] }
  }
}
EOF
  }
  check() {
    label=$1 mode=$2 expected=$3
    out="$STRIP_DIR/out"
    if [ "$mode" = run ]; then
      set -- run test
    else
      set -- gate
    fi
    "$ROOT/bin/ci" "$@" --working-directory "$STRIP_DIR" --target local --platform linux/amd64 >|"$out" 2>&1 ||
      fail "$label: a step saw a git variable: $(cat "$out")"
    count=$(grep -c '^vars-absent$' "$out" || true)
    test "$count" = "$expected" || fail "$label: $count of $expected steps ran clean"
  }
  for mode in run gate; do
    if [ "$mode" = run ]; then expected=2; else expected=3; fi
    write_config ''
    check "$mode empty" "$mode" "$expected"
    for name in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; do
      (export "$name=bad-path" && check "$mode caller $name" "$mode" "$expected") || exit 1
      write_config "\"$name\": \"bad-path\""
      check "$mode action $name" "$mode" "$expected"
    done
    write_config '"GIT_DIR": "a", "GIT_WORK_TREE": "b", "GIT_INDEX_FILE": "c"'
    (export GIT_DIR=a GIT_WORK_TREE=b GIT_INDEX_FILE=c && check "$mode caller and action all" "$mode" "$expected") || exit 1
  done
) || exit 1

printf 'test: check runs the gate steps on one commit in a throwaway worktree\n'
(
  CHECK_DIR="$TMP_ROOT/check"
  # ci check makes its worktrees here, so a leftover shows.
  CHECK_TMP="$CHECK_DIR/tmp"
  mkdir -p "$CHECK_TMP"
  "$ROOT/bin/ci" help >"$CHECK_DIR/help.out"
  assert_contains "$CHECK_DIR/help.out" "bin/ci check <commit>"
  if "$ROOT/bin/ci" check >"$CHECK_DIR/no-commit.out" 2>&1; then
    fail "check without a commit must fail"
  fi
  assert_contains "$CHECK_DIR/no-commit.out" "Command 'check' requires a commit."
  # check refuses an absolute --config, and any other: only the commit's own config counts.
  for config in "$ROOT/tests/fixtures/gate-lint-and-test/.ci-cd.json" ../../outside.json .ci-cd.json; do
    if TMPDIR="$CHECK_TMP" "$ROOT/bin/ci" check HEAD --config "$config" --working-directory "$ROOT" \
      >|"$CHECK_DIR/config.out" 2>&1; then
      fail "check must refuse --config $config"
    fi
    assert_contains "$CHECK_DIR/config.out" "Command 'check' reads the commit's own .ci-cd.json; it takes no --config."
  done
  test -z "$(ls -A "$CHECK_TMP")" || fail "a refused --config must add no worktree"

  # Makes the repo $1 with $2 as its committed .ci-cd.json.
  check_repo() {
    git init -q -b main "$CHECK_DIR/$1"
    cp "$2" "$CHECK_DIR/$1/.ci-cd.json"
    git -C "$CHECK_DIR/$1" add .ci-cd.json
    git -C "$CHECK_DIR/$1" -c user.name=t -c user.email=t@t commit -qm init
  }
  # Runs `ci check $2 [args]` in the repo $1; sets CHECK_CODE, output in $1.out.
  run_check() {
    repo=$1 commit=$2
    shift 2
    set +e
    TMPDIR="$CHECK_TMP" "$ROOT/bin/ci" check "$commit" --working-directory "$CHECK_DIR/$repo" "$@" \
      >"$CHECK_DIR/$repo.out" 2>&1
    CHECK_CODE=$?
    set -e
  }
  # The record and log paths of the repo $1's HEAD.
  check_paths() {
    head=$(git -C "$CHECK_DIR/$1" rev-parse HEAD)
    RECORD="$CHECK_DIR/$1/.git/ci-cd/checks/$head.json"
    LOG="$CHECK_DIR/$1/.git/ci-cd/checks/$head.log"
  }
  assert_no_worktree() {
    test "$(git -C "$CHECK_DIR/$1" worktree list | wc -l)" -eq 1 ||
      fail "$1: a worktree was left behind: $(git -C "$CHECK_DIR/$1" worktree list)"
    test -z "$(ls -A "$CHECK_TMP")" || fail "$1: a temp directory was left behind: $(ls -A "$CHECK_TMP")"
  }
  # The repo $1's check failed with a fail record whose steps are $2 (JSON).
  assert_check_fails() {
    test "$CHECK_CODE" -ne 0 || fail "$1: check must exit non-zero"
    check_paths "$1"
    assert_json "$RECORD" "r.verdict === 'fail' && JSON.stringify(r.steps) === '$2'"
    assert_no_worktree "$1"
  }
  gate='--target local --platform linux/amd64'

  check_repo pass "$ROOT/tests/fixtures/gate-lint-and-test/.ci-cd.json"
  run_check pass HEAD $gate
  test "$CHECK_CODE" -eq 0 || fail "check of a passing commit must exit 0: $(cat "$CHECK_DIR/pass.out")"
  check_paths pass
  tree=$(git -C "$CHECK_DIR/pass" rev-parse 'HEAD^{tree}')
  assert_json "$RECORD" "r.commit === '$head' && /^[0-9a-f]{40}$/.test(r.commit) && r.tree === '$tree'"
  assert_json "$RECORD" "r.verdict === 'pass' && JSON.stringify(r.steps) === '[\"lint\",\"test\"]'"
  assert_json "$RECORD" "r.started === new Date(r.started).toISOString() && r.finished >= r.started"
  assert_json "$RECORD" "r.by === 'check' && r.exit_code === null && r.error === null && r.vulns === null"
  assert_contains "$LOG" "gate-ran-lint"
  assert_contains "$LOG" "gate-ran-test"
  assert_contains "$LOG" "gate passed"
  assert_contains "$CHECK_DIR/pass.out" "gate-ran-test"
  assert_no_worktree pass

  # A linked worktree of the clone writes to the clone's common git directory.
  git -C "$CHECK_DIR/pass" worktree add -q -b linked "$CHECK_DIR/pass-linked"
  git -C "$CHECK_DIR/pass-linked" -c user.name=t -c user.email=t@t commit -q --allow-empty -m linked
  run_check pass-linked HEAD $gate
  test "$CHECK_CODE" -eq 0 || fail "check from a linked worktree must pass: $(cat "$CHECK_DIR/pass-linked.out")"
  linked_head=$(git -C "$CHECK_DIR/pass-linked" rev-parse HEAD)
  assert_json "$CHECK_DIR/pass/.git/ci-cd/checks/$linked_head.json" "r.verdict === 'pass'"
  git -C "$CHECK_DIR/pass" worktree remove "$CHECK_DIR/pass-linked"

  check_repo failing "$ROOT/tests/fixtures/gate-failing/.ci-cd.json"
  run_check failing HEAD $gate
  assert_check_fails failing '["lint","test"]'
  assert_json "$RECORD" "r.by === 'check' && typeof r.exit_code === 'number' && r.exit_code !== 0 && r.error === null"
  assert_contains "$LOG" "gate-ran-lint"
  assert_contains "$LOG" "gate failed on 'test'"

  # A check of a commit that declares vulns carries the scan's report.
  check_repo vulns "$ROOT/tests/fixtures/gate-vulns-failing/.ci-cd.json"
  cp "$ROOT/tests/fixtures/gate-vulns-failing/osv-output.json" "$CHECK_DIR/vulns/"
  git -C "$CHECK_DIR/vulns" add osv-output.json
  git -C "$CHECK_DIR/vulns" -c user.name=t -c user.email=t@t commit -qm findings
  (
    export PATH="$ROOT/tests/fixtures/osv-tools/bin:$PATH" XDG_CACHE_HOME="$CHECK_DIR/cache"
    run_check vulns HEAD $gate
    assert_check_fails vulns '["vulns"]'
    assert_json "$RECORD" "r.exit_code === 1 && r.error === null && r.vulns.schema === 'ci-cd-vulns/v1' && r.vulns.findings.some((f) => f.blocking)"
  ) || exit 1

  # An untracked file that fails lint in the checkout does not reach the check.
  cat >"$CHECK_DIR/dirty.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "check-dirty" },
  "targets": { "local": {} },
  "platforms": ["linux/amd64"],
  "actions": { "lint": { "commands": ["test ! -e lint-fails"] } }
}
EOF
  check_repo dirty "$CHECK_DIR/dirty.json"
  : >"$CHECK_DIR/dirty/lint-fails"
  if "$ROOT/bin/ci" gate --working-directory "$CHECK_DIR/dirty" $gate >"$CHECK_DIR/dirty-gate.out" 2>&1; then
    fail "the dirty file must fail lint in the checkout"
  fi
  run_check dirty HEAD $gate
  test "$CHECK_CODE" -eq 0 || fail "an uncommitted file must not change the verdict: $(cat "$CHECK_DIR/dirty.out")"
  check_paths dirty
  assert_json "$RECORD" "r.verdict === 'pass'"
  assert_no_worktree dirty

  run_check pass 0123456789abcdef0123456789abcdef01234567 $gate
  test "$CHECK_CODE" -ne 0 || fail "check of an unknown commit must fail"
  assert_contains "$CHECK_DIR/pass.out" "check: not a commit: 0123456789abcdef0123456789abcdef01234567"
  test ! -e "$CHECK_DIR/pass/.git/ci-cd/checks/0123456789abcdef0123456789abcdef01234567.json" ||
    fail "an unknown commit must leave no record"
  assert_no_worktree pass

  check_repo missing-tool "$ROOT/tests/fixtures/missing-tool/.ci-cd.json"
  run_check missing-tool HEAD
  assert_check_fails missing-tool '["test"]'
  assert_contains "$LOG" "requires missing tool"

  printf '{ "version": 1,\n' >"$CHECK_DIR/malformed.json"
  check_repo malformed "$CHECK_DIR/malformed.json"
  run_check malformed HEAD $gate
  assert_check_fails malformed '[]'
  assert_json "$RECORD" "/Malformed JSON/.test(r.error) && r.exit_code === 1"
  assert_contains "$LOG" "Malformed JSON"

  printf '{ "version": 2, "project": { "name": "check-invalid" }, "actions": {} }\n' >"$CHECK_DIR/invalid.json"
  check_repo invalid "$CHECK_DIR/invalid.json"
  run_check invalid HEAD
  assert_check_fails invalid '[]'
  assert_contains "$LOG" "Config validation failed"

  cat >"$CHECK_DIR/crash.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "check-crash" },
  "actions": { "test": { "commands": ["kill -KILL $$"] } }
}
EOF
  check_repo crash "$CHECK_DIR/crash.json"
  run_check crash HEAD
  assert_check_fails crash '["test"]'
  assert_json "$RECORD" "r.exit_code === 1 && r.error === null"


  # an interrupted check stops its step, removes the worktree and writes no record
  cat >"$CHECK_DIR/slow.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "check-slow" },
  "actions": { "test": { "commands": ["echo step-started; sleep 30.4242 & echo step-pid=$!; wait"] } }
}
EOF
  check_repo slow "$CHECK_DIR/slow.json"
  TMPDIR="$CHECK_TMP" "$ROOT/bin/ci" check HEAD --working-directory "$CHECK_DIR/slow" >"$CHECK_DIR/slow.out" 2>&1 &
  ci_pid=$!
  tries=0
  until grep -q step-pid= "$CHECK_DIR/slow.out"; do
    tries=$((tries + 1))
    test "$tries" -lt 100 || fail "the slow step did not start: $(cat "$CHECK_DIR/slow.out")"
    sleep 0.1
  done
  kill -TERM "$ci_pid"
  set +e
  wait "$ci_pid"
  slow_code=$?
  set -e
  test "$slow_code" -eq 143 || fail "an interrupted check must exit 143, got $slow_code: $(cat "$CHECK_DIR/slow.out")"
  # The step's own sleep, by the PID that it printed: another suite's sleeps are not this test's.
  if step_running "$CHECK_DIR/slow.out"; then
    fail "the interrupted check left its step running"
  fi
  check_paths slow
  test ! -e "$RECORD" || fail "an interrupted check must write no record"
  assert_no_worktree slow

  # a step that backgrounds a long process does not delay ci check
  cat >"$CHECK_DIR/background.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "check-background" },
  "actions": { "test": { "commands": ["sleep 6.4242 & echo step-pid=$!; echo step-done"] } }
}
EOF
  check_repo background "$CHECK_DIR/background.json"
  started=$(date +%s)
  run_check background HEAD
  elapsed=$(($(date +%s) - started))
  stop_step "$CHECK_DIR/background.out"
  test "$CHECK_CODE" -eq 0 || fail "the background step must pass: $(cat "$CHECK_DIR/background.out")"
  test "$elapsed" -lt 4 || fail "a background process must not delay the check: took ${elapsed}s"
  check_paths background
  assert_contains "$LOG" "step-done"
  assert_json "$RECORD" "r.verdict === 'pass'"
  assert_no_worktree background

  # a check that leaves a read-only directory still writes its record
  cat >"$CHECK_DIR/readonly.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "check-readonly" },
  "actions": { "test": { "commands": ["mkdir -p ro/sub && touch ro/sub/f && chmod 555 ro/sub"] } }
}
EOF
  check_repo readonly "$CHECK_DIR/readonly.json"
  run_check readonly HEAD
  # The worktree cannot be removed; make it writable again, then remove it.
  chmod -R u+w "$CHECK_TMP"
  rm -rf "${CHECK_TMP:?}"/*
  git -C "$CHECK_DIR/readonly" worktree prune
  test "$CHECK_CODE" -eq 0 || fail "a passing check must exit 0 when its worktree cannot be removed: $(cat "$CHECK_DIR/readonly.out")"
  check_paths readonly
  assert_json "$RECORD" "r.verdict === 'pass'"
  assert_contains "$CHECK_DIR/readonly.out" "ci-cd: warning: could not remove the check worktree"
  assert_no_worktree readonly
) || exit 1

printf 'test: gate leaves a record when it fails\n'
(
  GATE_DIR="$TMP_ROOT/gate-record"
  mkdir -p "$GATE_DIR/cache/ci-cd/osv"
  # A fresh stamp, so the gate's scan and `ci vulns` both run --offline.
  touch "$GATE_DIR/cache/ci-cd/osv/last-download"
  OSV_BIN="$ROOT/tests/fixtures/osv-tools/bin"
  # Makes the repo $1 with $2 as its committed .ci-cd.json and the files $3...
  # beside it; RECORD and LOG are the record and log paths of its HEAD.
  gate_repo() {
    repo="$GATE_DIR/$1"
    config=$2
    shift 2
    git init -q -b main "$repo"
    cp "$config" "$repo/.ci-cd.json"
    for file in "$@"; do cp "$file" "$repo/"; done
    git -C "$repo" add -A
    git -C "$repo" -c user.name=t -c user.email=t@t commit -qm init
    head=$(git -C "$repo" rev-parse HEAD)
    CHECKS="$repo/.git/ci-cd/checks"
    RECORD="$CHECKS/$head.json"
    LOG="$CHECKS/$head.log"
  }
  # Runs `ci gate` in the repo $1 with the env assignments $2...; sets
  # GATE_CODE, output in $1.out.
  run_gate() {
    repo=$1
    shift
    set +e
    env XDG_CACHE_HOME="$GATE_DIR/cache" "$@" "$ROOT/bin/ci" gate --working-directory "$GATE_DIR/$repo" \
      >|"$GATE_DIR/$repo.out" 2>&1
    GATE_CODE=$?
    set -e
  }
  assert_no_tmp() {
    if ls -A "$CHECKS" | grep -q '\.tmp$'; then
      fail "a temporary file was left in $CHECKS: $(ls -A "$CHECKS")"
    fi
  }

  # A failing action: the record names it last, with its exit code.
  gate_repo failing "$ROOT/tests/fixtures/gate-failing/.ci-cd.json"
  run_gate failing
  test "$GATE_CODE" -ne 0 || fail "a failing gate must exit non-zero"
  assert_json "$RECORD" "r.by === 'gate' && r.verdict === 'fail' && r.commit === '$head' && /^[0-9a-f]{40}$/.test(r.tree)"
  assert_json "$RECORD" "JSON.stringify(r.steps) === '[\"lint\",\"test\"]' && typeof r.exit_code === 'number' && r.exit_code === $GATE_CODE"
  assert_json "$RECORD" "r.error === null && r.vulns === null && r.started === new Date(r.started).toISOString() && r.finished >= r.started"
  assert_contains "$LOG" "gate failed on 'test'"
  assert_contains "$LOG" "gate-ran-lint"
  assert_contains "$GATE_DIR/failing.out" "ci-cd: gate fail: "
  assert_no_tmp
  # Reports and gate.json are version 2's: a version 1 gate writes neither.
  test ! -e "$GATE_DIR/failing/.git/ci-cd/gate" || fail "a version 1 gate must write no reports directory"
  assert_not_contains 'ci-cd: stage |gate.json' "$GATE_DIR/failing.out"
  # A failing step that exits 3, so a test can tell the step's exit code from
  # the 1 of a gate that failed by itself.
  cat >"$GATE_DIR/exit3.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "gate-exit3" },
  "actions": { "lint": { "commands": ["echo gate-ran-lint"] }, "test": { "commands": ["exit 3"] } }
}
EOF

  # A passing gate writes nothing, not even the checks directory.
  gate_repo passing "$ROOT/tests/fixtures/gate-lint-and-test/.ci-cd.json"
  run_gate passing
  test "$GATE_CODE" -eq 0 || fail "a passing gate must exit 0: $(cat "$GATE_DIR/passing.out")"
  test ! -e "$CHECKS" || fail "a passing gate must write nothing: $(ls -A "$CHECKS")"

  # gate still exits 0 when the checks directory cannot be made (a file holds
  # the name .git/ci-cd), and a failing gate keeps its step's exit code.
  : >"$GATE_DIR/passing/.git/ci-cd"
  run_gate passing
  test "$GATE_CODE" -eq 0 || fail "a passing gate must exit 0 without a checks directory: $(cat "$GATE_DIR/passing.out")"
  assert_not_contains '^[[:space:]]+at ' "$GATE_DIR/passing.out"
  gate_repo nodir "$GATE_DIR/exit3.json"
  : >"$GATE_DIR/nodir/.git/ci-cd"
  run_gate nodir
  test "$GATE_CODE" -eq 3 || fail "the gate must exit 3, got $GATE_CODE: $(cat "$GATE_DIR/nodir.out")"
  assert_contains "$GATE_DIR/nodir.out" "gate-ran-lint"
  assert_contains "$GATE_DIR/nodir.out" "ci-cd: gate wrote no record: "
  assert_not_contains '^[[:space:]]+at ' "$GATE_DIR/nodir.out"

  # A push names the pushed commit, not HEAD.
  gate_repo pushed "$ROOT/tests/fixtures/gate-failing/.ci-cd.json"
  pushed=$head
  git -C "$GATE_DIR/pushed" -c user.name=t -c user.email=t@t commit -q --allow-empty -m second
  run_gate pushed PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature PRE_COMMIT_TO_REF="$pushed"
  test "$GATE_CODE" -ne 0 || fail "the pushed commit's gate must fail"
  assert_json "$RECORD" "r.by === 'gate' && r.commit === '$pushed'"
  test ! -e "$CHECKS/$(git -C "$GATE_DIR/pushed" rev-parse HEAD).json" || fail "the record must be the pushed commit's, not HEAD's"
  # A push without PRE_COMMIT_TO_REF names no commit, so there is no record.
  rm "$RECORD" "$LOG"
  run_gate pushed PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature
  test "$GATE_CODE" -ne 0 || fail "the gate must still run and fail"
  assert_contains "$GATE_DIR/pushed.out" "ci-cd: gate wrote no record: "
  test -z "$(ls -A "$CHECKS")" || fail "a gate without a commit must write nothing: $(ls -A "$CHECKS")"

  # ci-cd threw: `error` holds the message.
  gate_repo missing-tool "$ROOT/tests/fixtures/missing-tool/.ci-cd.json"
  run_gate missing-tool
  test "$GATE_CODE" -eq 1 || fail "a missing tool must exit 1, got $GATE_CODE"
  assert_json "$RECORD" "r.by === 'gate' && r.verdict === 'fail' && /requires missing tool/.test(r.error) && r.exit_code === 1 && r.vulns === null"

  # The vulns step: the record carries the scan's report, as `ci vulns --json` writes it.
  gate_repo vulns "$ROOT/tests/fixtures/gate-vulns-failing/.ci-cd.json" \
    "$ROOT/tests/fixtures/gate-vulns-failing/osv-output.json"
  run_gate vulns PATH="$OSV_BIN:$PATH"
  test "$GATE_CODE" -eq 1 || fail "a blocking finding must exit 1, got $GATE_CODE"
  assert_json "$RECORD" "r.steps[r.steps.length - 1] === 'vulns' && r.exit_code === 1 && r.error === null"
  assert_json "$RECORD" "r.vulns.schema === 'ci-cd-vulns/v1' && r.vulns.findings.some((f) => f.blocking === true && f.status === 'new')"
  env PATH="$OSV_BIN:$PATH" XDG_CACHE_HOME="$GATE_DIR/cache" "$ROOT/bin/ci" vulns \
    --working-directory "$GATE_DIR/vulns" --json "$GATE_DIR/vulns.json" >/dev/null 2>&1 || true
  node -e '
    const read = (path) => JSON.parse(require("node:fs").readFileSync(path, "utf8"));
    const fromGate = read(process.argv[1]).vulns;
    const fromVulns = read(process.argv[2]);
    delete fromGate.scanned_at;
    delete fromVulns.scanned_at;
    if (JSON.stringify(fromGate) !== JSON.stringify(fromVulns)) process.exit(1);
  ' "$RECORD" "$GATE_DIR/vulns.json" || fail "the gate's vulns report must be the one ci vulns --json writes"
  # Without osv-scanner the step throws: `error` is set, and so is the report's.
  run_gate vulns PATH=/usr/bin:/bin
  test "$GATE_CODE" -eq 1 || fail "a missing osv-scanner must exit 1, got $GATE_CODE"
  assert_json "$RECORD" "r.error.includes('osv-scanner is not on PATH') && r.exit_code === 1"
  assert_json "$RECORD" "r.vulns.status === 'error' && r.vulns.error === r.error"

  # A record that ci check wrote stays, with its log; a gate record and a file
  # that is not a JSON object are replaced.
  gate_repo stays "$ROOT/tests/fixtures/gate-failing/.ci-cd.json"
  mkdir -p "$CHECKS"
  for record in \
    "{ \"commit\": \"$head\", \"by\": \"check\", \"verdict\": \"fail\" }" \
    "{ \"commit\": \"$head\", \"verdict\": \"pass\" }"; do
    printf '%s\n' "$record" >|"$RECORD"
    printf 'the check log\n' >|"$LOG"
    run_gate stays
    test "$GATE_CODE" -ne 0 || fail "the gate must still fail"
    test "$(cat "$RECORD")" = "$record" || fail "the gate replaced a check record: $(cat "$RECORD")"
    test "$(cat "$LOG")" = 'the check log' || fail "the gate replaced the check record's log"
    assert_contains "$GATE_DIR/stays.out" "ci-cd: gate failed; the check record of $head stays (ci check wrote it): "
    assert_no_tmp
  done
  # A record whose `by` is set and is not `check` is not ci check's: replaced.
  for by in '"gate"' '"foo"' 'null' '5' '""'; do
    printf '{ "commit": "%s", "by": %s, "verdict": "fail", "old": true }\n' "$head" "$by" >|"$RECORD"
    run_gate stays
    assert_json "$RECORD" "r.by === 'gate' && !('old' in r) && r.steps.length === 2"
    assert_not_contains 'the check record of' "$GATE_DIR/stays.out"
  done
  # gate replaces a record file that is not a JSON object.
  for stored in 'not json' '' 'null' '[]' '"x"' '1'; do
    printf '%s\n' "$stored" >|"$RECORD"
    run_gate stays
    assert_json "$RECORD" "r.by === 'gate' && r.steps.length === 2"
    assert_not_contains 'the check record of' "$GATE_DIR/stays.out"
  done
  # gate keeps the step's exit code when the record cannot be written (a
  # read-only checks directory, a directory that holds the record's or the
  # log's name), and leaves no temporary file.
  gate_repo unwritable "$GATE_DIR/exit3.json"
  mkdir -p "$CHECKS"
  for broken in readonly record log; do
    # root ignores `chmod a-w`.
    if test "$broken" = readonly && test "$(id -u)" -eq 0; then continue; fi
    case $broken in
      readonly) chmod a-w "$CHECKS" ;;
      record) mkdir "$RECORD" ;;
      log) mkdir "$LOG" ;;
    esac
    run_gate unwritable
    chmod u+w "$CHECKS"
    test "$GATE_CODE" -eq 3 || fail "$broken: the gate must exit 3, got $GATE_CODE: $(cat "$GATE_DIR/unwritable.out")"
    assert_contains "$GATE_DIR/unwritable.out" "gate-ran-lint"
    assert_contains "$GATE_DIR/unwritable.out" "ci-cd: gate wrote no record: "
    assert_not_contains '^[[:space:]]+at ' "$GATE_DIR/unwritable.out"
    assert_no_tmp
    test ! -f "$RECORD" || fail "$broken: a gate that says it wrote no record wrote one"
    rm -rf "$RECORD" "$LOG"
  done

  # The log keeps at most 64 MiB, the head, then one line that says it was cut.
  # A log of a few MB is complete.
  for size in 68000000 3000000; do
    printf '{ "version": 1, "project": { "name": "gate-big" }, "actions": { "test": { "commands": ["yes | head -c %s; exit 3"] } } }\n' \
      "$size" >|"$GATE_DIR/big.json"
    gate_repo "big$size" "$GATE_DIR/big.json"
    run_gate "big$size"
    rm "$GATE_DIR/big$size.out"
    test "$GATE_CODE" -eq 3 || fail "big$size: the gate must exit 3, got $GATE_CODE"
    if test "$size" -gt 67108864; then
      test "$(tail -n 1 "$LOG")" = 'ci-cd: log truncated at 64 MiB' || fail "a cut log must end with the truncation line"
      test "$(wc -c <"$LOG")" -eq $((67108864 + 32)) || fail "a cut log must be 64 MiB and the line: $(wc -c <"$LOG")"
    else
      test "$(grep -c '^y$' "$LOG")" -eq $((size / 2)) || fail "a log of a few MB must be complete"
      assert_not_contains 'log truncated' "$LOG"
      assert_contains "$LOG" "gate failed on 'test'"
    fi
  done

  # An interrupted gate stops its step and writes no record.
  cat >"$GATE_DIR/slow.json" <<'EOF'
{
  "version": 1,
  "project": { "name": "gate-slow" },
  "actions": { "test": { "commands": ["echo step-started; sleep 30.4343 & echo step-pid=$!; wait"] } }
}
EOF
  gate_repo slow "$GATE_DIR/slow.json"
  "$ROOT/bin/ci" gate --working-directory "$GATE_DIR/slow" >"$GATE_DIR/slow.out" 2>&1 &
  gate_pid=$!
  tries=0
  until grep -q step-pid= "$GATE_DIR/slow.out"; do
    tries=$((tries + 1))
    test "$tries" -lt 100 || fail "the slow step did not start: $(cat "$GATE_DIR/slow.out")"
    sleep 0.1
  done
  kill -TERM "$gate_pid"
  set +e
  wait "$gate_pid"
  slow_code=$?
  set -e
  test "$slow_code" -eq 143 || fail "an interrupted gate must exit 143, got $slow_code: $(cat "$GATE_DIR/slow.out")"
  if step_running "$GATE_DIR/slow.out"; then
    fail "the interrupted gate left its step running"
  fi
  test ! -e "$CHECKS" || fail "an interrupted gate must write nothing: $(ls -A "$CHECKS")"

  # a gate killed with SIGKILL leaves no file, since its log stays in memory
  # until the record is written.
  # A new output file: the background job may truncate slow.out only after the
  # loop below has read the first run's step-started from it.
  "$ROOT/bin/ci" gate --working-directory "$GATE_DIR/slow" >"$GATE_DIR/killed.out" 2>&1 &
  gate_pid=$!
  tries=0
  until grep -q step-pid= "$GATE_DIR/killed.out" 2>/dev/null; do
    tries=$((tries + 1))
    test "$tries" -lt 100 || fail "the slow step did not start: $(cat "$GATE_DIR/killed.out")"
    sleep 0.1
  done
  kill -KILL "$gate_pid"
  set +e
  wait "$gate_pid"
  set -e
  # Nothing stops the step of a killed gate.
  stop_step "$GATE_DIR/killed.out"
  test ! -e "$CHECKS" || fail "a killed gate must leave no file: $(ls -A "$CHECKS")"
) || exit 1

printf 'test: gate reads .ci-cd.json promotion\n'
(
  PROMO_DIR="$TMP_ROOT/promotion"
  mkdir -p "$PROMO_DIR"
  gate='--target local --platform linux/amd64'
  warning='ci-cd: .ci-cd.json sets no "promotion"; the full gate runs in the hook'

  printf '{ "version": 1, "project": { "name": "bad-promotion" }, "promotion": "x", "actions": {} }\n' \
    >"$PROMO_DIR/bad.json"
  if "$ROOT/bin/ci" validate --config "$PROMO_DIR/bad.json" >"$PROMO_DIR/bad.out" 2>&1; then
    fail "validate must refuse an unknown promotion"
  fi
  assert_contains "$PROMO_DIR/bad.out" "promotion must be one of pre-push-gate, check-record, queue; got 'x'."
  run_ci gate-promotion-check-record validate $gate
  run_ci gate-promotion-pre-push validate $gate

  run_ci gate-test-only gate $gate >"$PROMO_DIR/absent.out"
  grep -qxF -- "$warning" "$PROMO_DIR/absent.out" ||
    fail "the warning line is missing: $(cat "$PROMO_DIR/absent.out")"
  assert_contains "$PROMO_DIR/absent.out" "gate-ran-test"
  # The key absent on a push to main is still today's gate.
  env PRE_COMMIT_REMOTE_BRANCH=refs/heads/main PRE_COMMIT_TO_REF=0123456789abcdef0123456789abcdef01234567 \
    "$ROOT/bin/ci" gate --working-directory "$ROOT/tests/fixtures/gate-test-only" $gate >"$PROMO_DIR/absent-main.out"
  assert_contains "$PROMO_DIR/absent-main.out" "gate-ran-test"

  run_ci gate-promotion-pre-push gate $gate >"$PROMO_DIR/pre-push.out"
  assert_contains "$PROMO_DIR/pre-push.out" "gate-ran-test"
  assert_not_contains 'sets no "promotion"' "$PROMO_DIR/pre-push.out"

  # Not started by a push: the full gate.
  run_ci gate-promotion-check-record gate $gate >"$PROMO_DIR/unpushed.out"
  assert_contains "$PROMO_DIR/unpushed.out" "gate-ran-lint"
  assert_contains "$PROMO_DIR/unpushed.out" "gate-ran-test"
  assert_not_contains 'sets no "promotion"' "$PROMO_DIR/unpushed.out"

  env PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature PRE_COMMIT_TO_REF=0123456789abcdef0123456789abcdef01234567 \
    "$ROOT/bin/ci" gate --working-directory "$ROOT/tests/fixtures/gate-promotion-check-record" $gate \
    >"$PROMO_DIR/branch.out" 2>&1 || fail "a branch push must pass: $(cat "$PROMO_DIR/branch.out")"
  assert_contains "$PROMO_DIR/branch.out" "a push to refs/heads/feature is not a promotion; no check runs"
  assert_not_contains 'gate-ran-|action=' "$PROMO_DIR/branch.out"

  # A push to main reads the check record of the pushed commit.
  REPO="$PROMO_DIR/repo"
  git init -q -b main "$REPO"
  cp "$ROOT/tests/fixtures/gate-promotion-check-record/.ci-cd.json" "$REPO/.ci-cd.json"
  git -C "$REPO" add .ci-cd.json
  git -C "$REPO" -c user.name=t -c user.email=t@t commit -qm init
  head=$(git -C "$REPO" rev-parse HEAD)
  RECORD="$REPO/.git/ci-cd/checks/$head.json"
  # Runs the gate as a push of $1 to main, with the env assignments $2...; sets
  # GATE_CODE, output in $PROMO_DIR/main.out.
  push_main() {
    to_ref=$1
    shift
    set +e
    env PRE_COMMIT_REMOTE_BRANCH=refs/heads/main ${to_ref:+PRE_COMMIT_TO_REF=$to_ref} "$@" \
      "$ROOT/bin/ci" gate --working-directory "$REPO" $gate >|"$PROMO_DIR/main.out" 2>&1
    GATE_CODE=$?
    set -e
  }
  # The push of $1 is refused for the reason $2 and prints `ci check $3`.
  assert_refused() {
    test "$GATE_CODE" -ne 0 || fail "$2: the push must be refused: $(cat "$PROMO_DIR/main.out")"
    assert_contains "$PROMO_DIR/main.out" "$2"
    assert_contains "$PROMO_DIR/main.out" "ci check $3"
    assert_not_contains 'gate-ran-' "$PROMO_DIR/main.out"
  }

  push_main ''
  assert_refused '' "PRE_COMMIT_TO_REF is not a commit ID" '<commit>'
  assert_contains "$PROMO_DIR/main.out" "ci-cd: gate wrote no record: "
  push_main "$head"
  assert_refused "$head" "no readable check record for $head" "$head"
  # The refusal is recorded, and its error names `ci check`.
  assert_json "$RECORD" "r.by === 'gate' && r.verdict === 'fail' && r.commit === '$head' && r.steps.length === 0"
  assert_json "$RECORD" "r.exit_code === 1 && r.vulns === null && r.error.startsWith('push to main refused: no readable check record for $head') && r.error.includes('run \`ci check $head\`, then push again')"

  TMPDIR="$PROMO_DIR" "$ROOT/bin/ci" check HEAD --working-directory "$REPO" $gate >"$PROMO_DIR/check.out" 2>&1 ||
    fail "check must pass: $(cat "$PROMO_DIR/check.out")"
  push_main "$head"
  test "$GATE_CODE" -eq 0 || fail "a passing record must pass the push: $(cat "$PROMO_DIR/main.out")"
  assert_contains "$PROMO_DIR/main.out" "check record for $head: pass"
  assert_not_contains 'gate-ran-' "$PROMO_DIR/main.out"

  # The record lookup's git has a 10-second timeout; a timeout refuses.
  mkdir -p "$PROMO_DIR/slow-git"
  printf '#!/bin/sh\nexec sleep 30\n' >"$PROMO_DIR/slow-git/git"
  chmod +x "$PROMO_DIR/slow-git/git"
  started=$(date +%s)
  push_main "$head" PATH="$PROMO_DIR/slow-git:$PATH"
  elapsed=$(($(date +%s) - started))
  assert_refused "$head" "git cannot name the git common directory" "$head"
  test "$elapsed" -lt 20 || fail "the git timeout must refuse in about 10 seconds, took ${elapsed}s"
  assert_contains "$PROMO_DIR/main.out" "ci-cd: gate wrote no record: "
  assert_json "$RECORD" "r.by === 'check' && r.verdict === 'pass'"

  # A check record the gate refuses stays as it is.
  sed 's/"verdict": "pass"/"verdict": "fail"/' "$RECORD" >"$PROMO_DIR/fail.json"
  cp "$PROMO_DIR/fail.json" "$RECORD"
  push_main "$head"
  assert_refused "$head" "the check of $head did not pass (fail)" "$head"
  cmp -s "$PROMO_DIR/fail.json" "$RECORD" || fail "the gate replaced a fail check record"

  other=0123456789abcdef0123456789abcdef01234567
  printf '{ "commit": "%s", "verdict": "pass" }\n' "$other" >"$PROMO_DIR/other.json"
  cp "$PROMO_DIR/other.json" "$RECORD"
  push_main "$head"
  assert_refused "$head" "the check record is not for $head" "$head"
  cmp -s "$PROMO_DIR/other.json" "$RECORD" || fail "the gate replaced a record without by"

  # Only a record that ci check wrote promotes. The gate and promotion agree:
  # a record that promotion refuses for its `by`, the failing gate replaces.
  printf '{ "commit": "%s", "by": "gate", "verdict": "pass" }\n' "$head" >|"$RECORD"
  push_main "$head"
  assert_refused "$head" "the record of $head was written by ci gate, not ci check" "$head"
  for by in '"foo"' 'null' '5' '""'; do
    printf '{ "commit": "%s", "by": %s, "verdict": "pass" }\n' "$head" "$by" >|"$RECORD"
    push_main "$head"
    assert_refused "$head" "the record of $head was written by ci " "$head"
    assert_json "$RECORD" "r.by === 'gate' && r.steps.length === 0 && r.exit_code === 1"
  done

  printf 'not json\n' >|"$RECORD"
  push_main "$head"
  assert_refused "$head" "no readable check record for $head" "$head"
  assert_json "$RECORD" "r.by === 'gate' && r.steps.length === 0 && r.exit_code === 1"

  # JSON that is not an object: promotion refuses it, and the gate replaces it.
  printf 'null\n' >|"$RECORD"
  push_main "$head"
  assert_refused "$head" "the check record is not for $head" "$head"
  assert_json "$RECORD" "r.by === 'gate' && r.steps.length === 0 && r.exit_code === 1"
) || exit 1

printf 'test: no-TTY pnpm purge-confirm default\n'
# Headless (the test runner has no TTY): the runner injects pnpm_config_ci=true
# so pnpm rebuilds node_modules without a TTY prompt in the pre-push gate. The
# fixture asks pnpm to report its own interpreted `ci` setting (`pnpm config get
# ci`), so this proves pnpm actually consumes the injected value, not just that
# the env var is present.
run_ci env-confirm-purge run test --target local </dev/null >/tmp/ci-cd-purge-default.out
assert_contains /tmp/ci-cd-purge-default.out "ci=true"
# Caller precedence: a value already in the environment is preserved, never
# clobbered by the runner default.
pnpm_config_ci=false run_ci env-confirm-purge run test --target local </dev/null >/tmp/ci-cd-purge-caller.out
assert_contains /tmp/ci-cd-purge-caller.out "ci=false"

printf 'test: vulns (osv-scanner, faked: no network)\n'
OSV_PATH="$ROOT/tests/fixtures/osv-tools/bin:$PATH"
OSV_LOG="$TMP_ROOT/osv.log"
# Each case gets its own cache with a fresh stamp, so scans run --offline.
fresh_cache() {
  cache="$TMP_ROOT/cache-$1"
  mkdir -p "$cache/ci-cd/osv"
  touch "$cache/ci-cd/osv/last-download"
  printf '%s' "$cache"
}
run_vulns() {
  fixture=$1
  cache=$2
  shift 2
  PATH="$OSV_PATH" XDG_CACHE_HOME="$cache" FAKE_OSV_LOG="$OSV_LOG" \
    "$ROOT/bin/ci" vulns --working-directory "$ROOT/tests/fixtures/$fixture" "$@"
}

# A high finding fails the default (high) threshold, one line per finding.
if run_vulns vulns-high "$(fresh_cache high)" >/tmp/ci-cd-vulns-high.out 2>&1; then
  fail "vulns must fail on a high finding"
fi
assert_contains /tmp/ci-cd-vulns-high.out "1 new finding(s) at or above high"
assert_contains /tmp/ci-cd-vulns-high.out "sub/package-lock.json: lodash@4.17.15 GHSA-35jh-r3h4-6jhm CVE-2021-23337 severity=high (CVSS 8.1) fixed=4.17.21"
assert_contains "$OSV_LOG" "scan source -r --format json --offline $ROOT/tests/fixtures/vulns-high"

# A medium finding is reported, not blocking.
run_vulns vulns-medium "$(fresh_cache medium)" >/tmp/ci-cd-vulns-medium.out 2>&1
assert_contains /tmp/ci-cd-vulns-medium.out "reported, not blocking (below high)"
assert_contains /tmp/ci-cd-vulns-medium.out "lodash@4.17.15 GHSA-29mw-wpgm-hmr9 CVE-2020-28500 severity=medium (CVSS 5.3)"
assert_contains /tmp/ci-cd-vulns-medium.out "no new findings at or above high"

# --fail-on medium makes it blocking.
if run_vulns vulns-medium "$(fresh_cache medium-fail)" --fail-on medium >/tmp/ci-cd-vulns-medium-fail.out 2>&1; then
  fail "vulns --fail-on medium must fail on a medium finding"
fi
assert_contains /tmp/ci-cd-vulns-medium-fail.out "1 new finding(s) at or above medium"
if run_vulns vulns-medium "$(fresh_cache bad-level)" --fail-on severe >/tmp/ci-cd-vulns-bad-level.out 2>&1; then
  fail "vulns --fail-on with an unknown level must fail"
fi
assert_contains /tmp/ci-cd-vulns-bad-level.out "--fail-on must be one of low, medium, high, critical"

# A finding with no score counts as high.
if run_vulns vulns-unscored "$(fresh_cache unscored)" >/tmp/ci-cd-vulns-unscored.out 2>&1; then
  fail "vulns must treat an unscored finding as high"
fi
assert_contains /tmp/ci-cd-vulns-unscored.out "severity=high (no score)"

# An accepted finding: the root ignore file is passed with --config, and
# osv-scanner (faked) filters the finding out.
: >"$OSV_LOG"
run_vulns vulns-ignored "$(fresh_cache ignored)" >/tmp/ci-cd-vulns-ignored.out 2>&1
assert_contains /tmp/ci-cd-vulns-ignored.out "no new findings at or above high"
assert_contains "$OSV_LOG" "--config $ROOT/tests/fixtures/vulns-ignored/osv-scanner.toml"

# An ignore entry without a reason is refused with exit 2, before scanning.
: >"$OSV_LOG"
set +e
run_vulns vulns-bad-ignore "$(fresh_cache bad-ignore)" >/tmp/ci-cd-vulns-bad-ignore.out 2>&1
code=$?
set -e
test "$code" -eq 2 || fail "vulns with an ignore entry missing reason must exit 2 (got $code)"
assert_contains /tmp/ci-cd-vulns-bad-ignore.out "missing reason"
test ! -s "$OSV_LOG" || fail "vulns must not scan when the ignore file is invalid"

# osv-scanner exit 128 (no lockfiles) passes.
run_vulns vulns-none "$(fresh_cache none)" >/tmp/ci-cd-vulns-none.out 2>&1
assert_contains /tmp/ci-cd-vulns-none.out "ci-cd: vulns: no lockfiles found"

# Any other osv-scanner failure fails with its message.
if FAKE_OSV_EXIT=129 run_vulns vulns-medium "$(fresh_cache exit129)" >/tmp/ci-cd-vulns-129.out 2>&1; then
  fail "vulns must fail when osv-scanner exits 129"
fi
assert_contains /tmp/ci-cd-vulns-129.out "osv-scanner failed (129)"

# A missing binary is a hard error naming the install command.
if PATH="/usr/bin:/bin" XDG_CACHE_HOME="$(fresh_cache missing)" "$ROOT/bin/ci" vulns --working-directory "$ROOT/tests/fixtures/vulns-medium" >/tmp/ci-cd-vulns-missing.out 2>&1; then
  fail "vulns must fail when osv-scanner is missing"
fi
assert_contains /tmp/ci-cd-vulns-missing.out "osv-scanner is not on PATH"
assert_contains /tmp/ci-cd-vulns-missing.out "go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.6.0"

# osv-scanner 1.x is refused.
if FAKE_OSV_VERSION=1.9.2 run_vulns vulns-medium "$(fresh_cache v1)" >/tmp/ci-cd-vulns-v1.out 2>&1; then
  fail "vulns must refuse osv-scanner 1.x"
fi
assert_contains /tmp/ci-cd-vulns-v1.out "osv-scanner 2.x is required"

# A stale stamp (or none) triggers the download flags and refreshes the stamp.
: >"$OSV_LOG"
STALE_CACHE=$(fresh_cache stale)
touch -d '2 days ago' "$STALE_CACHE/ci-cd/osv/last-download"
run_vulns vulns-medium "$STALE_CACHE" >/tmp/ci-cd-vulns-stale.out 2>&1
assert_contains "$OSV_LOG" "--offline-vulnerabilities --download-offline-databases"
if test -n "$(find "$STALE_CACHE/ci-cd/osv/last-download" -mmin +60)"; then
  fail "a successful refresh must update the stamp"
fi

# A fresh stamp but no local database for this ecosystem: download it.
: >"$OSV_LOG"
FAKE_OSV_NO_DB=1 run_vulns vulns-medium "$(fresh_cache new-ecosystem)" >/tmp/ci-cd-vulns-new-eco.out 2>&1
assert_contains "$OSV_LOG" "--download-offline-databases"
assert_contains /tmp/ci-cd-vulns-new-eco.out "no new findings at or above high"

# Refresh fails but a database exists: warn with its age and scan offline.
: >"$OSV_LOG"
OLD_DB_CACHE=$(fresh_cache old-db)
mkdir -p "$OLD_DB_CACHE/ci-cd/osv/osv-scalibr/npm"
touch "$OLD_DB_CACHE/ci-cd/osv/osv-scalibr/npm/all.zip"
touch -d '72 hours ago' "$OLD_DB_CACHE/ci-cd/osv/last-download"
FAKE_OSV_DOWNLOAD_FAIL=1 run_vulns vulns-medium "$OLD_DB_CACHE" >/tmp/ci-cd-vulns-old-db.out 2>&1
assert_contains /tmp/ci-cd-vulns-old-db.out "ci-cd: vulns: OSV database is 72h old (refresh failed)"
assert_contains "$OSV_LOG" "--offline $ROOT/tests/fixtures/vulns-medium"
assert_contains /tmp/ci-cd-vulns-old-db.out "reported, not blocking"

# Refresh fails and no database exists: warn and pass.
FAKE_OSV_DOWNLOAD_FAIL=1 run_vulns vulns-high "$TMP_ROOT/cache-no-db" >/tmp/ci-cd-vulns-no-db.out 2>&1
assert_contains /tmp/ci-cd-vulns-no-db.out "ci-cd: vulns: skipped, no OSV database"

# The config's vulns.fail_on sets the default; --fail-on overrides it.
run_vulns gate-vulns "$(fresh_cache config-threshold)" >/tmp/ci-cd-vulns-config.out 2>&1
assert_contains /tmp/ci-cd-vulns-config.out "fail on critical"
if run_vulns gate-vulns "$(fresh_cache config-override)" --fail-on high >/tmp/ci-cd-vulns-override.out 2>&1; then
  fail "--fail-on high must override the config's critical threshold"
fi
if "$ROOT/bin/ci" validate --working-directory "$ROOT/tests/fixtures/gate-vulns" --config bad-fail-on.json >/tmp/ci-cd-vulns-bad-config.out 2>&1; then
  fail "an unknown vulns.fail_on must fail validation"
fi
assert_contains /tmp/ci-cd-vulns-bad-config.out "vulns.fail_on must be one of"

printf 'test: vulns --json writes a result for every outcome\n'
JSON_DIR="$TMP_ROOT/vulns-json"
mkdir -p "$JSON_DIR"
# Runs a vulns case without and with --json, each on its own copy of the
# cache, and checks stdout, stderr and the exit code are the same. Extra env
# goes after the case name as NAME=value words.
vulns_json_case() {
  name=$1
  shift
  set +e
  env "$@" PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache "json-$name-a")" \
    "$ROOT/bin/ci" vulns --working-directory "$ROOT/tests/fixtures/$VULNS_FIXTURE" \
    >"$JSON_DIR/$name.text.out" 2>"$JSON_DIR/$name.text.err"
  text_code=$?
  env "$@" PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache "json-$name-b")" \
    "$ROOT/bin/ci" vulns --working-directory "$ROOT/tests/fixtures/$VULNS_FIXTURE" \
    --json "$JSON_DIR/$name.json" \
    >"$JSON_DIR/$name.json.out" 2>"$JSON_DIR/$name.json.err"
  json_code=$?
  set -e
  test "$text_code" -eq "$json_code" || fail "vulns --json ($name) exit $json_code, without $text_code"
  cmp -s "$JSON_DIR/$name.text.out" "$JSON_DIR/$name.json.out" || fail "vulns --json ($name) changed stdout"
  cmp -s "$JSON_DIR/$name.text.err" "$JSON_DIR/$name.json.err" || fail "vulns --json ($name) changed stderr"
  assert_file_exists "$JSON_DIR/$name.json"
  assert_json "$JSON_DIR/$name.json" 'r.schema === "ci-cd-vulns/v1" && !Number.isNaN(Date.parse(r.scanned_at)) && Array.isArray(r.findings)'
  VULNS_CODE=$json_code
}

VULNS_FIXTURE=vulns-medium vulns_json_case clean
test "$VULNS_CODE" -eq 0 || fail "vulns --json clean must exit 0"
assert_json "$JSON_DIR/clean.json" 'r.status === "clean" && r.fail_on === "high" && r.error === null && r.db_refreshed === false && r.db_age_hours === 0'
# Below the threshold: listed, not blocking.
assert_json "$JSON_DIR/clean.json" 'r.findings.length === 1 && r.findings[0].blocking === false && r.findings[0].at_fail_on === false && r.findings[0].severity === "medium"'

VULNS_FIXTURE=vulns-mixed vulns_json_case findings
test "$VULNS_CODE" -eq 1 || fail "vulns --json with a high finding must exit 1"
assert_json "$JSON_DIR/findings.json" 'r.status === "findings" && r.error === null && r.findings.length === 2'
assert_json "$JSON_DIR/findings.json" 'JSON.stringify(r.findings[0]) === JSON.stringify({
  lockfile: "sub/package-lock.json", package: "lodash", version: "4.17.15", ecosystem: "npm",
  ids: ["GHSA-35jh-r3h4-6jhm", "CVE-2021-23337"], max_severity: "8.1", severity: "high",
  status: "new", at_fail_on: true, blocking: true, fixed: ["4.17.21"], advisory_published: null })'
assert_json "$JSON_DIR/findings.json" 'r.base.compared === false && r.base.ref === null && r.base.commit === null && r.base.reason === "not a git checkout"'
assert_json "$JSON_DIR/findings.json" 'r.findings[1].lockfile === "package-lock.json" && r.findings[1].max_severity === "5.3" && r.findings[1].severity === "medium" && r.findings[1].blocking === false'

VULNS_FIXTURE=vulns-unscored vulns_json_case unscored
assert_json "$JSON_DIR/unscored.json" 'r.findings[0].max_severity === null && r.findings[0].severity === "high" && r.findings[0].blocking === true'

VULNS_FIXTURE=vulns-none vulns_json_case no-lockfiles
test "$VULNS_CODE" -eq 0 || fail "vulns --json with no lockfiles must exit 0"
assert_json "$JSON_DIR/no-lockfiles.json" 'r.status === "no-lockfiles" && r.findings.length === 0 && r.error === null'

# No database and the download fails (the cache has a stamp but no database).
VULNS_FIXTURE=vulns-high vulns_json_case skipped FAKE_OSV_DOWNLOAD_FAIL=1 FAKE_OSV_NO_DB=1
test "$VULNS_CODE" -eq 0 || fail "vulns --json skipped must exit 0"
assert_json "$JSON_DIR/skipped.json" 'r.status === "skipped" && r.error === "no OSV database" && r.db_refreshed === false && r.db_age_hours === null'

VULNS_FIXTURE=vulns-medium vulns_json_case osv-failed FAKE_OSV_EXIT=129
test "$VULNS_CODE" -eq 1 || fail "vulns --json with osv-scanner failing must exit 1"
assert_json "$JSON_DIR/osv-failed.json" 'r.status === "error" && r.error.includes("osv-scanner failed (129)") && r.fail_on === "high"'

VULNS_FIXTURE=vulns-bad-ignore vulns_json_case bad-ignore
test "$VULNS_CODE" -eq 2 || fail "vulns --json with a bad ignore entry must exit 2"
assert_json "$JSON_DIR/bad-ignore.json" 'r.status === "error" && r.error.includes("missing reason") && r.findings.length === 0'

# A refresh that succeeds is recorded.
REFRESH_CACHE="$(fresh_cache json-refresh)"
touch -d '2 days ago' "$REFRESH_CACHE/ci-cd/osv/last-download"
PATH="$OSV_PATH" XDG_CACHE_HOME="$REFRESH_CACHE" "$ROOT/bin/ci" vulns \
  --working-directory "$ROOT/tests/fixtures/vulns-medium" --json "$JSON_DIR/refresh.json" >/dev/null 2>&1
assert_json "$JSON_DIR/refresh.json" 'r.db_refreshed === true && r.db_age_hours === 0 && r.status === "clean"'

# A failed refresh over an old database still scans, and says how old it is.
STALE_DB_CACHE="$(fresh_cache json-stale-db)"
mkdir -p "$STALE_DB_CACHE/ci-cd/osv/osv-scalibr/npm"
touch "$STALE_DB_CACHE/ci-cd/osv/osv-scalibr/npm/all.zip"
touch -d '72 hours ago' "$STALE_DB_CACHE/ci-cd/osv/last-download"
env FAKE_OSV_DOWNLOAD_FAIL=1 PATH="$OSV_PATH" XDG_CACHE_HOME="$STALE_DB_CACHE" "$ROOT/bin/ci" vulns \
  --working-directory "$ROOT/tests/fixtures/vulns-medium" --json "$JSON_DIR/stale-db.json" >/dev/null 2>&1
assert_json "$JSON_DIR/stale-db.json" 'r.status === "clean" && r.db_refreshed === false && r.db_age_hours === 72'

# A relative --json path is from the caller's directory; its parent must exist.
(cd "$JSON_DIR" && PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache json-relative)" "$ROOT/bin/ci" vulns \
  --working-directory "$ROOT/tests/fixtures/vulns-medium" --json relative.json >/dev/null 2>&1)
assert_json "$JSON_DIR/relative.json" 'r.status === "clean"'
: >"$OSV_LOG"
if run_vulns vulns-medium "$(fresh_cache json-no-parent)" --json "$JSON_DIR/missing/out.json" >/tmp/ci-cd-vulns-json-no-parent.out 2>&1; then
  fail "vulns --json with a missing parent directory must fail"
fi
assert_contains /tmp/ci-cd-vulns-json-no-parent.out "--json: parent directory does not exist: $JSON_DIR/missing"
test ! -s "$OSV_LOG" || fail "vulns must not scan when the --json parent directory is missing"

printf 'test: gate runs vulns only when declared, after the actions\n'
: >"$OSV_LOG"
PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache gate-undeclared)" FAKE_OSV_LOG="$OSV_LOG" \
  run_ci gate-test-only gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-no-vulns.out
assert_contains /tmp/ci-cd-gate-no-vulns.out "gate actions: test"
test ! -s "$OSV_LOG" || fail "gate must not run vulns when the config has no vulns block"

PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache gate-vulns)" FAKE_OSV_LOG="$OSV_LOG" \
  run_ci gate-vulns gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-vulns.out 2>&1
assert_contains /tmp/ci-cd-gate-vulns.out "gate actions: test, vulns"
assert_contains /tmp/ci-cd-gate-vulns.out "gate-ran-test"
assert_contains /tmp/ci-cd-gate-vulns.out "reported, not blocking (below critical)"
assert_contains /tmp/ci-cd-gate-vulns.out "gate passed"

if PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache gate-vulns-failing)" \
  run_ci gate-vulns-failing gate --target local --platform linux/amd64 >/tmp/ci-cd-gate-vulns-failing.out 2>&1; then
  fail "gate must fail on a high finding when vulns is declared"
fi
assert_contains /tmp/ci-cd-gate-vulns-failing.out "gate actions: vulns"
assert_contains /tmp/ci-cd-gate-vulns-failing.out "gate failed on 'vulns' (1)"

printf 'test: vulns compares with the merge base\n'
COMPARE_DIR="$TMP_ROOT/vulns-compare"
mkdir -p "$COMPARE_DIR"
OSV_JSON="$ROOT/tests/fixtures/osv-tools/osv-json.mjs"
git_commit() {
  git -C "$1" add -A
  git -C "$1" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false \
    commit -q --allow-empty -m "$2"
}
# Commits the scanner's answer for these findings (each a JSON argument of
# osv-json.mjs); with none, a scan that finds nothing.
commit_findings() {
  repo=$1
  shift
  node "$OSV_JSON" "$@" >"$repo/osv-output.json"
  git_commit "$repo" findings
}
# A repo whose main has these findings, with origin/main and origin/HEAD on it.
base_repo() {
  repo="$COMPARE_DIR/$1"
  shift
  git init -q -b main "$repo"
  commit_findings "$repo" "$@"
  git -C "$repo" update-ref refs/remotes/origin/main HEAD
  git -C "$repo" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
}
# Runs vulns on a repo, sets COMPARE_CODE and leaves the result in $name.json
# and the output in $name.out. COMPARE_ENV adds env words, COMPARE_PATH replaces
# PATH and COMPARE_REPO the directory, for that one run.
compare() {
  name=$1
  shift
  set +e
  env ${COMPARE_ENV:-} PATH="${COMPARE_PATH:-$OSV_PATH}" XDG_CACHE_HOME="$(fresh_cache "compare-$name")" \
    FAKE_OSV_LOG="$OSV_LOG" "$ROOT/bin/ci" vulns --working-directory "${COMPARE_REPO:-$COMPARE_DIR/$name}" \
    --json "$COMPARE_DIR/$name.json" "$@" >"$COMPARE_DIR/$name.out" 2>&1
  COMPARE_CODE=$?
  set -e
  # Shells differ on whether `VAR=x function` outlives the call.
  COMPARE_ENV=
  COMPARE_PATH=
  COMPARE_REPO=
}
assert_blocks() {
  test "$COMPARE_CODE" -eq 1 || fail "vulns ($1) must block, exit $COMPARE_CODE"
  assert_json "$COMPARE_DIR/$1.json" 'r.status === "findings" && r.findings.some((f) => f.blocking)'
}
assert_passes() {
  test "$COMPARE_CODE" -eq 0 || fail "vulns ($1) must pass, exit $COMPARE_CODE"
  assert_json "$COMPARE_DIR/$1.json" 'r.findings.every((f) => !f.blocking)'
}
OLD='"published":"2021-02-15T13:15:00Z"'
YOUNG='"published":"2026-10-31T00:00:00Z"'
WITH_FIX="{\"fixed\":\"4.17.21\",$OLD}"
NO_FIX="{$OLD}"
YOUNG_FIX="{\"fixed\":\"4.17.21\",$YOUNG}"

# A finding the branch adds blocks, whatever its fix; one main has does not.
for case in "with-fix:$WITH_FIX" "no-fix:$NO_FIX" "young-fix:$YOUNG_FIX"; do
  kind=${case%%:*}
  finding=${case#*:}
  base_repo "new-$kind"
  commit_findings "$COMPARE_DIR/new-$kind" "$finding"
  compare "new-$kind"
  assert_blocks "new-$kind"
  assert_contains "$COMPARE_DIR/new-$kind.out" "1 new finding(s) at or above high"
  assert_contains "$COMPARE_DIR/new-$kind.out" "1 new, 0 existing"
  assert_json "$COMPARE_DIR/new-$kind.json" 'r.findings[0].status === "new" && r.base.compared === true && r.base.ref === "origin/HEAD" && r.base.reason === null && /^[0-9a-f]{40}$/.test(r.base.commit)'

  base_repo "existing-$kind" "$finding"
  compare "existing-$kind"
  assert_passes "existing-$kind"
  assert_contains "$COMPARE_DIR/existing-$kind.out" "existing, already on the base, not blocking"
  assert_contains "$COMPARE_DIR/existing-$kind.out" "0 new, 1 existing"
  assert_contains "$COMPARE_DIR/existing-$kind.out" "no new findings at or above high"
  assert_json "$COMPARE_DIR/existing-$kind.json" 'r.status === "findings" && r.findings[0].status === "existing"'
done
assert_contains "$COMPARE_DIR/existing-with-fix.out" "severity=high (CVSS 8.1) fixed=4.17.21 advisory=2021-02-15"
assert_json "$COMPARE_DIR/existing-with-fix.json" 'r.findings[0].advisory_published === "2021-02-15T13:15:00Z"'

# An existing finding never blocks at any severity; below fail_on it is `clean`.
base_repo existing-critical '{"score":"9.8"}'
compare existing-critical --fail-on low
assert_passes existing-critical
base_repo existing-medium '{"score":"5.3"}'
compare existing-medium
assert_passes existing-medium
assert_json "$COMPARE_DIR/existing-medium.json" 'r.status === "clean"'

# A new finding below fail_on is reported, and exit and status stay clean.
base_repo new-medium
commit_findings "$COMPARE_DIR/new-medium" '{"score":"5.3"}'
compare new-medium
assert_passes new-medium
assert_contains "$COMPARE_DIR/new-medium.out" "reported, not blocking (below high)"
assert_json "$COMPARE_DIR/new-medium.json" 'r.status === "clean" && r.findings[0].status === "new"'

# One new finding among existing ones blocks, and only it does.
base_repo mixed '{"package":"old-pkg"}'
commit_findings "$COMPARE_DIR/mixed" '{"package":"old-pkg"}' '{"package":"new-pkg"}'
compare mixed
assert_blocks mixed
assert_contains "$COMPARE_DIR/mixed.out" "1 new, 1 existing"
assert_json "$COMPARE_DIR/mixed.json" 'r.findings.find((f) => f.package === "old-pkg").blocking === false && r.findings.find((f) => f.package === "new-pkg").blocking === true'

# The version is not in the key, and ids can group differently per version.
base_repo version-move '{"version":"4.17.15"}'
commit_findings "$COMPARE_DIR/version-move" '{"version":"4.17.16"}'
compare version-move
assert_passes version-move
assert_json "$COMPARE_DIR/version-move.json" 'r.findings[0].status === "existing"'
base_repo alias-move '{"ids":["GHSA-aaaa-aaaa-aaaa"],"aliases":["CVE-2021-1"]}'
commit_findings "$COMPARE_DIR/alias-move" '{"ids":["GHSA-bbbb-bbbb-bbbb"],"aliases":["CVE-2021-1"]}'
compare alias-move
assert_passes alias-move

# A new advisory, a new lock file and a new package are new.
base_repo new-advisory-on-a-found-package '{"ids":["GHSA-aaaa-aaaa-aaaa"]}'
commit_findings "$COMPARE_DIR/new-advisory-on-a-found-package" '{"ids":["GHSA-bbbb-bbbb-bbbb"]}'
compare new-advisory-on-a-found-package
assert_blocks new-advisory-on-a-found-package
base_repo new-lockfile '{"lockfile":"package-lock.json"}'
commit_findings "$COMPARE_DIR/new-lockfile" '{"lockfile":"sub/package-lock.json"}'
compare new-lockfile
assert_blocks new-lockfile
base_repo new-package '{"package":"lodash"}'
commit_findings "$COMPARE_DIR/new-package" '{"package":"minimist"}'
compare new-package
assert_blocks new-package

# Earliest date in a group of advisories.
base_repo earliest
commit_findings "$COMPARE_DIR/earliest" '{"ids":["GHSA-aaaa-aaaa-aaaa","GHSA-bbbb-bbbb-bbbb"],"published":["2024-01-01T00:00:00Z","2023-01-01T00:00:00Z"]}'
compare earliest
assert_json "$COMPARE_DIR/earliest.json" 'r.findings[0].advisory_published === "2023-01-01T00:00:00Z"'

# One case per lane: the rule does not depend on the ecosystem.
for lane in \
  'npm:package-lock.json:npm' \
  'pnpm:pnpm-lock.yaml:npm' \
  'uv:assistant/uv.lock:PyPI' \
  'go:go.mod:Go'; do
  manager=${lane%%:*}
  rest=${lane#*:}
  lockfile=${rest%%:*}
  ecosystem=${rest#*:}
  finding="{\"lockfile\":\"$lockfile\",\"ecosystem\":\"$ecosystem\",\"package\":\"pkg\",\"version\":\"1.0.0\"}"
  base_repo "lane-$manager-existing" "$finding"
  compare "lane-$manager-existing"
  assert_passes "lane-$manager-existing"
  assert_json "$COMPARE_DIR/lane-$manager-existing.json" 'r.findings[0].status === "existing"'
  base_repo "lane-$manager-new"
  commit_findings "$COMPARE_DIR/lane-$manager-new" "$finding"
  compare "lane-$manager-new"
  assert_blocks "lane-$manager-new"
done

# --base names the ref, and without origin/HEAD origin/main is the fallback.
base_repo explicit-base
commit_findings "$COMPARE_DIR/explicit-base" "$WITH_FIX"
git -C "$COMPARE_DIR/explicit-base" branch release HEAD
compare explicit-base --base release
assert_passes explicit-base
assert_json "$COMPARE_DIR/explicit-base.json" 'r.base.ref === "release" && r.base.compared === true'
base_repo fallback "$WITH_FIX"
git -C "$COMPARE_DIR/fallback" symbolic-ref --delete refs/remotes/origin/HEAD
compare fallback
assert_passes fallback
assert_json "$COMPARE_DIR/fallback.json" 'r.base.ref === "origin/main"'

# The merge base is what counts, not where main has moved to since.
base_repo diverged
git -C "$COMPARE_DIR/diverged" branch feature HEAD
commit_findings "$COMPARE_DIR/diverged" "$WITH_FIX"
git -C "$COMPARE_DIR/diverged" update-ref refs/remotes/origin/main HEAD
git -C "$COMPARE_DIR/diverged" switch -q feature
node "$OSV_JSON" "$WITH_FIX" >"$COMPARE_DIR/diverged/osv-output.json"
git_commit "$COMPARE_DIR/diverged" "the branch's own commit"
compare diverged
assert_blocks diverged

# A subdirectory scan stays a subdirectory, also under a hook's GIT_DIR.
base_repo subdirectory
mkdir "$COMPARE_DIR/subdirectory/app"
rm "$COMPARE_DIR/subdirectory/osv-output.json"
node "$OSV_JSON" "$WITH_FIX" >"$COMPARE_DIR/subdirectory/app/osv-output.json"
git_commit "$COMPARE_DIR/subdirectory" subdirectory
git -C "$COMPARE_DIR/subdirectory" update-ref refs/remotes/origin/main HEAD
COMPARE_ENV=GIT_DIR=.git COMPARE_REPO="$COMPARE_DIR/subdirectory/app" compare subdirectory
assert_passes subdirectory
assert_json "$COMPARE_DIR/subdirectory.json" 'r.base.compared === true && r.findings[0].lockfile === "package-lock.json" && r.findings[0].status === "existing"'

# The base unpacks to a temporary directory that is removed afterwards.
SCRATCH="$COMPARE_DIR/scratch"
mkdir "$SCRATCH"
base_repo scratch-removed "$WITH_FIX"
: >"$OSV_LOG"
COMPARE_ENV=TMPDIR=$SCRATCH compare scratch-removed
assert_passes scratch-removed
assert_contains "$OSV_LOG" "--offline $SCRATCH/ci-cd-vulns-"
test -z "$(ls -A "$SCRATCH")" || fail "vulns must remove the base's temporary directory"

# A base with no lockfiles at all makes everything new.
base_repo no-base-lockfiles
rm "$COMPARE_DIR/no-base-lockfiles/osv-output.json"
git_commit "$COMPARE_DIR/no-base-lockfiles" remove
git -C "$COMPARE_DIR/no-base-lockfiles" update-ref refs/remotes/origin/main HEAD
commit_findings "$COMPARE_DIR/no-base-lockfiles" "$WITH_FIX"
compare no-base-lockfiles
assert_blocks no-base-lockfiles
assert_json "$COMPARE_DIR/no-base-lockfiles.json" 'r.base.compared === true'

# No findings on the branch: nothing to compare, so nothing is unpacked.
base_repo nothing-to-compare "$WITH_FIX"
commit_findings "$COMPARE_DIR/nothing-to-compare"
: >"$OSV_LOG"
compare nothing-to-compare
assert_passes nothing-to-compare
test "$(wc -l <"$OSV_LOG")" -eq 1 || fail "vulns with no findings must scan once"
assert_json "$COMPARE_DIR/nothing-to-compare.json" 'r.status === "clean" && r.base.compared === false && r.base.reason === "no findings to compare"'

# Both sides are judged by the branch's ignore file.
base_repo ignored "$WITH_FIX"
cp "$ROOT/tests/fixtures/vulns-ignored/osv-scanner.toml" "$COMPARE_DIR/ignored/osv-scanner.toml"
commit_findings "$COMPARE_DIR/ignored" "$WITH_FIX"
: >"$OSV_LOG"
compare ignored
assert_passes ignored
test "$(grep -c -- "--config $COMPARE_DIR/ignored/osv-scanner.toml" "$OSV_LOG")" -eq 2 ||
  fail "both scans must take the branch's ignore file"
# An entry that accepts a finding the branch adds is honoured.
base_repo ignore-added
cp "$ROOT/tests/fixtures/vulns-ignored/osv-scanner.toml" "$COMPARE_DIR/ignore-added/osv-scanner.toml"
node "$OSV_JSON" >"$COMPARE_DIR/ignore-added/osv-output.ignored.json"
commit_findings "$COMPARE_DIR/ignore-added" "$WITH_FIX"
compare ignore-added
assert_passes ignore-added
assert_json "$COMPARE_DIR/ignore-added.json" 'r.findings.length === 0'
# A branch that drops the file loses the base's entries on both sides, so a
# finding the base only hid is existing, not new.
base_repo ignore-dropped "$WITH_FIX"
cp "$ROOT/tests/fixtures/vulns-ignored/osv-scanner.toml" "$COMPARE_DIR/ignore-dropped/osv-scanner.toml"
node "$OSV_JSON" >"$COMPARE_DIR/ignore-dropped/osv-output.ignored.json"
git_commit "$COMPARE_DIR/ignore-dropped" ignore
git -C "$COMPARE_DIR/ignore-dropped" update-ref refs/remotes/origin/main HEAD
rm "$COMPARE_DIR/ignore-dropped/osv-scanner.toml"
git_commit "$COMPARE_DIR/ignore-dropped" drop
compare ignore-dropped
assert_passes ignore-dropped
assert_json "$COMPARE_DIR/ignore-dropped.json" 'r.findings[0].status === "existing"'

# A clone of main as the sweep makes it compares. Whether it has origin/HEAD
# depends on the git version; `fallback` above covers its absence.
base_repo shallow-source "$WITH_FIX"
commit_findings "$COMPARE_DIR/shallow-source" "$WITH_FIX"
git clone -q --depth 1 --single-branch "file://$COMPARE_DIR/shallow-source" "$COMPARE_DIR/shallow"
compare shallow
assert_passes shallow
assert_json "$COMPARE_DIR/shallow.json" 'r.base.compared === true && r.findings[0].status === "existing"'

printf 'test: vulns blocks when the base cannot be compared\n'
assert_cannot_compare() {
  assert_blocks "$1"
  assert_contains "$COMPARE_DIR/$1.out" "cannot compare with the base, every finding counts as new: $2"
  assert_json "$COMPARE_DIR/$1.json" 'r.base.compared === false && r.base.reason !== null && r.findings[0].status === "new"'
}
git init -q -b main "$COMPARE_DIR/no-base-ref"
commit_findings "$COMPARE_DIR/no-base-ref" "$WITH_FIX"
compare no-base-ref
assert_cannot_compare no-base-ref "no base ref: origin/HEAD, origin/main not found"

base_repo bad-base "$WITH_FIX"
compare bad-base --base no-such-ref
assert_cannot_compare bad-base "no base ref: no-such-ref not found"

base_repo no-merge-base "$WITH_FIX"
git -C "$COMPARE_DIR/no-merge-base" switch -q --orphan unrelated
node "$OSV_JSON" "$WITH_FIX" >"$COMPARE_DIR/no-merge-base/osv-output.json"
git_commit "$COMPARE_DIR/no-merge-base" "an unrelated root"
compare no-merge-base
assert_cannot_compare no-merge-base "no merge base between HEAD and origin/HEAD"

base_repo unpack-failure "$WITH_FIX"
FAKE_TAR="$COMPARE_DIR/fake-tar"
mkdir "$FAKE_TAR"
printf '#!/bin/sh\necho tar broke >&2\nexit 2\n' >"$FAKE_TAR/tar"
chmod +x "$FAKE_TAR/tar"
COMPARE_PATH="$FAKE_TAR:$OSV_PATH" compare unpack-failure
assert_cannot_compare unpack-failure "could not unpack the base: tar broke"

base_repo base-scan-failure "$WITH_FIX"
SCRATCH_FAIL="$COMPARE_DIR/scratch-fail"
mkdir "$SCRATCH_FAIL"
COMPARE_ENV="TMPDIR=$SCRATCH_FAIL FAKE_OSV_FAIL_UNDER=$SCRATCH_FAIL" compare base-scan-failure
assert_cannot_compare base-scan-failure "vulns: osv-scanner failed (129)"
test -z "$(ls -A "$SCRATCH_FAIL")" || fail "vulns must remove the base's temporary directory after a failure"

printf 'test: gate compares with the base too\n'
base_repo gate-existing "$WITH_FIX"
cp "$ROOT/tests/fixtures/gate-vulns-failing/.ci-cd.json" "$COMPARE_DIR/gate-existing/"
PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache gate-existing)" "$ROOT/bin/ci" gate \
  --working-directory "$COMPARE_DIR/gate-existing" --target local --platform linux/amd64 >"$COMPARE_DIR/gate-existing.out" 2>&1
assert_contains "$COMPARE_DIR/gate-existing.out" "gate passed"
assert_contains "$COMPARE_DIR/gate-existing.out" "0 new, 1 existing"

base_repo gate-new
cp "$ROOT/tests/fixtures/gate-vulns-failing/.ci-cd.json" "$COMPARE_DIR/gate-new/"
commit_findings "$COMPARE_DIR/gate-new" "$WITH_FIX"
if PATH="$OSV_PATH" XDG_CACHE_HOME="$(fresh_cache gate-new)" "$ROOT/bin/ci" gate \
  --working-directory "$COMPARE_DIR/gate-new" --target local --platform linux/amd64 >"$COMPARE_DIR/gate-new.out" 2>&1; then
  fail "gate must fail on a new high finding"
fi
assert_contains "$COMPARE_DIR/gate-new.out" "gate failed on 'vulns' (1)"

printf 'test: vulns --ages and --fix (fake registry and package managers)\n'
FIX_TOOLS="$ROOT/tests/fixtures/fix-tools"
FIX_PATH="$FIX_TOOLS/bin:$OSV_PATH"
AGE_DIR="$TMP_ROOT/deployment"
mkdir -p "$AGE_DIR"
printf '{ "the_age": "7 days" }\n' >"$AGE_DIR/ages.json"
# Every deployment config sets the cache block and the recorder.
CACHE_BLOCK='"cache": { "location": "cache", "keep_days": 30, "run_log": "cache/runs" }'
REQUIRED_KEYS="$CACHE_BLOCK, \"recorder\": null"
printf '{ "release_age": { "file": "ages.json", "key": "the_age" }, "gate_on_aged_fix": ["Go"], %s }\n' "$REQUIRED_KEYS" >"$AGE_DIR/config.json"
REGISTRY_LOG="$TMP_ROOT/registry.log"
UPGRADE_LOG="$TMP_ROOT/upgrade.log"
AGED_DATE=2021-02-20T00:00:00Z
FUTURE=2099-01-01T00:00:00Z
cat >"$AGE_DIR/registry.json" <<EOF
{
  "https://registry.npmjs.org/lodash": { "time": { "4.17.21": "$AGED_DATE" } },
  "https://registry.npmjs.org/@scope%2Fpkg": { "time": { "2.0.0": "$AGED_DATE" } },
  "https://registry.npmjs.org/young-pkg": { "time": { "4.17.21": "$FUTURE" } },
  "https://pypi.org/pypi/aiohttp/3.14.4/json": { "urls": [{ "upload_time_iso_8601": "$AGED_DATE" }] },
  "https://proxy.golang.org/golang.org/x/net/@v/v0.38.0.info": { "Time": "$AGED_DATE" },
  "https://proxy.golang.org/github.com/!azure/young/@v/v1.1.0.info": { "Time": "$FUTURE" }
}
EOF
FIX_ENV="CI_CD_DEPLOYMENT_CONFIG=$AGE_DIR/config.json NODE_OPTIONS=--import=$FIX_TOOLS/fake-fetch.mjs FAKE_REGISTRY=$AGE_DIR/registry.json FAKE_REGISTRY_LOG=$REGISTRY_LOG FAKE_UPGRADE_LOG=$UPGRADE_LOG"
: >"$REGISTRY_LOG"
: >"$UPGRADE_LOG"
# compare, with the deployment, the fake registry and the fake package managers.
# AGED_ENV adds env words for that one run.
aged() {
  COMPARE_ENV="$FIX_ENV FAKE_SCAN_DIR=$COMPARE_DIR/$1 ${AGED_ENV:-}"
  AGED_ENV=
  COMPARE_PATH=$FIX_PATH
  compare "$@"
}
assert_state() {
  assert_json "$COMPARE_DIR/$1.json" "r.findings[0].fix_state === \"$2\" && r.findings[0].release_age_days === 7"
}
assert_no_registry() {
  test ! -s "$REGISTRY_LOG" || fail "no registry may be called ($1)"
}
assert_no_upgrade() {
  test ! -s "$UPGRADE_LOG" || fail "nothing may be upgraded ($1)"
}
# The scanner's answer after an upgrade: the finding is gone, the package is not.
fixed_result() {
  node "$OSV_JSON" "$@" >"$AGE_DIR/fixed-$FIXED_NAME.json"
  printf '%s' "$AGE_DIR/fixed-$FIXED_NAME.json"
}

# A plain scan and a plain gate ask no registry; --ages reports each state.
base_repo plain "$WITH_FIX"
aged plain
assert_passes plain
assert_no_registry "plain scan"
assert_json "$COMPARE_DIR/plain.json" '!("fix_state" in r.findings[0]) && !("release_age_days" in r.findings[0])'

base_repo state-ready "$WITH_FIX"
aged state-ready --ages
assert_state state-ready ready
assert_contains "$REGISTRY_LOG" "https://registry.npmjs.org/lodash"
assert_contains "$COMPARE_DIR/state-ready.out" "fix_state=ready"
assert_no_upgrade "--ages"

base_repo state-scoped '{"package":"@scope/pkg","version":"1.0.0","fixed":"2.0.0"}'
aged state-scoped --ages
assert_state state-scoped ready

base_repo state-young '{"package":"young-pkg","fixed":"4.17.21"}'
aged state-young --ages
assert_state state-young young

base_repo state-unknown '{"package":"not-in-the-registry","fixed":"4.17.21"}'
aged state-unknown --ages
assert_state state-unknown unknown

base_repo state-watching "{\"published\":\"$FUTURE\"}"
aged state-watching --ages
assert_state state-watching watching

base_repo state-decide "$NO_FIX"
aged state-decide --ages
assert_state state-decide decide

# The fix is the lowest version above the installed one, and a commit is none.
base_repo state-lowest '{"version":"1.0.0","fixed":["0.9.0","1.5.0","4.17.21"]}'
aged state-lowest --ages
assert_state state-lowest unknown
assert_contains "$REGISTRY_LOG" "https://registry.npmjs.org/lodash"
base_repo state-only-below '{"version":"5.0.0","fixed":"4.17.21"}'
aged state-only-below --ages
assert_state state-only-below decide
base_repo state-commit '{"gitFixed":"0123456789abcdef"}'
aged state-commit --ages
assert_state state-commit decide
assert_json "$COMPARE_DIR/state-commit.json" 'r.findings[0].fixed.length === 0'

# The lock file's own setting is missing or differs: no-age, for each manager.
for setting in null 3; do
  base_repo "npm-age-$setting" "$WITH_FIX"
  AGED_ENV="FAKE_NPM_AGE=$setting" aged "npm-age-$setting" --ages
  assert_state "npm-age-$setting" no-age
done
PNPM_FINDING='{"lockfile":"pnpm-lock.yaml"}'
base_repo pnpm-age "{\"lockfile\":\"pnpm-lock.yaml\",\"fixed\":\"4.17.21\"}"
aged pnpm-age --ages
assert_state pnpm-age ready
base_repo pnpm-no-age "{\"lockfile\":\"pnpm-lock.yaml\",\"fixed\":\"4.17.21\"}"
AGED_ENV=FAKE_PNPM_AGE=1440 aged pnpm-no-age --ages
assert_state pnpm-no-age no-age
base_repo pnpm-unset "$PNPM_FINDING"
AGED_ENV=FAKE_PNPM_AGE=undefined aged pnpm-unset --ages
assert_state pnpm-unset no-age

UV_FINDING='{"lockfile":"assistant/uv.lock","ecosystem":"PyPI","package":"aiohttp","version":"3.14.3","fixed":"3.14.4"}'
base_repo uv-none "$UV_FINDING"
aged uv-none --ages
assert_state uv-none no-age
base_repo uv-age "$UV_FINDING"
mkdir "$COMPARE_DIR/uv-age/assistant"
printf 'exclude-newer = "7 days"\n' >"$COMPARE_DIR/uv-age/assistant/uv.toml"
aged uv-age --ages
assert_state uv-age ready
base_repo uv-parent "$UV_FINDING"
printf 'exclude-newer = "7 days"\n' >"$COMPARE_DIR/uv-parent/uv.toml"
aged uv-parent --ages
assert_state uv-parent ready
base_repo uv-differs "$UV_FINDING"
printf 'exclude-newer = "3 days"\n' >"$COMPARE_DIR/uv-differs/uv.toml"
aged uv-differs --ages
assert_state uv-differs no-age
base_repo uv-bad "$UV_FINDING"
printf 'exclude-newer = "2 weeks"\n' >"$COMPARE_DIR/uv-bad/uv.toml"
aged uv-bad --ages
test "$COMPARE_CODE" -eq 1 || fail "a uv value that is not <n> days must fail"
assert_contains "$COMPARE_DIR/uv-bad.out" "must read '<n> days'"
assert_json "$COMPARE_DIR/uv-bad.json" 'r.status === "error"'

# A lock file with no setting to read is no-age; Go never is.
base_repo yarn-lock '{"lockfile":"yarn.lock","fixed":"4.17.21"}'
aged yarn-lock --ages
assert_state yarn-lock no-age
GO_FIX='{"lockfile":"go.mod","ecosystem":"Go","package":"golang.org/x/net","version":"0.37.0","fixed":"0.38.0"}'
GO_YOUNG='{"lockfile":"go.mod","ecosystem":"Go","package":"github.com/Azure/young","version":"1.0.0","fixed":"1.1.0"}'
GO_NO_FIX='{"lockfile":"go.mod","ecosystem":"Go","package":"golang.org/x/net","version":"0.37.0"}'
GO_UNKNOWN='{"lockfile":"go.mod","ecosystem":"Go","package":"golang.org/x/text","version":"0.1.0","fixed":"0.2.0"}'
base_repo go-young "$GO_YOUNG"
aged go-young --ages
assert_state go-young young

printf 'test: the deployment config\n'
base_repo no-config "$WITH_FIX"
COMPARE_PATH=$FIX_PATH compare no-config --ages
test "$COMPARE_CODE" -eq 1 || fail "--ages without a deployment config must fail"
assert_contains "$COMPARE_DIR/no-config.out" "--ages needs a release age: set CI_CD_DEPLOYMENT_CONFIG"
assert_json "$COMPARE_DIR/no-config.json" 'r.status === "error"'
COMPARE_PATH=$FIX_PATH compare no-config --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix without a deployment config must fail"
assert_contains "$COMPARE_DIR/no-config.out" "--fix needs a release age"

printf '{ "the_age": "a week" }\n' >"$AGE_DIR/bad-ages.json"
printf '{ "release_age": { "file": "bad-ages.json", "key": "the_age" }, %s }\n' "$REQUIRED_KEYS" >"$AGE_DIR/bad-config.json"
base_repo bad-age "$WITH_FIX"
AGED_ENV="CI_CD_DEPLOYMENT_CONFIG=$AGE_DIR/bad-config.json" aged bad-age --ages
test "$COMPARE_CODE" -eq 1 || fail "an age that is not <n> days must fail"
assert_contains "$COMPARE_DIR/bad-age.out" "the_age in $AGE_DIR/bad-ages.json must read '<n> days'"
printf '{ "release_age": { "file": "ages.json" }, %s }\n' "$REQUIRED_KEYS" >"$AGE_DIR/no-key.json"
AGED_ENV="CI_CD_DEPLOYMENT_CONFIG=$AGE_DIR/no-key.json" aged bad-age --ages
assert_contains "$COMPARE_DIR/bad-age.out" "release_age needs a file and a key"
printf '{ "release_age": { "file": "ages.json", "key": "the_age" }, "recorder": null }\n' >"$AGE_DIR/no-cache.json"
AGED_ENV="CI_CD_DEPLOYMENT_CONFIG=$AGE_DIR/no-cache.json" aged bad-age --ages
test "$COMPARE_CODE" -eq 1 || fail "a deployment config with no cache block must fail"
assert_contains "$COMPARE_DIR/bad-age.out" "deployment config $AGE_DIR/no-cache.json: cache must be an object"
printf '{ "release_age": { "file": "ages.json", "key": "the_age" }, %s }\n' "$CACHE_BLOCK" >"$AGE_DIR/no-recorder.json"
AGED_ENV="CI_CD_DEPLOYMENT_CONFIG=$AGE_DIR/no-recorder.json" aged bad-age --ages
test "$COMPARE_CODE" -eq 1 || fail "a deployment config with no recorder key must fail"
assert_contains "$COMPARE_DIR/bad-age.out" "deployment config $AGE_DIR/no-recorder.json: recorder must be null or an object"
AGED_ENV="CI_CD_DEPLOYMENT_CONFIG=$AGE_DIR/missing.json" aged bad-age --ages
assert_contains "$COMPARE_DIR/bad-age.out" "cannot read deployment config"

printf 'test: vulns --fix upgrades what is ready\n'
FIXED_NAME=npm
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"version":"4.17.21","clean":true}')"
base_repo fix-npm "$WITH_FIX"
aged fix-npm --fix
test "$COMPARE_CODE" -eq 0 || fail "--fix must exit 0 when the finding goes"
assert_contains "$UPGRADE_LOG" "npm update lodash --package-lock-only (in $COMPARE_DIR/fix-npm)"
assert_contains "$OSV_LOG" "--all-packages"
assert_contains "$COMPARE_DIR/fix-npm.out" "fixed lodash 4.17.15 → 4.17.21 (package-lock.json)"
assert_json "$COMPARE_DIR/fix-npm.json" 'r.schema === "ci-cd-vulns/v1" && r.findings.length === 0 && r.fixes[0].outcome === "fixed" && r.fixes[0].to === "4.17.21"'

FIXED_NAME=pnpm
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"lockfile":"pnpm-lock.yaml","version":"4.17.21","clean":true}')"
base_repo fix-pnpm '{"lockfile":"pnpm-lock.yaml","fixed":"4.17.21"}'
aged fix-pnpm --fix
test "$COMPARE_CODE" -eq 0 || fail "--fix must fix a pnpm finding"
assert_contains "$UPGRADE_LOG" "pnpm update lodash --lockfile-only --no-save (in $COMPARE_DIR/fix-pnpm)"

FIXED_NAME=uv
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"lockfile":"assistant/uv.lock","ecosystem":"PyPI","package":"aiohttp","version":"3.14.4","clean":true}')"
base_repo fix-uv "$UV_FINDING"
printf 'exclude-newer = "7 days"\n' >"$COMPARE_DIR/fix-uv/uv.toml"
mkdir "$COMPARE_DIR/fix-uv/assistant"
aged fix-uv --fix
test "$COMPARE_CODE" -eq 0 || fail "--fix must fix a uv finding"
assert_contains "$UPGRADE_LOG" "uv lock --upgrade-package aiohttp (in $COMPARE_DIR/fix-uv/assistant)"
assert_contains "$COMPARE_DIR/fix-uv.out" "fixed aiohttp 3.14.3 → 3.14.4 (assistant/uv.lock)"

# Nothing ready: exit 0, nothing changes, each finding is reported.
for case in \
  'young:{"package":"young-pkg","fixed":"4.17.21"}' \
  "watching:{\"published\":\"$FUTURE\"}" \
  "decide:$NO_FIX" \
  'unknown:{"package":"young-pkg-gone","fixed":"4.17.21"}'; do
  state=${case%%:*}
  : >"$UPGRADE_LOG"
  base_repo "wait-$state" "${case#*:}"
  aged "wait-$state" --fix
  assert_no_upgrade "$state"
  test "$COMPARE_CODE" -eq 0 || fail "--fix with a $state finding must exit 0"
  assert_contains "$COMPARE_DIR/wait-$state.out" "waiting "
  assert_contains "$COMPARE_DIR/wait-$state.out" " $state"
  assert_json "$COMPARE_DIR/wait-$state.json" "r.fixes[0].outcome === \"waiting\" && r.fixes[0].fix_state === \"$state\""
done
base_repo wait-no-age "$WITH_FIX"
AGED_ENV=FAKE_NPM_AGE=null aged wait-no-age --fix
assert_no_upgrade no-age
test "$COMPARE_CODE" -eq 0 || fail "--fix with a no-age finding must exit 0"
assert_contains "$COMPARE_DIR/wait-no-age.out" "waiting lodash no-age"

# Below fail_on is left alone, and --fail-on moves that line.
base_repo below-fail-on '{"score":"5.3","fixed":"4.17.21"}'
aged below-fail-on --fix
assert_no_upgrade "below fail_on"
assert_contains "$COMPARE_DIR/below-fail-on.out" "waiting lodash ready"
FIXED_NAME=medium
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"version":"4.17.21","clean":true}')"
base_repo fail-on-medium '{"score":"5.3","fixed":"4.17.21"}'
aged fail-on-medium --fix --fail-on medium
assert_contains "$UPGRADE_LOG" "npm update lodash --package-lock-only (in $COMPARE_DIR/fail-on-medium)"
: >"$UPGRADE_LOG"

# A package being upgraded is listed once, whatever its lesser advisories say.
FIXED_NAME=lesser
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"version":"4.17.21","clean":true}')"
base_repo fix-lesser "$WITH_FIX" '{"ids":["GHSA-bbbb-bbbb-bbbb"],"score":"5.3","fixed":"4.17.21"}'
aged fix-lesser --fix
assert_json "$COMPARE_DIR/fix-lesser.json" 'r.fixes.length === 1 && r.fixes[0].outcome === "fixed"'

# Clean: nothing to do.
base_repo fix-clean
aged fix-clean --fix
test "$COMPARE_CODE" -eq 0 || fail "--fix on a clean repo must exit 0"
assert_contains "$COMPARE_DIR/fix-clean.out" "nothing to fix"

# A scan that never ran says nothing was fixed; bl would close the story as "no change needed".
printf 'test: vulns --fix fails when the scan was skipped\n'
base_repo fix-skipped "$WITH_FIX"
AGED_ENV="FAKE_OSV_DOWNLOAD_FAIL=1 FAKE_OSV_NO_DB=1" aged fix-skipped --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix must fail when the scan was skipped"
assert_contains "$COMPARE_DIR/fix-skipped.out" "the scan did not run"

# An upgrade that leaves the finding, or a package the manifest holds, fails it.
base_repo fix-left "$WITH_FIX"
aged fix-left --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix must fail when the finding stays"
assert_contains "$COMPARE_DIR/fix-left.out" "failed lodash"
assert_json "$COMPARE_DIR/fix-left.json" 'r.fixes[0].outcome === "failed" && r.findings.length === 1'

base_repo fix-other-version "$WITH_FIX"
FIXED_NAME=still
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"version":"4.17.16","fixed":"4.17.21"}')"
printf '{ "dependencies": { "lodash": "^4.17.15" } }\n' >"$COMPARE_DIR/fix-other-version/package.json"
aged fix-other-version --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix must fail when a lower version moved but stays vulnerable"
assert_contains "$COMPARE_DIR/fix-other-version.out" "failed lodash"

base_repo fix-failed "$WITH_FIX"
AGED_ENV=FAKE_UPGRADE_FAIL=1 aged fix-failed --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix must fail when the upgrade fails"
assert_contains "$COMPARE_DIR/fix-failed.out" "fake upgrade failure"
assert_contains "$COMPARE_DIR/fix-failed.out" "failed lodash"

base_repo fix-pinned "$WITH_FIX"
printf '{ "dependencies": { "lodash": "4.17.15" } }\n' >"$COMPARE_DIR/fix-pinned/package.json"
aged fix-pinned --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix must fail on a pinned package"
assert_contains "$COMPARE_DIR/fix-pinned.out" "lodash pinned in package.json"
assert_json "$COMPARE_DIR/fix-pinned.json" 'r.fixes[0].outcome === "pinned" && r.fixes[0].manifest === "package.json"'

base_repo fix-uv-pinned "$UV_FINDING"
mkdir "$COMPARE_DIR/fix-uv-pinned/assistant"
printf 'exclude-newer = "7 days"\n' >"$COMPARE_DIR/fix-uv-pinned/uv.toml"
cat >"$COMPARE_DIR/fix-uv-pinned/assistant/uv.lock" <<'EOF'
[[package]]
name = "assistant"
version = "0.1.0"
source = { virtual = "." }
dependencies = [{ name = "aiohttp" }]
EOF
aged fix-uv-pinned --fix
test "$COMPARE_CODE" -eq 1 || fail "--fix must fail on a pinned uv package"
assert_contains "$COMPARE_DIR/fix-uv-pinned.out" "aiohttp pinned in pyproject.toml"

# --lockfile scopes both the upgrades and the report; the manifest is untouched.
: >"$UPGRADE_LOG"
FIXED_NAME=scope
AGED_ENV="FAKE_UPGRADE_RESULT=$(fixed_result '{"lockfile":"a/package-lock.json","fixed":"4.17.21"}' '{"lockfile":"b/package-lock.json","version":"4.17.21","clean":true}')"
base_repo fix-scope '{"lockfile":"a/package-lock.json","fixed":"4.17.21"}' '{"lockfile":"b/package-lock.json","fixed":"4.17.21"}'
mkdir "$COMPARE_DIR/fix-scope/a" "$COMPARE_DIR/fix-scope/b"
printf '{ "dependencies": {} }\n' >"$COMPARE_DIR/fix-scope/b/package.json"
aged fix-scope --fix --lockfile b/package-lock.json
test "$COMPARE_CODE" -eq 0 || fail "--fix --lockfile must fix that lock file"
assert_contains "$UPGRADE_LOG" "(in $COMPARE_DIR/fix-scope/b)"
if grep -q "fix-scope/a)" "$UPGRADE_LOG"; then
  fail "--fix --lockfile must leave other lock files alone"
fi
assert_contains "$COMPARE_DIR/fix-scope.out" "fixed lodash 4.17.15 → 4.17.21 (b/package-lock.json)"
assert_json "$COMPARE_DIR/fix-scope.json" 'r.fixes.length === 1 && r.findings.length === 1'
if run_vulns vulns-medium "$(fresh_cache lockfile-alone)" --lockfile a >/tmp/ci-cd-vulns-lockfile.out 2>&1; then
  fail "--lockfile without --fix must fail"
fi
assert_contains /tmp/ci-cd-vulns-lockfile.out "--lockfile needs --fix"

printf 'test: gate holds a gate_on_aged_fix ecosystem to the age\n'
GATE_CONFIG="$ROOT/tests/fixtures/gate-vulns-failing/.ci-cd.json"
# Runs the gate on a repo; sets COMPARE_CODE, output in $name.out.
gate_aged() {
  name=$1
  shift
  cp "$GATE_CONFIG" "$COMPARE_DIR/$name/"
  set +e
  env "$@" PATH="$FIX_PATH" XDG_CACHE_HOME="$(fresh_cache "gate-$name")" "$ROOT/bin/ci" gate \
    --working-directory "$COMPARE_DIR/$name" --target local --platform linux/amd64 >"$COMPARE_DIR/$name.out" 2>&1
  COMPARE_CODE=$?
  set -e
}

base_repo overdue "$GO_FIX"
gate_aged overdue $FIX_ENV
test "$COMPARE_CODE" -eq 1 || fail "gate must block an overdue finding"
assert_contains "$COMPARE_DIR/overdue.out" "1 overdue finding(s), with a fix at least 7 days old"
assert_contains "$COMPARE_DIR/overdue.out" "gate failed on 'vulns' (1)"
assert_contains "$COMPARE_DIR/overdue.out" "0 new, 1 existing"
assert_contains "$REGISTRY_LOG" "https://proxy.golang.org/golang.org/x/net/@v/v0.38.0.info"
if grep -q "new finding(s)" "$COMPARE_DIR/overdue.out"; then
  fail "an overdue finding is its own group"
fi

aged overdue --ages
assert_blocks overdue
assert_state overdue overdue

: >"$REGISTRY_LOG"
for case in "young:$GO_YOUNG" "no-fix:$GO_NO_FIX" "lookup-failed:$GO_UNKNOWN"; do
  kind=${case%%:*}
  base_repo "overdue-$kind" "${case#*:}"
  gate_aged "overdue-$kind" $FIX_ENV
  test "$COMPARE_CODE" -eq 0 || fail "gate must pass an existing Go finding ($kind)"
  assert_contains "$COMPARE_DIR/overdue-$kind.out" "gate passed"
done

# An overdue finding below fail_on is not one.
base_repo overdue-medium '{"lockfile":"go.mod","ecosystem":"Go","package":"golang.org/x/net","version":"0.37.0","fixed":"0.38.0","score":"5.3"}'
gate_aged overdue-medium $FIX_ENV
test "$COMPARE_CODE" -eq 0 || fail "gate must pass a finding below fail_on"
aged overdue-medium --ages
assert_state overdue-medium ready

# A branch that removes a finding the base has passes; a new finding still blocks.
base_repo overdue-removes "$GO_FIX" "$GO_YOUNG"
commit_findings "$COMPARE_DIR/overdue-removes" "$GO_FIX"
gate_aged overdue-removes $FIX_ENV
test "$COMPARE_CODE" -eq 0 || fail "gate must pass a branch that removes a finding"
assert_contains "$COMPARE_DIR/overdue-removes.out" "gate passed"
aged overdue-removes --ages
assert_contains "$COMPARE_DIR/overdue-removes.out" "this branch removes a finding the base has"
assert_passes overdue-removes

base_repo overdue-removes-adds "$GO_FIX" "$GO_YOUNG"
commit_findings "$COMPARE_DIR/overdue-removes-adds" "$GO_FIX" '{"lockfile":"go.mod","ecosystem":"Go","package":"golang.org/x/added","version":"1.0.0"}'
gate_aged overdue-removes-adds $FIX_ENV
test "$COMPARE_CODE" -eq 1 || fail "gate must still block what a branch adds"

# No deployment config: the gate is as it was, and asks no registry.
: >"$REGISTRY_LOG"
base_repo overdue-no-config "$GO_FIX"
gate_aged overdue-no-config FAKE_REGISTRY_LOG="$REGISTRY_LOG"
test "$COMPARE_CODE" -eq 0 || fail "gate without a deployment config must pass an existing finding"
assert_no_registry "gate without a deployment config"

# An ecosystem the deployment does not list asks no registry at the gate.
base_repo gate-npm "$WITH_FIX"
gate_aged gate-npm $FIX_ENV
test "$COMPARE_CODE" -eq 0 || fail "gate must pass an existing npm finding"
assert_no_registry "gate on an unlisted ecosystem"

# --fix leaves overdue findings to whatever updates that ecosystem.
: >"$UPGRADE_LOG"
base_repo overdue-fix "$GO_FIX"
aged overdue-fix --fix
assert_no_upgrade overdue
test "$COMPARE_CODE" -eq 0 || fail "--fix must not fail on an overdue finding"
assert_contains "$COMPARE_DIR/overdue-fix.out" "waiting golang.org/x/net overdue"

printf 'test: a coverage figure prints cut to two decimals, never over its value\n'
# For every share of up to 1000 lines, the printed figure is the exact
# percentage cut to two decimals, computed in integers.
node --input-type=module -e '
  const { formatPercent } = await import(process.argv[1]);
  for (let lines = 1; lines <= 1000; lines += 1) {
    for (let covered = 0; covered <= lines; covered += 1) {
      const hundredths = (covered * 10000 - ((covered * 10000) % lines)) / lines;
      const printed = formatPercent((covered * 100) / lines);
      if (printed !== `${hundredths / 100}%`) {
        console.error(`${covered} of ${lines} lines printed as ${printed}, not ${hundredths / 100}%`);
        process.exit(1);
      }
    }
  }
  for (const [figure, printed] of [[1e-7, "0%"], [0.00999, "0%"], [100, "100%"], [99.999, "99.99%"]]) {
    if (formatPercent(figure) !== printed) {
      console.error(`${figure} printed as ${formatPercent(figure)}, not ${printed}`);
      process.exit(1);
    }
  }
' "$ROOT/lib/coverage.mjs" || fail "formatPercent must cut each figure to two decimals"

printf 'test: a version 2 gate runs its stages in the full and the fast mode\n'
(
  STAGES_DIR="$TMP_ROOT/stages"
  mkdir -p "$STAGES_DIR/tmp"
  # The vulns stage scans with the fake osv-scanner, which finds no lockfiles.
  # The coverage stage runs the fake diff-cover, whose figures `covered` sets.
  PATH="$ROOT/tests/fixtures/coverage-tools/bin:$OSV_PATH"
  XDG_CACHE_HOME=$(fresh_cache stages)
  FAKE_DIFF_COVER_DIR="$STAGES_DIR/diff-cover"
  export PATH XDG_CACHE_HOME FAKE_DIFF_COVER_DIR
  mkdir -p "$FAKE_DIFF_COVER_DIR"
  # The fake diff-cover reports $1 of 100 changed lines and $2 of 100 lines in
  # total as covered, also for each report on its own, and forgets the
  # arguments of earlier runs.
  covered() {
    printf '{"total_num_lines": 100, "total_num_violations": %s}\n' $((100 - $1)) >|"$FAKE_DIFF_COVER_DIR/changed.json"
    printf '{"total_num_lines": 100, "total_num_violations": %s}\n' $((100 - $2)) >|"$FAKE_DIFF_COVER_DIR/total.json"
    rm -f "$FAKE_DIFF_COVER_DIR/unit.json" "$FAKE_DIFF_COVER_DIR/integration.json"
    : >|"$FAKE_DIFF_COVER_DIR/args"
  }
  covered 100 100
  # Makes the repo $1 from the fixture $2, with origin/main and origin/HEAD on
  # its first commit.
  v2_repo() {
    cp -R "$ROOT/tests/fixtures/$2" "$STAGES_DIR/$1"
    git init -q -b main "$STAGES_DIR/$1"
    git_commit "$STAGES_DIR/$1" init
    git -C "$STAGES_DIR/$1" update-ref refs/remotes/origin/main HEAD
    git -C "$STAGES_DIR/$1" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
  }
  # Writes the deployment config $2 in the directory $1, with the cache
  # location $3, the run log $4 (default runs) and no recorder, and its
  # release-age policy, policy.json, beside it.
  deployment_config() {
    mkdir -p "$1"
    printf '{ "releaseAge": "7 days" }\n' >|"$1/policy.json"
    printf '{ "release_age": { "file": "policy.json", "key": "releaseAge" }, "cache": { "location": "%s", "keep_days": 30, "run_log": "%s" }, "recorder": null }\n' \
      "$3" "${4:-runs}" >|"$1/$2"
  }
  # The last record of the run log $1 has the values of gate.json $3, of the
  # project $2, and its schema accepts it. $4 names the stages that the config
  # declares with units, with a space between two names. Each of them counts
  # the units that ran and that were reused, 0 when it did not start; a stage
  # without units has null for both.
  assert_last_record() {
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const { validateRunRecord } = await import(process.argv[1]);
      const record = JSON.parse(readFileSync(process.argv[2], "utf8").trimEnd().split("\n").at(-1));
      const gate = JSON.parse(readFileSync(process.argv[4], "utf8"));
      const errors = await validateRunRecord(record);
      const withUnits = (process.argv[5] ?? "").split(" ").filter(Boolean);
      const count = (name, units, cache) =>
        withUnits.includes(name) ? (units ?? []).filter((unit) => unit.cache === cache).length : null;
      const want = {
        schema: "ci-cd-run/v1", finished: gate.finished, repo: process.argv[3], entry_point: gate.entry_point,
        mode: gate.mode, commit: gate.commit, tree: gate.cache.tree, environment: gate.cache.environment,
        verdict: gate.verdict, cache: { status: gate.cache.status, reason: gate.cache.reason },
        stages: gate.stages.map(({ name, status, cache, seconds, saved_seconds, units }) => ({
          name, status, cache, seconds, saved_seconds,
          units_ran: count(name, units, "ran"), units_reused: count(name, units, "reused"),
        })),
      };
      if (errors.length > 0 || JSON.stringify(record) !== JSON.stringify(want)) {
        console.error([...errors, JSON.stringify(record), JSON.stringify(want)].join("\n"));
        process.exit(1);
      }
    ' "$ROOT/lib/schemas.mjs" "$1" "$2" "$3" "${4:-}" || fail "the last record of $1 must have the values of $3"
  }
  # Applies the JS statements $2 to the repo $1's .ci-cd.json, as `c`.
  edit_config() {
    node -e '
      const fs = require("node:fs");
      const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      eval(process.argv[2]);
      fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
    ' "$STAGES_DIR/$1/.ci-cd.json" "$2"
  }
  # Runs `ci gate $2...` in the repo $1; sets V2_CODE, the output in $1.out,
  # HEAD and RESULT, the gate.json of HEAD.
  v2_gate() {
    repo=$1
    shift
    set +e
    "$ROOT/bin/ci" gate --working-directory "$STAGES_DIR/$repo" "$@" >|"$STAGES_DIR/$repo.out" 2>&1
    V2_CODE=$?
    set -e
    HEAD=$(git -C "$STAGES_DIR/$repo" rev-parse HEAD)
    RESULT="$STAGES_DIR/$repo/.git/ci-cd/gate/$HEAD/gate.json"
  }
  assert_code() {
    test "$V2_CODE" -eq "$1" || fail "$2 must exit $1, got $V2_CODE: $(cat "$STAGES_DIR/$repo.out")"
  }
  assert_gate_schema() {
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const { validateGate } = await import(process.argv[1]);
      const errors = await validateGate(JSON.parse(readFileSync(process.argv[2], "utf8")));
      if (errors.length > 0) {
        console.error(errors.join("\n"));
        process.exit(1);
      }
    ' "$ROOT/lib/schemas.mjs" "$1" || fail "$1 must match schema/ci-cd-gate.schema.json"
  }
  # gate.json at $1 lists the stages $2, as name:status, in order.
  assert_stages() {
    assert_json "$1" "r.stages.map((s) => s.name + ':' + s.status).join(' ') === '$2'"
  }
  # Line $1 of the fake diff-cover's arguments in the directory $2 (default
  # FAKE_DIFF_COVER_DIR), with each run's own reports directory (<dir>.run-XXXXXX)
  # named as the reports directory it becomes.
  diff_cover_args() {
    sed -n "$1p" "${2:-$FAKE_DIFF_COVER_DIR}/args" | sed -E 's/[.]run-[A-Za-z0-9]{6}//g'
  }
  # The arguments of a diff-cover run that counts every line: a comparison with git's empty tree.
  EMPTY_TREE_COMPARE='--compare-branch=4b825dc642cb6eb9a060e54bf8d69288fbee4904 --diff-range-notation=..'

  # Full mode: every stage runs past the failed lint, in order; each skip prints its reason.
  v2_repo full gate-v2-full
  covered 69 80
  v2_gate full --mode full
  assert_code 1 "a full gate with a failed stage"
  assert_gate_schema "$RESULT"
  assert_stages "$RESULT" 'setup:pass lint:fail typecheck:skip unit:pass integration:pass e2e:skip coverage:fail vulns:pass'
  assert_json "$RESULT" "r.mode === 'full' && r.verdict === 'fail' && r.over_budget === null && r.commit === '$HEAD'"
  assert_json "$RESULT" "r.stages[1].exit_code === 3 && r.stages[2].reason === 'no type checker: the fixture is plain shell'"
  assert_json "$RESULT" "r.stages[2].seconds === null && r.stages[2].exit_code === null && r.stages[3].exit_code === 0"
  assert_json "$RESULT" "r.vulns.schema === 'ci-cd-vulns/v1' && r.vulns.status === 'no-lockfiles' && r.stages[7].exit_code === 0"
  assert_json "$RESULT" "r.flakes.length === 0 && r.quarantined.length === 0 && r.coverage.changed_lines === 69"
  for line in 'stage-ran-setup' 'stage-ran-unit' 'stage-ran-integration' \
    'ci-cd: stage typecheck: skip: no type checker: the fixture is plain shell' \
    'ci-cd: stage e2e: skip: no browser or CLI flow to drive' \
    'ci-cd: coverage: changed lines 69% (threshold 70%), total 80% (floor 60%)' \
    "ci-cd: gate failed on 'lint', 'coverage'" \
    "ci-cd: gate result: $RESULT"; do
    assert_contains "$STAGES_DIR/full.out" "$line"
  done
  order=$(grep -oE '^ci-cd: stage [a-z0-9]+' "$STAGES_DIR/full.out" | cut -d ' ' -f 3 | uniq | tr '\n' ' ')
  test "$order" = 'setup lint typecheck unit integration e2e coverage vulns ' || fail "the stages must run in order: $order"
  # The reports, by stage; a .info report is LCOV.
  for file in unit/junit.xml unit/coverage.lcov integration/junit.xml integration/coverage.lcov; do
    assert_file_exists "$(dirname "$RESULT")/$file"
  done
  # The check record keeps its shape, with the started stages in steps.
  assert_json "$STAGES_DIR/full/.git/ci-cd/checks/$HEAD.json" \
    "r.by === 'gate' && r.verdict === 'fail' && r.exit_code === 1 && r.error === null && r.vulns.schema === 'ci-cd-vulns/v1'"
  assert_json "$STAGES_DIR/full/.git/ci-cd/checks/$HEAD.json" \
    "JSON.stringify(r.steps) === JSON.stringify(['setup', 'lint', 'unit', 'integration', 'coverage', 'vulns'])"

  # With CI_ARTIFACTS_DIR, the reports directory is $CI_ARTIFACTS_DIR/gate.
  (
    export CI_ARTIFACTS_DIR="$STAGES_DIR/artifacts"
    v2_gate full --mode full
    assert_code 1 "a full gate with CI_ARTIFACTS_DIR"
    assert_gate_schema "$CI_ARTIFACTS_DIR/gate/gate.json"
    assert_file_exists "$CI_ARTIFACTS_DIR/gate/integration/coverage.lcov"
  ) || exit 1
  # The published reports directory follows the umask, in both places, so
  # another user (an artifact upload) can read it.
  (
    umask 002
    v2_gate full --mode full
    test "$(stat -c %a "$(dirname "$RESULT")")" = 775 ||
      fail "the reports directory must follow the umask: $(stat -c %a "$(dirname "$RESULT")")"
    export CI_ARTIFACTS_DIR="$STAGES_DIR/artifacts-umask"
    v2_gate full --mode full
    test "$(stat -c %a "$CI_ARTIFACTS_DIR/gate")" = 775 ||
      fail "\$CI_ARTIFACTS_DIR/gate must follow the umask: $(stat -c %a "$CI_ARTIFACTS_DIR/gate")"
  ) || exit 1
  # A file or a symlink at $CI_ARTIFACTS_DIR/gate fails the gate before any stage.
  (
    export CI_ARTIFACTS_DIR="$STAGES_DIR/artifacts-not-dir"
    mkdir -p "$CI_ARTIFACTS_DIR/elsewhere"
    for make in ': >"$CI_ARTIFACTS_DIR/gate"' 'ln -s elsewhere "$CI_ARTIFACTS_DIR/gate"'; do
      rm -f "$CI_ARTIFACTS_DIR/gate"
      eval "$make"
      v2_gate full --mode full
      assert_code 1 "a gate whose reports directory is not a directory ($make)"
      assert_contains "$STAGES_DIR/full.out" "ci-cd: the gate's reports directory $CI_ARTIFACTS_DIR/gate is not a directory"
      assert_not_contains 'stage-ran-' "$STAGES_DIR/full.out"
    done
  ) || exit 1
  # Without git and CI_ARTIFACTS_DIR, there is no place for the reports.
  if "$ROOT/bin/ci" gate --working-directory "$ROOT/tests/fixtures/gate-v2-full" >"$STAGES_DIR/no-place.out" 2>&1; then
    fail "a version 2 gate without a place for its reports must fail"
  fi
  assert_contains "$STAGES_DIR/no-place.out" "ci-cd: the gate's reports need a git checkout or CI_ARTIFACTS_DIR: "
  assert_not_contains 'stage-ran-' "$STAGES_DIR/no-place.out"

  # A pass writes gate.json too. Without --mode and without a push, the gate is full.
  edit_config full 'c.stages.lint.commands = ["echo stage-ran-lint"]; c.stages.coverage = { skip: "no coverage in this case" }'
  v2_gate full
  assert_code 0 "a full gate whose stages pass"
  assert_gate_schema "$RESULT"
  assert_stages "$RESULT" 'setup:pass lint:pass typecheck:skip unit:pass integration:pass e2e:skip coverage:skip vulns:pass'
  assert_json "$RESULT" "r.verdict === 'pass' && r.mode === 'full'"
  assert_contains "$STAGES_DIR/full.out" "ci-cd: gate passed"

  # A failed test stage keeps the reports it wrote.
  edit_config full 'c.stages.unit.commands.push("exit 4")'
  v2_gate full
  assert_code 1 "a failed unit stage"
  assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].exit_code === 4"
  assert_file_exists "$(dirname "$RESULT")/unit/coverage.lcov"
  # A stage whose commands pass fails without its report, even when an earlier run left one.
  edit_config full 'c.stages.unit.commands.splice(-2)'
  v2_gate full
  assert_code 1 "a unit stage without its coverage report"
  assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].exit_code === 0"
  assert_contains "$STAGES_DIR/full.out" "ci-cd: stage unit: its commands passed, and a report is missing: reports/unit.lcov"
  assert_not_contains 'running it once more' "$STAGES_DIR/full.out"

  # The coverage stage: changed lines at the threshold pass, one under it fails.
  v2_repo cov gate-v2-full
  edit_config cov 'c.stages.lint.commands = ["true"]; c.stages.coverage.exclude = ["app/vendor/**", "gen/**"]'
  git_commit "$STAGES_DIR/cov" exclude
  cov_base=$(git -C "$STAGES_DIR/cov" rev-parse origin/main)
  covered 70 60
  v2_gate cov --mode full
  assert_code 0 "changed lines at the threshold and a total at the floor"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "JSON.stringify(r.coverage) === JSON.stringify({ changed_lines: 70, threshold: 70, total: 60, floor: 60 })"
  assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: changed lines 70% (threshold 70%), total 60% (floor 60%)'
  # Both runs get every collected report, every exclude glob and the ignore
  # options; the first compares with the base, the second with the empty tree.
  cov_reports="$(dirname "$RESULT")/unit/coverage.lcov $(dirname "$RESULT")/integration/coverage.lcov"
  cov_options='--exclude app/vendor/** gen/** --ignore-staged --ignore-unstaged'
  test "$(diff_cover_args 1)" = \
    "$cov_reports $cov_options --compare-branch=$cov_base --format json:$(dirname "$RESULT")/coverage/changed.json" ||
    fail "the changed-line run's arguments: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  test "$(diff_cover_args 2)" = \
    "$cov_reports $cov_options $EMPTY_TREE_COMPARE --format json:$(dirname "$RESULT")/coverage/total.json" ||
    fail "the total run's arguments: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  assert_file_exists "$(dirname "$RESULT")/coverage/total.json"

  covered 69 100
  v2_gate cov --mode full
  assert_code 1 "changed lines under the threshold"
  assert_gate_schema "$RESULT"
  assert_stages "$RESULT" 'setup:pass lint:pass typecheck:skip unit:pass integration:pass e2e:skip coverage:fail vulns:pass'
  assert_json "$RESULT" "r.coverage.changed_lines === 69 && r.coverage.total === 100"
  assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: changed lines under the threshold'

  # A total under the floor fails; the output names both figures and both limits.
  covered 100 59
  v2_gate cov --mode full
  assert_code 1 "a total under the floor"
  assert_json "$RESULT" "JSON.stringify(r.coverage) === JSON.stringify({ changed_lines: 100, threshold: 70, total: 59, floor: 60 })"
  assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: changed lines 100% (threshold 70%), total 59% (floor 60%)'
  assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: total under the floor'
  assert_not_contains 'under the threshold' "$STAGES_DIR/cov.out"

  # A figure is lines covered over lines counted, never rounded up to the
  # limit; no changed line counted is 100%.
  covered 100 100
  printf '{"total_num_lines": 1000, "total_num_violations": 301}\n' >|"$FAKE_DIFF_COVER_DIR/changed.json"
  v2_gate cov --mode full
  assert_code 1 "69.9% of the changed lines"
  assert_json "$RESULT" "r.coverage.changed_lines === 69.9 && r.coverage.total === 100"
  assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: changed lines 69.9% (threshold 70%), total 100% (floor 60%)'
  # a figure equal to a one-decimal floor prints as the floor, and one just
  # under it prints under it, for the changed lines and for the total.
  edit_config cov 'c.stages.coverage.changed_lines = 70.1; c.stages.coverage.floor = 70.1'
  # Each row: the figure that differs from 701 of 1000 lines, its lines covered
  # and counted, the exit code, and the two figures as the stage prints them.
  for row in 'changed 701 1000 0 70.1% 70.1%' 'changed 70099 100000 1 70.09% 70.1%' 'total 70099 100000 1 70.1% 70.09%'; do
    set -- $row
    covered 100 100
    printf '{"total_num_lines": 1000, "total_num_violations": 299}\n' >|"$FAKE_DIFF_COVER_DIR/changed.json"
    cp "$FAKE_DIFF_COVER_DIR/changed.json" "$FAKE_DIFF_COVER_DIR/total.json"
    printf '{"total_num_lines": %s, "total_num_violations": %s}\n' "$3" $(($3 - $2)) >|"$FAKE_DIFF_COVER_DIR/$1.json"
    v2_gate cov --mode full
    assert_code "$4" "$2 of $3 $1 lines at a limit of 70.1"
    assert_contains "$STAGES_DIR/cov.out" "ci-cd: coverage: changed lines $5 (threshold 70.1%), total $6 (floor 70.1%)"
  done
  git -C "$STAGES_DIR/cov" checkout -q -- .ci-cd.json
  printf '{"total_num_lines": 0, "total_num_violations": 0}\n' >|"$FAKE_DIFF_COVER_DIR/changed.json"
  v2_gate cov --mode full
  assert_code 0 "no changed line counted"
  assert_json "$RESULT" "r.coverage.changed_lines === 100"
  # With two reports, each one counts on its own too.
  test "$(diff_cover_args 3)" = \
    "$(dirname "$RESULT")/unit/coverage.lcov $cov_options $EMPTY_TREE_COMPARE --format json:$(dirname "$RESULT")/coverage/total-unit.json" ||
    fail "the unit report's own run: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  test "$(diff_cover_args 4 | cut -d' ' -f1)" = "$(dirname "$RESULT")/integration/coverage.lcov" ||
    fail "the integration report's own run: $(cat "$FAKE_DIFF_COVER_DIR/args")"

  # coverage passes when diff-cover prints more than 1 MiB: Node's default
  # output limit for a child process would kill it.
  covered 100 100
  head -c 2097152 /dev/zero | tr '\0' x >|"$FAKE_DIFF_COVER_DIR/stdout"
  v2_gate cov --mode full
  rm "$FAKE_DIFF_COVER_DIR/stdout"
  assert_code 0 "a diff-cover that prints 2 MiB"
  assert_json "$RESULT" "r.coverage.changed_lines === 100 && r.coverage.total === 100"

  # Coverage fails when the total counts no line, whatever the floor, and when
  # one stage's report counts no line while the other's does.
  counts_no_line() {
    covered 100 100
    printf '{"total_num_lines": 0, "total_num_violations": 0}\n' >|"$FAKE_DIFF_COVER_DIR/$1.json"
    v2_gate cov --mode full
    assert_code 1 "$2"
    assert_stages "$RESULT" 'setup:pass lint:pass typecheck:skip unit:pass integration:pass e2e:skip coverage:fail vulns:pass'
    assert_json "$RESULT" "r.coverage === null"
    assert_contains "$STAGES_DIR/cov.out" "$3"
  }
  counts_no_line total "a total that counts no line" 'ci-cd: coverage: the total counts no line: '
  edit_config cov 'c.stages.coverage.floor = 0'
  counts_no_line total "a total that counts no line, at floor 0" 'ci-cd: coverage: the total counts no line: '
  git -C "$STAGES_DIR/cov" checkout -q -- .ci-cd.json
  counts_no_line unit "a unit report that counts no line" \
    "ci-cd: coverage: the unit stage's coverage report counts no line: "
  counts_no_line integration "an integration report that counts no line" \
    "ci-cd: coverage: the integration stage's coverage report counts no line: "

  # A push compares the changed lines with the remote's old tip.
  covered 100 100
  (
    export PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature PRE_COMMIT_TO_REF="$(git -C "$STAGES_DIR/cov" rev-parse HEAD)"
    export PRE_COMMIT_FROM_REF="$PRE_COMMIT_TO_REF"
    v2_gate cov --mode full
    assert_code 0 "a pushed full gate"
    assert_contains "$FAKE_DIFF_COVER_DIR/args" "--compare-branch=$PRE_COMMIT_FROM_REF "
  ) || exit 1

  # No collected coverage report fails the stage, and diff-cover never runs.
  covered 100 100
  edit_config cov 'c.stages.unit = { skip: "none" }; c.stages.integration = { skip: "none" }'
  v2_gate cov --mode full
  assert_code 1 "a coverage stage without a report"
  assert_stages "$RESULT" 'setup:pass lint:pass typecheck:skip unit:skip integration:skip e2e:skip coverage:fail vulns:pass'
  assert_json "$RESULT" "r.coverage === null"
  assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: no test stage collected a coverage report in this run'
  test ! -s "$FAKE_DIFF_COVER_DIR/args" || fail "diff-cover must not run without a report"
  git -C "$STAGES_DIR/cov" checkout -q -- .ci-cd.json

  # A missing diff-cover is a hard error that names it.
  (
    PATH="$ROOT/tests/fixtures/osv-tools/bin:$(dirname "$(command -v node)"):/usr/bin:/bin"
    v2_gate cov --mode full
    assert_code 1 "a coverage stage without diff-cover"
    assert_stages "$RESULT" 'setup:pass lint:pass typecheck:skip unit:pass integration:pass e2e:skip coverage:fail vulns:pass'
    assert_contains "$STAGES_DIR/cov.out" 'ci-cd: coverage: diff-cover is not on PATH. Install it: uv tool install diff-cover.'
  ) || exit 1

  # ci check runs the full gate, also when a push started it.
  v2_repo checked gate-v2-fast
  set +e
  env TMPDIR="$STAGES_DIR/tmp" PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature \
    "$ROOT/bin/ci" check HEAD --working-directory "$STAGES_DIR/checked" >"$STAGES_DIR/checked.out" 2>&1
  set -e
  HEAD=$(git -C "$STAGES_DIR/checked" rev-parse HEAD)
  assert_gate_schema "$STAGES_DIR/checked/.git/ci-cd/gate/$HEAD/gate.json"
  assert_json "$STAGES_DIR/checked/.git/ci-cd/gate/$HEAD/gate.json" "r.mode === 'full' && r.stages.length === 8"
  assert_json "$STAGES_DIR/checked/.git/ci-cd/checks/$HEAD.json" "r.by === 'check' && r.steps[0] === 'setup'"

  # Two runs of one commit do not share reports: a gate that runs while a check
  # waits in its integration stage leaves the check's unit report alone.
  v2_repo shared gate-v2-full
  SHARED_WAIT="$STAGES_DIR/shared-wait"
  mkdir -p "$SHARED_WAIT"
  WAIT_COMMAND='[ -z "${SHARED_WAIT:-}" ] || { : >"$SHARED_WAIT/waiting"; until [ -e "$SHARED_WAIT/go" ]; do sleep 0.1; done; }'
  export WAIT_COMMAND
  edit_config shared 'c.stages.lint.commands = ["true"]; c.stages.integration.commands.unshift(process.env.WAIT_COMMAND)'
  git_commit "$STAGES_DIR/shared" wait
  covered 100 100
  cp -R "$FAKE_DIFF_COVER_DIR" "$STAGES_DIR/diff-cover-check"
  env TMPDIR="$STAGES_DIR/tmp" SHARED_WAIT="$SHARED_WAIT" FAKE_DIFF_COVER_DIR="$STAGES_DIR/diff-cover-check" \
    "$ROOT/bin/ci" check HEAD --working-directory "$STAGES_DIR/shared" >"$STAGES_DIR/shared-check.out" 2>&1 &
  check_pid=$!
  tries=0
  until [ -e "$SHARED_WAIT/waiting" ]; do
    tries=$((tries + 1))
    test "$tries" -lt 100 || fail "the check did not reach its integration stage: $(cat "$STAGES_DIR/shared-check.out")"
    sleep 0.1
  done
  v2_gate shared --mode full
  assert_code 0 "a gate beside a running check"
  : >"$SHARED_WAIT/go"
  set +e
  wait "$check_pid"
  check_code=$?
  set -e
  test "$check_code" -eq 0 || fail "the check beside a gate must pass: $(cat "$STAGES_DIR/shared-check.out")"
  shared_reports="$(dirname "$RESULT")/unit/coverage.lcov $(dirname "$RESULT")/integration/coverage.lcov"
  test "$(diff_cover_args 1 "$STAGES_DIR/diff-cover-check" | cut -d' ' -f1-2)" = "$shared_reports" ||
    fail "the check must pass diff-cover its own two reports: $(cat "$STAGES_DIR/diff-cover-check/args")"
  assert_gate_schema "$RESULT"
  ls "$STAGES_DIR/shared/.git/ci-cd/gate" >|"$STAGES_DIR/shared-gate.ls"
  test "$(cat "$STAGES_DIR/shared-gate.ls")" = "$HEAD" ||
    fail "the runs must leave only the reports directory: $(cat "$STAGES_DIR/shared-gate.ls")"

  # Fast mode: lint, typecheck and unit; setup only when a lockfile changed since the base.
  v2_repo fast gate-v2-fast
  printf 'one\n' >"$STAGES_DIR/fast/notes.txt"
  git_commit "$STAGES_DIR/fast" notes
  v2_gate fast --mode fast
  assert_code 0 "a fast check without a lockfile change"
  assert_gate_schema "$RESULT"
  assert_stages "$RESULT" 'setup:skip lint:pass typecheck:pass unit:pass'
  base=$(git -C "$STAGES_DIR/fast" rev-parse origin/main)
  assert_json "$RESULT" "r.mode === 'fast' && r.verdict === 'pass' && r.over_budget === false"
  assert_json "$RESULT" "r.stages[0].reason === 'no lockfile changed since $(printf '%.12s' "$base")'"
  assert_not_contains 'stage-ran-setup|stage-ran-integration|over the' "$STAGES_DIR/fast.out"
  assert_file_exists "$(dirname "$RESULT")/unit/junit.xml"

  printf 'version 2\n' >|"$STAGES_DIR/fast/deps.lock"
  git_commit "$STAGES_DIR/fast" lockfile
  lockfile_commit=$(git -C "$STAGES_DIR/fast" rev-parse HEAD)
  v2_gate fast --mode fast
  assert_code 0 "a fast check with a lockfile change"
  assert_stages "$RESULT" 'setup:pass lint:pass typecheck:pass unit:pass'
  assert_contains "$STAGES_DIR/fast.out" "stage-ran-setup"

  # A push to a queue repo runs the fast check without --mode. Its base is
  # PRE_COMMIT_FROM_REF when that names a commit, else the merge base.
  printf 'two\n' >>"$STAGES_DIR/fast/notes.txt"
  git_commit "$STAGES_DIR/fast" notes
  pushed=$(git -C "$STAGES_DIR/fast" rev-parse HEAD)
  (
    export PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature PRE_COMMIT_TO_REF="$pushed" PRE_COMMIT_FROM_REF="$lockfile_commit"
    v2_gate fast
    assert_code 0 "a push to a queue repo"
    assert_stages "$RESULT" 'setup:skip lint:pass typecheck:pass unit:pass'
    assert_json "$RESULT" "r.mode === 'fast' && r.stages[0].reason.endsWith('$(printf '%.12s' "$lockfile_commit")')"
    export PRE_COMMIT_FROM_REF=0000000000000000000000000000000000000000
    v2_gate fast
    assert_stages "$RESULT" 'setup:pass lint:pass typecheck:pass unit:pass'
    # pre-push-gate: a push runs the full gate.
    edit_config fast 'c.promotion = "pre-push-gate"'
    v2_gate fast
    assert_json "$RESULT" "r.mode === 'full' && r.stages.length === 8 && r.over_budget === null"
    git -C "$STAGES_DIR/fast" checkout -q -- .ci-cd.json
  ) || exit 1

  # The fast check does not skip setup for an unknown lockfile: a typo, or a
  # path taken from the stage's working directory, not from .ci-cd.json's.
  mkdir -p "$STAGES_DIR/fast/app"
  printf 'v1\n' >"$STAGES_DIR/fast/app/app.lock"
  git_commit "$STAGES_DIR/fast" app-lock
  for setup in 'c.stages.setup.lockfiles = ["nope.lock"]' \
    'c.stages.setup.working_directory = "app"; c.stages.setup.lockfiles = ["app.lock"]'; do
    edit_config fast "$setup"
    v2_gate fast --mode fast
    assert_code 0 "a fast check with an unknown lockfile ($setup)"
    assert_stages "$RESULT" 'setup:pass lint:pass typecheck:pass unit:pass'
    grep -qE '^ci-cd: stage setup runs: no file of [0-9a-f]{12} matches the lockfiles (nope|app)[.]lock$' "$STAGES_DIR/fast.out" ||
      fail "the fast check must say why setup runs: $(cat "$STAGES_DIR/fast.out")"
    git -C "$STAGES_DIR/fast" checkout -q -- .ci-cd.json
  done

  # Fast mode stops at the first failure.
  : >"$STAGES_DIR/fast/typecheck-fails"
  v2_gate fast --mode fast
  assert_code 1 "a fast check with a failed typecheck"
  assert_gate_schema "$RESULT"
  assert_stages "$RESULT" 'setup:pass lint:pass typecheck:fail unit:not_run'
  assert_json "$RESULT" "r.verdict === 'fail' && r.stages[3].seconds === null && r.stages[3].exit_code === null"
  assert_contains "$STAGES_DIR/fast.out" "ci-cd: stage unit: not run (an earlier stage failed)"
  assert_not_contains 'stage-ran-unit' "$STAGES_DIR/fast.out"
  rm "$STAGES_DIR/fast/typecheck-fails"

  # A fast check over its budget says so, and still passes.
  (
    export UNIT_SLEEP=1.5
    v2_gate fast --mode fast --budget-seconds 1
    assert_code 0 "a fast check over its budget"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "r.over_budget === true && r.verdict === 'pass'"
    grep -qE '^ci-cd: fast check took [0-9]+\.[0-9] s, over the 1 s budget$' "$STAGES_DIR/fast.out" ||
      fail "the over-budget line is missing: $(cat "$STAGES_DIR/fast.out")"
  ) || exit 1

  # An interrupted v2 gate starts no further stage or command. $1 is the first
  # command of lint: one whose background child keeps the pipes open, and one
  # that traps the signal and exits 0. Its next command and the typecheck
  # stage would leave a mark.
  v2_repo stop gate-v2-fast
  STOP_MARKS="$STAGES_DIR/stop-marks"
  mkdir -p "$STOP_MARKS"
  export STOP_MARKS
  interrupted_gate() {
    STOP_LINT=$1
    export STOP_LINT
    edit_config stop 'c.stages.lint.commands = [process.env.STOP_LINT, "touch \"$STOP_MARKS/next-command-ran\""];
      c.stages.typecheck.commands = ["touch \"$STOP_MARKS/later-stage-ran\""]'
    "$ROOT/bin/ci" gate --mode full --working-directory "$STAGES_DIR/stop" >|"$STAGES_DIR/stop.out" 2>&1 &
    stop_pid=$!
    tries=0
    until grep -q '^step-started$' "$STAGES_DIR/stop.out"; do
      tries=$((tries + 1))
      test "$tries" -lt 100 || fail "the lint step did not start: $(cat "$STAGES_DIR/stop.out")"
      sleep 0.1
    done
    kill -TERM "$stop_pid"
    set +e
    wait "$stop_pid"
    stop_code=$?
    set -e
    test "$stop_code" -eq 143 || fail "an interrupted gate must exit 143, got $stop_code: $(cat "$STAGES_DIR/stop.out")"
    sleep 1
    test ! -e "$STOP_MARKS/next-command-ran" || fail "an interrupted gate ran the next command: $1"
    test ! -e "$STOP_MARKS/later-stage-ran" || fail "an interrupted gate started a later stage: $1"
  }
  interrupted_gate "(trap '' TERM; printf 'step-%s\\n' started; sleep 2) & sleep 30"
  interrupted_gate "trap 'exit 0' TERM; printf 'step-%s\\n' started; sleep 30 & wait"

  # A signal during the coverage stage starts no further stage, no further
  # diff-cover run, and writes no gate.json and no run record. diff-cover runs
  # synchronously, so ci handles the signal only after it. The diff-cover on
  # PATH signals ci and then $3: it finishes its run, or the signal ends it too
  # (Ctrl-C).
  v2_repo signal gate-v2-full
  edit_config signal 'c.stages.lint.commands = ["true"]'
  mkdir -p "$STAGES_DIR/signal-bin"
  deployment_config "$STAGES_DIR/signal-deployment" config.json cache
  signal_during_coverage() {
    printf '#!/bin/sh\necho run >>"%s"\nkill -%s "$PPID"\n%s\n' "$STAGES_DIR/signal-runs" "$1" "$3" \
      >|"$STAGES_DIR/signal-bin/diff-cover"
    chmod +x "$STAGES_DIR/signal-bin/diff-cover"
    rm -f "$STAGES_DIR/signal-runs"
    covered 100 100
    (
      PATH="$STAGES_DIR/signal-bin:$PATH"
      CI_CD_DEPLOYMENT_CONFIG="$STAGES_DIR/signal-deployment/config.json"
      export CI_CD_DEPLOYMENT_CONFIG
      v2_gate signal --mode full
      assert_code "$2" "a gate signalled during the coverage stage ($1, then $3)"
      test ! -e "$RESULT" || fail "a signalled gate must write no gate.json: $(cat "$STAGES_DIR/signal.out")"
      test ! -e "$STAGES_DIR/signal-deployment/runs" || fail "a signalled gate must append no run record"
    ) || exit 1
    test "$(wc -l <"$STAGES_DIR/signal-runs")" -eq 1 ||
      fail "a signalled gate started another diff-cover run: $(cat "$STAGES_DIR/signal.out")"
    assert_contains "$STAGES_DIR/signal.out" 'ci-cd: stage coverage'
    assert_not_contains 'ci-cd: stage vulns|ci-cd: gate result' "$STAGES_DIR/signal.out"
  }
  signal_during_coverage TERM 143 "exec '$ROOT/tests/fixtures/coverage-tools/bin/diff-cover' \"\$@\""
  signal_during_coverage INT 130 'kill -INT $$'

  # Retry and quarantine. RETRY_CASE picks the unit stage's outcome; see
  # tests/fixtures/gate-v2-retry/unit.sh. Each case starts without the marker
  # file of the flaky test, so the flaky test fails on its first run.
  v2_repo retry gate-v2-retry
  RETRY_MARKER="$STAGES_DIR/retry-marker"
  export RETRY_MARKER
  retry_gate() {
    RETRY_CASE=$1
    export RETRY_CASE
    shift
    rm -f "$RETRY_MARKER"
    v2_gate retry "$@"
    RETRY_REPORTS=$(dirname "$RESULT")/unit
  }
  # A test that fails once and then passes: the stage passes on its rerun, and
  # the test is a flake. The first run's report stays as junit.first.xml.
  retry_gate flaky --mode full
  assert_code 0 "a test that fails once and then passes"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "r.verdict === 'pass' && r.stages[3].status === 'pass' && r.stages[3].reran === true && r.stages[3].exit_code === 0"
  assert_json "$RESULT" "JSON.stringify(r.flakes) === JSON.stringify([{ stage: 'unit', id: 'test/math.test.js::adds' }]) && r.quarantined.length === 0"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: failed; running it once more'
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: flaky test, failed and then passed: test/math.test.js::adds'
  grep -q 'name="adds".*<failure' "$RETRY_REPORTS/junit.first.xml" || fail "junit.first.xml must hold the failed adds"
  assert_not_contains 'name="adds".*<failure' "$RETRY_REPORTS/junit.xml"

  # A test that fails twice fails the stage; it is no flake.
  retry_gate broken --mode full
  assert_code 1 "a test that fails twice"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "r.verdict === 'fail' && r.stages[3].status === 'fail' && r.stages[3].reran === true && r.stages[3].exit_code === 1"
  assert_json "$RESULT" "r.flakes.length === 0 && r.quarantined.length === 0"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: failed tests: test/math.test.js::adds'
  assert_file_exists "$RETRY_REPORTS/junit.first.xml"
  # Two testcases share one ID; one passes, the other fails both runs. The ID is no flake.
  retry_gate duplicate-id --mode full
  assert_code 1 "a test ID with a testcase that fails twice"
  assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === true && r.flakes.length === 0"
  assert_not_contains 'flaky test' "$STAGES_DIR/retry.out"

  # A failing quarantined test does not fail the stage, which does not rerun.
  retry_gate quarantined --mode full
  assert_code 0 "a failing quarantined test"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "r.stages[3].status === 'pass' && r.stages[3].reran === false && r.stages[3].exit_code === 1"
  assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify([{ stage: 'unit', id: 'test/math.test.js::slow network', bug: 'BUG-7' }])"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: quarantined test failed, ignored: test/math.test.js::slow network (BUG-7)'
  # The report's failing todo tests "someday" and "todo hook" (each skipped of
  # type todo and failure) are no failure: node --test exits 0 for them.
  assert_not_contains 'someday|todo hook' "$STAGES_DIR/retry.out"
  # A testcase with a failure or an error child and a skipped child that is not
  # of type todo counts as failed, so quarantine does not pass the stage. The
  # pytest shapes and "skip then hook" make their runner exit 1; "skip then
  # throw" and "skip then after" do not (node exits 0), and the gate fails them
  # anyway.
  for skipped in 'skipped-hook-failed test/math.test.js::skip then hook' \
    'skipped-throw test/math.test.js::skip then throw' \
    'skipped-after test/math.test.js::skip then after' \
    'skipped-error tests.test_db::test_cleanup' \
    'failure-skipped tests.test_db::test_rollback'; do
    retry_gate "${skipped%% *}" --mode full
    assert_code 1 "a skipped testcase that failed (${skipped%% *})"
    assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === true && r.quarantined.length === 1"
    grep -qFx "ci-cd: stage unit: failed tests: ${skipped#* }" "$STAGES_DIR/retry.out" ||
      fail "a skipped testcase that failed must be the only failed test: $(cat "$STAGES_DIR/retry.out")"
  done
  # A pytest report: no file attribute, so the ID takes the classname.
  retry_gate pytest --mode full
  assert_code 0 "a failing quarantined test in a pytest report"
  assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify([{ stage: 'unit', id: 'tests.test_net::test_timeout', bug: 'BUG-8' }])"
  # Numeric character references (&#34; &#39; &#x3E; &#10;) in the name,
  # classname and file attributes are decoded, so the IDs match the list.
  retry_gate entities --mode full
  assert_code 0 "quarantined tests with character references in their attributes"
  assert_json "$RESULT" "JSON.stringify(r.quarantined.map((q) => q.bug)) === JSON.stringify(['BUG-9', 'BUG-10'])"
  # A test ID's file part is relative to the repo root. In a stage below the
  # root, an absolute and a relative file attribute (taken from the stage's
  # working directory) give the same ID.
  edit_config retry 'c.stages.unit.working_directory = "sub"; c.stages.unit.commands = ["sh ../unit.sh"]'
  mkdir -p "$STAGES_DIR/retry/sub"
  for file in '' test/math.test.js; do
    RETRY_FILE=$file
    export RETRY_FILE
    retry_gate quarantined --mode full
    assert_code 0 "a quarantined test in a stage below the root (file attribute '$file')"
    assert_json "$RESULT" "r.quarantined.length === 1 && r.quarantined[0].id === 'sub/test/math.test.js::slow network'"
  done
  unset RETRY_FILE
  git -C "$STAGES_DIR/retry" checkout -q -- .ci-cd.json
  # A symlinked --working-directory gives no ../ ID: the runner writes the real path.
  ln -s retry "$STAGES_DIR/retry-link"
  RETRY_CASE=quarantined
  v2_gate retry-link --mode full
  assert_code 0 "a quarantined test through a symlinked --working-directory"
  assert_json "$RESULT" "r.quarantined.length === 1 && r.quarantined[0].id === 'test/math.test.js::slow network'"
  # A failing test that is not on the list still fails the stage. Every
  # quarantined test that failed is listed, once, whatever the verdict.
  slow_network="[{ stage: 'unit', id: 'test/math.test.js::slow network', bug: 'BUG-7' }]"
  retry_gate mixed --mode full
  assert_code 1 "a failing test beside a quarantined one"
  assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === true"
  assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify($slow_network)"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: failed tests: test/math.test.js::adds'
  assert_not_contains 'failed tests: .*slow network' "$STAGES_DIR/retry.out"
  # A quarantined test that fails in the first run is listed when the rerun passes.
  retry_gate quarantined-then-passes --mode full
  assert_code 0 "a quarantined test and a flaky one that fail once"
  assert_json "$RESULT" "r.stages[3].status === 'pass' && r.stages[3].reran === true"
  assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify($slow_network)"
  assert_json "$RESULT" "JSON.stringify(r.flakes) === JSON.stringify([{ stage: 'unit', id: 'test/math.test.js::adds' }])"

  # A non-zero exit with no failed testcase in the report fails the stage.
  retry_gate crash --mode full
  assert_code 1 "a crash with no failed testcase"
  assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === true && r.flakes.length === 0"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: its commands failed, and its JUnit report names no failed test'
  # A run killed while it wrote its report still gets its rerun, which decides.
  retry_gate truncated --mode full
  assert_code 0 "a cut-off report, then a passing rerun"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "r.stages[3].status === 'pass' && r.stages[3].reran === true && r.flakes.length === 0"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: stage unit: failed; running it once more'
  assert_contains "$STAGES_DIR/retry.out" 'is not valid XML'
  assert_contains "$RETRY_REPORTS/junit.first.xml" '<testcase name="adds"'

  # The fast mode never reruns: the flaky test fails it. The quarantine rule holds.
  retry_gate flaky --mode fast
  assert_code 1 "a fast check with a flaky test"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === false && r.flakes.length === 0"
  assert_not_contains 'running it once more' "$STAGES_DIR/retry.out"
  test ! -e "$RETRY_REPORTS/junit.first.xml" || fail "the fast mode keeps no first report"
  retry_gate quarantined --mode fast
  assert_code 0 "a fast check with a failing quarantined test"
  assert_json "$RESULT" "r.quarantined.length === 1"

  # Quarantine does not pass a stage with unrun commands or a missing report:
  # the rule needs a whole run, in both modes and on the rerun too.
  quarantine_needs_whole_run() {
    for mode in fast full; do
      retry_gate "$1" --mode "$mode"
      assert_code 1 "$2 ($mode)"
      assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === ('$mode' === 'full')"
      assert_contains "$STAGES_DIR/retry.out" \
        'ci-cd: stage unit: a command did not run, or a report is missing: the quarantine rule does not apply'
      assert_not_contains 'second-command-ran' "$STAGES_DIR/retry.out"
    done
  }
  quarantine_needs_whole_run quarantined-no-coverage "a quarantined failure without a coverage report"
  edit_config retry 'c.stages.unit.commands.push("echo second-command-ran")'
  quarantine_needs_whole_run quarantined "a quarantined failure in a command before the last"
  git -C "$STAGES_DIR/retry" checkout -q -- .ci-cd.json

  # A unit stage with two test runners lists two JUnit and two LCOV reports.
  # The flaky "adds" of the first report is a flake, the failing quarantined
  # test of the second report does not fail the stage, and the coverage stage
  # passes diff-cover both coverage reports.
  v2_repo two-runners gate-v2-retry
  edit_config two-runners '
    c.stages.unit.reports = {
      junit: ["reports/unit.xml", "reports/browser.xml"],
      coverage: ["reports/unit.lcov", "reports/browser.lcov"],
    };
    c.stages.coverage = { changed_lines: 0, floor: 0, exclude: [] };
  '
  covered 100 100
  RETRY_CASE=two-runners
  export RETRY_CASE
  rm -f "$RETRY_MARKER"
  v2_gate two-runners --mode full
  assert_code 0 "a unit stage with two test runners"
  assert_gate_schema "$RESULT"
  assert_json "$RESULT" "r.stages[3].status === 'pass' && r.stages[3].reran === true && r.stages[6].status === 'pass'"
  assert_json "$RESULT" "JSON.stringify(r.flakes) === JSON.stringify([{ stage: 'unit', id: 'test/math.test.js::adds' }])"
  assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify([{ stage: 'unit', id: 'tests.test_net::test_timeout', bug: 'BUG-8' }])"
  two_runner_reports=$(dirname "$RESULT")/unit
  for file in junit-1.xml junit-2.xml coverage-1.lcov coverage-2.lcov junit-1.first.xml junit-2.first.xml; do
    assert_file_exists "$two_runner_reports/$file"
  done
  test ! -e "$two_runner_reports/junit.xml" || fail "a stage with a list of reports collects no junit.xml"
  test "$(diff_cover_args 1 | cut -d' ' -f1-2)" = "$two_runner_reports/coverage-1.lcov $two_runner_reports/coverage-2.lcov" ||
    fail "diff-cover must get both coverage reports: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  for file in total-unit-1.json total-unit-2.json; do
    assert_file_exists "$(dirname "$RESULT")/coverage/$file"
  done
  # partial_junit_rerun_does_not_record_flake: a run that leaves out one listed
  # JUnit report gives no testcases, so the other report's "adds" cannot make a
  # flake. Each row: the run that leaves out unit.xml, the exit code, the unit
  # stage's status.
  RETRY_CASE=two-runners-partial
  for row in 'first 0 pass' 'rerun 1 fail'; do
    set -- $row
    RETRY_DROP=$1
    export RETRY_DROP
    rm -f "$RETRY_MARKER"
    v2_gate two-runners --mode full
    assert_code "$2" "a unit stage whose $1 run leaves out one of two JUnit reports"
    assert_json "$RESULT" "r.stages[3].status === '$3' && r.stages[3].reran === true && r.flakes.length === 0"
    assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify([{ stage: 'unit', id: 'tests.test_net::test_timeout', bug: 'BUG-8' }])"
  done
  unset RETRY_DROP
  # second_junit_preserve_failure_keeps_consistent_names: when the rename of a
  # first-run JUnit report fails, the stage fails with no rerun, and every
  # report keeps its first-run name. Each row: the item whose rename fails.
  RETRY_CASE=two-runners-blocked
  for RETRY_BLOCK in 1 2; do
    export RETRY_BLOCK
    rm -f "$RETRY_MARKER"
    v2_gate two-runners --mode full
    assert_code 1 "a unit stage whose JUnit report $RETRY_BLOCK cannot be renamed"
    assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === false && r.flakes.length === 0"
    for item in 1 2; do
      test -f "$two_runner_reports/junit-$item.xml" || fail "junit-$item.xml must keep its first-run name"
      test ! -f "$two_runner_reports/junit-$item.first.xml" || fail "no junit-$item.first.xml without a rerun"
    done
  done
  unset RETRY_BLOCK
  # junit_rollback_failure_reports_partial_names_and_original_error: when a
  # first-run JUnit rename fails, every earlier report is tried for its name
  # back, also after one of them fails. The stage fails with no rerun and
  # reports the rename's error; a report that keeps its .first.xml name is in
  # the log. Each row: the renames that fail (fail-rename.mjs; the first is the
  # stage's error), the published JUnit reports, and the report the log names
  # (- for none).
  edit_config two-runners '
    c.stages.unit.reports.junit = ["reports/unit.xml", "reports/browser.xml", "reports/third.xml"];
  '
  RETRY_CASE=three-runners
  for row in \
    'junit-1.first.xml junit-1.xml,junit-2.xml,junit-3.xml -' \
    'junit-3.first.xml junit-1.xml,junit-2.xml,junit-3.xml -' \
    'junit-3.first.xml,junit-2.xml junit-1.xml,junit-2.first.xml,junit-3.xml junit-2.first.xml' \
    'junit-3.first.xml,junit-1.xml junit-1.first.xml,junit-2.xml,junit-3.xml junit-1.first.xml'; do
    set -- $row
    rm -f "$RETRY_MARKER"
    NODE_OPTIONS="--import=$ROOT/tests/fixtures/gate-v2-retry/fail-rename.mjs" FAIL_RENAME=$1
    export NODE_OPTIONS FAIL_RENAME
    v2_gate two-runners --mode full
    unset NODE_OPTIONS FAIL_RENAME
    assert_code 1 "a unit stage whose renames to $1 fail"
    assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === false && r.flakes.length === 0"
    published=$(ls "$(dirname "$RESULT")/unit" | grep '^junit' | paste -sd, -)
    test "$published" = "$2" || fail "renames to $1 failing must publish $2, got $published"
    assert_contains "$STAGES_DIR/two-runners.out" "EACCES: injected, rename '"
    assert_contains "$STAGES_DIR/two-runners.out" "/unit/${1%%,*}'"
    if [ "$3" = - ]; then
      assert_not_contains 'keeps its name' "$STAGES_DIR/two-runners.out"
    else
      assert_contains "$STAGES_DIR/two-runners.out" "ci-cd: stage unit: unit/$3 keeps its name: EACCES"
    fi
  done
  # one_item_coverage_list_total_name: each coverage report gets its own total
  # file, also when it is the only one. Each row: reports.coverage as JSON, and
  # the name of its total file.
  RETRY_CASE=flaky
  for row in '["reports/unit.lcov"] total-unit-1.json' '"reports/unit.lcov" total-unit.json'; do
    set -- $row
    edit_config two-runners "c.stages.unit.reports = { junit: 'reports/unit.xml', coverage: $1 }"
    rm -f "$RETRY_MARKER"
    v2_gate two-runners --mode full
    assert_code 0 "a unit stage with the coverage report $1"
    assert_file_exists "$(dirname "$RESULT")/coverage/$2"
  done

  # An invalid quarantine list fails the run with the schema's message, before any stage.
  printf '{ "version": 1, "tests": [{ "id": "test/math.test.js::adds" }] }\n' >|"$STAGES_DIR/retry/ci/quarantine.json"
  retry_gate quarantined --mode full
  assert_code 1 "an invalid quarantine list"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: the quarantine list ci/quarantine.json is invalid:'
  assert_contains "$STAGES_DIR/retry.out" '- tests[0].bug: is required'
  assert_not_contains 'ci-cd: stage ' "$STAGES_DIR/retry.out"
  rm "$STAGES_DIR/retry/ci/quarantine.json"
  retry_gate quarantined --mode full
  assert_code 1 "a missing quarantine list"
  assert_contains "$STAGES_DIR/retry.out" 'ci-cd: cannot read the quarantine list ci/quarantine.json: '
  git -C "$STAGES_DIR/retry" checkout -q -- ci/quarantine.json

  # A failed run leaves no earlier gate result. Each case runs a passing gate in
  # the repo stale, then the shell code $1, which breaks one thing, then
  # `ci $2...`: that run fails, and no gate.json is left.
  v2_repo stale gate-v2-retry
  stale_case() {
    git -C "$STAGES_DIR/stale" checkout -q -- .
    RETRY_CASE=quarantined
    v2_gate stale --mode full
    assert_code 0 "the passing gate before '$1'"
    assert_file_exists "$RESULT"
    eval "$1"
    shift
    set +e
    env TMPDIR="$STAGES_DIR/tmp" "$ROOT/bin/ci" "$@" --working-directory "$STAGES_DIR/stale" >|"$STAGES_DIR/stale.out" 2>&1
    stale_code=$?
    set -e
    test "$stale_code" -ne 0 || fail "ci $* must fail: $(cat "$STAGES_DIR/stale.out")"
    test ! -e "$RESULT" || fail "a failed ci $* must leave no earlier gate.json: $(cat "$STAGES_DIR/stale.out")"
  }
  stale_case 'printf "{ broken" >|"$STAGES_DIR/stale/ci/quarantine.json"' gate --mode full
  stale_case 'rm "$STAGES_DIR/stale/ci/quarantine.json"' gate --mode full
  stale_case 'printf "{ broken" >|"$STAGES_DIR/stale/.ci-cd.json"' gate --mode full
  stale_case 'edit_config stale "delete c.promotion"' gate --mode full
  stale_case ':' gate --mode full --target nowhere
  stale_case ':' gate --mode full --platform nowhere
  stale_case ':' check HEAD --target nowhere
  git -C "$STAGES_DIR/stale" checkout -q -- .

  # A push that runs no stage keeps the gate result of ci check: a promoting
  # push, a refused one, and a push to another branch of a check-record repo.
  v2_repo kept gate-v2-full
  edit_config kept 'c.promotion = "check-record"; c.stages.lint.commands = ["true"]'
  git_commit "$STAGES_DIR/kept" check-record
  covered 100 100
  env TMPDIR="$STAGES_DIR/tmp" "$ROOT/bin/ci" check HEAD --working-directory "$STAGES_DIR/kept" >|"$STAGES_DIR/kept-check.out" 2>&1 ||
    fail "the check of the kept repo must pass: $(cat "$STAGES_DIR/kept-check.out")"
  KEPT_HEAD=$(git -C "$STAGES_DIR/kept" rev-parse HEAD)
  KEPT="$STAGES_DIR/kept/.git/ci-cd/gate/$KEPT_HEAD/gate.json"
  cp "$KEPT" "$STAGES_DIR/kept-gate.json"
  kept_push() {
    (
      export PRE_COMMIT_REMOTE_BRANCH=$1 PRE_COMMIT_TO_REF="$KEPT_HEAD"
      v2_gate kept
      assert_code "$2" "$3"
    ) || exit 1
    cmp -s "$KEPT" "$STAGES_DIR/kept-gate.json" || fail "$3 must keep the gate.json of ci check"
  }
  kept_push refs/heads/main 0 "a promoting push"
  kept_push refs/heads/topic 0 "a push to another branch"
  node -e '
    const fs = require("node:fs");
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    fs.writeFileSync(process.argv[1], JSON.stringify({ ...r, verdict: "fail" }));
  ' "$STAGES_DIR/kept/.git/ci-cd/checks/$KEPT_HEAD.json"
  kept_push refs/heads/main 1 "a refused push"
  # A v1 gate or check removes nothing, pass or fail; nor does a check of a
  # name that is no commit.
  v2_repo kept-v1 gate-test-only
  (
    export CI_ARTIFACTS_DIR="$STAGES_DIR/kept-artifacts"
    mkdir -p "$CI_ARTIFACTS_DIR/gate"
    for command in gate 'gate --mode full' 'check HEAD' 'check no-such-commit'; do
      printf '{ "earlier": true }\n' >|"$CI_ARTIFACTS_DIR/gate/gate.json"
      env TMPDIR="$STAGES_DIR/tmp" "$ROOT/bin/ci" $command --working-directory "$STAGES_DIR/kept-v1" \
        >|"$STAGES_DIR/kept-v1.out" 2>&1 || true
      assert_contains "$CI_ARTIFACTS_DIR/gate/gate.json" '"earlier": true'
    done
  ) || exit 1

  # The options.
  "$ROOT/bin/ci" help >"$STAGES_DIR/help.out"
  assert_contains "$STAGES_DIR/help.out" "bin/ci gate [--mode full|fast] [--budget-seconds <n>]"
  refused() {
    if "$ROOT/bin/ci" gate --working-directory "$STAGES_DIR/$1" $2 >|"$STAGES_DIR/refused.out" 2>&1; then
      fail "ci gate $2 must be refused"
    fi
    assert_contains "$STAGES_DIR/refused.out" "$3"
  }
  refused fast '--budget-seconds 1' '--budget-seconds needs --mode fast.'
  refused fast '--mode full --budget-seconds 1' '--budget-seconds needs --mode fast.'
  refused fast '--mode fast --budget-seconds 0' "--budget-seconds must be a number of seconds above 0; got '0'."
  refused fast '--mode slow' "--mode must be one of full, fast; got 'slow'."
  cp -R "$ROOT/tests/fixtures/gate-test-only" "$STAGES_DIR/v1"
  refused v1 '--mode full' '--mode needs a version 2 .ci-cd.json.'

  # ci vulns reads a version 2 file's stages.vulns; a skipped stage keeps the default.
  mkdir "$STAGES_DIR/vulns"
  cp "$ROOT/tests/fixtures/vulns-medium/osv-output.json" "$STAGES_DIR/vulns/"
  cp "$ROOT/tests/fixtures/gate-v2-fast/.ci-cd.json" "$STAGES_DIR/vulns/"
  edit_config vulns 'c.stages.vulns.fail_on = "medium"'
  if "$ROOT/bin/ci" vulns --working-directory "$STAGES_DIR/vulns" >"$STAGES_DIR/vulns.out" 2>&1; then
    fail "vulns must take stages.vulns.fail_on from a version 2 file"
  fi
  assert_contains "$STAGES_DIR/vulns.out" "1 new finding(s) at or above medium"
  edit_config vulns 'c.stages.vulns = { skip: "no lockfiles" }'
  "$ROOT/bin/ci" vulns --working-directory "$STAGES_DIR/vulns" >"$STAGES_DIR/vulns-skip.out" 2>&1 ||
    fail "a skipped vulns stage leaves the default threshold: $(cat "$STAGES_DIR/vulns-skip.out")"
  assert_contains "$STAGES_DIR/vulns-skip.out" "no new findings at or above high"

  # The result cache: a stage with a stored pass for the checkout's tree does not run.
  (
    CACHE_DIR="$STAGES_DIR/cache"
    STORE="$CACHE_DIR/store/results"
    deployment_config "$CACHE_DIR" config.json store
    CI_CD_DEPLOYMENT_CONFIG="$CACHE_DIR/config.json"
    export CI_CD_DEPLOYMENT_CONFIG
    # The number of entries of the stage $1 for the tree $2; with $3 = drop,
    # removes them first. $3 may also be any other command of tests/cache-entries.mjs.
    entries() {
      node "$ROOT/tests/cache-entries.mjs" "$STORE" "$1" "$2" "${3:-count}" ${4+"$4"}
    }
    # gate.json $1 reuses each stage of $4 from the gate.json $2 of the commit $3:
    # the stage did not run, and its saved seconds are the seconds of $2.
    assert_reused() {
      node -e '
        const fs = require("node:fs");
        const [now, first] = process.argv.slice(1, 3).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
        for (const name of process.argv[4].split(" ")) {
          const stage = now.stages.find((s) => s.name === name);
          const ran = first.stages.find((s) => s.name === name);
          const ok = stage.status === "pass" && stage.cache === "reused" && stage.seconds === null &&
            stage.exit_code === null && stage.saved_seconds === ran.seconds && ran.cache === "ran" &&
            stage.from.commit === process.argv[3] && stage.from.environment === require("node:os").hostname() &&
            stage.from.finished >= first.started && stage.from.finished <= first.finished;
          if (!ok) {
            console.error(`${name}: ${JSON.stringify(stage)}; the run that stored it: ${JSON.stringify(ran)}`);
            process.exit(1);
          }
        }
      ' "$1" "$2" "$3" "$4" || fail "$1 must reuse $4 from $2"
    }
    # The stages that started in the output $1, in order.
    started() {
      grep -E '^ci-cd: stage [a-z0-9]+$' "$1" | cut -d ' ' -f 3 | tr '\n' ' '
    }

    # A repo whose stage reports are ignored by git, so a run leaves the checkout clean.
    v2_repo cached gate-v2-full
    edit_config cached 'c.stages.lint.commands = ["echo stage-ran-lint"]; c.stages.typecheck = { commands: ["echo stage-ran-typecheck"] }'
    printf 'reports/\nout/\n' >"$STAGES_DIR/cached/.gitignore"
    git_commit "$STAGES_DIR/cached" cacheable
    TREE=$(git -C "$STAGES_DIR/cached" rev-parse 'HEAD^{tree}')
    covered 90 80
    v2_gate cached
    assert_code 0 "the first gate of a tree"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "r.cache.status === 'on' && r.cache.reason === null && r.cache.tree === '$TREE'"
    assert_json "$RESULT" "r.cache.environment === require('node:os').hostname() && r.entry_point === 'command'"
    assert_json "$RESULT" "r.stages.map((s) => s.name + ':' + s.cache).join(' ') ===
      'setup:null lint:ran typecheck:ran unit:ran integration:ran e2e:null coverage:null vulns:null'"
    assert_json "$RESULT" "r.stages.every((s) => s.saved_seconds === null && s.from === null)"
    test "$(started "$STAGES_DIR/cached.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
      fail "the first gate must run every stage: $(cat "$STAGES_DIR/cached.out")"
    FIRST_HEAD=$HEAD
    cp "$RESULT" "$STAGES_DIR/cached-first.json"

    # A second gate of the tree runs no stored stage and no setup; coverage
    # reads the restored reports, and coverage and vulns run.
    covered 90 80
    v2_gate cached
    assert_code 0 "the second gate of a tree"
    assert_gate_schema "$RESULT"
    assert_not_contains 'stage-ran-' "$STAGES_DIR/cached.out"
    assert_stages "$RESULT" 'setup:skip lint:pass typecheck:pass unit:pass integration:pass e2e:skip coverage:pass vulns:pass'
    assert_json "$RESULT" "r.stages[0].reason === 'no stored stage had to run: each one was reused or skipped'"
    assert_reused "$RESULT" "$STAGES_DIR/cached-first.json" "$FIRST_HEAD" 'lint typecheck unit integration'
    test "$(started "$STAGES_DIR/cached.out")" = 'coverage vulns ' ||
      fail "the second gate must run only coverage and vulns: $(cat "$STAGES_DIR/cached.out")"
    assert_contains "$STAGES_DIR/cached.out" "ci-cd: stage unit: reused: it passed in "
    assert_json "$RESULT" "JSON.stringify(r.coverage) === JSON.stringify(require('$STAGES_DIR/cached-first.json').coverage)"
    assert_json "$RESULT" "r.coverage.changed_lines === 90 && r.coverage.total === 80 && r.vulns.schema === 'ci-cd-vulns/v1'"
    cached_reports="$(dirname "$RESULT")/unit/coverage.lcov $(dirname "$RESULT")/integration/coverage.lcov"
    test "$(diff_cover_args 1 | cut -d' ' -f1-2)" = "$cached_reports" ||
      fail "coverage must read the restored reports: $(cat "$FAKE_DIFF_COVER_DIR/args")"
    for file in unit/junit.xml unit/coverage.lcov integration/junit.xml integration/coverage.lcov; do
      assert_file_exists "$(dirname "$RESULT")/$file"
    done
    git -C "$STAGES_DIR/cached" status --porcelain --untracked-files=all >|"$STAGES_DIR/cached.status"
    test ! -s "$STAGES_DIR/cached.status" || fail "a reused stage must change no file of the checkout"

    # entry_point: CI_CD_ENTRY_POINT when it is set, else hook when pre-commit
    # started the run (PRE_COMMIT is set, to any value), else command; gate.json
    # and the run log's record say the same.
    for case in 'bl:CI_CD_ENTRY_POINT=bl PRE_COMMIT=1' 'hook:PRE_COMMIT=1' 'hook:PRE_COMMIT=' 'command:'; do
      want=${case%%:*}
      # shellcheck disable=SC2086 # each word of the case is one variable
      env ${case#*:} "$ROOT/bin/ci" gate --working-directory "$STAGES_DIR/cached" >/dev/null 2>&1 ||
        fail "the gate with ${case#*:} must pass"
      assert_json "$RESULT" "r.entry_point === '$want'"
      tail -n 1 "$CACHE_DIR/runs/gate-v2-full.jsonl" >|"$STAGES_DIR/last-record.json"
      assert_json "$STAGES_DIR/last-record.json" "r.entry_point === '$want'"
    done
    # An empty CI_CD_ENTRY_POINT names no entry point: the command refuses it.
    if env CI_CD_ENTRY_POINT= PRE_COMMIT=1 "$ROOT/bin/ci" gate --working-directory "$STAGES_DIR/cached" \
      >|"$STAGES_DIR/empty-entry-point.out" 2>&1; then
      fail "a gate with an empty CI_CD_ENTRY_POINT must fail"
    fi
    assert_contains "$STAGES_DIR/empty-entry-point.out" \
      'CI_CD_ENTRY_POINT must name an entry point or be unset; got an empty value.'

    # Another clone of the repo with the same tree reuses the stored passes.
    git clone -q "$STAGES_DIR/cached" "$STAGES_DIR/cached-clone"
    v2_gate cached-clone
    assert_code 0 "a gate in another clone"
    assert_not_contains 'stage-ran-' "$STAGES_DIR/cached-clone.out"
    assert_reused "$RESULT" "$STAGES_DIR/cached-first.json" "$FIRST_HEAD" 'lint typecheck unit integration'

    # After a commit that changes a tracked file, every stored stage runs again, after setup.
    printf 'changed\n' >>"$STAGES_DIR/cached/app/README.md"
    git_commit "$STAGES_DIR/cached" changed
    v2_gate cached
    assert_code 0 "a gate of a changed tree"
    test "$(started "$STAGES_DIR/cached.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
      fail "a changed tree must run setup and every stored stage: $(cat "$STAGES_DIR/cached.out")"
    assert_json "$RESULT" "r.stages.filter((s) => s.cache === 'reused').length === 0"

    # A pass that ci check stored is reused by the gate of the same tree.
    printf 'checked\n' >>"$STAGES_DIR/cached/app/README.md"
    git_commit "$STAGES_DIR/cached" checked
    env TMPDIR="$STAGES_DIR/tmp" "$ROOT/bin/ci" check HEAD --working-directory "$STAGES_DIR/cached" \
      >|"$STAGES_DIR/cached-check.out" 2>&1 || fail "the check must pass: $(cat "$STAGES_DIR/cached-check.out")"
    CHECKED_HEAD=$(git -C "$STAGES_DIR/cached" rev-parse HEAD)
    CHECKED_TREE=$(git -C "$STAGES_DIR/cached" rev-parse 'HEAD^{tree}')
    cp "$STAGES_DIR/cached/.git/ci-cd/gate/$CHECKED_HEAD/gate.json" "$STAGES_DIR/cached-checked.json"
    v2_gate cached
    assert_code 0 "a gate after ci check"
    assert_not_contains 'stage-ran-' "$STAGES_DIR/cached.out"
    assert_reused "$RESULT" "$STAGES_DIR/cached-checked.json" "$CHECKED_HEAD" 'lint typecheck unit integration'

    # With only some stages stored, the others run, after one setup.
    entries unit "$CHECKED_TREE" drop >/dev/null
    v2_gate cached
    assert_code 0 "a gate with the unit entry missing"
    test "$(started "$STAGES_DIR/cached.out")" = 'setup unit coverage vulns ' ||
      fail "only setup and unit may run before coverage: $(cat "$STAGES_DIR/cached.out")"
    test "$(grep -c '^stage-ran-setup$' "$STAGES_DIR/cached.out")" -eq 1 || fail "setup must run once"
    assert_json "$RESULT" "r.stages.map((s) => s.name + ':' + s.cache).join(' ') ===
      'setup:null lint:reused typecheck:reused unit:ran integration:reused e2e:null coverage:null vulns:null'"
    test "$(entries unit "$CHECKED_TREE")" -eq 1 || fail "the unit stage that ran must be stored"

    # An entry that its schema refuses counts as no entry: the stage runs, and
    # the gate passes with one warning and a valid gate.json.
    entries lint "$CHECKED_TREE" edit 'delete entry.flakes'
    v2_gate cached
    assert_code 0 "a gate with a malformed lint entry"
    assert_gate_schema "$RESULT"
    test "$(started "$STAGES_DIR/cached.out")" = 'setup lint coverage vulns ' ||
      fail "a malformed entry must count as none: $(cat "$STAGES_DIR/cached.out")"
    test "$(grep -c 'ci-cd: warning: the result cache failed' "$STAGES_DIR/cached.out")" -eq 1 ||
      fail "a malformed entry must print one warning: $(cat "$STAGES_DIR/cached.out")"
    assert_json "$RESULT" "r.cache.status === 'failed' && r.cache.reason.includes('flakes: is required')"
    # The lint stage that ran replaced the malformed entry, so the next gate reuses it.
    v2_gate cached
    assert_code 0 "a gate after a malformed entry was replaced"
    test "$(started "$STAGES_DIR/cached.out")" = 'coverage vulns ' ||
      fail "the replaced lint entry must be reused: $(cat "$STAGES_DIR/cached.out")"

    # A stage that fails is not stored: the next gate of the tree runs it again.
    edit_config cached 'c.stages.lint.commands.push("exit 3")'
    git_commit "$STAGES_DIR/cached" lint-fails
    FAILING_TREE=$(git -C "$STAGES_DIR/cached" rev-parse 'HEAD^{tree}')
    v2_gate cached
    assert_code 1 "a gate whose lint fails"
    test "$(entries lint "$FAILING_TREE")" -eq 0 || fail "a failed stage must not be stored"
    test "$(entries unit "$FAILING_TREE")" -eq 1 || fail "the passed unit stage must be stored"
    v2_gate cached
    assert_code 1 "the second gate whose lint fails"
    test "$(started "$STAGES_DIR/cached.out")" = 'setup lint coverage vulns ' ||
      fail "the failed lint must run again, after setup: $(cat "$STAGES_DIR/cached.out")"
    assert_json "$RESULT" "r.stages[1].status === 'fail' && r.stages[1].cache === 'ran' && r.stages[3].cache === 'reused'"
    git -C "$STAGES_DIR/cached" reset -q --hard HEAD^

    # The full mode runs the stages after a failed setup, and stores none of
    # them: the next gate of the tree runs setup and those stages again.
    edit_config cached 'c.stages.setup.commands.push("exit 2")'
    git_commit "$STAGES_DIR/cached" setup-fails
    SETUP_TREE=$(git -C "$STAGES_DIR/cached" rev-parse 'HEAD^{tree}')
    for attempt in first second; do
      v2_gate cached --mode full
      assert_code 1 "the $attempt gate whose setup fails"
      test "$(started "$STAGES_DIR/cached.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
        fail "the $attempt gate whose setup fails must run setup and every stored stage: $(cat "$STAGES_DIR/cached.out")"
      assert_contains "$STAGES_DIR/cached.out" 'ci-cd: stage lint: not stored: setup failed in this run'
      for stage in lint typecheck unit integration; do
        test "$(entries "$stage" "$SETUP_TREE")" -eq 0 || fail "$stage must not be stored after a failed setup"
      done
    done
    git -C "$STAGES_DIR/cached" reset -q --hard HEAD^

    # A checkout that is not clean runs every stage, stores nothing and says why.
    for dirty in 'printf "new\\n" >"$STAGES_DIR/cached/untracked.txt"' \
      'printf "edit\\n" >>"$STAGES_DIR/cached/app/README.md"'; do
      eval "$dirty"
      ls "$STORE" >|"$STAGES_DIR/cached-store.before"
      v2_gate cached
      assert_code 0 "a gate of a checkout that is not clean ($dirty)"
      assert_gate_schema "$RESULT"
      test "$(started "$STAGES_DIR/cached.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
        fail "a checkout that is not clean must run every stage: $(cat "$STAGES_DIR/cached.out")"
      ls "$STORE" | cmp -s - "$STAGES_DIR/cached-store.before" || fail "a checkout that is not clean must store nothing"
      test "$(grep -c '^ci-cd: cache: ' "$STAGES_DIR/cached.out")" -eq 1 || fail "one line must say why the cache is off"
      assert_contains "$STAGES_DIR/cached.out" \
        'ci-cd: cache: off: the checkout has an uncommitted change or an untracked file; every stage runs and none is stored'
      assert_json "$RESULT" "r.cache.status === 'off' && r.cache.reason.startsWith('the checkout has an uncommitted change') && r.cache.tree === null"
      rm -f "$STAGES_DIR/cached/untracked.txt"
      git -C "$STAGES_DIR/cached" checkout -q -- .
    done

    # The run samples the checkout before it reads .ci-cd.json. A checkout that
    # changes while the run reads its inputs stores nothing: the stage commands
    # that the run read are not those of the tree it would store them under.
    # The deployment config is a FIFO, so the run waits for it after it read
    # .ci-cd.json; the shell code $1 changes the checkout while it waits.
    paused_gate() {
      rm -f "$CACHE_DIR/paused.json"
      mkfifo "$CACHE_DIR/paused.json"
      env CI_CD_DEPLOYMENT_CONFIG="$CACHE_DIR/paused.json" "$ROOT/bin/ci" gate --working-directory "$STAGES_DIR/racing" \
        >|"$STAGES_DIR/racing.out" 2>&1 &
      paused_pid=$!
      node -e '
        const fs = require("node:fs");
        const { execSync } = require("node:child_process");
        const [fifo, config, change] = process.argv.slice(1);
        setTimeout(() => {
          console.error("the gate did not read its deployment config");
          process.exit(1);
        }, 60_000).unref();
        fs.promises.open(fifo, "w").then(async (handle) => {
          execSync(change, { stdio: "inherit", shell: "/bin/sh" });
          await handle.write(fs.readFileSync(config));
          await handle.close();
        });
      ' "$CACHE_DIR/paused.json" "$CACHE_DIR/config.json" "$1" || fail "the paused gate must read its deployment config"
      set +e
      wait "$paused_pid"
      V2_CODE=$?
      set -e
      repo=racing
    }
    v2_repo racing gate-v2-full
    # vulns would read the FIFO a second time.
    edit_config racing 'c.stages.lint.commands = ["exit 1"]; c.stages.vulns = { skip: "the case reads the deployment config once" }'
    printf 'reports/\nout/\n' >"$STAGES_DIR/racing/.gitignore"
    git_commit "$STAGES_DIR/racing" lint-fails
    FAILING=$(git -C "$STAGES_DIR/racing" rev-parse HEAD)
    FAILING_LINT_TREE=$(git -C "$STAGES_DIR/racing" rev-parse 'HEAD^{tree}')
    edit_config racing 'c.stages.lint.commands = ["echo stage-ran-lint"]'
    git_commit "$STAGES_DIR/racing" lint-passes
    PASSING=$(git -C "$STAGES_DIR/racing" rev-parse HEAD)
    # HEAD moves to the commit whose lint fails while the run reads its inputs.
    covered 100 100
    paused_gate "git -C '$STAGES_DIR/racing' checkout -q $FAILING"
    assert_code 0 "a gate whose HEAD moved while it read its inputs"
    assert_contains "$STAGES_DIR/racing.out" \
      'ci-cd: cache: off: the checkout changed while the run read its config; every stage runs and none is stored'
    test "$(entries lint "$FAILING_LINT_TREE")" -eq 0 || fail "a run whose HEAD moved must store no lint pass"
    v2_gate racing
    assert_code 1 "the next gate of the commit whose lint fails"
    # An uncommitted .ci-cd.json whose lint passes, restored while the run reads its inputs.
    cp "$STAGES_DIR/racing/.ci-cd.json" "$STAGES_DIR/racing-failing.json"
    git -C "$STAGES_DIR/racing" show "$PASSING:.ci-cd.json" >|"$STAGES_DIR/racing/.ci-cd.json"
    paused_gate "cp '$STAGES_DIR/racing-failing.json' '$STAGES_DIR/racing/.ci-cd.json'"
    assert_code 0 "a gate whose uncommitted config was restored while it read its inputs"
    assert_contains "$STAGES_DIR/racing.out" \
      'ci-cd: cache: off: the checkout has an uncommitted change or an untracked file; every stage runs and none is stored'
    test "$(entries lint "$FAILING_LINT_TREE")" -eq 0 || fail "a run that read an uncommitted config must store no lint pass"
    v2_gate racing
    assert_code 1 "the next gate of the clean checkout whose lint fails"
    # setup changes a tracked file, and lint puts it back: lint started on a
    # changed checkout, so its pass is not stored.
    git -C "$STAGES_DIR/racing" checkout -q "$PASSING"
    edit_config racing 'c.stages.setup.commands = ["echo setup >>app/README.md"];
      c.stages.lint.commands = ["git checkout -q -- app/README.md"]'
    git_commit "$STAGES_DIR/racing" setup-changes-the-checkout
    SETUP_CHANGES_TREE=$(git -C "$STAGES_DIR/racing" rev-parse 'HEAD^{tree}')
    v2_gate racing
    assert_code 0 "a gate whose setup changes the checkout"
    assert_contains "$STAGES_DIR/racing.out" 'ci-cd: stage lint: not stored: the checkout changed during the run'
    test "$(entries lint "$SETUP_CHANGES_TREE")" -eq 0 || fail "a lint that started after setup changed the checkout must not be stored"

    # Without a deployment config, every stage runs as before, with one line that says so.
    (
      unset CI_CD_DEPLOYMENT_CONFIG
      v2_gate cached
      assert_code 0 "a gate without a deployment config"
      assert_gate_schema "$RESULT"
      test "$(started "$STAGES_DIR/cached.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
        fail "a gate without a config must run every stage: $(cat "$STAGES_DIR/cached.out")"
      test "$(grep -c '^ci-cd: cache: ' "$STAGES_DIR/cached.out")" -eq 1 || fail "one line must say that no cache is configured"
      assert_contains "$STAGES_DIR/cached.out" \
        'ci-cd: cache: off: no cache is configured (CI_CD_DEPLOYMENT_CONFIG is not set); every stage runs'
      assert_json "$RESULT" "r.cache.status === 'off' && r.cache.reason.startsWith('no cache is configured')"
    ) || exit 1

    # A location that cannot be written: the verdict and exit code of a run with
    # no cache, one warning with the path and the error, and cache.status failed.
    printf 'read-only\n' >>"$STAGES_DIR/cached/app/README.md"
    git_commit "$STAGES_DIR/cached" read-only
    mkdir -p "$CACHE_DIR/read-only"
    chmod 555 "$CACHE_DIR/read-only"
    deployment_config "$CACHE_DIR" read-only.json read-only
    # The gate of HEAD with the read-only cache, then with no cache: both exit $1 with the verdict $2.
    read_only_gate() {
      (
        CI_CD_DEPLOYMENT_CONFIG="$CACHE_DIR/read-only.json"
        v2_gate cached
        assert_code "$1" "a gate with a read-only cache"
        assert_gate_schema "$RESULT"
        test "$(grep -c 'ci-cd: warning: the result cache failed' "$STAGES_DIR/cached.out")" -eq 1 ||
          fail "a read-only cache must print one warning: $(cat "$STAGES_DIR/cached.out")"
        grep -qE "^ci-cd: warning: the result cache failed, and the gate goes on without it: $CACHE_DIR/read-only/results/[^:/]+: EACCES" \
          "$STAGES_DIR/cached.out" || fail "the warning must name the path and the error: $(cat "$STAGES_DIR/cached.out")"
        assert_json "$RESULT" "r.cache.status === 'failed' && r.cache.reason.includes('EACCES') && r.verdict === '$2'"
        unset CI_CD_DEPLOYMENT_CONFIG
        v2_gate cached
        assert_code "$1" "the same gate with no cache"
        assert_json "$RESULT" "r.verdict === '$2'"
      ) || exit 1
    }
    read_only_gate 0 pass
    edit_config cached 'c.stages.unit.commands.push("exit 4")'
    git_commit "$STAGES_DIR/cached" unit-fails
    read_only_gate 1 fail
    chmod 755 "$CACHE_DIR/read-only"
    git -C "$STAGES_DIR/cached" reset -q --hard HEAD~2

    # A run that stores an entry removes the entries that no run used for
    # keep_days days, and keeps the others. A run that stores nothing removes nothing.
    OLD="$STORE/$(printf 'a%.0s' $(seq 64))"
    YOUNG="$STORE/$(printf 'b%.0s' $(seq 64))"
    mkdir -p "$OLD" "$YOUNG"
    : >"$OLD/entry.json"
    : >"$YOUNG/entry.json"
    touch -d '31 days ago' "$OLD/entry.json"
    touch -d '29 days ago' "$YOUNG/entry.json"
    v2_gate cached
    assert_code 0 "a gate that stores nothing"
    test "$(started "$STAGES_DIR/cached.out")" = 'coverage vulns ' || fail "every stored stage must be reused: $(cat "$STAGES_DIR/cached.out")"
    test -d "$OLD" || fail "a run that stores nothing must remove nothing"
    printf 'removal\n' >>"$STAGES_DIR/cached/app/README.md"
    git_commit "$STAGES_DIR/cached" removal
    v2_gate cached
    assert_code 0 "a gate that stores entries"
    test ! -e "$OLD" || fail "a run that stores an entry must remove an entry older than keep_days"
    test -d "$YOUNG" || fail "a run must keep an entry younger than keep_days"

    # A reused stage reports its flakes and quarantined tests as the run that stored it.
    v2_repo retry-cached gate-v2-retry
    printf 'reports/\n' >"$STAGES_DIR/retry-cached/.gitignore"
    git_commit "$STAGES_DIR/retry-cached" ignore
    for row in "flaky flakes [{ stage: 'unit', id: 'test/math.test.js::adds' }]" \
      "quarantined quarantined [{ stage: 'unit', id: 'test/math.test.js::slow network', bug: 'BUG-7' }]"; do
      set -- $row
      RETRY_CASE=$1
      field=$2
      shift 2
      printf '%s\n' "$RETRY_CASE" >|"$STAGES_DIR/retry-cached/case.txt"
      git_commit "$STAGES_DIR/retry-cached" "$RETRY_CASE"
      rm -f "$RETRY_MARKER"
      v2_gate retry-cached --mode full
      assert_code 0 "the first gate of the $RETRY_CASE case"
      assert_json "$RESULT" "JSON.stringify(r.$field) === JSON.stringify($*)"
      cp "$RESULT" "$STAGES_DIR/retry-cached-first.json"
      rm -f "$RETRY_MARKER"
      v2_gate retry-cached --mode full
      assert_code 0 "the second gate of the $RETRY_CASE case"
      assert_gate_schema "$RESULT"
      assert_reused "$RESULT" "$STAGES_DIR/retry-cached-first.json" "$HEAD" unit
      assert_json "$RESULT" "JSON.stringify(r.$field) === JSON.stringify($*)"
      assert_json "$RESULT" "JSON.stringify([r.flakes, r.quarantined]) === JSON.stringify([require('$STAGES_DIR/retry-cached-first.json').flakes, require('$STAGES_DIR/retry-cached-first.json').quarantined])"
      assert_not_contains 'running it once more|quarantined test failed' "$STAGES_DIR/retry-cached.out"
    done

    # The removal test's empty entry.json would stop `entries`, which reads every entry.
    rm -rf "$YOUNG"
    # The directory of the entry of the stage $1 for the tree $2.
    entry_dir() {
      entries "$1" "$2" dir
    }

    # bl's test step stores the passes of a tree, and the pre-push hook of the
    # same tree reuses every stored stage, e2e too, with its reports: setup
    # does not run, and coverage gives the same figures.
    v2_repo handoff gate-v2-full
    edit_config handoff 'c.targets = { local: {} }; c.platforms = ["linux/amd64"];
      c.stages.lint.commands = ["echo stage-ran-lint"];
      c.stages.typecheck = { commands: ["echo stage-ran-typecheck"] };
      c.stages.e2e = {
        commands: ["echo stage-ran-e2e", "mkdir -p out && printf \"<testsuites/>\\n\" >out/e2e.xml && printf \"end_of_record\\n\" >out/e2e.lcov"],
        reports: { junit: "out/e2e.xml", coverage: "out/e2e.lcov" }
      }'
    printf 'reports/\nout/\n' >"$STAGES_DIR/handoff/.gitignore"
    git_commit "$STAGES_DIR/handoff" handoff
    HANDOFF_HEAD=$(git -C "$STAGES_DIR/handoff" rev-parse HEAD)
    HANDOFF_TREE=$(git -C "$STAGES_DIR/handoff" rev-parse 'HEAD^{tree}')
    STORED_LIST='lint typecheck unit integration e2e'
    covered 90 80
    export CI_CD_ENTRY_POINT=bl
    v2_gate handoff --target local --platform linux/amd64
    unset CI_CD_ENTRY_POINT
    assert_code 0 "the gate of bl's test step on a cold cache"
    assert_json "$RESULT" "r.entry_point === 'bl'"
    test "$(started "$STAGES_DIR/handoff.out")" = 'setup lint typecheck unit integration e2e coverage vulns ' ||
      fail "the test step must run every stage: $(cat "$STAGES_DIR/handoff.out")"
    cp "$RESULT" "$STAGES_DIR/handoff-first.json"
    (
      export PRE_COMMIT=1 PRE_COMMIT_REMOTE_BRANCH=refs/heads/feature PRE_COMMIT_TO_REF="$HANDOFF_HEAD"
      covered 90 80
      v2_gate handoff --target local --platform linux/amd64
      assert_code 0 "the pre-push hook after the test step"
      assert_gate_schema "$RESULT"
      assert_json "$RESULT" "r.entry_point === 'hook' && r.mode === 'full'"
      assert_reused "$RESULT" "$STAGES_DIR/handoff-first.json" "$HANDOFF_HEAD" "$STORED_LIST"
      assert_json "$RESULT" "r.stages[0].status === 'skip' && r.stages[0].reason.startsWith('no stored stage had to run')"
      test "$(started "$STAGES_DIR/handoff.out")" = 'coverage vulns ' ||
        fail "the hook must run only coverage and vulns: $(cat "$STAGES_DIR/handoff.out")"
      assert_json "$RESULT" "JSON.stringify(r.coverage) === JSON.stringify(require('$STAGES_DIR/handoff-first.json').coverage)"
      for file in e2e/junit.xml e2e/coverage.lcov unit/junit.xml integration/coverage.lcov; do
        assert_file_exists "$(dirname "$RESULT")/$file"
      done
    ) || exit 1

    # Another commit with the same tree reuses the passes of the first one.
    git -C "$STAGES_DIR/handoff" -c user.name=t -c user.email=t@t commit -q --allow-empty -m same-tree
    v2_gate handoff --target local --platform linux/amd64
    assert_code 0 "a gate of another commit with the same tree"
    assert_reused "$RESULT" "$STAGES_DIR/handoff-first.json" "$HANDOFF_HEAD" "$STORED_LIST"
    git -C "$STAGES_DIR/handoff" reset -q --hard "$HANDOFF_HEAD"

    # A report of an entry that is missing or differs, or that entry.json does
    # not list: the stage runs, as with no entry, coverage passes with the
    # reports of that run, and the stage's store repairs the entry, so the next
    # gate reuses it.
    for damage in 'rm "$UNIT_ENTRY/reports/coverage.lcov"' 'printf "not lcov\\n" >"$UNIT_ENTRY/reports/coverage.lcov"' \
      'rm "$UNIT_ENTRY/reports/junit.xml"' 'rm -r "$UNIT_ENTRY/reports"' \
      'entries unit "$HANDOFF_TREE" edit "entry.reports.pop()"' 'entries unit "$HANDOFF_TREE" edit "entry.reports = []"'; do
      UNIT_ENTRY=$(entry_dir unit "$HANDOFF_TREE")
      eval "$damage"
      covered 90 80
      v2_gate handoff --target local --platform linux/amd64
      assert_code 0 "a gate whose unit entry is damaged ($damage)"
      test "$(started "$STAGES_DIR/handoff.out")" = 'setup unit coverage vulns ' ||
        fail "a damaged unit entry must count as none ($damage): $(cat "$STAGES_DIR/handoff.out")"
      test "$(grep -c 'ci-cd: warning: the result cache failed' "$STAGES_DIR/handoff.out")" -eq 1 ||
        fail "a damaged entry must print one warning: $(cat "$STAGES_DIR/handoff.out")"
      assert_file_exists "$(dirname "$RESULT")/unit/junit.xml"
      v2_gate handoff --target local --platform linux/amd64
      assert_code 0 "the gate after a damaged unit entry was repaired ($damage)"
      test "$(started "$STAGES_DIR/handoff.out")" = 'coverage vulns ' ||
        fail "the repaired unit entry must be reused ($damage): $(cat "$STAGES_DIR/handoff.out")"
      assert_file_exists "$(dirname "$RESULT")/unit/coverage.lcov"
    done

    # A restore that fails part way leaves the stage able to run. root ignores the mode.
    if test "$(id -u)" -ne 0; then
      UNIT_ENTRY=$(entry_dir unit "$HANDOFF_TREE")
      chmod 000 "$UNIT_ENTRY/reports/coverage.lcov"
      v2_gate handoff --target local --platform linux/amd64
      chmod 644 "$UNIT_ENTRY/reports/coverage.lcov"
      assert_code 0 "a gate whose unit report cannot be read"
      assert_gate_schema "$RESULT"
      test "$(started "$STAGES_DIR/handoff.out")" = 'setup unit coverage vulns ' ||
        fail "an unreadable report must count as no entry: $(cat "$STAGES_DIR/handoff.out")"
      assert_json "$RESULT" "r.cache.status === 'failed' && r.cache.reason.includes('EACCES')"
    fi

    # An entry with more flakes than a call takes arguments is reused as any entry.
    UNIT_ENTRY=$(entry_dir unit "$HANDOFF_TREE")
    cp "$UNIT_ENTRY/entry.json" "$STAGES_DIR/unit-entry.json"
    node -e '
      const fs = require("node:fs");
      const entry = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      // A flake failed and then passed: the stage ran again.
      entry.result.reran = true;
      entry.flakes = Array.from({ length: 150000 }, (_, index) => ({ stage: "unit", id: `t${index}` }));
      entry.quarantined = Array.from({ length: 150000 }, (_, index) => ({ stage: "unit", id: `q${index}`, bug: "B-1" }));
      fs.writeFileSync(process.argv[1], JSON.stringify(entry));
    ' "$UNIT_ENTRY/entry.json"
    v2_gate handoff --target local --platform linux/amd64
    assert_code 0 "a gate that reuses an entry with 150000 flakes"
    assert_json "$RESULT" "r.flakes.length === 150000 && r.quarantined.length === 150000 && r.stages[3].cache === 'reused'"
    cp "$STAGES_DIR/unit-entry.json" "$UNIT_ENTRY/entry.json"

    # A stage that changes the checkout ends the reuse: a later stage with a
    # stored pass runs, whether the change is to a tracked file, an untracked
    # file, or HEAD at another tree. lint, which has no entry here, runs the
    # script $CHANGE_SCRIPT when it exists.
    CHANGE_SCRIPT="$STAGES_DIR/lint-changes-the-checkout.sh"
    edit_config handoff "c.stages.lint.commands = ['echo stage-ran-lint', 'test ! -e $CHANGE_SCRIPT || sh $CHANGE_SCRIPT']"
    git_commit "$STAGES_DIR/handoff" lint-may-change-the-checkout
    CHANGE_HEAD=$(git -C "$STAGES_DIR/handoff" rev-parse HEAD)
    v2_gate handoff --target local --platform linux/amd64
    assert_code 0 "the gate that stores the passes of the tree"
    for change in 'printf "x\\n" >>app/README.md' 'printf "x\\n" >untracked.txt' \
      'printf "x\\n" >>app/README.md && git -c user.name=t -c user.email=t@t commit -qam moved'; do
      entries lint "$(git -C "$STAGES_DIR/handoff" rev-parse 'HEAD^{tree}')" drop >/dev/null
      printf '%s\n' "$change" >"$CHANGE_SCRIPT"
      v2_gate handoff --target local --platform linux/amd64
      assert_code 0 "a gate whose lint changes the checkout ($change)"
      test "$(started "$STAGES_DIR/handoff.out")" = 'setup lint typecheck unit integration e2e coverage vulns ' ||
        fail "a stage after a change of the checkout must run ($change): $(cat "$STAGES_DIR/handoff.out")"
      assert_contains "$STAGES_DIR/handoff.out" 'ci-cd: stage typecheck: not reused: the checkout changed during the run'
      rm -f "$CHANGE_SCRIPT" "$STAGES_DIR/handoff/untracked.txt"
      git -C "$STAGES_DIR/handoff" reset -q --hard "$CHANGE_HEAD"
    done

    # A forced run (--force or CI_CD_FORCE=1) reads no entry: it runs setup and
    # every stored stage, and stores their passes. lint and setup pass or fail
    # by a file outside the repo, so one tree can pass and then fail.
    LINT_MARKER="$STAGES_DIR/forced-lint-fails"
    SETUP_MARKER="$STAGES_DIR/forced-setup-fails"
    # With this file, lint changes a tracked file and fails.
    LINT_DIRTY="$STAGES_DIR/forced-lint-changes-the-checkout"
    v2_repo forced gate-v2-full
    edit_config forced "c.stages.setup.commands = ['test ! -e $SETUP_MARKER'];
      c.stages.lint.commands = ['test ! -e $LINT_MARKER', 'test ! -e $LINT_DIRTY || { echo changed >>$STAGES_DIR/forced/.gitignore; exit 1; }'];
      c.stages.typecheck = { commands: ['echo stage-ran-typecheck'] }"
    printf 'reports/\nout/\n' >"$STAGES_DIR/forced/.gitignore"
    git_commit "$STAGES_DIR/forced" forced
    FORCED_TREE=$(git -C "$STAGES_DIR/forced" rev-parse 'HEAD^{tree}')
    v2_gate forced
    assert_code 0 "the gate that stores every stage"
    assert_json "$RESULT" "JSON.stringify(r.contradicted) === '[]'"
    ALL_RAN='setup:null lint:ran typecheck:ran unit:ran integration:ran e2e:null coverage:null vulns:null'
    # gate.json $1 of a forced run that passed: setup and every stored stage ran, none is contradicted.
    assert_forced() {
      assert_gate_schema "$1"
      assert_json "$1" "r.verdict === 'pass' && JSON.stringify(r.contradicted) === '[]'"
      assert_json "$1" "r.stages[0].name === 'setup' && r.stages[0].status === 'pass'"
      assert_json "$1" "r.stages.map((s) => s.name + ':' + s.cache).join(' ') === '$ALL_RAN'"
    }
    v2_gate forced --force
    assert_code 0 "a gate with --force"
    assert_forced "$RESULT"
    test "$(started "$STAGES_DIR/forced.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
      fail "--force must run setup and every stored stage: $(cat "$STAGES_DIR/forced.out")"
    CI_CD_FORCE=1
    export CI_CD_FORCE
    v2_gate forced
    assert_code 0 "a gate with CI_CD_FORCE=1"
    assert_forced "$RESULT"
    test "$(started "$STAGES_DIR/forced.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
      fail "CI_CD_FORCE=1 must run setup and every stored stage: $(cat "$STAGES_DIR/forced.out")"
    unset CI_CD_FORCE
    # check takes --force before or after the commit.
    for order in '--force HEAD' 'HEAD --force'; do
      # shellcheck disable=SC2086 # the two words of $order are two arguments
      env TMPDIR="$STAGES_DIR/tmp" "$ROOT/bin/ci" check $order --working-directory "$STAGES_DIR/forced" \
        >|"$STAGES_DIR/forced-check.out" 2>&1 || fail "the check $order must pass: $(cat "$STAGES_DIR/forced-check.out")"
      assert_forced "$STAGES_DIR/forced/.git/ci-cd/gate/$HEAD/gate.json"
      test "$(started "$STAGES_DIR/forced-check.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
        fail "check $order must run setup and every stored stage: $(cat "$STAGES_DIR/forced-check.out")"
    done

    # A forced run stores the pass of a stage that had no entry.
    entries unit "$FORCED_TREE" drop >/dev/null
    v2_gate forced --force
    assert_code 0 "a forced gate with the unit entry missing"
    test "$(entries unit "$FORCED_TREE")" -eq 1 || fail "a forced run must store the unit stage that had no entry"

    # A stage that fails in a forced run whose setup failed contradicts its
    # stored pass too: the entry is removed, so the next plain gate runs setup
    # and the stage again, and fails while the stage still fails.
    touch "$LINT_MARKER" "$SETUP_MARKER"
    v2_gate forced --force --mode full
    assert_code 1 "a forced gate whose setup and lint fail"
    assert_json "$RESULT" "r.contradicted.map((c) => c.stage).join(' ') === 'lint'"
    test "$(entries lint "$FORCED_TREE")" -eq 0 || fail "a lint that fails after a failed setup must lose its entry"
    rm -f "$SETUP_MARKER"
    v2_gate forced
    assert_code 1 "the plain gate after the forced run, with lint still failing"
    test "$(started "$STAGES_DIR/forced.out")" = 'setup lint coverage vulns ' ||
      fail "the plain gate must run setup and the failed lint again: $(cat "$STAGES_DIR/forced.out")"
    # The next case needs a stored lint pass: a gate whose lint passes stores it.
    rm -f "$LINT_MARKER"
    v2_gate forced
    assert_code 0 "the gate that stores lint again"
    touch "$LINT_MARKER"

    # A stage that fails against a stored pass: one line names it with the
    # entry's host and time, gate.json lists it, and the entry is removed.
    STORED_LINT=$(entries lint "$FORCED_TREE" contradicted)
    v2_gate forced --force
    assert_code 1 "a forced gate whose lint fails against a stored pass"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "JSON.stringify(r.contradicted) === JSON.stringify([$STORED_LINT]) && r.contradicted[0].unit === null"
    # A gate.json of a ci-cd from before units has no `unit` in an item: the schema still takes it.
    node -e '
      const fs = require("node:fs");
      const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      for (const item of r.contradicted) delete item.unit;
      fs.writeFileSync(process.argv[2], JSON.stringify(r));
    ' "$RESULT" "$STAGES_DIR/forced-no-unit.json"
    assert_gate_schema "$STAGES_DIR/forced-no-unit.json"
    STORED_AT=$(node -e 'const e = JSON.parse(process.argv[1]); console.log(`${e.environment} at ${e.finished}`)' "$STORED_LINT")
    test "$(grep -c 'against a stored pass' "$STAGES_DIR/forced.out")" -eq 1 ||
      fail "one line must name the contradicted stage: $(cat "$STAGES_DIR/forced.out")"
    assert_contains "$STAGES_DIR/forced.out" \
      "ci-cd: stage lint: failed against a stored pass from $STORED_AT; the stored pass is removed"
    test "$(entries lint "$FORCED_TREE")" -eq 0 || fail "the contradicted lint entry must be removed"
    test "$(entries unit "$FORCED_TREE")" -eq 1 || fail "the unit entry must stay"
    # The next run without --force runs lint again, and contradicts nothing.
    rm -f "$LINT_MARKER"
    v2_gate forced
    assert_code 0 "the gate after a contradicted pass was removed"
    test "$(started "$STAGES_DIR/forced.out")" = 'setup lint coverage vulns ' ||
      fail "the gate after the removal must run lint: $(cat "$STAGES_DIR/forced.out")"
    assert_json "$RESULT" "JSON.stringify(r.contradicted) === '[]'"

    # A stage that fails on a checkout that changed during the forced run says
    # so, and keeps the stored pass: the failure is not one of the key's tree.
    touch "$LINT_DIRTY"
    v2_gate forced --force
    assert_code 1 "a forced gate whose lint changes the checkout and fails"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "JSON.stringify(r.contradicted) === '[]'"
    grep -qE '^ci-cd: stage lint: failed against a stored pass from .+; the stored pass is kept: the checkout changed during the run$' \
      "$STAGES_DIR/forced.out" || fail "the kept pass must be named: $(cat "$STAGES_DIR/forced.out")"
    assert_not_contains 'the stored pass is removed' "$STAGES_DIR/forced.out"
    test "$(entries lint "$FORCED_TREE")" -eq 1 || fail "a failure on a changed checkout must keep the lint entry"
    rm -f "$LINT_DIRTY"
    git -C "$STAGES_DIR/forced" checkout -q -- .gitignore

    # A removal that fails: the line says that the pass is not removed,
    # contradicted lists nothing, and the entry stays. root ignores `chmod a-w`.
    if test "$(id -u)" -ne 0; then
      touch "$LINT_MARKER"
      chmod 555 "$STORE"
      v2_gate forced --force
      chmod 755 "$STORE"
      assert_code 1 "a forced gate whose contradicted pass cannot be removed"
      assert_gate_schema "$RESULT"
      assert_json "$RESULT" "JSON.stringify(r.contradicted) === '[]' && r.cache.status === 'failed'"
      grep -qE '^ci-cd: stage lint: failed against a stored pass from .+; the stored pass could not be removed$' \
        "$STAGES_DIR/forced.out" || fail "the failed removal must be named: $(cat "$STAGES_DIR/forced.out")"
      assert_not_contains 'the stored pass is removed' "$STAGES_DIR/forced.out"
      test "$(entries lint "$FORCED_TREE")" -eq 1 || fail "a removal that fails must leave the lint entry"
      rm -f "$LINT_MARKER"
    fi

    # CI_CD_FORCE takes only 1: any other value, also an empty one, is an error.
    for command in gate check; do
      for value in yes ''; do
        set -- "$command"
        test "$command" = check && set -- check HEAD
        if env CI_CD_FORCE="$value" "$ROOT/bin/ci" "$@" --working-directory "$STAGES_DIR/forced" >|"$STAGES_DIR/forced-bad.out" 2>&1; then
          fail "$command with CI_CD_FORCE='$value' must fail"
        fi
        assert_contains "$STAGES_DIR/forced-bad.out" "CI_CD_FORCE must be 1 or unset; got '$value'."
      done
    done

    # A forced run runs the full mode, whichever way the mode is chosen: by
    # --mode fast, or by a push of a queue repo. setup runs although its
    # lockfiles did not change, and lint's failure stops no later stage.
    edit_config forced 'c.promotion = "queue"'
    printf 'lock\n' >"$STAGES_DIR/forced/deps.lock"
    git_commit "$STAGES_DIR/forced" queue
    # origin/main holds the lockfile as it is: the push changes no lockfile.
    FORCED_ORIGIN=$(git -C "$STAGES_DIR/forced" rev-parse refs/remotes/origin/main)
    git -C "$STAGES_DIR/forced" update-ref refs/remotes/origin/main HEAD
    touch "$LINT_MARKER"
    (
      export PRE_COMMIT_REMOTE_BRANCH=refs/heads/main PRE_COMMIT_TO_REF="$(git -C "$STAGES_DIR/forced" rev-parse HEAD)"
      v2_gate forced
      assert_code 1 "a queue push whose lint fails"
      test "$(started "$STAGES_DIR/forced.out")" = 'lint ' || fail "a queue push runs the fast mode: $(cat "$STAGES_DIR/forced.out")"
      for force in '--mode fast --force' 'CI_CD_FORCE=1'; do
        if test "$force" = 'CI_CD_FORCE=1'; then
          export CI_CD_FORCE=1
          v2_gate forced
          unset CI_CD_FORCE
        else
          v2_gate forced --mode fast --force
        fi
        assert_code 1 "a forced gate ($force) whose lint fails"
        assert_gate_schema "$RESULT"
        assert_json "$RESULT" "r.mode === 'full'"
        test "$(started "$STAGES_DIR/forced.out")" = 'setup lint typecheck unit integration coverage vulns ' ||
          fail "a forced gate ($force) must run every stage in the full mode: $(cat "$STAGES_DIR/forced.out")"
      done
    ) || exit 1
    rm -f "$LINT_MARKER"
    git -C "$STAGES_DIR/forced" update-ref refs/remotes/origin/main "$FORCED_ORIGIN"
    git -C "$STAGES_DIR/forced" reset -q --hard HEAD^

    # A forced run with no stored stage to run still runs setup, and its failure fails the gate.
    edit_config forced 'for (const name of ["lint", "typecheck", "unit", "integration", "e2e", "coverage"]) c.stages[name] = { skip: "the case runs setup alone" }'
    git_commit "$STAGES_DIR/forced" setup-alone
    touch "$SETUP_MARKER"
    v2_gate forced
    assert_code 0 "a gate with setup alone, which waits for a stored stage that never runs"
    v2_gate forced --force
    assert_code 1 "a forced gate whose setup, the only stage besides vulns, fails"
    assert_stages "$RESULT" 'setup:fail lint:skip typecheck:skip unit:skip integration:skip e2e:skip coverage:skip vulns:pass'
    rm -f "$SETUP_MARKER"
    git -C "$STAGES_DIR/forced" reset -q --hard HEAD^

    # The run log: with a deployment config, each gate and check appends one
    # record to <run_log>/<project name>.jsonl, for a pass and for a fail.
    rm -rf "$CACHE_DIR/runs"
    RUN_LOG="$CACHE_DIR/runs/gate-v2-full.jsonl"
    log_lines() {
      if test -e "$RUN_LOG"; then wc -l <"$RUN_LOG" | tr -d ' '; else echo 0; fi
    }
    v2_gate forced
    assert_code 0 "a gate that appends to the run log"
    test "$(log_lines)" -eq 1 || fail "a gate that passes must append one record: $(log_lines)"
    assert_last_record "$RUN_LOG" gate-v2-full "$RESULT"
    assert_json "$RESULT" "r.stages.some((s) => s.cache === 'reused')"
    touch "$LINT_MARKER"
    v2_gate forced --force
    assert_code 1 "a gate that fails and appends to the run log"
    test "$(log_lines)" -eq 2 || fail "a gate that fails must append one record: $(log_lines)"
    assert_last_record "$RUN_LOG" gate-v2-full "$RESULT"
    rm -f "$LINT_MARKER"
    env TMPDIR="$STAGES_DIR/tmp" "$ROOT/bin/ci" check HEAD --working-directory "$STAGES_DIR/forced" \
      >|"$STAGES_DIR/forced-check.out" 2>&1 || fail "the check must pass: $(cat "$STAGES_DIR/forced-check.out")"
    test "$(log_lines)" -eq 3 || fail "a check must append one record: $(log_lines)"
    assert_last_record "$RUN_LOG" gate-v2-full "$STAGES_DIR/forced/.git/ci-cd/gate/$HEAD/gate.json"
    env CI_CD_ENTRY_POINT=bl "$ROOT/bin/ci" gate --working-directory "$STAGES_DIR/forced" >/dev/null 2>&1 ||
      fail "the gate with CI_CD_ENTRY_POINT=bl must pass"
    test "$(log_lines)" -eq 4 || fail "the gate with CI_CD_ENTRY_POINT=bl must append one record: $(log_lines)"
    # Without a deployment config, a run appends nothing.
    (
      unset CI_CD_DEPLOYMENT_CONFIG
      v2_gate forced
      assert_code 0 "a gate without a deployment config"
      test "$(log_lines)" -eq 4 || fail "a gate without a deployment config must append nothing"
    ) || exit 1

    # A gate that cannot publish its gate.json appends no record: the run log
    # holds only the runs that published one. lint makes the place of the gate's
    # reports read-only, so the move into place fails. root ignores the mode.
    if test "$(id -u)" -ne 0; then
      UNPUBLISHED="$STAGES_DIR/unpublished"
      mkdir -p "$UNPUBLISHED"
      edit_config forced "c.stages.lint.commands.push('chmod 555 $UNPUBLISHED')"
      git_commit "$STAGES_DIR/forced" unpublished
      before=$(log_lines)
      (
        CI_ARTIFACTS_DIR="$UNPUBLISHED"
        export CI_ARTIFACTS_DIR
        v2_gate forced
        test "$V2_CODE" -ne 0 || fail "a gate that cannot publish its gate.json must fail"
        test ! -e "$UNPUBLISHED/gate/gate.json" || fail "the gate.json must not be published"
      ) || exit 1
      chmod 755 "$UNPUBLISHED"
      test "$(log_lines)" -eq "$before" || fail "a gate that publishes no gate.json must append no record"
      git -C "$STAGES_DIR/forced" reset -q --hard HEAD^
    fi

    # A run log that cannot be written: the verdict does not change, one
    # warning names the path and the error, and cache.status is failed. root
    # ignores `chmod a-w`.
    if test "$(id -u)" -ne 0; then
      mkdir -p "$CACHE_DIR/runs-read-only"
      chmod 555 "$CACHE_DIR/runs-read-only"
      deployment_config "$CACHE_DIR" runs-read-only.json store runs-read-only
      (
        CI_CD_DEPLOYMENT_CONFIG="$CACHE_DIR/runs-read-only.json"
        for verdict in pass fail; do
          if test "$verdict" = fail; then touch "$LINT_MARKER"; fi
          v2_gate forced --force
          rm -f "$LINT_MARKER"
          if test "$verdict" = pass; then assert_code 0 "a gate with a read-only run log"; else assert_code 1 "a failing gate with a read-only run log"; fi
          assert_gate_schema "$RESULT"
          assert_json "$RESULT" "r.verdict === '$verdict' && r.cache.status === 'failed' && r.cache.reason.includes('EACCES')"
          test "$(grep -c 'ci-cd: warning: the result cache failed' "$STAGES_DIR/forced.out")" -eq 1 ||
            fail "a read-only run log must print one warning: $(cat "$STAGES_DIR/forced.out")"
          grep -qE "^ci-cd: warning: the result cache failed, and the gate goes on without it: $CACHE_DIR/runs-read-only/gate-v2-full[.]jsonl: EACCES" \
            "$STAGES_DIR/forced.out" || fail "the warning must name the run log and the error: $(cat "$STAGES_DIR/forced.out")"
        done
      ) || exit 1
      chmod 755 "$CACHE_DIR/runs-read-only"
      test ! -e "$CACHE_DIR/runs-read-only/gate-v2-full.jsonl" || fail "a read-only run log must stay empty"
    fi

    # ci stats: one row for each repo and entry point. A line that is not a
    # record is skipped and counted.
    printf '{ not json\n' >>"$RUN_LOG"
    stats() {
      set +e
      "$ROOT/bin/ci" stats "$@" >|"$STAGES_DIR/stats.out" 2>|"$STAGES_DIR/stats.err"
      STATS_CODE=$?
      set -e
    }
    stats
    test "$STATS_CODE" -eq 0 || fail "ci stats must pass: $(cat "$STAGES_DIR/stats.err")"
    assert_contains "$STAGES_DIR/stats.err" "ci-cd: stats: skipped 1 line(s) of $CACHE_DIR/runs that are not run records"
    test "$(head -n 1 "$STAGES_DIR/stats.out")" = \
      'repo          entry point  runs  stages ran  seconds ran  stages reused  seconds saved  units ran  units reused' ||
      fail "ci stats must print its header: $(cat "$STAGES_DIR/stats.out")"
    test "$(wc -l <"$STAGES_DIR/stats.out")" -eq 3 || fail "ci stats must print two rows: $(cat "$STAGES_DIR/stats.out")"
    grep -qE '^gate-v2-full  bl +1 ' "$STAGES_DIR/stats.out" || fail "ci stats must print the bl row: $(cat "$STAGES_DIR/stats.out")"
    grep -qE '^gate-v2-full  command +3 ' "$STAGES_DIR/stats.out" ||
      fail "ci stats must print the command row: $(cat "$STAGES_DIR/stats.out")"
    stats --json
    test "$STATS_CODE" -eq 0 || fail "ci stats --json must pass: $(cat "$STAGES_DIR/stats.err")"
    # The JSON rows hold the totals of the records in the run log. This repo
    # has no stage with units, so it counts no unit.
    node -e '
      const fs = require("node:fs");
      const [log, out] = process.argv.slice(1);
      const records = fs.readFileSync(log, "utf8").split("\n").flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const rows = JSON.parse(fs.readFileSync(out, "utf8"));
      const sum = (list, value) => Math.round(list.reduce((total, item) => total + value(item), 0) * 10) / 10;
      for (const entryPoint of ["bl", "command"]) {
        const mine = records.filter((r) => r.entry_point === entryPoint);
        const stages = mine.flatMap((r) => r.stages);
        const ran = stages.filter((s) => s.seconds !== null);
        const reused = stages.filter((s) => s.cache === "reused");
        const want = {
          repo: "gate-v2-full", entry_point: entryPoint, runs: mine.length,
          stages_ran: ran.length, seconds_ran: sum(ran, (s) => s.seconds),
          stages_reused: reused.length, seconds_saved: sum(reused, (s) => s.saved_seconds),
          units_ran: 0, units_reused: 0,
        };
        const row = rows.find((r) => r.entry_point === entryPoint);
        if (JSON.stringify(row) !== JSON.stringify(want) || rows.length !== 2 || want.stages_reused === 0) {
          console.error(JSON.stringify(rows), JSON.stringify(want));
          process.exit(1);
        }
      }
    ' "$RUN_LOG" "$STAGES_DIR/stats.out" || fail "ci stats --json must total the run log: $(cat "$STAGES_DIR/stats.out")"
    # --since counts only the runs that finished on or after the date.
    stats --json --since 2000-01-01
    assert_json "$STAGES_DIR/stats.out" "r.length === 2"
    stats --json --since "$(date -u -d tomorrow +%F)"
    assert_json "$STAGES_DIR/stats.out" "r.length === 0"
    stats --since 2026-02-30
    test "$STATS_CODE" -ne 0 || fail "ci stats must refuse a date that does not exist"
    assert_contains "$STAGES_DIR/stats.err" "--since must be a date YYYY-MM-DD; got '2026-02-30'."
    # stats reads no checkout and no .ci-cd.json, so it refuses their options.
    for option in --config --target --platform --working-directory; do
      stats "$option" "$STAGES_DIR/forced"
      test "$STATS_CODE" -ne 0 || fail "ci stats must refuse $option"
      assert_contains "$STAGES_DIR/stats.err" "Unknown option: $option"
    done
    # With no run log, no row and exit 0.
    deployment_config "$CACHE_DIR" no-runs.json store no-runs
    (
      CI_CD_DEPLOYMENT_CONFIG="$CACHE_DIR/no-runs.json"
      stats
      test "$STATS_CODE" -eq 0 || fail "ci stats with no run log must pass: $(cat "$STAGES_DIR/stats.err")"
      test ! -s "$STAGES_DIR/stats.out" || fail "ci stats with no run log must print no row: $(cat "$STAGES_DIR/stats.out")"
      stats --json
      assert_json "$STAGES_DIR/stats.out" "r.length === 0"
    ) || exit 1
    # A run log that is a file, not a directory: one ci-cd line that names it, no stack trace.
    printf '' >|"$CACHE_DIR/runs-file"
    deployment_config "$CACHE_DIR" runs-file.json store runs-file
    (
      CI_CD_DEPLOYMENT_CONFIG="$CACHE_DIR/runs-file.json"
      stats
      test "$STATS_CODE" -ne 0 || fail "ci stats must fail when the run log is not a directory"
      assert_contains "$STAGES_DIR/stats.err" "ci-cd: stats: cannot read the run log $CACHE_DIR/runs-file: ENOTDIR"
      test "$(wc -l <"$STAGES_DIR/stats.err")" -eq 1 || fail "ci stats must print one error line: $(cat "$STAGES_DIR/stats.err")"
    ) || exit 1
    # Without a deployment config, stats fails and names the variable.
    (
      unset CI_CD_DEPLOYMENT_CONFIG
      stats
      test "$STATS_CODE" -ne 0 || fail "ci stats without a deployment config must fail"
      assert_contains "$STAGES_DIR/stats.err" \
        'stats reads the run log that the deployment config names: set CI_CD_DEPLOYMENT_CONFIG.'
    ) || exit 1
  ) || exit 1

  # A test stage with units runs one command for each unit; see
  # tests/fixtures/gate-v2-units/units/unit.sh for the variables that pick a
  # unit's outcome. Each unit appends its start and end lines to UNITS_MARKS.
  v2_repo units gate-v2-units
  UNITS_MARKS="$STAGES_DIR/units-marks"
  UNITS_FLAKY_MARKER="$STAGES_DIR/units-flaky"
  export UNITS_MARKS UNITS_FLAKY_MARKER
  units_gate() {
    rm -f "$UNITS_MARKS" "$UNITS_FLAKY_MARKER"
    v2_gate units "$@"
  }
  # The unit directory of the unit $1 in the reports directory of RESULT.
  unit_dir() {
    printf '%s/unit/units/%s' "$(dirname "$RESULT")" "$(sh "$ROOT/tests/fixtures/gate-v2-units/units/dir-name.sh" "$1")"
  }
  # The number of starts of the unit $1 in UNITS_MARKS.
  starts() {
    grep -c "^start $1 " "$UNITS_MARKS" || true
  }
  # UNITS_MARKS never shows more than $1 units at once, and shows $1 at once at some time.
  assert_at_most_running() {
    node -e '
      let running = 0, most = 0;
      for (const line of require("node:fs").readFileSync(process.argv[1], "utf8").split("\n")) {
        if (line.startsWith("start ")) most = Math.max(most, ++running);
        if (line.startsWith("end ")) running--;
      }
      if (most !== Number(process.argv[2])) {
        console.error(`at most ${most} units ran at once`);
        process.exit(1);
      }
    ' "$UNITS_MARKS" "$1" || fail "at most $1 units must run at once: $(cat "$UNITS_MARKS")"
  }

  # Each unit that list prints starts once, with CI_CD_UNIT and its own new
  # CI_CD_UNIT_DIR, at most concurrency (2) at once. A unit that passes prints
  # one line and none of its output.
  covered 100 100
  units_gate --mode full
  assert_code 0 "a gate whose units pass"
  assert_gate_schema "$RESULT"
  assert_stages "$RESULT" 'setup:pass lint:pass typecheck:skip unit:pass integration:pass e2e:skip coverage:pass vulns:pass'
  for unit in tests/a.test.sh tests/b.test.sh tests/c.test.sh; do
    test "$(starts "$unit")" = 1 || fail "the unit $unit must start once: $(cat "$UNITS_MARKS")"
    test "$(grep "^start $unit " "$UNITS_MARKS" | cut -d' ' -f3 | sed -E 's/[.]run-[A-Za-z0-9]{6}//')" = "$(unit_dir "$unit")" ||
      fail "the unit $unit must run in its own directory: $(cat "$UNITS_MARKS")"
    assert_file_exists "$(unit_dir "$unit")/junit.xml"
    assert_file_exists "$(unit_dir "$unit")/coverage.lcov"
    grep -qE "^ci-cd: unit $unit: pass \([0-9]+([.][0-9])? s\)$" "$STAGES_DIR/units.out" ||
      fail "the unit $unit must print its pass line: $(cat "$STAGES_DIR/units.out")"
  done
  test "$(grep -c '^start ' "$UNITS_MARKS")" = 3 || fail "three units must start: $(cat "$UNITS_MARKS")"
  assert_at_most_running 2
  assert_not_contains 'unit-output|unit-error' "$STAGES_DIR/units.out"
  assert_json "$RESULT" "JSON.stringify(r.stages[3].units.map((u) => [u.name, u.status, u.cache, u.saved_seconds, u.reran])) ===
    JSON.stringify(['a', 'b', 'c'].map((n) => ['tests/' + n + '.test.sh', 'pass', 'ran', null, false]))"
  assert_json "$RESULT" "r.stages[3].units.every((u) => u.seconds > 0) && r.stages[3].exit_code === 0 && r.stages[3].reran === false"
  assert_json "$RESULT" "r.stages.filter((s) => s.name !== 'unit').every((s) => s.units === null)"
  # The coverage stage reads each unit's report. The units' reports of the stage
  # count together, in one run: a unit's report that counts no line alone
  # cannot fail the stage.
  unit_reports="$(unit_dir tests/a.test.sh)/coverage.lcov $(unit_dir tests/b.test.sh)/coverage.lcov $(unit_dir tests/c.test.sh)/coverage.lcov"
  test "$(diff_cover_args 1 | cut -d' ' -f1-4)" = "$unit_reports $(dirname "$RESULT")/integration/coverage.lcov" ||
    fail "coverage must read each unit's report: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  test "$(diff_cover_args 3)" = \
    "$unit_reports --ignore-staged --ignore-unstaged $EMPTY_TREE_COMPARE --format json:$(dirname "$RESULT")/coverage/total-unit.json" ||
    fail "the unit reports must count together: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  test "$(wc -l <"$FAKE_DIFF_COVER_DIR/args")" -eq 4 || fail "diff-cover must run four times: $(cat "$FAKE_DIFF_COVER_DIR/args")"
  # When the units' reports together count no line, the stage fails.
  covered 100 100
  printf '{"total_num_lines": 0, "total_num_violations": 0}\n' >|"$FAKE_DIFF_COVER_DIR/unit.json"
  units_gate --mode full
  assert_code 1 "units whose reports together count no line"
  assert_contains "$STAGES_DIR/units.out" "ci-cd: coverage: the unit stage's coverage reports of its units count no line: "
  rm "$FAKE_DIFF_COVER_DIR/unit.json"

  # A unit that fails prints its line with fail and then its whole output. The
  # fast mode runs it once.
  (
    export UNITS_FAIL=tests/a.test.sh
    units_gate --mode fast
    assert_code 1 "a fast check with a failed unit"
    assert_gate_schema "$RESULT"
    test "$(grep -A2 -E '^ci-cd: unit tests/a[.]test[.]sh: fail \([0-9.]+ s\)$' "$STAGES_DIR/units.out" | tail -n 2 | tr '\n' ' ')" = \
      'unit-output tests/a.test.sh unit-error tests/a.test.sh ' ||
      fail "a failed unit must print its whole output after its line: $(cat "$STAGES_DIR/units.out")"
    assert_not_contains 'unit-output tests/[bc]|running it once more' "$STAGES_DIR/units.out"
    test "$(starts tests/a.test.sh)" = 1 || fail "the fast mode must not run a unit again: $(cat "$UNITS_MARKS")"
    assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].exit_code === 1 && r.stages[3].reran === false"
    assert_json "$RESULT" "r.stages[3].units[0].status === 'fail' && r.stages[3].units[0].reran === false"
    # The full mode runs it once more, and the second run decides.
    units_gate --mode full
    assert_code 1 "a unit that fails twice"
    test "$(starts tests/a.test.sh)" = 2 || fail "the full mode must run a failed unit once more: $(cat "$UNITS_MARKS")"
    assert_contains "$STAGES_DIR/units.out" 'ci-cd: unit tests/a.test.sh: failed; running it once more'
    assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === true && r.flakes.length === 0"
    assert_json "$RESULT" "r.stages[3].units.map((u) => u.status + ':' + u.reran).join(' ') === 'fail:true pass:false pass:false'"
    assert_file_exists "$(unit_dir tests/a.test.sh).first/junit.xml"
  ) || exit 1
  # A unit that fails once and then passes: the stage passes, and gate.json
  # lists the flake. Its second run starts after the other units have ended,
  # and no other unit runs beside it.
  (
    export UNITS_FLAKY=tests/b.test.sh
    units_gate --mode full
    assert_code 0 "a flaky unit"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "JSON.stringify(r.flakes) === JSON.stringify([{ stage: 'unit', id: 'tests/b.test.sh::works' }])"
    assert_json "$RESULT" "r.stages[3].status === 'pass' && r.stages[3].reran === true && r.stages[3].units[1].reran === true"
    assert_contains "$STAGES_DIR/units.out" 'ci-cd: unit tests/b.test.sh: flaky test, failed and then passed: tests/b.test.sh::works'
    tail -n 2 "$UNITS_MARKS" | cut -d' ' -f1-2 | tr '\n' ' ' >|"$STAGES_DIR/units-last"
    test "$(cat "$STAGES_DIR/units-last")" = 'start tests/b.test.sh end tests/b.test.sh ' ||
      fail "the rerun must run alone, after the other units: $(cat "$UNITS_MARKS")"
    test "$(starts tests/b.test.sh)" = 2 || fail "the flaky unit must run twice: $(cat "$UNITS_MARKS")"
  ) || exit 1
  # A unit whose failed tests are all quarantined passes, and runs once.
  (
    export UNITS_QUARANTINED=tests/b.test.sh
    units_gate --mode full
    assert_code 0 "a unit that fails only a quarantined test"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify([{ stage: 'unit', id: 'tests/b.test.sh::slow network', bug: 'BUG-12' }])"
    assert_json "$RESULT" "r.stages[3].units[1].status === 'pass' && r.stages[3].units[1].reran === false"
    test "$(starts tests/b.test.sh)" = 1 || fail "a quarantined unit must not run again: $(cat "$UNITS_MARKS")"
  ) || exit 1
  # A unit's quarantined test goes in gate.json also when the stage fails
  # after the unit passed: one unit at a time, b passes by the quarantine rule
  # and makes the units directory read-only, so c's directory cannot be made.
  # root ignores `chmod a-w`.
  if test "$(id -u)" -ne 0; then
    (
      export UNITS_QUARANTINED=tests/b.test.sh UNITS_LOCK=tests/b.test.sh
      edit_config units 'c.stages.unit.units.concurrency = 1'
      units_gate --mode full
      chmod u+w "$(dirname "$(unit_dir tests/b.test.sh)")"
      git -C "$STAGES_DIR/units" checkout -q -- .ci-cd.json
      assert_code 1 "a unit stage that fails after a unit passed by the quarantine rule"
      assert_gate_schema "$RESULT"
      assert_json "$RESULT" "JSON.stringify(r.quarantined) === JSON.stringify([{ stage: 'unit', id: 'tests/b.test.sh::slow network', bug: 'BUG-12' }])"
      assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].units.map((u) => u.status + ':' + u.cache).join(' ') === 'pass:ran pass:ran fail:null'"
      # c has no verdict and no unit failed, so the stage has no exit code.
      assert_json "$RESULT" "r.stages[3].exit_code === null"
    ) || exit 1
    # An error before any unit starts leaves the stage with no exit code: the
    # list makes the stage's directory read-only, so no unit's directory can
    # be made.
    (
      export UNITS_LOCK_STAGE=1
      units_gate --mode full
      chmod -R u+w "$(dirname "$RESULT")/unit"
      assert_code 1 "a unit stage whose first unit's directory cannot be made"
      assert_gate_schema "$RESULT"
      test ! -e "$UNITS_MARKS" || fail "no unit may start: $(cat "$UNITS_MARKS")"
      assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].exit_code === null && r.stages[3].units.every((u) => u.cache === null)"
    ) || exit 1
  fi
  # A unit whose command exits 0 and leaves a report missing fails, and the
  # full mode does not run it again, as for a test stage.
  (
    export UNITS_NO_COVERAGE=tests/c.test.sh
    units_gate --mode full
    assert_code 1 "a unit that passes with a report missing"
    assert_gate_schema "$RESULT"
    assert_contains "$STAGES_DIR/units.out" 'ci-cd: unit tests/c.test.sh: its commands passed, and a report is missing: coverage.lcov'
    assert_not_contains 'running it once more' "$STAGES_DIR/units.out"
    test "$(starts tests/c.test.sh)" = 1 || fail "a unit with a report missing must not run again: $(cat "$UNITS_MARKS")"
    assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].reran === false && r.stages[3].exit_code === 0"
    assert_json "$RESULT" "r.stages[3].units.map((u) => u.status + ':' + u.reran).join(' ') === 'pass:false pass:false fail:false'"
  ) || exit 1
  # A report is a file of its own: directories at the paths of both reports
  # are missing reports too.
  (
    export UNITS_REPORT_DIRS=tests/c.test.sh
    units_gate --mode full
    assert_code 1 "a unit that passes with directories at its reports' paths"
    assert_contains "$STAGES_DIR/units.out" \
      'ci-cd: unit tests/c.test.sh: its commands passed, and a report is missing: junit.xml, coverage.lcov'
    assert_not_contains 'running it once more' "$STAGES_DIR/units.out"
    assert_json "$RESULT" "r.stages[3].units.map((u) => u.status + ':' + u.reran).join(' ') === 'pass:false pass:false fail:false'"
  ) || exit 1
  # A report reached through a symbolic link, or a hard link to the other
  # report, is missing too: a link can break when the run removes other files
  # of the unit or moves its reports into place.
  for switch in UNITS_LINK_REPORT UNITS_HARD_REPORT; do
    (
      export "$switch=tests/c.test.sh"
      units_gate --mode full
      assert_code 1 "a unit that leaves a report as a link ($switch)"
      assert_contains "$STAGES_DIR/units.out" 'ci-cd: unit tests/c.test.sh: its commands passed, and a report is missing: coverage.lcov'
    ) || exit 1
  done

  # The stage fails, and no unit starts, when list fails, prints no name or
  # prints a name twice, or when whole_tree names a unit that list did not print.
  units_list_fails() {
    units_gate --mode full
    assert_code 1 "$1"
    assert_gate_schema "$RESULT"
    assert_json "$RESULT" "r.stages[3].status === 'fail' && JSON.stringify(r.stages[3].units) === '[]'"
    test ! -e "$UNITS_MARKS" || fail "no unit may start when $1: $(cat "$UNITS_MARKS")"
    assert_contains "$STAGES_DIR/units.out" "$2"
  }
  for case in 'fail:ci-cd: the unit list failed (3): sh units/list.sh' \
    'empty:ci-cd: the unit list printed no unit: sh units/list.sh' \
    'twice:ci-cd: the unit list printed a unit twice: tests/a.test.sh'; do
    (
      export UNITS_LIST="${case%%:*}"
      units_list_fails "list prints $UNITS_LIST" "${case#*:}"
      # A failed list's output follows its line.
      if [ "$UNITS_LIST" = fail ]; then assert_contains "$STAGES_DIR/units.out" 'list-failed'; fi
    ) || exit 1
  done
  edit_config units 'c.stages.unit.units.whole_tree = ["tests/c.test.sh", "tests/d.test.sh"]'
  units_list_fails "whole_tree names an unknown unit" \
    'ci-cd: units.whole_tree names a unit that the unit list did not print: tests/d.test.sh'
  git -C "$STAGES_DIR/units" checkout -q -- .ci-cd.json

  # Stops each process whose PID UNITS_MARKS lists (`pid <pid>`), and prints
  # the ones that were still there. The check and the cleanup act only on the
  # sleeps of this suite's own units.
  kill_unit_sleeps() {
    for pid in $(sed -n 's/^pid //p' "$UNITS_MARKS" 2>/dev/null); do
      if kill -0 "$pid" 2>/dev/null; then
        printf '%s ' "$pid"
        kill -KILL "$pid" 2>/dev/null || true
      fi
    done
  }
  # The signals $2 (a space between two), one after another 0.35 s apart, to
  # a gate that runs two unit commands end both, and each process that they
  # started; the gate exits with 128 and the first signal's number. A second
  # signal while the gate stops its units changes nothing. $1 names the gate,
  # $3 is its exit code, and the rest are the gate's arguments. UNITS_HANG or
  # UNITS_HANG_TRAP makes each unit start a sleep and append its PID to
  # UNITS_MARKS.
  interrupted_units() {
    label=$1
    signals=$2
    want=$3
    shift 3
    rm -f "$UNITS_MARKS"
    "$ROOT/bin/ci" gate --mode full "$@" >|"$STAGES_DIR/units.out" 2>&1 &
    units_pid=$!
    tries=0
    until [ "$(grep -c '^pid ' "$UNITS_MARKS" 2>/dev/null)" = 2 ]; do
      tries=$((tries + 1))
      if [ "$tries" -ge 100 ]; then
        kill -KILL "$units_pid" 2>/dev/null || true
        kill_unit_sleeps >/dev/null
        fail "two units did not start their sleeps in $label: $(cat "$STAGES_DIR/units.out")"
      fi
      sleep 0.1
    done
    for signal in $signals; do
      kill -"$signal" "$units_pid" 2>/dev/null || true
      sleep 0.35
    done
    set +e
    wait "$units_pid"
    units_code=$?
    set -e
    running=$(kill_unit_sleeps)
    test -z "$running" || fail "$label left a unit's process running: $running"
    test "$units_code" -eq "$want" || fail "$label must exit $want, got $units_code: $(cat "$STAGES_DIR/units.out")"
    test "$(grep -c '^start ' "$UNITS_MARKS")" = 2 || fail "$label must start no other unit: $(cat "$UNITS_MARKS")"
  }
  (
    export UNITS_HANG=1
    interrupted_units 'an interrupted gate with units' TERM 143 --working-directory "$STAGES_DIR/units"
  ) || exit 1
  # A process of a unit that ignores SIGTERM and SIGINT outlives the unit's
  # shell; the gate kills it after its grace time, also when a second SIGTERM
  # or a SIGINT comes during that time.
  (
    export UNITS_HANG_TRAP=1
    interrupted_units 'an interrupted gate whose units ignore SIGTERM' TERM 143 --working-directory "$STAGES_DIR/units"
    interrupted_units 'a gate that gets SIGTERM twice' 'TERM TERM' 143 --working-directory "$STAGES_DIR/units"
    interrupted_units 'a gate that gets SIGTERM and then SIGINT' 'TERM INT' 143 --working-directory "$STAGES_DIR/units"
  ) || exit 1
  # A gate outside git keeps no record, and stops its units all the same.
  (
    cp -R "$ROOT/tests/fixtures/gate-v2-units" "$STAGES_DIR/units-outside-git"
    export UNITS_HANG=1 CI_ARTIFACTS_DIR="$STAGES_DIR/units-outside-git-artifacts"
    interrupted_units 'an interrupted gate outside git' TERM 143 --working-directory "$STAGES_DIR/units-outside-git"
  ) || exit 1

  # The result cache stores a pass for each unit, under a key made from the
  # files that the unit's inputs file names, and a unit runs again only when a
  # commit changes one of them or a file that every unit reads. Each unit's
  # inputs file names the unit's own file in tests/ (units/unit.sh).
  (
    deployment_config "$STAGES_DIR/units-cache" config.json store
    CI_CD_DEPLOYMENT_CONFIG="$STAGES_DIR/units-cache/config.json"
    export CI_CD_DEPLOYMENT_CONFIG
    UNITS_STORE="$STAGES_DIR/units-cache/store"
    UNITS_REPO="$STAGES_DIR/units"
    printf 'out/\n' >"$UNITS_REPO/.gitignore"
    git_commit "$UNITS_REPO" ignore-reports
    # Runs a full gate that must exit $2 (default 0), as $1 says. STARTED is
    # the units that started, in name order, each followed by a space.
    cached_gate() {
      covered 100 100
      units_gate --mode full
      assert_code "${2:-0}" "$1"
      assert_gate_schema "$RESULT"
      STARTED=$(grep '^start ' "$UNITS_MARKS" 2>/dev/null | cut -d' ' -f2 | sort | tr '\n' ' ' || true)
    }
    # The units that started must be $2, as STARTED gives them, in the gate $1.
    assert_started() {
      test "$STARTED" = "$2" || fail "$1 must start the units '$2', not '$STARTED': $(cat "$STAGES_DIR/units.out")"
    }
    ALL='tests/a.test.sh tests/b.test.sh tests/c.test.sh '
    # Commits the change that the shell command $2 makes in the repo, as $1,
    # and runs a gate that must start the units $3.
    after_commit() {
      (cd "$UNITS_REPO" && eval "$2")
      git_commit "$UNITS_REPO" "$1"
      cached_gate "the gate after $1"
      assert_started "the gate after $1" "$3"
    }
    # Each list of inputs in the cache as `<first file>:<number of files>`, in order.
    lists() {
      node -e '
        const fs = require("node:fs"), path = require("node:path");
        const dir = process.argv[1];
        const lists = fs.readdirSync(dir).flatMap((id) =>
          fs.readdirSync(path.join(dir, id)).map((name) => JSON.parse(fs.readFileSync(path.join(dir, id, name), "utf8")).files));
        console.log(lists.map((files) => files[0] + ":" + files.length).sort().join(" "));
      ' "$UNITS_STORE/units"
    }

    # The first gate runs every unit and stores each pass. A path that git
    # does not track is dropped, and the absolute path and the relative path of
    # one file make one item. A unit of whole_tree (c) keeps no list.
    cached_gate "the first gate of a tree with units"
    assert_started "the first gate" "$ALL"
    assert_json "$RESULT" "r.cache.status === 'on' && r.stages[3].cache === 'ran' && r.stages[3].units.every((u) => u.cache === 'ran')"
    assert_json "$RESULT" "r.stages[3].saved_seconds === null && r.stages[3].from === null"
    cp "$RESULT" "$STAGES_DIR/units-first.json"
    tree=$(git -C "$UNITS_REPO" rev-parse 'HEAD^{tree}')
    test "$(node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" count)" = 3 ||
      fail "the first gate must store a pass for each unit"
    node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" dir | while read -r entry; do
      assert_json "$entry/entry.json" "r.unit.startsWith('tests/') && r.stage === 'unit' && r.tree === '$tree'"
    done
    test "$(lists)" = 'tests/a.test.sh:1 tests/b.test.sh:1' || fail "the lists of inputs: $(lists)"

    # A second gate of the same tree starts no unit command and no setup; each
    # unit's reports are restored into its directory, and coverage reads them.
    cached_gate "the second gate of a tree with units"
    test ! -e "$UNITS_MARKS" || fail "the second gate must start no unit: $(cat "$UNITS_MARKS")"
    assert_stages "$RESULT" 'setup:skip lint:pass typecheck:skip unit:pass integration:pass e2e:skip coverage:pass vulns:pass'
    node -e '
      const fs = require("node:fs");
      const [now, first] = process.argv.slice(1).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
      const stage = now.stages[3];
      const ran = first.stages[3];
      const sum = Math.round(ran.units.reduce((total, unit) => total + unit.seconds, 0) * 10) / 10;
      const ok = stage.status === "pass" && stage.cache === "reused" && stage.from === null && stage.saved_seconds === sum &&
        stage.seconds === null && stage.exit_code === null &&
        stage.units.every((unit, index) => unit.status === "pass" && unit.cache === "reused" && unit.seconds === 0 &&
          unit.saved_seconds === ran.units[index].seconds && unit.reran === false) &&
        JSON.stringify(now.coverage) === JSON.stringify(first.coverage);
      if (!ok) {
        console.error(JSON.stringify(stage));
        process.exit(1);
      }
    ' "$RESULT" "$STAGES_DIR/units-first.json" || fail "the second gate must reuse each unit"
    for unit in tests/a.test.sh tests/b.test.sh tests/c.test.sh; do
      grep -qF "ci-cd: unit $unit: reused: it passed in " "$STAGES_DIR/units.out" || fail "the unit $unit must print its reused line"
      assert_contains "$(unit_dir "$unit")/coverage.lcov" "SF:$unit"
      assert_contains "$(unit_dir "$unit")/junit.xml" "classname=\"$unit\""
    done
    unit_reports="$(unit_dir tests/a.test.sh)/coverage.lcov $(unit_dir tests/b.test.sh)/coverage.lcov $(unit_dir tests/c.test.sh)/coverage.lcov"
    test "$(diff_cover_args 1 | cut -d' ' -f1-3)" = "$unit_reports" ||
      fail "coverage must read each restored unit report: $(cat "$FAKE_DIFF_COVER_DIR/args")"
    assert_contains "$STAGES_DIR/units.out" 'ci-cd: stage unit: pass: every unit was reused'
    # ci stats counts the fully reused unit stage as reused, and not as ran: the
    # first gate ran setup, lint, unit, integration, coverage and vulns; the
    # second ran coverage and vulns, and reused lint, unit and integration. It
    # counts the 3 units that the first gate ran and the 3 that the second reused.
    UNITS_RUN_LOG="$STAGES_DIR/units-cache/runs/gate-v2-units.jsonl"
    assert_last_record "$UNITS_RUN_LOG" gate-v2-units "$RESULT" unit
    "$ROOT/bin/ci" stats --json >|"$STAGES_DIR/units-stats.json"
    assert_json "$STAGES_DIR/units-stats.json" "r.length === 1 && r[0].runs === 2 && r[0].stages_ran === 8 && r[0].stages_reused === 3 &&
      r[0].units_ran === 3 && r[0].units_reused === 3"

    # From here, only the unit stage is stored, and no unit is of whole_tree.
    # A change to .ci-cd.json runs every unit.
    after_commit 'a config with no whole_tree' \
      "node -e 'const fs = require(\"node:fs\"); const c = JSON.parse(fs.readFileSync(\".ci-cd.json\", \"utf8\"));
        c.stages.lint = { skip: \"none\" }; c.stages.integration = { skip: \"none\" }; c.stages.unit.units.whole_tree = [];
        fs.writeFileSync(\".ci-cd.json\", JSON.stringify(c, null, 2))'" \
      "$ALL"
    assert_stages "$RESULT" 'setup:pass lint:skip typecheck:skip unit:pass integration:skip e2e:skip coverage:pass vulns:pass'
    "$ROOT/bin/ci" stats --json >|"$STAGES_DIR/units-stats-before.json"

    # A change to a discovered file that only the inputs of a name runs a, and
    # setup before it; b and c are reused.
    after_commit 'a change to a' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh '
    assert_stages "$RESULT" 'setup:pass lint:skip typecheck:skip unit:pass integration:skip e2e:skip coverage:pass vulns:pass'
    assert_json "$RESULT" "r.stages[3].cache === 'ran' && r.stages[3].units.map((u) => u.cache).join(' ') === 'ran reused reused'"
    assert_json "$RESULT" "r.stages[3].saved_seconds === Math.round((r.stages[3].units[1].saved_seconds + r.stages[3].units[2].saved_seconds) * 10) / 10"
    # Its record counts 1 unit ran and 2 reused. ci stats adds the seconds
    # that b and c saved, though the stage's cache is ran, and does not count
    # the stage as reused.
    assert_last_record "$UNITS_RUN_LOG" gate-v2-units "$RESULT" unit
    "$ROOT/bin/ci" stats --json >|"$STAGES_DIR/units-stats.json"
    node -e '
      const fs = require("node:fs");
      const [before, after, gate] = process.argv.slice(1).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
      const [was, now] = [before[0], after[0]];
      const saved = gate.stages[3].saved_seconds;
      const ok = saved > 0 && Math.abs(now.seconds_saved - (was.seconds_saved + saved)) < 0.05 &&
        now.stages_reused === was.stages_reused && now.units_ran === was.units_ran + 1 && now.units_reused === was.units_reused + 2;
      if (!ok) {
        console.error(JSON.stringify(was), JSON.stringify(now), saved);
        process.exit(1);
      }
    ' "$STAGES_DIR/units-stats-before.json" "$STAGES_DIR/units-stats.json" "$RESULT" ||
      fail "ci stats must count the units of the last gate and the seconds that its reused units saved"

    # A change to an ignored file runs no unit and no setup.
    after_commit 'a change to an ignored file' 'echo changed >>app/README.md' ''
    assert_stages "$RESULT" 'setup:skip lint:skip typecheck:skip unit:pass integration:skip e2e:skip coverage:pass vulns:pass'
    assert_json "$RESULT" "r.stages[3].cache === 'reused' && r.stages[3].seconds === null && r.stages[3].exit_code === null"
    assert_not_contains 'stage-ran-setup' "$STAGES_DIR/units.out"

    # A unit whose list of inputs cannot be written stores no pass: a pass
    # under a list key with no list is one that no forced run finds. In a new
    # cache, a file holds the name of the lists' directory, in a forced gate,
    # which looks up no list. A lookup takes that file out of the cache: the
    # next gate runs each unit and stores it.
    (
      deployment_config "$STAGES_DIR/units-blocked" config.json store
      CI_CD_DEPLOYMENT_CONFIG="$STAGES_DIR/units-blocked/config.json"
      mkdir -p "$STAGES_DIR/units-blocked/store"
      : >"$STAGES_DIR/units-blocked/store/units"
      (
        export CI_CD_FORCE=1
        cached_gate 'a gate whose lists cannot be written'
        assert_started 'a gate whose lists cannot be written' "$ALL"
        assert_json "$RESULT" "r.cache.status === 'failed'"
      ) || exit 1
      blocked_entries() {
        node "$ROOT/tests/cache-entries.mjs" "$STAGES_DIR/units-blocked/store/results" unit "$(git -C "$UNITS_REPO" rev-parse 'HEAD^{tree}')" count
      }
      test "$(blocked_entries)" = 0 || fail "a unit whose list cannot be written must store no pass"
      cached_gate 'the gate after the lists could not be written'
      assert_started 'the gate after the lists could not be written' "$ALL"
      assert_json "$RESULT" "r.cache.status === 'failed'"
      test -d "$STAGES_DIR/units-blocked/store/units" || fail "the lookup must take the file out of the cache"
      test "$(blocked_entries)" = 3 || fail "the gate after must store each unit: $(blocked_entries)"
    ) || exit 1

    # A directory of the unit cache that the run cannot remove is a cache
    # failure: the stage keeps the verdict of its units. The directory stays in
    # the published reports, and the next gate of the commit, which replaces
    # them, still publishes its result.
    if test "$(id -u)" -ne 0; then
      # In the lookup, a's <dir>.cached holds a directory that the run cannot
      # remove: a's pass is not restored, so a runs; the other units are reused.
      (
        export UNITS_LEFTOVER_CACHED=tests/a.test.sh
        cached_gate 'a gate whose restored unit pass cannot be removed'
        assert_started 'a gate whose restored unit pass cannot be removed' 'tests/a.test.sh '
        assert_json "$RESULT" "r.cache.status === 'failed' &&
          r.stages[3].status === 'pass' && r.stages[3].units.every((u) => u.status === 'pass')"
      ) || exit 1
      cached_gate 'the next gate of the commit whose reports cannot be removed'
      assert_started 'the next gate of the commit whose reports cannot be removed' ''
      assert_contains "$STAGES_DIR/units.out" 'ci-cd: warning: could not remove the replaced reports'
      # In the store, a's <dir>.store: every unit passes, and a is not stored,
      # so the next gate of the tree starts a again.
      (
        export UNITS_LEFTOVER_STORE=tests/a.test.sh
        after_commit 'a change before a store that cannot be removed' 'echo "# store" >>units/list.sh' "$ALL"
        assert_json "$RESULT" "r.cache.status === 'failed' && r.stages[3].status === 'pass' &&
          r.stages[3].exit_code === 0 && r.stages[3].units.every((u) => u.status === 'pass' && u.cache === 'ran')"
      ) || exit 1
      cached_gate 'the gate after a store that cannot be removed'
      assert_started 'the gate after a store that cannot be removed' 'tests/a.test.sh '
      assert_contains "$STAGES_DIR/units.out" 'ci-cd: warning: could not remove the replaced reports'
      chmod -R u+w "$UNITS_REPO/.git/ci-cd/gate"
      rm -rf "$UNITS_REPO"/.git/ci-cd/gate/*.replaced-*
    fi

    # Each read, write and removal of a unit's files stays in the run's own
    # directories, whatever a unit or list leaves there. UNITS_OUTSIDE is a
    # directory outside the run.
    UNITS_OUTSIDE="$STAGES_DIR/units-outside"
    export UNITS_OUTSIDE
    mkdir -p "$UNITS_OUTSIDE"
    printf valuable >"$UNITS_OUTSIDE/valuable"
    # A unit that moves its directory out of the run and leaves a link in its
    # place has no report: it fails, and is not stored. Nothing behind the
    # link goes.
    (
      export UNITS_LINK_DIR=tests/a.test.sh
      (cd "$UNITS_REPO" && echo "# moved" >>units/list.sh)
      git_commit "$UNITS_REPO" 'a change before a unit that moves its directory out of the run'
      cached_gate 'a gate in which a moves its directory out of the run' 1
      assert_started 'a gate in which a moves its directory out of the run' "$ALL"
      assert_contains "$STAGES_DIR/units.out" \
        'ci-cd: unit tests/a.test.sh: its commands passed, and a report is missing: junit.xml, coverage.lcov'
      test -f "$UNITS_OUTSIDE/moved/inputs.json" && test -f "$UNITS_OUTSIDE/moved/junit.xml" ||
        fail "the files behind the link must stay: $(ls -la "$UNITS_OUTSIDE/moved")"
    ) || exit 1
    rm -rf "$UNITS_OUTSIDE/moved"
    # A unit that leaves its <dir>.store with a link to a file outside and an
    # extra file: the run stores the two reports only, and writes nothing
    # through the link. The next gate reuses the pass.
    (
      export UNITS_LINK_STORE=tests/a.test.sh
      cached_gate 'a gate in which a leaves a link in its <dir>.store'
      assert_started 'a gate in which a leaves a link in its <dir>.store' 'tests/a.test.sh '
    ) || exit 1
    test "$(cat "$UNITS_OUTSIDE/valuable")" = valuable || fail "the store must not write through a link"
    cached_gate 'the gate after a link in <dir>.store'
    assert_started 'the gate after a link in <dir>.store' ''
    # A list that leaves a link to a directory outside at the place of a's
    # directory: the restore makes a's directory new, and writes nothing
    # outside.
    printf valuable >"$UNITS_OUTSIDE/junit.xml"
    (
      export UNITS_LINK_UNIT=tests/a.test.sh
      cached_gate "a gate whose list leaves a link at the place of a's directory"
      assert_started "a gate whose list leaves a link at the place of a's directory" ''
      test ! -L "$(unit_dir tests/a.test.sh)" && test -f "$(unit_dir tests/a.test.sh)/junit.xml" ||
        fail "a's reports must be restored into a directory of the run's own"
    ) || exit 1
    test "$(cat "$UNITS_OUTSIDE/junit.xml")" = valuable || fail "the restore must not write through a link"

    # With the cache, list runs before setup. A list that fails fails the stage
    # before its first unit; setup, which no other stage needed, says so.
    (
      export UNITS_LIST=fail
      cached_gate 'a gate whose list fails' 1
      assert_started 'a gate whose list fails' ''
      assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[0].status === 'skip' &&
        r.stages[0].reason === 'no stored stage had to run: unit failed before its first unit, and each other one was reused or skipped'"
      assert_not_contains 'stage-ran-setup' "$STAGES_DIR/units.out"
    ) || exit 1

    # A change to a file that matches neither list, to the quarantine list, or
    # to a lockfile runs every unit, also when the lockfile matches ignored.
    after_commit 'a change to a file of neither list' 'echo "# changed" >>units/list.sh' "$ALL"
    after_commit 'a change to the quarantine list' \
      "printf '%s\n' '{ \"version\": 1, \"tests\": [{ \"id\": \"tests/b.test.sh::slow network\", \"bug\": \"BUG-13\" }] }' >ci/quarantine.json" \
      "$ALL"
    after_commit 'a lockfile that matches ignored' \
      "echo lock >deps.md && node -e 'const fs = require(\"node:fs\"); const c = JSON.parse(fs.readFileSync(\".ci-cd.json\", \"utf8\"));
        c.stages.setup.lockfiles = [\"deps.md\"]; fs.writeFileSync(\".ci-cd.json\", JSON.stringify(c, null, 2))'" \
      "$ALL"
    after_commit 'a change to the lockfile' 'echo changed >>deps.md' "$ALL"

    # A discovered file that is added, renamed or deleted runs every unit. The
    # deletion leaves a tree that no earlier gate saw: the second added file stays.
    after_commit 'added discovered files' 'echo extra >tests/extra.txt && echo kept >tests/kept.txt' "$ALL"
    after_commit 'a renamed discovered file' 'git mv tests/extra.txt tests/moved.txt' "$ALL"
    after_commit 'a deleted discovered file' 'git rm -q tests/moved.txt' "$ALL"

    # A unit of whole_tree runs again after any commit.
    after_commit 'c in whole_tree' \
      "node -e 'const fs = require(\"node:fs\"); const c = JSON.parse(fs.readFileSync(\".ci-cd.json\", \"utf8\"));
        c.stages.unit.units.whole_tree = [\"tests/c.test.sh\"]; fs.writeFileSync(\".ci-cd.json\", JSON.stringify(c, null, 2))'" \
      "$ALL"
    after_commit 'an ignored change with c in whole_tree' 'echo again >>app/README.md' 'tests/c.test.sh '

    # A unit that wrote no inputs file, or one that the schema refuses, is
    # stored under the tree's key: the same tree reuses it, and any commit runs
    # it again. One line names both units.
    (
      export UNITS_NO_INPUTS=tests/b.test.sh UNITS_BAD_INPUTS=tests/a.test.sh
      after_commit 'changes to a and b' 'echo "# changed" >>tests/a.test.sh && echo "# changed" >>tests/b.test.sh' "$ALL"
      test "$(grep -c 'no valid inputs' "$STAGES_DIR/units.out")" = 1 || fail "one line must name the units with no valid inputs"
      assert_contains "$STAGES_DIR/units.out" \
        "ci-cd: stage unit: no valid inputs from the unit tests/a.test.sh (its inputs file is not valid: files: is required: an inputs file holds schema and files), tests/b.test.sh (it wrote no inputs file): each one is stored under the tree's key, and runs again after any commit"
      cached_gate 'a second gate of the tree with no valid inputs'
      assert_started 'a second gate of the tree with no valid inputs' ''
      after_commit 'an ignored change after no valid inputs' 'echo more >>app/README.md' "$ALL"
    ) || exit 1

    # The latest run of a unit decides whether its inputs are known. A gate
    # stores a's pass with its list; a forced gate of the same tree, in which a
    # leaves no valid inputs, takes a's lists out of use, so a commit that
    # changes only an ignored file runs a again.
    after_commit 'a change to a with its inputs' 'echo "# inputs" >>tests/a.test.sh' "$ALL"
    (
      export CI_CD_FORCE=1 UNITS_NO_INPUTS=tests/a.test.sh
      cached_gate 'a forced gate in which a leaves no valid inputs after a pass with them'
    ) || exit 1
    after_commit 'an ignored change after the latest run of a left no valid inputs' \
      'echo latest >>app/README.md' 'tests/a.test.sh tests/c.test.sh '
    # In the other order, the pass with a list is the latest: a forced gate in
    # which a leaves no valid inputs, then one in which it leaves them. A commit
    # that changes only an ignored file reuses a.
    (
      export CI_CD_FORCE=1
      (
        export UNITS_NO_INPUTS=tests/a.test.sh
        cached_gate 'a forced gate in which a leaves no valid inputs'
      ) || exit 1
      cached_gate 'a forced gate in which a leaves its inputs again'
    ) || exit 1
    after_commit 'an ignored change after the latest run of a left its inputs' \
      'echo inputs >>app/README.md' 'tests/c.test.sh '

    # A list of inputs that the run cannot read is a cache failure, and is
    # removed: the passes under its key are never found again, also when the
    # same list is written again later. The path of the list of the unit whose
    # first input is $1.
    list_of() {
      node -e '
        const fs = require("node:fs"), path = require("node:path");
        const [dir, first] = process.argv.slice(1);
        for (const id of fs.readdirSync(dir))
          for (const name of fs.readdirSync(path.join(dir, id))) {
            const file = path.join(dir, id, name);
            if (JSON.parse(fs.readFileSync(file, "utf8")).files[0] === first) console.log(file);
          }
      ' "$UNITS_STORE/units" "$1"
    }
    if [ "$(id -u)" -ne 0 ]; then
      # A list that the run may not read in a forced gate in which a fails:
      # the failure finds no pass of a to remove, and the list goes. With the
      # list readable again, a's pass is not reused: a runs, and fails.
      denied=$(list_of tests/a.test.sh)
      test -n "$denied" || fail "a must have a list of inputs: $(lists)"
      chmod 000 "$denied"
      (
        export CI_CD_FORCE=1 UNITS_FAIL_FORCED=tests/a.test.sh
        cached_gate 'a forced gate in which a fails and its list cannot be read' 1
        assert_json "$RESULT" "r.cache.status === 'failed' && r.cache.reason.startsWith('$denied: ')"
      ) || exit 1
      test ! -e "$denied" || { chmod 600 "$denied"; fail "a list that cannot be read must be removed"; }
      (
        export UNITS_FAIL=tests/a.test.sh
        cached_gate 'a gate in which a fails after its list could not be read' 1
        assert_started 'a gate in which a fails after its list could not be read' 'tests/a.test.sh tests/a.test.sh '
      ) || exit 1
      cached_gate 'a gate that stores a after its list could not be read'
    fi
    # A list that is damaged in a forced gate in which a fails: the list goes.
    # A passing gate of other inputs of a writes a's list again; with the
    # inputs back, a's old pass is not reused, under the same list. c is
    # reused: the forced gate stored it on that tree.
    damaged=$(list_of tests/a.test.sh)
    test -n "$damaged" || fail "a must have a list of inputs: $(lists)"
    printf oops >"$damaged"
    (
      export CI_CD_FORCE=1 UNITS_FAIL_FORCED=tests/a.test.sh
      cached_gate 'a forced gate in which a fails and its list is damaged' 1
    ) || exit 1
    test ! -e "$damaged" || fail "a damaged list must be removed"
    after_commit 'a change to a after its list was damaged' 'echo "# damaged" >>tests/a.test.sh' 'tests/a.test.sh tests/c.test.sh '
    after_commit 'a revert of a after its list was damaged' 'git checkout HEAD~1 -- tests/a.test.sh' 'tests/a.test.sh '
    # A symbolic link and a named pipe with the name of a list are no lists:
    # neither stops the gate, both go, and the file behind the link stays.
    a_dir=$(dirname "$(list_of tests/a.test.sh)")
    outside_list="$STAGES_DIR/units-outside-list.json"
    cp "$(list_of tests/a.test.sh)" "$outside_list"
    ln -s "$outside_list" "$a_dir/$(printf '6%.0s' $(seq 64)).json"
    mkfifo "$a_dir/$(printf '7%.0s' $(seq 64)).json"
    cached_gate 'a gate with a link and a named pipe as lists'
    assert_started 'a gate with a link and a named pipe as lists' ''
    assert_json "$RESULT" "r.cache.status === 'failed'"
    test "$(ls "$a_dir" | wc -l)" = 1 || fail "the link and the named pipe must be removed: $(ls -l "$a_dir")"
    test -f "$outside_list" || fail "the file behind a linked list must stay"

    # No unit is stored after a failed setup: the next gate of the tree runs
    # every unit again.
    edit_config units 'c.stages.setup.commands = ["exit 7"]'
    git_commit "$UNITS_REPO" 'a setup that fails'
    for run in first second; do
      cached_gate "the $run gate whose setup fails" 1
      assert_started "the $run gate whose setup fails" "$ALL"
      assert_contains "$STAGES_DIR/units.out" 'ci-cd: stage unit: no unit is stored: setup failed in this run'
    done
    # The fast mode stops at that setup, which runs before the first unit: the
    # unit stage did not start, and lists no unit.
    units_gate --mode fast
    assert_code 1 'a fast gate whose setup fails'
    assert_gate_schema "$RESULT"
    assert_stages "$RESULT" 'setup:fail lint:skip typecheck:skip unit:not_run'
    assert_json "$RESULT" "r.stages[3].cache === null && r.stages[3].seconds === null && r.stages[3].units === null"
    test ! -e "$UNITS_MARKS" || fail "a fast gate whose setup fails must start no unit: $(cat "$UNITS_MARKS")"
    # Its run record counts 0 units ran and 0 reused for the unit stage, which
    # the config declares with units.
    assert_last_record "$UNITS_RUN_LOG" gate-v2-units "$RESULT" unit
    # A setup that passes, in a config that no earlier gate saw.
    edit_config units 'c.stages.setup.commands = ["echo stage-ran-setup", "true"]'
    git_commit "$UNITS_REPO" 'the setup again'
    cached_gate 'the gate after the setup is fixed'
    assert_started 'the gate after the setup is fixed' "$ALL"
    # A fast gate that stops at a failed lint does not start the unit stage
    # either, and its record counts 0 and 0 for it too.
    edit_config units 'c.stages.lint = { commands: ["false"] }'
    git_commit "$UNITS_REPO" 'a lint that fails'
    units_gate --mode fast
    assert_code 1 'a fast gate whose lint fails'
    assert_last_record "$UNITS_RUN_LOG" gate-v2-units "$RESULT" unit
    assert_json "$RESULT" "r.stages[1].status === 'fail' && r.stages[3].status === 'not_run' && r.stages[3].units === null"
    git -C "$UNITS_REPO" checkout -q HEAD~1 -- .ci-cd.json
    git_commit "$UNITS_REPO" 'the lint again'

    # No unit is stored when the checkout changed during the run.
    (
      export UNITS_DIRTY=tests/a.test.sh
      after_commit 'a change to a that dirties the checkout' 'echo "# dirty" >>tests/a.test.sh' 'tests/a.test.sh tests/c.test.sh '
      assert_contains "$STAGES_DIR/units.out" 'ci-cd: stage unit: no unit is stored: the checkout changed during the run'
    ) || exit 1
    rm "$UNITS_REPO/dirty.txt"
    cached_gate 'the gate after a dirty run'
    assert_started 'the gate after a dirty run' 'tests/a.test.sh tests/c.test.sh '

    # The checkout is checked again at each change to the cache, under the
    # cache's lock. a has no inputs, so the run first removes a's lists, which
    # waits for the lock that a holder keeps until every unit ended and the
    # checkout changed: no unit is stored, and the next gate runs each one.
    (
      export UNITS_NO_INPUTS=tests/a.test.sh UNITS_SLEEP=1
      (cd "$UNITS_REPO" && echo '# all' | tee -a tests/a.test.sh tests/b.test.sh tests/c.test.sh >/dev/null)
      git_commit "$UNITS_REPO" 'a change to every unit'
      rm -f "$UNITS_MARKS"
      (
        until grep -q '^start ' "$UNITS_MARKS" 2>/dev/null; do sleep 0.05; done
        flock "$UNITS_STORE/lock" sh -c \
          'until [ "$(grep -c "^end " "$1")" -eq 3 ]; do sleep 0.05; done; sleep 0.5; : >"$2/dirty.txt"' \
          sh "$UNITS_MARKS" "$UNITS_REPO"
      ) &
      holder=$!
      cached_gate 'a gate whose checkout changes while its units are stored'
      wait "$holder"
      assert_started 'a gate whose checkout changes while its units are stored' "$ALL"
      assert_contains "$STAGES_DIR/units.out" 'ci-cd: stage unit: no unit is stored: the checkout changed during the run'
      rm "$UNITS_REPO/dirty.txt"
      cached_gate 'the gate after the checkout changed while units were stored'
      assert_started 'the gate after the checkout changed while units were stored' "$ALL"
    ) || exit 1
    # a's pass is only under the key of the tree: a change to a stores it with its inputs again.
    after_commit 'a change to a after a pass without inputs' 'echo "# again" >>tests/a.test.sh' 'tests/a.test.sh tests/c.test.sh '

    # A checkout that is not clean at the start uses no cache: every unit
    # runs, and none is stored.
    entries=$(ls "$UNITS_STORE/results" | wc -l)
    : >"$UNITS_REPO/untracked.txt"
    cached_gate 'a gate of a checkout that is not clean'
    assert_started 'a gate of a checkout that is not clean' "$ALL"
    assert_json "$RESULT" "r.cache.status === 'off'"
    test "$(ls "$UNITS_STORE/results" | wc -l)" = "$entries" || fail "a checkout that is not clean must store no unit"
    rm "$UNITS_REPO/untracked.txt"

    # A run that stores an entry removes each list that no run used for
    # keep_days (30) days.
    aged_list="$(ls -d "$UNITS_STORE"/units/* | head -n 1)/$(printf '0%.0s' $(seq 64)).json"
    printf '{ "schema": "ci-cd-inputs/v1", "files": [] }\n' >"$aged_list"
    touch -d '40 days ago' "$aged_list"
    after_commit 'a change to b' 'echo "# changed" >>tests/b.test.sh' 'tests/b.test.sh tests/c.test.sh '
    test ! -e "$aged_list" || fail "a list that no run used for keep_days days must be removed"
    case " $(lists) " in
      *' tests/a.test.sh:1 '*'tests/b.test.sh:1 '*) ;;
      *) fail "the lists that runs used must stay: $(lists)" ;;
    esac

    # For the stage with units, the run starts git ls-tree once and git
    # ls-files at most twice, with a git on PATH that logs its arguments.
    mkdir -p "$STAGES_DIR/units-git"
    printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"%s"\nexec "%s" "$@"\n' "$STAGES_DIR/units-git/log" "$(command -v git)" \
      >"$STAGES_DIR/units-git/git"
    chmod +x "$STAGES_DIR/units-git/git"
    (
      PATH="$STAGES_DIR/units-git:$PATH"
      after_commit 'a change to a, with git logged' 'echo "# logged" >>tests/a.test.sh' 'tests/a.test.sh tests/c.test.sh '
    ) || exit 1
    test "$(grep -c '^ls-tree ' "$STAGES_DIR/units-git/log")" = 1 ||
      fail "the run must start git ls-tree once: $(grep '^ls-' "$STAGES_DIR/units-git/log")"
    test "$(grep -c 'ls-files ' "$STAGES_DIR/units-git/log")" -le 2 ||
      fail "the run must start git ls-files at most twice: $(grep 'ls-files' "$STAGES_DIR/units-git/log")"

    # A forced run starts every unit's command, looks up none, and stores each
    # pass. setup fails while UNITS_SETUP_MARKER exists. A change to .ci-cd.json
    # runs every unit, so each unit's pass is stored under this tree.
    UNITS_SETUP_MARKER="$STAGES_DIR/units-setup-fails"
    edit_config units "c.stages.setup.commands = ['test ! -e $UNITS_SETUP_MARKER']"
    git_commit "$UNITS_REPO" 'a setup that fails by a marker'
    cached_gate 'the gate that stores each unit before the forced runs'
    tree=$(git -C "$UNITS_REPO" rev-parse 'HEAD^{tree}')
    # The number of stored unit passes of this tree.
    unit_entries() {
      node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" count
    }
    test "$(unit_entries)" = 3 || fail "the gate must store each unit: $(unit_entries)"
    (
      export CI_CD_FORCE=1
      cached_gate 'a forced gate of a tree whose units are stored'
      assert_started 'a forced gate of a tree whose units are stored' "$ALL"
      assert_not_contains 'reused:' "$STAGES_DIR/units.out"
      assert_json "$RESULT" "r.stages[3].units.every((u) => u.cache === 'ran') && JSON.stringify(r.contradicted) === '[]'"
      node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" drop >/dev/null
      cached_gate 'a forced gate of a tree with no stored unit'
      assert_started 'a forced gate of a tree with no stored unit' "$ALL"
      test "$(unit_entries)" = 3 || fail "a forced gate must store each unit that passes: $(unit_entries)"
    ) || exit 1

    # A unit that fails after setup failed in the same forced run contradicts
    # nothing: its stored pass stays.
    (
      export CI_CD_FORCE=1 UNITS_FAIL_FORCED=tests/a.test.sh
      touch "$UNITS_SETUP_MARKER"
      cached_gate 'a forced gate whose setup and unit a fail' 1
      rm -f "$UNITS_SETUP_MARKER"
      assert_started 'a forced gate whose setup and unit a fail' "tests/a.test.sh $ALL"
      assert_json "$RESULT" "r.stages[0].status === 'fail' && r.stages[3].units[0].status === 'fail' && JSON.stringify(r.contradicted) === '[]'"
      assert_not_contains 'against a stored pass' "$STAGES_DIR/units.out"
      test "$(unit_entries)" = 3 || fail "a unit that fails after a failed setup must keep its pass: $(unit_entries)"
    ) || exit 1

    # A unit that fails on a checkout that changed during the forced run says
    # so, and keeps its stored pass.
    (
      export CI_CD_FORCE=1 UNITS_FAIL_FORCED=tests/a.test.sh UNITS_DIRTY=tests/a.test.sh
      cached_gate 'a forced gate whose unit a changes the checkout and fails' 1
      rm -f "$UNITS_REPO/dirty.txt"
      assert_json "$RESULT" "JSON.stringify(r.contradicted) === '[]'"
      grep -qE '^ci-cd: unit tests/a[.]test[.]sh of stage unit: failed against a stored pass from .+; the stored pass is kept: the checkout changed during the run$' \
        "$STAGES_DIR/units.out" || fail "the kept unit pass must be named: $(cat "$STAGES_DIR/units.out")"
      assert_not_contains 'the stored pass is removed' "$STAGES_DIR/units.out"
      test "$(unit_entries)" = 3 || fail "a unit failure on a changed checkout must keep its pass: $(unit_entries)"
    ) || exit 1

    # A forced gate in which a leaves no valid inputs stores a's pass under the
    # tree's key, and takes a's lists out of use, so that no lookup finds a's
    # pass under the old list's key; the test removes that pass first. A forced
    # gate after it stores a's pass under a new list's key: a now holds a pass
    # under its list key and one under the tree's key.
    node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" dir | while read -r entry; do
      if grep -qF '"unit": "tests/a.test.sh"' "$entry/entry.json"; then rm -r "$entry"; fi
    done
    test "$(unit_entries)" = 2 || fail "the test must remove a's pass: $(unit_entries)"
    (
      export CI_CD_FORCE=1
      (
        export UNITS_NO_INPUTS=tests/a.test.sh
        cached_gate 'a forced gate in which a leaves no valid inputs'
      ) || exit 1
      cached_gate 'a forced gate in which a leaves its inputs after none'
    ) || exit 1
    test "$(unit_entries)" = 4 || fail "a must hold a pass under two keys: $(unit_entries)"

    # A unit that fails against its stored passes: one line for each pass
    # names the unit, its stage and the entry's host and time, gate.json lists
    # each pass with its unit, and each entry is removed. Only a's passes go.
    STORED_A=$(node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" contradicted | grep -F '"unit":"tests/a.test.sh"' | paste -sd, -)
    (
      export CI_CD_FORCE=1 UNITS_FAIL_FORCED=tests/a.test.sh
      cached_gate 'a forced gate whose unit a fails against two stored passes' 1
      # a fails twice: the full mode runs a failed unit once more, and the second run decides.
      assert_started 'a forced gate whose unit a fails against two stored passes' "tests/a.test.sh $ALL"
      assert_json "$RESULT" "const byKey = (a, b) => a.key.localeCompare(b.key);
        JSON.stringify([...r.contradicted].sort(byKey)) === JSON.stringify([$STORED_A].sort(byKey)) && r.contradicted.length === 2"
      test "$(grep -c 'against a stored pass' "$STAGES_DIR/units.out")" -eq 2 ||
        fail "one line must name each contradicted pass of the unit: $(cat "$STAGES_DIR/units.out")"
      node -e '
        const lines = require("node:fs").readFileSync(process.argv[2], "utf8").split("\n");
        const line = (e) => `ci-cd: unit tests/a.test.sh of stage unit: failed against a stored pass from ${e.environment} at ${e.finished}; the stored pass is removed`;
        process.exit(JSON.parse(`[${process.argv[1]}]`).every((e) => lines.includes(line(e))) ? 0 : 1)' "$STORED_A" "$STAGES_DIR/units.out" ||
        fail "a line must name each removed pass of a: $(cat "$STAGES_DIR/units.out")"
    ) || exit 1
    test "$(unit_entries)" = 2 || fail "each contradicted unit pass must be removed: $(unit_entries)"
    # The next gate of the tree runs a, and only a, and contradicts nothing.
    cached_gate 'the gate after a contradicted unit pass was removed'
    assert_started 'the gate after a contradicted unit pass was removed' 'tests/a.test.sh '
    assert_json "$RESULT" "JSON.stringify(r.contradicted) === '[]'"

    # An error that stops the unit stage before a rerun stops no unit's
    # accounting. In a forced gate, a fails twice, b fails and cannot keep its
    # first run, so its rerun never starts: a's failure still removes a's
    # pass, and b, which has no verdict, keeps its own.
    (
      export CI_CD_FORCE=1 UNITS_FAIL_FORCED=tests/a.test.sh UNITS_FAIL=tests/b.test.sh UNITS_FIRST_TAKEN=tests/b.test.sh
      cached_gate 'a forced gate stopped before the rerun of b' 1
      assert_contains "$STAGES_DIR/units.out" 'ENOTEMPTY'
      assert_json "$RESULT" "r.contradicted.length === 1 && r.contradicted[0].unit === 'tests/a.test.sh'"
    ) || exit 1
    test "$(unit_entries)" = 2 || fail "the stopped forced gate must remove only a's pass: $(unit_entries)"
    cached_gate 'the gate after the stopped forced gate'
    assert_started 'the gate after the stopped forced gate' 'tests/a.test.sh '
    # The same error, in a gate whose cache holds no unit of the tree: a and c
    # passed, and each pass is stored.
    node "$ROOT/tests/cache-entries.mjs" "$UNITS_STORE/results" unit "$tree" drop >/dev/null
    (
      export UNITS_FAIL=tests/b.test.sh UNITS_FIRST_TAKEN=tests/b.test.sh
      cached_gate 'a gate stopped before the rerun of b' 1
      # b's first run exited 1, but b has no verdict, and a and c passed: the
      # stage has no exit code.
      assert_json "$RESULT" "r.stages[3].status === 'fail' && r.stages[3].exit_code === null"
    ) || exit 1
    test "$(unit_entries)" = 2 || fail "the stopped gate must store the passes of a and c: $(unit_entries)"
    cached_gate 'the gate after the stopped gate'
    assert_started 'the gate after the stopped gate' 'tests/b.test.sh '
    # A stage that the same error stops counts the seconds of its reused
    # units: after a change to b, a is reused, and the stage and its record
    # count the seconds that a saved.
    (
      export UNITS_FAIL=tests/b.test.sh UNITS_FIRST_TAKEN=tests/b.test.sh
      (cd "$UNITS_REPO" && echo "# stopped" >>tests/b.test.sh)
      git_commit "$UNITS_REPO" 'a change to b before a stopped gate'
      cached_gate 'a gate that reuses a and stops before the rerun of b' 1
      assert_started 'a gate that reuses a and stops before the rerun of b' 'tests/b.test.sh tests/c.test.sh '
      assert_json "$RESULT" "r.stages[3].units[0].cache === 'reused' && r.stages[3].units[0].saved_seconds > 0 &&
        r.stages[3].saved_seconds === r.stages[3].units[0].saved_seconds"
      assert_last_record "$UNITS_RUN_LOG" gate-v2-units "$RESULT" unit
    ) || exit 1

    # The setup that waits for the first unit runs before the unit stage
    # starts: its lines come first, and its time is not in the unit stage's
    # seconds. A stage goes in a check record's steps when its first line
    # prints, so the steps list setup first too.
    edit_config units 'c.stages.setup.commands = ["sleep 2"]'
    git_commit "$UNITS_REPO" 'a slow setup'
    cached_gate 'a gate with a slow setup'
    assert_started 'a gate with a slow setup' "$ALL"
    setup_end=$(grep -n -E '^ci-cd: stage setup: pass ' "$STAGES_DIR/units.out" | cut -d: -f1)
    unit_start=$(grep -n -x 'ci-cd: stage unit' "$STAGES_DIR/units.out" | cut -d: -f1)
    test "$setup_end" -lt "$unit_start" ||
      fail "setup must end before the unit stage starts: $(cat "$STAGES_DIR/units.out")"
    assert_json "$RESULT" "r.stages[0].seconds >= 2 && r.stages[3].seconds < r.stages[0].seconds"

    # A unit stage that ends before every unit started: one unit at a time, a
    # makes the units directory read-only, so b's directory cannot be made and
    # c never starts. Only a ran: b and c have cache null, and the run log and
    # ci stats count 1 unit ran. root ignores `chmod a-w`.
    if test "$(id -u)" -ne 0; then
      edit_config units 'c.stages.unit.units.concurrency = 1'
      git_commit "$UNITS_REPO" 'one unit at a time'
      "$ROOT/bin/ci" stats --json >|"$STAGES_DIR/units-stats-before.json"
      export UNITS_LOCK=tests/a.test.sh
      covered 100 100
      units_gate --mode full
      unset UNITS_LOCK
      chmod u+w "$(dirname "$(unit_dir tests/a.test.sh)")"
      assert_code 1 'a gate whose unit stage ends before b and c start'
      assert_gate_schema "$RESULT"
      test "$(grep -c '^start ' "$UNITS_MARKS")" = 1 && test "$(starts tests/a.test.sh)" = 1 ||
        fail "only a must start: $(cat "$UNITS_MARKS")"
      assert_json "$RESULT" "r.stages[3].status === 'fail' && JSON.stringify(r.stages[3].units.map((u) => u.cache)) === '[\"ran\",null,null]'"
      assert_json "$RESULT" "r.stages[3].exit_code === null"
      assert_last_record "$UNITS_RUN_LOG" gate-v2-units "$RESULT" unit
      "$ROOT/bin/ci" stats --json >|"$STAGES_DIR/units-stats.json"
      node -e '
        const fs = require("node:fs");
        const [before, after] = process.argv.slice(1).map((file) => JSON.parse(fs.readFileSync(file, "utf8"))[0]);
        if (after.units_ran !== before.units_ran + 1 || after.units_reused !== before.units_reused) {
          console.error(JSON.stringify(before), JSON.stringify(after));
          process.exit(1);
        }
      ' "$STAGES_DIR/units-stats-before.json" "$STAGES_DIR/units-stats.json" ||
        fail "ci stats must count only the unit that started"
      # An error of the pool stops no unit's accounting either. Each unit's
      # pass is stored first. Then, in a forced gate, a fails with no rerun,
      # and b stops the stage before c starts: a's failure still removes a's
      # pass.
      cached_gate 'the gate that stores each unit before a stopped forced gate'
      (
        export CI_CD_FORCE=1 UNITS_NO_COVERAGE=tests/a.test.sh UNITS_LOCK=tests/b.test.sh
        covered 100 100
        units_gate --mode full
        chmod u+w "$(dirname "$(unit_dir tests/b.test.sh)")"
        assert_code 1 'a forced gate in which a fails and b stops the stage'
        assert_gate_schema "$RESULT"
        assert_json "$RESULT" "r.contradicted.length > 0 && r.contradicted.every((u) => u.unit === 'tests/a.test.sh')"
      ) || exit 1
    fi
  ) || exit 1

  # The classes of the files and the relative inputs are taken from the
  # directory of the .ci-cd.json that --config names, not from the working
  # directory: with the config in sub/, `tests/**` matches no file and every
  # file of tests/ is outside sub/, so it is common. A change to a's file runs
  # every unit.
  (
    deployment_config "$STAGES_DIR/nested-cache" config.json store
    CI_CD_DEPLOYMENT_CONFIG="$STAGES_DIR/nested-cache/config.json"
    export CI_CD_DEPLOYMENT_CONFIG
    v2_repo units-nested gate-v2-units
    mkdir "$STAGES_DIR/units-nested/sub"
    git -C "$STAGES_DIR/units-nested" mv .ci-cd.json sub/.ci-cd.json
    printf 'out/\n' >"$STAGES_DIR/units-nested/.gitignore"
    git_commit "$STAGES_DIR/units-nested" 'the config in sub'
    # Runs a full gate of units-nested with the config sub/.ci-cd.json, which must pass as $1 says.
    nested_gate() {
      rm -f "$UNITS_MARKS"
      covered 100 100
      v2_gate units-nested --mode full --config sub/.ci-cd.json
      assert_code 0 "$1"
      STARTED=$(grep '^start ' "$UNITS_MARKS" | cut -d' ' -f2 | sort | tr '\n' ' ')
    }
    nested_gate 'the first gate with the config in sub'
    test "$STARTED" = 'tests/a.test.sh tests/b.test.sh tests/c.test.sh ' ||
      fail "the first gate with the config in sub must start every unit, not '$STARTED'"
    echo '# changed' >>"$STAGES_DIR/units-nested/tests/a.test.sh"
    git_commit "$STAGES_DIR/units-nested" 'a change to a, outside sub'
    nested_gate 'the gate after a change outside sub'
    test "$STARTED" = 'tests/a.test.sh tests/b.test.sh tests/c.test.sh ' ||
      fail "a change to a file outside the directory of the config must start every unit, not '$STARTED'"
  ) || exit 1

  # With units.inputs.v8_coverage, a unit's inputs are the scripts that its
  # node --test processes loaded, from Node's V8 coverage. See
  # tests/fixtures/gate-v2-units-node/README.md for what each unit loads.
  (
    deployment_config "$STAGES_DIR/node-cache" config.json store
    CI_CD_DEPLOYMENT_CONFIG="$STAGES_DIR/node-cache/config.json"
    export CI_CD_DEPLOYMENT_CONFIG
    NODE_REPO="$STAGES_DIR/node"
    v2_repo node gate-v2-units-node
    # b's child process loads lib/child.js also from a path with a space and
    # characters that a file: URL encodes.
    cp -R "$ROOT/tests/fixtures/gate-v2-units-node" "$STAGES_DIR/node two words%20#"
    (cd "$STAGES_DIR/node two words%20#" && node --test tests/b.test.js >"$STAGES_DIR/node-space.out" 2>&1) ||
      fail "tests/b.test.js must load lib/child.js from a path with a space: $(cat "$STAGES_DIR/node-space.out")"
    mkdir -p "$NODE_REPO/node_modules/dep"
    printf '{ "name": "dep", "main": "index.js" }\n' >"$NODE_REPO/node_modules/dep/package.json"
    printf 'module.exports = "dep";\n' >"$NODE_REPO/node_modules/dep/index.js"
    # Commits the change that the shell command $2 makes in the repo, as $1,
    # and runs a gate whose units must have the cache values $3, a then b.
    node_gate() {
      (cd "$NODE_REPO" && eval "$2")
      git_commit "$NODE_REPO" "$1"
      covered 100 100
      v2_gate node --mode full
      assert_code 0 "the gate after $1"
      assert_gate_schema "$RESULT"
      assert_json "$RESULT" "r.stages[3].units.map((u) => u.name + ':' + u.cache).join(' ') === '$3'"
    }

    # The first gate runs both units. Each unit's list holds the files of the
    # repo that its processes loaded, a child process's too, and no file under
    # node_modules. The run removes each unit's V8 coverage directory after it
    # has read it, and keeps the unit's reports.
    node_gate 'the first commit' 'true' 'tests/a.test.js:ran tests/b.test.js:ran'
    node -e '
      const fs = require("node:fs"), path = require("node:path");
      const dir = process.argv[1];
      const lists = fs.readdirSync(dir).flatMap((id) =>
        fs.readdirSync(path.join(dir, id)).map((name) => JSON.parse(fs.readFileSync(path.join(dir, id, name), "utf8")).files.join(" ")));
      const want = ["lib/a.js tests/a.test.js", "lib/b.js lib/child.js tests/b.test.js"];
      if (JSON.stringify(lists.sort()) !== JSON.stringify(want)) {
        console.error(JSON.stringify(lists));
        process.exit(1);
      }
    ' "$STAGES_DIR/node-cache/store/units" || fail "each unit's list must hold the files that its processes loaded"
    for unit in tests/a.test.js tests/b.test.js; do
      test ! -e "$(unit_dir "$unit")/v8" || fail "the run must remove the V8 coverage directory of $unit"
      assert_contains "$(unit_dir "$unit")/junit.xml" '<testcase'
      assert_contains "$(unit_dir "$unit")/coverage.lcov" 'SF:lib/'
    done

    # A change to a module that only a.test.js imports runs a and reuses b.
    node_gate 'a change to lib/a.js' "printf '// changed\n' >>lib/a.js" 'tests/a.test.js:ran tests/b.test.js:reused'
    # A change to the file that only b's child process loads runs b and reuses a.
    node_gate 'a change to lib/child.js' "printf '// changed\n' >>lib/child.js" 'tests/a.test.js:reused tests/b.test.js:ran'

    # A unit that leaves no V8 coverage is stored under the tree's key, and
    # the run prints the one line.
    edit_config node 'c.stages.unit.units.command = c.stages.unit.units.command.replace("/v8", "/elsewhere")'
    node_gate 'a command that writes its V8 coverage elsewhere' 'true' 'tests/a.test.js:ran tests/b.test.js:ran'
    assert_contains "$STAGES_DIR/node.out" \
      "ci-cd: stage unit: no valid inputs from the unit tests/a.test.js (it wrote no V8 coverage), tests/b.test.js (it wrote no V8 coverage): each one is stored under the tree's key, and runs again after any commit"

    # A V8 coverage file whose result is a string, not a list, gives no valid
    # inputs either: each unit runs again after a change to an ignored file.
    edit_config node 'c.stages.unit.units.command = c.stages.unit.units.command.replace("/elsewhere", "/v8") +
      " && printf %s \x27{\"result\":\"\"}\x27 >\"$CI_CD_UNIT_DIR/v8/z.json\""'
    node_gate 'a command that writes a V8 result that is not a list' 'true' 'tests/a.test.js:ran tests/b.test.js:ran'
    assert_contains "$STAGES_DIR/node.out" \
      'ci-cd: stage unit: no valid inputs from the unit tests/a.test.js (its V8 coverage file z.json is not valid: its result is not a list)'
    node_gate 'an ignored change after a V8 result that is not a list' "printf '# more\n' >>README.md" \
      'tests/a.test.js:ran tests/b.test.js:ran'
  ) || exit 1

  # With units.inputs.recorder, a unit's inputs are the files that its
  # processes opened, from the record of opened files, together with the files
  # of its inputs file. The recorder is tests/fixtures/recorder-tools/fake-recorder.mjs:
  # each unit of gate-v2-units-recorder appends to FAKE_RECORD what a recorder
  # would write for it (units/unit.sh), and the fake writes a pair for each new
  # file below TMPDIR, where the gate makes its markers.
  (
    REC_DIR="$STAGES_DIR/recorder"
    # The repo's name ends in a space: the record keeps the opens inside the
    # exact path of the checkout, so a unit's opened files are its inputs there too.
    REC_NAME='units-recorder '
    REC_REPO="$STAGES_DIR/$REC_NAME"
    mkdir -p "$REC_DIR/tmp"
    TMPDIR="$REC_DIR/tmp"
    FAKE_RECORD="$REC_DIR/events"
    export TMPDIR FAKE_RECORD
    FAKE_RECORDER="$ROOT/tests/fixtures/recorder-tools/fake-recorder.mjs"
    v2_repo "$REC_NAME" gate-v2-units-recorder
    # The cases with the fake recorder need the scope numbers of user systemd.
    # canScope() of lib/scope.mjs says whether this machine has them.
    if node -e 'import(process.argv[1]).then(async (m) => process.exit((await m.canScope()).ok ? 0 : 1))' \
      "$ROOT/lib/scope.mjs"; then
      SCOPES=1
    else
      SCOPES=
    fi
    # Uses the deployment config $REC_DIR/$1.json, whose recorder is the JSON
    # $2. Every config shares one cache.
    use_recorder() {
      deployment_config "$REC_DIR" "$1.json" "$REC_DIR/store"
      node -e '
        const fs = require("node:fs");
        const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        c.recorder = JSON.parse(process.argv[2]);
        fs.writeFileSync(process.argv[1], JSON.stringify(c));
      ' "$REC_DIR/$1.json" "$2"
      CI_CD_DEPLOYMENT_CONFIG="$REC_DIR/$1.json"
      export CI_CD_DEPLOYMENT_CONFIG
    }
    # Commits the change that the shell command $2 makes in the repo, as $1,
    # and runs a full gate that must pass, with each unit passed, and whose
    # units must have the cache values $3, a then b. REC_OUT is its output.
    rec_gate() {
      (cd "$REC_REPO" && eval "$2")
      git_commit "$REC_REPO" "$1"
      rm -f "$FAKE_RECORD.log" "$FAKE_RECORD.units" "$FAKE_RECORD.failed"
      covered 100 100
      v2_gate "$REC_NAME" --mode full
      REC_OUT="$STAGES_DIR/$REC_NAME.out"
      assert_code 0 "the gate after $1"
      assert_gate_schema "$RESULT"
      assert_json "$RESULT" "r.verdict === 'pass' && r.stages[3].units.every((u) => u.status === 'pass')"
      assert_json "$RESULT" "r.stages[3].units.map((u) => u.name + ':' + u.cache).join(' ') === '$3'"
    }
    # The number of lines of the fake recorder's log that start with $1.
    rec_log() {
      grep -c "^$1" "$FAKE_RECORD.log" 2>/dev/null || true
    }
    # The number of runs of a unit's command that ran in a scope of this run's own.
    in_scopes() {
      grep -cE '^tests/.* /.*/ci-cd-[0-9a-f]{12}-[0-9]+[.]scope$' "$FAKE_RECORD.units" 2>/dev/null || true
    }
    # The stored list of each unit's inputs, its files with a space between two, in order.
    rec_lists() {
      node -e '
        const fs = require("node:fs"), path = require("node:path");
        const dir = process.argv[1];
        const lists = fs.readdirSync(dir).flatMap((id) =>
          fs.readdirSync(path.join(dir, id)).map((name) => JSON.parse(fs.readFileSync(path.join(dir, id, name), "utf8")).files.join(" ")));
        console.log(lists.sort().join(", "));
      ' "$REC_DIR/store/units"
    }
    # Whether the fake recorder of this block still runs after the gate has ended.
    no_fake_recorder() {
      tries=0
      while pgrep -f -- "$FAKE_RECORDER $FAKE_RECORD" >/dev/null; do
        tries=$((tries + 1))
        test "$tries" -lt 20 || fail "$1 left the recorder running"
        sleep 0.1
      done
    }
    NO_RECORD="ci-cd: stage unit: no record of opened files ("
    AGAIN="): each unit is stored under the tree's key, and runs again after any commit"

    # A run with no cache starts no recorder and no scope.
    (
      unset CI_CD_DEPLOYMENT_CONFIG
      rec_gate 'the first commit, with no cache' 'true' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      test ! -e "$FAKE_RECORD.log" || fail "a run with no cache must start no recorder"
      test "$(in_scopes)" = 0 || fail "a run with no cache must start no scope: $(cat "$FAKE_RECORD.units")"
    ) || exit 1

    # With no record ("recorder": null), the verdict and each unit's status
    # stay, each unit is stored under the tree's key, and one line says why.
    # A change to tests/a.test.sh, which no unit opens and no inputs file
    # names, then runs both units.
    use_recorder none null
    rec_gate 'a gate with no recorder' 'true' 'tests/a.test.sh:ran tests/b.test.sh:ran'
    assert_contains "$REC_OUT" "${NO_RECORD}the deployment config sets no recorder${AGAIN}"
    test "$(grep -c '^ci-cd: stage unit: no ' "$REC_OUT")" = 1 || fail "a stage with no record must print one line: $(cat "$REC_OUT")"
    test "$(in_scopes)" = 0 || fail "a run with no record must start no scope: $(cat "$FAKE_RECORD.units")"
    rec_gate 'a change after a gate with no recorder' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'

    # The stage's line with the reason does not depend on a stored pass: it
    # comes also when every unit is in whole_tree, and when every unit fails,
    # where it says that no unit is stored.
    edit_config "$REC_NAME" 'c.stages.unit.units.whole_tree = ["tests/a.test.sh", "tests/b.test.sh"]'
    rec_gate 'a gate with no recorder whose units are all in whole_tree' 'true' 'tests/a.test.sh:ran tests/b.test.sh:ran'
    assert_contains "$REC_OUT" "${NO_RECORD}the deployment config sets no recorder${AGAIN}"
    edit_config "$REC_NAME" 'c.stages.unit.units.whole_tree = []; c.stages.unit.units.command = "exit 1"'
    git_commit "$REC_REPO" 'units that fail'
    v2_gate "$REC_NAME" --mode full
    assert_code 1 'a gate with no recorder whose units fail'
    assert_contains "$STAGES_DIR/$REC_NAME.out" "${NO_RECORD}the deployment config sets no recorder): no unit is stored"
    edit_config "$REC_NAME" 'c.stages.unit.units.command = "sh units/unit.sh"'
    # A reason of several lines comes on one line: here setup makes the
    # deployment config JSON that is not valid before the stage opens the record.
    # The vulns stage, which reads the config too, then fails the gate.
    edit_config "$REC_NAME" 'c.stages.setup.commands = ["printf \"bad\\nconfig\\n\" >\"$CI_CD_DEPLOYMENT_CONFIG\""]'
    git_commit "$REC_REPO" 'a setup that breaks the deployment config'
    v2_gate "$REC_NAME" --mode full
    assert_code 1 'a gate whose deployment config breaks during the run'
    test "$(grep -c "^${NO_RECORD}vulns: malformed JSON in deployment config .*${AGAIN}\$" "$STAGES_DIR/$REC_NAME.out")" = 1 ||
      fail "the reason must come on the one line of the stage: $(cat "$STAGES_DIR/$REC_NAME.out")"
    edit_config "$REC_NAME" 'c.stages.setup.commands = ["true"]'
    use_recorder none null

    # A deployment config with no recorder key stops the gate before any stage,
    # and the message names the file and the key.
    printf '{ "release_age": { "file": "policy.json", "key": "releaseAge" }, "cache": { "location": "%s", "keep_days": 30, "run_log": "runs" } }\n' \
      "$REC_DIR/store" >|"$REC_DIR/no-key.json"
    (
      CI_CD_DEPLOYMENT_CONFIG="$REC_DIR/no-key.json"
      v2_gate "$REC_NAME" --mode full
      assert_code 1 'a gate whose deployment config has no recorder key'
      assert_contains "$STAGES_DIR/$REC_NAME.out" "deployment config $REC_DIR/no-key.json: recorder must be null or an object"
      if grep -q '^ci-cd: stage ' "$STAGES_DIR/$REC_NAME.out"; then
        fail "a deployment config with no recorder key must stop the gate before any stage: $(cat "$STAGES_DIR/$REC_NAME.out")"
      fi
    ) || exit 1

    # A machine that cannot start a user scope has no record either. Such a
    # machine may have no cgroup v2 to read either: here stat fails for each
    # path under /sys/fs/cgroup, and the units still pass.
    mkdir -p "$REC_DIR/no-scope-bin"
    printf '#!/bin/sh\necho "Failed to connect to bus: No medium found" >&2\nexit 1\n' >"$REC_DIR/no-scope-bin/systemd-run"
    printf '#!/bin/sh\ncase "$*" in */sys/fs/cgroup*) exit 1 ;; esac\nexec %s "$@"\n' "$(command -v stat)" >"$REC_DIR/no-scope-bin/stat"
    chmod +x "$REC_DIR/no-scope-bin/systemd-run" "$REC_DIR/no-scope-bin/stat"
    use_recorder fake "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\"]}"
    (
      PATH="$REC_DIR/no-scope-bin:$PATH"
      rec_gate 'a gate that cannot start a scope' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      assert_contains "$REC_OUT" "${NO_RECORD}a user scope cannot start: Failed to connect to bus: No medium found${AGAIN}"
      test ! -e "$FAKE_RECORD.log" || fail "a gate that cannot start a scope must start no recorder"
    ) || exit 1

    # A recorder that ends before it records: the line holds its last line of
    # standard error. A machine with no user systemd names the scope instead.
    use_recorder failing '{"command": ["sh", "-c", "echo \"sudo: a password is required\" >&2; exit 1"]}'
    rec_gate 'a gate whose recorder fails' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
    assert_contains "$REC_OUT" "$NO_RECORD"
    if [ -n "$SCOPES" ]; then
      assert_contains "$REC_OUT" "${NO_RECORD}the recorder ended before it was recording: sudo: a password is required${AGAIN}"
    fi

    # A recorder that spawn refuses at once (ENOTDIR) costs the record, not the verdict.
    use_recorder not-a-dir '{"command": ["/etc/passwd/bpftrace"]}'
    rec_gate 'a gate whose recorder spawn refuses' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
    assert_contains "$REC_OUT" "$NO_RECORD"
    if [ -n "$SCOPES" ]; then
      assert_contains "$REC_OUT" "${NO_RECORD}the recorder could not start: spawn ENOTDIR${AGAIN}"
    fi

    if [ -n "$SCOPES" ]; then
      use_recorder fake "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\"]}"
      # The first gate with a record runs both units, each in a scope of its
      # own, starts the recorder once and settles the record with two
      # markers. Each unit's list holds the files that it opened and the file
      # that its inputs file names. Each unit also opened its standard error,
      # a file with no path, which leaves the record complete.
      rec_gate 'the first gate with a record' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      grep -q '"\(socket\|pipe\):\[[0-9]*\]"' "$FAKE_RECORD" ||
        fail "each unit must record the open of its standard error: $(cat "$FAKE_RECORD")"
      test "$(rec_log start)" = 1 || fail "the gate must start the recorder once: $(cat "$FAKE_RECORD.log")"
      test "$(rec_log 'marker .*/ci-cd-recorder-')" = 2 || fail "the gate must settle the record with two markers: $(cat "$FAKE_RECORD.log")"
      test "$(in_scopes)" = 2 || fail "each unit must run in a scope of its own: $(cat "$FAKE_RECORD.units")"
      if grep -q '^ci-cd: stage unit: no ' "$REC_OUT"; then fail "a gate with a record must print no line of missing inputs: $(cat "$REC_OUT")"; fi
      test "$(rec_lists)" = 'data/a.txt data/shared.txt units/unit.sh, data/b.txt data/shared.txt units/unit.sh' ||
        fail "each unit's list must hold its opened files and its inputs file's: $(rec_lists)"

      # A gate that reuses every unit starts no recorder and no scope.
      rec_gate 'a gate that reuses every unit' 'true' 'tests/a.test.sh:reused tests/b.test.sh:reused'
      test ! -e "$FAKE_RECORD.log" || fail "a gate that reuses every unit must start no recorder"
      test ! -e "$FAKE_RECORD.units" || fail "a gate that reuses every unit must run no unit"

      # A change to a file that only a opened runs a and reuses b; a change to
      # a file that only the inputs files name runs both.
      rec_gate 'a change to data/a.txt' 'echo changed >>data/a.txt' 'tests/a.test.sh:ran tests/b.test.sh:reused'
      rec_gate 'a change to data/shared.txt' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'

      # A unit that runs twice has the inputs of its last run's scope: the
      # first run of a also read data/b.txt, so a change to it would run a.
      (
        export FAKE_FAIL_ONCE=tests/a.test.sh
        rec_gate 'a change that a runs twice for' 'echo changed >>data/a.txt' 'tests/a.test.sh:ran tests/b.test.sh:reused'
        assert_json "$RESULT" "r.stages[3].units[0].reran === true"
      ) || exit 1
      rec_gate 'a change to data/b.txt' 'echo changed >>data/b.txt' 'tests/a.test.sh:reused tests/b.test.sh:ran'

      # A stage with no record removes the lists of the units that it reused
      # too: here b is reused by its list, and a gate after a change that no
      # unit opens runs both units.
      use_recorder none null
      rec_gate 'a change to data/a.txt with no recorder' 'echo changed >>data/a.txt' 'tests/a.test.sh:ran tests/b.test.sh:reused'
      assert_contains "$REC_OUT" "${NO_RECORD}the deployment config sets no recorder${AGAIN}"
      use_recorder fake "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\"]}"
      rec_gate 'a change after a unit was reused with no recorder' 'echo "# changed" >>tests/a.test.sh' \
        'tests/a.test.sh:ran tests/b.test.sh:ran'

      # A unit whose scope gave no number has no valid inputs, for that unit
      # alone: a change that only b's run reads after that runs b, and reuses a.
      mkdir -p "$REC_DIR/numberless-bin"
      printf '#!/bin/sh\nif [ "${CI_CD_UNIT:-}" = tests/b.test.sh ]; then exec 3>&-; fi\nexec %s "$@"\n' \
        "$(command -v systemd-run)" >"$REC_DIR/numberless-bin/systemd-run"
      chmod +x "$REC_DIR/numberless-bin/systemd-run"
      (
        PATH="$REC_DIR/numberless-bin:$PATH"
        rec_gate 'a gate in which b gets no number' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
        assert_contains "$REC_OUT" \
          "ci-cd: stage unit: no valid inputs from the unit tests/b.test.sh (its scope gave no number): each one is stored under the tree's key, and runs again after any commit"
      ) || exit 1
      rec_gate 'a change after b got no number' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:reused tests/b.test.sh:ran'

      # A unit whose scope cannot start, after the check of the machine passed,
      # gets the verdict of its command run once with no scope, and has no
      # valid inputs: here systemd-run fails for b, and b's command never ran in it.
      mkdir -p "$REC_DIR/scopeless-bin"
      # The fake appends a line to $FAKE_RECORD.tries for each scope that b asks for.
      printf '#!/bin/sh\nif [ "${CI_CD_UNIT:-}" = tests/b.test.sh ]; then echo try >>"$FAKE_RECORD.tries"; echo "Failed to start transient scope unit: Connection timed out" >&2; exit 1; fi\nexec %s "$@"\n' \
        "$(command -v systemd-run)" >"$REC_DIR/scopeless-bin/systemd-run"
      chmod +x "$REC_DIR/scopeless-bin/systemd-run"
      # The number of scopes that b asked for in the last gate.
      b_tries() {
        grep -c '^try$' "$FAKE_RECORD.tries" 2>/dev/null || true
      }
      (
        PATH="$REC_DIR/scopeless-bin:$PATH"
        rm -f "$FAKE_RECORD.tries"
        rec_gate 'a gate in which b gets no scope' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
        assert_contains "$REC_OUT" \
          "ci-cd: stage unit: no valid inputs from the unit tests/b.test.sh (its scope gave no number): each one is stored under the tree's key, and runs again after any commit"
        assert_json "$RESULT" "r.stages[3].units[1].reran !== true"
        test "$(grep -c '^tests/b.test.sh ' "$FAKE_RECORD.units")" = 1 || fail "b's command must run once: $(cat "$FAKE_RECORD.units")"
        test "$(in_scopes)" = 1 || fail "only a's command runs in a scope: $(cat "$FAKE_RECORD.units")"
        test "$(b_tries)" = 1 || fail "b must ask for one scope: $(b_tries)"

        # When b's command then fails once, its rerun has no scope either: b
        # asks for one scope, and its command runs twice, both times outside it.
        (
          export FAKE_FAIL_ONCE=tests/b.test.sh
          rm -f "$FAKE_RECORD.tries"
          rec_gate 'a gate in which b gets no scope and fails once' \
            'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
          assert_json "$RESULT" "r.stages[3].units[1].reran === true"
          test "$(grep -c '^tests/b.test.sh ' "$FAKE_RECORD.units")" = 2 || fail "b's command must run twice: $(cat "$FAKE_RECORD.units")"
          test "$(in_scopes)" = 1 || fail "only a's command runs in a scope: $(cat "$FAKE_RECORD.units")"
          test "$(b_tries)" = 1 || fail "b must ask for one scope, not one for its rerun: $(b_tries)"
        ) || exit 1

        # When b's command fails each time, its rerun decides: the gate fails.
        rm -f "$FAKE_RECORD.tries" "$FAKE_RECORD.units"
        edit_config "$REC_NAME" 'c.stages.unit.units.command = "sh units/unit.sh && test \"$CI_CD_UNIT\" != tests/b.test.sh"'
        git_commit "$REC_REPO" 'b fails each time'
        v2_gate "$REC_NAME" --mode full
        assert_code 1 'a gate in which b gets no scope and fails each time'
        assert_json "$RESULT" "r.stages[3].units[1].status === 'fail' && r.stages[3].units[1].reran === true"
        test "$(grep -c '^tests/b.test.sh ' "$FAKE_RECORD.units")" = 2 || fail "b's command must run twice: $(cat "$FAKE_RECORD.units")"
        test "$(b_tries)" = 1 || fail "b must ask for one scope, not one for its rerun: $(b_tries)"
        edit_config "$REC_NAME" 'c.stages.unit.units.command = "sh units/unit.sh"'
      ) || exit 1

      # A systemd-run or systemctl that spawn refuses at once (ELOOP, a link to
      # itself) takes the path of one that cannot start: with such a
      # systemd-run in the stage's PATH, each unit runs with no scope and
      # passes; with such a systemctl, the stop of the scopes fails no stage.
      mkdir -p "$REC_DIR/loop-bin"
      ln -sf systemd-run "$REC_DIR/loop-bin/systemd-run"
      edit_config "$REC_NAME" "c.stages.unit.env = { PATH: \"$REC_DIR/loop-bin:$PATH\" }"
      rec_gate 'a gate whose stage cannot spawn systemd-run' 'true' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      assert_contains "$REC_OUT" '(its scope gave no number), tests/b.test.sh (its scope gave no number)'
      test "$(in_scopes)" = 0 || fail "no unit runs in a scope: $(cat "$FAKE_RECORD.units")"
      edit_config "$REC_NAME" 'delete c.stages.unit.env'
      (
        mkdir -p "$REC_DIR/loop-systemctl-bin"
        ln -sf systemctl "$REC_DIR/loop-systemctl-bin/systemctl"
        PATH="$REC_DIR/loop-systemctl-bin:$PATH"
        rec_gate 'a gate that cannot spawn systemctl' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
        test "$(in_scopes)" = 2 || fail "each unit runs in a scope: $(cat "$FAKE_RECORD.units")"
      ) || exit 1

      # A record that becomes incomplete during the run (the recorder lost an
      # open) keeps the verdict, and each unit runs again after any commit.
      use_recorder losing "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\", \"--lose-after-first\"]}"
      rec_gate 'a gate whose recorder loses an open' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      assert_contains "$REC_OUT" "${NO_RECORD}the recorder lost opens${AGAIN}"
      use_recorder fake "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\"]}"
      rec_gate 'a change after a lost open' 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'

      # At the end of the stage, no process that a unit left in its scope
      # still runs, also one in a session of its own, and no recorder is left.
      (
        export FAKE_LEAVE=tests/a.test.sh
        rec_gate 'a gate whose unit leaves a process' 'echo changed >>data/a.txt' 'tests/a.test.sh:ran tests/b.test.sh:reused'
        left=$(sed -n 's/^pid //p' "$FAKE_RECORD.units")
        test -n "$left" || fail "the unit must leave a process: $(cat "$FAKE_RECORD.units")"
        if kill -0 "$left" 2>/dev/null; then
          kill -KILL "$left"
          fail "the stage must stop the process that its unit left"
        fi
        no_fake_recorder 'a gate whose unit leaves a process'
      ) || exit 1

      # A signal that stops the run ends the process that a unit left in its
      # scope, and the recorder.
      (
        export FAKE_LEAVE=tests/a.test.sh FAKE_HANG=tests/a.test.sh
        echo changed >>"$REC_REPO/data/a.txt"
        git_commit "$REC_REPO" 'a change before a signal'
        rm -f "$FAKE_RECORD.units"
        "$ROOT/bin/ci" gate --mode full --working-directory "$REC_REPO" >|"$REC_DIR/signal.out" 2>&1 &
        gate_pid=$!
        tries=0
        until grep -q '^pid ' "$FAKE_RECORD.units" 2>/dev/null; do
          tries=$((tries + 1))
          if [ "$tries" -ge 100 ]; then
            kill -KILL "$gate_pid" 2>/dev/null || true
            fail "the unit did not leave its process: $(cat "$REC_DIR/signal.out")"
          fi
          sleep 0.1
        done
        kill -TERM "$gate_pid"
        set +e
        wait "$gate_pid"
        code=$?
        set -e
        test "$code" -eq 143 || fail "the gate stopped by SIGTERM must exit 143, got $code: $(cat "$REC_DIR/signal.out")"
        left=$(sed -n 's/^pid //p' "$FAKE_RECORD.units")
        if kill -0 "$left" 2>/dev/null; then
          kill -KILL "$left"
          fail "a signal must stop the process that a unit left in its scope"
        fi
        no_fake_recorder 'a gate stopped by a signal'
      ) || exit 1

      # Beside a complete record, a unit whose inputs file or V8 coverage has a
      # problem has no valid inputs: the stage prints the units' own line, and
      # no line of a missing record. Each change to units/unit.sh, which every
      # unit opens, runs both units.
      for shape in 'file: "missing.json"/it wrote no inputs file' 'v8_coverage: "v8"/it wrote no V8 coverage'; do
        edit_config "$REC_NAME" "c.stages.unit.units.inputs = { recorder: true, ${shape%%/*} }"
        rec_gate "inputs { recorder, ${shape%%/*} }" 'echo "# changed" >>units/unit.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
        assert_contains "$REC_OUT" \
          "ci-cd: stage unit: no valid inputs from the unit tests/a.test.sh (${shape#*/}), tests/b.test.sh (${shape#*/}): each one is stored under the tree's key, and runs again after any commit"
        if grep -q '^ci-cd: stage unit: no record' "$REC_OUT"; then fail "a complete record must print no line of a missing record: $(cat "$REC_OUT")"; fi
        rec_gate "a change after inputs { recorder, ${shape%%/*} }" 'echo "# changed" >>tests/a.test.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      done

      # With the record alone, a unit's inputs are only the files that it
      # opened: a change to data/shared.txt, which only the inputs files name,
      # reuses both units, and a change to data/a.txt runs a and reuses b.
      edit_config "$REC_NAME" 'c.stages.unit.units.inputs = { recorder: true }'
      rec_gate 'inputs { recorder } alone' 'echo "# changed" >>units/unit.sh' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      if grep -q '^ci-cd: stage unit: no ' "$REC_OUT"; then fail "the record alone must give valid inputs: $(cat "$REC_OUT")"; fi
      rec_gate 'a change to data/shared.txt with the record alone' 'echo changed >>data/shared.txt' 'tests/a.test.sh:reused tests/b.test.sh:reused'
      rec_gate 'a change to data/a.txt with the record alone' 'echo changed >>data/a.txt' 'tests/a.test.sh:ran tests/b.test.sh:reused'
      edit_config "$REC_NAME" 'c.stages.unit.units.inputs = { recorder: true, file: "inputs.json" }'

      # With recorder and V8 coverage, a unit's list holds what each source
      # gives: the record gives the files that it opened, and V8 coverage, which
      # names data/shared.txt here, the rest. A change to either kind runs the
      # unit. The run removes each V8 directory, also with no record.
      edit_config "$REC_NAME" 'c.stages.unit.units.inputs = { recorder: true, v8_coverage: "v8" };
        c.stages.unit.units.command = "mkdir \"$CI_CD_UNIT_DIR/v8\" && node -e \"console.log(JSON.stringify({ result: [{ url: require(\x27node:url\x27).pathToFileURL(\x27data/shared.txt\x27).href }] }))\" >\"$CI_CD_UNIT_DIR/v8/c.json\" && sh units/unit.sh"'
      # Each V8 directory that the last gate's reports still hold.
      v8_left() {
        find "$(dirname "$RESULT")" -type d -name v8
      }
      rec_gate 'inputs { recorder, v8_coverage }' 'true' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      if grep -q '^ci-cd: stage unit: no ' "$REC_OUT"; then fail "the record and V8 coverage must give valid inputs: $(cat "$REC_OUT")"; fi
      # The cache also keeps the lists of earlier gates.
      for list in 'data/a.txt data/shared.txt units/unit.sh' 'data/b.txt data/shared.txt units/unit.sh'; do
        case ", $(rec_lists), " in
          *", $list, "*) ;;
          *) fail "a unit's list must hold its opened files and its V8 coverage's, '$list': $(rec_lists)" ;;
        esac
      done
      test -z "$(v8_left)" || fail "the run must remove each V8 directory: $(v8_left)"
      rec_gate 'a change to data/a.txt with V8 coverage' 'echo changed >>data/a.txt' 'tests/a.test.sh:ran tests/b.test.sh:reused'
      rec_gate 'a change to data/shared.txt with V8 coverage' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      use_recorder none null
      rec_gate 'V8 coverage with no recorder' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      assert_contains "$REC_OUT" "${NO_RECORD}the deployment config sets no recorder${AGAIN}"
      test -z "$(v8_left)" || fail "the run must remove each V8 directory with no record: $(v8_left)"
      use_recorder fake "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\"]}"
      edit_config "$REC_NAME" 'c.stages.unit.units.inputs = { recorder: true, file: "inputs.json" };
        c.stages.unit.units.command = "sh units/unit.sh"'

      # One recorder serves the whole run. Here integration has the units of
      # unit, with tests/a.test.sh in its whole_tree.
      edit_config "$REC_NAME" 'c.stages.integration = structuredClone(c.stages.unit);
        c.stages.integration.units.whole_tree = ["tests/a.test.sh"]'
      # The cache values of the units of integration, a then b, are $1.
      integration_units() {
        assert_json "$RESULT" "r.stages[4].units.map((u) => u.name + ':' + u.cache).join(' ') === '$1'"
      }
      # Two stages that run units start the recorder once, and settle twice.
      rec_gate 'two stages with units' 'true' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      integration_units 'tests/a.test.sh:ran tests/b.test.sh:ran'
      test "$(rec_log start)" = 1 || fail "two stages must start the recorder once: $(cat "$FAKE_RECORD.log")"
      test "$(rec_log 'marker .*/ci-cd-recorder-')" = 4 || fail "each stage must settle with two markers: $(cat "$FAKE_RECORD.log")"
      # A first stage that reuses every unit starts no recorder; the second
      # stage, which runs a unit, starts it.
      rec_gate 'a change that only the whole_tree unit of integration runs for' 'echo "# changed" >>tests/a.test.sh' \
        'tests/a.test.sh:reused tests/b.test.sh:reused'
      integration_units 'tests/a.test.sh:ran tests/b.test.sh:reused'
      test "$(rec_log start)" = 1 || fail "the second stage must start the recorder: $(cat "$FAKE_RECORD.log")"
      test "$(rec_log 'marker .*/ci-cd-recorder-')" = 2 || fail "only integration must settle: $(cat "$FAKE_RECORD.log")"
      # A record that becomes incomplete in the first stage stays so in the second.
      use_recorder losing "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\", \"--lose-after-first\"]}"
      rec_gate 'two stages whose recorder loses an open' 'echo changed >>data/shared.txt' 'tests/a.test.sh:ran tests/b.test.sh:ran'
      integration_units 'tests/a.test.sh:ran tests/b.test.sh:ran'
      assert_contains "$REC_OUT" "${NO_RECORD}the recorder lost opens${AGAIN}"
      assert_contains "$REC_OUT" "ci-cd: stage integration: no record of opened files (the recorder lost opens${AGAIN}"
      use_recorder fake "{\"command\": [\"node\", \"$FAKE_RECORDER\", \"$FAKE_RECORD\"]}"
      edit_config "$REC_NAME" 'c.stages.integration = { skip: "no integration tests in the fixture" }'

      # tests/recorder-live.sh passes with this fake recorder, and acts only
      # on its own repo, whatever git and gate variables its caller sets.
      (
        CALLER="$REC_DIR/caller"
        rm -rf "$CALLER" "$REC_DIR/caller-artifacts"
        git init -q "$CALLER"
        echo original >"$CALLER/file"
        mkdir -p "$REC_DIR/caller-artifacts/gate"
        echo original >"$REC_DIR/caller-artifacts/gate/previous"
        env GIT_DIR="$CALLER/.git" GIT_WORK_TREE="$CALLER" GIT_INDEX_FILE="$CALLER/.git/index" \
          CI_ARTIFACTS_DIR="$REC_DIR/caller-artifacts" CI_CD_FORCE=1 CI_TARGET=elsewhere CI_PLATFORM=elsewhere \
          CI_CD_ENTRY_POINT= sh "$ROOT/tests/recorder-live.sh" >|"$REC_DIR/live.out" 2>&1 ||
          fail "recorder-live.sh must pass with the fake recorder: $(cat "$REC_DIR/live.out")"
        assert_contains "$REC_DIR/live.out" 'recorder: ok'
        test "$(git -C "$CALLER" status --porcelain)" = '?? file' || fail "recorder-live.sh changed the caller's repo: $(git -C "$CALLER" status --porcelain)"
        if git -C "$CALLER" rev-parse -q --verify HEAD >/dev/null; then fail "recorder-live.sh committed in the caller's repo"; fi
        test "$(ls -A "$REC_DIR/caller-artifacts/gate")" = previous || fail "recorder-live.sh wrote into the caller's CI_ARTIFACTS_DIR"
      ) || exit 1

      # A stage that does not set recorder starts no recorder and no scope.
      rec_gate 'a stage without recorder' 'node -e "
        const fs = require(\"node:fs\"); const c = JSON.parse(fs.readFileSync(\".ci-cd.json\", \"utf8\"));
        delete c.stages.unit.units.inputs.recorder; fs.writeFileSync(\".ci-cd.json\", JSON.stringify(c, null, 2))"' \
        'tests/a.test.sh:ran tests/b.test.sh:ran'
      test ! -e "$FAKE_RECORD.log" || fail "a stage without recorder must start no recorder"
      test "$(in_scopes)" = 0 || fail "a stage without recorder must start no scope: $(cat "$FAKE_RECORD.units")"
    fi
  ) || exit 1
) || exit 1

printf 'test: provider-agnostic guards\n'
assert_not_contains 'GITHUB_' "$ROOT/bin" "$ROOT/lib" "$ROOT/schema" "$ROOT/ci.mk"
assert_not_contains '/home/robert|work/roost|Roost' "$ROOT/bin" "$ROOT/lib" "$ROOT/schema" "$ROOT/ci.mk"
assert_not_contains '(^|[^[:alnum:]_])bl([^[:alnum:]_]|$)' "$ROOT/bin" "$ROOT/lib" "$ROOT/schema" "$ROOT/ci.mk"

printf 'test: versioning and pinning policy guard\n'
assert_contains "$ROOT/README.md" "## Versioning"
assert_contains "$ROOT/README.md" "v1"
assert_contains "$ROOT/README.md" "v1.0.0"
assert_contains "$ROOT/README.md" "commit SHA"
assert_contains "$ROOT/examples/runners/github-actions/ci.yml" "--branch v1"
assert_contains "$ROOT/examples/runners/gitlab-ci.yml" "--branch v1"

printf 'test: the suite leaves no record in this clone\n'
test "$(ls -A "$OWN_CHECKS" 2>/dev/null || true)" = "$OWN_CHECKS_BEFORE" ||
  fail "the suite added a file under $OWN_CHECKS: $(ls -A "$OWN_CHECKS")"

printf 'ok\n'
