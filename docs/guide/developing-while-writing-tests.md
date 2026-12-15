# Developing Your App While Writing Tests

<!-- markdownlint-configure-file { "header-increment": 0 } -->

> If your app requires active development, such as adding testID fields for tests, this is a good workflow. It allows you to work both on your app and your tests at the same time.

The main idea behind this workflow is to run your app in debug with Detox on a simulator. Once the app is up and running, it will still be connected to the React Native packager. This means that you’ll be able to do JavaScript code modifications in your app codebase and press CMD+R to reload the bundle inside the Detox simulator.

### Step 1: Build Your App in Debug

Detox is going to need the executable for your app. This means we need to build it first.
Since we want a build that’s connected to the live React Native packager (to update bundle changes),
we’re going to need a _debug_ build:

```bash
npx detox build -c ios.sim.debug
```

Check out [Introduction > Building with Detox](../introduction/project-setup.mdx) for more details.

### Step 2: Make Sure Your React-Native Packager is Running

If you can’t see a React Native packager instance running in a terminal, you can run it manually by typing:

```bash
npx react-native start
```

The packager instance will reload the JavaScript bundle of your app when you press CMD+R in the simulator window.
This will allow you to make modifications in your app codebase.

### Step 3: Run Detox Tests

Type the following inside your project root:

```bash
npx detox test -c ios.sim.debug
```

Detox installs the app you built in step 1 on a simulator and runs the tests against it.

### Step 4: Make Changes to Your App’s Codebase as Usual

You can keep working on the JavaScript codebase of your app as usual.
Press CMD+R in the simulator to reload the app with your changes.

### Step 5: Re-run Detox Tests

Run `npx detox test -c ios.sim.debug` again. Detox uploads the app only when the binary changed: JavaScript changes reach the app through the packager, so the next run starts without an upload.
After a native code change, run `npx detox build -c ios.sim.debug` again first.
