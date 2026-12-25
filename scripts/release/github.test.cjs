const { test } = require('node:test');
const assert = require('node:assert/strict');
const adapter = require('./detox.cjs');
const {
  authorize,
  nativeCI,
  recordedNativeCI,
  checkSourceRun,
  ensureTag,
  ensurePullRequest,
  pullRequestBody,
  ensureRelease,
} = require('./github.cjs');

const sourceSha = 'a'.repeat(40);
const manifest = (version = '8.9.0', changes = {}) => ({
  sourceSha,
  releaseSha: sourceSha,
  runId: '12345',
  documentationVersion: '',
  packages: adapter.packages.map(({ name }) => ({ name, version, npmTag: 'latest' })),
  ...changes,
});
const context = {
  repository: adapter.repository,
  ref: `refs/heads/${adapter.branch}`,
  event: 'workflow_dispatch',
  sha: sourceSha,
  runId: '12345',
  runAttempt: '1',
  actor: 'release-admin',
  triggeringActor: 'approver-admin',
};

function mockGitHub(handler) {
  const calls = [];
  return {
    calls,
    request: async (...args) => {
      calls.push(args);
      return handler(...args);
    },
  };
}

test('authorize requires admin permission for both workflow actors and rejects permission request failures', async () => {
  const github = mockGitHub((_method, path) => {
    if (path.endsWith('/release-admin/permission')) return { permission: 'admin' };
    if (path.endsWith('/approver-admin/permission')) return { permission: 'admin' };
    throw new Error('unexpected request');
  });
  await authorize(github, context);
  assert.equal(github.calls.length, 2);
  assert.ok(github.calls.every(([method]) => method === 'GET'));

  for (const deniedActor of ['release-admin', 'approver-admin']) {
    const deniedGitHub = mockGitHub((_method, path) =>
      path.endsWith(`/${deniedActor}/permission`)
        ? { permission: 'write' }
        : { permission: 'admin' }
    );
    await assert.rejects(authorize(deniedGitHub, context), /must have repository admin permission/);
    assert.equal(deniedGitHub.calls.length, deniedActor === context.actor ? 1 : 2);
  }
  const failed = mockGitHub(() => {
    throw new Error('GitHub unavailable');
  });
  await assert.rejects(authorize(failed, context), /GitHub unavailable/);
});

test('native CI reads the farm runs of the exact commit and the jobs of the governing run', async () => {
  const repo = { full_name: adapter.repository };
  const run = {
    id: 77,
    html_url: 'https://github.com/run/77',
    status: 'completed',
    conclusion: 'success',
    head_sha: sourceSha,
    path: adapter.nativeWorkflow,
    event: 'push',
    head_branch: adapter.branch,
    repository: repo,
    head_repository: repo,
  };
  let farmJob = { name: adapter.nativeJob, conclusion: 'success', head_sha: sourceSha, html_url: 'https://github.com/job/1' };
  const github = mockGitHub((_method, path) => {
    if (path.includes('/jobs?')) {
      assert.equal(path, `/repos/${adapter.repository}/actions/runs/77/jobs?filter=latest&per_page=100`);
      return { jobs: [farmJob] };
    }
    assert.equal(
      path,
      `/repos/${adapter.repository}/actions/workflows/farm-e2e.yml/runs?head_sha=${sourceSha}&branch=${adapter.branch}&per_page=100`
    );
    return { workflow_runs: [run] };
  });
  assert.deepEqual(await nativeCI(github, sourceSha), { id: run.id, run: run.html_url, job: farmJob.html_url });
  farmJob = { ...farmJob, conclusion: 'skipped' };
  await assert.rejects(nativeCI(github, sourceSha), /did not pass/);
  const calls = github.calls.length;
  await assert.rejects(nativeCI(github, 'master'), /exact source SHA/);
  assert.equal(github.calls.length, calls, 'invalid refs must not reach GitHub');
});

