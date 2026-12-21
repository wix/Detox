import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { cpus, homedir, totalmem } from 'node:os';
import path from 'node:path';

import WebSocket from 'ws';
import { PROTOCOL_VERSION, SERVER_INFO_METHOD, type ServerInfoNotification } from '@detox-remote/protocol';

import { SERVER_SETTINGS } from '@detox-remote/server';

import { UsageError } from './errors';

const HELPER_ROOT_ENV = 'DETOX_LOCAL_HELPER_ROOT';
const HELPER_TOKEN_ENV = 'DETOX_LOCAL_HELPER_TOKEN';
const GB_PER_SIMULATOR_ENV = 'DETOX_LOCAL_HELPER_GB_PER_SIMULATOR';
export const DRAIN_TIMEOUT_ENV = 'DETOX_LOCAL_HELPER_DRAIN_TIMEOUT';
const DEFAULT_GB_PER_SIMULATOR = 2.5;
/** Memory left to the system, the IDE and the test runner, in GB. */
const RESERVED_GB = 4;
const GB = 1024 ** 3;
const COOKIE_FILE = 'server.json';
const LOCK_FILE = 'server.lock';
const LOCK_OWNER_FILE = 'owner.json';
const ADMIN_STATUS_PATH = '/v1/local-helper/status';
const ADMIN_RETIRE_PATH = '/v1/local-helper/retire';
/** How long `detox test` waits for another process that holds the helper lock. */
const LOCK_TIMEOUT_MS = 120_000;
/** A lock whose holder stopped refreshing it this long ago is stale. */
const LOCK_STALE_MS = 30_000;
const LOCK_HEARTBEAT_MS = 5_000;
const POLL_MS = 50;
/** Per-attempt deadlines of the admin status call: a loaded Mac answers late, not never. */
const STATUS_TIMEOUTS_MS = [2_000, 5_000, 10_000];
/** Per-attempt deadlines of the WebSocket `serverInfo` probe. */
const PROBE_TIMEOUTS_MS = [2_000, 5_000];
const RETRY_PAUSE_MS = 250;
const RETIRE_TIMEOUT_MS = 5_000;
/** Retire attempts that may meet a 409 for a connection that is closing. */
const RETIRE_ATTEMPTS = 4;
const SPAWN_TIMEOUT_MS = 15_000;
/** How long a retired helper gets to close on its own before SIGTERM. */
const RETIRE_EXIT_MS = 10_000;
const TERM_EXIT_MS = 10_000;
const KILL_EXIT_MS = 5_000;
/** How long `detox test` waits for the sessions of a helper it must replace. Covers the server's keepalive window, which ends the session of a killed client. */
const DEFAULT_DRAIN_TIMEOUT_MS = 240_000;
const DRAIN_POLL_MS = 2_000;
/** A cookie pid whose process started this much later than the cookie belongs to another process. */
const PID_REUSE_TOLERANCE_MS = 5_000;
/** `detox server`'s own `--max-pool` default: what a helper spawned without the flag runs with. */
const DEFAULT_HELPER_POOL = 4;

export interface LocalHelperCookie {
  kind: 'detox-local-helper';
  pid: number;
  url: string;
  protocol: number;
  token: string;
  serverVersion?: string;
  /** The `detox` package version of the install the helper was spawned from. */
  detoxVersion?: string;
  /** The helper's `--max-pool`. */
  maxPool?: number;
  startedAt: string;
}

export interface HelperHolder {
  id?: string;
  connectedAt?: string;
  remoteAddress?: string;
}

export interface HelperStatus {
  kind: 'detox-local-helper';
  activeSessions: number;
  holders: HelperHolder[];
}

export interface ServerInfoProbe {
  protocol: number;
  server: string;
}

/** The helper's answer to a retire request: it closes, or it has sessions (HTTP 409). */
export type RetireAnswer = { kind: 'retired' } | { kind: 'busy'; activeSessions: number };

interface HelperPaths {
  root: string;
  cookiePath: string;
  lockPath: string;
}

interface HelperPackageJson {
  version: string;
}

interface NodeError {
  code?: unknown;
}

