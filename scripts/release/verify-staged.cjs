#!/usr/bin/env node
/**
 * Maintainer check before approving a staged version: downloads the staged bytes with
 * `npm stage download <stage-id>` and compares them with the attested evidence report.
 * `npm stage download` needs an interactive npm login, so this runs on a maintainer machine.
 *
 *   node scripts/release/verify-staged.cjs <stage-id>
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exec } = require('./artifact.cjs');
const { checkTarball } = require('./publish-gate.cjs');

function findTarball(directory) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.tgz')) found.push(file);
    }
  };
  walk(directory);
  if (found.length !== 1) throw new Error(`Expected one downloaded tarball, found ${found.length}`);
  return found[0];
}

async function main(id) {
  if (!id) throw new Error('Usage: verify-staged.cjs <stage-id>');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-'));
  try {
    exec('npm', ['stage', 'download', id], { cwd: directory, stdio: ['inherit', 'inherit', 'inherit'] });
    const { report } = await checkTarball({ tarball: findTarball(directory), report: null });
    console.log(`verify-staged: ${report.package.name}@${report.package.version} matches ${report.tarball.sha512}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main(process.argv[2]).catch((error) => {
  console.error(`verify-staged: FAIL — ${error.message}`);
  process.exit(1);
});
