import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@detox-remote/protocol';
import { createDetoxRemoteServer, DEFAULT_HOST } from '@detox-remote/server';

import {
  decideHelper,
  defaultHelperDeps,
  describeFailure,
  drainTimeoutFrom,
  ensureLocalHelper,
  exitedBeforeReadiness,
  HelperHttpError,
  helperPoolFor,
  helperServerArgs,
  machineHelperPool,
  parseElapsedSeconds,
  restartLocalHelper,
  type HelperDeps,
  type HelperStatus,
  type LocalHelperCookie,
  type RetireAnswer,
} from '../local-helper';

const OLD = '21.0.0-alpha.7';
const NEW = '21.0.0-alpha.9';
const HELPER_PID = 4_000_001;
const SPAWNED_PID = 4_000_002;

const savedRoot = process.env.DETOX_LOCAL_HELPER_ROOT;

afterEach(() => {
  if (savedRoot === undefined) delete process.env.DETOX_LOCAL_HELPER_ROOT;
  else process.env.DETOX_LOCAL_HELPER_ROOT = savedRoot;
});

type Outcome<T> = T | Error;

interface FakeHelperSetup {
  /** No cookie on disk: no helper runs. */
  noCookie?: boolean;
  cookie?: Partial<LocalHelperCookie>;
  /** Status answers in order; the last one repeats. */
  status?: Outcome<HelperStatus>[];
  /** Retire answers in order; the last one repeats. */
  retire?: Outcome<RetireAnswer>[];
  probe?: Outcome<number>;
  /** Whether the helper exits after an accepted retire, SIGTERM, SIGKILL. */
  exitsOn?: ('retire' | 'SIGTERM' | 'SIGKILL')[];
  /** Start time of the process at the cookie pid, relative to the cookie's `startedAt`. */
  processStartOffsetMs?: number;
}

interface FakeHelper {
  root: string;
  deps: Partial<HelperDeps>;
  calls: string[];
  signals: NodeJS.Signals[];
  waits: string[];
  helperAlive(): boolean;
  /** The helper process exits on its own. */
  kill(): void;
  clock(): number;
}

function idle(): HelperStatus {
  return { kind: 'detox-local-helper', activeSessions: 0, holders: [] };
}

function busy(count = 1): HelperStatus {
  return {
    kind: 'detox-local-helper',
    activeSessions: count,
    holders: Array.from({ length: count }, (_, i) => ({ id: `run-${String(i)}`, connectedAt: '2026-12-21T04:20:00.000Z' })),
  };
}

function timeout(ms = 2000): Error {
  return new Error(`timed out after ${String(ms)}ms`);
}

function httpError(status: number): Error {
  return new HelperHttpError(status);
}

/**
 * A helper cookie on disk plus fake I/O around it: a virtual clock, a pid
 * that lives until the scripted signal, and a spawn that writes a fresh
 * cookie of this CLI's version.
 */
