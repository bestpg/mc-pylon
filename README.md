# mc-pylon

GraphQL API for a modded Minecraft server, running as a
[Cloudflare Worker](https://developers.cloudflare.com/workers/) on top of
[Pylon](https://github.com/getcronit/pylon).

The Worker talks to the Minecraft server over the
[RCON](https://wiki.vg/RCON) protocol. It never exposes the RCON port to the
open internet: in production the socket is opened through a Workers VPC binding
that reaches the server behind a Cloudflare Tunnel.

Read-only queries are public. Every command / mutation requires a
`Authorization: Bearer <API_TOKEN>` header.

## GraphQL API

Single endpoint: `POST /graphql`.

### Queries (public)

| Query | Returns |
| --- | --- |
| `players` | `online`, `max`, and each player's `name`, `x`, `y`, `z`, `dimension` |
| `serverStatus` | `online`, `max`, `players`, `version`, `motd`, `uptime` |
| `version` | The server version string (e.g. `1.21.1 (NeoForge 21.1.232)`) |
| `uptime` | `{ running, human }` — the server's real uptime (`6h 32m 17s`) |

### Mutations (Bearer token required)

| Mutation | Description |
| --- | --- |
| `command(cmd: String!)` | Run an arbitrary RCON command |
| `say(message: String!)` | Broadcast a chat message |
| `setWeather(type: clear \| rain \| thunder)` | Change the weather |
| `kick(player: String!, reason: String)` | Kick a player |

Command arguments are rejected if they contain a CR or LF, so a single GraphQL
argument cannot smuggle a second server command into an RCON packet.

## Configuration

Secrets are **never** stored in the repository. Set them with Wrangler:

```sh
wrangler secret put MC_RCON_PASSWORD   # RCON password
wrangler secret put API_TOKEN          # Bearer token guarding mutations
```

Non-secret values live in [`wrangler.toml`](./wrangler.toml) under `[vars]`
(`MC_HOST`, `MC_RCON_PORT`, `MC_MOTD`, `LEGACY_API_URL`).

For local development, copy `.dev.vars.example` to `.dev.vars` (git-ignored)
and fill in real values.

### Uptime bridge

A Worker runs at the edge and cannot read the host OS, so `uptime` is not read
from `systemd`/`ps` here. Instead it is **bridged** from the original on-VM Node
`mc-pylon` at `LEGACY_API_URL` (default `https://api.taurok.com/graphql`, which
still serves the real, formatted uptime). When that bridge is unreachable the
field is `null` and the console prints `! keine Daten` rather than a fake number.

## Development

```sh
npm install
npm run dev      # pylon dev with a local wrangler
npm run lint     # tsc --noEmit
npm run deploy   # pylon build && wrangler deploy
```

## Layout

- `src/index.ts` — Pylon GraphQL schema, resolvers, auth and CORS wiring.
- `src/rcon.ts` — Source RCON client with an injectable transport (plain
  sockets or a Workers VPC binding).
- `src/cors.ts` — Exact-origin allowlist for the browser clients.
