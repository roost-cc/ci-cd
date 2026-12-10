import assert from 'node:assert/strict';
import { join } from 'node:path';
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
    kind: job.kind,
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

test('an audit job of a commit two commits under main is that commit, with no merge commit', async () => {
  const id = jobId(1);
  const requested = setup.advanceMain('alpha', { 'one.txt': '1\n' });
  setup.advanceMain('alpha', { 'two.txt': '2\n' });
  const main = setup.advanceMain('alpha', { 'three.txt': '3\n' });
  // The request's tag points to the commit, which main already contains.
  const message = JSON.stringify({ kind: 'audit', repos: ['alpha'] });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'tag', '-a', '-m', message, 'r', requested], setup.remote('alpha'));
  git(['update-ref', `refs/queue/${id}`, 'refs/tags/r'], setup.remote('alpha'));
  const { candidate } = await build(id);
  assert.deepEqual(candidate, {
    name: 'alpha',
    requested,
    base: main,
    candidate: requested,
    tree: git(['rev-parse', `${requested}^{tree}`], clone()),
  });
  assert.equal(git(['rev-parse', `refs/candidates/${id}`], clone()), requested);
  // Every commit in the clone is on main: the build made none.
  assert.equal(git(['rev-list', '--all', '--not', 'main'], clone()), '');
});

test('a commit that main already contains gets main as its candidate, with no merge commit', async () => {
  const id = jobId(1);
  const requested = setup.pushRequest(
    'alpha',
    id,
    { kind: 'landing', repos: ['alpha'] },
    { files: { 'a.txt': 'a\n' } },
  );
  // The commit reaches main, and main moves past it.
  git(['push', '-q', setup.remote('alpha'), `${requested}:refs/heads/main`], join(setup.dir, 'clients', 'alpha'));
  const main = setup.advanceMain('alpha', { 'b.txt': 'b\n' });
  const { candidate } = await build(id);
  assert.deepEqual(candidate, {
    name: 'alpha',
    requested,
    base: main,
    candidate: main,
    tree: git(['rev-parse', `${main}^{tree}`], clone()),
  });
  assert.equal(git(['rev-parse', `refs/candidates/${id}`], clone()), main);
  // Every commit in the clone is on main: the build made none.
  assert.equal(git(['rev-list', '--all', '--not', 'main'], clone()), '');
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
