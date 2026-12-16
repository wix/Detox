const fs = require('node:fs');
const path = require('node:path');
const adapter = require('./detox.cjs');
const { check, compareVersions, createPlan, isReleaseRunPath, previousTag } = require('./policy.cjs');
const { githubClient, registryVersion } = require('./http.cjs');
const {
  prefix,
  authorize,
  nativeCI,
  checkSourceRun,
  ensureTag,
  ensureRelease,
  ensurePullRequest,
  pullRequestBody,
} = require('./github.cjs');
const { exec, integrity, pack, readManifest, verifyReleaseCommit } = require('./artifact.cjs');
const { renderNotes } = require('./notes.cjs');
const { publishPackages, waitUntilVisible } = require('./publication.cjs');

const directory = path.resolve(process.env.RELEASE_DIR || '.release-artifacts');
const context = {
  repository: process.env.GITHUB_REPOSITORY,
  ref: process.env.GITHUB_REF,
  event: process.env.GITHUB_EVENT_NAME,
  sha: process.env.GITHUB_SHA,
  runId: process.env.GITHUB_RUN_ID,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  actor: process.env.GITHUB_ACTOR,
  triggeringActor: process.env.GITHUB_TRIGGERING_ACTOR,
};

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function readPlan() {
  return JSON.parse(fs.readFileSync(path.join(directory, 'plan.json'), 'utf8'));
}

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function guard(github, publishing = false) {
  await authorize(github, context);
  check(
    ['dry-run', 'publish', 'resume'].includes(process.env.RELEASE_OPERATION),
    'Invalid operation'
  );
  if (publishing || process.env.RELEASE_OPERATION !== 'dry-run') {
    check(
      process.env.RELEASE_PUBLISH_ENABLED === 'true',
      'Set repository variable RELEASE_PUBLISH_ENABLED=true after configuring npm trust and the release environment'
    );
  }
}

async function verifyOrigin(github, manifest) {
  const run = await github.request('GET', `${prefix}/actions/runs/${manifest.runId}`);
  check(
    run.event === 'workflow_dispatch' &&
      isReleaseRunPath(run.path) &&
      run.head_branch === adapter.branch &&
      run.repository.full_name === adapter.repository &&
      run.head_repository.full_name === adapter.repository &&
      run.head_sha === manifest.sourceSha &&
      run.actor.login === manifest.actor &&
      Number(run.run_attempt) >= Number(manifest.runAttempt),
    'Artifact does not match its originating release workflow'
  );
  exec('git', ['merge-base', '--is-ancestor', manifest.sourceSha, context.sha]);
}

async function verifiedArtifact(github) {
  await guard(github, true);
  const manifest = readManifest(directory, { publishing: true });
  await verifyOrigin(github, manifest);
  await nativeCI(github, manifest.sourceSha);
  verifyReleaseCommit(manifest, directory);
  return manifest;
}

async function plan(github) {
  await guard(github);
  check(
    exec('git', ['rev-parse', 'HEAD']).trim() === context.sha,
    'Checkout differs from workflow source SHA'
  );
  const current = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const latest = await registryVersion(adapter.packages[0].name, 'latest');
  const manifest = createPlan(
    {
      operation: process.env.RELEASE_OPERATION,
      kind: process.env.RELEASE_KIND,
      version: process.env.RELEASE_VERSION,
      npmTag: process.env.RELEASE_NPM_TAG,
    },
    context,
    current.version,
    latest.version
  );
  const pkg = manifest.packages[0];
  for (const { name, version: selected } of manifest.packages) {
    const existing = await registryVersion(name, selected, { allow404: true });
    check(
      !existing,
      `${name}@${selected} already exists. Use resume with the original publishing run.`
    );
  }
  try {
    manifest.nativeCI = await nativeCI(github, context.sha);
  } catch (error) {
    if (manifest.operation !== 'dry-run') throw error;
    summary(
      `Native CI is not ready for publication: ${error.message}. This dry run only verifies package preparation.`
    );
  }
  manifest.previousTag = previousTag(exec('git', ['tag', '--merged', context.sha]).trim().split('\n'), pkg.version);
  check(
    manifest.previousTag,
    'No preceding reachable stable tag; define the initial release baseline before publishing'
  );
  writeJSON(path.join(directory, 'plan.json'), manifest);
  output('documentation_version', manifest.documentationVersion);
  // The release ships the iOS artifacts of this farm run: the ones the e2e tests ran on.
  output('native_run_id', manifest.nativeCI?.id || '');
  summary(
    `Planned ${manifest.packages.map((item) => item.name).join(', ')}@${pkg.version} → ${pkg.npmTag}\n\nSource: ${manifest.sourceSha}\n\nOperation: ${manifest.operation}`
  );
}

