import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MAIN = path.resolve(process.cwd(), 'packages', 'cli', 'src', 'main.ts');
interface PackageJson {
  version: string;
}

const { version } = JSON.parse(readFileSync(path.resolve(process.cwd(), 'detox', 'package.json'), 'utf8')) as PackageJson;

describe('detox --version', () => {
  it.each(['--version', '-v'])('%s prints the detox package version and exits 0', (flag) => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', MAIN, flag], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(`${version}\n`);
  });
});
