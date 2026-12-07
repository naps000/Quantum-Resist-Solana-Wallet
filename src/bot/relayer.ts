/**
 * The relayer: pays network fees for Falcon-signed transactions from the Mini
 * App, and gets paid back inside each one. It never sees a Falcon secret key
 * and cannot change what the user signed. See src/core/relay.ts for the rules.
 */
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

import { verifyAdvanceTransaction } from "../../vendor/vector/sdk/ts/src/verify.js";
import { FALCON512, PROGRAM_ID, createV1Transaction } from "../core/vector.js";
import { fromBase64 } from "../core/bytes.js";
import { buildInitialize, fetchVectorState, fingerprint, initRent, walletAddresses } from "../core/wallet.js";
import { RelayRejected, checkRelayInstructions } from "../core/relay.js";
import { WALLET_TX_LIMITS, sendAndConfirm } from "../core/send.js";
import { formatAmount } from "../core/token.js";
import type { BotConfig } from "./config.js";
import type { Store, WalletRecord } from "./store.js";

export class UserError extends Error {}

const BASE_FEE = 5_000n;
const sol = (l: bigint) => `${formatAmount(l, 9)} SOL`;

export class Relayer {
  private inFlight = new Set<string>();
  private rent?: bigint;

  constructor(
    private cfg: BotConfig,
    private connection: Connection,
    private store: Store,
    private notify: (chatId: number, html: string) => Promise<void> = async () => {}
  ) {}

  explorer(kind: "tx" | "address", id: string) {
    const c = this.cfg.cluster === "mainnet-beta" ? "" : `?cluster=${this.cfg.cluster}`;
    return `https://explorer.solana.com/${kind}/${id}${c}`;
  }

  private async initRent() {
    return (this.rent ??= await initRent(this.connection));
  }

  async publicConfig() {
    return {
      relayer: this.cfg.relayer.publicKey.toBase58(),
      programId: PROGRAM_ID.toBase58(),
      cluster: this.cfg.cluster,
      feeLamports: this.cfg.feeLamports.toString(),
      activationMinDeposit: this.cfg.activationMinDeposit.toString(),
      initRent: (await this.initRent()).toString(),
    };
  }

  me(userId: number) {
    const w = this.store.walletOfUser(userId);
    return w ? { registered: true, address: w.address, vector: w.vector, debt: w.debt, activated: Boolean(w.activatedAt) } : { registered: false };
  }

  register(userId: number, chatId: number, publicKeyB64: string) {
    const publicKey = fromBase64(publicKeyB64);
    if (publicKey.length !== FALCON512.identityLen || publicKey[0] !== 0x09) throw new UserError("Not a Falcon-512 public key");
    const { vector, address } = walletAddresses(publicKey);
    this.store.register(userId, chatId, { publicKey: publicKeyB64, vector: vector.toBase58(), address: address.toBase58() });
    return { address: address.toBase58(), vector: vector.toBase58(), fingerprint: fingerprint(publicKey).slice(0, 16) };
  }

  private wallet(userId: number): WalletRecord {
    const w = this.store.walletOfUser(userId);
    if (!w) throw new UserError("Open the wallet once so it can register your address");
    return w;
  }

  private lock<T>(vector: string, fn: () => Promise<T>): Promise<T> {
    if (this.inFlight.has(vector)) throw new UserError("A transaction for this wallet is already in flight; wait for it");
    this.inFlight.add(vector);
    return fn().finally(() => this.inFlight.delete(vector));
  }

