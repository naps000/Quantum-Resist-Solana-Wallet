import { test } from "node:test";
import assert from "node:assert/strict";

import { signInitData, verifyInitData } from "../src/bot/telegram-auth.js";

const TOKEN = "123456:TEST-token";
const fields = () => ({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: "q1", user: JSON.stringify({ id: 42, first_name: "Naps" }) });

test("Telegram initData: valid, tampered, wrong bot, stale", () => {
  assert.equal(verifyInitData(signInitData(fields(), TOKEN), TOKEN).id, 42);
  const tampered = signInitData(fields(), TOKEN).replace("%22id%22%3A42", "%22id%22%3A43");
  assert.throws(() => verifyInitData(tampered, TOKEN), /invalid/);
  assert.throws(() => verifyInitData(signInitData(fields(), TOKEN), "999:other"), /invalid/);
  const old = { ...fields(), auth_date: String(Math.floor(Date.now() / 1000) - 3 * 86400) };
  assert.throws(() => verifyInitData(signInitData(old, TOKEN), TOKEN), /too old/);
});

// ── Relayer end to end against a stub RPC ───────────────────────────────
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";

import { Relayer } from "../src/bot/relayer.js";
import { Store } from "../src/bot/store.js";
import { FALCON512, PROGRAM_ID, createV1Transaction, falcon512Keygen, vectorAccountLen } from "../src/core/vector.js";
import { authorize, solTransfer } from "../src/core/wallet.js";
import { toBase64 } from "../src/core/bytes.js";

test("relayer: activates once, then relays a Falcon-signed send that repays the debt", async () => {
  const kp = falcon512Keygen(new Uint8Array(48).fill(3));
  const relayerKey = await Keypair.generate();
  const nonce = new Uint8Array(32).fill(9);
  let initialized = false;
  let relayerLamports = 1_000_000_000n;
  const sent: unknown[] = [];
  const stub = {
    getAccountInfo: async () => {
      if (!initialized) return null;
      const data = new Uint8Array(vectorAccountLen(FALCON512));
      data.set(nonce);
      return { owner: PROGRAM_ID, data, lamports: 8_546_880, executable: false };
    },
    getBalance: async (a: PublicKey) => (a.equals(relayerKey.publicKey) ? relayerLamports : 50_000_000n),
    getSlot: async () => 1000,
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 10n }),
    getMinimumBalanceForRentExemption: async () => 8_546_880,
    simulateTransaction: async () => ({ value: { err: null, logs: [], accounts: [{ lamports: relayerLamports + 1n }] } }),
    sendTransaction: async (tx: unknown) => {
      sent.push(tx);
      if (sent.length === 1) initialized = true;
      return `sig${sent.length}`;
    },
    confirmTransaction: async () => ({ value: { err: null } }),
  };
  const cfg = {
    botToken: TOKEN, publicUrl: "https://x", port: 0, rpcUrl: "", cluster: "devnet", relayer: relayerKey,
    feeLamports: 20_000n, priorityFeeLamports: 5_000n, activationMinDeposit: 10_000_000n, activationsPerDay: 5,
    dataDir: mkdtempSync(join(tmpdir(), "qrw-")), watchSeconds: 0, corsOrigin: "",
  };
  const store = new Store(cfg.dataDir);
  const relayer = new Relayer(cfg, stub as any, store);
  relayer.register(42, 42, toBase64(kp.publicKey));

  const { debt } = await relayer.activate(42);
  assert.equal(BigInt(debt), 8_546_880n + 5_000n + 5_000n);
  await assert.rejects(relayer.activate(43), /Open the wallet/);

  const build = (repay: bigint) => {
    const { instructions } = authorize({
      keypair: kp, nonce, feePayer: relayerKey.publicKey, validUntil: 1100n,
      actions: [solTransfer(kp.publicKey, new PublicKey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"), 1_000n), solTransfer(kp.publicKey, relayerKey.publicKey, repay)],
    });
    return toBase64(createV1Transaction({ feePayer: relayerKey.publicKey, instructions, recentBlockhash: "11111111111111111111111111111111" }).serialize());
  };
  await assert.rejects(relayer.relay(42, build(20_000n)), /below the required/); // ignores the debt
  const { signature, summary } = await relayer.relay(42, build(20_000n + BigInt(debt)));
  assert.equal(signature, "sig2");
  assert.equal(summary.length, 2);
  assert.equal(store.walletOfUser(42)!.debt, "0");
  // The chain's nonce moved on: an authorization signed over the old one is refused before simulation.
  const stale = build(20_000n);
  nonce.fill(1);
  await assert.rejects(relayer.relay(42, stale), /does not verify/);
});
