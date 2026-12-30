# ci-cd

`ci-cd` is the shared automation layer for software lifecycle work: format,
lint, test, build, package, release, deploy, and stack operations.

It is intentionally application-agnostic. This repo should not know about
any one organization, product, workspace layout, repository topology, service,
or forge/CI provider. Repositories describe their own lifecycle in config;
`ci-cd` validates that config and executes it consistently from local shells,
package scripts, Makefiles, hosted CI, manual deploys, and agent workflows.

## Principles

- `ci-cd` owns reusable automation behavior.
- Application repos own declarative configuration.
- Local scripts should be thin wrappers around `ci-cd`.
- Hosted CI files should be thin shims around `ci-cd`.
- Agents and tools such as `bl` should call the same runner humans use.
- Provider-specific details belong in runner shims, not core runner logic.
- App-specific details belong in repo config, not this repo.

## Target Shape

The primary interface is a portable runner:

```sh
bin/ci run <action> \
  --config .ci-cd.json \
  --target local \
  --platform linux/amd64
```

Expected actions include:

- `format`
- `lint`
- `test`
- `build`
- `package`
- `release`
- `deploy`
- `stack`

Repos may also define custom actions when needed, but the common lifecycle
names above should remain stable so humans, CI systems, and agents can share
one vocabulary.

## Consumer Config

Consumer repos should provide a `.ci-cd.json` file that declares the lifecycle
actions available for that repo.

Example shape:

```json
{
  "version": 1,
  "project": {
    "name": "example-service"
  },
  "languages": ["node"],
  "use_toolchains": ["node:pnpm"],
  "targets": {
    "local": {},
    "ci": {},
    "staging": {},
    "production": {}
  },
  "platforms": ["linux/amd64"],
  "actions": {
    "test": {
      "commands": ["pnpm test"],
      "artifacts": ["coverage/"]
    },
    "build": {
      "commands": ["pnpm build"],
      "artifacts": ["dist/"]
    },
    "deploy": {
      "target_required": true,
      "commands": ["./scripts/deploy.sh ${CI_TARGET}"]
    }
  }
}
```

The config is the source of truth. The runner provides language-aware
toolchain profiles for Node, Python, Go, and other ecosystems. Profiles are
auto-detected by default from durable marker files, and explicit config always
wins: `actions` overrides selected profiles, `use_toolchains` overrides
detection order, and `auto_detect_toolchains: false` disables detection for
pure-explicit repos. Auto-detection is a convenience for choosing a default
profile; it must not silently decide how an application deploys — no built-in
profile contributes a `deploy`, `stack`, or `release` action, so those remain
explicit-config-only.

The schema of both versions lives at `schema/ci-cd.schema.json`. Version 1
supports:

