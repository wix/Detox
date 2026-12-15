# Connecting to a Remote Detox Server

`detox test` can run your tests on simulators of another Mac.
Jest runs where you run `detox test`. The other Mac runs `detox server`: it owns the simulators, installs and launches the app, and sends it the test's actions and expectations. Several Macs can stand behind one `detox relay`.
Your project needs two values: the server URL and, when the server has one, its token.

## On the server Mac

The server Mac needs:

- macOS with Xcode and an iOS simulator runtime;
- Node.js 24;
- [`applesimutils`](https://github.com/wix/AppleSimulatorUtils): `brew tap wix/brew && brew install applesimutils`.

Build the Detox framework once for this Mac's Xcode, then start the server:

```bash
npx -y @jensoft-net/detox build-framework-cache
DETOX_SERVER_TOKEN='<a secret, at least 8 characters>' npx -y @jensoft-net/detox server --host 0.0.0.0
```

- `npx` runs the latest Detox. To match a project that pins an older one, name it: `npx -y @jensoft-net/detox@<version> server`.
- `--host 0.0.0.0` accepts connections from other machines. Without it, the server listens on `127.0.0.1` only.
- The default port is `8080`. Use `--port` to change it.
- Without a token, anyone who can reach the port can use the server.

When the server is ready, it prints its URL:

```plain text
Server listening on ws://192.168.1.20:8080 (maxPool=4, auth on)
```

Give that URL and the token to the people and CI jobs that run tests on this server.

For several Macs, start `detox server` on each and a `detox relay` in front of them.
Clients then use the relay's URL and the relay's token. When the relay is ready, it prints its URL:

```plain text
[relay] Relay listening on ws://192.168.1.20:8099 (2 node(s): mac-a, mac-b, auth on)
```

See [`detox relay`](../cli/server.md#detox-relay).

## In your project

Set the URL and the token as environment variables:

```bash
export DETOX_CLIENT_SERVER=ws://192.168.1.20:8080
export DETOX_CLIENT_TOKEN='<the server token>'
npx detox test -c ios.sim.release
```

Or put the URL in the [`client`](../config/client.mdx) section of your Detox config, and keep the token in `DETOX_CLIENT_TOKEN`:

```js title=".detoxrc.js"
module.exports = {
  client: {
    server: 'ws://192.168.1.20:8080',
  },
  // …
};
```

| Value      | Config key      | Environment variable  | Where it comes from                                              |
| ---------- | --------------- | --------------------- | ---------------------------------------------------------------- |
| Server URL | `client.server` | `DETOX_CLIENT_SERVER` | The `Server listening on …` line of `detox server`, or the `Relay listening on …` line of `detox relay` |
| Token      | `client.token`  | `DETOX_CLIENT_TOKEN`  | `DETOX_SERVER_TOKEN` of the server, or `DETOX_RELAY_TOKEN` of the relay |

Detox sends the token as `Authorization: Bearer <token>`.
When the server rejects the connection with `401 Unauthorized`, check that `DETOX_CLIENT_TOKEN` is set and equals the server's token.

## The app binary

You do not copy the app to the server Mac. Detox zips the `.app` from your configuration, hashes it, and uploads it once. The server installs it by that hash. An unchanged build is not uploaded again.

## When every device is busy

When every device is busy, Detox does not wait for one by default.
To wait instead, set [`client.allocationTimeout`](../config/client.mdx#clientallocationtimeout-number) or `DETOX_CLIENT_ALLOCATION_TIMEOUT`, in milliseconds.
