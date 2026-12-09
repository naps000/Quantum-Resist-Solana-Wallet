/** Bot and relayer settings, from the environment (see .env.example). */
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Set ${name} (see .env.example)`);
  return v;
}

const lamports = (name: string, fallback: string) => {
  const v = BigInt(env(name, fallback));
  if (v < 0n) throw new Error(`${name} must be >= 0`);
  return v;
};

export type BotConfig = Awaited<ReturnType<typeof loadConfig>>;

export async function loadConfig() {
  const relayerSource = env("RELAYER_KEYPAIR");
  const secret = relayerSource.trim().startsWith("[") ? relayerSource : readFileSync(relayerSource, "utf8");
  const relayer = await Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
  const rpcUrl = env("RPC_URL", "https://api.devnet.solana.com");
  return {
    botToken: env("BOT_TOKEN"),
    /** HTTPS URL the Mini App is served from (this server, behind TLS, or a tunnel). Telegram requires HTTPS. */
    publicUrl: env("PUBLIC_URL").replace(/\/$/, ""),
    port: Number(env("PORT", "8787")),
    rpcUrl,
    cluster: env("CLUSTER", rpcUrl.includes("devnet") ? "devnet" : rpcUrl.includes("mainnet") ? "mainnet-beta" : "custom"),
    relayer,
    /** Lamports each relayed send must pay back to the relayer (base fee + priority fee + margin). */
    feeLamports: lamports("RELAY_FEE_LAMPORTS", "20000"),
    /** Total priority fee the relayer attaches to each transaction (V1 config, not per CU). */
    priorityFeeLamports: lamports("PRIORITY_FEE_LAMPORTS", "5000"),
    /** SOL the wallet address must hold before the relayer fronts the vector account's rent. */
    activationMinDeposit: lamports("ACTIVATION_MIN_DEPOSIT_LAMPORTS", "10000000"),
    /** Most activations the relayer fronts per UTC day, across all users. */
    activationsPerDay: Number(env("ACTIVATIONS_PER_DAY", "50")),
    dataDir: env("DATA_DIR", "data"),
    /** Seconds between deposit checks for registered wallets. 0 turns notifications off. */
    watchSeconds: Number(env("WATCH_SECONDS", "30")),
    /** Allow the Mini App to be opened from other origins (split hosting, e.g. app on Vercel). */
    corsOrigin: process.env.CORS_ORIGIN ?? "",
  };
}