test('checkSourceRun validates workflow identity and selects the newest retained matching artifact', async () => {
  const validRun = {
    event: 'workflow_dispatch',
    head_branch: adapter.branch,
    path: `${adapter.workflow}@master`,
    repository: { full_name: adapter.repository },
    head_repository: { full_name: adapter.repository },
    status: 'completed',
  };
  const github = mockGitHub((_method, path) => {
    if (path.endsWith('/actions/runs/12345')) return validRun;
    if (path.endsWith('/artifacts?per_page=100&page=1'))
      return {
        artifacts: [
          { id: 4, name: 'release-12345-1', expired: false },
          { id: 10, name: 'release-12345-2', expired: true },
          { id: 12, name: 'unrelated', expired: false },
          { id: 8, name: 'release-12345-2', expired: false },
        ],
      };
    throw new Error(`unexpected request ${path}`);
  });
  const result = await checkSourceRun(github, '12345');
  assert.equal(result.run, validRun);
  assert.equal(result.artifact.id, 8);

  for (const patch of [
    { path: 'elsewhere.yml' },
    { path: `${adapter.workflow}@feature` },
    { path: `${adapter.workflow}@refs/heads/feature` },
    { head_branch: 'feature' },
    { repository: { full_name: 'fork/project' }, head_repository: { full_name: 'fork/project' } },
    { status: 'in_progress' },
  ]) {
    const invalid = mockGitHub((_method, path) =>
      path.endsWith('/actions/runs/12345') ? { ...validRun, ...patch } : { artifacts: [] }
    );
    await assert.rejects(
      checkSourceRun(invalid, '12345'),
      /completed upstream master release workflow/
    );
    assert.equal(invalid.calls.length, 1, 'invalid run should not trigger artifact lookup');
  }
  const expired = mockGitHub((_method, path) =>
    path.endsWith('/actions/runs/12345')
      ? validRun
      : { artifacts: [{ id: 9, name: 'release-12345-1', expired: true }] }
  );
  await assert.rejects(checkSourceRun(expired, '12345'), /No retained release artifact/);
});

const recordedRun = {
  id: 77,
  run: `https://github.com/${adapter.repository}/actions/runs/77`,
  job: `https://github.com/${adapter.repository}/actions/runs/77/job/5`,
};

test('recordedNativeCI returns the manifest record without a lookup, even when a newer run of the commit failed', async () => {
  const github = mockGitHub(() => ({ workflow_runs: [{ status: 'completed', conclusion: 'failure' }] }));
  assert.deepEqual(await recordedNativeCI(github, manifest('8.9.0', { nativeCI: recordedRun })), recordedRun);
  assert.equal(github.calls.length, 0);
});

test('recordedNativeCI looks the run up by source commit when the manifest has no usable record', async () => {
  const repo = { full_name: adapter.repository };
  const run = {
    id: 88,
    status: 'completed',
    conclusion: 'success',
    head_sha: sourceSha,
    path: adapter.nativeWorkflow,
    event: 'push',
    head_branch: adapter.branch,
    repository: repo,
    head_repository: repo,
    html_url: 'https://github.com/run/88',
  };
  const job = { name: adapter.nativeJob, conclusion: 'success', head_sha: sourceSha, html_url: 'https://github.com/job/88' };
  for (const nativeRecord of [undefined, { id: 77 }, { ...recordedRun, id: 78 }, { ...recordedRun, job: 'https://example.test/job' }]) {
    const github = mockGitHub((_method, path) => (path.includes('/jobs?') ? { jobs: [job] } : { workflow_runs: [run] }));
    const planned = manifest('8.9.0', nativeRecord ? { nativeCI: nativeRecord } : {});
    assert.deepEqual(await recordedNativeCI(github, planned), { id: 88, run: run.html_url, job: job.html_url });
    assert.equal(github.calls.length, 2);
  }
});

test('nativeCI requires a green run of the exact commit when no run succeeded', async () => {
  const github = mockGitHub(() => ({ workflow_runs: [{ status: 'completed', conclusion: 'failure' }] }));
  await assert.rejects(nativeCI(github, sourceSha), /has not succeeded/);
  await assert.rejects(recordedNativeCI(github, manifest()), /has not succeeded/);
});

test('ensureTag reuses matching annotated and lightweight tags and rejects conflicts', async () => {
  const annotatedSha = 'b'.repeat(40);
  const annotated = mockGitHub((_method, path) => {
    if (path.endsWith('/git/ref/tags/v8.9.0'))
      return { object: { type: 'tag', sha: 'tag-object' } };
    if (path.endsWith('/git/tags/tag-object')) return { object: { sha: sourceSha } };
    throw new Error(`unexpected request ${path}`);
  });
  await ensureTag(annotated, 'v8.9.0', sourceSha);
  assert.equal(annotated.calls.length, 2);

  const lightweight = mockGitHub(() => ({ object: { type: 'commit', sha: sourceSha } }));
  await ensureTag(lightweight, 'v8.9.0', sourceSha);
  assert.equal(lightweight.calls.length, 1);
  const conflict = mockGitHub((_method, path) =>
    path.endsWith('/git/ref/tags/v8.9.0')
      ? { object: { type: 'commit', sha: annotatedSha } }
      : undefined
  );
  await assert.rejects(ensureTag(conflict, 'v8.9.0', sourceSha), /different commit/);
  assert.equal(conflict.calls.length, 1);
});

