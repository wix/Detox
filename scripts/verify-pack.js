#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
/**
 * The pack-and-install proof (spec 009's integration gate for the packaging):
 * a manifest alone is not the proof — this script packs the real `detox`
 * package, installs the produced tarball into an empty temp project, and
 * requires it the way a migrating project would.
 *
 * It packs what the release workflow publishes: `npm pack` in `detox/`, the
 * manifest as written, its `prepack` build and all. That is the point — the
 * published package resolves every entry point through one-line CommonJS
 * shims at its root (`client.js` -> `dist/client.js`), and a proof that runs
 * against any other manifest proves nothing about what users install.
 *
 *   yarn build && node scripts/verify-pack.js
 *
 * Asserted, each in the installed copy (never workspace source):
 *  - `require('detox')` is the compat surface (init/cleanup/device/element/
 *    by/expect/waitFor) — a migrating project changes no import line;
 *  - no driver-class exports;
 *  - `detox/internals` is gone — `detox/client` is the only client door;
 *  - `detox/server` exposes the programmatic entry point — createServer;
 *  - the bin map serves `detox` and the file exists and is runnable;
 *  - the published `engines` equals the repo's own node pin;
 *  - the published manifest declares no dependencies and no optional
 *    dependencies, and installing the tarball puts exactly one package in
 *    node_modules;
 *  - no published .d.ts, .js, .mjs or .cjs imports a bare specifier other
 *    than a Node built-in, the package itself, or the optional jest peer;
 *  - the framework-cache verbs find the build scripts the tarball ships;
 *  - the doors a user runs inside their own process ship self-contained
 *    source maps, so a debugger steps into TypeScript rather than a bundle.
 */
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { specifiersOf, isAllowedSpecifier } = require('./release/bare-imports.cjs');

const repoRoot = path.resolve(__dirname, '..');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isServerlessReceipt(value) {
  return value &&
    typeof value === 'object' &&
    typeof value.server === 'string' &&
    typeof value.hasToken === 'boolean';
}

function isHelperCookie(value) {
  return value && typeof value === 'object' && typeof value.pid === 'number';
}

// The component list in the tarball names the third-party packages the bundles inline: the same
// ones the esbuild metafiles of a fresh build name, with the lockfile's versions.
function assertComponentList(packageRoot) {
  const { SBOM_FILE, componentsFromSbom, currentComponents, sameComponents } = require('./release/components.cjs');
  const file = path.join(packageRoot, SBOM_FILE);
  if (!fs.existsSync(file)) fail(`the tarball does not ship ${SBOM_FILE}`);
  const listed = componentsFromSbom(readJson(file));
  const actual = currentComponents(repoRoot);
  if (!sameComponents(actual, listed)) {
    const name = (item) => `${item.name}@${item.version}`;
    fail(`${SBOM_FILE} does not match the bundle inputs: listed [${listed.map(name).join(', ')}], built [${actual.map(name).join(', ')}]`);
  }
  console.log(`verify-pack component list: ${listed.map((item) => `${item.name}@${item.version}`).join(', ') || 'none'}`);
}

function run(cmd, args, opts) {
  return execFileSync(cmd, args, { encoding: 'utf8', ...opts });
}

function fail(message) {
  console.error(`verify-pack: FAIL — ${message}`);
  process.exit(1);
}

// Bare specifiers the published files may name besides Node built-ins and the
// package itself: the optional jest peer and the packages that ship with it,
// the app's own `react-native` (read inside a try/catch), and the two optional
// native add-ons `ws` loads inside a try/catch.
const ALLOWED_BARE = [/^react-native(?:\/|$)/, /^jest$/, /^jest-[\w-]+$/, /^@jest\//, /^bufferutil$/, /^utf-8-validate$/];

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listFiles(full);
    return /\.(?:d\.ts|js|mjs|cjs)$/.test(entry.name) ? [full] : [];
  });
}

/** Fails when a published file imports a package the install does not bring. */
function assertNoBareImports(packageDir) {
  const selfNames = [readJson(path.join(packageDir, 'package.json')).name];
  const offenders = [];
  for (const file of listFiles(packageDir)) {
    for (const specifier of specifiersOf(fs.readFileSync(file, 'utf8'))) {
      if (!selfNames.some((self) => isAllowedSpecifier(specifier, self, ALLOWED_BARE))) {
        offenders.push(`${path.relative(packageDir, file)} -> ${specifier}`);
      }
    }
  }
  if (offenders.length > 0) {
    fail(`published files import packages the install does not bring:\n  ${[...new Set(offenders)].join('\n  ')}`);
  }
  console.log('verify-pack imports probe: every import in the published files is a Node built-in, the package itself or the optional jest peer');
}

