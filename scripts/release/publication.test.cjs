const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lineTag, publishPackages, waitUntilVisible } = require('./publication.cjs');

const pkg = { name: 'example', version: '2.0.0', npmTag: 'latest', integrity: 'sha512-exact' };
const published = (p) => ({ name: p.name, version: p.version, dist: { integrity: p.integrity } });

test('a lost response after npm success resumes without a second publish', async () => {
  let registry = null;
  let calls = 0;
  const lookup = async (_name, selected) =>
    selected === 'latest' ? { version: '1.0.0' } : registry;
  await assert.rejects(
    publishPackages([pkg], {
      lookup,
      publish: async (p) => {
        calls++;
        registry = published(p);
        throw new Error('connection lost');
      },
    }),
    /connection lost/
  );
  await publishPackages([pkg], {
    lookup,
    publish: async () => {
      calls++;
    },
  });
  assert.equal(calls, 1);
});

test('a partial multi-package publication resumes only the remaining package', async () => {
  const second = { ...pkg, name: 'second' };
  const registry = new Map();
  const calls = [];
  const lookup = async (name, selected) =>
    selected === 'latest' ? { version: '1.0.0' } : registry.get(name) || null;
  await assert.rejects(
    publishPackages([pkg, second], {
      lookup,
      publish: async (p) => {
        calls.push(p.name);
        if (p.name === 'second') throw new Error('registry unavailable');
        registry.set(p.name, published(p));
      },
    }),
    /registry unavailable/
  );
  await publishPackages([pkg, second], {
    lookup,
    publish: async (p) => {
      calls.push(p.name);
      registry.set(p.name, published(p));
    },
  });
  assert.deepEqual(calls, ['example', 'second', 'second']);
});

test('conflicting bytes and channel regression never reach npm publish', async () => {
  let calls = 0;
  await assert.rejects(
    publishPackages([pkg], {
      lookup: async () => published({ ...pkg, integrity: 'sha512-other' }),
      publish: async () => {
        calls++;
      },
    }),
    /Conflicting/
  );
  await assert.rejects(
    publishPackages([pkg], {
      lookup: async (_name, selected) => (selected === 'latest' ? { version: '3.0.0' } : null),
      publish: async () => {
        calls++;
      },
    }),
    /backward/
  );
  assert.equal(calls, 0);
});

test('an unconfirmed publish fails, preserving the selected version for recovery', async () => {
  await assert.rejects(
    publishPackages([pkg], {
      lookup: async () => null,
      publish: async () => {},
      poll: { intervalMs: 0, attempts: 3, sleep: async () => {} },
    }),
    /not confirmed/
  );
});

test('a version hidden by npm validation is awaited, not treated as a failure', async () => {
  let lookups = 0;
  const sleeps = [];
  const lookup = async (_name, selected) => {
    if (selected === 'latest') return { version: '1.0.0' };
    return ++lookups > 3 ? published(pkg) : null;
  };
  await publishPackages([pkg], {
    lookup,
    publish: async () => {},
    poll: { intervalMs: 5, attempts: 10, sleep: async (ms) => sleeps.push(ms) },
  });
  assert.deepEqual(sleeps, [5, 5]);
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
  const tags = { latest: { version: '2.0.0-alpha.4' }, alpha: { version: '2.0.0-alpha.1' } };
  let registry = null;
  const moved = [];
  const options = {
    lookup: async (_name, selected) => (selected === alpha.version ? registry : tags[selected] ?? null),
    publish: async (p) => {
      registry = published(p);
    },
    tag: async (p, tag) => {
      moved.push(`${tag}@${p.version}`);
      tags[tag] = { version: p.version };
    },
    prereleaseTags: ['next', 'rc', 'alpha'],
  };
  await publishPackages([alpha], options);
  assert.deepEqual(moved, ['alpha@2.0.0-alpha.5']);
  await publishPackages([alpha], options);
  assert.deepEqual(moved, ['alpha@2.0.0-alpha.5']);
});

test('only a prerelease of a known line under latest has a line tag', () => {
  const lines = ['next', 'rc', 'alpha'];
  assert.equal(lineTag({ version: '2.0.0-rc.1', npmTag: 'latest' }, lines), 'rc');
  assert.equal(lineTag({ version: '2.0.0-rc.1', npmTag: 'rc' }, lines), null);
  assert.equal(lineTag({ version: '2.0.0', npmTag: 'latest' }, lines), null);
  assert.equal(lineTag({ version: '2.0.0-snapshot.gha.1', npmTag: 'latest' }, lines), null);
});
