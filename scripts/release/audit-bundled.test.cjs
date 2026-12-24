const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { packageDirsOf, bundledPackages, knownAdvisories } = require('./audit-bundled.cjs');

test('packageDirsOf names each package under node_modules, scoped or not, nested or not', () => {
  const dirs = packageDirsOf({
    inputs: {
      'packages/core/src/settings.ts': {},
      'packages/core/node_modules/zod/v4/index.js': {},
      'packages/core/node_modules/zod/v4/core/api.js': {},
      'node_modules/@scope/lib/dist/a.js': {},
      'node_modules/outer/node_modules/inner/index.js': {},
    },
  });
  assert.deepEqual([...dirs].sort(), [
    'node_modules/@scope/lib',
    'node_modules/outer/node_modules/inner',
    'packages/core/node_modules/zod',
  ]);
});

test('bundledPackages reads the installed version of each package', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-bundled-test-'));
  try {
    fs.mkdirSync(path.join(root, 'node_modules', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'lib', 'package.json'), '{"name":"lib","version":"1.2.3"}');
    const list = bundledPackages([{ inputs: { 'node_modules/lib/index.js': {} } }], root);
    assert.deepEqual(list, [{ name: 'lib', version: '1.2.3' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const noSleep = async () => {};
const answer = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const service = (table) => async (_url, init) => {
  const names = Object.keys(JSON.parse(init.body));
  return answer(Object.fromEntries(names.filter((n) => table[n]).map((n) => [n, table[n]])));
};
const ws = [{ name: 'ws', version: '1.0.0' }];
const quick = (fetchImpl, extra = {}) => ({ fetchImpl, sleep: noSleep, timeoutMs: 50, ...extra });

test('a high advisory fails and names the package', async () => {
  const fake = service({ ws: [{ severity: 'high', title: 'seeded', url: 'u' }] });
  const found = await knownAdvisories(ws, quick(fake));
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'ws');
});

test('a critical advisory fails', async () => {
  const fake = service({ x: [{ severity: 'critical', title: 't', url: 'u' }] });
  assert.equal((await knownAdvisories([{ name: 'x', version: '1.0.0' }], quick(fake))).length, 1);
});

test('severity is compared without regard to case', async () => {
  const fake = service({ ws: [{ severity: 'HIGH', title: 't', url: 'u' }] });
  assert.equal((await knownAdvisories(ws, quick(fake))).length, 1);
});

test('a low advisory fails', async () => {
  const fake = service({ ws: [{ severity: 'low', title: 't', url: 'u' }] });
  assert.equal((await knownAdvisories(ws, quick(fake))).length, 1);
});

test('a moderate advisory fails', async () => {
  const fake = service({ ws: [{ severity: 'moderate', title: 't', url: 'u' }] });
  assert.equal((await knownAdvisories(ws, quick(fake))).length, 1);
});

test('an advisory with an unknown severity string fails', async () => {
  const fake = service({ ws: [{ severity: 'informational', title: 't', url: 'u' }] });
  assert.equal((await knownAdvisories(ws, quick(fake))).length, 1);
});

test('all packages go out in one request', async () => {
  let calls = 0;
  let sent;
  const fake = async (_url, init) => {
    calls++;
    sent = JSON.parse(init.body);
    return answer({});
  };
  await knownAdvisories([...ws, { name: 'zod', version: '2.0.0' }, { name: 'zod', version: '3.0.0' }], quick(fake));
  assert.equal(calls, 1);
  assert.deepEqual(sent, { ws: ['1.0.0'], zod: ['2.0.0', '3.0.0'] });
});

test('a request that does not answer in time fails after its retries', async () => {
  let calls = 0;
  const hang = (_url, init) =>
    new Promise((_resolve, reject) => {
      calls++;
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  await assert.rejects(knownAdvisories(ws, quick(hang, { timeoutMs: 10 })), /did not answer/);
  assert.equal(calls, 3);
});

test('a 5xx answer is retried and a later good answer is used', async () => {
  const replies = [answer({}, 503), answer({}, 429), answer({ ws: [{ severity: 'high', title: 't', url: 'u' }] })];
  const waits = [];
  const fake = async () => replies.shift();
  const found = await knownAdvisories(ws, { fetchImpl: fake, sleep: async (ms) => void waits.push(ms) });
  assert.equal(found.length, 1);
  assert.deepEqual(waits, [1000, 2000]);
});

test('a 5xx answer that does not clear fails', async () => {
  const fake = async () => answer({}, 502);
  await assert.rejects(knownAdvisories(ws, quick(fake)), /502/);
});

test('a 4xx answer fails at once', async () => {
  let calls = 0;
  const fake = async () => {
    calls++;
    return answer({}, 400);
  };
  await assert.rejects(knownAdvisories(ws, quick(fake)), /400/);
  assert.equal(calls, 1);
});

test('a 200 with an error body fails', async () => {
  for (const body of [{ error: 'rate limited' }, [], null, 'ok', { ws: 'none' }, { ws: [{ title: 'no severity' }] }]) {
    await assert.rejects(knownAdvisories(ws, quick(async () => answer(body))), /advisory service answered with/, JSON.stringify(body));
  }
});

test('a 200 with malformed JSON fails', async () => {
  const fake = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('Unexpected token <');
    },
  });
  await assert.rejects(knownAdvisories(ws, quick(fake)), /unreadable JSON/);
});
