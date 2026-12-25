#!/usr/bin/env node
/**
 * Fails when a third-party package that ships inside the published tarball
 * has a known advisory, whatever its severity.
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
 * any advisory. A request that times out, fails, or gets an
 * answer of another shape fails the script too. A second request carries one
 * known vulnerable version (ws@8.17.0) as a canary: the script fails when the
 * service reports no advisory for it. The canary is not part of the report.
 *
 *   node scripts/release/audit-bundled.cjs               # after `yarn install`
 *   node scripts/release/audit-bundled.cjs --self-check  # the gate fails on ws@8.17.0 and passes on the current lock
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ADVISORY_URL, isPlainObject, requestAdvisories: baseRequest } = require('./advisory-service.cjs');

const repoRoot = path.resolve(__dirname, '..', '..');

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

/** The canary: a version with a known advisory. The scan fails when the service does not report it. */
const CANARY = { name: 'ws', version: '8.17.0' };

const isAdvisory = (value) => isPlainObject(value) && typeof value.severity === 'string';

/** One request for every package, retried on network errors, 429 and 5xx. */
const requestAdvisories = (packages, options) => baseRequest(packages, { isEntry: isAdvisory, ...options });

/**
 * Fails unless the service reports an advisory for the canary. The canary goes
 * in a request of its own, because the answer is keyed by name and cannot tell
 * the versions of a name apart.
 */
async function requireCanary(options) {
  const answer = await requestAdvisories([CANARY], options);
  if ((answer[CANARY.name] ?? []).length === 0) {
    throw new Error(`the advisory service did not report the canary ${CANARY.name}@${CANARY.version}`);
  }
}

/** Every known advisory of the packages: `[{ name, versions, advisory }]`. */
async function knownAdvisories(packages, options) {
  const answer = await requestAdvisories(packages, options);
  const found = [];
  for (const [name, list] of Object.entries(answer)) {
    const versions = packages.filter((p) => p.name === name).map((p) => p.version);
    for (const advisory of list) {
      found.push({ name, versions, advisory });
    }
  }
  return found;
}

/** The esbuild metafile of each bundle, from a fresh build into a scratch directory. */
function buildMetafiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-audit-meta-'));
  try {
    execFileSync(process.execPath, [path.join(repoRoot, 'esbuild.config.js'), '--metafile-dir', dir], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    return fs.readdirSync(dir).map((file) => readJson(path.join(dir, file)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  // Loaded here because these modules read the exports of this one.
  const { auditCurrentBundle } = require('./evidence.cjs');
  if (argv.includes('--self-check')) {
    const seeded = await knownAdvisories([{ name: 'ws', version: '8.17.0' }]);
    if (seeded.length === 0) throw new Error('self-check: ws@8.17.0 raised no advisory');
    console.log(`self-check: seeded ws@8.17.0 is refused (${seeded.length} advisories)`);
  }
  if (!(await auditCurrentBundle())) process.exit(1);
}

module.exports = {
  ADVISORY_URL,
  packageDirsOf,
  bundledPackages,
  declaredPackages,
  knownAdvisories,
  requestAdvisories,
  requireCanary,
  CANARY,
  buildMetafiles,
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`audit-bundled: FAIL — ${err.message}`);
    process.exit(1);
  });
}
