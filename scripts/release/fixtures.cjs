// Test fixtures: a packed tarball that carries a component list, and the report that matches it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ADVISORY_URL } = require('./audit-bundled.cjs');
const { toSbom } = require('./components.cjs');
const { buildEvidence, sha256, PREDICATE_TYPE } = require('./evidence.cjs');
const { integrity } = require('./artifact.cjs');

const components = [
  { name: 'ws', version: '8.23.2', license: 'MIT', resolution: 'ws@npm:8.23.2', checksum: '10/aa' },
  { name: 'zod', version: '4.6.7', license: 'MIT', resolution: 'zod@npm:4.6.7', checksum: '10/bb' },
];

function packTarball(directory, { list = components, withList = true, version = '1.0.0', mutate = () => {}, roots = ['package'] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarball-fixture-'));
  try {
    fs.mkdirSync(path.join(root, 'package', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package', 'package.json'), JSON.stringify({ name: '@scope/pkg', version }));
    if (withList) {
      fs.writeFileSync(
        path.join(root, 'package', 'dist', 'sbom.cdx.json'),
        JSON.stringify(toSbom(list, { name: '@scope/pkg', version }))
      );
    }
    mutate(root);
    const file = path.join(directory, `scope-pkg-${version}.tgz`);
    execFileSync('tar', ['-czf', file, '-C', root, ...roots]);
    return file;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const SHA = 'a'.repeat(40);

function reportFor(tarball, { scannedAt = new Date().toISOString(), advisories = [], list = components, version = '1.0.0' } = {}) {
  return buildEvidence({
    pkg: { name: '@scope/pkg', version, filename: path.basename(tarball) },
    tarball,
    components: list,
    scan: { source: ADVISORY_URL, scannedAt, advisories },
    git: { sourceCommit: SHA, releaseCommit: 'b'.repeat(40) },
    run: { id: '1', attempt: '1', operation: 'publish', url: 'https://github.com/JenSoftNet/Detox/actions/runs/1/attempts/1' },
  });
}

/** A directory with a tarball, its report and a manifest-like record. */
function goodReport(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-fixture-'));
  const tarball = packTarball(directory, options);
  const report = reportFor(tarball, options);
  return { directory, tarball, report, pkg: { name: '@scope/pkg', version: options.version ?? '1.0.0', filename: path.basename(tarball), integrity: integrity(tarball) } };
}

/** An attestation lookup that returns the statement a successful `gh attestation verify` reports. */
function attestationFor(tarball, predicate, overrides = {}) {
  return () => [
    { predicateType: PREDICATE_TYPE, subject: [{ name: path.basename(tarball), digest: { sha256: sha256(tarball) } }], predicate, ...overrides },
  ];
}

module.exports = { components, packTarball, reportFor, goodReport, attestationFor };
