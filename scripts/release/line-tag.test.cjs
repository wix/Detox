const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'index.cjs');

// A registry that has no line tag yet: every lookup answers 404.
const NO_REGISTRY = "globalThis.fetch = async () => ({ status: 404, ok: false });\n";

// An npm that reports the minimum version and records every other call.
const STUB_NPM = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 11.21.0; exit 0; fi
echo "$@" >> "$NPM_CALLS"
`;

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'line-tag-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), STUB_NPM, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'registry.cjs'), NO_REGISTRY);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  return { root, bin, work, calls: path.join(root, 'npm-calls.txt') };
}

test('line-tag moves the tag in a clean checkout with no release directory', () => {
  const box = sandbox();
  try {
    const result = spawnSync(process.execPath, [script, 'line-tag'], {
      cwd: box.work,
      encoding: 'utf8',
      env: {
        PATH: `${box.bin}${path.delimiter}${process.env.PATH}`,
        NODE_OPTIONS: `--require ${path.join(box.root, 'registry.cjs')}`,
        NPM_CALLS: box.calls,
        GH_TOKEN: 'dummy',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.invalid/',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'dummy',
        RELEASE_LINE_TAGS: JSON.stringify([{ version: '21.0.0-alpha.3', tag: 'alpha' }]),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(box.calls, 'utf8').trim().split('\n'), [
      'dist-tag add @jensoft-net/detox@21.0.0-alpha.3 alpha',
    ]);
    assert.ok(fs.existsSync(path.join(box.work, '.release-artifacts', 'oidc.npmrc')));
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});
