const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const adapter = require('./detox.cjs');
const { check, compareVersions, createPlan, isReleaseRunPath, previousTag } = require('./policy.cjs');
const { githubClient, registryVersion, registryVersions } = require('./http.cjs');
const {
  prefix,
  authorize,
  nativeCI,
  recordedNativeCI,
  checkSourceRun,
  ensureTag,
  ensureRelease,
  ensurePullRequest,
  pullRequestBody,
} = require('./github.cjs');
const { exec, integrity, pack, readManifest, verifyReleaseCommit } = require('./artifact.cjs');
const { renderNotes } = require('./notes.cjs');
const { lineTag, moveLineTags, requireStagingOperation, stageOutcome, stagePackages, waitUntilVisible } = require('./publication.cjs');
const { REPORT_FILE, sbomOfTarball, writeEvidence } = require('./evidence.cjs');
const { SBOM_FILE, componentsFromSbom, sameComponents } = require('./components.cjs');
const { printResults, runGate, verifyBinding } = require('./publish-gate.cjs');
const { currentOnLine, digestKey, farmVersion, findPending, withEvidenceSection } = require('./follow-up.cjs');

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

// The follow-up runs on a schedule, so no actor starts it. Its trust anchor is the artifact: the
// originating run was started by an admin, ran on master, and its attestation is verified again.
// It uses the native CI run recorded by the publish run.
async function verifiedArtifact(github, { followUp = false } = {}) {
  if (followUp) {
    check(
      process.env.RELEASE_PUBLISH_ENABLED === 'true',
      'Set repository variable RELEASE_PUBLISH_ENABLED=true after configuring npm trust and the release environment'
    );
  } else {
    await guard(github, true);
  }
  const manifest = readManifest(directory, { publishing: true });
  await verifyOrigin(github, manifest);
  await (followUp ? recordedNativeCI(github, manifest) : nativeCI(github, manifest.sourceSha));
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

// Credentials for npm come from GitHub OIDC only.
function oidcEnvironment() {
  check(
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    'npm trusted publishing requires GitHub OIDC credentials (id-token: write)'
  );
  fs.mkdirSync(directory, { recursive: true });
  const npmrc = path.join(directory, 'oidc.npmrc');
  fs.writeFileSync(npmrc, 'registry=https://registry.npmjs.org/\n');
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: npmrc };
  delete env.NPM_TOKEN;
  delete env.NODE_AUTH_TOKEN;
  return env;
}

// 11.15.0 is the first npm with `npm stage`; 11.21.0 is the first that runs `npm dist-tag` with OIDC.
function requireNpm(minimum) {
  check(
    compareVersions(exec('npm', ['--version']).trim(), minimum) >= 0,
    `This step requires npm >=${minimum}`
  );
}

const STAGE_PROCEDURE = (id, name) => [
  `1. Run \`node scripts/release/verify-staged.cjs ${id || '<stage-id>'}\`. It compares the staged bytes with the evidence report.`,
  `2. Approve with two-factor authentication: \`npm stage approve ${id || '<stage-id>'}\`, or Approve in the staged packages of the package page on npmjs.com.`,
  ...(id ? [] : [`The stage id is listed by \`npm stage list ${name}\`.`]),
];

