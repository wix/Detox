import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { decideHelper, ensureLocalHelper, exitedBeforeReadiness, helperPoolFor, helperServerArgs, machineHelperPool, restartLocalHelper } from '../local-helper';

interface EnvSnapshot {
  DETOX_LOCAL_HELPER_ROOT?: string;
}

interface CookieFixture {
  kind: 'detox-local-helper';
  pid: number;
  url: string;
  protocol: number;
  token: string;
  startedAt: string;
}

const savedEnv: EnvSnapshot = {
  DETOX_LOCAL_HELPER_ROOT: process.env.DETOX_LOCAL_HELPER_ROOT,
};

afterEach(() => {
  restoreEnvKey('DETOX_LOCAL_HELPER_ROOT', savedEnv.DETOX_LOCAL_HELPER_ROOT);
});

describe('local helper attach-or-spawn', () => {
  it('refuses instead of spawning a second helper when a live cookie pid is unreachable', async () => {
    const root = useHelperRoot();
    writeCookie(root, {
      kind: 'detox-local-helper',
      pid: process.pid,
      url: 'ws://127.0.0.1:9',
      protocol: 1,
      token: '0123456789abcdef',
      startedAt: new Date().toISOString(),
    });

    await expect(ensureLocalHelper({ spawnPool: 4 })).rejects.toThrow(/pid .*alive.*does not answer/s);
  });

  it('restart refuses when the cookie pid is live but helper admin ownership cannot be verified', async () => {
    const root = useHelperRoot();
    writeCookie(root, {
      kind: 'detox-local-helper',
      pid: process.pid,
      url: 'ws://127.0.0.1:9',
      protocol: 1,
      token: '0123456789abcdef',
      startedAt: new Date().toISOString(),
    });

    await expect(restartLocalHelper(4)).rejects.toThrow(/admin status could not be verified/);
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

describe('decideHelper', () => {
  const running = { maxPool: 4, detoxVersion: '21.0.0' };

  it('attaches when the version matches and the pool is large enough or not asked for', () => {
    expect(decideHelper(running, { detoxVersion: '21.0.0' }, 2)).toEqual({ action: 'attach' });
    expect(decideHelper(running, { maxPool: 4, detoxVersion: '21.0.0' }, 2)).toEqual({ action: 'attach' });
    expect(decideHelper(running, { maxPool: 2, detoxVersion: '21.0.0' }, 2)).toEqual({ action: 'attach' });
  });

  it('restarts an idle helper whose pool is smaller than asked', () => {
    expect(decideHelper(running, { maxPool: 6, detoxVersion: '21.0.0' }, 0)).toMatchObject({
      action: 'restart',
      reason: expect.stringMatching(/pool is 4.*asks for 6/),
    });
  });

  it('restarts an idle helper from another Detox version, including one that recorded none', () => {
    expect(decideHelper(running, { detoxVersion: '21.0.1' }, 0).action).toBe('restart');
    expect(decideHelper({ maxPool: 4 }, { detoxVersion: '21.0.1' }, 0).action).toBe('restart');
  });

  it('keeps a mismatched helper with a warning while it has sessions or its status is unknown', () => {
    expect(decideHelper(running, { maxPool: 6, detoxVersion: '21.0.0' }, 1).action).toBe('warn');
    expect(decideHelper(running, { detoxVersion: '21.0.1' }, undefined).action).toBe('warn');
  });
});

function useHelperRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'detox-local-helper-unit-'));
  process.env.DETOX_LOCAL_HELPER_ROOT = root;
  return root;
}

function writeCookie(root: string, cookie: CookieFixture): void {
  writeFileSync(path.join(root, 'server.json'), JSON.stringify(cookie, null, 2), { mode: 0o600 });
}

function restoreEnvKey(key: keyof EnvSnapshot, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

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
