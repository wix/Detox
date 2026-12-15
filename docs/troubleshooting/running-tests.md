# Dealing With Problems With Running Tests

<!-- markdownlint-disable MD024 -->

This page is about issues related to executing your Detox tests, typically triggered when running `detox test` (and not `detox build`, for example).

## No simulators found

In order to run tests on a simulator, you need to have simulator images installed on your machine. This process is performed by `xcode` itself. You can list all available simulators using `simctl` by typing `xcrun simctl list` in terminal.

If you’re missing a simulator, you need to [manually install it](https://developer.apple.com/documentation/safari-developer-tools/adding-additional-simulators). Note that `xcode` is required.

Once the desired simulator is installed and returned by `xcrun simctl list`, double check its name in the list and make sure this name is found in the `detox` configuration entry in `package.json`. The reference for the configuration options is available [here](../config/devices.mdx).

## Detox starts but my test doesn't actually run

### Issue

- A while after running Detox, things seem to hang and you get a message about a failure to connect to the running app, in Detox's logs:

```plain text
Detox can’t seem to connect to the test app(s)!
```

### Course of action

This can be a result of various reasons. It is generally up to you to debug and find the root cause. In any case, below are the common ones.

#### If you don't see your app running on the device

- You might have forgotten to run `device.launchApp()` in the beginning of your test.
- The app might have crashed before Detox has had a chance to connect to it. Run the `failures:` command that `detox test` prints at the end of a failed run, e.g. `npx detox logs <runId> --failures`. The run log keeps the app's stdout and stderr.

**If you _do_ see your app running on the device**

- If the app fails to connect to the Detox server: read the run log with `npx detox logs <runId>`.
- The app could be running without Detox native code injected. Check that the Detox framework is built on the server Mac: `npx detox build-framework-cache`.
- Try reading our [Debugging tutorial](../introduction/debugging.mdx).

## The test runs but the app looks stuck / test times-out

### Issue

- **The test runs and at some point the app gets stuck on the same screen / state until the end of the test** - for example, displaying a loader animation. This can be observed directly on the simulator:
  
  ![App loader example](../img/app-loader.jpeg)
  
- Detox logs might also show synchronization warnings, repeatedly. For example:

  ```plain text
  19:07:20.140 detox[1907] i The app is busy with the following tasks:
  • UI elements are busy:
    - View animations pending: 2.
    - Layers pending animations: 7.
    - Layers needs layout: 147.
    - View needs layout: 98.
    - View needs display: 67.
    - Layers needs display: 82.
  • 1 enqueued native timers:
    - Timer #1:
      + Fire date: none.
      + Time until fire: 0.000.
      + Repeat interval: 0.
      + Is recurring: YES.
  • 1 network requests with URLs:
    - URL #1: https://example.org/something?id=1337
  ```

- The test failure reason might be associated with time-outs. `npx detox logs <runId> --failures` shows each failure with the log lines around it.

### Course of action

This might be related somehow to your test code, but **could definitely stem from a an app bug.** Take an in-depth look at the [synchronization troubleshooting guide](./synchronization.md).

## Detox can't find or interact with an element even though it's on the screen

### Issue

Either one of the following 2 scenarios:

1. The test runs, the app starts on the device and is maybe even being successfully navigated-through by the test, onto an inner screen; The app/screen opens properly and you know for sure that your element matcher is spot-on - **yet Detox says the element cannot be found (this can even happen intermittently, in a flaky test).**
2. The test runs, the app starts and displays a transient UI element for a limited amount of time and is then removed automatically. For example: A _Toast_ element. Another example: A temporary "Success" cheering-effect that fades out to the screen below:

   ![Transient UI element](../img/transient-ui-element.png)

### Course of action

For the 1st option, you'd have to go deeper by exploring the possibility of disabling auto-synchronization as explained in the [synchronization troubleshooting guide](./synchronization.md#last-resort-switching-to-manual-synchronization).

As for the 2nd option -

1. If possible, start by revisiting your matching technique, as explained in the dedicated [matching troubleshooting guide](./element-matching.md).
2. If that doesn't solve it, consider switching to using `waitFor()` (see below).
3. If all fails, consider [disabling synchronization](./synchronization.md#last-resort-switching-to-manual-synchronization) altogether.

#### Switching to the polling-based `waitFor()` API's

you'd have to resort to Detox's fail-safe `waitFor()` family of API's, which poll your matching criteria within a specified time frame defined by you as a timeout. To take the screen above as an example, you'd have to change your test from:

```js
await element(by.id('join-button')).tap();
await expect(element(by.text('Success!'))).toBeVisible();
```

to something like:

```js
await element(by.id('join-button')).tap();
await waitFor(element(by.text('Success!'))).toBeVisible().withTimeout(2_000);
```

## Detox says an element is not visible enough

You may run in a situation, when one of the interactions (tap, scroll, etc.) on an element fails with an error like:

```plain text
Test Failed: View "<RCTScrollView: 0x7f8d32296d70>" is not visible: view does not pass visibility threshold (0% visible of 75% required)
```

If you are developing a React Native app, then the following applies. If, for instance, you see that tapping fails due to a view with `pointerEvents="none"` obscuring your target — well, the only solutions are: either to make the obscurer a descendant of your target (instead of being a sibling), or to tap on the parent container.

When opening an issue, attach the `ui.viewhierarchy` artifact, the generated `DETOX_VISIBILITY_*` pictures and a description.

## Explore More Options

### Compare to a Working Setup

If you feel lost, try starting from a working example for sanity.

There are multiple working examples included in this repo, such as [demo-react-native](https://github.com/JenSoftNet/Detox/tree/master/examples/demo-react-native).

First, install, build and make sure the tests are indeed passing. If they are, try comparing this setup with what you have.

### Take a Look at Past Issues

Before opening a new issue, search the [list of issues](https://github.com/JenSoftNet/Detox/issues?utf8=%E2%9C%93\&q=is%3Aissue) on GitHub. There’s a good chance somebody faced the same problem you are having.

### How to Open a New Issue

Before opening a new issue, please follow the entire troubleshooting guide and go over past issues.

To report a bug, select a template and fill in all the requested fields.