// Runs `npm stage publish` for one tarball and returns the outcome. The job does not fail once the
// version is staged, so a re-run never stages it twice.
function stageTarball(pkg, env) {
  const file = path.join(directory, pkg.filename);
  check(integrity(file) === pkg.integrity, `The tarball of ${pkg.name} changed after the gate passed`);
  const result = spawnSync(
    'npm',
    ['stage', 'publish', file, '--ignore-scripts', '--access', 'public', '--tag', pkg.npmTag, '--provenance'],
    { cwd: directory, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  );
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  const outcome = stageOutcome(result, `${pkg.name}@${pkg.version}`, { resume: process.env.RELEASE_OPERATION === 'resume' });
  if (outcome.state === 'already') {
    console.log(`::warning::${pkg.name}@${pkg.version} was staged by an earlier run; this run did not hand npm the file`);
    summary(
      [
        `${pkg.name}@${pkg.version} was staged by an earlier run. This run did not hand npm the file. Before approval, run the check of the staged bytes:`,
        ...STAGE_PROCEDURE('', pkg.name),
      ].join('\n')
    );
  } else if (!outcome.id) {
    console.log(`::warning::npm stage publish printed no stage id for ${pkg.name}@${pkg.version}`);
    summary(`${pkg.name}@${pkg.version} is staged, and npm printed no stage id. List the id with \`npm stage list ${pkg.name}\`.`);
  }
  return outcome;
}

async function publish(github) {
  requireStagingOperation(process.env.RELEASE_OPERATION);
  const manifest = await verifiedArtifact(github);
  // The gate runs before the first npm command and has no switch.
  printResults(await runGate(directory, manifest));
  requireNpm('11.15.0');
  const env = oidcEnvironment();
  let id = '';
  let already = false;
  const states = await stagePackages(manifest.packages, {
    lookup: (name, selected) => registryVersion(name, selected, { allow404: true }),
    report: summary,
    stage: async (pkg) => {
      check(
        context.sha === manifest.sourceSha,
        'An unpublished version must run at its original source SHA for npm provenance. Re-run failed jobs of the original publishing run.'
      );
      const outcome = stageTarball(pkg, env);
      id = outcome.id || id;
      already ||= outcome.state === 'already';
    },
  });
  output('state', states.every((item) => item.state === 'public') ? 'public' : already ? 'already' : 'staged');
  output('stage_id', id);
}

// Checks the staged file as a consumer gets it: installed into an empty project it brings one
// package, and that package carries the component list of the report.
function installProbe(manifest) {
  const pkg = manifest.packages[0];
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'release-install-'));
  try {
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"install-probe","version":"1.0.0","private":true}\n');
    exec('npm', ['install', path.join(directory, pkg.filename), '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: project,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const modules = path.join(project, 'node_modules');
    const names = fs
      .readdirSync(modules)
      .filter((entry) => !entry.startsWith('.'))
      .flatMap((entry) => (entry.startsWith('@') ? fs.readdirSync(path.join(modules, entry)).map((item) => `${entry}/${item}`) : [entry]));
    check(names.join() === pkg.name, `Installing the tarball must bring exactly ${pkg.name}, found: ${names.join(', ')}`);
    const installed = JSON.parse(fs.readFileSync(path.join(modules, pkg.name, SBOM_FILE), 'utf8'));
    return componentsFromSbom(installed);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

// Installs the tarball that the publish job handed to npm and checks it against the evidence.
// npm does not let a CI job read staged bytes; `verify-staged.cjs` does that for a maintainer.
async function checkTarball(github) {
  const manifest = await verifiedArtifact(github);
  const pkg = manifest.packages[0];
  const gated = await runGate(directory, manifest);
  printResults(gated);
  const components = installProbe(manifest);
  check(
    sameComponents(components, gated[0].report.components),
    'The installed component list differs from the evidence report'
  );
  const state = process.env.STAGE_STATE;
  const id = process.env.STAGE_ID || '';
  if (state === 'public') {
    summary(`${pkg.name}@${pkg.version} is public. The tarball of the run passed the gate and the install check.`);
    return;
  }
  const lines = [
    `### ${pkg.name}@${pkg.version} is staged`,
    '',
    `The version is not public. The tarball handed to npm (${pkg.integrity}) passed the publish gate and an install check: one package, ${components.length} bundled components.`,
    '',
    'To publish it:',
    '',
    ...STAGE_PROCEDURE(id, pkg.name),
    '',
    'A scheduled run of this workflow completes the release after the version is public: it checks the public tarball, creates the Git tag and the GitHub release with the evidence, and updates the farm.',
  ];
  if (state === 'already') {
    console.log(`::warning::This run did not hand npm the file; run verify-staged.cjs before approval`);
    lines.splice(4, 0, 'This run did not hand npm the file: the version was staged by an earlier run. Step 1 is required before approval.', '');
  }
  summary(lines.join('\n'));
}

async function evidence() {
  const manifest = readManifest(directory);
  await writeEvidence(directory, manifest);
  output('key', digestKey(manifest.packages[0].integrity));
}

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

// The public versions without a completed GitHub release, as JSON for the complete job.
async function detect(github) {
  if (process.env.RELEASE_PUBLISH_ENABLED !== 'true') {
    console.log('Publishing is not enabled; nothing to complete.');
    return;
  }
  const only = process.env.RELEASE_OPERATION === 'complete' ? process.env.RELEASE_VERSION || '' : '';
  check(only === '' || VERSION_PATTERN.test(only), 'The version input is not a version');
  const name = adapter.packages[0].name;
  const workflow = path.basename(adapter.workflow);
  const { workflow_runs: runs } = await github.request(
    'GET',
    `${prefix}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=${adapter.branch}&status=completed&per_page=50`
  );
  const pending = await findPending(
    runs,
    {
      releaseAssets: async (version) => {
        const release = await github.request('GET', `${prefix}/releases/tags/${version}`, undefined, { allow404: true });
        return (release?.assets || []).map((asset) => asset.name);
      },
      publicInfo: async (version) => {
        const published = await registryVersion(name, version, { allow404: true });
        if (!published) return null;
        return { integrity: published.dist.integrity };
      },
      artifacts: async (runId) =>
        (await github.request('GET', `${prefix}/actions/runs/${runId}/artifacts?per_page=100`)).artifacts,
    },
    { only }
  );
  if (pending.length === 0) {
    console.log('No public version waits for completion.');
    return;
  }
  summary(`Completing ${pending.map((item) => `${name}@${item.version}`).join(', ')}.`);
  output('pending', JSON.stringify(pending));
}

async function downloadPublic(published) {
  const url = new URL(published.dist.tarball);
  check(url.protocol === 'https:' && url.hostname === 'registry.npmjs.org', 'Unexpected tarball location');
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  check(response.ok, `HTTP ${response.status} from ${url.host}`);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'release-public-')), path.basename(url.pathname));
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

