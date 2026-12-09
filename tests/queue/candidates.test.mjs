import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { buildCandidate } from '../../lib/queue/candidates.mjs';
import { createGit } from '../../lib/queue/git.mjs';
import { clonePath, createRequests } from '../../lib/queue/requests.mjs';
import { createRemotes, git, jobId } from './helpers.mjs';

const ALPHA = { kind: 'test-only', repos: ['alpha'] };

let setup;
let queueGit;
beforeEach(async () => {
  setup = await createRemotes(['alpha']);
  queueGit = createGit({ credentialHelper: setup.config.git.credential_helper, timeoutMs: 30_000 });
});
afterEach(() => setup.cleanup());

/** Reads the request `id` as the queue does, and builds alpha's candidate, with main fetched from `url`. */
async function build(id, url = setup.config.repos.alpha.url) {
  const requests = createRequests({ config: setup.config, git: queueGit, log: assert.fail });
  await requests.prepare();
  const { requests: listed, unlisted } = await requests.list();
  const { job } = await requests.check(id, listed.get(id), unlisted);
  return buildCandidate({
    git: queueGit,
    clone: clonePath(setup.config, 'alpha'),
    url,
    jobId: id,
    repo: job.repos[0],
  });
}

const clone = () => clonePath(setup.config, 'alpha');

test('a commit that contains main is its own candidate, and landing it is a fast forward', async () => {
  const id = jobId(1);
  const main = git(['rev-parse', 'main'], setup.remote('alpha'));
  const requested = setup.pushRequest('alpha', id, ALPHA, { files: { 'a.txt': 'a\n' } });
  const { candidate } = await build(id);
  assert.deepEqual(candidate, {
    name: 'alpha',
    requested,
    base: main,
    candidate: requested,
    tree: git(['rev-parse', `${requested}^{tree}`], clone()),
  });
  assert.equal(git(['rev-parse', `refs/candidates/${id}`], clone()), requested);
});

test('a commit that does not contain main gets a merge commit whose parents are main and the commit', async () => {
  const id = jobId(1);
  const requested = setup.pushRequest('alpha', id, ALPHA, { files: { 'a.txt': 'a\n' } });
  const main = setup.advanceMain('alpha', { 'b.txt': 'b\n' });
  const { candidate } = await build(id);
  assert.equal(candidate.base, main);
  assert.equal(candidate.requested, requested);
  assert.notEqual(candidate.candidate, requested);
  assert.equal(git(['rev-parse', `refs/candidates/${id}`], clone()), candidate.candidate);
  assert.equal(git(['log', '-1', '--format=%P', candidate.candidate], clone()), `${main} ${requested}`);
  assert.equal(
    git(['log', '-1', '--format=%s%n%an <%ae>', candidate.candidate], clone()),
    `Merge ${requested} into main (queue job ${id})\nci-cd queue <queue@ci-cd.invalid>`,
  );
  assert.equal(candidate.tree, git(['rev-parse', `${candidate.candidate}^{tree}`], clone()));
  assert.equal(git(['ls-tree', '--name-only', candidate.candidate], clone()), 'a.txt\nb.txt');
});

test('a merge that conflicts names the files and makes no candidate', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, ALPHA, { files: { 'a.txt': 'branch\n' } });
  const main = setup.advanceMain('alpha', { 'a.txt': 'main\n' });
  assert.deepEqual(await build(id), { conflict: 'a.txt', base: main });
  assert.throws(() => git(['rev-parse', '--verify', '--quiet', `refs/candidates/${id}`], clone()));
});

test('a fetch of main that fails throws, and names the repo', async () => {
  const id = jobId(1);
  setup.pushRequest('alpha', id, ALPHA);
  await assert.rejects(build(id, `${setup.config.repos.alpha.url}-gone`), /^Error: alpha: git fetch .* failed: /);
});