  /**
   * Register the wallet's Falcon key with Vector, paid by the relayer. The
   * rent is recorded as the wallet's debt and repaid by its next relayed
   * transaction (the Mini App settles it right away).
   */
  async activate(userId: number): Promise<{ signature: string; debt: string }> {
    const w = this.wallet(userId);
    return this.lock(w.vector, async () => {
      const publicKey = fromBase64(w.publicKey);
      if (await fetchVectorState(this.connection, publicKey)) {
        this.store.update(w.vector, { activatedAt: w.activatedAt ?? Date.now() });
        return { signature: "", debt: w.debt };
      }
      if (w.activatedAt) throw new UserError("This wallet was already activated once");
      const balance = BigInt(await this.connection.getBalance(new PublicKey(w.address)));
      if (balance < this.cfg.activationMinDeposit) {
        throw new UserError(`Deposit at least ${sol(this.cfg.activationMinDeposit)} to your address first (it holds ${sol(balance)})`);
      }
      const refused = this.store.takeActivation(userId, this.cfg.activationsPerDay);
      if (refused) throw new UserError(refused);
      const tx = createV1Transaction({
        feePayer: this.cfg.relayer.publicKey,
        instructions: buildInitialize(this.cfg.relayer.publicKey, publicKey),
        recentBlockhash: (await this.connection.getLatestBlockhash("confirmed")).blockhash,
        limits: { ...WALLET_TX_LIMITS, priorityFeeLamports: this.cfg.priorityFeeLamports },
      });
      await tx.sign([this.cfg.relayer]);
      const signature = await sendAndConfirm(this.connection, tx);
      const debt = BigInt(w.debt) + (await this.initRent()) + BASE_FEE + this.cfg.priorityFeeLamports;
      this.store.update(w.vector, { activatedAt: Date.now(), debt: debt.toString() });
      return { signature, debt: debt.toString() };
    });
  }

  /** Check, simulate, pay for and send a Falcon-signed transaction from the Mini App. */
  async relay(userId: number, txBase64: string, chatId?: number): Promise<{ signature: string; summary: string[] }> {
    if (txBase64.length > 8_000) throw new RelayRejected("Transaction too large");
    const w = this.wallet(userId);
    return this.lock(w.vector, async () => {
      const publicKey = fromBase64(w.publicKey);
      const relayer = this.cfg.relayer;

      let decoded: TransactionMessage;
      try {
        const tx = VersionedTransaction.deserialize(fromBase64(txBase64));
        if (tx.message.version !== 1) throw new Error("not V1");
        decoded = TransactionMessage.decompile(tx.message);
      } catch {
        throw new RelayRejected("Not a readable V1 transaction");
      }
      const debt = BigInt(w.debt);
      const check = checkRelayInstructions(decoded.instructions, decoded.payerKey, publicKey, {
        relayer: relayer.publicKey,
        minReimbursement: this.cfg.feeLamports + debt,
      });

      // The Falcon signature must verify against the nonce on chain right now.
      const state = await fetchVectorState(this.connection, publicKey);
      if (!state) throw new UserError("Wallet is not activated yet");
      const slot = BigInt(await this.connection.getSlot("confirmed"));
      const verified = verifyAdvanceTransaction({
        transaction: decoded.instructions,
        feePayer: relayer.publicKey,
        vectors: [{ scheme: FALCON512, identity: publicKey, nonce: state.nonce }],
        slot,
      });
      if (!verified.ok) throw new RelayRejected(`Falcon signature does not verify (${verified.signers[0]?.error?.message ?? "stale nonce or expired"})`);

      // Rebuild with the relayer's own blockhash and limits: neither is covered by the Falcon signature.
      const tx = createV1Transaction({
        feePayer: relayer.publicKey,
        instructions: decoded.instructions,
        recentBlockhash: (await this.connection.getLatestBlockhash("confirmed")).blockhash,
        limits: { ...WALLET_TX_LIMITS, priorityFeeLamports: this.cfg.priorityFeeLamports },
      });
      await tx.sign([relayer]);

      const before = BigInt(await this.connection.getBalance(relayer.publicKey, "confirmed"));
      const sim = await this.connection.simulateTransaction(tx, {
        sigVerify: true,
        commitment: "confirmed",
        accounts: { encoding: "base64", addresses: [relayer.publicKey.toBase58()] },
      });
      if (sim.value.err) {
        const logs = (sim.value.logs ?? []).slice(-6).join(" | ");
        throw new UserError(`Simulation failed: ${JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))} ${logs}`);
      }
      const after = sim.value.accounts?.[0]?.lamports;
      if (after === undefined || BigInt(after) < before) throw new RelayRejected("This transaction would cost the relayer money");

      const signature = await sendAndConfirm(this.connection, tx);
      if (debt > 0n) this.store.update(w.vector, { debt: "0" });
      if (chatId) {
        await this.notify(chatId, `Sent from your quantum-resistant wallet.\n<a href="${this.explorer("tx", signature)}">View transaction</a>`).catch(() => {});
      }
      return { signature, summary: check.summary };
    });
  }
}
