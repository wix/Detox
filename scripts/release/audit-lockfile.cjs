#!/usr/bin/env node
/**
 * Fails when `yarn.lock` pins a package version that the npm registry
 * advisory service marks as malicious code. It reads only the lockfile and
 * uses only Node built-ins, so it runs before `yarn install`.
 *
 * Every registry package of every workspace, dev tools included, is read from
 * the `resolution:` lines of the lockfile. The names and versions go to the
 * npm registry advisory service in batches. An advisory marks malicious code
 * when its `cwe` list holds CWE-506 (embedded malicious code) or CWE-912
 * (hidden functionality), or when its `title` names malware or a malicious
 * package, code, version or release.
 *
 * Every batch also carries one known malicious version (chalk@5.6.1) as a
 * canary: the script fails when the answer for a batch does not flag it.
 * A request that times out, fails, or gets an answer of another shape fails
 * the script too.
 *
 *   node scripts/release/audit-lockfile.cjs               # before `yarn install`
 *   node scripts/release/audit-lockfile.cjs --self-check  # known malicious versions are refused, ws@8.17.0 is not
 *
 * A summary is appended to the file named by `GITHUB_STEP_SUMMARY` when set.
 */
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..');
const ADVISORY_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const MALWARE_CWES = ['CWE-506', 'CWE-912'];
const MALWARE_TITLE = /\bmalware\b|\bmalicious (?:package|code|version|release)\b/i;
const BATCH_SIZE = 250;
const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const BACKOFF_MS = 1000;

const KNOWN_MALICIOUS = [
  { name: 'chalk', version: '5.6.1' },
  { name: '@ctrl/tinycolor', version: '4.1.1' },
  { name: 'flatmap-stream', version: '0.1.1' },
];
const CANARY = KNOWN_MALICIOUS[0];
const KNOWN_ORDINARY = { name: 'ws', version: '8.17.0' };

