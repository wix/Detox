# Migrating a Detox 20 project to a two-Mac farm

Mac A (CI) runs a node and the relay; Mac B runs a node. Diffs are against a
Detox 20 project.

In the project, install Detox 21 under the `detox` name:

```sh
npm install --save-dev detox@npm:@jensoft-net/detox@21.0.0-alpha.5
```

## 1. `.detoxrc.js`

```diff
 module.exports = {
+  client: process.env.CI ? { server: 'ws://127.0.0.1:8099' } : {},
   testRunner: {
```

`session` is refused anywhere in the file, selected or not:

```diff
     'ios.sim.release': {
       app: 'ios.release',
-      session: {
-        debugSynchronization: 3000,
-      },
     },
     'ios.manual': {
       behavior: {
         launchApp: 'manual'
-      },
-      session: {
-        autoStart: true,
-        server: 'ws://localhost:8099',
-        sessionId: 'com.wix.detox-example'
       }
     },
```

Leave the rest alone — `artifacts`, `behavior`, `testRunner.jest.*`,
`utilBinaryPaths`, Android. Inert, not fatal.

## 2. Both Macs: start a node

Each Mac needs Xcode, Node.js 24 and `applesimutils`. Give each node its own
token, at least 8 characters:

```sh
npx -y @jensoft-net/detox@21.0.0-alpha.5 build-framework-cache
DETOX_SERVER_TOKEN='<node token>' npx -y @jensoft-net/detox@21.0.0-alpha.5 server --host 0.0.0.0 --max-pool 4
```

Run it from `$HOME`, not inside a project. `--max-pool` = simulators at once;
4 on a 16 GB Mac mini. Port 8080.

## 3. Mac A: add the relay

```sh
cat > nodes.json <<'JSON'
[
  { "name": "mac-a", "url": "ws://<Mac A IP>:8080", "token": "<Mac A node token>" },
  { "name": "mac-b", "url": "ws://<Mac B IP>:8080", "token": "<Mac B node token>" }
]
JSON

DETOX_RELAY_TOKEN='<relay token>' npx -y @jensoft-net/detox@21.0.0-alpha.5 relay --host 0.0.0.0 --port 8099 --nodes nodes.json
```

`nodes.json` holds tokens: keep it out of the repository. CI sets
`DETOX_CLIENT_TOKEN` to the relay token. See
[Connecting to a Remote Detox Server](https://jensoftnet.github.io/Detox/docs/guide/remote-server).

## 4. `jest.config.js`

4 + 4 = 8 slots, so 8 workers. Over that, the surplus fails instead of queueing:

```diff
-  'maxWorkers': process.env.CI ? maxWorkersMap[deviceType] || 1 : 1,
+  'maxWorkers': process.env.CI ? 8 : 1,
```

Without `CI`, `detox test` starts a local helper sized to this Mac and passes
`--maxWorkers` to Jest itself; pass `-w <N>` to `detox test` to set it.

`detox/internals` is gone:

```diff
 const path = require('path');
-const { resolveConfig } = require('detox/internals');
-
-const maxWorkersMap = {
-  'android.emulator': 3,
-  'ios.simulator': 2,
-};
 
 module.exports = async () => {
-  const config = await resolveConfig();
+  const configurationName = process.env.DETOX_CONFIGURATION || '';
```

```diff
   const jestAllure2ReporterOptions = {
-    extends: require.resolve('detox-allure2-adapter/preset-allure'),
     overwrite: !process.env.CI,
```

`testEnvironment`, `globalSetup`, `globalTeardown`,
`reporters: ['detox/runners/jest/reporter']` — unchanged.

`detox test --retries` needs the Detox Jest runner:

```diff
+  'runner': 'detox/runners/jest/runner',
```

`testEnvironmentOptions.eventListeners` is not read in v21. Remove it.

## 5. Custom `testEnvironment.js`, if you have one

```diff
 const { DetoxCircusEnvironment } = require('detox/runners/jest');
-const { worker } = require('detox/internals')
 
 class CustomDetoxEnvironment extends DetoxCircusEnvironment {
-  async setup() {
-    await super.setup();
-
-    this.global.__waitUntilArtifactsManagerIsIdle__ = () => {
-      return worker._artifactsManager._idlePromise;
-    };
-  }
 }
```

## 6. Run it

```sh
export DETOX_CLIENT_TOKEN='<relay token>'
CI=1 npx detox test
CI=1 npx detox logs            # every run, one row each, ending with its line count
CI=1 npx detox logs <runId>    # one run, as text
```

A failed `detox test` ends with a `failures: detox logs <runId> --failures`
line for each run. Run it to see what failed.

`detox logs` shows which node a run landed on. It reads the project's Detox
config, so run it from the project, or name the config with `-C`. From your
laptop:

```sh
DETOX_CLIENT_SERVER=ws://<Mac A IP>:8099 DETOX_CLIENT_TOKEN='<relay token>' npx detox logs
```

The relay also serves the logs over HTTP, with the header
`Authorization: Bearer <relay token>`:

- `http://<Mac A IP>:8099/v1/runs`
- `http://<Mac A IP>:8099/v1/runs/<runId>/perfetto`
