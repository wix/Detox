/**
 * The release evidence report: what ships in a tarball, what the advisory service said about it,
 * and the digests that bind the report to that exact file.
 *
 * `release-evidence.json` is written next to the tarball after `npm pack`, uploaded in the same
 * artifact, and attested with GitHub artifact attestations (subject: the tarball, predicate: this
 * report). publish-gate.cjs checks all of it before anything is staged.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const adapter = require('./detox.cjs');
const { check } = require('./policy.cjs');
const { exec, integrity } = require('./artifact.cjs');
const { ADVISORY_URL, requestAdvisories, requireCanary } = require('./audit-bundled.cjs');
const { SBOM_FILE, componentsFromSbom, currentComponents, sameComponents } = require('./components.cjs');

const REPORT_FILE = 'release-evidence.json';
const PREDICATE_TYPE = `https://github.com/${adapter.repository}/release-evidence/v1`;
const SIGNER_WORKFLOW = `${adapter.repository}/${adapter.workflow}`;

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sbomOfTarball(tarball) {
  return JSON.parse(exec('tar', ['-xOzf', tarball, `package/${SBOM_FILE}`]));
}

/** Every advisory the service returns for the components, from one request. A canary request must report its advisory. */
async function scanComponents(components, { fetchImpl = fetch, now = () => new Date(), ...options } = {}) {
  const answer = await requestAdvisories(components, { fetchImpl, ...options });
  await requireCanary({ fetchImpl, ...options });
  const advisories = [];
  for (const { name, version } of components) {
    for (const advisory of answer[name] ?? []) {
      advisories.push({
        component: `${name}@${version}`,
        id: String(advisory.id ?? advisory.url ?? ''),
        severity: advisory.severity,
        title: advisory.title,
        url: advisory.url,
      });
    }
  }
  return { source: ADVISORY_URL, scannedAt: now().toISOString(), advisories };
}

function buildEvidence({ pkg, tarball, components, scan, git, run }) {
  check(scan.advisories.length === 0, 'Advisories found: the report cannot be PASS');
  return {
    schema: 1,
    package: { name: pkg.name, version: pkg.version },
    tarball: { filename: pkg.filename, sha256: sha256(tarball), sha512: integrity(tarball) },
    components,
    scan,
    result: 'PASS',
    git,
    run,
  };
}

const SHA = /^[a-f0-9]{40}$/;

/** Throws when a report is not a well-formed PASS report; returns it otherwise. */
function validateEvidence(report) {
  check(report && typeof report === 'object' && report.schema === 1, 'The evidence report has an unknown schema');
  check(report.result === 'PASS', 'The evidence report result is not PASS');
  check(
    typeof report.package?.name === 'string' && typeof report.package?.version === 'string',
    'The evidence report names no package'
  );
  check(/^[a-f0-9]{64}$/.test(report.tarball?.sha256), 'The evidence report has no tarball sha256');
  check(/^sha512-[A-Za-z0-9+/]{86}==$/.test(report.tarball?.sha512), 'The evidence report has no tarball sha512');
  check(Array.isArray(report.components), 'The evidence report has no component list');
  check(
    Array.isArray(report.scan?.advisories) && !Number.isNaN(Date.parse(report.scan?.scannedAt)),
    'The evidence report has no advisory scan'
  );
  check(report.scan.source === ADVISORY_URL, 'The evidence report names another advisory source');
  check(SHA.test(report.git?.sourceCommit) && SHA.test(report.git?.releaseCommit), 'The evidence report has no commits');
  check(typeof report.run?.url === 'string', 'The evidence report has no workflow run');
  return report;
}

/** One row per component, for the job summary. */
function summaryTable(components, advisories, result) {
  const rows = components.map((item) => {
    const own = advisories.filter((entry) => entry.component === `${item.name}@${item.version}`);
    const text = own.length ? own.map((entry) => `${entry.severity} ${entry.id}`).join(', ') : 'none';
    const blocked = own.length > 0;
    return `| ${item.name} | ${item.version} | ${item.license} | ${text} | ${blocked ? 'FAIL' : 'PASS'} |`;
  });
  return [
    '### Bundled components',
    '',
    '| Component | Version | License | Advisories | Result |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `Result: ${result}`,
    '',
  ].join('\n');
}

function publishSummary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/** Prints the table and annotations for a scan; returns true on PASS. */
function reportScan(components, scan) {
  const result = scan.advisories.length ? 'FAIL' : 'PASS';
  publishSummary(summaryTable(components, scan.advisories, result));
  for (const item of scan.advisories) {
    console.log(`::error::${item.component}: ${item.severity} advisory ${item.id}, ${item.title} (${item.url})`);
  }
  console.log(
    result === 'PASS'
      ? `::notice::${components.length} bundled components scanned at ${scan.scannedAt}; no advisories`
      : `::error::${scan.advisories.length} advisories in the bundled components`
  );
  return result === 'PASS';
}

/** The audit of the build in this checkout: used by CI on pull requests and by the release. */
async function auditCurrentBundle() {
  const components = currentComponents();
  console.log(
    `audit-bundled: ${components.length} packages in the tarball: ${components.map((item) => `${item.name}@${item.version}`).join(', ')}`
  );
  const scan = await scanComponents(components);
  return reportScan(components, scan);
}

/** The report for the packed tarball of a release directory (manifest.json already written). */
async function writeEvidence(directory, manifest, env = process.env) {
  check(manifest.packages.length === 1, 'The evidence report covers one package');
  const pkg = manifest.packages[0];
  const tarball = path.join(directory, pkg.filename);
  const components = currentComponents();
  const packed = componentsFromSbom(sbomOfTarball(tarball));
  check(sameComponents(components, packed), 'The component list in the tarball differs from the build inputs');
  const scan = await scanComponents(components);
  check(reportScan(components, scan), 'Advisories in the bundled components');
  const report = buildEvidence({
    pkg,
    tarball,
    components,
    scan,
    git: { sourceCommit: manifest.sourceSha, releaseCommit: manifest.releaseSha },
    run: {
      id: manifest.runId,
      attempt: manifest.runAttempt,
      operation: manifest.operation,
      url: `https://github.com/${env.GITHUB_REPOSITORY || adapter.repository}/actions/runs/${manifest.runId}/attempts/${manifest.runAttempt}`,
    },
  });
  fs.writeFileSync(path.join(directory, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);
  publishSummary(`Evidence report ${REPORT_FILE} for ${pkg.name}@${pkg.version}: ${report.tarball.sha512}`);
  return report;
}

module.exports = {
  REPORT_FILE,
  PREDICATE_TYPE,
  SIGNER_WORKFLOW,
  sha256,
  sbomOfTarball,
  scanComponents,
  buildEvidence,
  validateEvidence,
  summaryTable,
  reportScan,
  auditCurrentBundle,
  writeEvidence,
};