/** Every `name@npm:version` resolution of the lockfile, as `[{ name, version }]`. */
function parseLockfile(text) {
  const found = new Map();
  for (const line of text.split('\n')) {
    const match = /^ {2}resolution: "((?:@[^@/"]+\/)?[^@/"]+)@npm:([^"]+)"$/.exec(line);
    if (!match) continue;
    found.set(`${match[1]}@${match[2]}`, { name: match[1], version: match[2] });
  }
  return [...found.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

/** True when the advisory marks malicious code. */
function isMalware(advisory) {
  return advisory.cwe.some((cwe) => MALWARE_CWES.includes(cwe)) || MALWARE_TITLE.test(advisory.title);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAdvisory(value) {
  return (
    isPlainObject(value) &&
    typeof value.title === 'string' &&
    Array.isArray(value.cwe) &&
    value.cwe.every((entry) => typeof entry === 'string')
  );
}

/** The service's answer, checked: an object keyed by requested package name, each value a list of advisories. */
function checkAnswer(body, names) {
  if (!isPlainObject(body)) throw new Error('the advisory service answered with something other than an object');
  for (const [name, list] of Object.entries(body)) {
    if (!names.includes(name)) throw new Error(`the advisory service answered with an unexpected key "${name}"`);
    if (!Array.isArray(list) || !list.every(isAdvisory)) {
      throw new Error(`the advisory service answered with a malformed list for ${name}`);
    }
  }
  return body;
}

/** One request, retried on network errors, 429 and 5xx. */
async function requestBatch(packages, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, sleep = wait } = {}) {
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

const adviceKey = (advisory) => String(advisory.id ?? advisory.url ?? advisory.title);

/** Names with their locked versions, in chunks of at most BATCH_SIZE names. */
function chunksByName(packages) {
  const byName = new Map();
  for (const { name, version } of packages) {
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(version);
  }
  const entries = [...byName.entries()];
  const chunks = [];
  for (let start = 0; start < entries.length; start += BATCH_SIZE) {
    chunks.push(entries.slice(start, start + BATCH_SIZE).flatMap(([name, versions]) => versions.map((version) => ({ name, version }))));
  }
  return chunks;
}

/**
 * The malware advisories of the given packages: `[{ name, versions, advisory }]`.
 * With a `canary` pair, each batch carries it and must flag it.
 */
async function malwareAdvisories(packages, options = {}) {
  const { canary, ...requestOptions } = options;
  const locked = new Set(packages.map((p) => `${p.name}@${p.version}`));
  const suspects = new Map();
  for (const chunk of chunksByName(packages)) {
    const sent = canary && !chunk.some((p) => p.name === canary.name && p.version === canary.version) ? [...chunk, canary] : chunk;
    const answer = await requestBatch(sent, requestOptions);
    if (canary && !(answer[canary.name] ?? []).some(isMalware)) {
      throw new Error(`the advisory service did not flag the canary ${canary.name}@${canary.version}`);
    }
    for (const [name, list] of Object.entries(answer)) {
      const versions = chunk.filter((p) => p.name === name).map((p) => p.version);
      const hits = list.filter(isMalware);
      if (hits.length > 0 && versions.length > 0) suspects.set(name, { versions, hits });
    }
  }
  const found = new Map();
  const add = (name, versions, advisory) => {
    const key = `${name}@${versions.join(',')}#${adviceKey(advisory)}`;
    if (!found.has(key)) found.set(key, { name, versions, advisory });
  };
  for (const [name, { versions, hits }] of suspects) {
    if (versions.length === 1 && !(canary && name === canary.name)) {
      for (const advisory of hits) add(name, versions, advisory);
      continue;
    }
    // Several locked versions (or the canary's name): ask per version to name the affected one.
    let named = false;
    for (const version of versions) {
      const answer = await requestBatch([{ name, version }], requestOptions);
      for (const advisory of (answer[name] ?? []).filter(isMalware)) {
        named = true;
        add(name, [version], advisory);
      }
    }
    if (!named && !(canary && name === canary.name && !locked.has(`${name}@${canary.version}`))) {
      for (const advisory of hits) add(name, versions, advisory);
    }
  }
  return [...found.values()];
}

function describe({ name, versions, advisory }) {
  return `${name}@${versions.join(', ')}: ${advisory.title} (${advisory.url ?? 'no url'}; ${advisory.cwe.join(', ')})`;
}

function writeSummary(lines, env = process.env) {
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}

async function selfCheck(options) {
  for (const seeded of KNOWN_MALICIOUS) {
    const refused = await malwareAdvisories([seeded], options);
    if (refused.length === 0) throw new Error(`self-check: ${seeded.name}@${seeded.version} raised no malware advisory`);
  }
  const ordinary = await malwareAdvisories([KNOWN_ORDINARY], options);
  if (ordinary.length > 0) {
    throw new Error(`self-check: ${KNOWN_ORDINARY.name}@${KNOWN_ORDINARY.version} raised a malware advisory`);
  }
  const names = KNOWN_MALICIOUS.map((p) => `${p.name}@${p.version}`).join(', ');
  console.log(`self-check: ${names} are refused; ${KNOWN_ORDINARY.name}@${KNOWN_ORDINARY.version} is not`);
}

async function main(argv) {
  if (argv.includes('--self-check')) await selfCheck();

  const packages = parseLockfile(fs.readFileSync(path.join(repoRoot, 'yarn.lock'), 'utf8'));
  if (packages.length === 0) throw new Error('yarn.lock lists no registry packages');
  const hits = await malwareAdvisories(packages, { canary: CANARY });
  const summary = `audit-lockfile: ${packages.length} packages checked, ${hits.length} malware advisories`;
  console.log(summary);
  writeSummary(['### Lockfile scan', '', `${packages.length} packages checked, ${hits.length} malware advisories`, ...hits.map((h) => `- ${describe(h)}`)]);
  if (hits.length > 0) {
    console.error('audit-lockfile: FAIL — yarn.lock pins packages with malware advisories:');
    for (const hit of hits) console.error(`  ${describe(hit)}`);
    process.exit(1);
  }
  console.log('audit-lockfile: PASS');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`audit-lockfile: FAIL — ${err.message}`);
    process.exit(1);
  });
}

module.exports = { parseLockfile, isMalware, malwareAdvisories, requestBatch };