function fakeHelper(setup: FakeHelperSetup = {}): FakeHelper {
  const root = mkdtempSync(path.join(tmpdir(), 'detox-local-helper-unit-'));
  process.env.DETOX_LOCAL_HELPER_ROOT = root;
  const startedAt = Date.parse('2026-12-21T04:00:00.000Z');
  if (setup.noCookie !== true) {
    const cookie: LocalHelperCookie = {
      kind: 'detox-local-helper',
      pid: HELPER_PID,
      url: 'ws://127.0.0.1:49352',
      protocol: PROTOCOL_VERSION,
      token: '0123456789abcdef0123',
      detoxVersion: OLD,
      maxPool: 5,
      startedAt: new Date(startedAt).toISOString(),
      ...setup.cookie,
    };
    writeFileSync(path.join(root, 'server.json'), JSON.stringify(cookie), { mode: 0o600 });
  }
  let now = 0;
  let alive = true;
  const calls: string[] = [];
  const signals: NodeJS.Signals[] = [];
  const waits: string[] = [];
  const statuses = [...(setup.status ?? [idle()])];
  const retires = [...(setup.retire ?? [{ kind: 'retired' }])];
  const exitsOn: string[] = setup.exitsOn ?? ['retire', 'SIGTERM', 'SIGKILL'];
  const next = <T>(queue: Outcome<T>[]): T => {
    const value = queue.length > 1 ? queue.shift()! : queue[0];
    if (value instanceof Error) throw value;
    return value;
  };
  const deps: Partial<HelperDeps> = {
    fetchStatus: async () => {
      calls.push('status');
      if (!alive) throw new Error('fetch failed');
      return next(statuses);
    },
    postRetire: async () => {
      calls.push('retire');
      const answer = next(retires);
      if (answer.kind === 'retired' && exitsOn.includes('retire')) alive = false;
      return answer;
    },
    probe: async () => {
      calls.push('probe');
      const outcome = setup.probe ?? new Error('connect ECONNREFUSED');
      if (outcome instanceof Error) throw outcome;
      return { protocol: outcome, server: 'x' };
    },
    isPidAlive: (pid) => (pid === HELPER_PID ? alive : pid === SPAWNED_PID),
    kill: (pid, sig) => {
      if (pid !== HELPER_PID) throw new Error(`signalled pid ${String(pid)}`);
      signals.push(sig);
      if (exitsOn.includes(sig)) alive = false;
    },
    processStartedAt: (pid) => (pid === HELPER_PID ? startedAt + (setup.processStartOffsetMs ?? -1000) : undefined),
    spawn: async (cookiePath, maxPool) => {
      calls.push(`spawn:${String(maxPool)}`);
      const cookie: LocalHelperCookie = {
        kind: 'detox-local-helper',
        pid: SPAWNED_PID,
        url: 'ws://127.0.0.1:50000',
        protocol: PROTOCOL_VERSION,
        token: 'fresh-token-0123456789',
        detoxVersion: NEW,
        maxPool,
        startedAt: new Date().toISOString(),
      };
      writeFileSync(cookiePath, JSON.stringify(cookie), { mode: 0o600 });
      return cookie;
    },
    detoxVersion: () => NEW,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  };
  return {
    root,
    deps,
    calls,
    signals,
    waits,
    helperAlive: () => alive,
    kill: () => {
      alive = false;
    },
    clock: () => now,
  };
}

async function ensure(helper: FakeHelper, maxPool?: number, drainTimeoutMs = 60_000) {
  return ensureLocalHelper(
    { maxPool, spawnPool: 5 },
    { deps: helper.deps, drainTimeoutMs, onWait: (message) => helper.waits.push(message) },
  );
}

function cookieOnDisk(helper: FakeHelper): LocalHelperCookie {
  return JSON.parse(readFileSync(path.join(helper.root, 'server.json'), 'utf8')) as LocalHelperCookie;
}

describe('ensureLocalHelper: attach or spawn', () => {
  it('spawns a helper when there is no cookie', async () => {
    const helper = fakeHelper({ noCookie: true });
    expect(await ensure(helper)).toEqual({ url: 'ws://127.0.0.1:50000', maxPool: 5 });
    expect(helper.calls).toEqual(['spawn:5']);
  });

  it('spawns a helper when the cookie pid is dead, without calling it', async () => {
    const helper = fakeHelper({ cookie: { pid: 4_000_099 } });
    await ensure(helper, 3);
    expect(helper.calls).toEqual(['spawn:3']);
  });

  it('attaches to a helper of this version on the status answer alone, with no WebSocket probe', async () => {
    const helper = fakeHelper({ cookie: { detoxVersion: NEW }, status: [busy(2)] });
    expect(await ensure(helper, 5)).toEqual({ url: 'ws://127.0.0.1:49352', maxPool: 5 });
    expect(helper.calls).toEqual(['status']);
  });

  it('retries a slow status before it decides', async () => {
    const helper = fakeHelper({ cookie: { detoxVersion: NEW }, status: [timeout(), timeout(5000), idle()] });
    await ensure(helper);
    expect(helper.calls).toEqual(['status', 'status', 'status']);
  });
});

