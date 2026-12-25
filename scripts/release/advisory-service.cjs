/**
 * The client of the npm registry advisory service, shared by the lockfile
 * scan (audit-lockfile.cjs) and the bundled-package scan (audit-bundled.cjs).
 *
 * One request carries a list of `{ name, version }` pairs. The service answers
 * with an object keyed by package name; each value is the list of advisories
 * that match any requested version of that name. The request is retried on
 * network errors, 429 and 5xx. A timeout, an answer of another shape and any
 * other status throw.
 */
const ADVISORY_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const BACKOFF_MS = 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The answer, checked: an object keyed by requested package name, each value a list of entries `isEntry` accepts. */
function checkAnswer(body, names, isEntry) {
  if (!isPlainObject(body)) throw new Error('the advisory service answered with something other than an object');
  for (const [name, list] of Object.entries(body)) {
    if (!names.includes(name)) throw new Error(`the advisory service answered with an unexpected key "${name}"`);
    if (!Array.isArray(list) || !list.every(isEntry)) {
      throw new Error(`the advisory service answered with a malformed list for ${name}`);
    }
  }
  return body;
}

/** One request for the packages. `isEntry` accepts one advisory of the answer. */
async function requestAdvisories(packages, { isEntry, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, sleep = wait }) {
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
    return checkAnswer(body, names, isEntry);
  }
  throw failure;
}

module.exports = { ADVISORY_URL, isPlainObject, requestAdvisories };
