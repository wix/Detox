/**
 * The CLI's argv conduct (spec 009). `detox test` consumes
 * three flags — `-c/--configuration`, `-C/--config-path`, `--retries` — and
 * forwards every other token to the runner verbatim, in the user's own
 * order: pass-through is a feature, stated in --help. The serving verbs and
 * `build` refuse unknown flags instead (a token bound for nobody is a typo,
 * and there is no runner behind them to hand it to).
 *
 * The spawn contract (port of v20 `TestRunnerCommand.js`, reduced): `$0`
 * split on whitespace is the command; the remaining `args` render as
 * `--key value` pairs (boolean true → bare `--key`), `_` positionals last
 * of the configured group; forwarded tokens after them.
 */
import path from 'node:path';

import { toChildArgs, type SettingDescriptor } from '@detox-remote/core';
import { SERVER_SETTINGS } from '@detox-remote/server';
import { RELAY_SETTINGS } from 'detox-relay';

import { UsageError } from './errors';
import type { ServerSection } from './compose';

export interface SplitArgv {
  configuration?: string;
  configPath?: string;
  /** `--retries N`: extra attempts for a failed test file. */
  retries?: number;
  /** Everything that is not ours, verbatim, in the user's order. */
  forwarded: string[];
}

const CONFIGURATION_FLAGS = new Set(['-c', '--configuration']);
const CONFIG_PATH_FLAGS = new Set(['-C', '--config-path']);
const RETRIES_FLAG = '--retries';

/** The value of `--retries`: a whole non-negative number. */
function parseRetries(value: string | undefined): number {
  const retries = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(retries)) {
    throw new UsageError(`${RETRIES_FLAG} must be a whole non-negative number — got ${JSON.stringify(value ?? '')}`);
  }
  return retries;
}

export function splitCliArgv(argv: readonly string[]): SplitArgv {
  const forwarded: string[] = [];
  let configuration: string | undefined;
  let configPath: string | undefined;
  let retries: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === RETRIES_FLAG || token.startsWith(`${RETRIES_FLAG}=`)) {
      const inline = token === RETRIES_FLAG ? undefined : token.slice(RETRIES_FLAG.length + 1);
      if (inline === undefined) i++;
      retries = parseRetries(inline ?? argv[i]);
      continue;
    }
    if (CONFIGURATION_FLAGS.has(token) || CONFIG_PATH_FLAGS.has(token)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new UsageError(`Missing value for ${token}`);
      }
      if (CONFIGURATION_FLAGS.has(token)) configuration = value;
      else configPath = value;
      i++;
      continue;
    }
    forwarded.push(token);
  }
  return { configuration, configPath, retries, forwarded };
}

const COMMON_SERVING_FLAGS = ['--help', '-h', ...CONFIGURATION_FLAGS, ...CONFIG_PATH_FLAGS];

/** Every flag a setting declares — the same registry `--help` is printed from. */
export const SERVER_SETTING_FLAGS: readonly string[] = SERVER_SETTINGS.flatMap((d: SettingDescriptor) => (d.flag === undefined ? [] : [d.flag]));
const RELAY_SETTING_FLAGS = RELAY_SETTINGS.flatMap((d: SettingDescriptor) => (d.flag === undefined ? [] : [d.flag]));

export const SERVER_FLAGS: ReadonlySet<string> = new Set(['--restart', ...SERVER_SETTING_FLAGS, ...COMMON_SERVING_FLAGS]);
// `--nodes` is the relay's roster: config-shaped, so it is not a registry setting.
export const RELAY_FLAGS: ReadonlySet<string> = new Set(['--nodes', ...RELAY_SETTING_FLAGS, ...COMMON_SERVING_FLAGS]);

/** The verbs that own their whole flag surface refuse a stranger by name. */
export function refuseUnknownFlags(
  verb: string,
  tokens: readonly string[],
  known: ReadonlySet<string>,
): void {
  for (const token of tokens) {
    if (token.startsWith('-') && !known.has(token)) {
      throw new UsageError(
        `Unknown flag for \`detox ${verb}\`: ${token} (run \`detox ${verb} --help\`)`,
      );
    }
  }
}

export interface RunnerInvocation {
  command: string;
  argv: string[];
}

