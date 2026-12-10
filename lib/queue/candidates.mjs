// Candidates (F-197 Design §3): the merge result of a requested commit on the
// repo's current main, built in the repo's bare clone without a worktree. The
// queue keeps it as refs/candidates/<job-id>.

import { inClone } from './git.mjs';

// The identity of the merge commits and request tags that the queue makes. A
// queue host need not have a git identity of its own.
export const IDENTITY = ['-c', 'user.name=ci-cd queue', '-c', 'user.email=queue@ci-cd.invalid'];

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
 * Fetches the repo's main into its bare clone `clone`, as `refs/heads/main`.
 * @param {{ git: import('./git.mjs').QueueGit, clone: string, url: string, name: string }} options
 * @returns {Promise<string>} the main commit
 * @throws when git fails; the next poll tries again.
 */
export async function fetchMain({ git, clone, url, name }) {
  const run = inClone(git, clone, name);
  await run(['fetch', '--quiet', '--no-tags', url, '+refs/heads/main:refs/heads/main'], { remote: true });
  return run(['rev-parse', '--verify', 'refs/heads/main^{commit}']);
}

/**
 * Fetches the repo's main into its bare clone, and builds the candidate of the
 * requested commit on it. For an `audit` job, the candidate is the commit
 * itself, as main contains it. Otherwise, if main already contains the
 * commit, the candidate is main, and landing it pushes nothing. If main is an
 * ancestor of the commit, the candidate is the commit itself, and landing it
 * is a fast forward; if not, it is a merge commit whose parents are main and
 * the commit.
 * @param {{
 *   git: import('./git.mjs').QueueGit,
 *   clone: string,
 *   url: string,
 *   jobId: string,
 *   kind: import('./requests.mjs').QueueKind,
 *   repo: { name: string, requested: string },
 * }} options
 * @returns {Promise<{ candidate: Candidate } | { conflict: string, base: string }>}
 *   `conflict`: the files where the merge with main conflicts.
 * @throws when git fails; the next poll tries again.
 */
export async function buildCandidate({ git, clone, url, jobId, kind, repo: { name, requested } }) {
  const run = inClone(git, clone, name);
  const base = await fetchMain({ git, clone, url, name });

  // Whether `older` is an ancestor of `newer`, or the same commit.
  const isAncestor = async (older, newer) => {
    const checked = await git(['merge-base', '--is-ancestor', older, newer], { cwd: clone });
    if (!checked.ok && checked.code !== 1) {
      throw new Error(`${name}: git merge-base --is-ancestor failed: ${checked.stderr}`);
    }
    return checked.ok;
  };

  let candidate = requested;
  // An audit job tests the commit as it is, so it needs no ancestor check.
  if (kind !== 'audit') {
    if (await isAncestor(requested, base)) candidate = base;
    else if (!(await isAncestor(base, requested))) {
      const merged = await mergeCommit({ git, clone, name, base, requested, jobId });
      if ('conflict' in merged) return { conflict: merged.conflict, base };
      candidate = merged.commit;
    }
  }
  await run(['update-ref', candidateRef(jobId), candidate]);
  const tree = await run(['rev-parse', `${candidate}^{tree}`]);
  return { candidate: { name, requested, base, candidate, tree } };
}

/**
 * Merges `requested` into `base` in the clone `clone` of the repo `name`,
 * without a worktree: a commit with the queue's identity, whose parents are
 * `base` and `requested`. The queue's candidates and the repro command both
 * make their merges here.
 * @param {{
 *   git: import('./git.mjs').QueueGit,
 *   clone: string,
 *   name: string,
 *   base: string,
 *   requested: string,
 *   jobId: string,
 * }} options
 * @returns {Promise<{ commit: string, tree: string } | { conflict: string }>}
 *   `conflict`: the files where the merge conflicts.
 * @throws when git fails.
 */
export async function mergeCommit({ git, clone, name, base, requested, jobId }) {
  // Exit 1 means a conflict; stdout is the tree, then the conflicting files.
  const merged = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', base, requested], {
    cwd: clone,
  });
  const [tree, ...files] = merged.stdout.split('\n');
  if (merged.code === 1) return { conflict: files.join(', ') };
  if (!merged.ok) throw new Error(`${name}: git merge-tree --write-tree failed: ${merged.stderr}`);
  const message = `Merge ${requested} into main (queue job ${jobId})`;
  const run = inClone(git, clone, name);
  const commit = await run([...IDENTITY, 'commit-tree', tree, '-p', base, '-p', requested, '-m', message]);
  return { commit, tree };
}
