const assert = require('node:assert/strict');
const { test } = require('node:test');
const { candidateRuns, currentOnLine, digestKey, evidenceName, evidenceSection, farmVersion, findPending, lineOf, withEvidenceSection } = require('./follow-up.cjs');
const { goodReport } = require('./fixtures.cjs');

const now = new Date('2026-06-10T00:00:00Z');
const run = (id, title, created = '2026-06-09T00:00:00Z') => ({ id, display_title: title, created_at: created });
const bytes = (letter) => `sha512-${Buffer.alloc(64, letter).toString('base64')}`;
const A = bytes('a');
const B = bytes('b');

// One run with attempts: `{ 1: A, 2: B }` makes the artifacts of attempt 1 (digest A) and attempt 2 (digest B).
function artifactsOf(id, attempts = { 1: A }) {
  return Object.entries(attempts).flatMap(([attempt, integrity]) => [
    { id: id * 100 + Number(attempt), name: `release-${id}-${attempt}`, expired: false },
    { id: id * 100 + 50 + Number(attempt), name: evidenceName(id, attempt, integrity), expired: false },
  ]);
}

function source({ assets = {}, info = {}, artifacts = {} } = {}) {
  return {
    releaseAssets: async (version) => assets[version] ?? [],
    publicInfo: async (version) => info[version] ?? null,
    artifacts: async (id) => artifacts[id] ?? artifactsOf(id),
  };
}

test('only publish runs of a version are candidates, all runs of each version, oldest version first', () => {
  const runs = [
    run(3, 'publish Detox 1.0.1 by @a', '2026-06-03T00:00:00Z'),
    run(2, 'publish Detox 1.0.0 by @a', '2026-06-01T00:00:00Z'),
    run(4, 'publish Detox 1.0.0 by @a', '2026-06-02T00:00:00Z'),
    run(5, 'resume Detox  by @a'),
    run(6, 'dry-run Detox 1.0.2 by @a'),
    run(7, 'publish Detox snapshot by @a'),
    run(8, 'publish Detox 0.9.0 by @a', '2025-01-01T00:00:00Z'),
  ];
  assert.deepEqual(
    candidateRuns(runs, now).map((item) => [item.version, item.runs.map((entry) => entry.id)]),
    [['1.0.0', [4, 2]], ['1.0.1', [3]]]
  );
});

test('the artifact name carries the digest of the tarball', () => {
  assert.equal(evidenceName(7, 2, A), `evidence-7-2-${'61'.repeat(32)}`);
  assert.throws(() => digestKey('sha1-abc'), /Not an sha512 integrity/);
});

test('every public version without release evidence is pending, oldest first', async () => {
  const runs = [run(2, 'publish Detox 1.0.0 by @a', '2026-06-01T00:00:00Z'), run(3, 'publish Detox 1.0.1 by @a', '2026-06-02T00:00:00Z')];
  const info = { '1.0.0': { integrity: A }, '1.0.1': { integrity: A } };
  const found = await findPending(runs, source({ info }), { now });
  assert.deepEqual(found.map((item) => [item.version, item.runId, item.artifactId, item.matched]), [['1.0.0', '2', '201', true], ['1.0.1', '3', '301', true]]);
  assert.deepEqual(await findPending(runs, source({ info: {} }), { now }), []);
  const done = await findPending(runs, source({ info, assets: { '1.0.0': ['release-evidence.json'] } }), { now });
  assert.deepEqual(done.map((item) => item.version), ['1.0.1']);
});

test('after a re-run of the publish run, the attempt whose digest is public is chosen', async () => {
  const runs = [run(2, 'publish Detox 1.0.0 by @a')];
  const artifacts = { 2: artifactsOf(2, { 1: A, 2: B }) };
  const first = await findPending(runs, source({ info: { '1.0.0': { integrity: A } }, artifacts }), { now });
  assert.deepEqual([first[0].attempt, first[0].artifactId, first[0].matched], ['1', '201', true]);
  const second = await findPending(runs, source({ info: { '1.0.0': { integrity: B } }, artifacts }), { now });
  assert.deepEqual([second[0].attempt, second[0].artifactId, second[0].matched], ['2', '202', true]);
});

test('when no attempt carries the public digest the newest attempt is returned unmatched', async () => {
  const runs = [run(2, 'publish Detox 1.0.0 by @a')];
  const artifacts = { 2: artifactsOf(2, { 1: A, 2: A }) };
  const found = await findPending(runs, source({ info: { '1.0.0': { integrity: B } }, artifacts }), { now });
  assert.deepEqual([found[0].attempt, found[0].matched], ['2', false]);
});

