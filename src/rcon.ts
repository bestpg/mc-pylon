// src/rcon.ts — Source RCON protocol client for the Cloudflare Workers runtime.
//
// Transport is injected so the same client works whether the socket comes from
// `connect()` in "cloudflare:sockets" or from a Workers VPC Network binding
// (`env.MC_NETWORK.connect`). See README.md for why the VPC path is required
// when the RCON host is reachable only through a Cloudflare Tunnel.

import { connect } from "cloudflare:sockets";

const SERVERDATA_AUTH = 3;
const SERVERDATA_EXECCOMMAND = 2;
const AUTH_ID = 0x1000;
const CMD_ID = 0x2000;
const AUTH_FAILED_ID = -1;

/** A function that opens a TCP socket to `address`. */
export type Connector = (address: SocketAddress) => Socket;

const defaultConnector: Connector = (address) => connect(address);

export interface RconOptions {
  host: string;
  port: number;
  password: string;
  /** Abort the exchange after this many milliseconds. */
  timeoutMs?: number;
  /** Override the transport (e.g. a Workers VPC Network binding). */
  connector?: Connector;
}

/** Encode a single RCON packet: length, id, type, body, two null bytes. */
function encodePacket(id: number, type: number, body: string): Uint8Array {
  const bodyBytes = new TextEncoder().encode(body);
  const length = 4 + 4 + bodyBytes.length + 2; // id + type + body + 2 nulls
  const buf = new Uint8Array(4 + length);
  const view = new DataView(buf.buffer);
  view.setInt32(0, length, true);
  view.setInt32(4, id, true);
  view.setInt32(8, type, true);
  buf.set(bodyBytes, 12);
  // The trailing two bytes are already zero.
  return buf;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Connects, authenticates with `password`, runs a single command, and resolves
 * with the response body. Rejects on auth failure, timeout, or socket error.
 */
export function rconCommand(opts: RconOptions, command: string): Promise<string> {
  const { host, port, password, timeoutMs = 5000 } = opts;
  const openSocket = opts.connector ?? defaultConnector;
  const socket = openSocket({ hostname: host, port });

  return new Promise<string>((resolve, reject) => {
    let buffer: Uint8Array = new Uint8Array(0);
    let authed = false;
    let settled = false;

    const timer = setTimeout(() => finish(new Error("RCON timeout")), timeoutMs);

    function finish(err: Error | null, value?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      Promise.resolve(socket.close()).catch(() => {});
      err ? reject(err) : resolve(value ?? "");
    }

    (async () => {
      try {
        const writer = socket.writable.getWriter();
        const reader = socket.readable.getReader();
        await writer.write(encodePacket(AUTH_ID, SERVERDATA_AUTH, password));

        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            finish(new Error("RCON connection closed"));
            return;
          }
          if (!value) continue;

          buffer = concat(buffer, value);
          while (buffer.length >= 4) {
            const view = new DataView(
              buffer.buffer,
              buffer.byteOffset,
              buffer.byteLength,
            );
            const length = view.getInt32(0, true);
            if (buffer.length < 4 + length) break;

            const id = view.getInt32(4, true);
            const body = new TextDecoder().decode(buffer.subarray(12, 4 + length - 2));
            buffer = buffer.subarray(4 + length);

            if (!authed) {
              if (id === AUTH_FAILED_ID) {
                finish(new Error("RCON authentication failed"));
                return;
              }
              if (id === AUTH_ID) {
                authed = true;
                await writer.write(
                  encodePacket(CMD_ID, SERVERDATA_EXECCOMMAND, command),
                );
              }
              // Any other id here is a stray packet (e.g. an empty response) — ignore.
            } else if (id === CMD_ID) {
              finish(null, body);
              return;
            }
          }
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}