test('ensurePullRequest reuses matching open or merged PRs, applies labels, and rejects unsafe PRs', async () => {
  for (const existing of [
    { number: 51, state: 'open', merged_at: null },
    { number: 52, state: 'closed', merged_at: '2026-01-01T00:00:00Z' },
  ]) {
    const pr = {
      ...existing,
      head: { ref: 'ci/update-version-8.9.0', sha: sourceSha },
      base: { ref: adapter.branch },
    };
    const github = mockGitHub((_method, path) => {
      if (path.includes('/pulls?')) return [pr];
      if (path.endsWith(`/labels/${adapter.label}`)) return { name: adapter.label };
      if (path.endsWith(`/issues/${existing.number}/labels`)) return undefined;
      throw new Error(`unexpected request ${path}`);
    });
    assert.equal(await ensurePullRequest(github, manifest()), pr);
    const labelCall = github.calls.find(
      ([method, path]) => method === 'POST' && path.endsWith(`/issues/${existing.number}/labels`)
    );
    assert.deepEqual(labelCall[2], { labels: [adapter.label] });
    assert.equal(
      github.calls.filter(([method]) => method === 'POST' && method.includes('/pulls')).length,
      0
    );
  }

  for (const pr of [
    {
      number: 53,
      state: 'closed',
      merged_at: null,
      head: { ref: 'ci/update-version-8.9.0', sha: sourceSha },
      base: { ref: adapter.branch },
    },
    {
      number: 54,
      state: 'open',
      merged_at: null,
      head: { ref: 'ci/update-version-8.9.0', sha: 'c'.repeat(40) },
      base: { ref: adapter.branch },
    },
  ]) {
    const github = mockGitHub((_method, path) => (path.includes('/pulls?') ? [pr] : undefined));
    await assert.rejects(
      ensurePullRequest(github, manifest()),
      pr.number === 53 ? /closed without merging/ : /no longer matches/
    );
    assert.equal(github.calls.length, 1, 'invalid PR should not be labeled or changed');
  }
});

test('ensureRelease does not move latest backward when recovering an older stable release', async () => {
  const github = mockGitHub((method, path, body) => {
    if (path.endsWith('/releases/tags/8.9.0')) return undefined;
    if (path.endsWith('/releases/latest')) return { tag_name: '8.10.0' };
    if (method === 'POST' && path.endsWith('/releases')) return body;
    throw new Error(`unexpected request ${path}`);
  });
  const release = await ensureRelease(github, manifest(), 'notes');
  assert.equal(release.make_latest, 'false');

  const newerGitHub = mockGitHub((method, path, body) => {
    if (path.endsWith('/releases/tags/8.11.0')) return undefined;
    if (path.endsWith('/releases/latest')) return { tag_name: '8.10.0' };
    if (method === 'POST' && path.endsWith('/releases')) return body;
    throw new Error(`unexpected request ${path}`);
  });
  const newer = await ensureRelease(newerGitHub, manifest('8.11.0'), 'notes');
  assert.equal(newer.make_latest, 'true');
});

test('ensureRelease targets the source commit, not the release commit that only the version PR contains', async () => {
  const github = mockGitHub((method, path, body) => {
    if (path.endsWith('/releases/tags/8.9.0')) return undefined;
    if (path.endsWith('/releases/latest')) return undefined;
    if (method === 'POST' && path.endsWith('/releases')) return body;
    throw new Error(`unexpected request ${path}`);
  });
  const release = await ensureRelease(github, manifest('8.9.0', { releaseSha: 'b'.repeat(40) }), 'notes');
  assert.equal(release.target_commitish, sourceSha);
});

test('pullRequestBody links the published package, gate, run and notes', () => {
  const notes = `# 8.9.0\n\nSource commit: [x](y)\n\n## General\n\n### Fixes\n\n- Fix a crash ([#7](z))\n`;
  const body = pullRequestBody(
    manifest('8.9.0', {
      previousTag: '8.8.0',
      nativeCI: { job: 'https://example.test/job/1' },
      packages: adapter.packages.map(({ name }) => ({ name, version: '8.9.0', npmTag: 'latest', integrity: 'sha512-abc' })),
    }),
    'https://example.test/release',
    notes
  );
  const pkg = adapter.packages[0].name;
  assert.match(body, new RegExp(`^\\| Package \\| \\[\`${pkg}@8\\.9\\.0\`\\]\\(https://www\\.npmjs\\.com/package/${pkg}/v/8\\.9\\.0\\), dist-tag \`latest\` \\|\\n\\|---\\|---\\|`, 'm'));
  assert.match(body, /\| iOS e2e \| \[m1max farm, passed\]\(https:\/\/example\.test\/job\/1\) \|/);
  assert.match(body, /actions\/runs\/12345\)/);
  assert.match(body, /npm integrity: `sha512-abc`/);
  assert.match(body, /## Changes since 8\.8\.0\n\n### General\n\n#### Fixes\n\n- Fix a crash/);
  assert.doesNotMatch(body, /Source commit:/);
  assert.match(body, new RegExp(`npm install --save-dev ${pkg}@latest`));
});
