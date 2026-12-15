# Preparing for CI

Run your tests on CI on every push. On CI, test a release build: it runs without the React Native packager.

Add a release configuration for your app, as described in [Project Setup](project-setup.mdx).

## Build and Test

Run these commands from the project root:

```bash
npx detox build --configuration ios.sim.release
npx detox test --configuration ios.sim.release
```

On a macOS CI machine with Xcode, `detox test` starts a Detox server on that machine.

To use the simulators of another Mac, set the server URL and token in the CI environment:

```bash
export DETOX_CLIENT_SERVER=ws://192.168.1.20:8080
export DETOX_CLIENT_TOKEN='<the server token>'
npx detox test --configuration ios.sim.release
```

Keep the token in a CI secret. See [Connecting to a Remote Detox Server](../guide/remote-server.md).

## Read the Failures

A failed run ends with a line for each run:

```plain text
failures: detox logs <runId> --failures
```

Run that command in the same CI job to print what failed. See [`detox logs`](../cli/logs.md).
