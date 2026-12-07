/**
 * HTTP side of the bot: serves the Mini App and its API.
 *
 *   GET  /api/config     relayer address, program ID, fees (public)
 *   POST /api/rpc        Solana JSON-RPC, read-only allowlist (keeps a private RPC key server-side)
 *   GET  /api/me         this user's registered wallet and activation debt       (Telegram auth)
 *   POST /api/register   { publicKey }  remember this user's wallet               (Telegram auth)
 *   POST /api/activate   register the Falcon key with Vector, relayer fronts rent (Telegram auth)
 *   POST /api/relay      { tx }  pay for and send a Falcon-signed transaction    (Telegram auth)
 *
 * Telegram auth = the Mini App's initData in the X-Telegram-Init-Data header.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

import { RelayRejected } from "../core/relay.js";
import { verifyInitData } from "./telegram-auth.js";
import { Relayer, UserError } from "./relayer.js";
import type { BotConfig } from "./config.js";

const STATIC_DIR = new URL("../../app/dist/", import.meta.url).pathname;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/** Read-only methods the Mini App needs. Nothing that sends. */
const RPC_ALLOW = new Set([
  "getAccountInfo",
  "getBalance",
  "getMultipleAccounts",
  "getTokenAccountsByOwner",
  "getSlot",
  "getLatestBlockhash",
  "getMinimumBalanceForRentExemption",
  "getSignatureStatuses",
  "getSignaturesForAddress",
]);

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors https://web.telegram.org https://*.telegram.org",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Requests per IP per minute, all routes. */
const RATE = 240;
const hits = new Map<string, { n: number; t: number }>();
function limited(ip: string) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.t > 60_000) {
    hits.set(ip, { n: 1, t: now });
    return false;
  }
  return ++h.n > RATE;
}

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

async function body(req: IncomingMessage, max = 64 * 1024): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new UserError("Request too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new UserError("Bad JSON");
  }
}

export function startServer(cfg: BotConfig, relayer: Relayer) {
  const send = (res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(typeof payload === "string" ? payload : json(payload));
  };

  const auth = (req: IncomingMessage) => {
    const initData = req.headers["x-telegram-init-data"];
    if (typeof initData !== "string" || !initData) throw new UserError("Open the wallet from Telegram");
    return verifyInitData(initData, cfg.botToken);
  };

  async function api(req: IncomingMessage, res: ServerResponse, path: string) {
    if (path === "/api/config" && req.method === "GET") return send(res, 200, await relayer.publicConfig());

    if (path === "/api/rpc" && req.method === "POST") {
      const call = await body(req);
      const calls = Array.isArray(call) ? call : [call];
      if (calls.length > 10 || calls.some((c) => !RPC_ALLOW.has(c?.method))) throw new UserError("RPC method not allowed");
      const upstream = await fetch(cfg.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call) });
      return send(res, upstream.status, await upstream.text());
    }

    const user = auth(req);
    if (path === "/api/me" && req.method === "GET") return send(res, 200, relayer.me(user.id));
    if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });
    const b = await body(req);
    if (path === "/api/register") return send(res, 200, relayer.register(user.id, user.id, String(b.publicKey ?? "")));
    if (path === "/api/activate") return send(res, 200, await relayer.activate(user.id));
    if (path === "/api/relay") return send(res, 200, await relayer.relay(user.id, String(b.tx ?? ""), user.id));
    return send(res, 404, { error: "Not found" });
  }

  async function serveStatic(res: ServerResponse, path: string) {
    const rel = normalize(path === "/" ? "/index.html" : path).replace(/^(\.\.[/\\])+/, "");
    const file = join(STATIC_DIR, rel);
    if (!file.startsWith(STATIC_DIR)) return send(res, 404, { error: "Not found" });
    try {
      const data = await readFile(file);
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "content-security-policy": CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": extname(file) === ".html" ? "no-cache" : "public, max-age=300",
      });
      res.end(data);
    } catch {
      send(res, 404, { error: "Not found (run npm run build:app)" });
    }
  }

  const server = createServer(async (req, res) => {
    const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim() || req.socket.remoteAddress || "?";
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (cfg.corsOrigin) {
      res.setHeader("access-control-allow-origin", cfg.corsOrigin);
      res.setHeader("access-control-allow-headers", "content-type, x-telegram-init-data");
      res.setHeader("vary", "origin");
      if (req.method === "OPTIONS") return send(res, 204, "");
    }
    if (limited(ip)) return send(res, 429, { error: "Too many requests" });
    try {
      if (path.startsWith("/api/")) return await api(req, res, path);
      if (req.method !== "GET") return send(res, 405, { error: "Method not allowed" });
      return await serveStatic(res, path);
    } catch (err) {
      const e = err as Error;
      const known = e instanceof UserError || e instanceof RelayRejected || /initData/.test(e.message);
      if (!known) console.error(err);
      send(res, known ? 400 : 500, { error: known ? e.message : "Server error" });
    }
  });
  server.listen(cfg.port, () => console.log(`Mini App + API on :${cfg.port} (public ${cfg.publicUrl})`));
  return server;
}
