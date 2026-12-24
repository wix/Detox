const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ADVISORY_URL } = require('./audit-bundled.cjs');
const { buildEvidence, scanComponents, summaryTable, validateEvidence } = require('./evidence.cjs');
const { goodReport } = require('./fixtures.cjs');

const ws = { name: 'ws', version: '8.23.2', license: 'MIT' };
const zod = { name: 'zod', version: '4.6.7', license: 'MIT' };

function advisoryService(table) {
  return async (url, init) => {
    assert.equal(url, ADVISORY_URL);
    const names = Object.keys(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => Object.fromEntries(names.filter((name) => table[name]).map((name) => [name, table[name]])) };
  };
}

test('scanComponents lists every advisory with its component and the time of the scan', async () => {
  const scan = await scanComponents([ws, zod], {
    fetchImpl: advisoryService({ ws: [{ id: 1, severity: 'moderate', title: 'T', url: 'https://example.test/1' }] }),
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  assert.equal(scan.scannedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(scan.source, ADVISORY_URL);
  assert.deepEqual(scan.advisories, [
    { component: 'ws@8.23.2', id: '1', severity: 'moderate', title: 'T', url: 'https://example.test/1' },
  ]);
});

test('scanComponents fails when the advisory service fails', async () => {
  await assert.rejects(
    scanComponents([ws], { fetchImpl: async () => ({ ok: false, status: 400 }) }),
    /answered 400/
  );
});

test('the summary table has one row per component and a result', () => {
  const table = summaryTable(
    [ws, zod],
    [{ component: 'ws@8.23.2', id: '7', severity: 'high', title: 'T', url: 'u' }],
    'FAIL'
  );
  assert.match(table, /\| ws \| 8\.23\.2 \| MIT \| high 7 \| FAIL \|/);
  assert.match(table, /\| zod \| 4\.6\.7 \| MIT \| none \| PASS \|/);
  assert.match(table, /Result: FAIL/);
});

test('validateEvidence accepts a well-formed PASS report and refuses malformed ones', () => {
  const { report } = goodReport();
  assert.equal(validateEvidence(report), report);
  const bad = (change) => assert.throws(() => validateEvidence({ ...report, ...change }));
  bad({ result: 'FAIL' });
  bad({ schema: 2 });
  bad({ components: undefined });
  bad({ tarball: { sha256: 'x', sha512: 'y' } });
  bad({ scan: { ...report.scan, source: 'https://elsewhere.test/' } });
  bad({ scan: { ...report.scan, scannedAt: 'never' } });
  bad({ git: { sourceCommit: 'abc', releaseCommit: 'def' } });
  bad({ run: {} });
});

test('a report cannot be built from a scan that lists an advisory of any severity', () => {
  for (const severity of ['low', 'moderate', 'high', 'critical', 'unrated']) {
    const scan = { source: ADVISORY_URL, scannedAt: '2026-01-02T03:04:05.000Z', advisories: [{ component: 'ws@8.23.2', id: '1', severity, title: 'T', url: 'u' }] };
    assert.throws(() => buildEvidence({ scan }), /Advisories found/, severity);
  }
});
