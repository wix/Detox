const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lineTag, moveLineTags, requireStagingOperation, stageId, stageOutcome, stagePackages, waitUntilVisible } = require('./publication.cjs');

const pkg = { name: 'example', version: '2.0.0', npmTag: 'latest', integrity: 'sha512-exact' };
const published = (p) => ({ name: p.name, version: p.version, dist: { integrity: p.integrity } });

test('a public package with the artifact integrity is not staged again', async () => {
  let calls = 0;
  const states = await stagePackages([pkg], {
    lookup: async (_name, selected) => (selected === pkg.version ? published(pkg) : null),
    stage: async () => {
      calls++;
    },
  });
  assert.equal(calls, 0);
  assert.deepEqual(states.map((item) => item.state), ['public']);
});

test('an unpublished package is staged once and reported as staged', async () => {
  const staged = [];
  const states = await stagePackages([pkg], {
    lookup: async (_name, selected) => (selected === 'latest' ? { version: '1.0.0' } : null),
    stage: async (p) => {
      staged.push(p.name);
    },
  });
  assert.deepEqual(staged, ['example']);
  assert.deepEqual(states.map((item) => item.state), ['staged']);
});

test('a failed stage of the second package leaves the first one alone on resume', async () => {
  const second = { ...pkg, name: 'second' };
  const registry = new Map();
  const calls = [];
  const lookup = async (name, selected) =>
    selected === 'latest' ? { version: '1.0.0' } : registry.get(name) || null;
  await assert.rejects(
    stagePackages([pkg, second], {
      lookup,
      stage: async (p) => {
        calls.push(p.name);
        if (p.name === 'second') throw new Error('registry unavailable');
        registry.set(p.name, published(p));
      },
    }),
    /registry unavailable/
  );
  await stagePackages([pkg, second], {
    lookup,
    stage: async (p) => {
      calls.push(p.name);
      registry.set(p.name, published(p));
    },
  });
  assert.deepEqual(calls, ['example', 'second', 'second']);
});

test('conflicting bytes and channel regression never reach npm', async () => {
  let calls = 0;
  await assert.rejects(
    stagePackages([pkg], {
      lookup: async () => published({ ...pkg, integrity: 'sha512-other' }),
      stage: async () => {
        calls++;
      },
    }),
    /Conflicting/
  );
  await assert.rejects(
    stagePackages([pkg], {
      lookup: async (_name, selected) => (selected === 'latest' ? { version: '3.0.0' } : null),
      stage: async () => {
        calls++;
      },
    }),
    /backward/
  );
  assert.equal(calls, 0);
});

test('waitUntilVisible stops after the configured attempts', async () => {
  let calls = 0;
  const state = await waitUntilVisible(
    pkg,
    async () => {
      calls++;
      return null;
    },
    { intervalMs: 0, attempts: 4, sleep: async () => {} }
  );
  assert.equal(state, 'publish');
  assert.equal(calls, 4);
});

test('a prerelease under latest moves the tag of its line, never backward', async () => {
  const alpha = { ...pkg, version: '2.0.0-alpha.5' };
  const tags = { latest: { version: '2.0.0-alpha.5' }, alpha: { version: '2.0.0-alpha.1' } };
  const moved = [];
  const options = {
    lookup: async (_name, selected) => tags[selected] ?? null,
    tag: async (p, tag) => {
      moved.push(`${tag}@${p.version}`);
      tags[tag] = { version: p.version };
    },
    prereleaseTags: ['next', 'rc', 'alpha'],
  };
  await moveLineTags([alpha], options);
  assert.deepEqual(moved, ['alpha@2.0.0-alpha.5']);
  await moveLineTags([alpha], options);
  assert.deepEqual(moved, ['alpha@2.0.0-alpha.5']);
});

test('only a prerelease of a known line under latest has a line tag', () => {
  const lines = ['next', 'rc', 'alpha'];
  assert.equal(lineTag({ version: '2.0.0-rc.1', npmTag: 'latest' }, lines), 'rc');
  assert.equal(lineTag({ version: '2.0.0-rc.1', npmTag: 'rc' }, lines), null);
  assert.equal(lineTag({ version: '2.0.0', npmTag: 'latest' }, lines), null);
  assert.equal(lineTag({ version: '2.0.0-snapshot.gha.1', npmTag: 'latest' }, lines), null);
});

test('a staged version with a printed id yields the id', () => {
  const out = stageOutcome({ status: 0, stdout: 'Staged. Stage ID: stg_8f3k2j1\n' }, 'p@1.0.0');
  assert.deepEqual(out, { state: 'staged', id: 'stg_8f3k2j1' });
});

test('a staged version prints its id in the `staged with id` line', () => {
  const stdout = [
    'npm notice',
    'npm notice 📦  @jensoft-net/detox@21.0.0-alpha.11',
    'npm notice Tarball Details',
    'npm notice name: @jensoft-net/detox',
    'npm notice version: 21.0.0-alpha.11',
    '+ @jensoft-net/detox@21.0.0-alpha.11 (staged with id 44aaae94-4fb7-420b-8ff6-a96eb4caf59a)',
    '',
  ].join('\n');
  assert.deepEqual(stageOutcome({ status: 0, stdout }, 'p@1.0.0'), { state: 'staged', id: '44aaae94-4fb7-420b-8ff6-a96eb4caf59a' });
  assert.equal(stageId(stdout), '44aaae94-4fb7-420b-8ff6-a96eb4caf59a');
});

test('a staged version with no printed id is still staged', () => {
  assert.deepEqual(stageOutcome({ status: 0, stdout: 'done\n' }, 'p@1.0.0'), { state: 'staged', id: '' });
});

test('E409 on a resume counts as already staged', () => {
  const out = stageOutcome({ status: 1, stderr: 'npm error code E409\n' }, 'p@1.0.0', { resume: true });
  assert.deepEqual(out, { state: 'already', id: '' });
});

test('E409 on a publish run fails and names the resume operation and the stage checks', () => {
  const failure = (error) =>
    /resume operation/.test(error.message) &&
    /npm stage list/.test(error.message) &&
    /node scripts\/release\/verify-staged\.cjs <stage-id>/.test(error.message);
  assert.throws(() => stageOutcome({ status: 1, stderr: 'npm error code E409\n' }, 'p@1.0.0'), failure);
});

test('any other failure stops the job', () => {
  assert.throws(
    () => stageOutcome({ status: 1, stderr: 'npm error code E403\n' }, 'p@1.0.0', { resume: true }),
    /npm stage publish failed for p@1.0.0/
  );
});

test('only publish and resume stage a version', () => {
  requireStagingOperation('publish');
  requireStagingOperation('resume');
  for (const operation of ['dry-run', 'complete', '', undefined]) {
    assert.throws(() => requireStagingOperation(operation), /does not stage a version/);
  }
});
