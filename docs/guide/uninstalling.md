# Uninstalling Detox

Detox keeps a framework cache, simulators and run logs outside your project. This page lists where they are.

## Detox Framework Cache

Every install of Detox also triggers a `postinstall` script in its `package.json`, which builds (or unpacks) `Detox.framework` into `~/Library/Detox`; `detox test` builds it again when it is missing.

You can either delete the folder manually:

```bash
rm -rf ~/Library/Detox
```

or, while Detox is still installed in your project, run:

```bash
npx detox clean-framework-cache
```

## Simulators

The Detox server creates simulators when its pool needs more. They are ordinary simulators, named after the model, e.g. `iPhone 15`. To list and delete them:

```bash
xcrun simctl list devices
xcrun simctl delete <udid>
```

## Run Logs and Uploaded Apps

| Path                                 | Contents                                         |
| ------------------------------------ | ------------------------------------------------ |
| `~/Library/Logs/detox-server`        | Run logs of `detox server`                       |
| `~/Library/Logs/detox-relay`         | Run logs of `detox relay`                        |
| `~/Library/Caches/detox-server`      | Uploaded apps, and the local server of `detox test` |
| `~/Library/Caches/detox-relay`       | Uploaded apps of `detox relay`                   |

Stop the server before you delete them.