- `version`: `1`. For `2`, see [Contract v2](#contract-v2).
- `project.name`: human-readable project name for logs.
- `languages[]`: optional declared helper languages: `node`, `typescript`,
  `python`, and `go`.
- `use_toolchains[]`: optional toolchain profiles to apply before explicit
  action definitions. Built-ins include `node:pnpm`, `node:yarn`, `node:bun`,
  `node:npm`, `python:uv-ruff-pytest`, and `go:standard`.
- `auto_detect_toolchains`: defaults to `true`. Detects profiles from durable
  files such as lockfiles, `package.json`, `pyproject.toml`, and `go.mod`. Set
  `false` to disable detection; a config with detection disabled and neither
  `actions` nor `use_toolchains` is inert and fails validation.
- `toolchains`: optional repo-defined profiles. These can replace built-ins by
  name or define project/org-specific defaults.
- `targets`: named execution targets such as `local`, `ci`, `staging`, and
  `production`.
- `platforms`: supported runtime/build platforms such as `linux/amd64` and
  `linux/arm64`.
- `actions`: lifecycle action definitions for `format`, `lint`, `typecheck`,
  `test`, `build`, `package`, `release`, `deploy`, and `stack`. Custom actions
  must set `custom: true`.
- Per-action `commands[]`, `env`, `working_directory`, `artifacts`,
  `required_tools`, `required_env`, `skip_if_missing`, and `target_required`.
- Per-action `helpers` for opt-in language commands.
- `vulns`: optional; opts `bin/ci gate` into the lockfile vulnerability scan.
  `vulns.fail_on` (`critical`, `high`, `medium` or `low`; default `high`)
  sets the threshold. See [Vulnerability Scan](#vulnerability-scan).
- `promotion`: optional; `pre-push-gate`, `check-record` or `queue`. See
  [Promotion](#promotion-the-gate-or-the-check-record).

Action precedence is:

```text
explicit actions.<name>
  > selected toolchain profile action
  > auto-detected profile action
  > no-targets warning (standard action) or actionable error (unknown action)
```

Validation happens before execution. The runner fails with actionable messages
for malformed JSON, unsupported schema versions, unknown actions, unknown
toolchain names, unknown targets, unknown platforms, missing required tools,
missing required environment variables, empty action command plans,
deploy/stack actions without an explicit target, and missing declared
artifacts.

An action miss is split on vocabulary versus targets. An action name outside
the known vocabulary — the standard lifecycle names plus anything defined by
config `actions` or an available toolchain — is a hard `Unknown action` error.
A known action that resolved to nothing (nothing detected, nothing configured)
degrades to a single `ci-cd: no <action> targets found` warning on stderr and
exit 0, so gates such as pre-push hooks pass on repos that legitimately have no
code yet and start running for real the moment a marker file like
`package.json`, `pyproject.toml`, or `go.mod` appears. Explicit-configuration
failures stay hard errors: a typo'd `use_toolchains` name or a resolved action
with missing tools never silently passes a gate.

## Contract v2

A `.ci-cd.json` with `"version": 2` declares the gate contract: the eight
stages of the gate, in the order they run. `bin/ci` checks the file against
`$defs/config-v2` of [`schema/ci-cd.schema.json`](schema/ci-cd.schema.json)
with ajv, and prints each error with the path at fault. The schema is the one
statement of the v2 rules. A version 1 file keeps its own checks.

Every v1 key keeps its meaning, with these changes:

- `stages` declares the eight stages `setup`, `lint`, `typecheck`, `unit`,
  `integration`, `e2e`, `coverage` and `vulns`. Each one is
  `{ "skip": "<reason>" }` and nothing else, or its settings.
- `setup`, `lint`, `typecheck`, `unit`, `integration` and `e2e` run commands:
  they take these fields of an action and no other: `commands`, `helpers`,
  `env`, `working_directory`, `required_tools`, `required_env`. Each runs at
  least one command or helper: an empty `commands` or `helpers` list is an
  error, and so is `skip_if_missing`. `setup` also names
  its `lockfiles`, the files whose change makes the fast check run it. The test
  stages `unit`, `integration` and `e2e` also name their `reports`: `junit`
  and `coverage`, paths relative to the stage's working directory, or, for a
  stage with `units`, one path each inside the unit's `CI_CD_UNIT_DIR` (see
  [Units](#units)). Each is a
  path, or a list of paths for a stage that runs more than one test runner; a
  list is not empty and holds no empty or repeated path. All test stages write
  one coverage format, LCOV (`.lcov`, `.info`) or Cobertura (`.xml`), also
  each item of a list. A test stage may declare `units` in place of
  `commands` and `helpers`: the gate then runs one command for each unit (see
  [Units](#units)).
- `coverage` and `vulns` are built in: they take settings, not commands.
  `coverage` sets `changed_lines` and `floor` (percentages, 0 to 100) and
  `exclude` (globs, may be empty). The `exclude` globs match a file's path
  relative to the root of the git checkout, not to the directory of
  `.ci-cd.json`: with `.ci-cd.json` in `sub/`, `sub/vendor/**` excludes
  `sub/vendor/`, and `vendor/**` excludes nothing. A glob also matches a
  file's name, so `*.min.js` excludes such a file in any directory.
  `vulns` sets `fail_on`.
- `actions` may not hold `lint`, `typecheck` or `test`, and the top-level
  `vulns` block moves to `stages.vulns`.
- `promotion` and `quarantine` are required. `quarantine` is the path of the
  repo's quarantine list, relative to the directory of `.ci-cd.json` (the repo
  root, when `.ci-cd.json` is there). The list has its own
  schema,
  [`schema/ci-cd-quarantine.schema.json`](schema/ci-cd-quarantine.schema.json):
  each quarantined test names its `id` and its `bug`.

```json
{
  "version": 2,
  "project": { "name": "example" },
  "targets": { "local": {} },
  "platforms": ["linux/amd64"],
  "promotion": "pre-push-gate",
  "quarantine": "ci/quarantine.json",
  "stages": {
    "setup": {
      "commands": ["pnpm install --frozen-lockfile"],
      "lockfiles": ["pnpm-lock.yaml"]
    },
    "lint": { "commands": ["pnpm lint"] },
    "typecheck": { "commands": ["pnpm typecheck"] },
    "unit": {
      "commands": ["pnpm test:unit"],
      "reports": { "junit": "reports/unit.xml", "coverage": "reports/unit.lcov" }
    },
    "integration": { "skip": "no services: the repo has no integration tier" },
    "e2e": { "skip": "no browser or CLI flow to drive" },
    "coverage": { "changed_lines": 70, "floor": 62, "exclude": ["app/vendor/**"] },
    "vulns": { "fail_on": "high" }
  }
}
```

The v2 code paths need ci-cd's npm dependencies (`package.json`). Install them
once in the ci-cd checkout:

```sh
npm ci --prefix <ci-cd checkout>
```

Without them, a command on a version 2 file fails with one line that names
that command. A version 1 file needs no `node_modules`. npm builds the native
module of `fs-ext`, which gives the result cache and the run log their
`flock(2)` lock, so the install needs a C/C++ toolchain: `build-essential` on
Linux, the Xcode Command Line Tools on macOS.

### The gate's two modes

```sh
bin/ci gate [--mode full|fast] [--budget-seconds <n>] [--force]
```

On a version 2 file, `gate` runs the stages in one of two modes. Both run in
the checkout they start in.

- **full** runs the eight stages in order. Every stage runs, also after one
  fails, and `gate` exits 1 when any stage failed. A skipped stage prints its
  reason: `ci-cd: stage <name>: skip: <reason>`. This is the mode the queue
  runs, and the hook of a repo that the queue does not land yet.
- **fast** is the fast push check. It runs `setup`, `lint`, `typecheck` and
  `unit`, and stops at the first failure: the stages after it are `not_run`.
  It runs `setup` only when a file of `stages.setup.lockfiles` changed between
  the base and the commit. The paths of `lockfiles` are relative to the
  directory of `.ci-cd.json`, not to the stage's working directory. They are
  not globs: `pkgs/*/a.lock` names no file. When one
  names no file of the commit, the fast check runs `setup` and says why. It
  never reruns a stage. When it takes longer than
  its budget, it prints
  `ci-cd: fast check took <n> s, over the 60 s budget` and still passes.
  The budget is 60 s; `--budget-seconds <n>`, valid only with `--mode fast`,
  changes it.

In both modes, when the run uses the result cache and is not forced
(`--force`), a stored stage with a pass for the tree does not run, and `setup`
runs only when a stored stage has to run. A forced run, or a run that does not
use the cache, runs every stage that is not skipped, `setup` too; see
[The result cache](#the-result-cache).

Without `--mode`, a `gate` that a push started (`PRE_COMMIT_REMOTE_BRANCH` is
set) runs `fast` when `promotion` is `queue`, and `full` for any other
`promotion`. Without a push, it runs `full`. So the hook entry is the same in
every repo. `check` always runs `full`. `--mode` on a version 1 file is an
error, except in a push to a `check-record` repo: that push runs no stage, so
it ignores `--mode`.

The base of a push is `PRE_COMMIT_FROM_REF` when it names a commit. Otherwise
(a new branch, or no push) it is the merge base of the commit and the first of
`origin/HEAD`, `origin/main` that exists, as for `vulns`. When there is no
base, the fast check runs `setup`.

### The result cache

A `gate` or `check` with a deployment config (`CI_CD_DEPLOYMENT_CONFIG`, see
[Fixing findings](#fixing-findings)) keeps the pass of a stage in the result
cache at `cache.location`. A later run of the same tree reuses that pass, and
the stage does not run. Every entry point uses the same cache: a person's
command, a git hook, a CI job, and every clone and worktree on the machine.

- **The key.** A stage's key is the SHA-256 of its stage name, the tree of
  `HEAD` in the checkout that the stages run in (`HEAD^{tree}`), the mode, and
  the run's `--target` and `--platform`. A change to any tracked file, also
  `.ci-cd.json` or a lockfile, gives a new key. Two commits with the same tree
  share their entries. Nothing outside the repo is in the key. The key does
  not name the config file, so the cache assumes one config per repo: a run
  that reads another config (`--config`, or a `.ci-cd.json` below the repo's
  top) on a tree that the cache holds can reuse a pass of the other config's
  commands. A run must not do that.
- **What is stored.** `lint`, `typecheck`, `unit`, `integration` and `e2e`,
  when they are not skipped. Only a pass is stored, with the stage's seconds,
  its flakes and quarantined tests, and a test stage's collected reports. A
  stage that fails is not stored, so the next run of the tree runs it again.
  When `setup` fails, the full mode still runs the stages after it, but the
  run stores none of them.
- **A reused stage** has the status `pass`. Its reports are copied into the
  run's reports directory, where a run of the stage puts them, and the run
  adds its flakes and quarantined tests to `gate.json`. The run changes no
  file of the checkout. `entry.json` must list each report that the stage
  collects (`.ci-cd.json` `reports`), and no other report, apart from the
  first run's JUnit reports of a stage that ran again. Each report must have
  the content that `entry.json` names: a report that is missing, that the
  run cannot read, or that differs makes the entry count as none. The run
  copies the reports and marks the entry as used under the cache's lock, and
  only while the key still holds the entry that it read: after another run
  removed or replaced it, the stage runs.
  A pass is reused only while the checkout is still clean and at the key's
  tree: once a stage, `setup` too, changes the checkout, no later stage is
  reused or stored in that run.
- **`setup`** is never stored. It runs directly before the first stored stage
  that must run, or before the first unit that must run (see
  [Units in the cache](#units-in-the-cache)). In a forced run, and in a run
  that does not use the cache, every stored stage must run, so `setup` always
  runs. When every stored stage is reused or skipped, `setup` does not run: its
  status is `skip`, with the reason
  `no stored stage had to run: each one was reused or skipped`. The fast
  mode's own rule (no lockfile changed) is asked first.
- **`coverage` and `vulns`** are never stored. Each one runs in every full-mode
  run that does not skip it; the fast mode runs neither.
  `coverage` compares with the base, which is outside the tree, and reads the
  coverage reports of this run, restored or new. `vulns` reads the advisory
  database.
- **A clean checkout.** The run uses the cache only when
  `git status --porcelain` shows nothing at its start: no change to a tracked
  file, and no untracked file that git does not ignore. So a stage's reports
  must be in a path that git ignores. Otherwise every stage runs, nothing is
  stored, and the run prints one line that says why. The run looks at the
  checkout before it reads `.ci-cd.json`, and again after it read the
  quarantine list and the deployment config: when the checkout changed in
  between, the cache is off for the run. Before each stored stage starts and
  before each write, the run checks again that the checkout is clean and at
  the key's tree; once it is not, the run stores nothing more. In a stage with
  units, it checks again before each unit's lookup, before each unit's list
  and pass are written, and before each contradicted pass is removed.
- **No config.** Without `CI_CD_DEPLOYMENT_CONFIG`, every stage runs, and the
  run prints one line that says that no cache is configured.
- **A cache that fails** never changes the verdict. A read or a restore that
  fails counts as no entry, and the stage runs; so does an `entry.json` that
  its schema refuses or that is no pass of its key: its tree, stage, mode,
  target or platform gives another key, it is a unit's pass where the run
  looks up a whole stage, it is a unit's pass whose unit, stage, mode, target
  or platform (and for the key of the tree, its tree) is not that of the unit
  that the run looks up, its stage is never stored, its
  `finished` is no real time, it has no exit code, a `lint` or `typecheck`
  pass did not exit 0, a test stage's pass that did not exit 0 has no
  quarantined test, it lists a flake of a stage that did not run again, or it
  lists a test of another stage. So does the wrong kind of file in the
  entry's place, such as a file under the key's name or a directory as
  `entry.json`. A
  restore writes the reports beside the stage's place and moves them there
  when all are written, so a restore that fails leaves nothing in the way of
  the stage. The stage's store replaces an entry that the cache cannot use. A
  write that fails stores nothing. A removal of an entry whose `entry.json`
  cannot be read removes it, and counts as a failure. The run prints one warning with the path
  and the error, once, and `gate.json` has `cache.status: "failed"`.
- **Removal.** A run that stored an entry removes each entry that no run used
  for `cache.keep_days` days, each file or directory under a key's name that
  has no `entry.json`, and each unfinished write older than one day.
  A run that reuses an entry marks it as used.
- **A forced run.** `gate --force` or `check --force`, or `CI_CD_FORCE=1` in
  the environment of any entry point (a git hook, a CI job), reads no entry.
  It runs in the full mode, also with `--mode fast` or on a push that would
  choose the fast mode: every stage that `.ci-cd.json` does not skip runs,
  `setup` first and also when its lockfiles did not change, and a failure
  stops no later stage. The run stores each pass, as any run
  does. `CI_CD_FORCE` with a value other than `1`, also an empty value, is an
  error; unset is no force. When a stored stage fails in a forced run and the cache
  holds a pass for its key, the stored pass was wrong: its key left out an
  input, or a test is flaky. The run then removes the entry, so the next run
  of the tree runs the stage, adds the stage to `gate.json` `contradicted`,
  and prints one line,
  `ci-cd: stage <name>: failed against a stored pass from <host> at <time>; the stored pass is removed`.
  A stage that fails after `setup` failed in the same run contradicts its
  stored pass too, so the next run runs `setup` and the stage again.
  When the checkout changed during the run, the failure is not one of the
  key's tree: the run keeps the entry, and the line ends in
  `the stored pass is kept: the checkout changed during the run`. When the
  removal fails, the line ends in `the stored pass could not be removed`, and
  `contradicted` does not list the stage. For a unit of a stage with units,
  see step 4 of [Units in the cache](#units-in-the-cache).

An entry is the directory `<location>/results/<key>/`: `entry.json`, with the
stage, the key's parts, the commit and host name of the run that stored it,
its result and the SHA-256 of each report, and `reports/`. A run writes an
entry under another name and renames it into place, so a reader sees a whole
entry or none. A change to an entry in place, a repair, a removal or the mark
of a reused entry, holds the
cache's lock, a `flock(2)` lock on the file `<location>/lock`, so two runs
never change one key at once; when two runs store a key, the first whole entry
stays. The line of a removed pass names the pass that the removal took. The schema of `entry.json` is
[`schema/ci-cd-cache.schema.json`](schema/ci-cd-cache.schema.json). A
coverage report must name the repo's files by a path relative to the repo, so
that another checkout can use it.

#### Units in the cache

A test stage with [units](#units) has no entry of its own: the cache stores a
pass for each unit, and a unit runs again only when a commit changes a file
that the unit reads. Each tracked file of the tree is in exactly one of three
classes, for each stage with units:

1. **Common:** an input of every unit of the stage. The class holds
   `.ci-cd.json`, the quarantine list, the files of `setup.lockfiles`, each
   tracked file outside the directory of `.ci-cd.json`, each tracked file
   that matches neither `discovered` nor `ignored`, and, for a stage that sets
   `units.inputs.recorder`, each tracked symbolic link.
2. **Discovered:** a file that matches `units.discovered`. It is an input of a
   unit only when the unit's inputs name it. List here the kinds of file that
   the units' inputs can see, for example `**/*.js` for V8 coverage.
3. **Ignored:** a file that matches `units.ignored` and not
   `units.discovered`. It is an input of a unit only when the unit's inputs
   name it. List here the files that no unit reads, for example `**/*.md`.

The names of the discovered files, without their content, are a common input
too. So a commit that adds, deletes or renames a discovered file runs every
unit: a unit that lists a directory and loads what it finds may read the new
file, which no stored inputs name. A file that a unit reads and its inputs
cannot see, such as a file read inside a container or a generated file that
git ignores, must stay common: keep its sources out of `discovered` and
`ignored`. A unit that reads discovered files as data, such as a test that
scans the source files, goes in `units.whole_tree`, unless the stage sets
`units.inputs.recorder`: the record of opened files sees such reads (see
[The recorder](#the-recorder)).

For a stage that sets `units.inputs.recorder`, each tracked symbolic link is
common, whatever `discovered` and `ignored` match. The record of opened files
names the file at the end of a link, never the link, and git keeps a link as
the name of its target. So a commit that changes where a link points would
change no recorded input of a unit that read through it, and the run would
reuse a pass that the new target may break. With the rule, a commit that
changes, adds or deletes a tracked link runs every unit of the stage. The
target of a link is an input like any other file: the record names it by its
own path. A link whose target is outside the checkout leads to a file that is
no input of any unit. A stage without `recorder` classes a link by its name,
as any other file.

**The inputs file.** `units.inputs.file` names a JSON file inside
`CI_CD_UNIT_DIR` that the unit's command writes. Its schema is
[`schema/ci-cd-inputs.schema.json`](schema/ci-cd-inputs.schema.json):

```json
{ "schema": "ci-cd-inputs/v1", "files": ["lib/a.js", "/abs/path/to/repo/lib/b.js"] }
```

A path is absolute, or taken from the directory of `.ci-cd.json`; both name
the same file. The run keeps each path that git tracks in the tree, once, and
drops the others. Git keeps a symbolic link as the name of its target, so for
a path that goes through a link the run also keeps each tracked link on the
way and the tracked file that the path reaches. It does the same for the
config, the quarantine list and the lockfiles, which are common. A dependency under `node_modules` is covered by the
lockfiles, which are common.

**V8 coverage.** `units.inputs.v8_coverage` names a directory inside
`CI_CD_UNIT_DIR` where Node writes its V8 coverage: the unit's command sets
[`NODE_V8_COVERAGE`](https://nodejs.org/api/cli.html#node_v8_coveragedir) to
it, and each process of the unit, a child process too, writes one JSON file
there. The run makes the list of inputs itself: from each file it takes each
`result[].url` that is a `file:` URL, the scripts that the process loaded, and
then it keeps the paths that git tracks, as for an inputs file. A URL such as
`node:fs` names no file. A directory that is missing or empty, or a file in it
that is not V8 coverage, gives no valid inputs. The run reads the directory,
and then removes it, only when it stores the unit's pass (step 3 "Store"
below). In every other case the directory stays in the unit's directory in the
run's reports: with no cache, for a unit that failed or that is in
`whole_tree`, for the first run of a unit that ran again (`<hash>.first`),
after a failed `setup`, and when the checkout changed during the run. A
command for one `node --test` file that writes both reports:

```sh
NODE_V8_COVERAGE="$CI_CD_UNIT_DIR/v8" node --test --experimental-test-coverage \
  --test-reporter=junit --test-reporter-destination="$CI_CD_UNIT_DIR/junit.xml" \
  --test-reporter=lcov --test-reporter-destination="$CI_CD_UNIT_DIR/coverage.lcov" \
  "$CI_CD_UNIT"
```

**The key.** Each unit has an id: the SHA-256 of the JSON text of
`{ "format": 3, "project", "stage", "unit", "mode", "target", "platform" }`,
with `project` from `.ci-cd.json`. The common hash is the SHA-256 of the JSON
text of the common files, each with its mode and git's hash of its content
(so a change of the executable bit alone counts), and of the
names of the discovered files, both in path order. A unit's key is the SHA-256
of the JSON text of `{ "format": 3, "id", "list", "common", "files" }`, where
`list` is the file name of the list of the unit's inputs (see "The lists"), and
`files` holds each path of the unit's inputs with its mode and git's hash of
its content in this tree, or `null` when the tree has no such file. When a
path of the tree is not UTF-8, the run uses no unit cache: it is a cache
failure, and every unit runs. A name that `list` prints that is not UTF-8
fails the stage before its first unit. A unit of `whole_tree`, and a
unit whose command left no valid inputs (no inputs file, one that the schema
refuses, no valid V8 coverage, or no valid record of opened files), has the
key of the whole tree instead, `{ "format": 3, "id", "tree" }`: it runs
again after any commit. The run prints one line for a stage that has a unit
with no valid inputs, with each such unit and why. A stage whose record of
opened files is missing or incomplete prints one line with the reason
instead (see [The recorder](#the-recorder)):

```text
ci-cd: stage unit: no valid inputs from the unit tests/a.test.js (it wrote no inputs file): each one is stored under the tree's key, and runs again after any commit
```

**The lists.** The inputs are known only after a unit ran. So the cache keeps
each list of inputs that a unit's runs produced, as the file
`<location>/units/<unit id>/<name>.json`, in the `ci-cd-inputs/v1` form with
paths from the directory of `.ci-cd.json`. The name is 64 random hex digits,
and a list keeps it while it is there. A list is read only from a regular file
in the cache: a file with the name of a list that is a symbolic link, a named
pipe or another kind of file, that the run may not read, or that is no valid
list is a failure of the cache, and the run removes it; so it does with the
directory of a unit's lists that it cannot read. Since the name is part of the
key, the passes under the key of a removed list are never found again, also
when a later run writes the same list: it gets a new name.

1. **Lookup.** Before any unit of the stage runs, the run looks up each unit.
   For each list of the unit, the most recently used first, it makes the key
   from this tree's hashes and reads that entry; then it reads the entry of
   the tree's key. The first entry that it finds is the unit's pass. The
   unit's reports are restored into its directory, where its command would
   write them, and the run marks the entry and the list as used. A forced run
   looks up nothing.
2. **Setup.** When a unit must run and `setup` still waits (see
   [Units](#units), step 1), `setup` runs after the lookup and before the
   stage starts its first unit; its time is not in the stage's `seconds`.
   When every unit and every stored stage is reused or skipped, a waiting
   `setup` does not run. So while `setup` waits, `list` and the checks of the
   stage's tools run before it; when `setup` is skipped, they run with no
   `setup` at all. Only when `setup` has run already do they come after it.
   So they must not need what `setup` makes, such as `node_modules`. When
   they fail while `setup` waits, the stage fails before its first unit, and a
   `setup` that no other stage needed is skipped with the reason
   `no stored stage had to run: <stage> failed before its first unit, and each other one was reused or skipped`.
3. **Store.** After the units ran, the run stores the pass of each unit that
   ran and passed, with its two reports: it reads the unit's inputs, from the
   record of opened files (see [The recorder](#the-recorder)) and from its
   inputs file or its V8 coverage directory, which it then removes (a
   removal that fails is a failure of the cache), writes the list if it is
   new, and stores the pass under the key. Its `entry.json` holds `unit`, the
   unit's name. A unit that left no valid inputs is stored under the tree's
   key, and the run removes each list of the unit: its latest run decides, so
   no pass of an earlier run is found by a list after a commit. As for a
   stage, nothing is stored after a failed `setup`, and
   nothing when the checkout changed during the run; the run prints one line
   that says why.
4. **A forced run** looks up no unit: it starts every unit's command and
   stores each pass, as any run does. When a unit fails (a unit that gets a
   second run in the full mode fails when that run fails), the run removes
   the pass under each of the unit's keys for this tree. A unit can hold a
   pass under the tree's key and under the key of each list of its inputs.
   So the next run of the tree runs the unit. For each pass that it removes,
   the run adds an item to `gate.json` `contradicted` and prints one line,
   `ci-cd: unit <name> of stage <stage>: failed against a stored pass from <host> at <time>; the stored pass is removed`.
   This line is where a unit whose inputs miss a file shows itself. Unlike a
   stage, a unit that fails after `setup` failed in the same run contradicts
   nothing: every unit may then fail for that reason alone. When the checkout
   changed during the run, and when the removal fails, the run keeps the pass
   and ends the line as it does for a stage.
5. **Removal.** A run that stored an entry also removes each list that no run
   used for `cache.keep_days` days, and the directory of a unit that is then
   empty.

In `gate.json`, a reused unit has `cache: "reused"`, `seconds` 0 and
`saved_seconds`, the seconds of the run that stored it. The stage's `cache` is
`reused` when every unit was reused and `ran` otherwise, its `saved_seconds`
is the sum over the reused units (`null` when none was reused), and its `from`
is `null`. When every unit was reused, its `seconds` and `exit_code` are
`null`, as for a reused stage, and the run prints
`ci-cd: stage <stage>: pass: every unit was reused`. When the fast mode stops
at the `setup` that runs before the first unit, the stage did not start: its
`status` is `not_run` and its `units` is `null`. For each stage with units,
the run starts `git ls-tree -r` at most once and `git ls-files` at most twice,
whatever the number of units.

#### The run log

With a deployment config, each version 2 `gate` and `check` appends one record
to the run log, the file `<cache.run_log>/<project name>.jsonl`. The project
name is `project.name` of `.ci-cd.json`, made into a file name in three
steps: each run of characters other than a letter, a digit, `.`, `_` or `-`
becomes one `-`; each `-` at the start or the end is dropped; and a name with
nothing left becomes `project`. So `a//b` gives `a-b.jsonl`, `-a-` gives
`a.jsonl` and `/` gives `project.jsonl`. The record's `repo` keeps the
project name as it is. The file is JSON Lines:
one JSON object on each line. The run appends its record after it published
`gate.json`, for a pass and for a fail. A long record
takes several writes, so an append holds a `flock(2)` lock on the file
`<cache.run_log>/<project name>.jsonl.lock`: no other run's append comes
between the writes of one record.

- Without `CI_CD_DEPLOYMENT_CONFIG`, a run appends nothing.
- An interrupted run appends nothing, and neither does a run that cannot
  publish its `gate.json`.
- A run with the cache `off` (a checkout that is not clean) appends its record
  too.
- An append that fails never changes the verdict. It is a failure of the
  cache: the run prints the one warning, with the path of the run log and the
  error, and `gate.json` has `cache.status: "failed"`.
- An append that stopped part way can leave a last line with no newline. The
  next append then starts with a newline, so only that partial line is lost.

A record has the schema
[`schema/ci-cd-run.schema.json`](schema/ci-cd-run.schema.json):

```json
{
  "schema": "ci-cd-run/v1",
  "finished": "2026-12-08T09:04:10.000Z",
  "repo": "app",
  "entry_point": "hook",
  "mode": "full",
  "commit": "<40 hex>",
  "tree": "<40 hex>",
  "environment": "<host name>",
  "verdict": "pass",
  "cache": { "status": "on", "reason": null },
  "stages": [
    {
      "name": "setup",
      "status": "pass",
      "cache": null,
      "seconds": 3.1,
      "saved_seconds": null,
      "units_ran": null,
      "units_reused": null
    },
    {
      "name": "unit",
      "status": "pass",
      "cache": "ran",
      "seconds": 2.4,
      "saved_seconds": 41.2,
      "units_ran": 1,
      "units_reused": 23
    }
  ]
}
```

- `finished`, `entry_point`, `mode`, `commit` and `verdict` are those of
  `gate.json`.
- `repo` is the project name of `.ci-cd.json`.
- `tree`, `environment`, and `cache` `status` and `reason` are those of the
  top-level `cache` of `gate.json`: `tree` is `null` when the cache is `off`.
- `stages` lists the stages of the mode, in order, each with the `name`,
  `status`, `cache`, `seconds` and `saved_seconds` of `gate.json`.
- `units_ran` and `units_reused` of a stage that `.ci-cd.json` declares with
  units are how many of its `units` in `gate.json` have `cache: "ran"` and
  `cache: "reused"`. A unit that did not start has `cache: null` and counts
  in neither; a stage that did not start, whose `units` is `null`, counts 0
  and 0. Both are `null` for a stage without units. A record that a `ci-cd`
  from before units wrote has neither field, and its schema still accepts it.

`bin/ci stats` totals the run log; see [Commands](#commands).

### The coverage stage

The `coverage` stage runs in full mode only. It needs
[`diff-cover`](https://github.com/Bachmann1234/diff_cover) on `PATH`:

```sh
uv tool install diff-cover
```

A missing `diff-cover` fails the stage with a line that names it. The stage
passes `diff-cover` every coverage report that the test stages collected in
this run, and fails when there is none. It runs `diff-cover` each time with
`--exclude` and the globs of `stages.coverage.exclude`, and with
`--ignore-staged --ignore-unstaged`:

1. The changed lines: `--compare-branch=<base>`, the base of the change as for
   the fast check.
2. The total: `--compare-branch=4b825dc642cb6eb9a060e54bf8d69288fbee4904`
   (git's empty tree) and `--diff-range-notation=..`.
3. The total again for each report on its own, also when there is only one.
   The reports of the units of one stage count as one report here (see
   [Units](#units)).

Each figure is lines covered over lines counted, times 100, from
`total_num_lines` and `total_num_violations` of the JSON report. The
changed-line figure is 100 when no changed line counts. A check that measured
nothing fails: the stage fails when the total counts no line, whatever the
floor, and when one report on its own counts no line. Both happen when a
report's paths name no file of the repo: `diff-cover` reads them from the
directory of `.ci-cd.json`, where it runs, not from the stage's working
directory. The stage fails when the changed-line figure is under
`changed_lines` or the total is under `floor`, and prints both:

```text
ci-cd: coverage: changed lines 69% (threshold 70%), total 80% (floor 62%)
```

The JSON reports stay in the reports directory as `coverage/changed.json`,
`coverage/total.json` and `coverage/total-<stage>.json`, or
`coverage/total-<stage>-<n>.json` for item `n` of a list. A quarantined test's
coverage counts.

### Reports and the gate result

After a test stage (`unit`, `integration`, `e2e`), `gate` copies its reports
into the reports directory: `<stage>/junit.xml`, and `<stage>/coverage.lcov`
(LCOV) or `<stage>/coverage.xml` (Cobertura). Item `n` (from 1) of a list is
collected as `<stage>/junit-<n>.xml`, and `<stage>/coverage-<n>.lcov` or
`<stage>/coverage-<n>.xml`. The quarantine rule and the flakes read the
testcases of all the stage's JUnit reports; a run that leaves out one of them
gives no testcases, so it records no flake. Before the stage runs, `gate`
deletes the report files the stage declares, so a report from an earlier run
never counts. A test stage whose commands pass but whose report is missing
fails. A failed test stage keeps the reports it wrote. A stage with `units`
collects no `<stage>/junit.xml`: each unit's reports stay in its own
directory, `<stage>/units/<hash>/`, its `CI_CD_UNIT_DIR` (see
[Units](#units)).

The reports directory is `$CI_ARTIFACTS_DIR/gate` when `CI_ARTIFACTS_DIR` is
set, else `<git-common-dir>/ci-cd/gate/<commit>/`, beside the check records.
Each run collects its reports in a directory of its own beside it
(`<reports directory>.run-XXXXXX`), and at the end moves that directory into
place, over the directory of an earlier run. So the reports directory holds
the reports of one whole run, never a mix of two runs. While a run moves its
directory into place, the reports directory is absent for a moment. Two runs
of the same commit in separate checkouts collect only their own reports, as
two `check` runs do: each has a worktree of its own. Two `gate` runs in one
checkout at the same time share the report paths that the stage commands
write, so one run can collect a report of the other.
Without either (not a git checkout and no `CI_ARTIFACTS_DIR`), a version 2
`gate` fails before it runs a stage.

Every version 2 run that starts its stages, pass or fail, writes the gate
result `gate.json` there. A run removes the `gate.json` of an earlier run
when it starts its stages, and when it fails before it knows that it runs no
stage (an invalid `.ci-cd.json` or quarantine list, an unknown `--target`,
missing npm dependencies). So such a run leaves no `gate.json` to be read as
its own. A run that runs no stage leaves an earlier `gate.json` as it is: a
`gate` or `check` on a version 1 file, and a `gate` that a push to a
`check-record` repo starts, also when it refuses the push. So the push keeps
the `gate.json` that `check` wrote. A command that cannot start a run (an
option it does not know, `check` of a name that is no commit) leaves it too.
Its schema is [`schema/ci-cd-gate.schema.json`](schema/ci-cd-gate.schema.json):

```json
{
  "schema": "ci-cd-gate/v1",
  "mode": "full",
  "commit": "<40 hex>",
  "started": "2026-12-08T09:00:00.000Z",
  "finished": "2026-12-08T09:04:10.000Z",
  "verdict": "fail",
  "over_budget": null,
  "stages": [
    {
      "name": "unit",
      "status": "fail",
      "reason": null,
      "seconds": 41.2,
      "exit_code": 1,
      "reran": false,
      "cache": "ran",
      "saved_seconds": null,
      "from": null,
      "units": null
    }
  ],
  "flakes": [],
  "quarantined": [],
  "coverage": null,
  "vulns": null,
  "cache": { "status": "on", "reason": null, "tree": "<40 hex>", "environment": "<host name>" },
  "entry_point": "command",
  "contradicted": []
}
```

- `stages` lists the stages of the mode, in order. `status` is `pass`,
  `fail`, `skip` or `not_run`; `reason` is the reason of a skip. `seconds` and
  `exit_code` are `null` for a stage that did not run. `exit_code` is the code
  that the stage's commands, or its built-in check, ended with: a stage that
  fails for a missing report has `exit_code` 0. The `coverage` stage has no
  exit code: its `exit_code` is always `null`, also when it ran.
- `over_budget` is a boolean in fast mode and `null` in full mode.
- `reran` says whether a failed test stage ran a second time; `flakes` and
  `quarantined` list tests by stage and test ID. See
  [Retry and quarantine](#retry-and-quarantine).
- `coverage` is `{ "changed_lines", "threshold", "total", "floor" }`: the two
  figures of the `coverage` stage and their limits, when it got them.
- `vulns` is the `ci-cd-vulns/v1` report of the `vulns` stage when it ran.
- A stage's `cache` is `reused` when its stored pass counts and it did not
  run, `ran` when a stage that the cache stores ran, and `null` for `setup`,
  `coverage` and `vulns` and for a stage that did not run (see
  [The result cache](#the-result-cache)). A reused stage has `seconds` and
  `exit_code` `null`, `saved_seconds`, the seconds of the run that stored it,
  and `from`, that run's `{ "environment", "commit", "finished" }`: its host
  name, the commit it ran on and when it stored the pass. A stage with units
  is `reused` when every unit was reused, with `seconds` and `exit_code`
  `null` and `from` `null`; its `saved_seconds` is the sum over its reused
  units, also when its `cache` is `ran` (see
  [Units in the cache](#units-in-the-cache)). For any other stage
  `saved_seconds` and `from` are `null`.
- A test stage with units lists them in `units`; any other stage, and a stage
  with units that did not start, has `units: null`. See [Units](#units).
- The top-level `cache` is `{ "status", "reason", "tree", "environment" }`.
  `status` is `on` when the run used the cache, `off` when it did not (no
  deployment config, or a checkout that is not clean), and `failed` when the
  cache failed during the run. `reason` says why it is `off` or `failed`, and
  is `null` when it is `on`. `tree` is the key's tree, `null` when the cache
  is `off`. `environment` is this machine's host name.
- `entry_point` says what started the run: the value of `CI_CD_ENTRY_POINT`
  when it is set, else `hook` when pre-commit started it (pre-commit sets
  `PRE_COMMIT`; any value, also an empty one, counts), else `command`. A
  `gate` or `check` with an empty `CI_CD_ENTRY_POINT` fails before any stage.
- `contradicted` lists, in a forced run, each stored pass that the failure of
  a stage or of a unit contradicted and that the run removed:
  `{ "stage", "unit", "key", "environment", "finished" }`, with the unit's
  name (`null` for a stage), the entry's key and the host name and time of
  the run that stored it. It is `[]` in any other run. The schema still
  accepts an item without `unit`, which a `ci-cd` from before units writes.
- Every property is always present, `null` when it does not apply. The schema
  still accepts a `gate.json` without the top-level `cache`, `entry_point` and
  `contradicted`
  and a stage's `cache`, `saved_seconds` and `from`: a `ci-cd` from before the
  result cache writes none of them, under the same schema name, and the queue
  reads such a `gate.json` from a job image that holds that `ci-cd`.

The check record keeps its shape (see [Checking One Commit](#checking-one-commit)):
`steps` names the stages that started.

### Retry and quarantine

`gate` reads the JUnit report of a test stage that failed, to tell a flaky or
a quarantined test from a real failure. `ci-cd` only reports the tests; it
opens no bug.

- **Test ID.** Each JUnit `testcase` has the ID `<where>::<name>`. `<where>`
  is the testcase's `file` attribute, made relative to the directory of
  `.ci-cd.json` (the repo root, when `.ci-cd.json` is there), when it
  has one (`node --test` writes an absolute path; a relative one is taken from
  the stage's working directory, and symlinks are resolved first). Else it is the `classname`
  attribute (pytest, `go-junit-report`). For example, `test/math.test.js::adds`
  or `tests.test_net::test_timeout`. Character references in the attributes,
  such as `&#39;` or `&#10;`, are decoded first. A testcase failed when it
  has a `failure` or an `error` child, unless it also has a `skipped` child of
  type `todo` (`node --test` does not fail on a failing `todo` test). One rule
  covers every runner, and the gate fails when in doubt. So a skipped pytest
  test whose fixture teardown raises failed, and so did a pytest test that
  failed and whose teardown then skips. A `node --test` test that calls
  `t.skip()` and then throws, in its body or in a hook, failed too, although
  `node --test` exits 0 when the body throws. This matters only when the
  stage's commands already failed.
- **Quarantine.** A test stage passes when its commands exit 0. When they exit
  non-zero, the stage still passes if the last command was the one that failed
  (so every command ran), both reports were collected, at least one testcase
  failed, and every failed testcase is on the quarantine list. Each
  quarantined test that failed, in the first run or the rerun, goes in
  `gate.json` `quarantined` with its `bug`, once, also when the stage fails on
  another test. A non-zero exit with no failed testcase (a
  crash, a timeout, no report or one that is not valid XML) is a failure. A quarantined test runs, and its
  coverage counts. So a step that converts a report, such as Go's coverage
  profile to Cobertura, must run in the command that runs the tests, also when
  the tests fail, and that command must exit with the tests' exit code.
  Otherwise the quarantine rule never applies to that stage.
- **Retry, full mode only.** In the full mode, a test stage whose commands
  exited non-zero, and that the quarantine rule does not pass, runs once more.
  The rerun decides the stage, again with the quarantine rule. A stage that
  fails in another way gets no rerun: for example, its commands pass but a
  report is missing, or a required tool or environment variable is missing.
  The first run's JUnit report stays as `<stage>/junit.first.xml`, or as
  `<stage>/junit-<n>.first.xml` for item `n` of a list; a unit that runs
  again keeps its first run's whole directory as `<stage>/units/<hash>.first/`
  (see [Units](#units)). Each test that
  failed in the first run and passed in the rerun is a flake: it goes in
  `gate.json` `flakes` with its stage. When two testcases share one test ID,
  the ID is no flake while one of them still fails in the rerun. A quarantined test is never a flake,
  because its bug is already on the list. The fast mode never reruns a stage.
- **What quarantine cannot see.** The quarantine rule trusts the JUnit report
  to name every failure. Some failures name no failed testcase: with
  `node --test`, a suite `after` hook that fails, or a parent test that fails
  after its subtests pass. A suite-level `error` element, which `gate` does not
  read, and a check that is not a test in the same command as the tests are
  the same. When such a failure comes with a failing quarantined test, the
  stage passes. Run other checks in a command of their own, and keep the
  quarantine list short.

`gate` reads the quarantine list (`.ci-cd.json` `quarantine`) once per run and
checks it against
[`schema/ci-cd-quarantine.schema.json`](schema/ci-cd-quarantine.schema.json):

```json
{
  "version": 1,
  "tests": [{ "id": "test/math.test.js::slow network", "bug": "BUG-7" }]
}
```

A missing or invalid list fails the run before any stage starts, with the
schema's message, and the run writes no `gate.json`.

### Units

A test stage (`unit`, `integration`, `e2e`) may declare `units` in place of
`commands` and `helpers`. The gate then runs the stage as one command for each
unit, for example one for each test file, several at the same time. Each unit
has its own reports. A stage with `units` sets every key of `units`, sets no
`commands` and no `helpers`, and its `reports.junit` and `reports.coverage`
are each one path:

```json
"unit": {
  "required_tools": ["node", "git"],
  "units": {
    "list": "git ls-files -- 'tests/*.test.js'",
    "command": "sh tests/run-unit.sh",
    "concurrency": 8,
    "inputs": { "v8_coverage": "v8" },
    "discovered": ["**/*.js"],
    "ignored": ["**/*.md"],
    "whole_tree": ["tests/sources.test.js"]
  },
  "reports": { "junit": "junit.xml", "coverage": "coverage.lcov" }
}
```

- `list` is a shell command. The gate runs it in the stage's working
  directory. Each line of its output that is not empty names one unit. The
  stage fails, and no unit runs, when `list` exits non-zero, prints no name or
  prints a name twice.
- `command` is the shell command of one unit. The gate runs it in the stage's
  working directory, once for each unit, with two more variables:
  `CI_CD_UNIT`, the unit's name, and `CI_CD_UNIT_DIR`, a new, empty directory
  for this unit. The unit passes when the command exits 0 and leaves both
  reports, or when the rules of a test stage pass it with both reports (step
  4 below): for example, when only quarantined tests fail.
- `concurrency` is how many units run at the same time, a whole number above 0.
- `reports` names the unit's JUnit report and coverage report, as paths inside
  `CI_CD_UNIT_DIR`. `ci validate` refuses an absolute path and a path with a
  `.` or `..` segment, here and in `inputs`, and a `junit` and a `coverage`
  that name the same path. When the unit has run, each report must be a
  regular file of its own inside `CI_CD_UNIT_DIR` (no hard link to the other
  report), reached with no symbolic link: neither `CI_CD_UNIT_DIR` nor a
  directory above it in the run's reports, nor a part of the report's path, may
  be a link. Else the report is missing. A link could break when the run
  removes other files of the unit or moves its reports into place.
- `inputs` names the sources of the files that a unit read. It has three
  keys: `file`, an inputs file that the unit's command leaves inside
  `CI_CD_UNIT_DIR`; `v8_coverage`, a directory of Node's V8 coverage files
  (`NODE_V8_COVERAGE`) that it leaves there; and `recorder`, whose one value
  is `true`: the unit's inputs include the record of the files that the
  unit's processes opened. A stage that does not rely on that record leaves
  `recorder` out. `inputs` sets at least one key, and never both `file` and
  `v8_coverage`, so it takes one of these forms:

  ```json
  "inputs": { "file": "inputs.json" }
  "inputs": { "v8_coverage": "v8" }
  "inputs": { "recorder": true }
  "inputs": { "recorder": true, "file": "inputs.json" }
  "inputs": { "recorder": true, "v8_coverage": "v8" }
  ```

  With `recorder` and one of the other two keys, the unit's inputs are the
  files of both sources. `ci validate` refuses an empty `inputs`, `file`
  beside `v8_coverage`, and a `recorder` that is not `true`. A stage that sets
  `recorder` counts each tracked symbolic link as common (see
  [Units in the cache](#units-in-the-cache)). How the run gets the record is
  in [The recorder](#the-recorder). The run removes the `v8_coverage`
  directory after it has read it, so `ci validate` refuses a `v8_coverage`
  that is one of the two reports or a directory that
  holds one. The run reads, and removes, only an inputs file or a directory
  inside `CI_CD_UNIT_DIR` that it reaches with no symbolic link, as for a
  report, and a directory that holds no report; else the unit has no valid
  inputs. The run makes each directory that it writes for a unit new: the
  unit's directory before its command runs or its pass is restored, and the
  directory from which it stores the pass. So what a unit or `list` leaves
  at those places, a link too, has no effect.
- `discovered` and `ignored` are lists of git pathspecs, taken from the
  directory of `.ci-cd.json`. Each may be empty. `discovered` names the files
  that a unit's inputs can name; `ignored` names the files that no unit reads.
  Each one is a glob inside that directory: `ci validate` refuses pathspec
  magic (a leading `:`), a leading `/` and a `..` segment. A file outside the
  directory stays common, whatever the lists match.
- `whole_tree` lists the units whose inputs are the whole tree, for example a
  test that reads the source files as data in a stage without
  `inputs.recorder` (the record sees such reads). It may be empty. The stage
  fails, and no unit runs, when it names a unit that `list` did not print.

With a deployment config, the result cache stores a pass for each unit and
reuses it, by `inputs`, `discovered`, `ignored` and `whole_tree` (see
[Units in the cache](#units-in-the-cache)). A stage without `units` is stored
and reused as a whole (see [The result cache](#the-result-cache)). A `ci-cd`
from before units refuses a `.ci-cd.json` that sets `units`.

How a stage with units runs:

1. The gate runs `list` and checks its names. The tools of `list` and of
   `command`, and the stage's `required_tools` and `required_env`, are checked
   once for the stage. Where both happen depends on `setup`:
   - **`setup` waits**: the run uses the cache, it is not forced, and no
     earlier stage (for example a `lint` with no stored pass) has made `setup`
     run. Both happen before `setup`, which runs only when a unit must run.
   - **`setup` has run already**: in a forced run, in a run without the cache,
     and when an earlier stage made it run. Both happen after `setup`.
   - **`setup` is skipped**: by `{ "skip": "<reason>" }` in `.ci-cd.json`,
     or by the fast mode's rule when no lockfile changed. Both happen, and
     `setup` does not run at all.

   A run cannot tell in advance which case it is, so `list` must not need
   what `setup` makes (see [Units in the cache](#units-in-the-cache)).

2. With the cache, the gate looks up each unit, and a unit with a stored pass
   does not run (see [Units in the cache](#units-in-the-cache)). The other
   units run, `concurrency` at a time. Each unit's directory is
   `<stage>/units/<first 16 hex digits of the SHA-256 of the unit's name>/` in
   the reports directory, and it is the unit's `CI_CD_UNIT_DIR`.
3. The gate holds each unit's output back. For a unit that passes, it prints
   only `ci-cd: unit <name>: pass (<seconds> s)`. For a unit that fails, it
   prints the line with `fail` and then the unit's whole output, stdout and
   stderr in the order they came, never mixed with another unit's output.
4. The rules of a test stage (see
   [Retry and quarantine](#retry-and-quarantine)) decide each unit, on the
   unit's own reports: the quarantine rule, the retry rule and the flake rule.
   Test IDs are taken as for the stage. A unit that fails only on quarantined
   tests passes. A unit whose command exits 0 but leaves a report missing
   fails, and gets no rerun; a report that is no regular file of its own
   inside `CI_CD_UNIT_DIR` counts as missing.
5. In the full mode, each unit that the retry rule runs again runs once more,
   after the other units have ended and with no other unit beside it. The
   second run decides. The first run's directory stays beside it, as
   `<stage>/units/<hash>.first/`. The fast mode never runs a unit again.
6. The stage passes when every unit passed or was reused. Its `exit_code` is
   the exit code of the first unit, in the list's order, that failed, else 0;
   it is `null` when every unit was reused, and when an error stopped the
   stage before each unit that had to run had its verdict and no unit
   failed: for example before a unit ran, or before a unit's second run.

The `coverage` stage reads the coverage report of each unit of this run,
restored or new. Its
rule that a report must count a line applies to the reports of the units of
one stage together, in one `diff-cover` run, `coverage/total-<stage>.json`:
one unit, such as one test file, may cover no counted line.

A signal to a `gate` or `check` stops every unit command that runs, as it
stops the one command of any other stage. A run with the record of opened
files then also stops its unit scopes (see [The recorder](#the-recorder)).

In `gate.json`, a stage with units has `units`: one item for each unit that
`list` named, in the list's order, with `name`, `status` (`pass` or `fail`),
`cache` (`ran` or `reused`, or `null` for a unit that did not start because
the stage ended first, for example after an error), `seconds` (both runs
together, for a unit that ran twice), `saved_seconds` (`null` for a unit that
ran) and `reran`. The list
is empty when the stage failed before it had the names. Every other stage has
`units: null`. The schema does not require `units`, so a `gate.json` from an
older `ci-cd` stays valid. The run log counts each stage's units that ran and
that were reused; see [The run log](#the-run-log).

### The recorder

A stage that sets `"recorder": true` in `units.inputs` takes each unit's
inputs from the **record of opened files**: a program, the **recorder**,
writes one line for each file that a process opens. So a unit's inputs are
every tracked file that its processes opened, in any language: a script, a
data file or a config file, with no list that a person keeps. The deployment
config's `recorder` names the recorder's command line (see
[Fixing findings](#fixing-findings), "Deployment config").

**What a recorder does.** Any program can be a recorder if it does this:

1. It writes JSON Lines to standard output, in the shapes that
   `bpftrace -f json` writes.
2. When it records, it writes one line whose `type` is `attached_probes`.
3. For each file that a process of the user (its last argument) opens, it
   writes `{"type":"value","data":[<cgroup number>,"<absolute path>"]}`. The
   cgroup number is that of the process, as cgroup v2 gives it. The path is
   that of the opened file with every link resolved. For a file that has no
   path, such as a pipe or a socket that a process opens as `/dev/stderr` or
   `/dev/fd/63`, it writes the name that the kernel gives the file, such as
   `pipe:[746062241]` or `anon_inode:[eventfd]`: a lowercase word, a colon
   and text with no `/`. The run skips such an open.
4. When it lost opens, it writes a line whose `type` is `lost_events`.
5. It ends when its standard output closes.

**The script that ships.** `recorder/open-files.bt` is a recorder for
[`bpftrace`](https://github.com/bpftrace/bpftrace) on Linux. It records at the
kernel function `security_file_open`, for the user id that the gate gives,
and prints the cgroup number and the resolved path of each open. Its
comments give the size of its buffer and why. Only root can load it, so the
gate starts it through `sudo` (see "Install on a machine" below).

**When the recorder runs.** A run starts the recorder at most once, directly
before the first unit that must run of a stage that sets `recorder`, in a run
that uses the result cache. A run that reuses every unit starts none, and
neither does a run with no cache: it stores nothing, so it needs no inputs.
Before the recorder, the run starts one user scope that runs `true`
(`canScope()` in `lib/scope.mjs`). Then it starts the recorder's command,
with its own user id as one more word, no shell and no standard input, and
waits up to 30 s for the `attached_probes` line. The recorder ends when the
run ends, also after a signal: the run closes its end of the pipe, and the
recorder's next write fails.

While the run has a recorder, it starts each run of a unit's command in a
systemd user scope of its own, a **unit scope**, named
`ci-cd-<12 hex digits of the run>-<n>`. Every process below the command
stays in the scope, so the scope's cgroup number ties each open to its unit.
The command first writes that number to a pipe of the gate, and then runs as
it would with no scope: with the same environment, working directory and
output. At the end of each stage that started a unit scope, and when a signal
stops the run, the run stops the run's scopes
(`systemctl --user stop 'ci-cd-<run>-*.scope'`), and with them each process
that a unit left running.

**The record.** From the recorder's first line on, the run keeps, for each
cgroup number, the paths of the opens inside the top of the checkout. After
the last unit of the stage has ended, and before the stage stores a pass, the
run settles the record: it makes a new file with a random name in a temporary
directory of its own and reads the record until that file's open arrives, and
then does the same with a second file. A unit's record is the set of paths of
the scope of its last run: for a unit that ran twice, that of the second run.
Its inputs are the tracked files of that set, together with the files of its
inputs file or its V8 coverage when the stage sets one, and they are stored
as for an inputs file (see [Units in the cache](#units-in-the-cache)).

**No record, and an incomplete record.** The run has no record when the
deployment config sets `"recorder": null`, when the user scope that runs
`true` fails (no user systemd, no cgroup v2, no `systemd-run`), and when the
recorder ends, or writes no `attached_probes` line, within 30 s (a missing
`bpftrace`, a missing `sudoers` rule). The record becomes incomplete, from
that point to the end of the run, when the recorder writes a `lost_events`
line, writes a line that is neither an `attached_probes` line nor an open,
ends, or when its output cannot be read or a marker does not arrive within
30 s. An open is a pair of a whole number and either an absolute path with no
`.`, `..` or empty part, or the name of a file that has no path; another pair
is not an open. Then the verdict does not change and the run goes on: each
unit that passes in a stage that sets `recorder` is stored under the key of
the whole tree, so it runs again after any commit, as every test did before
units. The lists of a unit that the stage reused go too. For each such stage
the run prints one line that names the reason, in place of the line that
names each unit. When the stage stored no pass, the line ends in
`no unit is stored`:

```text
ci-cd: stage unit: no record of opened files (the recorder ended before it was recording: sudo: a password is required): each unit is stored under the tree's key, and runs again after any commit
```

A unit whose scope gave no number (the pipe gave nothing, anything other than
one decimal number on one line, or a read error) has no valid inputs, for
that unit alone:
the line of the units with no valid inputs names it with `its scope gave no
number`. If such a run also failed, maybe `systemd-run` itself failed and the
unit's command never ran, so the run does not count: the gate runs the command
once more with no scope and takes that run's verdict, and a rerun of the unit
has no scope either. `gate.json` and the run log do not say whether a run had
a record.
On macOS, and on any machine without a recorder, a stage that sets `recorder`
runs every unit after every commit.

**What the record cannot see.** The record names the files that a process of
the unit's scope opened. It misses:

- A file that a tool uses without opening it. Python, for example, loads a
  current compiled copy from `__pycache__` and only asks for the source's
  time. The repo's unit command handles its own tools, for example by
  compiling the sources first, forced, inside the unit.
- A file that a process outside the unit's scope reads for the unit: a
  browser that loads the app over HTTP from a server, a daemon that an earlier
  step started, a container. A unit that knows such inputs writes them to its
  inputs file, which adds to the record.
- A process that moves itself to another cgroup. No common test tool does.
- A tracked symbolic link: the record names the file at its end, never the
  link. So for a stage that sets `recorder` each tracked link is common (see
  [Units in the cache](#units-in-the-cache)). A link whose target is outside
  the checkout leads to a file that is no input of any unit.
- What `setup` reads, and the sources of a generated file that git ignores.
  Keep them common: out of `discovered` and `ignored`.

What is left is caught by a forced run (`ci gate --force`), which runs every
unit and removes the pass that a failure contradicts, and by a full run with
no cache, for example on `main`.

**Install on a machine.** The recorder runs as root, so each machine needs
root once. These steps install `recorder/open-files.bt` for one user, from a
checkout of `ci-cd`:

1. Install `bpftrace` from the system's packages, and note its path
   (`command -v bpftrace`; below it is `/usr/bin/bpftrace`).
2. Put the script in a directory that only root can write, owned by root:

   ```sh
   sudo install -d -o root -g root -m 0755 /usr/local/lib/ci-cd
   sudo install -o root -g root -m 0644 recorder/open-files.bt /usr/local/lib/ci-cd/open-files.bt
   ```

3. Write a `sudoers` rule that names every word of the recorder's command
   line, with the user's id as the last one, so that `sudo` grants that one
   line and no other script, user id or option. The rule has no `SETENV`, and
   the `sudoers` file must not add `BPFTRACE_*` to `env_keep`: `bpftrace`
   reads its settings from such variables, and `sudo`'s default `env_reset`
   drops the caller's. Check the rule with `visudo` before it is installed:

   ```sh
   RULE=$(mktemp)
   printf '%s ALL=(root) NOPASSWD: /usr/bin/bpftrace -f json /usr/local/lib/ci-cd/open-files.bt %s\n' "$(id -un)" "$(id -u)" >| "$RULE"
   sudo visudo -cf "$RULE" && sudo install -o root -g root -m 0440 "$RULE" /etc/sudoers.d/ci-cd-recorder
   rm -f "$RULE"
   ```

4. Check that the rule grants the command line with no password. It prints
   the command line:

   ```sh
   sudo -k
   sudo -n -l /usr/bin/bpftrace -f json /usr/local/lib/ci-cd/open-files.bt "$(id -u)"
   ```

5. Set the deployment config's `recorder` to the command line of step 4
   after `-l`, with `sudo -n` in front and without the user id, which the gate
   adds. The example under **Deployment config** in
   [Fixing findings](#fixing-findings) sets it.

6. Run `sh tests/recorder-live.sh` with `CI_CD_DEPLOYMENT_CONFIG` set to that
   config. It makes a repo from `tests/fixtures/gate-v2-units-recorder`, runs
   a gate, commits a change to a file that only one unit opens, and runs the
   gate again. It prints `recorder: ok` when the second gate ran that unit
   alone, and else exits 1 with the gate's `no record of opened files` line.

## Commands

```sh
bin/ci validate --config .ci-cd.json
bin/ci list-actions --config .ci-cd.json
bin/ci explain test --config .ci-cd.json
bin/ci run test --config .ci-cd.json --target ci --platform linux/amd64
bin/ci gate --config .ci-cd.json --target local --platform linux/amd64
bin/ci check HEAD --target local --platform linux/amd64
bin/ci vulns --working-directory . --fail-on high
bin/ci stats --since 2026-12-01
bin/ci queue serve --config queue.json
bin/ci queue repro --config queue.json records/<job-id>.json
```

`queue serve` and `queue repro` are the gate queue and the run of a recorded
job; see [Queue](#queue) and [Reproducing a job](#reproducing-a-job).

`gate` is the pre-push gate entry point. It runs the fast subset of the
lifecycle — `lint`, `typecheck`, and `test`, in that order — restricted to the
actions the repo _explicitly declares_ in `.ci-cd.json`. `format` is excluded
(it mutates files; a gate checks) and `build`, `package`, `release`, `deploy`,
and `stack` are excluded (too slow or the wrong stage for pre-push). It keys off
declared actions only, never auto-detected toolchain actions, so a
detected-but-unwired command (for example a `node:npm` `lint` inferred from a
`package.json` with no `lint` script) can never break the gate. A repo that
declares none of `lint`/`typecheck`/`test` gets a single
`ci-cd: no gate actions declared` notice and exit 0; a repo that declares only
`test` gets a test gate; one that declares `lint` and `test` gets both. The gate
runs each declared action in order and stops at the first failure, exiting with
that action's exit code. When the config has a top-level `vulns` block, the
gate then runs `vulns` (see [Vulnerability Scan](#vulnerability-scan)). This is
what the shared pre-push hook invokes, so no action name is hardcoded in the
scaffold.

A `gate` that fails leaves a record of the run, so the process that ran
`git push` can read why without parsing the hook's output. It writes the record
and the log where `check` does (see [Checking One Commit](#checking-one-commit)),
with `"by": "gate"`, for the pushed commit (`PRE_COMMIT_TO_REF`) when a push
runs it (`PRE_COMMIT_REMOTE_BRANCH` is set), else for `HEAD`. A refused push to
`main` is a failure too (see [Promotion](#promotion-the-gate-or-the-check-record)).
A reader takes a record as its push's only when its `started` is not before
the push began: the hook can fail before `gate` writes. `gate` writes nothing:

- when it passes, or is interrupted;
- over a record that `check` wrote (`by` is `check`, or absent). It then
  prints `ci-cd: gate failed; the check record of <commit> stays (ci check wrote it): <path>`;
- when git cannot name the commit or the git common directory (not a git
  checkout, `PRE_COMMIT_TO_REF` unset or unknown, a git timeout). It then
  prints `ci-cd: gate wrote no record: <git's message>`;
- when the record cannot be written (for example a read-only `.git`). It then
  prints `ci-cd: gate wrote no record: <the error>`, and exits with the gate's
  own exit code.

It replaces an older `gate` record of the commit, and a file there that is not
a JSON object. In a git checkout, its steps run as `check`'s do: in their own process
group, with their output piped through `gate` into the log and no stdin. A tool
that colours its output only for a terminal then prints no colour.

`check <commit>` runs the same steps as `gate` on exactly one commit. See
[Checking One Commit](#checking-one-commit).

`gate --force` and `check --force` read no stored pass: every stage runs,
and the run stores each pass again. `CI_CD_FORCE=1` in the environment does
the same for an entry point that passes no option, such as a git hook; any
other value of `CI_CD_FORCE`, also an empty value, is an error. `check`
takes its options before or after `<commit>`: `check --force <commit>` and
`check <commit> --force` are the same. A stage or a unit that fails
against a stored pass is named, and its entry is removed; see
[The result cache](#the-result-cache).

`stats [--since <YYYY-MM-DD>] [--json]` reads the run log of the deployment
config (see [The run log](#the-run-log)) and prints one row for each repo and
entry point. It reads no checkout, so it takes no `--config`, `--target`,
`--platform` or `--working-directory`:

```text
repo  entry point  runs  stages ran  seconds ran  stages reused  seconds saved  units ran  units reused
app   bl              2           9        412.6              4          351.0          3            45
app   hook            1           2         21.4              4          351.0          0             0
```

- `runs`: the records.
- `stages ran` and `seconds ran`: the stages that ran (a stage with
  `seconds`), of every kind, and the sum of their seconds.
- `stages reused`: the stages with `cache: "reused"`. A stage with units
  counts only when every unit was reused.
- `seconds saved`: the sum of the stages' `saved_seconds`. For a stage with
  units, that is the sum over its reused units, so it counts also when some
  of its units ran and its `cache` is `ran`.
- `units ran` and `units reused`: the sums of the records' `units_ran` and
  `units_reused`. A record without the fields counts 0 for both.

The rows are sorted by repo, then by entry point; the seconds are rounded to
tenths. `--since` counts only the runs that finished on or after the start of
that day, in UTC, as `finished` is. `--json` prints the rows as a JSON array
of `{ "repo", "entry_point", "runs", "stages_ran", "seconds_ran",
"stages_reused", "seconds_saved", "units_ran", "units_reused" }`. A line that
is not JSON, not a record by its schema, or a record whose `finished` is no
real time (such as month 19 or February 31) is skipped, and one line on
stderr says how many. In the
text table, a control character in a repo or an entry point, such as a line
break, prints as a `\u` escape, so each row stays one line; `--json` keeps the
value as it is. With no run
log, `stats` prints no row (`[]` with `--json`) and exits 0. If the run log or
one of its files cannot be read, `stats` fails with one line that names the
path and the error. Without
`CI_CD_DEPLOYMENT_CONFIG`, it fails with a message that names the variable.

`vulns` scans the checkout's lockfiles for known vulnerabilities with
osv-scanner and fails on what the branch introduces. It needs no `.ci-cd.json`;
see
[Vulnerability Scan](#vulnerability-scan).

`--working-directory` points at the consumer repo root when invoking `ci-cd`
from another checkout location. Relative config paths, action
`working_directory` values, and artifact paths are resolved from that consumer
root.

The result cache assumes one config per repo: its key does not name the config
file (see [The result cache](#the-result-cache)). So on a tree that the cache
holds, a run must not read another config, with `--config` or with a
`--working-directory` below the repo's top that holds its own `.ci-cd.json`.
Such a run can reuse a pass that a run of the other config stored.

## Checking One Commit

```sh
bin/ci check <commit> [--force] [--target <name>] [--platform <name>] [--working-directory <clone>]
```

`check` runs the gate steps on one commit, outside any git operation. In order:

1. It resolves `<commit>` (any name git accepts, such as `HEAD` or a branch) to
   its 40-character ID.
2. It adds a throwaway worktree, detached at the commit, in a new directory
   under the system temp directory (`TMPDIR`). The worktree directory has the
   same name as the clone's directory.
3. It runs the steps of `gate` there: the `lint`, `typecheck` and `test`
   actions that the commit's own `.ci-cd.json` declares, then `vulns` if the
   commit declares a `vulns` block. On a version 2 file it runs the stages in
   the full mode (see [The gate's two modes](#the-gates-two-modes)). Uncommitted and
   untracked files of the clone are not in the worktree, so they never change
   the result.
4. It writes the check record and the log, then removes the worktree,
   whatever happened. It exits 0 only when every step passed.

The check record is `<git-common-dir>/ci-cd/checks/<commit>.json`, for
example `.git/ci-cd/checks/<commit>.json` in an ordinary clone:

```json
{
  "commit": "<40 hex>",
  "tree": "<40 hex>",
  "by": "check",
  "verdict": "fail",
  "steps": ["lint", "test"],
  "started": "2026-11-10T09:00:00.000Z",
  "finished": "2026-11-10T09:07:00.000Z",
  "exit_code": 1,
  "error": null,
  "vulns": null
}
```

- `by` names the command that wrote the record: `check`, or `gate` (see
  [Commands](#commands)). A record from before `by` has none, and counts as
  `check`.
- `verdict` is `pass` or `fail`. A failed check also writes a record, with
  `fail`.
- `steps` names the steps that started, in order. A check that stops at
  `test` lists `test` last.
- `exit_code` is `null` on a pass, else the exit code of the run: the failed
  step's, or the one ci-cd exits with when it threw.
- `error` is the message of the error that stopped the run when ci-cd threw
  one (an invalid `.ci-cd.json`, a missing tool, a missing `osv-scanner`), else
  `null`. A step that exits non-zero leaves it `null`. When `error` is set,
  `steps` may be empty.
- `vulns` is the `ci-cd-vulns/v1` report of the `vulns` step when it ran (see
  [Vulnerability Scan](#vulnerability-scan)), else `null`. When that step
  threw, the report has `status: "error"`.
- `<commit>.log`, beside the record, holds everything the check printed, up
  to 64 MiB. A longer log keeps its first 64 MiB and ends with the line
  `ci-cd: log truncated at 64 MiB`.
- A check that cannot run fails closed: an invalid or malformed
  `.ci-cd.json`, a missing tool and a step that crashes each exit non-zero
  and write a `fail` record. An unknown commit exits non-zero and writes no
  record.
- An interrupted check (`SIGINT`, `SIGTERM` or `SIGHUP`) removes its worktree
  and writes no record. An older record of the same commit stays. After the
  signal, no further command, stage or rerun starts, also when the stopped
  step exits 0 or leaves a process in the background. An interrupted `gate`
  does the same.

Linked worktrees of a clone share its git common directory, so a check run
from one worktree is found from every other. A check can take minutes: start
it in another terminal, do other work, and read the record and the log when it
is done.

### Promotion: the gate or the check record

The `.ci-cd.json` key `promotion` says how a commit reaches `main`, and so
what `gate` does in the pre-push hook. The hook entry is the same in every
repo.

- `"pre-push-gate"`: `gate` runs the full gate, as it always did.
- `"check-record"`: a push to `refs/heads/main` passes only when the check
  record of the pushed commit (`PRE_COMMIT_TO_REF`) has that `commit`, the
  verdict `pass`, and a `by` that is `check` or absent: only a record that
  `check` wrote promotes. Otherwise `gate` refuses the push with one line that
  names `ci check <commit>`: run it, then push again. A missing or unparsable
  record, a `fail` record, a record of another commit, a record that `gate`
  wrote and an unset `PRE_COMMIT_TO_REF` each refuse. A refusal is a failed
  gate, so `gate` records it: `steps` is empty, `exit_code` is 1 and `error`
  is the refusal line. Every git command of the lookup has a
  10-second timeout, and a timeout refuses. A push to any other branch runs no
  check. Without `PRE_COMMIT_REMOTE_BRANCH`, `gate` was not started by a push
  (a person, or `pre-commit run --hook-stage pre-push --all-files`), so it
  runs the full gate.
- `"queue"`: the queue lands the repo's changes. In a version 1 file, `gate`
  runs the full gate. In a version 2 file, a push runs the fast check (see
  [The gate's two modes](#the-gates-two-modes)).
- No key: the full gate runs, and `gate` prints the warning
  `ci-cd: .ci-cd.json sets no "promotion"; the full gate runs in the hook`.

pre-commit gives a pre-push hook only the first ref of a push, so a push of
several refs at once can carry a commit to `main` past the check.

## Vulnerability Scan

```sh
bin/ci vulns [--working-directory <dir>] [--fail-on critical|high|medium|low] [--base <ref>] [--json <path>] [--ages]
bin/ci vulns --fix [--lockfile <path>] [--working-directory <dir>] [--fail-on critical|high|medium|low] [--base <ref>] [--json <path>]
```

`vulns` scans every lockfile in a checkout, transitive dependencies included
(`package-lock.json`, `pnpm-lock.yaml`, `uv.lock`, `go.mod`, and the rest that
[osv-scanner](https://google.github.io/osv-scanner/) reads), against a locally
cached copy of the OSV database. It runs
`osv-scanner scan source -r --format json [--config <dir>/osv-scanner.toml] <dir>`
with the offline flags below. Recursive scans respect `.gitignore`, so
`node_modules/` lockfiles are skipped.

It works **with or without** a `.ci-cd.json`, so any checkout can be scanned.
When the config has a top-level `vulns` block, `bin/ci gate` runs the scan after
the declared `lint`/`typecheck`/`test` actions; without the block the gate is
unchanged:

```json
{
  "vulns": { "fail_on": "high" }
}
```

**Threshold.** A finding's severity comes from its group's `max_severity` (a
CVSS base score): `critical` is 9.0 and up, `high` 7.0 and up, `medium` 4.0 and
up, `low` above 0. A finding with **no** score counts as `high`, so it fails the
default gate until someone triages it. `new` findings at or above the threshold
fail the scan, one line each (lockfile, package, version, OSV/GHSA/CVE IDs,
severity, fixed versions if known, advisory date). `new` findings below it print
under a "reported, not blocking" heading. The threshold is `--fail-on`, else
`vulns.fail_on` from the config, else `high`.

**Only what the branch introduces blocks.** When there are findings, the scan
also runs on the merge base of `HEAD` and `--base <ref>`, else `origin/HEAD`,
else `origin/main`, unpacked with `git archive` to a temporary directory, with
the branch's `osv-scanner.toml` and the same OSV database. A finding is
`existing` when the base has that lockfile and package and shares an advisory ID
with it; the version does not count, so moving between two versions under one
advisory adds nothing. Anything else is `new`, whether or not a fix exists. An
`existing` finding never blocks, at any severity: it prints in a group of its
own and the summary counts `new` and `existing`. It needs no ignore entry. If the
base cannot be compared (not a git checkout, no base ref, no merge base, a failed
archive or scan), the scan logs why, every finding counts as `new`, and the scan
blocks as if there were no base.

**Accepted findings** live in one `osv-scanner.toml` at the repo root, as
osv-scanner `[[IgnoredVulns]]` entries:

```toml
[[IgnoredVulns]]
id = "GHSA-xxxx-xxxx-xxxx"
ignoreUntil = 2026-12-31
reason = "Dev-only dependency; no fix released yet."
```

The file is passed with `--config`, so it covers every lockfile in the checkout
(an `osv-scanner.toml` found on its own only covers lockfiles in its own
directory). `vulns` refuses an entry without a `reason` or an `ignoreUntil`
(exit 2). Once an entry's `ignoreUntil` passes, osv-scanner stops applying it
and the finding comes back.

**Database cache.** The OSV database lives in
`${XDG_CACHE_HOME:-$HOME/.cache}/ci-cd/osv` (passed to osv-scanner as
`OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY`), with a `last-download` stamp file. When
the last successful download is more than 24 h old, the scan runs with
`--offline-vulnerabilities --download-offline-databases` and refreshes the
stamp; otherwise it runs with `--offline` and makes no network calls (an
ecosystem with no local database yet is downloaded on first sight). If the
refresh fails and a database exists, it warns
`ci-cd: vulns: OSV database is <N>h old (refresh failed)` and scans offline. If
there is no database and the download fails, it warns
`ci-cd: vulns: skipped, no OSV database` and exits 0.

**Tool.** `osv-scanner` 2.x must be on `PATH`. A missing binary is a hard
error, never a silent pass. Install it with
`go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.6.0`, or take a
release binary from https://github.com/google/osv-scanner/releases.

**Machine-readable result.** With `--json <path>`, `vulns` also writes one
JSON result to `<path>` on **every** outcome, errors included; the text output
and exit codes are unchanged. A relative path is resolved from the caller's
current directory, not from `--working-directory`, and its parent directory
must exist (otherwise `vulns` exits 1 before scanning). `bin/ci gate` and
`bin/ci check` carry the same result in their record's `vulns` (see
[Checking One Commit](#checking-one-commit)). There, `fix_state` appears only on
findings whose fix state can decide the gate (see
[Fixing findings](#fixing-findings)).

```json
{
  "schema": "ci-cd-vulns/v1",
  "status": "findings",
  "fail_on": "high",
  "scanned_at": "2026-10-02T06:00:00.000Z",
  "db_refreshed": false,
  "db_age_hours": 3,
  "base": {
    "ref": "origin/HEAD",
    "commit": "5fbe7b0c1a2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f",
    "compared": true,
    "reason": null
  },
  "findings": [
    {
      "lockfile": "sub/package-lock.json",
      "package": "lodash",
      "version": "4.17.15",
      "ecosystem": "npm",
      "ids": ["GHSA-35jh-r3h4-6jhm", "CVE-2021-23337"],
      "max_severity": "8.1",
      "severity": "high",
      "status": "new",
      "at_fail_on": true,
      "blocking": true,
      "fixed": ["4.17.21"],
      "advisory_published": "2021-02-15T13:15:00Z"
    }
  ],
  "error": null
}
```

| `status`       | Meaning                                                                                                               | Exit |
| -------------- | --------------------------------------------------------------------------------------------------------------------- | ---- |
| `clean`        | No finding at or above the threshold (`findings` may list non-blocking ones)                                          | 0    |
| `findings`     | At least one finding at or above the threshold, `new` or `existing`; exit 1 only when one is `blocking`               | 0/1  |
| `no-lockfiles` | osv-scanner found nothing to scan                                                                                     | 0    |
| `skipped`      | No OSV database and the download failed; `error` says so                                                              | 0    |
| `error`        | osv-scanner missing, wrong version or failed; unparsable output; bad config or ignore file; `error` holds the message | 1/2  |

`fail_on` is the effective threshold (`null` if the run failed before settling
it). `db_refreshed` is `true` when this scan refreshed the OSV database.
`db_age_hours` is the age in whole hours of the database the scan used (`0`
right after a refresh, the stamp's age otherwise, as the "refresh failed"
warning reports it), or `null` when no database was used; a `clean` result
from a days-old database shows here. `base` says what the scan compared with:
`ref`, the merge-base `commit`, `compared`, and `reason` when `compared` is
`false` (`no findings to compare` when the branch had none, so no base was
scanned). Each finding carries the lockfile (relative to the working directory),
package, version, osv-scanner's `ecosystem`, the IDs the text output shows,
`max_severity` (the CVSS score string, or `null`), `severity` (the level above),
`status` (`new` or `existing`), `at_fail_on` (at or above the threshold),
`blocking` (`new` and at or above the threshold, or `overdue`, below),
`fixed` (known fixed versions) and `advisory_published` (the earliest OSV
`published` date of its advisories, or `null`). Non-blocking findings are
included with `blocking: false`.

For consumers: the exit code comes from `blocking` alone, so a scan of the base
branch itself exits 0 with `status: "findings"` when it has findings at or above
the threshold. `status` is relative to `fail_on`, which a repo's
`vulns.fail_on` can change, so a caller that needs one policy across repos
passes `--fail-on` or applies its own threshold to `findings[].severity`. Only
`clean` and `no-lockfiles` mean a scan ran and passed; `skipped` exits 0 but
scanned nothing.

Exit codes:

| Exit | Meaning                                                                            |
| ---- | ---------------------------------------------------------------------------------- |
| 0    | No `new` finding at or above the threshold; no lockfiles; or no database (skipped) |
| 1    | `new` findings at or above the threshold; osv-scanner missing or failed            |
| 2    | An `[[IgnoredVulns]]` entry is missing `reason` or `ignoreUntil`                   |

### Fixing findings

`--ages` says what can be done about each finding, and `--fix` does the part
that needs nobody. Both read the deployment config. Without either flag no
registry is called.

**Deployment config.** ci-cd holds no release age and no default. A deployment
names its own JSON file with `CI_CD_DEPLOYMENT_CONFIG`
(schema: `schema/ci-cd-deployment.schema.json`):

```json
{
  "release_age": { "file": "policy.json", "key": "releaseAge" },
  "gate_on_aged_fix": ["Go"],
  "cache": { "location": "../.cache/ci-cd", "keep_days": 30, "run_log": "../.cache/ci-cd/runs" },
  "recorder": { "command": ["sudo", "-n", "/usr/bin/bpftrace", "-f", "json", "/usr/local/lib/ci-cd/open-files.bt"] }
}
```

`release_age.file` is relative to this config and `key` is a top-level key of
that JSON file, so the age can stay in a file the deployment already keeps. Its
value must read `<n> days`, for example `"7 days"`; anything else is an error.
`gate_on_aged_fix` lists OSV ecosystems the gate holds to the age (below).

`cache` is required, and each of its three keys must be set:

- `location`: the directory that holds the gate's stored passes.
- `keep_days`: a whole number above 0. A stored pass that no run used for
  this many days is removed.
- `run_log`: the directory that holds the records of the gate's runs (see
  [The run log](#the-run-log)).

A relative path starts at this config's directory. A config with no `cache`
block, a missing key, an empty path, a bad `keep_days` or a key that the schema
does not name is an error that names the file and the key: `gate` and `check`
stop before any stage. How the gate uses the cache is described in
[The result cache](#the-result-cache).

`recorder` is required too. It names the program that records the files that
each unit of the gate opens. Its value is one of these:

- `null`: the deployment has no recorder.
- An object with exactly one key, `command`: the recorder's command line, a
  list of at least one word, each a string that is not empty. The gate runs it
  with no shell, and adds its own user id as a decimal number as the last word.

A config with no `recorder` key, with a value of another shape, with no or an
empty `command`, with a word that is not a string or is empty, or with another
key beside `command` is an error that names the file and `recorder`. The key is
required so that a config that forgets it does not run with no record.

`--ages` and `--fix` fail without a config. `bin/ci gate` without one behaves as
described above, so a contributor with no deployment is not stopped.

**`--ages`** adds `release_age_days` and `fix_state` to each finding, in the
text output and the JSON. The fix considered is the lowest `fixed` version above
the installed one, and its date comes from the registry: npm's
`time[<version>]`, PyPI's `upload_time_iso_8601` or the Go proxy's `.info`
`Time`.

| `fix_state` | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `ready`     | A fix at least the age old                                                             |
| `young`     | A fix under the age                                                                    |
| `watching`  | No fix, and the advisory is under the age                                              |
| `decide`    | No fix, and the advisory is past the age                                               |
| `no-age`    | The lockfile's own age setting is missing or differs from the deployment's             |
| `unknown`   | The registry could not be asked, or the advisory has no date                           |
| `overdue`   | `ready` at or above the threshold, in a `gate_on_aged_fix` ecosystem; it blocks a scan |

The lockfile's own setting is only checked against the age, never used as it:
`npm config get min-release-age` (days), `pnpm config get minimumReleaseAge`
(minutes), both run in the lockfile's directory, or `exclude-newer` in the
nearest `uv.toml` up to the checkout, which must read `<n> days`. A lockfile with
no such setting, such as `yarn.lock`, is `no-age`. `go.mod` is never `no-age`,
because the `go` tool has no release age.

**Gate.** In a `gate_on_aged_fix` ecosystem, a finding at or above the threshold
with a fix at least the age old is `overdue` and blocks, `new` or `existing`. It
is the only case in which an `existing` finding blocks. No fix, a younger fix or
a failed lookup does not block one. A branch that removes a finding the base has
passes, so two branches that each fix one overdue finding do not hold each other
red; what a branch adds still blocks. The gate calls a registry only for such an
ecosystem with `existing` findings at or above the threshold, and never without a
deployment config. `blocking` in the JSON covers `overdue`, so `--ages` exits 1
on one too; a plain `bin/ci vulns` calls no registry and does not know of it.

**`--fix`** upgrades each `ready` finding at or above the threshold, one package
at a time, in the lockfile's directory:

| Lockfile            | Command                                       |
| ------------------- | --------------------------------------------- |
| `uv.lock`           | `uv lock --upgrade-package <pkg>`             |
| `pnpm-lock.yaml`    | `pnpm update <pkg> --lockfile-only --no-save` |
| `package-lock.json` | `npm update <pkg> --package-lock-only`        |

It changes lockfiles only, never a manifest, and never refreshes a whole lock.
The manager's own age setting still applies, so nothing younger gets through.
Every other finding is left alone, `overdue` ones included. `--lockfile <path>`,
relative to the working directory, limits the upgrades and the list to one
lockfile. Then it re-scans and lists each package:

```text
ci-cd: vulns: fixed <pkg> <old> → <new> (<lockfile>)
ci-cd: vulns: waiting <pkg> <fix_state>
ci-cd: vulns: failed <pkg>
ci-cd: vulns: <pkg> pinned in <manifest>
```

`pinned` means the manifest names the package and the upgrade left it at its
version. `failed` means the command failed or the finding is still there, for
example a transitive package held by its parent's range.

`--fix` exits 1 on `failed` or `pinned` and 0 otherwise, whatever the re-scan
would exit: an `existing` finding never fails a scan. `young`, `watching`,
`decide`, `no-age` and `unknown` findings do not fail it, and with nothing `ready`
it exits 0 and changes nothing.

`--fix --json <path>` writes the re-scan's report, with `fix_state` on its
findings, plus a `fixes` array of
`{ outcome, package, lockfile, from, to, manifest, fix_state }`, each with the
fields its `outcome` (`fixed`, `waiting`, `failed` or `pinned`) has.

## Toolchain Profiles

Toolchain profiles are configuration-driven defaults for common language
stacks. They keep command details out of application repos while still making
the selected commands inspectable with `bin/ci explain <action>`.

```json
{
  "version": 1,
  "project": {
    "name": "python-service"
  },
  "languages": ["python"],
  "use_toolchains": ["python:uv-ruff-pytest"],
  "targets": {
    "ci": {}
  },
  "actions": {}
}
```

Repos can define their own profile instead of using the built-in default:

```json
{
  "toolchains": {
    "python:team-standard": {
      "detect": {
        "files": ["pyproject.toml"]
      },
      "actions": {
        "lint": {
          "commands": ["uv run ruff check ."]
        },
        "test": {
          "commands": ["uv run pytest"]
        }
      }
    }
  },
  "use_toolchains": ["python:team-standard"]
}
```

If a selected default tool is unavailable, the runner fails. It does not
install tools implicitly or skip the action silently. The error names the
selected profile, the command it planned to run, and the available fixes:
install the default tool, add it to the project toolchain, select another
profile, or override the action in `.ci-cd.json`.

## Language Helpers

Language helpers are optional command builders. They never inspect the repo and
decide what to run by themselves; the consumer config must request each helper
step.

Node and TypeScript helpers run configured `npm`, `pnpm`, `yarn`, or `bun`
scripts:

```json
{
  "actions": {
    "lint": {
      "required_tools": ["pnpm"],
      "helpers": {
        "node": [{ "manager": "pnpm", "script": "lint" }]
      }
    }
  }
}
```

Python helpers run configured `uv`, `pip`, `ruff`, `mypy`, `pytest`, `python`,
or `python3` commands:

```json
{
  "actions": {
    "test": {
      "required_tools": ["pytest"],
      "helpers": {
        "python": [{ "tool": "pytest", "args": ["-q"] }]
      }
    }
  }
}
```

Go helpers run configured `go`, `gofmt`, `go vet`, or `staticcheck` commands:

```json
{
  "actions": {
    "test": {
      "required_tools": ["go"],
      "helpers": {
        "go": [{ "tool": "go", "args": ["test", "./..."] }]
      }
    }
  }
}
```

## Artifacts

Actions can declare artifact paths. After all action commands succeed, the
runner copies each artifact into `CI_ARTIFACTS_DIR`. Missing artifacts fail the
run unless the artifact is declared as optional:

```json
{
  "actions": {
    "test": {
      "commands": ["npm test -- --coverage"],
      "artifacts": [{ "path": "coverage/lcov.info", "optional": true }]
    }
  }
}
```

## Deploy And Stack

Deploy and stack actions are config-driven and target-scoped. The core runner
does not know how an application deploys; it validates the target and runs the
commands declared by the consumer repo.

```json
{
  "targets": {
    "local": {},
    "staging": {},
    "production": {}
  },
  "actions": {
    "deploy": {
      "target_required": true,
      "required_env": ["DEPLOY_TOKEN"],
      "commands": ["./scripts/deploy.sh \"$CI_TARGET\""]
    }
  }
}
```

Use dry-run commands in local and staging targets when introducing deployment
automation. Production safety checks belong in the consumer repo's configured
commands and environment requirements.

## Release

`release` is a standard action for tag-triggered release publishing. Consumer
repos still declare how to build or package their release artifacts, while the
runner owns the repeated hardening steps: stage artifacts, generate a CycloneDX
JSON SBOM with `syft`, sign assets with keyless Sigstore, and upload the full
asset set to the release.

Example config:

```json
{
  "version": 1,
  "project": {
    "name": "example-service"
  },
  "actions": {
    "release": {
      "commands": ["mkdir -p dist && tar -czf dist/example-service.tar.gz README.md"],
      "artifacts": [{ "path": "dist/example-service.tar.gz" }],
      "sbom_source": "."
    }
  }
}
```

The release action requires these tools on `PATH`:

- `syft`
- `cosign`
- `gh`

The caller must provide this generic environment:

- `CI_EVENT=tag`
- `CI_REF`, such as `refs/tags/v1.2.3`
- `CI_REF_NAME`, such as `v1.2.3`
- `CI_TAG`, such as `v1.2.3`
- `CI_COMMIT_SHA`
- `CI_ARTIFACTS_DIR`
- `CI_OIDC_TOKEN`, mapped by the shim when OIDC permissions are available

Set `CI_RELEASE_DRY_RUN=true` to print the `syft`, `cosign`, and `gh release
upload` commands without running them. This is useful for validating command
planning in a repo before cutting its first tag.

On a successful tag release, the runner:

1. Runs `actions.release.commands[]` in the configured working directory.
2. Copies `actions.release.artifacts[]` into `CI_ARTIFACTS_DIR`.
3. Runs `syft <sbom_source> -o cyclonedx-json=<project>-sbom.cdx.json`.
4. Runs `cosign sign-blob --yes` for every staged artifact and the SBOM.
5. Writes `<asset>.sig` and `<asset>.pem` beside each signed asset.
6. Runs `gh release upload "$CI_TAG" --clobber ...` for artifacts, SBOM,
   signatures, and certificates.

The runner uploads to an existing GitHub Release; it does not create one. A tag
push alone does not create a Release, and `gh release upload` will not create
one, so the shim must ensure the Release exists for `$CI_TAG` before invoking
the runner. The GitHub Actions example in
`examples/runners/github-actions/release.yml` does this with an idempotent
`gh release view ... || gh release create ...` step. The shim must also
authenticate `gh` (for example `GH_TOKEN: ${{ github.token }}`); the token is
not ambient on GitHub Actions.

The runner fails before release publishing when it is not invoked for
`CI_EVENT=tag`, when `CI_REF` does not match `refs/tags/$CI_TAG`, when
`CI_OIDC_TOKEN` is unavailable, when required tools are missing, when no release
artifacts are declared, or when a declared artifact path is missing.

Verification uses the certificate identity from the tag workflow. For a GitHub
Actions shim in `example-org/app` using `.github/workflows/release.yml`
and tag `v1.2.3`, the expected identity is:

```text
https://github.com/example-org/app/.github/workflows/release.yml@refs/tags/v1.2.3
```

Consumers can verify an artifact with:

```sh
cosign verify-blob dist/example-service.tar.gz \
  --signature dist/example-service.tar.gz.sig \
  --certificate dist/example-service.tar.gz.pem \
  --certificate-identity "https://github.com/example-org/app/.github/workflows/release.yml@refs/tags/v1.2.3" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"
```

Verify the SBOM the same way by replacing the asset, signature, and certificate
paths with `<project>-sbom.cdx.json`, `<project>-sbom.cdx.json.sig`, and
`<project>-sbom.cdx.json.pem`.

## Thin Wrappers

Application repos can keep familiar local entrypoints, but those entrypoints
should delegate to `ci-cd`.

Example `package.json`:

```json
{
  "scripts": {
    "format": ".ci-cd/bin/ci run format",
    "lint": ".ci-cd/bin/ci run lint",
    "test": ".ci-cd/bin/ci run test",
    "build": ".ci-cd/bin/ci run build",
    "deploy:staging": ".ci-cd/bin/ci run deploy --target staging"
  }
}
```

Example `Makefile`:

```makefile
include .ci-cd/ci.mk
```

The wrapper should stay ergonomic; the workflow logic should live in `ci-cd`
and `.ci-cd.json`.

## CI Runner Shims

Hosted CI systems should only:

1. Check out the consumer repo.
2. Fetch or restore a pinned version of `ci-cd`.
3. Map provider-specific metadata into generic environment variables.
4. Invoke `bin/ci`.

Generic environment variables include:

- `CI_EVENT`
- `CI_BRANCH`
- `CI_REF`
- `CI_REF_NAME`
- `CI_TAG`
- `CI_COMMIT_SHA`
- `CI_PR_TITLE`
- `CI_ARTIFACTS_DIR`
- `CI_RELEASE_NAME`
- `CI_RELEASE_DRY_RUN`
- `CI_OIDC_TOKEN`
- `CI_TARGET`
- `CI_PLATFORM`

Core runner code should not require provider-specific variables such as
`GITHUB_*` or `GITLAB_*`. Those belong in example shims or repo-local CI files.

## Environment Contract

These variables are the generic contract between callers and configured
actions. Callers such as local shells, CI shims, agents, and orchestration tools
can provide them without the core runner knowing which system invoked it.

- `CI_ACTION`: the lifecycle action currently running, such as `format`,
  `lint`, `test`, `build`, `release`, `deploy`, or `stack`.
- `CI_TARGET`: the execution or deployment target, such as `local`, `ci`,
  `staging`, or `production`. Actions that affect an environment should require
  an explicit target.
- `CI_PLATFORM`: the runtime or build platform, such as `linux/amd64` or
  `linux/arm64`. Build, package, deploy, and stack actions can use this for
  architecture-specific behavior.
- `CI_EVENT`: the reason the runner was invoked, such as `local`, `push`,
  `pull_request`, `tag`, `schedule`, or `manual`. CI shims map provider-specific
  event names into this generic value.
- `CI_BRANCH`: the source branch or ref name being processed. Useful for branch
  policy checks, preview deployment naming, cache keys, and release gating.
- `CI_REF`: the full ref being processed, such as `refs/heads/main` or
  `refs/tags/v1.2.3`.
- `CI_REF_NAME`: the short ref name being processed, such as `main` or
  `v1.2.3`.
- `CI_TAG`: the tag name for release workflows. The release action requires
  this to match `CI_REF=refs/tags/$CI_TAG`.
- `CI_COMMIT_SHA`: the commit being built, tested, packaged, or deployed. Used
  for traceability, artifact names, image tags, release metadata, and deployment
  audit records.
- `CI_PR_TITLE`: the pull request title when the event has one. Useful for
  commit-message or release-note policy checks.
- `CI_RELEASE_NAME`: optional display name for release workflows. Defaults to
  `CI_TAG` when present.
- `CI_RELEASE_DRY_RUN`: when `true`, release workflows print the planned
  `syft`, `cosign`, and `gh release upload` commands without executing them.
- `CI_OIDC_TOKEN`: a caller-provided signal that keyless signing can request an
  OIDC token. CI shims should map this from their provider's OIDC environment
  after enabling identity-token permissions.
- `CI_ARTIFACTS_DIR`: a directory where actions can write output artifacts such
  as coverage reports, build bundles, logs, SBOMs, diagnostics, and deployment
  records. CI shims can map this directory to the provider's artifact upload
  mechanism.
- `CI_STATUS`: the current action result. Usually `success` or `failure`.
- `CI_FAILED_STEP`: the name or index of the command that failed. Set only
  after a failure.
- `CI_EXIT_CODE`: the exit code from the failed command. Set only after a
  failure.

## Queue

```sh
bin/ci queue serve --config <path> [--once]
bin/ci queue repro --config <path> [--vm] <record>
```

`queue repro` runs a recorded job again; see
[Reproducing a job](#reproducing-a-job).

`queue serve` starts the gate queue: a service that tests each change on its
merge result before it lands. At each poll it audits each repo's `main` and
sends an `audit` request for each new commit that no record covers (see
[Audit](#audit)). Then it reads the queue requests, rejects the invalid ones,
and runs each complete request as a job. A landing job that passes moves each
repo's `main` to its candidate (see [Landing](#landing)).
Without `--once` it polls every `poll_seconds` until `SIGINT` or `SIGTERM`.
With `--once` it runs one poll, waits for the jobs it started, and exits 0. On
`SIGINT` or `SIGTERM` it stops polling, destroys the VMs of the running jobs and
exits 0. A job that the stop ends writes no record, so its refs stay and the
next start runs it again.

### Queue requests

A queue request is one ref, `refs/queue/<job-id>`, in each repo of its set,
with the same job ID in every repo. The job ID is a
[ULID](https://github.com/ulid/spec) in upper case, so job IDs sort by time.
Each ref points to an annotated tag. The tag's target is the commit to test,
and its message is the request as JSON, the same in every repo:

```json
{ "kind": "test-only", "repos": ["ci-cd", "shared-config"] }
```

`kind` is `test-only`, `landing`, `audit` or `repro`, and `repos` names the
repos of the set by their names in the queue config, in the order the job runs
them. A `test-only` job tests the candidates, and a `landing` job also lands
them. An `audit` job tests a commit that `main` already contains, as it is, and
lands nothing; the queue's audit sends these requests, and a client may too. A
`repro` request also holds `reproduces`, the job ID of a recorded job, and only
a `repro` request holds it. A `repro` job runs that job again on a new VM and
lands nothing; `queue repro --vm` sends these requests (see
[Reproducing a job](#reproducing-a-job)).
[`schema/ci-cd-queue-request.schema.json`](schema/ci-cd-queue-request.schema.json)
checks the message. A client pushes its branches, then pushes the tag to each
repo of the set:

```sh
git tag -a -m '{"kind":"test-only","repos":["ci-cd","shared-config"]}' request <commit>
git push origin refs/tags/request:refs/queue/01JF0000000000000000000001
```

A default `git fetch` does not fetch `refs/queue/*`, and GitHub lists those
refs as neither a branch nor a tag. To cancel a request that has not started,
delete its refs.

1. At start the queue makes a bare clone of each repo in
   `<work_dir>/repos/<name>.git`.
2. At each poll it runs `git ls-remote <url> 'refs/queue/*'` for each repo, and
   fetches each new ref into the bare clone to read it.
3. It deletes a ref whose ID is not a ULID, and writes no record for it: the ID
   names the record file.
4. It rejects a request when a ref is not an annotated tag, when the message is
   not JSON or fails the schema, when `repos` names a repo that is not in the
   config or does not name the repo the ref is in, or when two copies of the
   request differ.
5. It holds a request until it has seen the ref in every repo of `repos`. It
   rejects a request that is still not complete `request_timeout_minutes` after
   the queue first saw it, and the record names the missing repos. The queue
   keeps that time in memory, so a restart starts the clock again.
6. A rejection writes a record with verdict `rejected`, whose `error` names the
   reason, publishes it and deletes the request's refs.
7. A job ID that has a record is finished. If its refs are still there, the
   queue only deletes them again.

### Candidates and the job run

Complete requests start as jobs in job-ID order, one per free VM of the
provider; the others wait for a later poll. Only one landing job runs at a
time: a later landing job waits for it, and test-only, audit and repro jobs run
beside it.

**The candidate.** For each repo of the job, the queue fetches `main` into the
repo's bare clone. For an `audit` job, the candidate is the requested commit.
Otherwise, if `main` already contains the requested commit, the candidate is
`main` itself, and landing it pushes nothing. If `main` is an ancestor of the
requested commit, the candidate is that commit, and landing it is a fast
forward. Otherwise the queue
makes a merge commit without a worktree: `git merge-tree --write-tree` gives
the tree (git 2.38 or later), and `git commit-tree` makes a commit whose
parents are `main` and the requested commit, as `ci-cd queue
<queue@ci-cd.invalid>`. The queue keeps the candidate as
`refs/candidates/<job-id>` in the bare clone. A merge conflict ends the job with
verdict `fail` and `error` naming the repo and the files, and no VM starts. If
git fails, for example when the fetch fails, the job keeps its refs, and the
next poll tries again.

**Reuse.** The reuse key is the job image plus the sorted list of (repo,
candidate tree). If a record in `records_dir` has verdict `pass` and the same
key, the job starts no VM: its record copies the earlier record's `gate.json`s
and names the oldest such job in `reused_from`.

**A repro job.** A `repro` job builds no candidate and reuses no pass. The
queue reads the record of the job that `reproduces` names from `records_dir`.
Its candidates are that record's repos, and its image is that record's
`image`, not `job.image`. In each repo's bare clone,
`refs/candidates/<reproduced job>` must still name the recorded candidate, with
the recorded `tree`; the queue copies it to `refs/candidates/<job-id>`. The job
ends with verdict `error`, and `error` says which, when the record is missing,
is not JSON or is not a queue record, when its `job` is not the reproduced job,
when it ran no gate, when the request's repos or commits are not the record's,
or when a candidate ref is gone, names another commit or has another tree. A
`repro` job lands nothing, even when the reproduced job was a landing.

**The run.** One VM runs the whole job:

1. The queue asks the provider for a VM of `job.size`.
2. For each repo, it streams `git bundle create - refs/candidates/<job-id> main <base>`
   into `cat > /work/<repo>.bundle` on the VM, then runs
   `git clone -q /work/<repo>.bundle /work/<repo> && git -C /work/<repo> checkout -q <candidate> && git -C /work/<repo> update-ref refs/remotes/origin/main <base>`.
   The bundle carries `main`'s whole history, which the gate's base lookup
   needs, and the `base`, which a rewritten `main` may no longer contain. The
   VM needs no access to the forge. The clone's `origin/main` is
   the repo's `base`, the `main` the candidate was built on; for a `repro` job,
   the recorded `base`, so the coverage stage measures the same changed lines. All the candidates sit side
   by side under `/work`, so one repo's tests can reach another repo of the set
   by a relative path. The machine image provides `/work`.
3. For each repo, in `repos` order, it runs the gate in the job image
   `<image>`: `job.image`, or for a `repro` job the reproduced record's
   `image`. The output goes to `<artifacts_dir>/<job-id>/<repo>.log`:

   ```sh
   docker run --rm --network host -v /var/run/docker.sock:/var/run/docker.sock -v /work:/work -v /artifacts:/artifacts -w /work/<repo> -e CI_ARTIFACTS_DIR=/artifacts/<repo> <image> ci gate --mode full
   ```

4. It collects `/artifacts` into `<artifacts_dir>/<job-id>`, and destroys the
   VM. Each repo's `gate.json` is then at
   `<artifacts_dir>/<job-id>/<repo>/gate/gate.json`.

A job that runs past `job.timeout_minutes` loses its VM and gets verdict
`error`. The limit runs from the job's wait for a free VM slot, so a job that
gets no VM within it also gets verdict `error`. So does a job whose VM the
provider cannot make, or whose bundle or clone fails on the VM.

### The record

The queue writes one record per job, `<records_dir>/<job-id>.json`, checked by
[`schema/ci-cd-queue-record.schema.json`](schema/ci-cd-queue-record.schema.json).
It writes the record once, when the job ends, to a temporary file that it then
renames, so a reader never sees half a record. The queue never deletes a
record. Every property is always present, `null` when it does not apply:

```json
{
  "schema": "ci-cd-queue-record/v1",
  "job": "<ulid>",
  "kind": "test-only",
  "verdict": "pass",
  "error": null,
  "started": "2026-12-08T09:00:00.000Z",
  "finished": "2026-12-08T09:06:00.000Z",
  "image": "registry.example/ci-job@sha256:<64 hex>",
  "reused_from": null,
  "reproduces": null,
  "repos": [
    {
      "name": "ci-cd",
      "requested": "<40 hex>",
      "base": "<40 hex>",
      "candidate": "<40 hex>",
      "tree": "<40 hex>",
      "gate": {}
    }
  ],
  "landing": null,
  "artifacts": "<artifacts_dir>/<job-id>"
}
```

- `verdict` is `pass` when every repo's `gate.json` says `pass`. It is `fail`
  when one says `fail`, or on a merge conflict. It is `error` when the run could
  not finish: a provider error, a timeout, or a `gate.json` that is missing or
  fails [`schema/ci-cd-gate.schema.json`](schema/ci-cd-gate.schema.json), even
  when another repo's gate failed. It is `rejected` for an invalid request.
- `error` says why the job did not pass when no gate says why: the conflict,
  the run error or the reason of a rejection. A rejected record lists the repos
  where the queue saw the request, with only `requested` set.
- `gate` is the repo's whole `gate.json` (see
  [Reports and the gate result](#reports-and-the-gate-result)).
- `reproduces` is the job ID that a `repro` job ran again, and `null` for every
  other kind.
- `landing` is `null` for a test-only, audit or repro job and for a landing job that
  landed nothing. Otherwise it is
  `{ "state": "landed" | "partial", "steps": [...] }`, with the steps of the
  landing journal (see [Landing](#landing)). A step's `state` is `pending`,
  `pushed` or `refused`. `landed`: every step that the job needed is pushed;
  a record with a `refused` step and `landed` state rolled forward. `partial`:
  a lease refused a push after a step was pushed, and the job's test again did
  not pass. Its verdict (`fail` or `error`) is that test's, and the pushed steps
  stay on `main`.

### Landing

A landing job that passes, or that reuses a passing record, lands its
candidates. A landing that ends gets the job's record; then the queue deletes
the job's refs.

1. Before the first push, the queue writes the landing journal,
   `<work_dir>/journal/<job-id>.json`: the job's record so far, and one step per
   repo whose candidate is not its `main`, in `repos` order,
   `{ "repo", "old_main", "new", "state": "pending" }`. `old_main` is the `main`
   the job tested, and `new` is the candidate. A landing with no step lands at
   once, with `landing.steps` empty. The queue rewrites the journal after each
   step, to a temporary file that it then renames.
2. For each pending step, the queue checks with `git ls-remote` whether the
   remote `main` already is `new`; if it is, the step is `pushed`. Otherwise it
   runs:

   ```sh
   git push --porcelain --force-with-lease=refs/heads/main:<old_main> <url> <new>:refs/heads/main
   ```

3. A refused lease is a porcelain `!` line for `refs/heads/main` whose summary
   says `stale info`: `main` moved since the job tested it. Any other failure is
   transient, for example a network error or a remote hook that refuses the
   push. The queue tries a transient failure again, up to `push.attempts` times,
   `push.backoff_seconds` apart. If every attempt fails, the journal stays as it
   is, and the next poll goes on from it.
4. If a lease is refused, before or after an earlier step was pushed, the
   queue rolls the landing forward. It sets the step's `state` to `refused`,
   drops the pending steps after it, rewrites the journal, and keeps the job's
   refs. The journal now waits for the job's test again. The queue logs
   `job <id>: <repo>: the lease refused the push: main moved since the job tested it; the queue tests the job again on the new main before any other landing`.
5. At the next poll, the queue tests the job again: it builds the candidates of
   every repo of the job on the new `main`, one job at a time, and runs the job.
   A repo that landed already has `main` as its candidate. The job keeps its ID
   and its refs.
   - If the test passes, or reuses a pass, the queue writes a new journal: the
     old journal's steps, then one pending step for each repo whose candidate is
     not its `main`. It lands that journal as in items 2 and 3.
   - Any other end (a merge conflict, `fail` or `error`) writes the record of
     that test. If a step was pushed, `landing` is
     `{ "state": "partial", "steps": [...] }` with the journal's steps;
     otherwise `landing` is `null`, because nothing landed. Nothing is
     reverted.
6. When every step is pushed, the record's `landing.state` is `landed`.

A landing that ends writes the job's record, then removes the journal, then
deletes the job's refs. A lease refused again during a roll-forward starts
another test; there is no limit.

At each poll, and so at each start, the queue reads every journal before it
starts any new landing. A journal whose job has no record holds the landing
slot: no other landing job starts while one exists, and test-only, audit and
repro jobs run beside it. The queue goes on from the first such journal: it tests
the job again if the journal waits for that, and otherwise pushes its first
pending step. A queue that stops during the test keeps the journal, and the
next start tests the job again.

### Audit

A commit can reach `main` without the queue: a push with `--no-verify`, an
override, or a push of several refs that the hook does not see. Such a commit
has no record. At each poll, after it goes on from the landing journals and
before it reads the requests, the queue audits each repo's `main`. The file
`<work_dir>/audit/<repo>.json`, `{ "main": "<commit>" }`, holds the `main` that
the audit last listed.

1. The queue fetches `main` into the repo's bare clone.
2. If the repo has no audit file, the queue writes the fetched `main` to it,
   logs `audit: <repo>: starts at <commit>`, and queues nothing. So the first
   start never audits the history from before the queue.
3. If the file holds the fetched `main`, nothing reached `main`.
4. Otherwise the queue lists `git rev-list --reverse <last>..<main>`. If the
   clone no longer has `<last>`, because `main` was rewritten, the queue logs
   `audit: <repo>: cannot read <last>; the audit starts again at <main>` and
   writes the fetched `main`.
5. A listed commit is covered when a landing brought it in: it is in
   `git rev-list <old_main>..<new>` of a landing step of that repo, in a landing
   journal or a record. A journal counts, so a landing that has not ended is
   covered. A commit is also covered when a record with verdict `pass` or `fail`
   names it as that repo's `candidate`. A `rejected` or `error` record tested
   nothing, and covers nothing.
6. For each commit that is not covered, oldest first, the queue sends an
   `audit` request for that repo: an annotated tag on the commit, pushed to
   `refs/queue/<new job ID>`. It logs
   `audit: <repo> <commit> has no record; queued job <job-id>`. From there, the
   job runs as any request does, and its record is the list entry of the commit.
7. When every request of the repo is pushed, the queue writes the fetched
   `main` to the file. If a push fails, the queue keeps the file, and the next
   poll lists the same commits again. A commit whose request was already pushed
   then gets a second request, and the second job reuses the first one's pass.

A git failure in one repo logs a line that ends `; the next poll tries again`,
and the audit goes on to the next repo. An audit job that ends with verdict
`error` is not queued again: its commit is under the audit file's `main`.

### Publishing

Before it writes a record, the queue writes an empty marker file,
`<records_dir>/<job-id>.unpublished`, so a queue that stops in between still
publishes the record. Then it runs `publish_command` with the record's path
added as the last argument. The queue knows nothing about what
the command does. On exit 0 it removes the marker. At each poll it runs the
command again for every marker, until the command exits 0, so the command must
give the same result when it runs twice on the same record. After the record is
written, the queue deletes the job's refs; if a delete fails, the next poll
tries again.

### Retention

At each poll, after it publishes the records that wait for it, the queue lists
`artifacts_dir`. For each entry whose name is a job ID and whose job has a
record, it removes `<artifacts_dir>/<job-id>` once
`artifacts_retention_days.pass` days (verdict `pass`) or
`artifacts_retention_days.fail` days (any other verdict) have passed since the
record's `finished`. It logs
`job <id>: removed its artifacts, <n> days after the job finished`. The queue
never removes a record, and the record keeps its `artifacts` path. A directory
whose job has no record belongs to a job that runs or will run again, and
stays. An entry whose name is not a job ID stays.

### Reproducing a job

```sh
bin/ci queue repro --config <path> [--vm] <record>
```

`queue repro` runs a recorded job again on the machine where it runs, with the
record's image, on a checkout of each repo whose tree is the record's `tree`.
`<record>` is the path of a job record: the queue's copy or the published one.
The machine needs `git`, `docker` and read access to the config's repo URLs.

1. It checks the record against `schema/ci-cd-queue-record.schema.json`. If a
   repo's `base`, `requested`, `candidate` or `tree` is `null`, the record has
   no `image`, it has no repos, or no repo has a `gate`, the job ran no gate (a
   rejected request, a merge conflict, or a run that ended before any gate
   result), and the command stops and says so.
2. It makes a run directory, `<tmpdir>/ci-cd-repro-<job-id>-XXXXXX`, and prints
   it.
3. For each repo, it fetches `base` and `requested` by commit ID into a bare
   clone, `<run>/repos/<name>.git`. It rebuilds the candidate from the record:
   `requested` or `base` when the record's `candidate` is one of them, and
   otherwise the merge of the two, made by the queue's own merge code. If the
   rebuilt tree is not the record's `tree`, the command stops and names the
   repo. A rebuilt merge commit has another commit ID than the queue's, because
   its date differs; the tree is what the gate tests.
4. It sets the bare clone's `main` to `base`, clones it into
   `<run>/work/<name>` and checks out the candidate, so the gate's base lookup
   finds the recorded `base` as `origin/main`, as on the queue's VM.
5. For each repo, in `repos` order, it runs the queue's own gate command,
   `docker run … <image> ci gate --mode full`, with `<run>/work` and
   `<run>/artifacts` as the host directories. The output goes to the terminal
   and to `<run>/artifacts/<name>.log`.
6. It reads each repo's `gate.json` as the queue does, prints
   `job <id>: the repro's verdict is <verdict>; artifacts in <run>/artifacts`,
   and exits 0 for `pass` and 1 otherwise.

The command keeps the run directory; remove it when you are done with it.

With `--vm`, the queue runs the job again on a new VM, as a `repro` job (see
[Candidates and the job run](#candidates-and-the-job-run)). Only the queue
makes VMs: its sweep destroys any other. The machine needs `git` and write
access to the config's repo URLs.

1. It checks the record as in item 1 above.
2. For each repo, it fetches `requested` by commit ID into a bare clone in a
   temporary directory, and sends the request: an annotated tag on `requested`,
   pushed to `refs/queue/<new job ID>`, whose message is
   `{"kind":"repro","repos":[...],"reproduces":"<job-id>"}`.
3. It removes the temporary directory, prints
   `queued repro job <new job ID> of job <job-id>`, and exits 0.

If a fetch, a tag or a push fails after the first send started, the error names
the new job ID, the repos that got the request, and the repo whose send failed.
A push can succeed before git reports a failure, so that repo may hold the
request too. If the request is in every repo, the queue runs the job. If not,
the queue rejects the incomplete request after `request_timeout_minutes` and
deletes its refs. Before you run the command again, look for
`refs/queue/<new job ID>` in each repo: a second command sends a second request.

The result comes back as the new job's record, through the queue's
`publish_command`. Its `kind` is `repro`, and its `reproduces` names the job.

### The queue config

The config is a JSON file, checked against
[`schema/ci-cd-queue.schema.json`](schema/ci-cd-queue.schema.json). Every key is
required, and no key has a default. If a key is missing or wrong, the queue
stops at start and prints one line per error, with the key's path.

| Key                             | What it sets                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                        | `ci-cd-queue/v1`.                                                                                                                                                                                              |
| `repos`                         | The repos the queue serves, by name: `{ "<name>": { "url": "<git URL>" } }`. The name names the repo's bare clone and its directory on the VM.                                                                 |
| `poll_seconds`                  | The time between two polls.                                                                                                                                                                                    |
| `request_timeout_minutes`       | How long the queue holds a request that it has not seen in every repo of its set.                                                                                                                              |
| `sweep_minutes`                 | The time between two leaked-VM sweeps. The queue also sweeps at start.                                                                                                                                         |
| `work_dir`                      | The queue's bare clones, landing journals and audit files.                                                                                                                                                     |
| `records_dir`                   | The queue's records, one file per job.                                                                                                                                                                         |
| `artifacts_dir`                 | The logs and reports that each job collects off its VM.                                                                                                                                                        |
| `artifacts_retention_days.pass` | The days that the queue keeps the artifacts of a job with verdict `pass`, at least 1.                                                                                                                          |
| `artifacts_retention_days.fail` | The days that the queue keeps the artifacts of a job with any other verdict (`fail` or `error`), at least 1.                                                                                                   |
| `publish_command`               | The command that publishes a record, as an argument list. The queue adds the record's path as the last argument.                                                                                               |
| `git.credential_helper`         | git's `credential.helper`. Every git command that reaches a remote runs with `-c credential.helper= -c credential.helper=<value>`: the empty value clears any inherited helper. The queue holds no credential. |
| `push.attempts`                 | How many times the queue tries a push that fails for a transient reason.                                                                                                                                       |
| `push.backoff_seconds`          | The time between two attempts of a push.                                                                                                                                                                       |
| `job.image`                     | The OCI job image, pinned by digest (`<name>@sha256:<64 hex>`), so the record names the exact image.                                                                                                           |
| `job.size`                      | The VM size that the queue asks the provider for. The provider's settings define the sizes.                                                                                                                    |
| `job.timeout_minutes`           | How long a job may run, from its wait for a VM slot, before the queue destroys its VM or gives up the wait.                                                                                                    |
| `provider.kind`                 | The VM provider. No kind is built in yet: the queue stops at start on any kind, and names the known kinds.                                                                                                     |
| `provider.settings`             | The path of the provider's settings file, which the provider reads and checks.                                                                                                                                 |

### The provider seam

A VM provider makes the VMs that run the jobs. `lib/queue/provider.mjs`
describes its operations:

- `create(size)` makes a VM of `size` from the provider's machine image, and
  resolves once SSH answers.
- `run(vm, command, { stdin, onOutput })` runs a shell command on the VM,
  streams its output to `onOutput`, and resolves to its exit code.
- `collect(vm, remotePath, localDir)` copies a directory off the VM: each file
  under `remotePath` lands under `localDir` at the same relative path.
- `destroy(vm)` deletes the VM.
- `list()` returns every VM that the provider tagged.
- `maxVms` is the limit on concurrent VMs, from the provider's settings.

`lib/queue/providers.mjs` maps each `provider.kind` to the module that
implements it. The queue never holds more than `maxVms` VMs: a job that needs
one more waits until a VM is destroyed. The queue records which job owns each
VM. At start, and every `sweep_minutes`, it destroys each VM from `list()` that
no job owns.

## Relationship To `bl`

`bl` coordinates backlog stories, repo scope, worktrees, review, and cleanup.
It should be a consumer of this repo for lifecycle operations, not a second
place where lifecycle automation is implemented.

The intended flow is:

```text
human / agent / CI / bl
  -> repo config
  -> ci-cd runner
  -> shared language/platform/action implementation
  -> logs, status, artifacts
```

This keeps agent workflows and human workflows aligned: the same command path
formats, lints, tests, builds, and deploys the code regardless of who invoked
it.

## Non-Goals

- Do not create an organization- or product-specific app registry in this repo.
- Do not encode local workspace paths.
- Do not require GitHub Actions, GitLab CI, or any other single runner.
- Do not hide app-specific deploy details in shared scripts.
- Do not duplicate workflow logic across every repo's `package.json`,
  `Makefile`, and CI YAML.

## Versioning

Consumers should pin `ci-cd` according to the amount of change control their
pipeline needs:

- Use the moving major tag, such as `v1`, for normal CI consumers that want
  compatible runner updates without editing every repo.
- Use a full semver tag, such as `v1.0.0`, for reproducible or
  change-controlled pipelines.
- Use a commit SHA for maximum immutability, especially for production deploy
  and incident-response-sensitive pipelines.

The default runner shim policy is to clone `ci-cd` with `--branch v1`.
Production deploy pipelines and other high-risk workflows should prefer a full
semver tag or commit SHA when automatic compatible updates are not appropriate.

Release discipline:

- Validate the release commit first with `npm test`.
- Create the immutable full semver tag after validation passes.
- Advance the moving major tag only after the full semver tag has passed
  validation, and point it at the same commit.
- Never move a full semver tag.

Breaking runner-contract changes require a new major tag such as `v2`. This
includes incompatible changes to CLI flags, config schema semantics, generic
environment variables, action names, artifact behavior, or exit-code behavior.

## Running The Tests

`npm test` runs both test tiers in a clone of this repo. Run `npm ci` first.
Each tier is a `package.json` script that runs `node --test` with coverage on,
through `tests/node-test.sh`. It writes a JUnit report and an LCOV report under
`reports/`:

- `npm run test:unit` runs the queue tests, `tests/queue/*.test.mjs`, the
  tests of the test runners, `tests/runners.test.mjs`, of the result cache,
  `tests/cache.test.mjs`, of the run log, `tests/run-log.test.mjs`, of a
  test stage's units, `tests/units.test.mjs` and `tests/units-inputs.test.mjs`,
  of a command in a systemd user scope, `tests/scope.test.mjs`, and of the
  record of opened files, `tests/recorder.test.mjs`, in process. It writes
  `reports/unit.xml` and `reports/unit.lcov`.
- `npm run test:e2e` runs `tests/run.sh`, the suite that drives `bin/ci`
  against the fixture repos, as one `node:test` test (`tests/run.test.mjs`).
  Node counts the coverage of every `bin/ci` child process. It writes
  `reports/e2e.xml` and `reports/e2e.lcov`.

This repo's `.ci-cd.json` declares the same two scripts as its `unit` and `e2e`
stages, so `bin/ci gate` runs them too. `bin/ci` is an optional runner: the
scripts need only the tools below. The pre-push hook runs `npm ci && npm test`.

The tests use the repo's own files and fakes, and these public tools on `PATH`:

- `node` 26 or later (`engines.node` in `package.json`) and `npm`, with access
  to the npm registry: `tests/run.sh` runs `npm ci` first. `npm ci` builds the
  native module of `fs-ext`, so it needs a C/C++ toolchain.
- `git`.
- A POSIX `sh` and the POSIX utilities, such as `grep`, `sed`, `awk` and `find`.
- `python3` and `go`, for the Python and Go fixtures. `ci vulns --ages` also
  reads TOML files with `python3`.
- `pnpm`, for the fixture that reads `pnpm config get ci`.
- `pgrep` and `pkill`, for the cases that stop a gate or a check.
- `yes`, for the case that writes a log of several MB.
- `systemd-run` and `systemctl`, for the cases that start a command in a
  systemd user scope. They run only where `canScope()` in `lib/scope.mjs`
  can start a user scope; elsewhere `tests/scope.test.mjs` skips them and
  names the reason, and `tests/run.sh` runs only its cases of a gate with no
  record of opened files. Those cases of a gate with a record use a fake
  recorder, `tests/fixtures/recorder-tools/fake-recorder.mjs`, and `setsid`.
- `mktemp`, `tar`, and GNU `stat`, `date` and `touch` (the suite calls
  `stat -c`, `date -d` and `touch -d`).

The suite fakes every other tool that it calls, such as `osv-scanner`,
`diff-cover`, `uv`, `gh`, `cosign` and `syft`, and needs no root and no
`bpftrace`. `tests/recorder-live.sh` tests the real recorder of a machine and
is not part of `npm test` (see [The recorder](#the-recorder)).