// The published tarball is compared with the report and its attestation.
async function verifyPublic(manifest, report) {
  const pkg = manifest.packages[0];
  const published = await registryVersion(pkg.name, pkg.version);
  const file = await downloadPublic(published);
  const found = integrity(file);
  if (found !== report.tarball.sha512 || published.dist.integrity !== report.tarball.sha512) {
    const text = `${pkg.name}@${pkg.version}: the public tarball has sha512 ${found}; the registry lists ${published.dist.integrity}; the release evidence has ${report.tarball.sha512}`;
    console.log(`::error::${text}`);
    summary(
      [
        `### ${pkg.name}@${pkg.version} differs from its release evidence`,
        '',
        `- Version: ${pkg.version}`,
        `- Public tarball: ${found}`,
        `- Registry integrity: ${published.dist.integrity}`,
        `- Release evidence: ${report.tarball.sha512} (${report.run.url})`,
      ].join('\n')
    );
    throw new Error(`The public tarball of ${pkg.name}@${pkg.version} differs from its release evidence`);
  }
  verifyBinding({ tarball: file, report, expected: { name: pkg.name, version: pkg.version } });
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'release-signatures-'));
  try {
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"signature-probe","version":"1.0.0","private":true}\n');
    exec('npm', ['install', `${pkg.name}@${pkg.version}`, '--ignore-scripts', '--no-fund', '--no-audit'], {
      cwd: project,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    exec('npm', ['audit', 'signatures'], { cwd: project, stdio: 'inherit' });
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
  summary(`The public tarball of ${pkg.name}@${pkg.version} matches ${found}; attestations and registry signatures verified.`);
}

// Last step: the evidence assets mark the version as completed.
async function attachEvidence(github, manifest, release, report) {
  const pkg = manifest.packages[0];
  const sbom = path.join(directory, 'sbom.cdx.json');
  fs.writeFileSync(sbom, `${JSON.stringify(sbomOfTarball(path.join(directory, pkg.filename)), null, 2)}\n`);
  const body = withEvidenceSection(release.body, report);
  if (body !== release.body) await github.request('PATCH', `${prefix}/releases/${release.id}`, { body });
  exec(
    'gh',
    ['release', 'upload', pkg.version, sbom, path.join(directory, REPORT_FILE), '--clobber', '--repo', adapter.repository],
    { stdio: 'inherit' }
  );
}

// Completes one public version from the artifact in RELEASE_DIR. It needs no npm permission.
async function completeOne(github) {
  const manifest = await verifiedArtifact(github, { followUp: true });
  const pkg = manifest.packages[0];
  check(
    (await waitUntilVisible(pkg, (name, selected) => registryVersion(name, selected, { allow404: true }), {
      intervalMs: 30_000,
      attempts: 10,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    })) === 'complete',
    'Cannot complete a version that is not public'
  );
  const report = JSON.parse(fs.readFileSync(path.join(directory, REPORT_FILE), 'utf8'));
  await verifyPublic(manifest, report);
  if (manifest.kind === 'snapshot') {
    summary('Snapshot publication verified; no Git tag or version PR is created.');
    return;
  }
  // The release commit exists only on the squash-merged version PR branch; tag the master commit that was built and published.
  await ensureTag(github, pkg.version, manifest.sourceSha);
  const notes = fs.readFileSync(path.join(directory, 'notes.md'), 'utf8');
  const release = await ensureRelease(github, manifest, notes);
  let line = `Release: ${release.html_url}`;
  if (pkg.version.includes('-')) {
    // A prerelease changes only `version`, which no release step reads: its release commit stays unmerged.
    const branch = `ci/update-version-${pkg.version}`;
    await github.request('DELETE', `${prefix}/git/refs/heads/${branch}`, undefined, { allow404: true });
  } else {
    const pr = await ensurePullRequest(github, manifest, pullRequestBody(manifest, release.html_url, notes));
    line += `\n\nVersion/documentation PR: ${pr.html_url}`;
  }
  await attachEvidence(github, manifest, release, report);
  summary(line);
  output('version', pkg.version);
  output('line_tag', lineTag(pkg, adapter.prereleaseTags) || '');
}

function parsePending(text) {
  const pending = JSON.parse(text || '[]');
  check(Array.isArray(pending), 'The pending list is not a list');
  for (const item of pending) {
    check(
      VERSION_PATTERN.test(item.version) && /^\d+$/.test(item.runId) && /^[1-9]\d*$/.test(item.attempt),
      'The pending list holds a malformed entry'
    );
  }
  return pending;
}

// Completes each pending version on its own. A failure of one version does not stop the others;
// the job fails at the end when any version failed.
async function complete() {
  const published = (await registryVersions(adapter.packages[0].name)).filter((key) => VERSION_PATTERN.test(key));
  const completed = [];
  const lineTags = [];
  const failed = [];
  for (const item of parsePending(process.env.RELEASE_PENDING)) {
    const label = `${adapter.packages[0].name}@${item.version}`;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `release-complete-${item.version}-`));
    const result = path.join(work, 'output');
    fs.writeFileSync(result, '');
    try {
      exec(
        'gh',
        ['run', 'download', item.runId, '--name', `release-${item.runId}-${item.attempt}`, '--dir', path.join(work, 'artifact'), '--repo', adapter.repository],
        { stdio: 'inherit' }
      );
      const child = spawnSync(process.execPath, [__filename, 'complete-one'], {
        env: { ...process.env, RELEASE_DIR: path.join(work, 'artifact'), GITHUB_OUTPUT: result },
        stdio: 'inherit',
      });
      check(child.status === 0, `Completing ${label} failed`);
      const values = Object.fromEntries(
        fs.readFileSync(result, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );
      if (values.version) completed.push(values.version);
      if (values.line_tag) lineTags.push({ version: values.version, tag: values.line_tag });
    } catch (error) {
      failed.push(item.version);
      console.log(`::error::${label}: ${error.message}`);
      summary(`${label} was not completed: ${error.message}`);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  // A version that is older than a public version of its line moves neither the farm nor the line tag.
  const current = new Set(currentOnLine(completed, published));
  output('farm_version', farmVersion(completed, published));
  output('line_tags', JSON.stringify(lineTags.filter((entry) => current.has(entry.version))));
  check(failed.length === 0, `Not completed: ${failed.join(', ')}`);
}

// Moves the dist-tag of a prerelease line to a completed version. It runs after everything else.
async function lineTagStep() {
  const entries = JSON.parse(process.env.RELEASE_LINE_TAGS || '[]');
  requireNpm('11.21.0');
  const env = oidcEnvironment();
  const name = adapter.packages[0].name;
  const failed = [];
  for (const { version: selected, tag } of entries) {
    check(VERSION_PATTERN.test(selected) && adapter.prereleaseTags.includes(tag), 'Malformed line tag entry');
    const pkg = { name, version: selected, npmTag: 'latest' };
    try {
      await moveLineTags([pkg], {
        lookup: (n, v) => registryVersion(n, v, { allow404: true }),
        report: summary,
        prereleaseTags: adapter.prereleaseTags,
        tag: async (item, line) => {
          exec('npm', ['dist-tag', 'add', `${item.name}@${item.version}`, line], { cwd: os.tmpdir(), env, stdio: 'inherit' });
        },
      });
    } catch (error) {
      failed.push(`${name}@${selected} ${tag}`);
      console.log(`::error::Moving ${tag} to ${name}@${selected} failed: ${error.message}`);
    }
  }
  check(failed.length === 0, `Line tags not moved: ${failed.join(', ')}`);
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
  if (command === 'evidence') return evidence();
  if (command === 'publish') return publish(github);
  if (command === 'check-tarball') return checkTarball(github);
  if (command === 'detect') return detect(github);
  if (command === 'complete') return complete();
  if (command === 'complete-one') return completeOne(github);
  if (command === 'line-tag') return lineTagStep();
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