describe('ensureLocalHelper: a helper of another Detox version', () => {
  it('is retired when idle and replaced by one of this version', async () => {
    const helper = fakeHelper();
    const lease = await ensure(helper);
    expect(lease.url).toBe('ws://127.0.0.1:50000');
    expect(lease.notice).toBe(
      `replaced the local helper at ws://127.0.0.1:49352: it runs Detox ${OLD}, this CLI is ${NEW}`,
    );
    expect(lease.warning).toBeUndefined();
    expect(helper.calls).toEqual(['status', 'retire', 'spawn:5']);
    expect(helper.signals).toEqual([]);
    expect(cookieOnDisk(helper).detoxVersion).toBe(NEW);
  });

  it('is replaced when the cookie recorded no version', async () => {
    const helper = fakeHelper({ cookie: { detoxVersion: undefined } });
    expect((await ensure(helper)).notice).toMatch(/runs Detox \(version not recorded\)/);
  });

  it('retries a retire that meets a closing connection (409 with an idle status after it)', async () => {
    const helper = fakeHelper({
      status: [idle()],
      retire: [{ kind: 'busy', activeSessions: 1 }, { kind: 'retired' }],
    });
    const lease = await ensure(helper);
    expect(lease.notice).toMatch(/replaced/);
    expect(helper.calls).toEqual(['status', 'retire', 'status', 'retire', 'spawn:5']);
  });

  it('is replaced when the status answers only on a later, longer attempt', async () => {
    const helper = fakeHelper({ status: [timeout(), timeout(5000), idle()] });
    expect((await ensure(helper)).notice).toMatch(/replaced/);
  });

  it('gets SIGTERM when the retire call fails and a fresh status shows no sessions', async () => {
    const helper = fakeHelper({ status: [idle()], retire: [timeout(5000)] });
    expect((await ensure(helper)).notice).toMatch(/replaced/);
    expect(helper.signals).toEqual(['SIGTERM']);
    expect(helper.calls).toEqual(['status', 'retire', 'status', 'spawn:5']);
  });

  it('is replaced without a signal when a retire times out but reaches the helper', async () => {
    const helper = fakeHelper({ status: [idle()], retire: [timeout(5000)] });
    const postRetire = helper.deps.postRetire!;
    helper.deps.postRetire = async (...args) => {
      await postRetire(...args).catch(() => undefined);
      helper.kill();
      throw timeout(5000);
    };
    const lease = await ensure(helper);
    expect(lease.notice).toMatch(/replaced/);
    expect(helper.signals).toEqual([]);
    expect(helper.calls.at(-1)).toBe('spawn:5');
  });

  it('starts a helper when the cookie pid exits while its status is checked', async () => {
    const helper = fakeHelper({ status: [new Error('fetch failed')] });
    const fetchStatus = helper.deps.fetchStatus!;
    helper.deps.fetchStatus = async (...args) => {
      helper.kill();
      return fetchStatus(...args);
    };
    expect((await ensure(helper)).url).toBe('ws://127.0.0.1:50000');
    expect(helper.signals).toEqual([]);
  });

  it('gets SIGTERM, then SIGKILL, when it accepts the retire but does not exit', async () => {
    const helper = fakeHelper({ exitsOn: ['SIGKILL'] });
    await ensure(helper);
    expect(helper.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(helper.calls.at(-1)).toBe('spawn:5');
  });

  it('is not signalled when the retire call fails and a fresh status shows a session', async () => {
    const helper = fakeHelper({ status: [idle(), busy(1)], retire: [timeout(5000)] });
    await expect(ensure(helper, undefined, 0)).rejects.toThrow(/has 1 active session/);
    expect(helper.signals).toEqual([]);
    expect(helper.helperAlive()).toBe(true);
  });

  it('is left running, with the reasons named, when neither retire nor status answers', async () => {
    const helper = fakeHelper({ status: [idle(), timeout(10000)], retire: [timeout(5000)] });
    await expect(ensure(helper)).rejects.toThrow(
      /could not be retired \(timed out after 5000ms\), and its admin status did not answer in 3 attempts \(last: timed out after 10000ms\)/,
    );
    expect(helper.signals).toEqual([]);
    expect(helper.calls).not.toContain('spawn:5');
  });

  it('waits for its sessions to end, then replaces it', async () => {
    const helper = fakeHelper({ status: [busy(1), busy(1), busy(1), idle()] });
    const lease = await ensure(helper);
    expect(lease.notice).toMatch(/replaced/);
    expect(helper.waits).toEqual([
      `the local helper at ws://127.0.0.1:49352 cannot serve this run: it runs Detox ${OLD}, this CLI is ${NEW}, ` +
        'and it has 1 active session(s) (connected at 2026-12-21T04:20:00.000Z). Waiting up to 60 s for them to end.',
    ]);
    expect(helper.signals).toEqual([]);
  });

  it('fails after the drain timeout while sessions stay, and is not stopped', async () => {
    const helper = fakeHelper({ status: [busy(2)] });
    await expect(ensure(helper, undefined, 10_000)).rejects.toThrow(
      new RegExp(
        `cannot serve this run: it runs Detox ${OLD}, this CLI is ${NEW}, and it still has 2 active session\\(s\\) ` +
          '.*after 10 s\\. Let those runs end, or run `detox server --restart`',
      ),
    );
    expect(helper.waits).toHaveLength(1);
    expect(helper.clock()).toBeGreaterThanOrEqual(10_000);
    expect(helper.calls).not.toContain('retire');
    expect(helper.helperAlive()).toBe(true);
  });

  it('fails at once with a drain timeout of 0', async () => {
    const helper = fakeHelper({ status: [busy(1)] });
    await expect(ensure(helper, undefined, 0)).rejects.toThrow(/and it has 1 active session\(s\).*\. Let those runs end/);
    expect(helper.waits).toEqual([]);
  });

  it('treats a retire that keeps answering 409 as busy', async () => {
    const helper = fakeHelper({ status: [idle()], retire: [{ kind: 'busy', activeSessions: 1 }] });
    await expect(ensure(helper, undefined, 0)).rejects.toThrow(/has 1 active session/);
    expect(helper.calls.filter((c) => c === 'retire')).toHaveLength(4);
    expect(helper.signals).toEqual([]);
  });

  it('is never stopped when its status does not answer, even when the WebSocket answers', async () => {
    const helper = fakeHelper({ status: [timeout()], probe: PROTOCOL_VERSION });
    await expect(ensure(helper)).rejects.toThrow(
      /cannot serve this run: it runs Detox .*It cannot be replaced: its admin status did not answer in 3 attempts \(last: timed out after 2000ms\)/s,
    );
    expect(helper.calls).toEqual(['status', 'status', 'status', 'probe']);
    expect(helper.signals).toEqual([]);
  });

  it('does not retry a status that answers with an HTTP error, and names it', async () => {
    const helper = fakeHelper({ status: [httpError(401)], probe: PROTOCOL_VERSION });
    await expect(ensure(helper)).rejects.toThrow(/its admin status answered HTTP 401/);
    expect(helper.calls.filter((c) => c === 'status')).toHaveLength(1);
  });
});

describe('ensureLocalHelper: a helper of another protocol', () => {
  it('is replaced when idle', async () => {
    const helper = fakeHelper({ cookie: { protocol: 0, detoxVersion: NEW } });
    expect((await ensure(helper)).notice).toMatch(/it speaks protocol 0, this CLI speaks/);
  });

  it('fails with the session count when busy', async () => {
    const helper = fakeHelper({ cookie: { protocol: 0, detoxVersion: NEW }, status: [busy(1)] });
    await expect(ensure(helper, undefined, 0)).rejects.toThrow(/speaks protocol 0.*1 active session/s);
  });
});

describe('ensureLocalHelper: a helper with a smaller pool', () => {
  it('is replaced when idle', async () => {
    const helper = fakeHelper({ cookie: { detoxVersion: NEW, maxPool: 4 } });
    const lease = await ensure(helper, 6);
    expect(lease.maxPool).toBe(6);
    expect(lease.notice).toMatch(/its pool is 4, this run asks for 6/);
    expect(helper.calls.at(-1)).toBe('spawn:6');
  });

  it('is used as is, with a warning that names the sessions, when busy', async () => {
    const helper = fakeHelper({ cookie: { detoxVersion: NEW, maxPool: 4 }, status: [busy(1)] });
    const lease = await ensure(helper, 6);
    expect(lease).toEqual({
      url: 'ws://127.0.0.1:49352',
      maxPool: 4,
      warning:
        'using the local helper at ws://127.0.0.1:49352 as is: its pool is 4, this run asks for 6, and it has ' +
        '1 active session(s) (connected at 2026-12-21T04:20:00.000Z). Run `detox server --restart` when it is idle.',
    });
    expect(helper.waits).toEqual([]);
  });
});

describe('ensureLocalHelper: a cookie pid that does not answer', () => {
  it('refuses to start a second helper while the pid can be the helper', async () => {
    const helper = fakeHelper({ status: [new Error('fetch failed')] });
    await expect(ensure(helper)).rejects.toThrow(
      /pid 4000001 is still alive, but ws:\/\/127\.0\.0\.1:49352 does not answer \(connect ECONNREFUSED\) and its admin status did not answer/,
    );
    expect(helper.calls).not.toContain('spawn:5');
    expect(helper.signals).toEqual([]);
  });

  it('spawns a helper when the pid belongs to a process that started after the cookie', async () => {
    const helper = fakeHelper({ status: [new Error('fetch failed')], processStartOffsetMs: 3_600_000 });
    expect((await ensure(helper)).url).toBe('ws://127.0.0.1:50000');
    expect(helper.signals).toEqual([]);
  });
});

describe('restartLocalHelper', () => {
  it('stops a proven helper with live sessions and reports them', async () => {
    const helper = fakeHelper({ status: [busy(2)] });
    expect(await restartLocalHelper(5, { deps: helper.deps })).toEqual({
      url: 'ws://127.0.0.1:50000',
      replacedActiveSessions: 2,
    });
    expect(helper.signals).toEqual(['SIGTERM']);
  });

  it('escalates to SIGKILL when the helper ignores SIGTERM', async () => {
    const helper = fakeHelper({ exitsOn: ['SIGKILL'] });
    await restartLocalHelper(5, { deps: helper.deps });
    expect(helper.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('refuses, with the reason, when the live pid does not prove it is the helper', async () => {
    const helper = fakeHelper({ status: [timeout()] });
    await expect(restartLocalHelper(5, { deps: helper.deps })).rejects.toThrow(
      /admin status could not be verified \(did not answer in 3 attempts \(last: timed out after 2000ms\)\)/,
    );
    expect(helper.signals).toEqual([]);
  });

  it('replaces a cookie whose pid was reused, without signalling that pid', async () => {
    const helper = fakeHelper({ status: [timeout()], processStartOffsetMs: 3_600_000 });
    expect((await restartLocalHelper(5, { deps: helper.deps })).url).toBe('ws://127.0.0.1:50000');
    expect(helper.signals).toEqual([]);
  });
});

describe('the helper lock', () => {
  it('takes over a lock whose holder pid is dead', async () => {
    const helper = fakeHelper({ noCookie: true });
    const lock = path.join(helper.root, 'server.lock');
    mkdirSync(lock);
    writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 4_000_098 }));
    await ensure(helper);
    expect(existsSync(lock)).toBe(false);
  });

  it('takes over a lock without an owner that nobody refreshed for 30 s', async () => {
    const helper = fakeHelper({ noCookie: true });
    const lock = path.join(helper.root, 'server.lock');
    mkdirSync(lock);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await ensure(helper);
    expect(existsSync(lock)).toBe(false);
  });
});

describe('ensureLocalHelper against a real helper server', () => {
  it('replaces an idle helper of another version right after a WebSocket client disconnects', async () => {
    const token = '0123456789abcdef0123';
    const server = await createDetoxRemoteServer({
      port: 0,
      maxPool: 4,
      simulatorOps: { list: async () => [] } as never,
      blobs: { root: mkdtempSync(path.join(tmpdir(), 'detox-helper-unit-blob-')) },
      logs: { root: mkdtempSync(path.join(tmpdir(), 'detox-helper-unit-log-')) },
      localHelper: { token },
    });
    const url = `ws://${DEFAULT_HOST}:${String(server.port)}`;
    let closed = false;
    const helper = fakeHelper({ cookie: { url, token } });
    const deps: Partial<HelperDeps> = {
      ...helper.deps,
      fetchStatus: defaultHelperDeps.fetchStatus,
      probe: defaultHelperDeps.probe,
      postRetire: async (cookie, timeoutMs, signal) => {
        const answer = await defaultHelperDeps.postRetire(cookie, timeoutMs, signal);
        if (answer.kind === 'retired') void server.close().then(() => (closed = true));
        return answer;
      },
      isPidAlive: (pid) => (pid === HELPER_PID ? !closed : pid === SPAWNED_PID),
      sleep: defaultHelperDeps.sleep,
      now: defaultHelperDeps.now,
    };
    try {
      // A run that just ended: its socket is still closing when the next run checks.
      const ws = new WebSocket(url);
      await new Promise<void>((resolve) => ws.once('message', () => resolve()));
      ws.close();
      const lease = await ensureLocalHelper({ spawnPool: 4 }, { deps, drainTimeoutMs: 10_000 });
      expect(lease.notice).toMatch(/replaced the local helper/);
      expect(closed).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe('decideHelper', () => {
  const running = { protocol: PROTOCOL_VERSION, maxPool: 4, detoxVersion: '21.0.0' };

  it('attaches when protocol and version match and the pool is large enough or not asked for', () => {
    expect(decideHelper(running, { detoxVersion: '21.0.0' })).toEqual({ action: 'attach' });
    expect(decideHelper(running, { maxPool: 4, detoxVersion: '21.0.0' })).toEqual({ action: 'attach' });
    expect(decideHelper(running, { maxPool: 2, detoxVersion: '21.0.0' })).toEqual({ action: 'attach' });
  });

  it('replaces a helper of another protocol, version or a smaller pool, and says which', () => {
    expect(decideHelper({ ...running, protocol: 0 }, { detoxVersion: '21.0.0' })).toMatchObject({ mismatch: 'protocol' });
    expect(decideHelper(running, { detoxVersion: '21.0.1' })).toMatchObject({ mismatch: 'version' });
    expect(decideHelper({ maxPool: 4 }, { detoxVersion: '21.0.1' })).toMatchObject({ mismatch: 'version' });
    expect(decideHelper(running, { maxPool: 6, detoxVersion: '21.0.0' })).toMatchObject({
      action: 'replace',
      mismatch: 'pool',
      reason: 'its pool is 4, this run asks for 6',
    });
  });
});

describe('small parsers', () => {
  it('parses ps etime', () => {
    expect(parseElapsedSeconds('   00:07\n')).toBe(7);
    expect(parseElapsedSeconds('01:02:03')).toBe(3723);
    expect(parseElapsedSeconds('2-01:02:03')).toBe(2 * 86400 + 3723);
    expect(parseElapsedSeconds('')).toBeUndefined();
  });

  it('reads the drain timeout in seconds', () => {
    expect(drainTimeoutFrom({})).toBe(240_000);
    expect(drainTimeoutFrom({ DETOX_LOCAL_HELPER_DRAIN_TIMEOUT: '0' })).toBe(0);
    expect(drainTimeoutFrom({ DETOX_LOCAL_HELPER_DRAIN_TIMEOUT: '30' })).toBe(30_000);
    expect(() => drainTimeoutFrom({ DETOX_LOCAL_HELPER_DRAIN_TIMEOUT: '-1' })).toThrow(/seconds/);
  });

  it('names the socket error code of a failed fetch', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    expect(describeFailure(err)).toBe('fetch failed: ECONNREFUSED');
  });
});

describe('helperPoolFor', () => {
  const GB = 1024 ** 3;

  it('takes the smaller of performance cores and memory after 4 GB at the given GB per simulator', () => {
    expect(helperPoolFor(8, 16 * GB, 2.5)).toBe(4);
    expect(helperPoolFor(4, 64 * GB, 2.5)).toBe(4);
    expect(helperPoolFor(12, 32 * GB, 2.5)).toBe(11);
    expect(helperPoolFor(12, 32 * GB, 4)).toBe(7);
  });

  it('never goes below one', () => {
    expect(helperPoolFor(8, 4 * GB, 2.5)).toBe(1);
  });

  it('refuses a GB-per-simulator setting that is not a positive number', () => {
    expect(() => machineHelperPool({ DETOX_LOCAL_HELPER_GB_PER_SIMULATOR: 'x' })).toThrow(/positive number/);
    expect(() => machineHelperPool({ DETOX_LOCAL_HELPER_GB_PER_SIMULATOR: '0' })).toThrow(/positive number/);
  });
});

describe('a helper that exits before readiness', () => {
  it('quotes the last lines of its stderr', () => {
    const stderrPath = path.join(mkdtempSync(path.join(tmpdir(), 'detox-helper-stderr-')), 'server.stderr.log');
    const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1)}`);
    writeFileSync(stderrPath, `${[...lines, 'Another Detox Server holds the log root'].join('\n')}\n`);
    const { message } = exitedBeforeReadiness(1, null, stderrPath);
    expect(message).toMatch(/^detox local helper: server exited before readiness \(code=1, signal=null\):\n/);
    expect(message).toContain('Another Detox Server holds the log root');
    expect(message).toContain('line 12');
    expect(message).not.toContain('line 11\n');
  });

  it('carries the exit status alone when there is no stderr', () => {
    const { message } = exitedBeforeReadiness(null, 'SIGKILL', path.join(tmpdir(), 'detox-no-such-stderr.log'));
    expect(message).toBe('detox local helper: server exited before readiness (code=null, signal=SIGKILL)');
  });
});

describe('local helper server flags', () => {
  it('uses simulators and shuts none down', () => {
    expect(helperServerArgs(3)).toEqual([
      '--port', '0', '--host', '127.0.0.1', '--max-pool', '3', '--device-ownership', 'none',
    ]);
  });
});