/** An HTTP answer from the helper port that is not the expected one: definitive, so never retried. */
export class HelperHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${String(status)}`);
    this.name = 'HelperHttpError';
  }
}

/**
 * Everything the helper lifecycle does to the outside world. The defaults
 * talk to the real helper; tests replace them.
 */
export interface HelperDeps {
  fetchStatus: (cookie: LocalHelperCookie, timeoutMs: number, signal: AbortSignal | undefined) => Promise<HelperStatus>;
  postRetire: (cookie: LocalHelperCookie, timeoutMs: number, signal: AbortSignal | undefined) => Promise<RetireAnswer>;
  probe: (url: string, timeoutMs: number, signal: AbortSignal | undefined) => Promise<ServerInfoProbe>;
  isPidAlive: (pid: number) => boolean;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** When the process started, in ms since the epoch; `undefined` when unknown. */
  processStartedAt: (pid: number) => number | undefined;
  spawn: (cookiePath: string, maxPool: number, signal: AbortSignal | undefined) => Promise<LocalHelperCookie>;
  detoxVersion: () => string;
  sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  now: () => number;
}

/**
 * The local helper's default pool: one simulator per performance core, as
 * many as fit in the machine's memory after `RESERVED_GB`, at least one.
 */
export function helperPoolFor(performanceCores: number, memoryBytes: number, gbPerSimulator: number): number {
  return Math.max(1, Math.min(performanceCores, Math.floor((memoryBytes / GB - RESERVED_GB) / gbPerSimulator)));
}

/**
 * `helperPoolFor` on this machine: performance cores from
 * `hw.perflevel0.physicalcpu` (all logical CPUs where the key is absent),
 * total memory, and `DETOX_LOCAL_HELPER_GB_PER_SIMULATOR` (default 2.5).
 */
export function machineHelperPool(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[GB_PER_SIMULATOR_ENV];
  const gbPerSimulator = raw === undefined || raw === '' ? DEFAULT_GB_PER_SIMULATOR : Number(raw);
  if (!(gbPerSimulator > 0)) {
    throw new UsageError(`${GB_PER_SIMULATOR_ENV} must be a positive number of GB — got ${JSON.stringify(raw)}`);
  }
  const sysctl = spawnSync('sysctl', ['-n', 'hw.perflevel0.physicalcpu'], { encoding: 'utf8' });
  const performanceCores = Number(sysctl.stdout?.trim());
  return helperPoolFor(performanceCores > 0 ? performanceCores : cpus().length, totalmem(), gbPerSimulator);
}

/** `DETOX_LOCAL_HELPER_DRAIN_TIMEOUT` in ms: seconds, `0` to fail at once, default 240. */
export function drainTimeoutFrom(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[DRAIN_TIMEOUT_ENV];
  if (raw === undefined || raw === '') return DEFAULT_DRAIN_TIMEOUT_MS;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new UsageError(`${DRAIN_TIMEOUT_ENV} must be a number of seconds, 0 or more — got ${JSON.stringify(raw)}`);
  }
  return seconds * 1000;
}

export interface LocalHelperRequest {
  /** The pool this run needs; `undefined` accepts any running helper. */
  maxPool?: number;
  /** The pool a newly spawned helper gets. */
  spawnPool: number;
}

export interface LocalHelperLease {
  url: string;
  /** The pool of the helper this run uses. */
  maxPool: number;
  /** Set when a running helper has a smaller pool than asked and is used as is. */
  warning?: string;
  /** Set when a running helper was replaced: what it was and why. */
  notice?: string;
}

export interface EnsureLocalHelperOptions {
  signal?: AbortSignal;
  /** Called once when the run starts to wait for the sessions of a helper it must replace. */
  onWait?: (message: string) => void;
  /** Default: `DETOX_LOCAL_HELPER_DRAIN_TIMEOUT`. */
  drainTimeoutMs?: number;
  deps?: Partial<HelperDeps>;
}

export interface RestartLocalHelperOptions {
  signal?: AbortSignal;
  deps?: Partial<HelperDeps>;
}

export interface HelperIdentity {
  /** The helper's wire protocol; `undefined` in a request: this CLI's. */
  protocol?: number;
  /** The helper's pool (`undefined`: the server default); in a request, `undefined` accepts any pool. */
  maxPool?: number;
  detoxVersion?: string;
}

export interface HelperDecision {
  /** `replace` names why the running helper does not fit this run. */
  action: 'attach' | 'replace';
  /** `protocol` and `version`: the run cannot use the helper. `pool`: the run can, with fewer workers. */
  mismatch?: 'protocol' | 'version' | 'pool';
  reason?: string;
}

/**
 * Whether a running helper serves this run. A helper that speaks another
 * protocol, runs another Detox version, or has a smaller pool than the run
 * asks for is replaced.
 */
export function decideHelper(running: HelperIdentity, wanted: HelperIdentity): HelperDecision {
  const protocol = wanted.protocol ?? PROTOCOL_VERSION;
  if (running.protocol !== undefined && running.protocol !== protocol) {
    return {
      action: 'replace',
      mismatch: 'protocol',
      reason: `it speaks protocol ${String(running.protocol)}, this CLI speaks ${String(protocol)}`,
    };
  }
  if (running.detoxVersion !== wanted.detoxVersion) {
    return {
      action: 'replace',
      mismatch: 'version',
      reason: `it runs Detox ${running.detoxVersion ?? '(version not recorded)'}, this CLI is ${String(wanted.detoxVersion)}`,
    };
  }
  const pool = running.maxPool ?? DEFAULT_HELPER_POOL;
  if (wanted.maxPool !== undefined && pool < wanted.maxPool) {
    return {
      action: 'replace',
      mismatch: 'pool',
      reason: `its pool is ${String(pool)}, this run asks for ${String(wanted.maxPool)}`,
    };
  }
  return { action: 'attach' };
}

interface LeaseStep {
  kind: 'lease';
  lease: LocalHelperLease;
}

interface BusyStep {
  kind: 'busy';
  url: string;
  reason: string;
  status: HelperStatus;
}

type HelperStep = LeaseStep | BusyStep;

interface HelperContext {
  deps: HelperDeps;
  signal: AbortSignal | undefined;
}

type StatusResult = { ok: true; status: HelperStatus } | { ok: false; reason: string };

type ProbeResult = { ok: true; info: ServerInfoProbe } | { ok: false; reason: string };

/**
 * Attach to the running helper, replace it, or spawn one. A helper of
 * another protocol or Detox version is never used: when it has sessions,
 * the run waits up to the drain timeout for them to end, then fails.
 */
export async function ensureLocalHelper(
  request: LocalHelperRequest,
  options: EnsureLocalHelperOptions = {},
): Promise<LocalHelperLease> {
  const ctx: HelperContext = { deps: { ...defaultHelperDeps, ...options.deps }, signal: options.signal };
  const drainMs = options.drainTimeoutMs ?? drainTimeoutFrom(process.env);
  const deadline = ctx.deps.now() + drainMs;
  let announced = false;
  for (;;) {
    const step = await withHelperLock(ctx, (paths) => attachOrReplace(paths, request, ctx));
    if (step.kind === 'lease') return step.lease;
    if (ctx.deps.now() >= deadline) {
      throw new UsageError(
        `detox test: the local helper at ${step.url} cannot serve this run: ${step.reason}, and it ` +
          `${drainMs > 0 ? 'still ' : ''}has ${describeSessions(step.status)}` +
          (drainMs > 0 ? ` after ${formatSeconds(drainMs)}` : '') +
          '. Let those runs end, or run `detox server --restart` to replace it now (this ends them). ' +
          `${DRAIN_TIMEOUT_ENV} sets how many seconds \`detox test\` waits.`,
      );
    }
    if (!announced) {
      announced = true;
      options.onWait?.(
        `the local helper at ${step.url} cannot serve this run: ${step.reason}, and it has ` +
          `${describeSessions(step.status)}. Waiting up to ${formatSeconds(drainMs)} for them to end.`,
      );
    }
    await ctx.deps.sleep(DRAIN_POLL_MS, ctx.signal);
  }
}

