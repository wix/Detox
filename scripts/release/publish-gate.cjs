#!/usr/bin/env node
/**
 * The publish gate. Nothing reaches npm unless this passes for the exact tarball.
 *
 * For each package of the release artifact it requires that:
 *  - the tarball holds only files and directories under `package/`;
 *  - the tarball carries its component list (`dist/sbom.cdx.json`);
 *  - `release-evidence.json` is present, well formed, and its result is PASS;
 *  - the report names no advisory;
 *  - the report's sha256 and sha512 are those of the tarball about to be staged;
 *  - the report's component list equals the list inside the tarball;
 *  - the scan is at most 24 hours old, or else the components are scanned again now and none has an
 *    advisory;
 *  - GitHub artifact attestations hold the report as the predicate for exactly this tarball, signed
 *    by this repository's release workflow (`gh attestation verify`).
 *
 * The gate takes no option and reads no environment variable that relaxes a check.
 * `index.cjs publish` runs it before its first npm command; the Release workflow also runs it as a
 * job of its own, for every operation including dry runs.
 *
 *   node scripts/release/publish-gate.cjs        # the artifact in RELEASE_DIR
 */
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const adapter = require('./detox.cjs');
const { check } = require('./policy.cjs');
const { exec, integrity, readManifest } = require('./artifact.cjs');
const { componentsFromSbom, sameComponents } = require('./components.cjs');
const {
  REPORT_FILE,
  PREDICATE_TYPE,
  SIGNER_WORKFLOW,
  sha256,
  sbomOfTarball,
  scanComponents,
  validateEvidence,
  reportScan,
} = require('./evidence.cjs');

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * A tarball holds regular files and directories under one root, `package/`. A member of another
 * root, an absolute or parent path, a link or a device refuses the tarball.
 */
function checkLayout(tarball) {
  const names = exec('tar', ['-tzf', tarball]).split('\n').filter(Boolean);
  const kinds = exec('tar', ['-tvzf', tarball]).split('\n').filter(Boolean).map((line) => line[0]);
  check(names.length > 0 && names.length === kinds.length, 'The tarball listing is not readable');
  names.forEach((name, index) => {
    check(
      /^package\//.test(name) && !name.split('/').includes('..'),
      `The tarball has a member outside package/: ${name}`
    );
    check(kinds[index] === '-' || kinds[index] === 'd', `The tarball has a member that is not a file or directory: ${name}`);
  });
}

/** The attestation statements `gh` verified for the tarball, bound to this repository's workflow. */
function ghVerifyAttestation(tarball) {
  const output = exec('gh', [
    'attestation',
    'verify',
    tarball,
    '--repo',
    adapter.repository,
    '--predicate-type',
    PREDICATE_TYPE,
    '--signer-workflow',
    SIGNER_WORKFLOW,
    '--source-ref',
    `refs/heads/${adapter.branch}`,
    '--deny-self-hosted-runners',
    '--format',
    'json',
  ]);
  return JSON.parse(output).map((entry) => entry.verificationResult.statement);
}

function describeAdvisory(item) {
  return `${item.component}: ${item.severity} ${item.id}, ${item.title}`;
}

/**
 * Binds a tarball to its report: the attested report is for this file and package, names no
 * advisory, and lists the components the tarball carries.
 * `report` is the local report, or null when the attested report is the only one.
 */
function verifyBinding({ tarball, report = null, expected = null }, { verifyAttestation = ghVerifyAttestation } = {}) {
  check(fs.lstatSync(tarball).isFile(), 'The tarball must be a regular file');
  checkLayout(tarball);
  const digest = { sha256: sha256(tarball), sha512: integrity(tarball) };

  let packed;
  try {
    packed = componentsFromSbom(sbomOfTarball(tarball));
  } catch (error) {
    throw new Error(`The tarball carries no readable component list: ${error.message}`);
  }

  const attested = verifyAttestation(tarball).find(
    (item) =>
      item.predicateType === PREDICATE_TYPE &&
      item.subject?.some((subject) => subject.digest?.sha256 === digest.sha256) &&
      (report === null || isDeepStrictEqual(item.predicate, report))
  );
  check(
    attested,
    report === null
      ? 'No verified attestation carries a release report for this tarball'
      : 'No verified attestation carries this release report for this tarball'
  );

  const governing = validateEvidence(attested.predicate);
  if (expected) {
    check(
      governing.package.name === expected.name && governing.package.version === expected.version,
      `The report is for ${governing.package.name}@${governing.package.version}, not ${expected.name}@${expected.version}`
    );
  }
  check(governing.tarball.sha512 === digest.sha512, 'The report sha512 differs from the tarball');
  check(governing.tarball.sha256 === digest.sha256, 'The report sha256 differs from the tarball');
  const listed = governing.scan.advisories;
  check(listed.length === 0, `The report lists advisories: ${listed.map(describeAdvisory).join('; ')}`);
  check(
    sameComponents(governing.components, packed),
    'The component list in the report differs from the one in the tarball'
  );
  return governing;
}

/** The binding plus freshness: a scan older than 24 hours is repeated now, and must be clean. */
async function checkTarball(subject, { scan = scanComponents, now = () => new Date(), ...deps } = {}) {
  const governing = verifyBinding(subject, deps);
  const age = now().getTime() - Date.parse(governing.scan.scannedAt);
  check(age >= -MAX_CLOCK_SKEW_MS, 'The report scan time lies in the future');
  let rescanned = null;
  if (age > MAX_AGE_MS) {
    rescanned = await scan(governing.components, { now });
    const fresh = rescanned.advisories;
    check(
      fresh.length === 0,
      `The scan at publish time found advisories: ${fresh.map(describeAdvisory).join('; ')}`
    );
  }
  return { report: governing, rescanned };
}

/** Runs the gate for every package of a release directory; throws on the first refusal. */
async function runGate(directory, manifest, deps = {}) {
  const results = [];
  for (const pkg of manifest.packages) {
    const file = path.join(directory, REPORT_FILE);
    check(fs.existsSync(file), `${REPORT_FILE} is missing from the release artifact`);
    const result = await checkTarball(
      {
        tarball: path.join(directory, pkg.filename),
        report: JSON.parse(fs.readFileSync(file, 'utf8')),
        expected: { name: pkg.name, version: pkg.version },
      },
      deps
    );
    check(integrity(path.join(directory, pkg.filename)) === pkg.integrity, 'The tarball differs from the release manifest');
    results.push({ pkg, ...result });
  }
  return results;
}

function printResults(results) {
  for (const { pkg, report, rescanned } of results) {
    console.log(
      `publish gate: PASS for ${pkg.name}@${pkg.version} (${report.tarball.sha512}); scan of ${report.scan.scannedAt} by ${report.run.url}`
    );
    if (rescanned) {
      console.log(`publish gate: the scan is older than 24 hours; scanned again at ${rescanned.scannedAt}`);
      reportScan(report.components, rescanned);
    }
  }
}

async function main() {
  const directory = path.resolve(process.env.RELEASE_DIR || '.release-artifacts');
  const manifest = readManifest(directory);
  printResults(await runGate(directory, manifest));
  console.log('publish gate: no advisories');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`::error::publish gate: REFUSED — ${error.message}`);
    process.exit(1);
  });
}

module.exports = { MAX_AGE_MS, checkLayout, ghVerifyAttestation, verifyBinding, checkTarball, runGate, printResults };
