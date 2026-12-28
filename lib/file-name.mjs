/**
 * `value` as a file name stem: each run of characters other than letters,
 * digits, `.`, `_` and `-` becomes one `-`, so the name stays in its
 * directory. `project` when nothing is left.
 * @param {unknown} value
 */
export function safeAssetStem(value) {
  return (
    String(value)
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project'
  );
}