async function attachOrReplace(
  paths: HelperPaths,
  request: LocalHelperRequest,
  ctx: HelperContext,
): Promise<HelperStep> {
  const spawnFresh = async (notice?: string): Promise<HelperStep> => {
    await removeCookie(paths.cookiePath);
    const pool = request.maxPool ?? request.spawnPool;
    const fresh = await ctx.deps.spawn(paths.cookiePath, pool, ctx.signal);
    return { kind: 'lease', lease: { url: fresh.url, maxPool: pool, ...(notice === undefined ? {} : { notice }) } };
  };

  const existing = await readCookie(paths.cookiePath);
  if (existing === undefined || !ctx.deps.isPidAlive(existing.pid)) return spawnFresh();

  const lease: LocalHelperLease = { url: existing.url, maxPool: existing.maxPool ?? DEFAULT_HELPER_POOL };
  const wanted: HelperIdentity = { maxPool: request.maxPool, detoxVersion: ctx.deps.detoxVersion() };
  const status = await statusWithRetry(existing, ctx);

  if (!status.ok) {
    // No proof that the pid is the helper this CLI's cookie names: it is
    // never stopped. The WebSocket door tells whether a helper serves there.
    const probe = await probeWithRetry(existing.url, ctx);
    if (probe.ok) {
      const decision = decideHelper({ ...existing, protocol: probe.info.protocol }, wanted);
      if (decision.action === 'attach') return { kind: 'lease', lease };
      if (decision.mismatch === 'pool') {
        return {
          kind: 'lease',
          lease: {
            ...lease,
            warning:
              `using the local helper at ${existing.url} as is: ${String(decision.reason)}, and its admin status ` +
              `${status.reason}. Run \`detox server --restart\` when it is idle.`,
          },
        };
      }
      throw new UsageError(
        `detox test: the local helper at ${existing.url} cannot serve this run: ${String(decision.reason)}. ` +
          `It cannot be replaced: its admin status ${status.reason}, and \`detox test\` stops only a helper ` +
          `that proves it is the one this user started. Run \`detox server --restart\` when it is idle.`,
      );
    }
    if (!ctx.deps.isPidAlive(existing.pid) || isPidReused(existing, ctx.deps)) return spawnFresh();
    throw new UsageError(
      `detox test: local helper pid ${String(existing.pid)} is still alive, but ${existing.url} does not answer ` +
        `(${probe.reason}) and its admin status ${status.reason}. ` +
        `Not starting a second helper; run \`detox server --restart\` when it is safe.`,
    );
  }

  // The status answered with the cookie's token: the cookie is this
  // user's helper, and its protocol, version and pool are the helper's.
  const decision = decideHelper(existing, wanted);
  if (decision.action === 'attach') return { kind: 'lease', lease };
  const reason = String(decision.reason);
  const busy = (current: HelperStatus): HelperStep =>
    decision.mismatch === 'pool'
      ? {
          kind: 'lease',
          lease: {
            ...lease,
            warning:
              `using the local helper at ${existing.url} as is: ${reason}, and it has ${describeSessions(current)}. ` +
              'Run `detox server --restart` when it is idle.',
          },
        }
      : { kind: 'busy', url: existing.url, reason, status: current };

  if (status.status.activeSessions > 0) return busy(status.status);
  const replaced = await retireOwnedHelper(existing, ctx);
  if (replaced !== undefined) return busy(replaced);
  return spawnFresh(`replaced the local helper at ${existing.url}: ${reason}`);
}

