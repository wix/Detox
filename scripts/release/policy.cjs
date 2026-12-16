const adapter = require('./detox.cjs');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function version(value) {
  check(typeof value === 'string' && value.length <= 128, 'Version must be a short semver string');
  // Build metadata is intentionally unsupported: npm cannot distinguish versions
  // solely by build metadata, which would make release identity ambiguous.
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?$/.exec(value);
  check(match, `Invalid version: ${value}`);
  const core = match.slice(1, 4).map(Number);
  check(core.every(Number.isSafeInteger), 'Version components exceed the safe integer range');
  const pre = match[4] ? match[4].split('.') : [];
  check(
    pre.every((part) => !/^0\d+$/.test(part)),
    'Numeric prerelease identifiers cannot have leading zeros'
  );
  return { core, pre };
}

function compareVersions(a, b) {
  const left = version(a);
  const right = version(b);
  const compare = (x, y) => (x === y ? 0 : x < y ? -1 : 1);
  for (let i = 0; i < 3; i++) {
    const result = compare(left.core[i], right.core[i]);
    if (result) return result;
  }
  if (!left.pre.length || !right.pre.length) return compare(!left.pre.length, !right.pre.length);
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    if (left.pre[i] === undefined) return -1;
    if (right.pre[i] === undefined) return 1;
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    return nx && ny ? compare(BigInt(x), BigInt(y)) : nx !== ny ? (nx ? -1 : 1) : compare(x, y);
  }
  return 0;
}

function assertReleaseContext(context) {
  check(context.repository === adapter.repository, 'Release must run in the upstream repository');
  check(context.ref === `refs/heads/${adapter.branch}`, 'Release must run from master');
  check(context.event === 'workflow_dispatch', 'Release requires workflow_dispatch');
  check(/^[a-f0-9]{40}$/.test(context.sha), 'Expected an immutable source SHA');
  check(
    /^[1-9]\d*$/.test(context.runId) && /^[1-9]\d*$/.test(context.runAttempt),
    'Invalid workflow run identity'
  );
  check(context.actor && context.triggeringActor, 'Missing workflow actor');
}

function isReleaseRunPath(path) {
  return [
    adapter.workflow,
    `${adapter.workflow}@${adapter.branch}`,
    `${adapter.workflow}@refs/heads/${adapter.branch}`,
  ].includes(path);
}

// The newest completed farm run of the source commit on master governs, even when an
// older one succeeded. Pull request runs do not count: they test a merge commit.
function assertNativeCI(runs, sha) {
  check(/^[a-f0-9]{40}$/.test(sha), 'Native CI requires an exact source SHA');
  check(Array.isArray(runs), 'Invalid workflow runs response');
  const run = runs.find(
    (item) =>
      item.status === 'completed' &&
      item.head_sha === sha &&
      item.path === adapter.nativeWorkflow &&
      ['push', 'workflow_dispatch'].includes(item.event) &&
      item.head_branch === adapter.branch &&
      item.repository?.full_name === adapter.repository &&
      item.head_repository?.full_name === adapter.repository
  );
  check(run?.conclusion === 'success', `Required native CI ${adapter.nativeWorkflow} has not succeeded for ${sha}`);
  return run;
}

// A successful run may still have skipped the farm job; require that job itself.
// Two jobs carry its name: the farm run and its reuse for the same tree. One of them is skipped.
function assertNativeJob(jobs, sha) {
  check(Array.isArray(jobs), 'Invalid workflow jobs response');
  const job = jobs.find((item) => item.name === adapter.nativeJob && item.conclusion === 'success');
  check(
    job?.conclusion === 'success' && job.head_sha === sha,
    `Native CI job "${adapter.nativeJob}" did not pass for ${sha}`
  );
  return job;
}

