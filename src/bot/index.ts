/**
 * Telegram wallet: bot + relayer + Mini App server, in one process.
 *
 *   cp .env.example .env   # fill it in
 *   npm run build:app
 *   npm run bot
 */
import { Connection } from "@solana/web3.js";

import { loadConfig } from "./config.js";
import { Store } from "./store.js";
import { Relayer } from "./relayer.js";
import { createBot } from "./bot.js";
import { startServer } from "./server.js";
import { assertProgramDeployed } from "../core/wallet.js";
import { formatAmount } from "../core/token.js";

const cfg = await loadConfig();
const connection = new Connection(cfg.rpcUrl, "confirmed");
await assertProgramDeployed(connection);

const store = new Store(cfg.dataDir);
let notify: (chatId: number, html: string) => Promise<void> = async () => {};
const relayer = new Relayer(cfg, connection, store, (chatId, html) => notify(chatId, html));
const tg = createBot(cfg, connection, store, relayer);
notify = tg.notify;

const balance = BigInt(await connection.getBalance(cfg.relayer.publicKey));
console.log(`Relayer ${cfg.relayer.publicKey.toBase58()} on ${cfg.cluster}: ${formatAmount(balance, 9)} SOL`);

startServer(cfg, relayer);
await tg.bot.api.setChatMenuButton({ menu_button: { type: "web_app", text: "Wallet", web_app: { url: cfg.publicUrl } } });
await tg.bot.api.setMyCommands([
  { command: "wallet", description: "Open the wallet" },
  { command: "balance", description: "Balances" },
  { command: "address", description: "Your receiving address" },
  { command: "security", description: "How your wallet is protected" },
]);
tg.watchDeposits();
tg.bot.start({ onStart: (me) => console.log(`Bot @${me.username} running`) });
