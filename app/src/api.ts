/** Talks to the bot server: config, the user's record, activation and relaying. */
import { Connection } from "@solana/web3.js";
import { tg } from "./telegram.js";

const meta = document.querySelector<HTMLMetaElement>('meta[name="qrw-api"]')?.content.trim();
export const API_BASE = (meta || location.origin).replace(/\/$/, "");

export type ServerConfig = {
  relayer: string;
  programId: string;
  cluster: string;
  feeLamports: string;
  activationMinDeposit: string;
  initRent: string;
};
export type Me = { registered: boolean; address?: string; vector?: string; debt?: string; activated?: boolean };

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", "x-telegram-init-data": tg?.initData ?? "", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as T;
}

export const api = {
  config: () => call<ServerConfig>("/api/config"),
  me: () => call<Me>("/api/me"),
  register: (publicKey: string) => call<{ address: string; vector: string; fingerprint: string }>("/api/register", { method: "POST", body: JSON.stringify({ publicKey }) }),
  activate: () => call<{ signature: string; debt: string }>("/api/activate", { method: "POST", body: "{}" }),
  relay: (tx: string) => call<{ signature: string; summary: string[] }>("/api/relay", { method: "POST", body: JSON.stringify({ tx }) }),
};

/** Solana reads go through the bot's read-only RPC proxy. */
export const connection = new Connection(`${API_BASE}/api/rpc`, { commitment: "confirmed" });
