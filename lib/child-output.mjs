// The most output, in bytes, that ci-cd reads on stdout and on stderr of a tool
// it runs with spawnSync. Node's default, 1 MiB, kills a tool that prints more:
// osv-scanner's JSON, or diff-cover's list of the lines each file misses.
export const CHILD_OUTPUT_LIMIT = 1024 * 1024 * 1024;
