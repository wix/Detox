/**
 * What happens after a maintainer approves a staged version.
 *
 * A Release run stages the version and ends. The version becomes public later, so a scheduled run
 * of the same workflow looks for released versions that are public but not yet completed. A version
 * is completed when its GitHub release carries `release-evidence.json`; that asset is attached last.
 * The evidence of a version is the attempt of its publish run whose tarball digest equals the digest
 * of the public tarball.
 */
const adapter = require('./detox.cjs');
const { REPORT_FILE, PREDICATE_TYPE } = require('./evidence.cjs');
const { compareVersions, version: parseVersion } = require('./policy.cjs');

const RETENTION_DAYS = 85;
const CANDIDATES = 10;
const SEMVER = '[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?';
const TITLE = new RegExp(`^publish Detox (${SEMVER}) by @`);

/** The first 256 bits of an `sha512-<base64>` integrity, in hex: the digest part of artifact names. */
function digestKey(integrity) {
  const match = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(integrity ?? '');
  if (!match) throw new Error(`Not an sha512 integrity: ${integrity}`);
  return Buffer.from(match[1], 'base64').toString('hex').slice(0, 64);
}

/** The name of the small artifact that marks a publish run attempt and carries its tarball digest. */
function evidenceName(runId, attempt, integrity) {
  return `evidence-${runId}-${attempt}-${digestKey(integrity)}`;
}

/** The publish runs of each released version, newest first; versions oldest first. */
function candidateRuns(runs, now = new Date()) {
  const byVersion = new Map();
  for (const run of runs) {
    const version = TITLE.exec(run.display_title ?? '')?.[1];
    const age = (now - Date.parse(run.created_at)) / 86_400_000;
    if (!version || !(age < RETENTION_DAYS)) continue;
    if (!byVersion.has(version)) byVersion.set(version, []);
    byVersion.get(version).push(run);
  }
  return [...byVersion.entries()]
    .map(([version, list]) => ({ version, runs: list.sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at)) }))
    .sort((x, y) => Date.parse(x.runs[0].created_at) - Date.parse(y.runs[0].created_at))
    .slice(-CANDIDATES);
}

/** The artifacts of the attempt whose tarball is the public one, or null. */
function attemptWithDigest(runId, artifacts, key) {
  for (const item of artifacts) {
    const marker = new RegExp(`^evidence-${runId}-([1-9]\\d*)-([0-9a-f]{64})$`).exec(item.name);
    if (!marker || marker[2] !== key) continue;
    const main = artifacts.find((entry) => entry.name === `release-${runId}-${marker[1]}`);
    if (main) return { attempt: marker[1], main };
  }
  return null;
}

/** The newest attempt that left both artifacts, used when no attempt carries the public digest. */
function newestAttempt(runId, artifacts) {
  const attempts = artifacts
    .map((item) => new RegExp(`^evidence-${runId}-([1-9]\\d*)-[0-9a-f]{64}$`).exec(item.name)?.[1])
    .filter((attempt) => attempt && artifacts.some((entry) => entry.name === `release-${runId}-${attempt}`))
    .map(Number)
    .sort((x, y) => y - x);
  if (attempts.length === 0) return null;
  return { attempt: String(attempts[0]), main: artifacts.find((entry) => entry.name === `release-${runId}-${attempts[0]}`) };
}

/**
 * The public versions without a completed GitHub release, oldest first.
 * Each has the run attempt whose evidence digest equals the public tarball integrity; when no
 * attempt does, the newest attempt, so that completing the version reports the difference.
 * A version is a candidate at any age when a publish run of the staged flow left its artifacts:
 * `release-<run>-<attempt>` together with `evidence-<run>-<attempt>-<digest>`. `only` limits the
 * result to one version.
 * `source` supplies: releaseAssets(version), publicInfo(version) -> { integrity } | null,
 * artifacts(runId).
 */
