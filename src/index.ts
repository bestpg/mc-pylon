// src/index.ts — Pylon GraphQL API (Cloudflare Workers runtime).
//
// Read-only queries (players, serverStatus, version) are public. Every
// command/mutation requires `Authorization: Bearer <API_TOKEN>`.
//
// Note on the runtime: this Worker runs on Cloudflare's edge, NOT on the
// Minecraft host, so OS-level reads (systemd uptime, server.properties) that the
// original Node build used are unavailable here. See README.md.

import { app, getContext, ServiceError } from "@getcronit/pylon";
import { cors } from "hono/cors";
import { rconCommand, RconOptions, Connector } from "./rcon";
import { corsOrigin } from "./cors";

app.use(
  "*",
  cors({
    origin: corsOrigin,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400,
  }),
);

function hasValidBearer(
  header: string | undefined,
  expected: string | undefined,
): boolean {
  return Boolean(expected) && header === `Bearer ${expected}`;
}

/**
 * Pylon serialises resolver errors as HTTP 200 GraphQL errors. Return a real
 * HTTP 401 for unauthenticated mutation POSTs (queries remain public). The
 * resolver-level requireAuth() below is still the authoritative check.
 */
app.use("/graphql", async (c, next) => {
  if (c.req.method !== "POST") return next();

  const expected = c.env.API_TOKEN;
  if (hasValidBearer(c.req.header("Authorization"), expected)) return next();

  const body = (await c.req.raw
    .clone()
    .json()
    .catch(() => null)) as { query?: unknown } | null;
  const query = typeof body?.query === "string" ? body.query : "";
  const operation = query
    .replace(/^\uFEFF/, "")
    .replace(/^(?:\s+|#[^\n\r]*(?:\r?\n|$))*/, "");
  if (!/^(mutation|subscription)\b/.test(operation)) return next();

  c.header("WWW-Authenticate", "Bearer");
  return c.json(
    {
      errors: [
        {
          message: "Unauthorized",
          extensions: { statusCode: 401, code: "UNAUTHORIZED" },
        },
      ],
      data: null,
    },
    401,
  );
});

/**
 * Prefer a Workers VPC Network binding when present. Workers cannot `connect()`
 * to Cloudflare-proxied addresses, so reaching RCON through a Tunnel from the
 * edge requires `env.MC_NETWORK.connect(...)` rather than `cloudflare:sockets`.
 */
function connector(): Connector | undefined {
  const env = getContext().env as Record<string, any>;

  // Prefer the scoped TCP VPC Service: it is pinned to the tunnel and the
  // RCON host/port, so it cannot be used to reach arbitrary private addresses.
  const service = env.MC_SERVICE;
  if (service && typeof service.connect === "function") {
    return (address) => service.connect(`127.0.0.1:${address.port}`);
  }

  // Fall back to the broader VPC Network binding / plain sockets.
  const network = env.MC_NETWORK;
  if (!network || typeof network.connect !== "function") return undefined;
  // The VPC binding takes a "host:port" string, unlike the cloudflare:sockets
  // connect() overload that also accepts a SocketAddress object.
  return (address) => network.connect(`${address.hostname}:${address.port}`);
}

function rconOptions(): RconOptions {
  const env = getContext().env;
  return {
    host: env.MC_HOST,
    port: Number(env.MC_RCON_PORT ?? 25575),
    password: env.MC_RCON_PASSWORD,
    connector: connector(),
  };
}

function requireAuth(): void {
  const ctx = getContext();
  if (!hasValidBearer(ctx.req.header("Authorization"), ctx.env.API_TOKEN)) {
    throw new ServiceError("Unauthorized", {
      statusCode: 401,
      code: "UNAUTHORIZED",
    });
  }
}

/** Remove Minecraft formatting codes (§a, §l, …). */
function stripCodes(value: string): string {
  return value.replace(/§./g, "");
}

/**
 * RCON is line-oriented. Reject carriage returns and line feeds so a single
 * GraphQL argument cannot smuggle a second server command into the packet.
 */
function assertSingleLine(value: string, field: string): string {
  if (value.includes("\r") || value.includes("\n")) {
    throw new ServiceError(`${field} must not contain CR or LF`, {
      statusCode: 400,
      code: "INVALID_INPUT",
    });
  }
  return value;
}

// Names + online/max parsed from `/list` (strips EssentialsX group prefixes).
function parseNames(raw: string): { online: number; max: number; names: string[] } {
  const clean = stripCodes(raw);
  const match = clean.match(
    /There are (\d+)\s+(?:of a max of|out of maximum)\s+(\d+)\s+players online[:.]?\s*([\s\S]*)$/i,
  );
  if (!match) return { online: 0, max: 0, names: [] };
  const rest = match[3].trim();
  const names = rest
    ? rest.split(/\n/).flatMap((line) => {
        const segment = line.includes(":") ? line.slice(line.indexOf(":") + 1) : line;
        return segment.split(",").map((part) => part.trim()).filter(Boolean);
      })
    : [];
  return { online: Number(match[1]), max: Number(match[2]), names };
}

function parsePosition(raw: string): { x: number | null; y: number | null; z: number | null } {
  const match = stripCodes(raw).match(
    /\[\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*,\s*(-?[\d.]+)d?\s*\]/,
  );
  if (!match) return { x: null, y: null, z: null };
  const round = (n: string) => Math.round(parseFloat(n) * 100) / 100;
  return { x: round(match[1]), y: round(match[2]), z: round(match[3]) };
}

function parseDimension(raw: string): string | null {
  const match = stripCodes(raw).match(/"([^"]+)"/);
  return match ? match[1] : null;
}

interface PlayerInfo {
  name: string;
  x: number | null;
  y: number | null;
  z: number | null;
  dimension: string | null;
}

interface PlayersResult {
  online: number;
  max: number;
  players: PlayerInfo[];
}

async function getPlayerInfo(name: string): Promise<PlayerInfo> {
  const opts = rconOptions();
  try {
    const [positionRaw, dimensionRaw] = await Promise.all([
      rconCommand(opts, `data get entity ${name} Pos`),
      rconCommand(opts, `data get entity ${name} Dimension`),
    ]);
    return { name, ...parsePosition(positionRaw), dimension: parseDimension(dimensionRaw) };
  } catch {
    return { name, x: null, y: null, z: null, dimension: null };
  }
}

async function playersDetailed(): Promise<PlayersResult> {
  const { online, max, names } = parseNames(await rconCommand(rconOptions(), "list"));
  const players = await Promise.all(names.map(getPlayerInfo));
  return { online, max, players };
}

function parseVersion(raw: string): string | null {
  const first = stripCodes(raw).split("\n")[0].trim();
  if (!first) return null;
  const mc = first.match(/version\s+([0-9]+(?:\.[0-9]+)+[0-9A-Za-z.\-]*)/i);
  const neo = first.match(/NeoForge version\s+([0-9.]+)/i);
  if (mc && neo) return `${mc[1]} (NeoForge ${neo[1]})`;
  if (mc) return mc[1];
  return first;
}

// Cache the RCON `version` response briefly instead of forever: a server
// upgrade should show up without a Worker redeploy, but repeated page loads
// should not open an RCON socket each time.
const VERSION_TTL_MS = 60_000;
const VERSION_ERROR_TTL_MS = 10_000;
let versionCache: { value: string | null; expiresAt: number } | null = null;

async function fetchVersion(): Promise<string | null> {
  const now = Date.now();
  if (versionCache && versionCache.expiresAt > now) return versionCache.value;
  try {
    const value = parseVersion(
      await rconCommand({ ...rconOptions(), timeoutMs: 9000 }, "version"),
    );
    versionCache = { value, expiresAt: now + VERSION_TTL_MS };
    return value;
  } catch {
    // Retry sooner after a failure, but avoid hammering an offline server.
    versionCache = { value: null, expiresAt: now + VERSION_ERROR_TTL_MS };
    return null;
  }
}

// ---------------------------------------------------------------------------
// Uptime bridge
//
// The original Node `mc-pylon` ran on the VM and read uptime from systemd/`ps`.
// A Worker runs at the edge and cannot read the host OS, so the value is bridged
// from that legacy API (LEGACY_API_URL, default https://api.taurok.com/graphql).
// When the bridge is unreachable the field is null and the console prints a
// clear "no data" message instead of inventing a number.
// ---------------------------------------------------------------------------
interface UptimeInfo {
  running: boolean;
  human: string;
}

const UPTIME_TTL_MS = 30_000;
const UPTIME_ERROR_TTL_MS = 10_000;
let uptimeCache: { value: UptimeInfo | null; expiresAt: number } | null = null;

function legacyApiUrl(): string {
  const env = getContext().env as Record<string, any>;
  return env.LEGACY_API_URL || "https://api.taurok.com/graphql";
}

async function fetchUptime(): Promise<UptimeInfo | null> {
  const now = Date.now();
  if (uptimeCache && uptimeCache.expiresAt > now) return uptimeCache.value;
  try {
    const res = await fetch(legacyApiUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ uptime { running human } }" }),
      signal: AbortSignal.timeout(4000),
    });
    const json = (await res.json()) as {
      data?: { uptime?: { running?: unknown; human?: unknown } | null };
    };
    const raw = json?.data?.uptime;
    if (raw && typeof raw.running === "boolean") {
      const value: UptimeInfo = {
        running: raw.running,
        human: typeof raw.human === "string" ? raw.human : "",
      };
      uptimeCache = { value, expiresAt: now + UPTIME_TTL_MS };
      return value;
    }
    uptimeCache = { value: null, expiresAt: now + UPTIME_ERROR_TTL_MS };
    return null;
  } catch {
    // Retry sooner after a failure, but never hammer an unavailable bridge.
    uptimeCache = { value: null, expiresAt: now + UPTIME_ERROR_TTL_MS };
    return null;
  }
}