/**
 * Stops a helper whose status answered with the cookie's token and showed
 * no sessions. Polite first: `retire` (the helper closes itself). A 409 is
 * re-checked, because a connection that is closing still counts. When the
 * retire call fails, a fresh status with no sessions allows SIGTERM, then
 * SIGKILL. Returns the status when the helper has sessions after all.
 */
async function retireOwnedHelper(cookie: LocalHelperCookie, ctx: HelperContext): Promise<HelperStatus | undefined> {
  let failure = '';
  for (let attempt = 1; attempt <= RETIRE_ATTEMPTS; attempt++) {
    let answer: RetireAnswer;
    try {
      answer = await ctx.deps.postRetire(cookie, RETIRE_TIMEOUT_MS, ctx.signal);
    } catch (err) {
      ctx.signal?.throwIfAborted();
      failure = describeFailure(err);
      break;
    }
    if (answer.kind === 'retired') {
      await stopProcess(cookie.pid, ctx, { selfExitMs: RETIRE_EXIT_MS });
      return undefined;
    }
    const recheck = await statusWithRetry(cookie, ctx);
    if (recheck.ok && recheck.status.activeSessions > 0) return recheck.status;
    if (attempt === RETIRE_ATTEMPTS) {
      return recheck.ok
        ? { ...recheck.status, activeSessions: Math.max(1, answer.activeSessions) }
        : { kind: 'detox-local-helper', activeSessions: Math.max(1, answer.activeSessions), holders: [] };
    }
    await ctx.deps.sleep(RETRY_PAUSE_MS * attempt, ctx.signal);
  }

  const recheck = await statusWithRetry(cookie, ctx);
  if (!recheck.ok) {
    // A retire that timed out may still have reached the helper, which then
    // closes its port and exits.
    if (await waitForPidExit(cookie.pid, RETIRE_EXIT_MS, ctx)) return undefined;
    throw new UsageError(
      `detox test: the local helper at ${cookie.url} could not be retired (${failure}), and its admin status ` +
        `${recheck.reason}. It is left running; run \`detox server --restart\` when it is idle.`,
    );
  }
  if (recheck.status.activeSessions > 0) return recheck.status;
  await stopProcess(cookie.pid, ctx, { selfExitMs: 0 });
  return undefined;
}

export async function restartLocalHelper(
  maxPool: number,
  options: RestartLocalHelperOptions = {},
): Promise<{ url: string; replacedActiveSessions: number }> {
  const ctx: HelperContext = { deps: { ...defaultHelperDeps, ...options.deps }, signal: options.signal };
  return withHelperLock(ctx, async (paths) => {
    let replacedActiveSessions = 0;
    const existing = await readCookie(paths.cookiePath);
    if (existing !== undefined && ctx.deps.isPidAlive(existing.pid)) {
      const status = await statusWithRetry(existing, ctx);
      if (status.ok) {
        replacedActiveSessions = status.status.activeSessions;
        await stopProcess(existing.pid, ctx, { selfExitMs: 0 });
      } else if (!isPidReused(existing, ctx.deps)) {
        throw new UsageError(
          `detox server --restart: helper cookie names live pid ${String(existing.pid)}, but helper admin ` +
            `status could not be verified (${status.reason}). ` +
            'Refusing to kill an unproven process or start a second helper.',
        );
      }
    }
    await removeCookie(paths.cookiePath);
    const fresh = await ctx.deps.spawn(paths.cookiePath, maxPool, ctx.signal);
    return { url: fresh.url, replacedActiveSessions };
  });
}

