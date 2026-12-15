# detox

Detox CLI lets you operate Detox from command line.

Detox CLI comes with the `detox` package. Run it from your project directory with `npx`.

## Usage

```bash
npx detox <command> [options]
```

## Commands

| Command                   | Description                                                                                                                                                                       |
| ------------------------- |-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| [init]                    | Create initial E2E tests folder for Detox.                                                                                                                                        |
| [build]                   | Run the command defined in 'build' property of the specified configuration.                                                                                                       |
| [test]                    | Initiating your test suite.                                                                                                                                                       |
| [build-framework-cache]   | **MacOS only.** Builds or rebuilds a cached Detox framework and/or XCUITest-runner in ~/Library/Detox. The cache is specific for each combination of Xcode and Detox versions.    |
| [clean-framework-cache]   | **MacOS only.** Deletes all compiled framework and XCUITest-runner binaries from \~/Library/Detox, they will be rebuilt on 'npm install', by 'build-framework-cache', or by 'detox test'. |
| [rebuild-framework-cache] | **MacOS only.** Cleans and builds a cached Detox framework and XCUITest-runner in \~/Library/Detox. The cache is specific for each combination of Xcode and Detox versions.       |
| [reset-lock-file]         | Resets Detox lock file completely - all devices are marked as available after that.                                                                                               |
| [server]                  | Starts a Detox server on this Mac.                                                                                                                                                |
| [relay]                   | Gives several Detox servers one address.                                                                                                                                          |

## Options

| Options   | Description         |
| --------- | ------------------- |
| --version | Show version number |
| --help    | Show help           |

[init]: init.md

[build]: build.md

[test]: test.md

[build-framework-cache]: build-framework-cache.md

[clean-framework-cache]: clean-framework-cache.md

[rebuild-framework-cache]: rebuild-framework-cache.md

[reset-lock-file]: reset-lock-file.md

[server]: server.md
[relay]: server.md#detox-relay