function setVersion() {
  const manifest = readPlan();
  for (const file of adapter.versionFiles) {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    pkg.version = manifest.packages[0].version;
    writeJSON(file, pkg);
  }
  const docs = manifest.documentationVersion;
  if (docs) {
    // Docusaurus refuses to overwrite a version, so the major's snapshot is replaced.
    fs.rmSync(`website/versioned_docs/version-${docs}`, { recursive: true, force: true });
    fs.rmSync(`website/versioned_sidebars/version-${docs}-sidebars.json`, { force: true });
    const versions = JSON.parse(fs.readFileSync('website/versions.json', 'utf8'));
    writeJSON(
      'website/versions.json',
      versions.filter((item) => item !== docs)
    );
    exec('corepack', ['yarn', 'workspace', 'website', 'docusaurus', 'docs:version', docs], {
      stdio: 'inherit',
    });
  }
}

async function prepareArtifact(github) {
  const manifest = readPlan();
  await guard(github);
  const pkg = manifest.packages[0];
  // Exclude untracked build output; only explicit version/documentation paths may
  // enter the release commit. The bundle verifier checks the resulting diff again.
  exec('git', ['add', '--', ...adapter.versionFiles]);
  if (manifest.documentationVersion) {
    exec('git', [
      'add',
      '--all',
      '--',
      'website/versions.json',
      'website/versioned_docs',
      'website/versioned_sidebars',
    ]);
  }
  const date = exec('git', ['show', '-s', '--format=%cI', manifest.sourceSha]).trim();
  exec(
    'git',
    [
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit',
      '--allow-empty',
      '--no-verify',
      '-m',
      `Release ${pkg.version}`,
    ],
    {
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }
  );
  manifest.releaseSha = exec('git', ['rev-parse', 'HEAD']).trim();
  check(
    !exec('git', ['status', '--porcelain', '--untracked-files=all']).trim(),
    'Build/install changed files outside the permitted release commit'
  );
  const packed = pack(directory);
  manifest.packages.forEach((item, index) => {
    check(
      packed[index].name === item.name && packed[index].version === item.version,
      `Packed ${packed[index].name}@${packed[index].version} differs from the plan`
    );
    Object.assign(item, packed[index]);
  });
  check(
    !exec('git', ['status', '--porcelain', '--untracked-files=all']).trim(),
    'Packing changed source files; refusing to release an uncommitted tree'
  );
  exec('git', [
    'bundle',
    'create',
    path.join(directory, 'release.bundle'),
    'HEAD',
    `^${manifest.sourceSha}`,
  ]);
  const commits = exec('git', [
    'log',
    '--reverse',
    '--format=%H %s',
    `${manifest.previousTag}..${manifest.sourceSha}`,
  ])
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ sha: line.slice(0, 40), subject: line.slice(41) }));
  for (const commit of commits) {
    // The merged PR supplies the link and the author's GitHub login.
    const prs = await github.request('GET', `${prefix}/commits/${commit.sha}/pulls?per_page=100`);
    commit.pr = prs.find((pr) => pr.merged_at && pr.base.repo.full_name === adapter.repository);
  }
  const notes = renderNotes({
    version: pkg.version,
    previousTag: manifest.previousTag,
    sourceSha: manifest.sourceSha,
    commits,
  });
  fs.writeFileSync(path.join(directory, 'notes.md'), notes);
  manifest.files = Object.fromEntries(
    ['notes.md', 'release.bundle'].map((file) => [file, integrity(path.join(directory, file))])
  );
  writeJSON(path.join(directory, 'manifest.json'), manifest);
  fs.unlinkSync(path.join(directory, 'plan.json'));
  readManifest(directory);
  verifyReleaseCommit(manifest, directory);
  summary(
    `Prepared ${manifest.packages
      .map((item) => `${item.filename} (${item.integrity})`)
      .join(', ')}\n\nRelease commit: ${manifest.releaseSha}\n\n${notes}`
  );
}

