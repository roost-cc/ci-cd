# Sourced by the scripts that run `ci gate` on repos of their own
# (tests/run.sh, tests/recorder-live.sh): it unsets what a caller's gate or
# hook sets, so that their gates and git act only on those repos.
#
# ci-cd's own pre-push hook sets the git and pre-commit variables. A gate that
# finds a caller's repo through them commits into it or writes a record into
# its .git. A gate that runs a script as a stage sets CI_ARTIFACTS_DIR: the
# script's gates must not write their reports there.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE PRE_COMMIT PRE_COMMIT_REMOTE_BRANCH PRE_COMMIT_TO_REF PRE_COMMIT_FROM_REF CI_ARTIFACTS_DIR
# The gate records what started it (gate.json entry_point); the scripts' gates
# are started by a command, whatever started the script. A caller may force its
# own gate with CI_CD_FORCE=1; the scripts' gates must still read the cache, and
# the forced cases set the variable themselves.
unset CI_CD_ENTRY_POINT CI_CD_FORCE
# A gate that runs a script as a stage exports its --target and --platform as
# CI_TARGET and CI_PLATFORM, and bin/ci reads them as its defaults. The
# fixtures declare their own targets and platforms.
unset CI_TARGET CI_PLATFORM