interface ServerStatus {
  online: number;
  max: number;
  players: string[];
  version: string | null;
  motd: string | null;
  uptime: UptimeInfo | null;
}

async function serverStatus(): Promise<ServerStatus> {
  const env = getContext().env;
  const motd = env.MC_MOTD ?? null;
  let online = 0;
  let max = 0;
  let players: string[] = [];
  try {
    const parsed = parseNames(await rconCommand(rconOptions(), "list"));
    online = parsed.online;
    max = parsed.max;
    players = parsed.names;
  } catch {
    // Server unreachable — report empty rather than throwing.
  }
  const version = await fetchVersion();
  const uptime = await fetchUptime();
  return { online, max, players, version, motd, uptime };
}

export const graphql = {
  Query: {
    // Public
    players: () => playersDetailed(),
    serverStatus: () => serverStatus(),
    version: () => fetchVersion(),
    // Real server uptime, bridged from the legacy on-VM API (see above).
    uptime: () => fetchUptime(),
  },
  Mutation: {
    // Authenticated: arbitrary command execution is a mutation, not a query.
    command: (cmd: string) => {
      requireAuth();
      return rconCommand(
        rconOptions(),
        assertSingleLine(cmd, "command"),
      ).then(stripCodes);
    },
    say: (message: string) => {
      requireAuth();
      return rconCommand(
        rconOptions(),
        `say ${assertSingleLine(message, "message")}`,
      ).then(stripCodes);
    },
    setWeather: (type: "clear" | "rain" | "thunder") => {
      requireAuth();
      return rconCommand(rconOptions(), `weather ${type}`).then(stripCodes);
    },
    kick: (player: string, reason?: string) => {
      requireAuth();
      const safePlayer = assertSingleLine(player, "player");
      const safeReason =
        reason === undefined ? undefined : assertSingleLine(reason, "reason");
      return rconCommand(
        rconOptions(),
        `kick ${safePlayer}${safeReason ? " " + safeReason : ""}`,
      ).then(stripCodes);
    },
  },
};

export default app;
