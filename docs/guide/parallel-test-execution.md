# Parallel Test Execution

Detox comes out of the box with multi-worker support thanks to ([Jest's feature](http://jestjs.io/docs/en/cli#maxworkers-num),  etc.).

When `client.server` is not set, `detox test` starts a local Detox server in the background (the local helper). With the local helper, `detox test` passes `--maxWorkers <N>` to Jest and starts the helper with a pool of `N` simulators. `N` is the number of performance cores (all CPU cores on Macs without performance levels) or the number of simulators that fit in memory after 4 GB, at 2.5 GB each, whichever is smaller, and at least 1. `DETOX_LOCAL_HELPER_GB_PER_SIMULATOR` sets the GB per simulator. Forward `-w, --maxWorkers <N>` via [`detox test`](../cli/test.md) to set the worker count and the pool yourself. A running helper from another Detox version is replaced when it has no active sessions. While it has sessions, `detox test` waits for them to end, then replaces it; after 240 s it fails and names the sessions. `DETOX_LOCAL_HELPER_DRAIN_TIMEOUT` sets the seconds (`0`: fail at once). A running helper with a smaller pool is replaced when it has no active sessions; otherwise `detox test` uses it and prints a warning. `npx detox server --restart` restarts the helper with the default pool.

## Simulators

Each worker gets its own simulator of the configured device type.
The pool takes a free simulator of that type, and creates a new one when all of them are busy, up to the pool size.
A device query by `id`, or by a `name` other than the device type, uses only the simulators that match it.
A worker that finds the pool full fails with `DETOX_POOL_EXHAUSTED`.
