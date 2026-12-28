#!/bin/sh
# Prints the name of the directory of the unit $1 under <reports>/unit/units/,
# as README "Units" gives it: the first 16 hex digits of the SHA-256 of the
# unit's name. The fixture's list and tests/run.sh both take it from here.
set -eu
printf '%s' "$1" | sha256sum | cut -c1-16