const packDest = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-verify-pack-dest-'));
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-verify-pack-project-'));
try {
  // `npm pack` runs the package's own `prepack` (the build + the iOS
  // framework check), so this is the publish path end to end, not a shortcut.
  // `--ignore-scripts=false`: a user-level `ignore-scripts=true` in ~/.npmrc would
  // otherwise skip prepack and verify whatever stale dist/ happens to lie around.
  const packed = run('npm', ['pack', '--ignore-scripts=false', '--pack-destination', packDest], {
    cwd: path.join(repoRoot, 'detox'),
  })
    .trim()
    .split('\n')
    .pop();
  const tarball = path.join(packDest, packed);
  if (!packed || !fs.existsSync(tarball)) fail(`npm pack produced no tarball (${packed})`);

  fs.writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({ name: 'verify-pack-consumer', version: '1.0.0', private: true }, null, 2),
  );
  // The real package has a postinstall that builds the iOS framework into
  // $HOME, which a verification run must not do — hence the documented
  // opt-out. HOME itself is left alone here on purpose: npm reads its config,
  // credentials and cache from it, and the package declares a dependency, so
  // this install resolves through the registry the way a user's does. The
  // scratch HOME below fences the one command that reads the cache path.
  // Installed under the name `detox`, the way consumers alias the scoped package.
  run('npm', ['install', `detox@file:${tarball}`, '--no-audit', '--no-fund'], {
    cwd: project,
    env: { ...process.env, DETOX_DISABLE_POSTINSTALL: '1' },
  });
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-verify-pack-home-'));

  const probe = `
    const assert = require('node:assert/strict');
    const detox = require('detox');
    for (const key of ['init', 'cleanup', 'device', 'element', 'by', 'expect', 'waitFor']) {
      assert.equal(typeof detox[key] === 'function' || typeof detox[key] === 'object', true,
        'require("detox") must be the compat surface — missing ' + key);
    }
    for (const dead of ['RuntimeDriverClass', 'DeviceAllocationDriverClass', 'ExpectClass',
                        'EnvironmentValidatorClass', 'ArtifactPluginsProviderClass']) {
      assert.equal(dead in detox, false, 'legacy driver-class export survived: ' + dead);
    }
    const client = require('detox/client');
    assert.equal(typeof client.connect, 'function', 'the client surface must expose connect');
    assert.equal('init' in client, false, 'the client surface must not carry the compat init');
    let internalsDoor;
    try { internalsDoor = require('detox/internals'); } catch { internalsDoor = undefined; }
    assert.equal(internalsDoor, undefined, 'detox/internals must be gone; detox/client is the only client door');
    const server = require('detox/server');
    assert.equal(typeof server.createServer, 'function', 'detox/server must expose createServer');
    const manifest = require('detox/package.json');
    const repoPin = ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).engines.node)};
    assert.equal(manifest.engines.node, repoPin, 'the tarball engines must match the repo node pin');
    // npm allows either spelling; the published manifest uses the string form.
    const binPath = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin.detox;
    assert.equal(typeof binPath, 'string', 'the manifest must serve a detox bin');
    const bin = require('node:path').join(require('node:path').dirname(require.resolve('detox/package.json')), binPath);
    assert.equal(require('node:fs').existsSync(bin), true, 'the detox bin file must exist in the tarball');
    const helperServerBin = require('node:path').join(require('node:path').dirname(require.resolve('detox/package.json')), 'dist/server/cli.js');
    assert.equal(require('node:fs').existsSync(helperServerBin), true,
      'the detached local helper server bin must exist in the tarball');
    // Everything else is bundled into dist/, so the manifest names no
    // package a consumer must fetch. jest stays an optional peer.
    for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
      const value = manifest[field];
      const empty = value === undefined || (Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0);
      assert.equal(empty, true, 'the published manifest must not declare ' + field);
    }
    console.log('verify-pack probe: all assertions passed');
  `;
  const probed = spawnSync('node', ['-e', probe], { cwd: project, encoding: 'utf8' });
  if (probed.status !== 0) {
    // The assertion's own message; a stack trace adds nothing to it.
    const message = /^(?:AssertionError|Error)(?: \[[^\]]*\])?: (.*)$/m.exec(probed.stderr);
    fail(message ? message[1] : probed.stderr.trim().split('\n').pop());
  }
  process.stdout.write(probed.stdout);

  // The same claim from the outside (npm's bookkeeping dotfiles aside).
  const installedPackages = fs
    .readdirSync(path.join(project, 'node_modules'))
    .filter((entry) => !entry.startsWith('.'))
    .sort();
  if (installedPackages.join(',') !== 'detox') {
    fail(`installing the tarball must put exactly one package in node_modules, found: ${installedPackages.join(', ')}`);
  }
  assertNoBareImports(path.join(project, 'node_modules', 'detox'));
  assertComponentList(path.join(project, 'node_modules', 'detox'));

  // Debugging symbols: the bundles a user executes in
  // their own test process — the compat surface, the client, and the jest
  // runners — ship maps that carry their TypeScript inline, so no source
  // resolution and no second download is needed. The server/relay/CLI
  // bundles run as separate processes and deliberately ship none: their maps
  // are 4.4 MB of the 6.3 MB total.
  const installedPkg = path.join(project, 'node_modules', 'detox');
  for (const bundle of ['dist/index.js', 'dist/client.js', 'dist/runners/jest/testEnvironment.js']) {
    const js = path.join(installedPkg, bundle);
    const map = `${js}.map`;
    if (!fs.existsSync(map)) fail(`${bundle}.map is missing — a debugger cannot step into the sources`);
    if (!/# sourceMappingURL=/.test(fs.readFileSync(js, 'utf8'))) {
      fail(`${bundle} carries no sourceMappingURL, so its map will never be loaded`);
    }
    const parsed = readJson(map);
    if (!Array.isArray(parsed.sourcesContent) || parsed.sourcesContent.length !== parsed.sources.length) {
      fail(`${bundle}.map does not embed its sources, so the sources must be found some other way`);
    }
    if (!parsed.sources.some((src) => src.endsWith('.ts'))) {
      fail(`${bundle}.map names no TypeScript source`);
    }
  }
  console.log('verify-pack sourcemap probe: the in-process doors ship self-contained TypeScript maps');

  const installedBin = path.join(project, 'node_modules', '.bin', 'detox');
  const help = run('node', [installedBin, '--help'], {
    cwd: project,
  });
  if (!/detox test/.test(help) || !/detox relay/.test(help)) {
    fail('the installed bin answered --help without its verbs');
  }

  // The framework-cache verbs (spec 016). The published package ships the
  // build scripts under `scripts/`, so here the verbs must actually work —
  // this is the one place that proves the CLI finds those scripts from the
  // installed layout (`dist/cli/../../scripts`), which no source-tree run can.
  const cacheHelp = run('node', [installedBin, 'clean-framework-cache', '--help'], { cwd: project });
  if (!/--detox/.test(cacheHelp) || !/--xcuitest/.test(cacheHelp)) {
    fail('the installed bin answered clean-framework-cache --help without its flags');
  }
  const installedPkgRoot = path.join(project, 'node_modules', 'detox');
  for (const script of ['build_local_framework.ios.sh', 'build_local_xcuitest.ios.sh']) {
    // Where the CLI bundle looks: dist/cli/../../scripts, i.e. the package root.
    const scriptPath = path.join(installedPkgRoot, 'scripts', script);
    if (!fs.existsSync(scriptPath)) fail(`the tarball does not ship ${script} where the bin looks (${scriptPath})`);
    try {
      fs.accessSync(scriptPath, fs.constants.X_OK);
    } catch {
      fail(`${script} is not executable in the installed tarball`);
    }
  }
  // A real run of the one verb that builds nothing: it must find its scripts,
  // report the cache it cleaned, and touch only the scratch home. The verb
  // exists on macOS only.
  if (process.platform === 'darwin') {
    const cleaned = spawnSync('node', [installedBin, 'clean-framework-cache'], {
      cwd: project,
      env: { ...process.env, HOME: scratchHome },
      encoding: 'utf8',
    });
    if (cleaned.status !== 0) {
      fail(`clean-framework-cache failed from the installed tarball:\n${cleaned.stdout}${cleaned.stderr}`);
    }
    if (!cleaned.stdout.includes(path.join(scratchHome, 'Library', 'Detox', 'ios', 'framework'))) {
      fail(`clean-framework-cache did not name the cache under HOME:\n${cleaned.stdout}`);
    }
  }
  console.log('verify-pack framework-cache probe: the verbs find their build scripts in the installed layout');

  const helperRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-verify-pack-helper-'));
  const runner = path.join(project, 'probe-runner.cjs');
  fs.writeFileSync(
    runner,
    [
      "const fs = require('node:fs');",
      "const { connect } = require('detox/client');",
      '(async () => {',
      "  const snapshotPath = process.env.DETOX_CONFIG_SNAPSHOT_PATH;",
      "  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));",
      '  const detox = await connect({ server: snapshot.client.server });',
      '  await detox.disconnect();',
      "  fs.writeFileSync('serverless-receipt.json', JSON.stringify({",
      '    server: snapshot.client.server,',
      "    hasToken: Object.prototype.hasOwnProperty.call(snapshot.client, 'token'),",
      '  }));',
      '})().catch((err) => { console.error(err); process.exit(1); });',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(project, '.detoxrc.json'),
    JSON.stringify({
      testRunner: { args: { $0: `node ${runner}` } },
      apps: { app: { type: 'ios.app', name: 'example', bundleId: 'com.example.app' } },
      devices: { sim: { type: 'ios.simulator', device: { type: 'iPhone 17 Pro' } } },
      configurations: { only: { device: 'sim', app: 'app' } },
    }),
  );
  run('node', [installedBin, 'test', '-c', 'only'], {
    cwd: project,
    env: { ...process.env, DETOX_LOCAL_HELPER_ROOT: helperRoot },
  });
  const serverlessReceipt = readJson(path.join(project, 'serverless-receipt.json'));
  if (!isServerlessReceipt(serverlessReceipt)) {
    fail('installed serverless detox test wrote a malformed receipt');
  }
  if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(serverlessReceipt.server) || serverlessReceipt.server === 'ws://127.0.0.1:8080') {
    fail(`installed serverless detox test did not use an ephemeral helper URL (${serverlessReceipt.server})`);
  }
  if (serverlessReceipt.hasToken) {
    fail('installed serverless detox test leaked a helper token into the runner snapshot');
  }
  const helperCookie = readJson(path.join(helperRoot, 'server.json'));
  if (isHelperCookie(helperCookie)) {
    try {
      process.kill(helperCookie.pid, 'SIGTERM');
    } catch {
      // The helper may already have exited; the probe's assertion is above.
    }
  }
  console.log('verify-pack serverless probe: installed detox test autostarts the detached helper');

  // The jest integration (spec 010): all four `detox/runners/jest/*` module
  // paths resolve from the installed copy, and the environment class loads
  // and instantiates against a real jest 30 resolved from the consumer
  // project (the tarball bundles no jest — the repo's own jest tree stands
  // in for the consumer's devDependencies, symlinked so the check still
  // needs no registry).
  const projectModules = path.join(project, 'node_modules');
  for (const entry of fs.readdirSync(path.join(repoRoot, 'node_modules'))) {
    if (entry === 'detox' || entry === '.bin' || entry.startsWith('.')) continue;
    const target = path.join(projectModules, entry);
    if (!fs.existsSync(target)) {
      fs.symlinkSync(path.join(repoRoot, 'node_modules', entry), target, 'dir');
    }
  }
  const jestProbe = `
    const assert = require('node:assert/strict');
    for (const p of ['testEnvironment', 'globalSetup', 'globalTeardown', 'reporter', 'runner']) {
      require.resolve('detox/runners/jest/' + p);
    }
    const runnersIndex = require('detox/runners/jest');
    assert.equal(typeof runnersIndex.DetoxCircusEnvironment, 'function',
      'detox/runners/jest must keep the v20 destructuring shape');
    const envModule = require('detox/runners/jest/testEnvironment');
    const DetoxCircusEnvironment = envModule.default ?? envModule;
    assert.equal(typeof DetoxCircusEnvironment, 'function', 'the environment entry must serve a class');
    const env = new DetoxCircusEnvironment(
      { globalConfig: {}, projectConfig: { testEnvironmentOptions: {} } },
      { console, docblockPragmas: {}, testPath: '/tmp/probe.test.js' },
    );
    assert.equal(typeof env.handleTestEvent, 'function', 'the environment must handle circus events');
    const setupFn = require('detox/runners/jest/globalSetup');
    const teardownFn = require('detox/runners/jest/globalTeardown');
    assert.equal(typeof (setupFn.default ?? setupFn), 'function', 'globalSetup must be callable');
    assert.equal(typeof (teardownFn.default ?? teardownFn), 'function', 'globalTeardown must be callable');
    const reporterModule = require('detox/runners/jest/reporter');
    const Reporter = reporterModule.default ?? reporterModule;
    const reporter = new Reporter({ verbose: false }, {});
    assert.equal(typeof reporter.onRunComplete, 'function', 'the reporter must implement the interface');
    console.log('verify-pack jest probe: runners resolve, environment instantiates against project jest');
  `;
  process.stdout.write(run('node', ['-e', jestProbe], { cwd: project }));

  // The types proof: a typeless tarball is not acceptable, so a TypeScript
  // consumer under nodenext resolution must see every door's declarations
  // from the installed copy. The repo's own tsc and @types/node stand in for
  // the consumer's devDependencies so the check still needs no registry.
  fs.writeFileSync(
    path.join(project, 'consumer.ts'),
    [
      '/// <reference types="detox/globals" />',
      "import * as detox from 'detox';",
      "import type { Direction } from 'detox/detox';",
      "import { connect } from 'detox/client';",
      "import { createServer } from 'detox/server';",
      "import { expect } from '@jest/globals';",
      "import { DetoxCircusEnvironment } from 'detox/runners/jest';",
      "import type { EnvironmentContext, JestEnvironmentConfig } from '@jest/environment';",
      '// Compile-time assertions — a missing or empty .d.ts fails each line.',
      'const compatDevice: typeof detox.device = detox.device;',
      'const compatInit: typeof detox.init = detox.init;',
      'const clientDoor: ReturnType<typeof connect> = connect({ server: "ws://127.0.0.1:1" });',
      'const serverDoor: ReturnType<typeof createServer> = createServer({ port: 0, maxPool: 1 });',
      'void compatDevice; void compatInit; void clientDoor; void serverDoor; void detox.by;',
      '// Spec 010: jest\'s own `expect` speaks the Detox matcher vocabulary',
      '// through the bundled augmentation — never executed, only typechecked.',
      'async function jestMatcherProbe(): Promise<void> {',
      "  await expect(detox.element(detox.by.id('x'))).toBeVisible();",
      "  await expect(detox.element(detox.by.text('y'))).not.toHaveText('z');",
      '  expect(2 + 2).toBe(4);',
      '}',
      'void jestMatcherProbe;',
      '// A project environment extends the Detox jest environment.',
      'class ProjectEnvironment extends DetoxCircusEnvironment {',
      '  constructor(config: JestEnvironmentConfig, context: EnvironmentContext) {',
      '    super(config, context);',
      '    this.global.__probe__ = true;',
      '  }',
      '}',
      'void ProjectEnvironment;',
      '// The Detox 20 type names: the `Detox` namespace from `detox/globals`',
      '// and `Direction` from `detox/detox`.',
      'async function v20TypesProbe(',
      '  matcher: Detox.NativeMatcher,',
      '  target: Detox.IndexableNativeElement,',
      '  direction: Direction,',
      '): Promise<void> {',
      '  const expectation: Detox.Expect = detox.expect(target);',
      '  const clause: Detox.Expect<Detox.WaitFor> = detox.waitFor(target);',
      '  const waiting: Detox.WaitFor = clause.toBeVisible();',
      '  await expectation.not.toExist();',
      '  await waiting.whileElement(matcher).scroll(100, direction);',
      '  const attrs = (await target.getAttributes()) as Detox.IosElementAttributes;',
      '  const shared: Detox.ElementAttributes = attrs;',
      '  void shared.label; void attrs.date; void attrs.frame.width;',
      '}',
      'void v20TypesProbe;',
      '',
    ].join('\n'),
  );
  run(
    process.execPath,
    [
      path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
      '--noEmit', '--strict', '--target', 'es2022',
      '--module', 'node16', '--moduleResolution', 'node16',
      '--types', 'node', '--typeRoots', path.join(repoRoot, 'node_modules', '@types'),
      path.join(project, 'consumer.ts'),
    ],
    { cwd: project },
  );
  console.log('verify-pack types probe: a nodenext TS consumer resolves all four doors and the Detox 20 type names');
  console.log(`verify-pack: PASS (${path.basename(tarball)})`);
} finally {
  fs.rmSync(packDest, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
}
