const { setTimeout: delay } = require('node:timers/promises');
const { check, compareVersions, publicationState, version } = require('./policy.cjs');

// npm scans new versions before exposing them, so the registry answers 404 for a while after an
// approval. Usually minutes, with no documented upper bound.
const VISIBILITY_POLL = { intervalMs: 30_000, attempts: 60, sleep: delay };

async function waitUntilVisible(pkg, lookup, { intervalMs, attempts, sleep } = VISIBILITY_POLL) {
  for (let attempt = 1; ; attempt++) {
    const published = await lookup(pkg.name, pkg.version);
    if (published !== null) return publicationState(pkg, published);
    if (attempt >= attempts) return 'publish';
    await sleep(intervalMs);
  }
}

// Deliberately takes an ordered package list: multi-package adopters can resume
// after the first stage succeeds without incrementing every workspace version.
// A package already public with the artifact's integrity needs no stage; a public package with
// other bytes stops the run. Returns the state of each package: `public` or `staged`.
async function stagePackages(packages, { lookup, stage, report = () => {} }) {
  const states = [];
  for (const pkg of packages) {
    if (publicationState(pkg, await lookup(pkg.name, pkg.version)) === 'complete') {
      report(`${pkg.name}@${pkg.version} is public and matches the artifact; nothing to stage.`);
      states.push({ pkg, state: 'public' });
      continue;
    }
    const channel = await lookup(pkg.name, pkg.npmTag);
    if (channel) {
      check(
        compareVersions(pkg.version, channel.version) > 0,
        `Refusing to move ${pkg.npmTag} backward from ${channel.version}`
      );
    }
    await stage(pkg);
    report(`Staged ${pkg.name}@${pkg.version} with tag ${pkg.npmTag}; it is not public until a maintainer approves it.`);
    states.push({ pkg, state: 'staged' });
  }
  return states;
}

// A prerelease published under latest also moves the tag of its own line (alpha, rc, next),
// so that tag never points at an older build than latest.
function lineTag(pkg, prereleaseTags) {
  const id = version(pkg.version).pre[0];
  return pkg.npmTag === 'latest' && prereleaseTags.includes(id) ? id : null;
}

// Runs for versions that are public: the line tag moves forward only.
async function moveLineTags(packages, { lookup, tag, prereleaseTags = [], report = () => {} }) {
  for (const pkg of packages) {
    const line = lineTag(pkg, prereleaseTags);
    if (line === null) continue;
    const current = await lookup(pkg.name, line);
    if (current && compareVersions(pkg.version, current.version) <= 0) continue;
    await tag(pkg, line);
    report(`Moved ${line} to ${pkg.name}@${pkg.version}.`);
  }
}

function stageId(text) {
  const id = '([A-Za-z0-9][A-Za-z0-9_-]{5,})';
  return new RegExp(`\\bstage[ _-]?id\\b\\W{0,3}${id}|\\bstaged with id\\s+${id}`, 'i').exec(text)?.slice(1).find(Boolean) || '';
}

// Only the publish and resume operations may reach `npm stage publish`.
function requireStagingOperation(operation) {
  check(operation === 'publish' || operation === 'resume', `The ${operation || 'unset'} operation does not stage a version`);
}

// Reads the result of one `npm stage publish`. E409 means the version already exists on npm,
// staged or public. The resume operation continues from a staged version; a publish run never
// does, because it holds a tarball built in this run. A zero exit with no printed id is a staged
// version whose id `npm stage list` shows.
function stageOutcome({ status, stdout = '', stderr = '' }, label, { resume = false } = {}) {
  const text = `${stdout}\n${stderr}`;
  if (/E409/.test(text)) {
    check(
      resume,
      `${label} already exists on npm, staged or public. List the stages with \`npm stage list\` and check the staged bytes with \`node scripts/release/verify-staged.cjs <stage-id>\`. To continue from a staged version, use the resume operation with the run that staged it.`
    );
    return { state: 'already', id: '' };
  }
  check(status === 0, `npm stage publish failed for ${label}`);
  return { state: 'staged', id: stageId(text) };
}

module.exports = { requireStagingOperation, stageId, stageOutcome, lineTag, moveLineTags, stagePackages, waitUntilVisible };
