const { test } = require('node:test');
const assert = require('node:assert/strict');
const adapter = require('./detox.cjs');
const {
  version,
  compareVersions,
  createPlan,
  validateManifest,
  publicationState,
  assertNativeCI,
  assertNativeJob,
  assertReleaseContext,
  isReleaseRunPath,
  previousTag,
} = require('./policy.cjs');

const context = {
  repository: adapter.repository,
  ref: 'refs/heads/master',
  event: 'workflow_dispatch',
  sha: 'a'.repeat(40),
  runId: '12345',
  runAttempt: '1',
  actor: 'admin',
  triggeringActor: 'admin',
};
const inputs = { operation: 'publish', kind: 'release', version: '8.9.0', npmTag: 'latest' };

test('versions are strict semver, including prerelease ordering', () => {
  for (const invalid of ['v8.9.0', '08.9.0', '8.9', '8.9.0;echo x', '8.9.0-01', '8.9.0+build']) {
    assert.throws(() => version(invalid));
  }
  assert.equal(compareVersions('8.9.0-rc.2', '8.9.0-rc.10'), -1);
  assert.equal(compareVersions('8.9.0-rc.10', '8.9.0'), -1);
  assert.equal(compareVersions('8.9.0', '8.8.99'), 1);
});

test('a release is one exact version and cannot regress latest', () => {
  const plan = createPlan(inputs, context, '8.8.9', '8.8.9');
  assert.deepEqual(
    plan.packages.map((pkg) => `${pkg.name}@${pkg.version}:${pkg.npmTag}`),
    adapter.packages.map((pkg) => `${pkg.name}@8.9.0:latest`)
  );
  assert.equal(plan.documentationVersion, '8.x');
  assert.throws(() => createPlan({ ...inputs, version: '8.8.9' }, context, '8.8.9', '8.8.9'));
  const alpha = createPlan({ ...inputs, version: '8.9.0-rc.1' }, context, '8.8.9', '8.8.9');
  assert.equal(alpha.packages[0].npmTag, 'latest');
  assert.equal(alpha.documentationVersion, '');
  assert.throws(() => createPlan({ ...inputs, npmTag: 'other' }, context, '8.8.9', '8.8.9'));
  const rc = createPlan({ ...inputs, version: '9.0.0-rc.1', npmTag: 'rc' }, context, '8.8.9', '8.8.9');
  assert.equal(rc.packages[0].npmTag, 'rc');
  assert.equal(rc.documentationVersion, '');
  assert.throws(() => createPlan({ ...inputs, npmTag: 'rc' }, context, '8.8.9', '8.8.9'));
});

test('snapshots have a collision-free identity that survives a rerun', () => {
  const args = { operation: 'publish', kind: 'snapshot', npmTag: 'snapshot', version: '' };
  const first = createPlan(args, context, '8.8.9', '8.9.0');
  const rerun = createPlan(args, { ...context, runAttempt: '2' }, '8.8.9', '8.9.0');
  assert.equal(first.packages[0].version, '8.9.0-snapshot.gha.12345');
  assert.equal(first.packages[0].version, rerun.packages[0].version);
  assert.equal(first.documentationVersion, '');
});

test('publishing context excludes forks, other events, and non-master branches', () => {
  assertReleaseContext(context);
  for (const change of [
    { repository: 'attacker/Detox' },
    { ref: 'refs/heads/feature' },
    { event: 'pull_request_target' },
    { sha: 'master' },
  ])
    assert.throws(() => assertReleaseContext({ ...context, ...change }));
});

test('release run path accepts only the workflow on master', () => {
  for (const path of [
    adapter.workflow,
    `${adapter.workflow}@master`,
    `${adapter.workflow}@refs/heads/master`,
  ]) {
    assert.equal(isReleaseRunPath(path), true);
  }
  for (const path of [
    `${adapter.workflow}@feature`,
    `${adapter.workflow}@refs/heads/feature`,
    `${adapter.workflow}@master-extra`,
    'elsewhere.yml@master',
  ]) {
    assert.equal(isReleaseRunPath(path), false);
  }
});

