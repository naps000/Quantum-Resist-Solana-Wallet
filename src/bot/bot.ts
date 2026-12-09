/**
 * The Telegram bot: opens the Mini App, answers /balance and /address, and
 * tells users when SOL arrives. It holds no user keys: signing happens in the
 * Mini App, on the user's device.
 */
import { Bot, InlineKeyboard } from "grammy";
import { Connection, PublicKey } from "@solana/web3.js";

import { formatAmount } from "../core/token.js";
import { tokenHoldings } from "../core/wallet.js";
import type { BotConfig } from "./config.js";
import type { Store } from "./store.js";
import type { Relayer } from "./relayer.js";

const sol = (l: bigint) => `${formatAmount(l, 9)} SOL`;
const code = (s: string) => `<code>${s}</code>`;

const SECURITY = [
  "<b>What protects your wallet</b>",
  "• Your wallet is controlled by a <b>Falcon-512</b> key, a NIST-selected post-quantum signature. Your address is a program address (PDA) with no Ed25519 private key, so there is nothing for a quantum computer to crack.",
  "• The key is made on your device from a 24-word phrase and stored encrypted with your password in Telegram's cloud storage. The bot never sees it.",
  "• The bot only pays network fees (you pay it back inside each transaction) and cannot change what you sign.",
  "",
  "<b>What it does not protect</b>",
  "• Whoever you send to, and the apps you use, are still on Ed25519 until Solana's own post-quantum upgrade.",
  "• This is experimental and unaudited. Keep small amounts only.",
  "• Your phrase is not a Phantom/Solflare phrase. Never import it anywhere else.",
].join("\n");

export function createBot(cfg: BotConfig, connection: Connection, store: Store, relayer: Relayer) {
  const bot = new Bot(cfg.botToken);
  const open = () => new InlineKeyboard().webApp("Open wallet", cfg.publicUrl);

  bot.command("start", (ctx) =>
    ctx.reply(
      [
        "<b>Quantum-resistant Solana wallet</b>",
        "",
        "A wallet controlled by a Falcon-512 post-quantum key instead of Ed25519. Your key is created and kept on your device; this bot never sees it.",
        "",
        `Network: ${cfg.cluster}. Experimental and unaudited: small amounts only. /security explains the model.`,
      ].join("\n"),
      { parse_mode: "HTML", reply_markup: open() }
    )
  );
  bot.command("wallet", (ctx) => ctx.reply("Your wallet:", { reply_markup: open() }));
  bot.command("security", (ctx) => ctx.reply(SECURITY, { parse_mode: "HTML", link_preview_options: { is_disabled: true } }));

  bot.command("address", (ctx) => {
    const w = ctx.from && store.walletOfUser(ctx.from.id);
    if (!w) return ctx.reply("No wallet yet. Open the wallet to create one.", { reply_markup: open() });
    return ctx.reply(`Your address (receive SOL and tokens here):\n${code(w.address)}`, { parse_mode: "HTML" });
  });

  bot.command("balance", async (ctx) => {
    const w = ctx.from && store.walletOfUser(ctx.from.id);
    if (!w) return ctx.reply("No wallet yet. Open the wallet to create one.", { reply_markup: open() });
    const owner = new PublicKey(w.address);
    const lines = [`${code(w.address)}`, `SOL: <b>${sol(BigInt(await connection.getBalance(owner)))}</b>`];
    for (const h of await tokenHoldings(connection, owner)) lines.push(`${formatAmount(h.amount, h.decimals)} · ${code(h.mint.toBase58())}`);
    if (!w.activatedAt) lines.push("", "Not activated yet: open the wallet to activate it.");
    return ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  });

  bot.command("help", (ctx) =>
    ctx.reply("/wallet open the wallet\n/address your receiving address\n/balance balances\n/security how it is protected")
  );

  bot.catch((err) => console.error("bot error:", err.message));

  const notify = async (chatId: number, html: string) => {
    await bot.api.sendMessage(chatId, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  };

  /** Poll registered wallets and say when SOL arrives. */
  function watchDeposits() {
    if (!cfg.watchSeconds) return;
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        for (const { chatId, wallet } of store.watched()) {
          const now = BigInt(await connection.getBalance(new PublicKey(wallet.address)));
          const before = wallet.lastBalance === undefined ? undefined : BigInt(wallet.lastBalance);
          if (before !== now) store.update(wallet.vector, { lastBalance: now.toString() });
          if (before !== undefined && now > before) {
            await notify(chatId, `Received <b>${sol(now - before)}</b>. Balance: ${sol(now)}\n<a href="${relayer.explorer("address", wallet.address)}">View address</a>`).catch(() => {});
          }
        }
      } catch (err) {
        console.error("watcher:", (err as Error).message);
      } finally {
        busy = false;
      }
    }, cfg.watchSeconds * 1000);
  }

  return { bot, notify, watchDeposits };
}
