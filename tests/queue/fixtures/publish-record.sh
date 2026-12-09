#!/bin/sh
# The fake publish command of the queue's tests: publish-record.sh <dir> <record>.
# It copies the record into <dir>, and fails while the file <dir>/fail exists.
set -eu
dir=$1
record=$2
if [ -e "$dir/fail" ]; then
  echo "publish-record: told to fail" >&2
  exit 1
fi
cp "$record" "$dir/"