/** What `detox logs` needs of the helper (spec 013): where it listens. The helper's tester door runs with auth off; the cookie's token is the admin token, never a bearer. */
export interface LocalHelperAddress {
  url: string;
}

/**
 * The detached helper's address, when one is alive (spec 013's `detox
 * logs`): the cookie read, nothing spawned, nothing locked — a reader must
 * never start a server. `undefined` when there is no cookie or its pid is
 * gone.
 */
export async function readLocalHelperAddress(): Promise<LocalHelperAddress | undefined> {
  const existing = await readCookie(helperPaths().cookiePath);
  if (existing === undefined || !isPidAlive(existing.pid)) return undefined;
  return { url: existing.url };
}

async function statusWithRetry(cookie: LocalHelperCookie, ctx: HelperContext): Promise<StatusResult> {
  let last = '';
  for (const [index, timeoutMs] of STATUS_TIMEOUTS_MS.entries()) {
    try {
      return { ok: true, status: await ctx.deps.fetchStatus(cookie, timeoutMs, ctx.signal) };
    } catch (err) {
      ctx.signal?.throwIfAborted();
      if (err instanceof HelperHttpError) return { ok: false, reason: `answered ${err.message}` };
      last = describeFailure(err);
      if (index < STATUS_TIMEOUTS_MS.length - 1) await ctx.deps.sleep(RETRY_PAUSE_MS, ctx.signal);
    }
  }
  return { ok: false, reason: `did not answer in ${String(STATUS_TIMEOUTS_MS.length)} attempts (last: ${last})` };
}

async function probeWithRetry(url: string, ctx: HelperContext): Promise<ProbeResult> {
  let last = '';
  for (const [index, timeoutMs] of PROBE_TIMEOUTS_MS.entries()) {
    try {
      return { ok: true, info: await ctx.deps.probe(url, timeoutMs, ctx.signal) };
    } catch (err) {
      ctx.signal?.throwIfAborted();
      last = describeFailure(err);
      if (index < PROBE_TIMEOUTS_MS.length - 1) await ctx.deps.sleep(RETRY_PAUSE_MS, ctx.signal);
    }
  }
  return { ok: false, reason: last };
}

interface StopOptions {
  /** How long the process gets to exit on its own before SIGTERM. */
  selfExitMs: number;
}

/** Stops a process proven to be this user's helper: its own exit, then SIGTERM, then SIGKILL. */
async function stopProcess(pid: number, ctx: HelperContext, options: StopOptions): Promise<void> {
  if (await waitForPidExit(pid, options.selfExitMs, ctx)) return;
  signalPid(pid, 'SIGTERM', ctx.deps);
  if (await waitForPidExit(pid, TERM_EXIT_MS, ctx)) return;
  signalPid(pid, 'SIGKILL', ctx.deps);
  if (await waitForPidExit(pid, KILL_EXIT_MS, ctx)) return;
  throw new UsageError(`detox local helper: helper pid ${String(pid)} did not exit after SIGKILL`);
}

