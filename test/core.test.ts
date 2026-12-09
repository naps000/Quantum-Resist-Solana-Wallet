/**
 * Offline tests: no validator, no network. Key derivation, the keystore, that
 * a send is signed exactly as Vector will verify it (with the SDK's own
 * offline verifier), and that the relayer refuses every transaction that
 * could cost it money.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

import { verifyAdvanceTransaction } from "../vendor/vector/sdk/ts/src/verify.js";
import { FALCON512, PROGRAM_ID, createMultiPassthroughInstruction, createV1Transaction, falcon512Keygen, findSystemPda, findVectorPda } from "../src/core/vector.js";
import { entropyMnemonic, isValidMnemonic, keypairFromMnemonic, mnemonicEntropy, newMnemonic } from "../src/core/mnemonic.js";
import { decryptKeystore, encryptKeystore, WrongPasswordError } from "../src/core/keystore.js";
import { authorize, fingerprint, solTransfer, tokenTransfer, vectorSweep, walletAddresses } from "../src/core/wallet.js";
import { RelayRejected, checkRelayInstructions, decodePassthrough } from "../src/core/relay.js";
import { TOKEN_2022_PROGRAM_ID, type MintInfo } from "../src/core/token.js";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const KP = keypairFromMnemonic(PHRASE);
const NONCE = new Uint8Array(32).fill(7);
const SLOT = 1_000n;
const relayer = await Keypair.generate();
const recipient = new PublicKey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
const MINT: MintInfo = { mint: new PublicKey("So11111111111111111111111111111111111111112"), tokenProgram: TOKEN_2022_PROGRAM_ID, decimals: 6 };

test("program ID is pinned from vector.config.json", () => {
  const { programId } = JSON.parse(readFileSync(new URL("../vector.config.json", import.meta.url), "utf8"));
  assert.equal(PROGRAM_ID.toBase58(), programId);
});

test("phrase -> Falcon key is deterministic (test vector; fails if @noble/post-quantum changes keygen)", () => {
  assert.equal(fingerprint(KP.publicKey), "34c138e6d75c65c601653beca03c6872434d085882c6e8a49f71d322b9f46ab9");
  assert.equal(KP.publicKey.length, 897);
  assert.equal(KP.publicKey[0], 0x09);
});

test("phrases round-trip through entropy and are validated", () => {
  const p = newMnemonic();
  assert.equal(p.split(" ").length, 24);
  assert.ok(isValidMnemonic(p));
  assert.equal(entropyMnemonic(mnemonicEntropy(p)), p);
  assert.ok(!isValidMnemonic(PHRASE.replace(/art$/, "zoo")));
  assert.ok(!isValidMnemonic("abandon ".repeat(11) + "about")); // valid 12-word BIP-39, but we require 24
});

test("addresses: vector PDA under Vector, wallet address is its system PDA", () => {
  const { vector, address } = walletAddresses(KP.publicKey);
  assert.ok(vector.equals(findVectorPda(FALCON512, KP.publicKey)[0]));
  assert.ok(address.equals(findSystemPda(vector)[0]));
  assert.ok(!PublicKey.isOnCurve(vector.toBytes()) && !PublicKey.isOnCurve(address.toBytes()), "neither address has an Ed25519 private key");
});

test("keystore: round-trip, wrong password, tampered address", async () => {
  const pub = { ...{ address: walletAddresses(KP.publicKey).address.toBase58(), vector: walletAddresses(KP.publicKey).vector.toBase58() }, fingerprint: fingerprint(KP.publicKey).slice(0, 16) };
  const ks = await encryptKeystore(mnemonicEntropy(PHRASE), "correct horse", pub, { N: 2 ** 14 });
  assert.ok(JSON.stringify(ks).length < 4096, "fits one Telegram CloudStorage value");
  assert.equal(entropyMnemonic(await decryptKeystore(ks, "correct horse")), PHRASE);
  await assert.rejects(decryptKeystore(ks, "wrong horse!"), WrongPasswordError);
  await assert.rejects(decryptKeystore({ ...ks, address: recipient.toBase58() }, "correct horse"), WrongPasswordError);
  await assert.rejects(encryptKeystore(mnemonicEntropy(PHRASE), "short", pub), /at least/);
});

function signed(actions: TransactionInstruction[], feePayer = relayer.publicKey, asVector = false) {
  return authorize({ keypair: KP, nonce: NONCE, feePayer, validUntil: SLOT + 150n, actions, asVector }).instructions;
}

/** What the bot does: deserialize the client's tx, decompile it, then check. */
function roundTrip(instructions: TransactionInstruction[], feePayer = relayer.publicKey) {
  const tx = createV1Transaction({ feePayer, instructions, recentBlockhash: "11111111111111111111111111111111" });
  const back = VersionedTransaction.deserialize(tx.serialize());
  return TransactionMessage.decompile(back.message);
}

const fee = (lamports = 20_000n) => solTransfer(KP.publicKey, relayer.publicKey, lamports);
const policy = { relayer: relayer.publicKey, minReimbursement: 20_000n };

