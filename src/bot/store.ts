/**
 * A small JSON-file store: which wallet each Telegram user registered, and
 * what each wallet owes the relayer for its activation. Fine for a community
 * bot; swap for a database before you have thousands of users.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type WalletRecord = {
  /** Base64 Falcon-512 public key (897 bytes). */
  publicKey: string;
  address: string;
  vector: string;
  /** Lamports the relayer fronted (activation rent + fee), repaid by the next relayed send. */
  debt: string;
  activatedAt?: number;
  /** Last SOL balance seen by the deposit watcher. */
  lastBalance?: string;
};

type Data = {
  users: Record<string, { wallet: string; chatId: number }>; // telegram user id -> vector address
  wallets: Record<string, WalletRecord>; // vector address -> record
  activations: Record<string, number>; // YYYY-MM-DD -> count
  activatedUsers?: Record<string, number>; // telegram user id -> time the relayer fronted an activation
};

export class Store {
  private data: Data = { users: {}, wallets: {}, activations: {} };
  private readonly path: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, "store.json");
    if (existsSync(this.path)) this.data = JSON.parse(readFileSync(this.path, "utf8"));
  }

  private save() {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  walletOfUser(userId: number): WalletRecord | undefined {
    const u = this.data.users[String(userId)];
    return u ? this.data.wallets[u.wallet] : undefined;
  }

  register(userId: number, chatId: number, rec: Omit<WalletRecord, "debt">) {
    const existing = this.data.wallets[rec.vector];
    this.data.wallets[rec.vector] = { ...rec, debt: existing?.debt ?? "0", activatedAt: existing?.activatedAt, lastBalance: existing?.lastBalance };
    this.data.users[String(userId)] = { wallet: rec.vector, chatId };
    this.save();
  }

  update(vector: string, patch: Partial<WalletRecord>) {
    const w = this.data.wallets[vector];
    if (!w) throw new Error("Unknown wallet");
    Object.assign(w, patch);
    this.save();
  }

  /**
   * Count a relayer-fronted activation: at most `cap` per UTC day, and one per
   * Telegram user ever. Returns the reason it is refused, or null.
   */
  takeActivation(userId: number, cap: number): string | null {
    const users = (this.data.activatedUsers ??= {});
    if (users[String(userId)]) return "The bot already fronted an activation for your Telegram account; activate this wallet with the qrw CLI";
    const day = new Date().toISOString().slice(0, 10);
    const n = this.data.activations[day] ?? 0;
    if (n >= cap) return "Daily activation limit reached; try again tomorrow";
    this.data.activations = { [day]: n + 1 };
    users[String(userId)] = Date.now();
    this.save();
    return null;
  }

  *watched(): Generator<{ userId: number; chatId: number; wallet: WalletRecord }> {
    for (const [userId, u] of Object.entries(this.data.users)) {
      const wallet = this.data.wallets[u.wallet];
      if (wallet) yield { userId: Number(userId), chatId: u.chatId, wallet };
    }
  }
}
