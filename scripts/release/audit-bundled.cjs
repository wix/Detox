#!/usr/bin/env node
/**
 * Fails when a third-party package that ships inside the published tarball
 * has a known advisory of severity high or critical.
 *
 * The package list is read from the build, not written by hand: esbuild is
 * run with `--metafile-dir`, which lists every file that went into each
 * bundle, and every file under a `node_modules/<package>` directory names
 * a bundled package. The installed version comes from that directory's own
 * package.json. Packages declared in the published manifest's `dependencies`
 * and `optionalDependencies` are added to the list.
 *
 * The list goes to the npm registry advisory service in one request. The
 * service answers with the advisories of each name, and the script fails on
 * severity high or critical. A request that times out, fails, or gets an
 * answer of another shape fails the script too.
 *
 *   node scripts/release/audit-bundled.cjs               # after `yarn install`
 *   node scripts/release/audit-bundled.cjs --self-check  # the gate fails on ws@8.17.0 and passes on the current lock
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..');
const ADVISORY_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const BLOCKING = new Set(['high', 'critical']);

/** The `node_modules/<package>` directories named by a metafile's inputs. */
function packageDirsOf(metafile) {
  const dirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const marker = input.lastIndexOf('node_modules/');
    if (marker === -1) continue;
    const parts = input.slice(marker + 'node_modules/'.length).split('/');
    const length = parts[0].startsWith('@') ? 2 : 1;
    dirs.add(input.slice(0, marker) + 'node_modules/' + parts.slice(0, length).join('/'));
  }
  return dirs;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** `name@version` of every third-party package in the given metafiles. */
function bundledPackages(metafiles, root = repoRoot) {
  const found = new Map();
  for (const metafile of metafiles) {
    for (const dir of packageDirsOf(metafile)) {
      const { name, version } = readJson(path.join(root, dir, 'package.json'));
      found.set(`${name}@${version}`, { name, version });
    }
  }
  return [...found.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

/** Registry dependencies the published manifest declares, at their installed version. */
function declaredPackages(root = repoRoot) {
  const manifest = readJson(path.join(root, 'detox', 'package.json'));
  const names = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})];
  return names.map((name) => {
    const installed = readJson(path.join(root, 'detox', 'node_modules', name, 'package.json'));
    return { name, version: installed.version };
  });
}

const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const BACKOFF_MS = 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The service's answer, checked: an object keyed by requested package name, each value a list of advisories. */
function checkAnswer(body, names) {
  if (!isPlainObject(body)) throw new Error('the advisory service answered with something other than an object');
  for (const [name, list] of Object.entries(body)) {
    if (!names.includes(name)) throw new Error(`the advisory service answered with an unexpected key "${name}"`);
    if (!Array.isArray(list) || !list.every((a) => isPlainObject(a) && typeof a.severity === 'string')) {
      throw new Error(`the advisory service answered with a malformed list for ${name}`);
    }
  }
  return body;
}

/** One request for every package, retried on network errors, 429 and 5xx. */
async function requestAdvisories(packages, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, sleep = wait } = {}) {
  const request = {};
  for (const { name, version } of packages) (request[name] ??= []).push(version);
  const names = Object.keys(request);
  let failure;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS * 2 ** (attempt - 1));
    let response;
    try {
      response = await fetchImpl(ADVISORY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      failure = new Error(`the advisory service did not answer: ${err.message}`);
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      failure = new Error(`the advisory service answered ${response.status}`);
      continue;
    }
    if (!response.ok) throw new Error(`the advisory service answered ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch (err) {
      throw new Error(`the advisory service answered with unreadable JSON: ${err.message}`);
    }
    return checkAnswer(body, names);
  }
  throw failure;
}

/** The blocking advisories: `[{ name, versions, advisory }]`. */
async function blockingAdvisories(packages, options) {
  const answer = await requestAdvisories(packages, options);
  const blocking = [];
  for (const [name, list] of Object.entries(answer)) {
    const versions = packages.filter((p) => p.name === name).map((p) => p.version);
    for (const advisory of list) {
      if (BLOCKING.has(advisory.severity)) blocking.push({ name, versions, advisory });
    }
  }
  return blocking;
}

function currentBundle() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-audit-meta-'));
  try {
    execFileSync(process.execPath, [path.join(repoRoot, 'esbuild.config.js'), '--metafile-dir', dir], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const metafiles = fs.readdirSync(dir).map((file) => readJson(path.join(dir, file)));
    return [...bundledPackages(metafiles), ...declaredPackages()];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function describe({ name, versions, advisory }) {
  return `${name}@${versions.join(', ')}: ${advisory.severity} — ${advisory.title} (${advisory.url})`;
}

async function main(argv) {
  const packages = currentBundle();
  console.log(`audit-bundled: ${packages.length} packages in the tarball: ${packages.map((p) => `${p.name}@${p.version}`).join(', ')}`);

  if (argv.includes('--self-check')) {
    const seeded = await blockingAdvisories([{ name: 'ws', version: '8.17.0' }]);
    if (seeded.length === 0) throw new Error('self-check: ws@8.17.0 raised no high or critical advisory');
    console.log(`self-check: seeded ws@8.17.0 is refused (${seeded.length} blocking advisories)`);
  }

  const blocking = await blockingAdvisories(packages);
  if (blocking.length > 0) {
    console.error('audit-bundled: FAIL — high or critical advisories in packages shipped in the tarball:');
    for (const entry of blocking) console.error(`  ${describe(entry)}`);
    process.exit(1);
  }
  console.log('audit-bundled: PASS — no high or critical advisory in the packages shipped in the tarball');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`audit-bundled: FAIL — ${err.message}`);
    process.exit(1);
  });
}

module.exports = { packageDirsOf, bundledPackages, blockingAdvisories, requestAdvisories };
