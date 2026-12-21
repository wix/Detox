# detox server

Starts a Detox server on this Mac. Jest runs where you run `detox test`. The server owns the iOS simulators: it boots them, installs and launches the app, and sends it the test's actions and expectations.

```bash
npx detox server [options]
```

| Option                       | Env                         | Description                                                            |
| ---------------------------- | --------------------------- | ---------------------------------------------------------------------- |
| --host \<address\>           | DETOX_SERVER_HOST           | Interface to bind. Default: `127.0.0.1`. Use `0.0.0.0` to accept connections from the LAN. |
| --port \<port\>              | DETOX_SERVER_PORT           | Port to listen on. Default: `8080`. `0` picks a free port.             |
| --token \<token\>            | DETOX_SERVER_TOKEN          | Bearer token that clients must send. At least 8 characters. Prefer the env var: a command line is visible to every process on the machine. |
| --max-pool \<n\>             | DETOX_SERVER_MAX_POOL       | Maximum number of simulators. Default: `4`.                            |
| --device-ownership \<mode\>  | DETOX_SERVER_DEVICE_OWNERSHIP | Simulators no test holds. `all`: the server hands them out, counts booted ones toward `--max-pool` and shuts them down when it needs room. `none`: the server hands them out and shuts none down. Default: `all`. The local server of `detox test` uses `none`. |
| --log-level \<level\>        | DETOX_SERVER_LOG_LEVEL      | `error`, `warn`, `info` or `debug`. Default: `info`.                   |
| --help                       |                             | Show all options.                                                      |
| --restart                    |                             | Restart the local server that `detox test` starts, also when it has active sessions. It sends SIGTERM, then SIGKILL if the server does not exit in 10 s. Its pool is sized to this Mac. Cannot be combined with the other options. |

When the server is ready, it prints the URL that clients use:

```plain text
Server listening on ws://192.168.1.20:8080 (maxPool=4, auth on)
```

Put that URL in [`client.server`](../config/client.mdx#clientserver-string) and the token in `client.token`.

The [`server` section](../config/server.mdx) of the Detox config sets the same options.

## detox relay

`detox relay` gives several Detox servers one address. Clients connect to the relay. When a client asks for a device, the relay asks its servers in turn and takes the first free one.

```bash
npx detox relay --nodes nodes.json --host 0.0.0.0 --port 8099
```

`nodes.json` lists the servers. `token` is the server's own token. Omit it for a server that runs without a token:

```json
[
  { "name": "mac-a", "url": "ws://192.168.1.20:8080", "token": "…" },
  { "name": "mac-b", "url": "ws://192.168.1.21:8080" }
]
```

The relay listens on `127.0.0.1` by default. Set `--port`: without it, the relay picks a free port.
`--token` or `DETOX_RELAY_TOKEN` sets the token that clients send to the relay.

When the relay is ready, it prints the URL that clients use:

```plain text
[relay] Relay listening on ws://192.168.1.20:8099 (2 node(s): mac-a, mac-b, auth on)
```

Run `npx detox server --help` and `npx detox relay --help` for all options.

On a Mac without a Detox project, use the package name: `npx -y @jensoft-net/detox server`, `npx -y @jensoft-net/detox relay`.
