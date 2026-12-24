const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { MAX_AGE_MS, checkTarball, runGate, verifyBinding } = require('./publish-gate.cjs');
const { REPORT_FILE, PREDICATE_TYPE } = require('./evidence.cjs');
const { components, goodReport, packTarball, reportFor, attestationFor } = require('./fixtures.cjs');

const HOUR = 60 * 60 * 1000;
const noScan = async () => assert.fail('no scan expected');

function setup(options) {
  const fixture = goodReport(options);
  const verifyAttestation = attestationFor(fixture.tarball, fixture.report);
  return { ...fixture, verifyAttestation, subject: { tarball: fixture.tarball, report: fixture.report, expected: { name: fixture.pkg.name, version: fixture.pkg.version } } };
}

test('a fresh report with a matching attestation passes without a new scan', async () => {
  const { subject, verifyAttestation } = setup();
  const result = await checkTarball(subject, { verifyAttestation, scan: noScan });
  assert.equal(result.rescanned, null);
});

test('a tarball without a component list is refused', async () => {
  const fixture = goodReport({ withList: false });
  const verifyAttestation = attestationFor(fixture.tarball, fixture.report);
  await assert.rejects(checkTarball({ tarball: fixture.tarball, report: fixture.report }, { verifyAttestation, scan: noScan }), /no readable component list/);
});

test('a report with another component list than the tarball is refused', async () => {
  const fixture = goodReport();
  const other = reportFor(fixture.tarball, { list: components.slice(0, 1) });
  await assert.rejects(
    checkTarball({ tarball: fixture.tarball, report: other }, { verifyAttestation: attestationFor(fixture.tarball, other), scan: noScan }),
    /component list in the report differs/
  );
});

test('a report written for other bytes is refused', async () => {
  const fixture = goodReport();
  const second = packTarball(fixture.directory, { version: '1.0.1' });
  const other = reportFor(second, { version: '1.0.1' });
  await assert.rejects(
    checkTarball({ tarball: fixture.tarball, report: other }, { verifyAttestation: attestationFor(fixture.tarball, other), scan: noScan }),
    /sha512 differs/
  );
});

test('a report for another version is refused', async () => {
  const { subject, verifyAttestation } = setup();
  await assert.rejects(
    checkTarball({ ...subject, expected: { name: '@scope/pkg', version: '9.9.9' } }, { verifyAttestation, scan: noScan }),
    /not @scope\/pkg@9\.9\.9/
  );
});

test('a report that is not PASS or lists an advisory is refused', async () => {
  const { subject, tarball, report } = setup();
  const failed = { ...report, result: 'FAIL' };
  await assert.rejects(checkTarball({ ...subject, report: failed }, { verifyAttestation: attestationFor(tarball, failed), scan: noScan }), /not PASS/);
  const blocked = { ...report, scan: { ...report.scan, advisories: [{ component: 'ws@8.23.2', id: '1', severity: 'high', title: 'T', url: 'u' }] } };
  await assert.rejects(checkTarball({ ...subject, report: blocked }, { verifyAttestation: attestationFor(tarball, blocked), scan: noScan }), /lists advisories/);
});

test('an attestation for another report, digest or predicate type is refused', async () => {
  const { subject, tarball, report } = setup();
  const refuse = (verifyAttestation, pattern) => assert.rejects(checkTarball(subject, { verifyAttestation, scan: noScan }), pattern);
  await refuse(() => [], /No verified attestation/);
  await refuse(attestationFor(tarball, { ...report, result: 'PASS', run: { ...report.run, id: '2' } }), /No verified attestation/);
  await refuse(attestationFor(tarball, report, { predicateType: 'https://example.test/other' }), /No verified attestation/);
  await refuse(attestationFor(tarball, report, { subject: [{ name: 'x', digest: { sha256: 'f'.repeat(64) } }] }), /No verified attestation/);
  await refuse(() => {
    throw new Error('verification failed');
  }, /verification failed/);
});

test('without a local report, the attested report governs', async () => {
  const { tarball, report, directory } = setup();
  const result = await checkTarball({ tarball, report: null }, { verifyAttestation: attestationFor(tarball, report), scan: noScan });
  assert.deepEqual(result.report, report);
  const second = packTarball(directory, { version: '1.0.1' });
  await assert.rejects(checkTarball({ tarball: second, report: null }, { verifyAttestation: attestationFor(second, report), scan: noScan }), /sha512 differs|sha256 differs/);
});