function createPlan(inputs, context, packageVersion, latest) {
  assertReleaseContext(context);
  check(['dry-run', 'publish'].includes(inputs.operation), 'Invalid preparation operation');
  check(['release', 'snapshot'].includes(inputs.kind), 'Invalid release kind');
  version(packageVersion);
  version(latest);
  let selected = inputs.version || '';
  if (inputs.kind === 'snapshot') {
    check(
      inputs.npmTag === 'snapshot' && !selected,
      'Snapshots require tag snapshot and an empty version input'
    );
    const base = compareVersions(packageVersion, latest) > 0 ? packageVersion : latest;
    selected = `${version(base).core.join('.')}-snapshot.gha.${context.runId}`;
  } else {
    const parsed = version(selected);
    check(
      ['latest', ...adapter.prereleaseTags].includes(inputs.npmTag),
      `Releases require latest or one of ${adapter.prereleaseTags.join(', ')}`
    );
    check(
      inputs.npmTag === 'latest' || parsed.pre.length > 0,
      'A stable version goes to latest'
    );
    check(compareVersions(selected, latest) > 0, 'A new release must be newer than npm latest');
  }
  const documentationVersion = adapter.documentationVersion(selected, inputs.npmTag);
  return {
    schema: 1,
    repository: adapter.repository,
    workflow: adapter.workflow,
    operation: inputs.operation,
    kind: inputs.kind,
    sourceSha: context.sha,
    runId: context.runId,
    runAttempt: context.runAttempt,
    actor: context.actor,
    documentationVersion,
    packages: adapter.packages.map(({ name }) => ({ name, version: selected, npmTag: inputs.npmTag })),
  };
}

function validateManifest(manifest, { publishing = false } = {}) {
  check(
    manifest.schema === 1 &&
      manifest.repository === adapter.repository &&
      manifest.workflow === adapter.workflow,
    'Artifact is not a Detox release manifest'
  );
  check(
    manifest.documentationVersion === '' || /^[1-9]\d*\.x$/.test(manifest.documentationVersion),
    'Invalid artifact documentation version'
  );
  check(['dry-run', 'publish'].includes(manifest.operation), 'Invalid artifact operation');
  if (publishing)
    check(
      manifest.operation === 'publish',
      'A dry-run artifact cannot be published; start a publish run'
    );
  check(['release', 'snapshot'].includes(manifest.kind), 'Invalid artifact release kind');
  check(
    /^[a-f0-9]{40}$/.test(manifest.sourceSha) && /^[a-f0-9]{40}$/.test(manifest.releaseSha),
    'Invalid artifact commit'
  );
  check(
    /^[1-9]\d*$/.test(manifest.runId) && /^[1-9]\d*$/.test(manifest.runAttempt),
    'Invalid artifact run'
  );
  check(
    Array.isArray(manifest.packages) &&
      manifest.packages.map((pkg) => pkg.name).join() ===
        adapter.packages.map((pkg) => pkg.name).join(),
    'Unexpected packages in release artifact'
  );
  check(
    manifest.packages.every((pkg) => pkg.version === manifest.packages[0].version),
    'Detox packages must share one version'
  );
  for (const pkg of manifest.packages) {
    const parsed = version(pkg.version);
    check(
      // npm pack names @scope/name tarballs scope-name-<version>.tgz
      pkg.filename === `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`,
      'Unexpected package artifact filename'
    );
    check(/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity), 'Invalid package integrity');
    check(
      manifest.kind === 'snapshot'
        ? pkg.npmTag === 'snapshot' && pkg.version.endsWith(`-snapshot.gha.${manifest.runId}`)
        : pkg.npmTag === 'latest' ||
            (adapter.prereleaseTags.includes(pkg.npmTag) && parsed.pre.length > 0),
      'Artifact version/channel mismatch'
    );
  }
  return manifest;
}

function publicationState(pkg, published) {
  if (published === null) return 'publish';
  check(
    published.name === pkg.name &&
      published.version === pkg.version &&
      published.dist?.integrity === pkg.integrity,
    `Conflicting npm package ${pkg.name}@${pkg.version}; refusing to republish or increment`
  );
  return 'complete';
}

// The tag the release notes start from. A prerelease lists the changes since the newest earlier
// release of any kind, a stable release the changes since the previous stable one.
function previousTag(tags, selected) {
  const prerelease = version(selected).pre.length > 0;
  const earlier = tags.filter((tag) => {
    try {
      return (prerelease || !version(tag).pre.length) && compareVersions(tag, selected) < 0;
    } catch {
      return false;
    }
  });
  return earlier.sort(compareVersions).at(-1) || '';
}

module.exports = {
  previousTag,
  check,
  version,
  compareVersions,
  assertReleaseContext,
  isReleaseRunPath,
  assertNativeCI,
  assertNativeJob,
  createPlan,
  validateManifest,
  publicationState,
};
