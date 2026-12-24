const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { componentsFromSbom, componentsOf, licenseEntry, parseLock, sameComponents, toSbom } = require('./components.cjs');

const ws = { name: 'ws', version: '8.23.2', license: 'MIT', resolution: 'ws@npm:8.23.2', checksum: '10/aa' };
const scoped = { name: '@scope/lib', version: '1.0.0', license: 'Apache-2.0 OR MIT', resolution: '@scope/lib@npm:1.0.0', checksum: '10/bb' };

test('the component list round-trips through its CycloneDX document', () => {
  const document = toSbom([scoped, ws], { name: 'pkg', version: '1.0.0' });
  assert.equal(document.bomFormat, 'CycloneDX');
  assert.equal(document.serialNumber, undefined);
  assert.equal(document.metadata.timestamp, undefined);
  assert.ok(sameComponents(componentsFromSbom(document), [ws, scoped]));
});

test('the document is the same for the same inputs', () => {
  const first = JSON.stringify(toSbom([ws, scoped], { name: 'pkg', version: '1.0.0' }));
  const second = JSON.stringify(toSbom([scoped, ws], { name: 'pkg', version: '1.0.0' }));
  assert.equal(first, second);
});

test('lists differ by version, license, resolution or checksum', () => {
  for (const change of [{ version: '8.23.3' }, { license: 'ISC' }, { resolution: 'ws@npm:8.23.3' }, { checksum: '10/cc' }]) {
    assert.equal(sameComponents([ws], [{ ...ws, ...change }]), false);
  }
  assert.equal(sameComponents([ws], [ws, scoped]), false);
  assert.equal(sameComponents([ws, scoped], [scoped, ws]), true);
});

test('a document that is not a CycloneDX 1.5 list is refused', () => {
  assert.throws(() => componentsFromSbom({}), /CycloneDX/);
  assert.throws(() => componentsFromSbom({ bomFormat: 'CycloneDX', specVersion: '1.4', components: [] }), /CycloneDX/);
  assert.throws(() => componentsFromSbom(null), /CycloneDX/);
});

test('components come from the metafile inputs, the lockfile and the installed manifests', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'components-test-'));
  try {
    fs.mkdirSync(path.join(root, 'node_modules', 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'node_modules', 'lib', 'package.json'),
      '{"name":"lib","version":"1.2.3","license":"MIT"}'
    );
    fs.writeFileSync(
      path.join(root, 'yarn.lock'),
      ['__metadata:', '  version: 8', '', '"lib@npm:^1.0.0":', '  version: 1.2.3', '  resolution: "lib@npm:1.2.3"', '  checksum: 10/abc', ''].join('\n')
    );
    const metafile = { inputs: { 'node_modules/lib/index.js': {} } };
    assert.deepEqual(componentsOf([metafile], [], root), [
      { name: 'lib', version: '1.2.3', license: 'MIT', resolution: 'lib@npm:1.2.3', checksum: '10/abc' },
    ]);
    fs.writeFileSync(path.join(root, 'yarn.lock'), '__metadata:\n  version: 8\n');
    assert.throws(() => componentsOf([metafile], [], root), /yarn.lock has no entry for lib@1.2.3/);
    fs.writeFileSync(path.join(root, 'yarn.lock'), '"lib@npm:^1.0.0":\n  resolution: "lib@npm:1.2.3"\n');
    assert.throws(() => componentsOf([metafile], [], root), /no checksum/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseLock reads resolution and checksum of each block', () => {
  assert.deepEqual(parseLock('"a@npm:1":\n  resolution: "a@npm:1.0.0"\n  checksum: 10/x\n\n"b@npm:1":\n  resolution: "b@npm:1.0.0"\n'), [
    { resolution: 'a@npm:1.0.0', checksum: '10/x' },
    { resolution: 'b@npm:1.0.0', checksum: undefined },
  ]);
});

test('a license is an SPDX id only when it is a known id', () => {
  assert.deepEqual(licenseEntry('MIT'), { license: { id: 'MIT' } });
  assert.deepEqual(licenseEntry('BSD'), { license: { name: 'BSD' } });
  assert.deepEqual(licenseEntry('(MIT OR Apache-2.0)'), { expression: '(MIT OR Apache-2.0)' });
  assert.deepEqual(licenseEntry('MIT OR Custom-1.0'), { license: { name: 'MIT OR Custom-1.0' } });
});
