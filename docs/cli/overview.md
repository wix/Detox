# detox

Detox CLI lets you operate Detox from the command line.

Detox CLI comes with the `detox` package. Run it from your project directory with `npx`.

## Usage

```bash
npx detox <command> [options]
```

## Commands

| Command                   | Description                                                                  |
| ------------------------- | ---------------------------------------------------------------------------- |
| [test]                    | Runs your tests.                                                             |
| [build]                   | Runs the `build` command of the apps in the selected configuration.          |
| [server]                  | Starts a Detox server on this Mac.                                           |
| [relay]                   | Gives several Detox servers one address.                                     |
| [logs]                    | Reads the log of a run from the project's server.                            |
| [build-framework-cache]   | **macOS only.** Builds the Detox framework and the XCUITest runner in `~/Library/Detox/ios`. |
| [clean-framework-cache]   | **macOS only.** Removes them.                                                |
| [rebuild-framework-cache] | **macOS only.** Removes them, then builds them again.                        |

## Options

| Options       | Description                |
| ------------- | -------------------------- |
| -v, --version | Print the Detox version    |
| -h, --help    | Show help                  |

[test]: test.md

[build]: build.md

[server]: server.md

[relay]: server.md#detox-relay

[logs]: logs.md

[build-framework-cache]: build-framework-cache.md

[clean-framework-cache]: clean-framework-cache.md

[rebuild-framework-cache]: rebuild-framework-cache.md