test('a version public for 5 days is picked up by the schedule', async () => {
  const runs = [run(2, 'publish Detox 1.0.0 by @a', '2026-06-04T00:00:00Z')];
  const info = { '1.0.0': { integrity: A, publishedAt: '2026-06-05T00:00:00Z' } };
  assert.deepEqual((await findPending(runs, source({ info }), { now })).map((item) => item.version), ['1.0.0']);
  assert.deepEqual((await findPending(runs, source({ info }), { now, only: '1.0.0' })).map((item) => item.version), ['1.0.0']);
  assert.deepEqual(await findPending(runs, source({ info }), { now, only: '1.0.1' }), []);
});

test('a version without the artifacts of the staged flow is not picked, at any age', async () => {
  const runs = [run(2, 'publish Detox 1.0.0-alpha.1 by @a', '2026-06-01T00:00:00Z'), run(3, 'publish Detox 1.0.1 by @a', '2026-06-08T00:00:00Z')];
  const info = { '1.0.0-alpha.1': { integrity: A }, '1.0.1': { integrity: A } };
  const unmarked = { 2: [{ id: 1, name: 'release-2-1', expired: false }] };
  assert.deepEqual((await findPending(runs, source({ info, artifacts: unmarked }), { now })).map((item) => item.version), ['1.0.1']);
  assert.deepEqual(await findPending(runs, source({ info, artifacts: unmarked }), { now, only: '1.0.0-alpha.1' }), []);
});

test('a late completion of an older version on a line does not move the line tag', () => {
  const published = ['1.0.0', '2.0.0-alpha.1', '2.0.0-alpha.2', '2.0.0-alpha.3', '2.0.0-rc.1'];
  assert.equal(lineOf('2.0.0-alpha.10'), 'alpha');
  assert.equal(lineOf('1.0.0'), '');
  assert.deepEqual(currentOnLine(['2.0.0-alpha.2'], published), []);
  assert.deepEqual(currentOnLine(['2.0.0-alpha.3', '2.0.0-alpha.2', '2.0.0-rc.1'], published), ['2.0.0-alpha.3', '2.0.0-rc.1']);
  assert.deepEqual(currentOnLine(['2.0.0-alpha.9'], ['2.0.0-alpha.10']), []);
});

test('the farm takes a version only when no public release of any line is higher', () => {
  const rc = ['2.0.0-alpha.11', '2.0.0-rc.1'];
  assert.equal(farmVersion(['2.0.0-alpha.12'], rc), '');
  assert.equal(farmVersion(['2.0.0-alpha.12'], ['2.0.0-alpha.11', '2.0.0']), '');
  assert.equal(farmVersion(['2.0.0-rc.2'], rc), '2.0.0-rc.2');
  assert.equal(farmVersion(['2.0.0-rc.1'], rc), '2.0.0-rc.1');
  assert.equal(farmVersion(['2.0.0-alpha.12', '2.0.0-rc.1'], [...rc, '2.0.0-alpha.12']), '2.0.0-rc.1');
  assert.equal(farmVersion(['2.0.0-rc.1', '2.0.0-alpha.12'], [...rc, '2.0.0-alpha.12']), '2.0.0-rc.1');
  assert.equal(farmVersion(['2.0.0-alpha.2', '1.0.0'], ['1.0.0', '2.0.0-alpha.2']), '2.0.0-alpha.2');
  assert.equal(farmVersion(['2.0.0-alpha.3'], ['2.0.0-alpha.3', '2.0.0-snapshot.gha.9', '3.0.0-next.1', '0.0.0']), '2.0.0-alpha.3');
  assert.equal(farmVersion([], rc), '');
});

test('a version without unexpired artifacts is skipped', async () => {
  const runs = [run(2, 'publish Detox 1.0.0 by @a')];
  const info = { '1.0.0': { integrity: A } };
  const expired = artifactsOf(2).map((item) => ({ ...item, expired: true }));
  assert.deepEqual(await findPending(runs, source({ info, artifacts: { 2: expired } }), { now }), []);
  assert.deepEqual(await findPending(runs, source({ info, artifacts: { 2: [{ id: 1, name: 'release-2-1', expired: false }] } }), { now }), []);
});

test('the release notes get one evidence section with versions, scan time and commands', () => {
  const { report } = goodReport();
  const body = withEvidenceSection('Notes', report);
  assert.match(body, /## Release evidence/);
  assert.match(body, /- ws 8\.23\.2 \(MIT\)/);
  assert.match(body, /gh attestation verify .* --predicate-type https:\/\/github\.com\/JenSoftNet\/Detox\/release-evidence\/v1/);
  assert.match(body, /--source-ref refs\/heads\/master/);
  assert.match(body, /npm audit signatures/);
  assert.match(evidenceSection(report), new RegExp(report.scan.scannedAt));
  assert.equal(withEvidenceSection(body, report), body);
});
