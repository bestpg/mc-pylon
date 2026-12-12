// src/cors.ts — CORS origin validation for the Pylon Worker.
//
// Exact origins are listed here; each entry is named. Cloudflare Pages preview
// origins are validated by hostname (never with a loose regex on the whole
// Origin header).

export const CORS_ORIGINS = new Set([
  // Production custom domain
  "https://taurok.com",
  // Production `www` variant
  "https://www.taurok.com",
  // Staging custom domain
  "https://staging.taurok.com",
  // Local Vite dev server (`npm run dev` in site/)
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  // Local Vite dev server on the framework default port
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

export const PAGES_PROJECT_HOST = "taurok.pages.dev";

/**
 * Accept the Pages production origin (`taurok.pages.dev`) and preview origins
 * such as `https://<hash>.taurok.pages.dev`. The Origin header is parsed as a
 * URL first, and the hostname must end at an exact label boundary — an origin
 * like `https://evil-taurok.pages.dev` is therefore rejected.
 */
export function isAllowedOrigin(origin: string): boolean {
  if (CORS_ORIGINS.has(origin)) return true;

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;

  const host = url.hostname.toLowerCase();
  return host === PAGES_PROJECT_HOST || host.endsWith(`.${PAGES_PROJECT_HOST}`);
}

/** Hono CORS `origin` callback: echo allowed origins, hide everything else. */
export function corsOrigin(origin: string): string | undefined {
  return isAllowedOrigin(origin) ? origin : undefined;
}