async function record(github) {
  const manifest = await verifiedArtifact(github);
  if (manifest.kind === 'snapshot') return;
  const branch = `ci/update-version-${manifest.packages[0].version}`;
  const existing = await github.request('GET', `${prefix}/git/ref/heads/${branch}`, undefined, {
    allow404: true,
  });
  if (existing) {
    check(
      existing.object.sha === manifest.releaseSha,
      `Release branch ${branch} conflicts with this artifact`
    );
    return;
  }
  // Supply Git authentication only to this process, never in the remote URL or
  // persistent git config. No force push and no branch-protection bypass.
  exec('git', ['push', 'origin', `${manifest.releaseSha}:refs/heads/${branch}`], {
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(
        `x-access-token:${process.env.GH_TOKEN}`
      ).toString('base64')}`,
    },
  });
}

async function publish(github) {
  const manifest = await verifiedArtifact(github);
  check(
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    'Publishing requires GitHub OIDC credentials (id-token: write)'
  );
  // 11.21.0 is the first npm that runs `npm dist-tag` with trusted publishing.
  check(
    compareVersions(exec('npm', ['--version']).trim(), '11.21.0') >= 0,
    'Trusted publishing with dist-tag requires npm >=11.21.0'
  );
  const npmrc = path.join(directory, 'oidc.npmrc');
  fs.writeFileSync(npmrc, 'registry=https://registry.npmjs.org/\n');
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: npmrc };
  delete env.NPM_TOKEN;
  delete env.NODE_AUTH_TOKEN;
  await publishPackages(manifest.packages, {
    lookup: (name, selected) => registryVersion(name, selected, { allow404: true }),
    report: summary,
    prereleaseTags: adapter.prereleaseTags,
    tag: async (pkg, tag) => {
      exec('npm', ['dist-tag', 'add', `${pkg.name}@${pkg.version}`, tag], {
        cwd: directory,
        env,
        stdio: 'inherit',
      });
    },
    publish: async (pkg) => {
      check(
        context.sha === manifest.sourceSha,
        'An unpublished version must run at its original source SHA for npm provenance. Re-run failed jobs of the original publishing run.'
      );
      exec(
        'npm',
        [
          'publish',
          path.join(directory, pkg.filename),
          '--ignore-scripts',
          '--access',
          'public',
          '--tag',
          pkg.npmTag,
        ],
        { cwd: directory, env, stdio: 'inherit' }
      );
    },
  });
}

async function finalize(github) {
  const manifest = await verifiedArtifact(github);
  for (const pkg of manifest.packages) {
    check(
      (await waitUntilVisible(pkg, (name, selected) =>
        registryVersion(name, selected, { allow404: true })
      )) === 'complete',
      'Cannot finalize an unpublished package'
    );
  }
  if (manifest.kind === 'snapshot') {
    summary('Snapshot publication verified; no Git tag or version PR is created.');
    return;
  }
  const pkg = manifest.packages[0];
  // The release commit exists only on the squash-merged version PR branch; tag the master commit that was built and published.
  await ensureTag(github, pkg.version, manifest.sourceSha);
  const notes = fs.readFileSync(path.join(directory, 'notes.md'), 'utf8');
  const release = await ensureRelease(github, manifest, notes);
  if (pkg.version.includes('-')) {
    // A prerelease changes only `version`, which no release step reads: its release commit stays unmerged.
    const branch = `ci/update-version-${pkg.version}`;
    await github.request('DELETE', `${prefix}/git/refs/heads/${branch}`, undefined, { allow404: true });
    summary(`Release: ${release.html_url}`);
    return;
  }
  const pr = await ensurePullRequest(github, manifest, pullRequestBody(manifest, release.html_url, notes));
  summary(`Release: ${release.html_url}\n\nVersion/documentation PR: ${pr.html_url}`);
}

async function main() {
  const command = process.argv[2];
  if (command === 'pack-check') {
    for (const pkg of pack(directory)) summary(`Verified package ${pkg.filename} (${pkg.integrity})`);
    return;
  }
  if (command === 'set-version') {
    setVersion();
    return;
  }
  const github = githubClient(process.env.GH_TOKEN);
  if (command === 'authorize') return guard(github);
  if (command === 'plan') return plan(github);
  if (command === 'prepare-artifact') return prepareArtifact(github);
  if (command === 'record') return record(github);
  if (command === 'publish') return publish(github);
  if (command === 'finalize') return finalize(github);
  if (command === 'resume-info') {
    await guard(github, true);
    const { artifact } = await checkSourceRun(github, process.env.RELEASE_SOURCE_RUN_ID);
    output('artifact_id', artifact.id);
    output('source_run_id', process.env.RELEASE_SOURCE_RUN_ID);
    return;
  }
  if (command === 'verify-resume') {
    const manifest = await verifiedArtifact(github);
    check(
      manifest.runId === process.env.RELEASE_SOURCE_RUN_ID,
      'Resume artifact belongs to a different run'
    );
    summary(
      `Resuming ${manifest.packages[0].version} from run ${manifest.runId}; new version/docs inputs are ignored.`
    );
    return;
  }
  throw new Error(`Unknown release command: ${command}`);
}

main().catch((error) => {
  // Child-process errors may embed command output. Print the message only; never
  // serialize environment or the entire error object.
  console.error(error.message);
  process.exitCode = 1;
});
