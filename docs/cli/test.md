# detox test

```bash
npx detox test [options] [test runner arguments]
```

Runs the test runner from [`testRunner.args`](../config/testRunner.mdx#testrunnerargs-object) with the selected configuration.

## Options

`detox test` reads only these options:

| Option                                | Env                 | Description                                                                                       |
| ------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| -c, --configuration `<configuration>` | DETOX_CONFIGURATION | The configuration to use. When the config has only one configuration, Detox uses it.              |
| -C, --config-path `<configPath>`      | DETOX_CONFIG_PATH   | The path to the Detox config file. Without it, Detox searches as described in [Path conventions](../config/overview.mdx#path-conventions). |
| --retries `<n>`                       | DETOX_RETRIES       | Runs each failed test file up to `<n>` more times. Needs the [Detox Jest runner](../config/testRunner.mdx#testrunnerretries-number). |

`detox test` passes every other argument to the test runner as is, in the same order:

```plain text
npx detox test -c ios.sim.debug --testNamePattern login e2e/auth.test.js
↓
DETOX_CONFIGURATION=ios.sim.debug jest --testNamePattern login e2e/auth.test.js
```

## Server

When [`client.server`](../config/client.mdx#clientserver-string) is not set, `detox test`:

1. builds the framework cache on macOS (see [`build-framework-cache`](build-framework-cache.md)),
1. starts a local Detox server, or uses the one that is already running,
1. passes `--maxWorkers <N>` to Jest, unless you pass `-w, --maxWorkers` yourself (see [Parallel Test Execution](../guide/parallel-test-execution.md)).

When `client.server` is set, `detox test` uses that server. See [Connecting to a Remote Detox Server](../guide/remote-server.md).

When the run ends, `detox test` prints a line for each run it made, with the run ID and a link to the run's log viewer.
After a failed run, it also prints the command that shows what failed:

```plain text
detox run <runId> → <viewer URL>
failures: detox logs <runId> --failures
```

`npx detox logs` lists the runs on the server. Each row ends with the number of lines in the run's log:

```plain text
<runId>  <started at>  ended  1234 lines
```

`npx detox logs <runId>` prints the log of one run.
