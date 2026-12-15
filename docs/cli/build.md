# detox build

```bash
npx detox build [options]
```

Runs the [`build` command](../config/apps.mdx#properties) of each app in the selected [configuration](../config/overview.mdx#config-structure).

| Option                                | Description                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| -c, --configuration `<configuration>` | The configuration to use. When the config has only one configuration, Detox uses it.              |
| -C, --config-path `<configPath>`      | The path to the Detox config file. Without it, Detox searches as described in [Path conventions](../config/overview.mdx#path-conventions). |

When no app in the configuration has a `build` command, `detox build` fails with an error.

## Examples

If you have only one configuration:

```bash
npx detox build
```

To choose a configuration:

```bash
npx detox build --configuration ios.sim.release
```
