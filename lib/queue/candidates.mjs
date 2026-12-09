// Candidates (F-197 Design §3): the merge result of a requested commit on the
// repo's current main, built in the repo's bare clone without a worktree. The
// queue keeps it as refs/candidates/<job-id>.

// The identity of the merge commits that the queue makes. A queue host need
// not have a git identity of its own.
const IDENTITY = ['-c', 'user.name=ci-cd queue', '-c', 'user.email=queue@ci-cd.invalid'];

/**
 * The ref of the job's candidate in a repo's bare clone.
 * @param {string} jobId
 */
export function candidateRef(jobId) {
  return `refs/candidates/${jobId}`;
}

/**
 * A repo's candidate: the commits the record names.
 * @typedef {{ name: string, requested: string, base: string, candidate: string, tree: string }} Candidate
 */

/**
 * Fetches the repo's main into its bare clone, and builds the candidate of the
 * requested commit on it. If main is an ancestor of the commit, the candidate
 * is the commit itself, and landing it is a fast forward. Otherwise it is a
 * merge commit whose parents are main and the commit.
 * @param {{
 *   git: import('./git.mjs').QueueGit,
 *   clone: string,
 *   url: string,
 *   jobId: string,
 *   repo: { name: string, requested: string },
 * }} options
 * @returns {Promise<{ candidate: Candidate } | { conflict: string, base: string }>}
 *   `conflict`: the files where the merge with main conflicts.
 * @throws when git fails; the next poll tries again.
 */
export async function buildCandidate({ git, clone, url, jobId, repo: { name, requested } }) {
  const run = async (args, options = {}) => {
    const result = await git(args, { cwd: clone, ...options });
    if (!result.ok) throw new Error(`${name}: git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  };
  await run(['fetch', '--quiet', '--no-tags', url, '+refs/heads/main:refs/heads/main'], { remote: true });
  const base = await run(['rev-parse', '--verify', 'refs/heads/main^{commit}']);

  let candidate;
  const ancestor = await git(['merge-base', '--is-ancestor', base, requested], { cwd: clone });
  if (ancestor.ok) candidate = requested;
  else if (ancestor.code !== 1) throw new Error(`${name}: git merge-base --is-ancestor failed: ${ancestor.stderr}`);
  else {
    // Exit 1 means a conflict; stdout is the tree, then the conflicting files.
    const merged = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', base, requested], {
      cwd: clone,
    });
    const [tree, ...files] = merged.stdout.split('\n');
    if (merged.code === 1) return { conflict: files.join(', '), base };
    if (!merged.ok) throw new Error(`${name}: git merge-tree --write-tree failed: ${merged.stderr}`);
    candidate = await run([
      ...IDENTITY,
      'commit-tree',
      tree,
      '-p',
      base,
      '-p',
      requested,
      '-m',
      `Merge ${requested} into main (queue job ${jobId})`,
    ]);
  }
  await run(['update-ref', candidateRef(jobId), candidate]);
  const tree = await run(['rev-parse', `${candidate}^{tree}`]);
  return { candidate: { name, requested, base, candidate, tree } };
}
