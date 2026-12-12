import "@getcronit/pylon";

declare module "@getcronit/pylon" {
  interface Bindings {
    /** RCON hostname reachable through the Cloudflare Tunnel. */
    MC_HOST: string;
    /** RCON port (string from [vars]); defaults to 25575. */
    MC_RCON_PORT?: string;
    /** RCON password. Secret — set via `wrangler secret put`. */
    MC_RCON_PASSWORD: string;
    /** Bearer token required by command/mutation resolvers. Secret. */
    API_TOKEN: string;
    /** Optional MOTD string surfaced by `serverStatus`. */
    MC_MOTD?: string;
    /**
     * Legacy on-VM Node `mc-pylon` GraphQL endpoint, used only to bridge the
     * real server uptime that a Worker cannot read from the host OS.
     */
    LEGACY_API_URL?: string;
    /**
     * Scoped TCP VPC Service (`mc-rcon`) for the tunneled RCON listener.
     * The service configuration supplies the host/port; the address is ignored.
     */
    MC_SERVICE?: {
      connect: (address: string) => unknown;
    };
    /**
     * Broader Workers VPC Network binding for private-network access.
     * Typed loosely: the VPC binding API is newer than the bundled workers-types.
     */
    MC_NETWORK?: {
      /** Workers VPC binding: opens a TCP socket to a "host:port" string. */
      connect: (address: string) => unknown;
    };
  }

  interface Variables {}
}
