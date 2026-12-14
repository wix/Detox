# Parallel Test Execution

Detox comes out of the box with multi-worker support thanks to ([Jest's feature](http://jestjs.io/docs/en/cli#maxworkers-num),  etc.).

When `client.server` is not set, `detox test` starts a local Detox server in the background (the local helper). With the local helper, `detox test` passes `--maxWorkers <N>` to Jest and starts the helper with a pool of `N` simulators. `N` is the number of performance cores (all CPU cores on Macs without performance levels) or the number of simulators that fit in memory after 4 GB, at 2.5 GB each, whichever is smaller, and at least 1. `DETOX_LOCAL_HELPER_GB_PER_SIMULATOR` sets the GB per simulator. Forward `-w, --maxWorkers <N>` via [`detox test`](../cli/test.md) to set the worker count and the pool yourself. A running helper with a smaller pool or from another Detox version is restarted when it has no active sessions; otherwise `detox test` uses it and prints a warning. `npx detox server --restart` restarts the helper with the default pool.

## Simulators

Each worker needs its own simulator of the configured device type.
The pool creates a simulator of that type only when none exists, so create one per worker before the run:

```bash
xcrun simctl list runtimes
xcrun simctl create "iPhone 17 Pro" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro <runtime>
```

Repeat `xcrun simctl create` until there is one simulator of that type per worker, or pass a smaller `-w` to `detox test`.
A worker without a free simulator fails with `DETOX_POOL_EXHAUSTED`.