async function findPending(runs, source, { now = new Date(), only = '' } = {}) {
  const pending = [];
  for (const { version, runs: versionRuns } of candidateRuns(runs, now)) {
    if (only && version !== only) continue;
    if ((await source.releaseAssets(version)).includes(REPORT_FILE)) continue;
    const info = await source.publicInfo(version);
    if (!info) continue;
    const key = digestKey(info.integrity);
    let chosen = null;
    let fallback = null;
    for (const run of versionRuns) {
      const artifacts = (await source.artifacts(run.id)).filter((item) => !item.expired);
      const found = attemptWithDigest(run.id, artifacts, key);
      if (found) {
        chosen = { run, ...found };
        break;
      }
      fallback ??= (() => {
        const newest = newestAttempt(run.id, artifacts);
        return newest && { run, ...newest };
      })();
    }
    const pick = chosen ?? fallback;
    if (pick) pending.push({ version, runId: String(pick.run.id), attempt: pick.attempt, artifactId: String(pick.main.id), matched: Boolean(chosen) });
  }
  return pending;
}

/** The line of a version: its first prerelease identifier, or an empty string for a stable version. */
function lineOf(value) {
  return parseVersion(value).pre[0] ?? '';
}

/**
 * The completed versions that are not older than the highest public version of their line,
 * oldest first. `published` lists every public version.
 */
function currentOnLine(completed, published) {
  const highest = new Map();
  for (const value of published) {
    const line = lineOf(value);
    if (!highest.has(line) || compareVersions(value, highest.get(line)) > 0) highest.set(line, value);
  }
  return completed
    .filter((value) => !highest.has(lineOf(value)) || compareVersions(value, highest.get(lineOf(value))) >= 0)
    .sort(compareVersions);
}

// The versions the farm can take as the newest release, as in scripts/farm/pack-release.sh.
const FARM_RELEASE = /^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$/;

/**
 * The version the farm takes: the highest completed version that is not older than the highest
 * public release of any line (stable, alpha, beta, rc), or ''. Snapshots and other lines do not count
 * as releases.
 */
function farmVersion(completed, published) {
  const releases = published.filter((value) => FARM_RELEASE.test(value) && value !== '0.0.0');
  const highest = releases.sort(compareVersions).at(-1);
  return [...completed].sort(compareVersions).filter((value) => highest === undefined || compareVersions(value, highest) >= 0).at(-1) ?? '';
}

function verifyCommands(report) {
  const file = report.tarball.filename ?? `${report.package.name.replace(/^@/, '').replace('/', '-')}-${report.package.version}.tgz`;
  return [
    `npm pack ${report.package.name}@${report.package.version}`,
    `gh attestation verify ${file} --repo ${adapter.repository} --predicate-type ${PREDICATE_TYPE} --signer-workflow ${adapter.repository}/${adapter.workflow} --source-ref refs/heads/${adapter.branch}`,
    `npm install ${report.package.name}@${report.package.version} --ignore-scripts && npm audit signatures`,
  ];
}

/** The "Release evidence" section of the GitHub release notes. */
function evidenceSection(report) {
  const components = report.components.map((item) => `- ${item.name} ${item.version} (${item.license})`);
  const found = report.scan.advisories.length;
  return [
    '## Release evidence',
    '',
    'Third-party packages inlined into the bundle:',
    '',
    ...components,
    '',
    `Advisory scan: ${report.scan.source} at ${report.scan.scannedAt} (UTC). Advisories returned: ${found}.`,
    '',
    `Tarball integrity: \`${report.tarball.sha512}\``,
    '',
    `The assets \`${REPORT_FILE}\` and \`sbom.cdx.json\` hold the report and the component list. To verify the published tarball:`,
    '',
    '```sh',
    ...verifyCommands(report),
    '```',
    '',
  ].join('\n');
}

function withEvidenceSection(body, report) {
  if (/^## Release evidence$/m.test(body ?? '')) return body;
  return `${(body ?? '').trimEnd()}\n\n${evidenceSection(report)}`;
}

module.exports = {
  digestKey,
  evidenceName,
  candidateRuns,
  findPending,
  lineOf,
  currentOnLine,
  farmVersion,
  evidenceSection,
  withEvidenceSection,
  verifyCommands,
};
