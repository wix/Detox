# Parallel Test Execution

Detox comes out of the box with multi-worker support thanks to ([Jest's feature](http://jestjs.io/docs/en/cli#maxworkers-num),  etc.).

With the local helper, `detox test` passes `--maxWorkers <N>` to Jest and starts the helper with a pool of `N` simulators. `N` is the number of performance cores or the number of simulators that fit in memory after 4 GB, at 2.5 GB each, whichever is smaller, and at least 1. `DETOX_LOCAL_HELPER_GB_PER_SIMULATOR` sets the GB per simulator. Forward `-w, --maxWorkers <N>` via [`detox test`](../cli/test.md) to set the worker count and the pool yourself.

## Device Creation

While running with multiple workers, Detox might not have an available simulator for every worker.
If no simulator is available for that worker, the worker will create one with the name `{name}-Detox`.

## Lock File

Since any simulator can potentially be used simultaneously by multiple workers, Detox needs to maintain a lock file to make sure that doesn't happen.
Therefore, Detox maintains `device.registry.json`, a file with exclusive access based on `proper-lockfile`, controlled by Detox, that registers all simulators
currently in use by Detox instances.

The lock file location is determined by the OS, and [defined here](https://github.com/JenSoftNet/Detox/blob/master/detox/src/utils/appdatapath.js).

- **MacOS**: `~/Library/Detox/device.registry.json`
- **Linux**: `~/.local/share/Detox/device.registry.json`
- **Windows**: `%LOCALAPPDATA%/data/Detox/device.registry.json` or `%USERPROFILE%/Application Data/Detox/device.registry.json`