test("a SOL send verifies offline exactly as Vector will check it", () => {
  const ixs = signed([solTransfer(KP.publicKey, recipient, 5_000_000n), fee()]);
  const { instructions, payerKey } = roundTrip(ixs);
  const v = verifyAdvanceTransaction({ transaction: instructions, feePayer: payerKey, vectors: [{ scheme: FALCON512, identity: KP.publicKey, nonce: NONCE }], slot: SLOT });
  assert.ok(v.ok, String(v.signers[0]?.error));
});

test("changing anything breaks the signature (recipient, amount, fee payer, nonce)", async () => {
  const ixs = signed([solTransfer(KP.publicKey, recipient, 5_000_000n), fee()]);
  const verify = (instructions: TransactionInstruction[], feePayer = relayer.publicKey, nonce = NONCE) =>
    verifyAdvanceTransaction({ transaction: instructions, feePayer, vectors: [{ scheme: FALCON512, identity: KP.publicKey, nonce }], slot: SLOT }).ok;
  const redirected = createMultiPassthroughInstruction([{ scheme: FALCON512, identity: KP.publicKey, system: true }], [solTransfer(KP.publicKey, relayer.publicKey, 5_000_000n), fee()]);
  assert.equal(verify([ixs[0], redirected]), false);
  assert.equal(verify(ixs, (await Keypair.generate()).publicKey), false);
  assert.equal(verify(ixs, relayer.publicKey, new Uint8Array(32)), false);
  assert.equal(verify(ixs), true);
});

test("relay policy accepts a SOL send, a token send and a sweep, each with the fee", async () => {
  for (const [actions, asVector] of [
    [[solTransfer(KP.publicKey, recipient, 1n), fee()], false],
    [[...(await tokenTransfer(KP.publicKey, MINT, recipient, 10n)), fee()], false],
    [[vectorSweep(KP.publicKey, 1_000n), fee()], true],
  ] as const) {
    const { instructions, payerKey } = roundTrip(signed([...actions], relayer.publicKey, asVector));
    const r = checkRelayInstructions(instructions, payerKey, KP.publicKey, policy);
    assert.equal(r.reimbursement, 20_000n);
  }
});

test("passthrough decodes back to the signed actions", () => {
  const actions = [solTransfer(KP.publicKey, recipient, 42n), fee()];
  const { signers, actions: back } = decodePassthrough(signed(actions)[1]);
  assert.equal(signers.length, 1);
  assert.equal(signers[0].system, true);
  assert.deepEqual(back.map((a) => a.data), actions.map((a) => a.data));
});

test("relay policy refuses attacks on the relayer", async () => {
  const reject = (instructions: TransactionInstruction[], re: RegExp, feePayer = relayer.publicKey) => {
    const dec = roundTrip(instructions, feePayer);
    assert.throws(() => checkRelayInstructions(dec.instructions, dec.payerKey, KP.publicKey, policy), (e: Error) => e instanceof RelayRejected && re.test(e.message));
  };
  // No reimbursement, or too little.
  reject(signed([solTransfer(KP.publicKey, recipient, 1n)]), /below the required/);
  reject(signed([solTransfer(KP.publicKey, recipient, 1n), fee(19_999n)]), /below the required/);
  // Drain: a transfer *from* the relayer inside the passthrough.
  reject(signed([SystemProgram.transfer({ fromPubkey: relayer.publicKey, toPubkey: recipient, lamports: 1_000_000_000n }), fee()]), /from the wallet address/);
  // Make the relayer pay a token account's rent.
  const [ata, xfer] = [new TransactionInstruction({ programId: new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), keys: [relayer.publicKey, recipient, recipient, MINT.mint, SystemProgram.programId, TOKEN_2022_PROGRAM_ID].map((pubkey, i) => ({ pubkey, isSigner: i === 0, isWritable: i < 2 })), data: Uint8Array.of(1) }), fee()];
  reject(signed([ata, xfer]), /Relayer may not pay/);
  // Unknown program.
  reject(signed([new TransactionInstruction({ programId: (await Keypair.generate()).publicKey, keys: [], data: new Uint8Array() }), fee()]), /not relayed/);
  // A top-level instruction added next to [Advance, Passthrough].
  reject([...signed([fee()]), SystemProgram.transfer({ fromPubkey: relayer.publicKey, toPubkey: recipient, lamports: 1n })], /exactly/);
  // Someone else's fee payer.
  const other = (await Keypair.generate()).publicKey;
  reject(authorize({ keypair: KP, nonce: NONCE, feePayer: other, validUntil: SLOT, actions: [fee()] }).instructions, /not this relayer/, other);
});

test("relay policy refuses an advance for a different wallet than the registered key", () => {
  const other = falcon512Keygen(new Uint8Array(48).fill(1));
  const ixs = authorize({ keypair: other, nonce: NONCE, feePayer: relayer.publicKey, validUntil: SLOT, actions: [solTransfer(other.publicKey, relayer.publicKey, 20_000n)] }).instructions;
  const dec = roundTrip(ixs);
  assert.throws(() => checkRelayInstructions(dec.instructions, dec.payerKey, KP.publicKey, policy), /only this wallet/);
});
