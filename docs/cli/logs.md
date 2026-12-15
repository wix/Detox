# detox logs

Reads the log of a run from the Detox server of this project.

```bash
npx detox logs [<runId>] [options]
```

The server is the one `detox test` uses: [`client.server`](../config/client.mdx#clientserver-string) with its token, or the local server that `detox test` started.
`detox logs` reads the project's Detox config, so run it from the project directory, or pass `-C`.

## Usage

| Command                                | Output                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------- |
| `npx detox logs`                       | The runs on the server, one row each. A row ends with the number of lines in the run's log. |
| `npx detox logs <runId>`               | The outline of the run: file, describe, test and hook, with the calls of each test.   |
| `npx detox logs <runId> --all`         | The outline with all log lines.                                                        |
| `npx detox logs <runId> --failures`    | Each failure with its parents, its error and the log lines around it.                  |
| `npx detox logs <runId> --json`        | The raw log as JSON lines.                                                             |

## Options

| Option                                | Description                                                                             |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| --all                                 | Show all log lines in the outline.                                                      |
| --failures                            | Show the failures only.                                                                 |
| --json                                | Print the raw log as JSON lines.                                                        |
| --out `<file>`                        | With `--json`: write the log to a file.                                                 |
| --follow                              | With `--json`: keep printing the log of a run that is still going.                      |
| --under `<name>`                      | Show one part of the run: a describe, test or hook by name, a call by its name, or `step:<id>` / `rpc:<n>`. Works with every view. |
| -c, --configuration `<configuration>` | The configuration to use, as in `detox test`.                                           |
| -C, --config-path `<configPath>`      | The path to the Detox config file, as in `detox test`.                                  |
| -h, --help                            | Show help.                                                                              |

`--all`, `--failures` and `--json` cannot be combined.

A failed `detox test` run ends with a `failures: detox logs <runId> --failures` line for each run.

`detox logs` exits with code `0` when it prints the log, and with code `2` when it cannot: an unknown run, no server, or a server that does not answer.
