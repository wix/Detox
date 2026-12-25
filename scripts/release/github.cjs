const adapter = require('./detox.cjs');
const {
  check,
  assertReleaseContext,
  isReleaseRunPath,
  assertNativeCI,
  assertNativeJob,
  compareVersions,
} = require('./policy.cjs');
const prefix = `/repos/${adapter.repository}`;

async function authorize(github, context) {
  assertReleaseContext(context);
  for (const actor of new Set([context.actor, context.triggeringActor])) {
    check(/^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(actor), 'Invalid GitHub actor');
    const user = await github.request(
      'GET',
      `${prefix}/collaborators/${encodeURIComponent(actor)}/permission`
    );
    check(user.permission === 'admin', `${actor} must have repository admin permission`);
  }
}

async function nativeCI(github, sha) {
  check(/^[a-f0-9]{40}$/.test(sha), 'Native CI requires an exact source SHA');
  const workflow = adapter.nativeWorkflow.split('/').pop();
  const { workflow_runs: runs } = await github.request(
    'GET',
    `${prefix}/actions/workflows/${workflow}/runs?head_sha=${sha}&branch=${adapter.branch}&per_page=100`
  );
  const run = assertNativeCI(runs, sha);
  const { jobs } = await github.request('GET', `${prefix}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  const job = assertNativeJob(jobs, sha);
  return { id: run.id, run: run.html_url, job: job.html_url };
}

// A version that is already public keeps the native CI run its publish run recorded in the manifest.
// A manifest without a well-formed record looks the run up by source commit.
async function recordedNativeCI(github, manifest) {
  const record = manifest.nativeCI;
  const run = `https://github.com/${adapter.repository}/actions/runs/${record?.id}`;
  if (
    Number.isSafeInteger(record?.id) &&
    record.id > 0 &&
    record.run === run &&
    typeof record.job === 'string' &&
    record.job.startsWith(`${run}/job/`)
  )
    return record;
  return nativeCI(github, manifest.sourceSha);
}

async function checkSourceRun(github, runId) {
  check(/^[1-9]\d*$/.test(runId), 'Resume requires a numeric source_run_id');
  const run = await github.request('GET', `${prefix}/actions/runs/${runId}`);
  check(
    run.event === 'workflow_dispatch' &&
      run.head_branch === adapter.branch &&
      isReleaseRunPath(run.path) &&
      run.repository.full_name === adapter.repository &&
      run.head_repository.full_name === adapter.repository &&
      run.status === 'completed',
    'Resume source must be a completed upstream master release workflow'
  );
  const artifacts = [];
  for (let page = 1; ; page++) {
    const batch = await github.request(
      'GET',
      `${prefix}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`
    );
    artifacts.push(...batch.artifacts);
    if (batch.artifacts.length < 100) break;
  }
  const candidates = artifacts
    .filter((item) => new RegExp(`^release-${runId}-[1-9]\\d*$`).test(item.name) && !item.expired)
    .sort((a, b) => Number(b.id) - Number(a.id));
  check(candidates.length, 'No retained release artifact; automatic resume is unavailable');
  return { run, artifact: candidates[0] };
}

async function ensureBranch(github, name, sha) {
  const endpoint = `${prefix}/git/ref/heads/${name}`;
  const existing = await github.request('GET', endpoint, undefined, { allow404: true });
  if (existing) {
    check(
      existing.object.sha === sha,
      `Release branch ${name} already points to a different commit`
    );
    return;
  }
  await github.request('POST', `${prefix}/git/refs`, { ref: `refs/heads/${name}`, sha });
}

async function ensureTag(github, tag, sha) {
  const existing = await github.request('GET', `${prefix}/git/ref/tags/${tag}`, undefined, {
    allow404: true,
  });
  if (existing) {
    const target =
      existing.object.type === 'tag'
        ? await github.request('GET', `${prefix}/git/tags/${existing.object.sha}`)
        : existing;
    check(target.object.sha === sha, `Tag ${tag} already points to a different commit`);
    return;
  }
  const object = await github.request('POST', `${prefix}/git/tags`, {
    tag,
    message: tag,
    object: sha,
    type: 'commit',
  });
  await github.request('POST', `${prefix}/git/refs`, { ref: `refs/tags/${tag}`, sha: object.sha });
}

async function ensureRelease(github, manifest, notes) {
  const pkg = manifest.packages[0];
  const existing = await github.request(
    'GET',
    `${prefix}/releases/tags/${pkg.version}`,
    undefined,
    { allow404: true }
  );
  if (existing) {
    check(
      !existing.draft && existing.prerelease === pkg.version.includes('-'),
      'Existing GitHub release has conflicting state'
    );
    return existing;
  }
  // Resuming an old release must never replace a newer GitHub "latest" release.
  const latest = await github.request('GET', `${prefix}/releases/latest`, undefined, {
    allow404: true,
  });
  let makeLatest = pkg.npmTag === 'latest';
  if (makeLatest && latest) {
    try {
      makeLatest = compareVersions(pkg.version, latest.tag_name) > 0;
    } catch {
      makeLatest = false;
    }
  }
  return github.request('POST', `${prefix}/releases`, {
    tag_name: pkg.version,
    target_commitish: manifest.sourceSha,
    name: pkg.version,
    body: notes,
    draft: false,
    prerelease: pkg.version.includes('-'),
    make_latest: makeLatest ? 'true' : 'false',
  });
}

// Body of the version PR: what was published, where to check it, and what merging changes.
function pullRequestBody(manifest, releaseUrl, notes) {
  const pkg = manifest.packages[0];
  const repo = `https://github.com/${adapter.repository}`;
  const npm = (item) => `https://www.npmjs.com/package/${item.name}/v/${item.version}`;
  const rows = [
    ...manifest.packages.map((item, index) => [
      index ? '' : 'Package',
      `[\`${item.name}@${item.version}\`](${npm(item)}), dist-tag \`${item.npmTag}\``,
    ]),
    ['Source', `[\`${manifest.sourceSha.slice(0, 9)}\`](${repo}/commit/${manifest.sourceSha}) on \`${adapter.branch}\``],
    ['Release notes', `[${pkg.version}](${releaseUrl})`],
    manifest.nativeCI?.job && ['iOS e2e', `[m1max farm, passed](${manifest.nativeCI.job})`],
    ['Publish', `[release run](${repo}/actions/runs/${manifest.runId}), npm trusted publishing (OIDC), SLSA provenance`],
  ].filter(Boolean);
  const table = rows.map(([key, value]) => `| ${key} | ${value} |`);
  table.splice(1, 0, '|---|---|');
  const integrity = manifest.packages.filter((item) => item.integrity)
    .map((item) => `npm integrity${manifest.packages.length > 1 ? ` of \`${item.name}\`` : ''}: \`${item.integrity}\``);
  // Release notes without their title and source lines, one heading level down.
  const start = notes.indexOf('\n## ');
  const changes = start < 0 ? '' : notes.slice(start + 1).replace(/^#/gm, '##').trim();
  const updated = manifest.documentationVersion
    ? `\`version\` and the versioned documentation (${manifest.documentationVersion})`
    : '`version`';
  return [
    `Records the published release **${pkg.version}** in the repository.`,
    table.join('\n'),
    ...integrity,
    ...(changes ? [`## Changes${manifest.previousTag ? ` since ${manifest.previousTag}` : ''}`, changes] : []),
    '## Install',
    `\`\`\`sh\nnpm install --save-dev ${pkg.name}@${pkg.npmTag}\n\`\`\``,
    '## This pull request',
    `Sets ${updated} to \`${pkg.version}\`. The head commit is the one the release run packed and published.`,
  ].join('\n\n') + '\n';
}

async function ensurePullRequest(github, manifest, body = '') {
  const pkg = manifest.packages[0];
  const branch = `ci/update-version-${pkg.version}`;
  const results = await github.request(
    'GET',
    `${prefix}/pulls?state=all&head=${adapter.repository.split('/')[0]}:${branch}&base=${adapter.branch}&per_page=100`
  );
  const existing = results.find((pr) => pr.head.ref === branch && pr.base.ref === adapter.branch);
  let pr = existing;
  if (existing) {
    check(
      existing.head.sha === manifest.releaseSha,
      'Version PR no longer matches the release commit'
    );
    check(
      existing.state === 'open' || existing.merged_at,
      'Version PR was closed without merging; resolve it manually'
    );
  } else {
    pr = await github.request('POST', `${prefix}/pulls`, {
      title: `Release: update version to ${pkg.version}`,
      head: branch,
      base: adapter.branch,
      body,
    });
  }
  const label = await github.request('GET', `${prefix}/labels/${adapter.label}`, undefined, {
    allow404: true,
  });
  if (!label)
    await github.request('POST', `${prefix}/labels`, {
      name: adapter.label,
      color: '0e8a16',
      description: 'Release metadata and publishing',
    });
  await github.request('POST', `${prefix}/issues/${pr.number}/labels`, { labels: [adapter.label] });
  return pr;
}

module.exports = {
  prefix,
  authorize,
  nativeCI,
  recordedNativeCI,
  checkSourceRun,
  ensureBranch,
  ensureTag,
  ensureRelease,
  ensurePullRequest,
  pullRequestBody,
};