test('native CI takes the newest completed farm run of the source commit on master', () => {
  const repo = { full_name: adapter.repository };
  const run = {
    status: 'completed',
    conclusion: 'success',
    head_sha: context.sha,
    path: adapter.nativeWorkflow,
    event: 'push',
    head_branch: adapter.branch,
    repository: repo,
    head_repository: repo,
  };
  assert.equal(assertNativeCI([run], context.sha), run);
  assert.equal(assertNativeCI([{ ...run, status: 'in_progress', conclusion: null }, run], context.sha), run);
  assert.throws(() => assertNativeCI([], context.sha), /has not succeeded/);
  assert.throws(() => assertNativeCI([run], 'master'), /exact source SHA/);
  assert.throws(() => assertNativeCI({ workflow_runs: [run] }, context.sha), /Invalid workflow runs/);
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    assert.throws(() => assertNativeCI([{ ...run, conclusion }, run], context.sha), /has not succeeded/);
  }
  for (const change of [
    { head_sha: 'b'.repeat(40) },
    { path: '.github/workflows/other.yml' },
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { head_repository: { full_name: 'attacker/Detox' } },
  ]) {
    assert.throws(() => assertNativeCI([{ ...run, ...change }], context.sha), /has not succeeded/);
  }
});

test('native CI requires the farm job itself, not only a green run', () => {
  const job = { name: adapter.nativeJob, conclusion: 'success', head_sha: context.sha };
  assert.equal(assertNativeJob([{ name: 'Pack', conclusion: 'success' }, job], context.sha), job);
  assert.equal(assertNativeJob([{ ...job, conclusion: 'skipped' }, job], context.sha), job);
  for (const change of [{ conclusion: 'skipped' }, { conclusion: 'failure' }, { head_sha: 'b'.repeat(40) }]) {
    assert.throws(() => assertNativeJob([{ ...job, ...change }], context.sha), /did not pass/);
  }
  assert.throws(() => assertNativeJob([], context.sha), /did not pass/);
  assert.throws(() => assertNativeJob(null, context.sha), /Invalid workflow jobs/);
});

test('recovery matches integrity and never chooses a different version', () => {
  const pkg = { name: adapter.packages[0].name, version: '8.9.0', integrity: 'sha512-same' };
  assert.equal(publicationState(pkg, null), 'publish');
  assert.equal(
    publicationState(pkg, {
      name: pkg.name,
      version: pkg.version,
      dist: { integrity: pkg.integrity },
    }),
    'complete'
  );
  assert.throws(() =>
    publicationState(pkg, {
      name: pkg.name,
      version: pkg.version,
      dist: { integrity: 'sha512-other' },
    })
  );
  assert.throws(() =>
    publicationState(pkg, { name: pkg.name, version: '8.9.1', dist: { integrity: pkg.integrity } })
  );
});

test('resume rejects dry-run records, foreign packages, and unsafe artifact paths', () => {
  const manifest = {
    ...createPlan(inputs, context, '8.8.9', '8.8.9'),
    releaseSha: 'b'.repeat(40),
    packages: adapter.packages.map(({ name }) => ({
      name,
      version: '8.9.0',
      npmTag: 'latest',
      filename: `${name.replace(/^@/, '').replace('/', '-')}-8.9.0.tgz`,
      integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
    })),
  };
  validateManifest(manifest);
  assert.throws(() =>
    validateManifest({ ...manifest, operation: 'dry-run' }, { publishing: true })
  );
  assert.throws(() =>
    validateManifest({ ...manifest, packages: [{ ...manifest.packages[0], name: 'other' }] })
  );
  assert.throws(() =>
    validateManifest({
      ...manifest,
      packages: [{ ...manifest.packages[0], filename: '../package.tgz' }],
    })
  );
  assert.throws(() => validateManifest({ ...manifest, packages: [] }));
  assert.throws(() => validateManifest({ ...manifest, documentationVersion: '../8.x' }));
});

test('release notes of a prerelease start at the newest earlier tag, of a stable release at the previous stable one', () => {
  const tags = ['20.51.4', '21.0.0-alpha.5', '21.0.0-rc.1', 'not-a-version', ''];
  assert.equal(previousTag(tags, '21.0.0-alpha.6'), '21.0.0-alpha.5');
  assert.equal(previousTag(tags, '21.0.0'), '20.51.4');
  assert.equal(previousTag([], '21.0.0'), '');
});