export function buildRunnerInvocation(
  runnerArgs: Readonly<Record<string, unknown>>,
  forwarded: readonly string[],
): RunnerInvocation {
  // @issue DTX-5009: multi-word `$0` ('nyc jest') splits on whitespace — first token is the command.
  // A path with spaces in $0 is unsupported at alpha.
  const words = String(runnerArgs.$0).split(/\s+/).filter((word) => word.length > 0);
  const [command, ...leading] = words;
  const argv = [...leading];
  for (const [key, value] of Object.entries(runnerArgs)) {
    if (key === '$0' || key === '_') continue;
    if (value === undefined || value === false) continue;
    if (value === true) {
      argv.push(`--${key}`);
      continue;
    }
    argv.push(`--${key}`, renderTokenValue(value));
  }
  const positionals = runnerArgs._;
  if (Array.isArray(positionals)) {
    argv.push(...positionals.map(String));
  }
  argv.push(...forwarded);
  return { command, argv };
}

export interface MaxWorkersArg {
  present: boolean;
  workers?: number;
}

const MAX_WORKERS_FLAGS = new Set(['-w', '--maxWorkers', '--max-workers']);

/**
 * The jest worker count a runner argv asks for (`-w N`, `--maxWorkers N`,
 * or the `=N` forms), last one winning, tokens after `--` not read.
 * `present` is true for any such flag; `workers` only for a whole positive
 * number (not for jest's `50%` form).
 */
export function readMaxWorkers(argv: readonly string[]): MaxWorkersArg {
  let raw: string | undefined;
  let present = false;
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    if (!MAX_WORKERS_FLAGS.has(flag)) continue;
    present = true;
    raw = inline ?? argv[++i];
  }
  const workers = raw !== undefined && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : undefined;
  return { present, workers };
}

/** @issue DTX-5010: a non-scalar value renders as one lossless JSON token — no sane single-token rendering exists. */
function renderTokenValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return JSON.stringify(value) ?? '';
}

export interface RunnerEnvInput {
  base: Readonly<Record<string, string | undefined>>;
  snapshotPath: string;
  configurationName: string;
  cwd: string;
  /** Extra attempts for a failed test file; `detox/runners/jest/runner` reads it as `DETOX_RETRIES`. */
  retries?: number;
}

/** @issue DTX-5011: sets the snapshot path, resolved DETOX_CONFIGURATION, and PATH's node_modules/.bin prefix. */
export function buildRunnerEnv({ base, snapshotPath, configurationName, cwd, retries }: RunnerEnvInput): Record<string, string | undefined> {
  const binDir = path.join(cwd, 'node_modules', '.bin');
  const basePath = base.PATH ?? '';
  return {
    ...base,
    DETOX_CONFIG_SNAPSHOT_PATH: snapshotPath,
    DETOX_CONFIGURATION: configurationName,
    ...(retries === undefined ? {} : { DETOX_RETRIES: String(retries) }),
    PATH: basePath === '' ? binDir : `${binDir}${path.delimiter}${basePath}`,
  };
}

/**
 * @issue DTX-5012: appends after the user's argv, suppressed by a set env mirror (flag > env > config).
 * In-process argv, not `ps`-visible. `detox relay` hands `server.nodes` to
 * its main in process, so node tokens touch no file or argv either.
 *
 * `--token` is forwarded by hand below, not by `toChildArgs`: the config's
 * shape for it is the nested `server.auth.token`, not a flat `section.token`.
 */
export function serverSectionToArgs(
  section: ServerSection | undefined,
  userArgv: readonly string[],
  verb: 'server' | 'relay',
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  const descriptors = verb === 'server' ? SERVER_SETTINGS : RELAY_SETTINGS;
  const merged = toChildArgs(descriptors, section, userArgv, env);
  const tokenMirror = verb === 'server' ? 'DETOX_SERVER_TOKEN' : 'DETOX_RELAY_TOKEN';
  if (section?.auth?.token !== undefined && !merged.includes('--token') && env[tokenMirror] === undefined) {
    merged.push('--token', section.auth.token);
  }
  return merged;
}

/** `detox build`'s inputs: the selected apps' build strings, in config order. */
export function collectBuildCommands(
  apps: ReadonlyArray<Record<string, unknown>>,
  configPath: string,
): string[] {
  const commands = apps
    .map((app) => app.build)
    .filter((build): build is string => typeof build === 'string' && build.length > 0);
  if (commands.length === 0) {
    throw new UsageError(
      `${configPath}: no app in the selected configuration has a \`build\` command — add one to use \`detox build\` (v20 missingBuildScript, kept)`,
    );
  }
  return commands;
}