function signalPid(pid: number, sig: NodeJS.Signals, deps: HelperDeps): void {
  try {
    deps.kill(pid, sig);
  } catch (err) {
    if (!isCode(err, 'ESRCH')) throw err;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number, ctx: HelperContext): Promise<boolean> {
  const deadline = ctx.deps.now() + timeoutMs;
  for (;;) {
    if (!ctx.deps.isPidAlive(pid)) return true;
    if (ctx.deps.now() >= deadline) return false;
    await ctx.deps.sleep(POLL_MS, ctx.signal);
  }
}

/** The cookie's pid runs a process that started after the cookie was written: a reused pid, not the helper. */
function isPidReused(cookie: LocalHelperCookie, deps: HelperDeps): boolean {
  const startedAt = deps.processStartedAt(cookie.pid);
  const written = Date.parse(cookie.startedAt);
  return startedAt !== undefined && Number.isFinite(written) && startedAt > written + PID_REUSE_TOLERANCE_MS;
}

/** `ps -o etime=` (`[[dd-]hh:]mm:ss`) in seconds; `undefined` when it does not parse. */
export function parseElapsedSeconds(text: string): number | undefined {
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (match === null) return undefined;
  const [, days, hours, minutes, seconds] = match;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

function processStartedAt(pid: number): number | undefined {
  const ps = spawnSync('ps', ['-o', 'etime=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (ps.status !== 0 || typeof ps.stdout !== 'string') return undefined;
  const elapsed = parseElapsedSeconds(ps.stdout);
  return elapsed === undefined ? undefined : Date.now() - elapsed * 1000;
}

function describeSessions(status: HelperStatus): string {
  const since = status.holders
    .map((holder) => holder.connectedAt)
    .filter((at): at is string => typeof at === 'string');
  return (
    `${String(status.activeSessions)} active session(s)` + (since.length > 0 ? ` (connected at ${since.join(', ')})` : '')
  );
}

function formatSeconds(ms: number): string {
  return `${String(Math.round(ms / 1000))} s`;
}

/** The concrete reason of a failed call: a timeout, an HTTP status, or the socket error code. */
export function describeFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { cause } = err;
  if (typeof cause === 'object' && cause !== null && typeof (cause as NodeError).code === 'string') {
    return `${err.message}: ${String((cause as NodeError).code)}`;
  }
  if (typeof (err as NodeError).code === 'string') return `${err.message} (${String((err as NodeError).code)})`;
  return err.message;
}

function helperRoot(): string {
  return process.env[HELPER_ROOT_ENV] || path.join(homedir(), 'Library', 'Caches', 'detox-server', 'local-helper');
}

function helperPaths(): HelperPaths {
  const root = helperRoot();
  return {
    root,
    cookiePath: path.join(root, COOKIE_FILE),
    lockPath: path.join(root, LOCK_FILE),
  };
}

/**
 * The per-user helper lock: a directory with the holder's pid inside. The
 * holder refreshes its mtime while it works, so only a dead holder's lock,
 * or one nobody refreshed for `LOCK_STALE_MS`, is taken over.
 */
async function withHelperLock<T>(ctx: HelperContext, fn: (paths: HelperPaths) => Promise<T>): Promise<T> {
  const paths = helperPaths();
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    ctx.signal?.throwIfAborted();
    try {
      await mkdir(paths.lockPath, { mode: 0o700 });
      break;
    } catch (err) {
      if (!isCode(err, 'EEXIST')) throw err;
      await removeStaleLock(paths.lockPath);
      if (Date.now() >= deadline) {
        const owner = await readLockOwner(paths.lockPath);
        throw new UsageError(
          `detox local helper: timed out after ${formatSeconds(LOCK_TIMEOUT_MS)} waiting for ${paths.lockPath}` +
            (owner === undefined ? '' : ` (held by pid ${String(owner)})`),
        );
      }
      await sleep(POLL_MS, ctx.signal);
    }
  }

  const heartbeat = setInterval(() => {
    const now = new Date();
    void utimes(paths.lockPath, now, now).catch(() => undefined);
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    await writeFile(path.join(paths.lockPath, LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    return await fn(paths);
  } finally {
    clearInterval(heartbeat);
    await rm(paths.lockPath, { recursive: true, force: true });
  }
}

async function readLockOwner(lockPath: string): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(lockPath, LOCK_OWNER_FILE), 'utf8'));
    const pid = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).pid : undefined;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function removeStaleLock(lockPath: string): Promise<void> {
  try {
    const owner = await readLockOwner(lockPath);
    const ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
    const stale = (owner !== undefined && !isPidAlive(owner)) || ageMs > LOCK_STALE_MS;
    // Re-read right before removal: another waiter may have taken the lock
    // over in between, and its fresh lock is not stale.
    if (stale && (await readLockOwner(lockPath)) === owner) {
      await rm(lockPath, { recursive: true, force: true });
    }
  } catch (err) {
    if (!isCode(err, 'ENOENT')) throw err;
  }
}

async function readCookie(cookiePath: string): Promise<LocalHelperCookie | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cookiePath, 'utf8'));
  } catch (err) {
    if (isCode(err, 'ENOENT')) return undefined;
    await removeCookie(cookiePath);
    return undefined;
  }
  if (!isCookie(parsed)) {
    await removeCookie(cookiePath);
    return undefined;
  }
  return parsed;
}