test('a report older than the limit is scanned again, and a new advisory refuses', async () => {
  const now = new Date();
  const old = new Date(now.getTime() - MAX_AGE_MS - HOUR).toISOString();
  const { subject, verifyAttestation } = setup({ scannedAt: old });
  const clean = async () => ({ scannedAt: now.toISOString(), advisories: [] });
  const result = await checkTarball(subject, { verifyAttestation, scan: clean, now: () => now });
  assert.equal(result.rescanned.advisories.length, 0);
  const found = async () => ({ scannedAt: now.toISOString(), advisories: [{ component: 'ws@8.23.2', id: '9', severity: 'critical', title: 'T', url: 'u' }] });
  await assert.rejects(checkTarball(subject, { verifyAttestation, scan: found, now: () => now }), /scan at publish time found advisories: ws@8\.23\.2: critical 9/);
  const low = async () => ({ scannedAt: now.toISOString(), advisories: [{ component: 'ws@8.23.2', id: '9', severity: 'low', title: 'T', url: 'u' }] });
  await assert.rejects(checkTarball(subject, { verifyAttestation, scan: low, now: () => now }), /scan at publish time found advisories: ws@8\.23\.2: low 9/);
});

test('a failing advisory query at publish time refuses', async () => {
  const now = new Date();
  const old = new Date(now.getTime() - MAX_AGE_MS - HOUR).toISOString();
  const { subject, verifyAttestation } = setup({ scannedAt: old });
  await assert.rejects(
    checkTarball(subject, { verifyAttestation, scan: async () => { throw new Error('advisory service answered 503'); }, now: () => now }),
    /answered 503/
  );
});

test('a report younger than the limit is not scanned again, and one from the future is refused', async () => {
  const now = new Date();
  const recent = new Date(now.getTime() - MAX_AGE_MS + HOUR).toISOString();
  const fresh = setup({ scannedAt: recent });
  await checkTarball(fresh.subject, { verifyAttestation: fresh.verifyAttestation, scan: noScan, now: () => now });
  const future = setup({ scannedAt: new Date(now.getTime() + HOUR).toISOString() });
  await assert.rejects(checkTarball(future.subject, { verifyAttestation: future.verifyAttestation, scan: noScan, now: () => now }), /lies in the future/);
});

test('verifyBinding never scans', () => {
  const { subject, verifyAttestation } = setup();
  assert.equal(verifyBinding(subject, { verifyAttestation }).result, 'PASS');
});

test('runGate needs the report file and the manifest digest of the tarball', async () => {
  const { directory, pkg, report, verifyAttestation } = setup();
  const manifest = { packages: [pkg] };
  await assert.rejects(runGate(directory, manifest, { verifyAttestation, scan: noScan }), new RegExp(`${REPORT_FILE} is missing`));
  fs.writeFileSync(path.join(directory, REPORT_FILE), JSON.stringify(report));
  const [result] = await runGate(directory, manifest, { verifyAttestation, scan: noScan });
  assert.equal(result.report.package.name, '@scope/pkg');
  await assert.rejects(
    runGate(directory, { packages: [{ ...pkg, integrity: `sha512-${'A'.repeat(86)}==` }] }, { verifyAttestation, scan: noScan }),
    /differs from the release manifest/
  );
  fs.writeFileSync(path.join(directory, REPORT_FILE), JSON.stringify({ ...report, result: 'FAIL' }));
  await assert.rejects(runGate(directory, manifest, { verifyAttestation, scan: noScan }), /No verified attestation/);
});

test('the gate offers no way to skip a check', () => {
  const source = fs.readFileSync(path.join(__dirname, 'publish-gate.cjs'), 'utf8');
  assert.equal(/process\.env\.[A-Z_]*(SKIP|FORCE|BYPASS|IGNORE)/.test(source), false);
  assert.equal(/process\.argv\.includes|--skip|--force/.test(source), false);
  assert.equal(PREDICATE_TYPE, 'https://github.com/JenSoftNet/Detox/release-evidence/v1');
});

test('a tarball with a second root directory is refused', async () => {
  const fixture = goodReport({
    roots: ['package', 'extra'],
    mutate: (root) => {
      fs.mkdirSync(path.join(root, 'extra'));
      fs.writeFileSync(path.join(root, 'extra', 'file.js'), 'x');
    },
  });
  const verifyAttestation = attestationFor(fixture.tarball, fixture.report);
  await assert.rejects(
    checkTarball({ tarball: fixture.tarball, report: fixture.report }, { verifyAttestation, scan: noScan }),
    /outside package\/: extra/
  );
});

test('a tarball with a symbolic link member is refused', async () => {
  const fixture = goodReport({ mutate: (root) => fs.symlinkSync('/etc/passwd', path.join(root, 'package', 'evil')) });
  const verifyAttestation = attestationFor(fixture.tarball, fixture.report);
  await assert.rejects(
    checkTarball({ tarball: fixture.tarball, report: fixture.report }, { verifyAttestation, scan: noScan }),
    /not a file or directory: package\/evil/
  );
});

test('a tarball with a hard link member is refused', async () => {
  const fixture = goodReport({ mutate: (root) => fs.linkSync(path.join(root, 'package', 'package.json'), path.join(root, 'package', 'copy.json')) });
  const verifyAttestation = attestationFor(fixture.tarball, fixture.report);
  await assert.rejects(checkTarball({ tarball: fixture.tarball, report: fixture.report }, { verifyAttestation, scan: noScan }), /not a file or directory/);
});