async function writeCookie(cookiePath: string, cookie: LocalHelperCookie): Promise<void> {
  const tmp = `${cookiePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(cookie, null, 2), { mode: 0o600 });
  await rename(tmp, cookiePath);
  await chmod(cookiePath, 0o600);
}

async function removeCookie(cookiePath: string): Promise<void> {
  await rm(cookiePath, { force: true });
}

function isCookie(value: unknown): value is LocalHelperCookie {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.kind === 'detox-local-helper' &&
    typeof record.pid === 'number' &&
    Number.isInteger(record.pid) &&
    record.pid > 0 &&
    typeof record.url === 'string' &&
    /^ws:\/\/127\.0\.0\.1:\d+$/i.test(record.url) &&
    typeof record.protocol === 'number' &&
    typeof record.token === 'string' &&
    record.token.length >= 16 &&
    typeof record.startedAt === 'string'
  );
}

async function probeServerInfo(url: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<ServerInfoProbe> {
  return withTimeout(timeoutMs, signal, async (combined) => {
    const socket = new WebSocket(url);
    return new Promise<ServerInfoProbe>((resolve, reject) => {
      const cleanup = (): void => {
        socket.off('message', onMessage);
        socket.off('error', onError);
        socket.off('unexpected-response', onUnexpectedResponse);
        socket.off('close', onClose);
        combined.removeEventListener('abort', onAbort);
        socket.on('error', () => {});
      };
      const finish = (err: Error | undefined, value?: ServerInfoProbe): void => {
        cleanup();
        socket.close();
        let settled = false;
        const settle = (): void => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve(value as ServerInfoProbe);
        };
        // The server counts this connection as a session until the close
        // lands: settle after it, so a following status sees it gone.
        if (socket.readyState === WebSocket.CLOSED) {
          settle();
        } else {
          socket.once('close', settle);
          setTimeout(settle, PROBE_CLOSE_MS).unref();
        }
      };
      const onMessage = (data: Buffer | string): void => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
        } catch {
          finish(new Error('malformed serverInfo frame'));
          return;
        }
        const params = isServerInfoFrame(parsed) ? parsed.params : undefined;
        if (params === undefined) {
          finish(new Error('first frame was not serverInfo'));
          return;
        }
        finish(undefined, params);
      };
      const onError = (err: Error): void => finish(err);
      const onUnexpectedResponse = (_req: unknown, res: IncomingMessage): void =>
        finish(new Error(`unexpected HTTP response ${String(res.statusCode)}`));
      const onClose = (): void => finish(new Error('closed before serverInfo'));
      const onAbort = (): void => finish(reasonAsError(combined.reason));
      socket.once('message', onMessage);
      socket.once('error', onError);
      socket.once('unexpected-response', onUnexpectedResponse);
      socket.once('close', onClose);
      combined.addEventListener('abort', onAbort, { once: true });
    });
  });
}

const PROBE_CLOSE_MS = 1_000;

function isServerInfoFrame(value: unknown): value is { method: typeof SERVER_INFO_METHOD; params: ServerInfoNotification } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const params = record.params;
  return (
    record.method === SERVER_INFO_METHOD &&
    typeof params === 'object' &&
    params !== null &&
    !Array.isArray(params) &&
    typeof (params as Record<string, unknown>).protocol === 'number' &&
    typeof (params as Record<string, unknown>).server === 'string'
  );
}

async function fetchHelperStatus(
  cookie: LocalHelperCookie,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<HelperStatus> {
  return withTimeout(timeoutMs, signal, async (combined) => {
    const response = await fetch(httpUrl(cookie.url, ADMIN_STATUS_PATH), {
      headers: { 'x-detox-local-helper-token': cookie.token },
      signal: combined,
    });
    if (!response.ok) throw new HelperHttpError(response.status);
    const body: unknown = await response.json();
    if (!isHelperStatus(body)) throw new Error('helper status had the wrong shape');
    return body;
  });
}

async function postHelperRetire(
  cookie: LocalHelperCookie,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<RetireAnswer> {
  return withTimeout(timeoutMs, signal, async (combined) => {
    const response = await fetch(httpUrl(cookie.url, ADMIN_RETIRE_PATH), {
      method: 'POST',
      headers: { 'x-detox-local-helper-token': cookie.token },
      signal: combined,
    });
    if (response.ok) {
      await response.body?.cancel();
      return { kind: 'retired' };
    }
    if (response.status === 409) {
      const body: unknown = await response.json().catch(() => undefined);
      const count =
        typeof body === 'object' && body !== null ? (body as Record<string, unknown>).activeSessions : undefined;
      return { kind: 'busy', activeSessions: typeof count === 'number' ? count : 1 };
    }
    throw new HelperHttpError(response.status);
  });
}

function isHelperStatus(value: unknown): value is HelperStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.kind === 'detox-local-helper' &&
    typeof record.activeSessions === 'number' &&
    Number.isInteger(record.activeSessions) &&
    record.activeSessions >= 0 &&
    Array.isArray(record.holders)
  );
}

/** The helper's `detox server` flags. A developer's Mac: the helper may use any simulator and shuts none down. */
export function helperServerArgs(maxPool: number): string[] {
  return ['--port', '0', '--host', '127.0.0.1', '--max-pool', String(maxPool), '--device-ownership', 'none'];
}

async function spawnHelper(
  cookiePath: string,
  maxPool: number,
  signal: AbortSignal | undefined,
): Promise<LocalHelperCookie> {
  signal?.throwIfAborted();
  const token = randomBytes(32).toString('hex');
  const args = [serverCliPath(), ...helperServerArgs(maxPool)];
  // The helper's stderr goes to a file next to the cookie: a pipe would tie
  // the detached helper to this process, and the file is what explains a
  // helper that exits before readiness.
  const stderrPath = path.join(path.dirname(cookiePath), HELPER_STDERR_FILE);
  const stderrFd = openSync(stderrPath, 'w', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      detached: true,
      env: helperEnv(token),
      stdio: ['ignore', 'ignore', stderrFd, 'ipc'],
    });
  } finally {
    closeSync(stderrFd);
  }

  let committed = false;
  const killHalfStarted = (): void => {
    if (!committed && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  };
  signal?.addEventListener('abort', killHalfStarted, { once: true });
  process.once('exit', killHalfStarted);

  try {
    const ready = await waitForListening(child, signal, stderrPath);
    const cookie: LocalHelperCookie = {
      kind: 'detox-local-helper',
      pid: child.pid ?? 0,
      url: ready.url,
      protocol: PROTOCOL_VERSION,
      token,
      serverVersion: ready.serverVersion,
      detoxVersion: detoxVersion(),
      maxPool,
      startedAt: new Date().toISOString(),
    };
    await writeCookie(cookiePath, cookie);
    committed = true;
    child.disconnect();
    child.unref();
    return cookie;
  } catch (err) {
    killHalfStarted();
    throw err;
  } finally {
    signal?.removeEventListener('abort', killHalfStarted);
    process.removeListener('exit', killHalfStarted);
  }
}

function serverCliPath(): string {
  const candidates = [
    path.resolve(__dirname, '../server/cli.js'),
    path.resolve(__dirname, '../../../detox/dist/server/cli.js'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new UsageError(`detox local helper: server CLI was not built at ${candidates[0]}`);
  }
  return found;
}

/** The `detox` package version of the install whose server CLI the helper runs. */
function detoxVersion(): string {
  const manifest = path.resolve(serverCliPath(), '../../../package.json');
  return (JSON.parse(readFileSync(manifest, 'utf8')) as HelperPackageJson).version;
}

// The developer's own shell must not leak a setting into the helper's spawn.
const SERVER_ENV_VARS = SERVER_SETTINGS.map((d) => d.env).filter((e) => e !== undefined);

function helperEnv(token: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, [HELPER_TOKEN_ENV]: token };
  for (const key of SERVER_ENV_VARS) delete env[key];
  return env;
}

/** Where the helper's stderr lands, next to its cookie. */
const HELPER_STDERR_FILE = 'server.stderr.log';
/** How much of the helper's stderr an early-exit error quotes. */
const STDERR_TAIL_LINES = 20;

/** The error for a helper that exited before readiness, quoting the last lines of its stderr. */
export function exitedBeforeReadiness(
  code: number | null,
  exitSignal: NodeJS.Signals | null,
  stderrPath: string,
): UsageError {
  let tail = '';
  try {
    tail = readFileSync(stderrPath, 'utf8').trimEnd().split('\n').slice(-STDERR_TAIL_LINES).join('\n');
  } catch {
    // No file: the error carries the exit status alone.
  }
  return new UsageError(
    `detox local helper: server exited before readiness (code=${String(code)}, signal=${String(exitSignal)})` +
      (tail ? `:\n${tail}` : ''),
  );
}

async function waitForListening(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  stderrPath: string,
): Promise<{ url: string; serverVersion?: string }> {
  return withTimeout(SPAWN_TIMEOUT_MS, signal, async (combined) => {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
        combined.removeEventListener('abort', onAbort);
      };
      const onMessage = (message: unknown): void => {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
        const record = message as Record<string, unknown>;
        if (record.type !== 'listening' || typeof record.url !== 'string') return;
        cleanup();
        resolve({
          url: record.url,
          serverVersion: typeof record.serverVersion === 'string' ? record.serverVersion : undefined,
        });
      };
      const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
        cleanup();
        reject(exitedBeforeReadiness(code, exitSignal, stderrPath));
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onAbort = (): void => {
        cleanup();
        reject(reasonAsError(combined.reason));
      };
      child.once('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
      combined.addEventListener('abort', onAbort, { once: true });
    });
  });
}

function httpUrl(wsUrl: string, pathname: string): string {
  const url = new URL(wsUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(reasonAsError(signal?.reason));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  signal?.throwIfAborted();
}

async function withTimeout<T>(
  ms: number,
  signal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${String(ms)}ms`)), ms);
  timer.unref();
  const onAbort = (): void => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function isCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeError).code === code;
}

function reasonAsError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string') return new Error(reason);
  if (reason === undefined || reason === null) return new Error('aborted');
  return new Error('aborted');
}

/** The helper lifecycle's real I/O. */
export const defaultHelperDeps: HelperDeps = {
  fetchStatus: fetchHelperStatus,
  postRetire: postHelperRetire,
  probe: probeServerInfo,
  isPidAlive,
  kill: (pid, sig) => {
    process.kill(pid, sig);
  },
  processStartedAt,
  spawn: spawnHelper,
  detoxVersion,
  sleep,
  now: () => Date.now(),
};
