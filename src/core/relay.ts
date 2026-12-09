/**
 * What a relayer (the Telegram bot's fee payer) agrees to pay for.
 *
 * The relayer signs a transaction as its fee payer, and a fee payer is a
 * signer of every instruction that lists it. So the one thing a relayer must
 * never do is pay for a transaction that names the relayer anywhere it could
 * act as an authority: a passthrough could otherwise smuggle in
 * `SystemProgram.transfer({ from: relayer, to: attacker })`.
 *
 * The rule here is strict and positive: the transaction is exactly
 * [Advance, Passthrough] of one Falcon vector, every action is on an allowlist,
 * and the relayer's address appears only as the *recipient* of System
 * transfers from the user's own wallet address (the fee reimbursement), which
 * must add up to at least what the relayer asks for. The bot then also
 * simulates and checks the relayer's balance did not go down.
 *
 * Limits and blockhash are not covered by the Falcon signature, so the bot
 * rebuilds the transaction with its own; client-chosen priority fees are
 * ignored by construction.
 */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

import {
  ADVANCE_DISCRIMINATOR,
  FALCON512,
  PASSTHROUGH_DISCRIMINATOR,
  PROGRAM_ID,
  WITHDRAW_DISCRIMINATOR,
  findSystemPda,
  findVectorPda,
} from "./vector.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "./token.js";

const SYSVAR_INSTRUCTIONS = new PublicKey("Sysvar1nstructions1111111111111111111111111");
const SYSTEM_TRANSFER = 2;
const TOKEN_TRANSFER_CHECKED = 12;
const TOKEN_CLOSE_ACCOUNT = 9;
const ATA_CREATE = 0;
const ATA_CREATE_IDEMPOTENT = 1;

export class RelayRejected extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RelayRejected";
  }
}

export type DecodedPassthrough = {
  signers: { vector: PublicKey; system: boolean }[];
  actions: TransactionInstruction[];
};

/**
 * Decode a Passthrough back into its signers and actions.
 * Accounts: [instructions_sysvar, vector_1..n, {program, accounts...}...].
 * Data: [1, n, system_1..n, num_ixs, {num_accounts u8, data_len u16 LE, data}...].
 */
export function decodePassthrough(ix: TransactionInstruction): DecodedPassthrough {
  const d = ix.data;
  const keys = ix.keys.map((k) => k.pubkey);
  const fail = (why: string): never => {
    throw new RelayRejected(`Malformed passthrough: ${why}`);
  };
  if (!ix.programId.equals(PROGRAM_ID) || d[0] !== PASSTHROUGH_DISCRIMINATOR) fail("not a Vector passthrough");
  if (!keys[0]?.equals(SYSVAR_INSTRUCTIONS)) fail("first account is not the instructions sysvar");
  const n = d[1] ?? fail("no signer count");
  let off = 2;
  const signers: DecodedPassthrough["signers"] = [];
  for (let i = 0; i < n; i++) {
    const flag = d[off++];
    if (flag !== 0 && flag !== 1) fail("bad system flag");
    signers.push({ vector: keys[1 + i] ?? fail("missing signer account"), system: flag === 1 });
  }
  const numIxs = d[off++] ?? fail("no instruction count");
  let k = 1 + n;
  const actions: TransactionInstruction[] = [];
  for (let i = 0; i < numIxs; i++) {
    if (off + 3 > d.length) fail("data ends early");
    const numAccounts = d[off];
    const len = d[off + 1] | (d[off + 2] << 8);
    off += 3;
    if (off + len > d.length) fail("instruction data ends early");
    const data = d.slice(off, off + len);
    off += len;
    const programId = keys[k++] ?? fail("missing program account");
    if (k + numAccounts > keys.length) fail("missing instruction accounts");
    const metas = ix.keys.slice(k, k + numAccounts);
    k += numAccounts;
    actions.push(new TransactionInstruction({ programId, keys: metas, data }));
  }
  if (off !== d.length) fail("trailing data");
  if (k !== keys.length) fail("trailing accounts");
  return { signers, actions };
}

export type RelayPolicy = {
  relayer: PublicKey;
  /** Lamports the wallet must transfer to the relayer in this transaction (fee + any activation debt). */
  minReimbursement: bigint;
};

export type RelayCheck = {
  vector: PublicKey;
  wallet: PublicKey;
  reimbursement: bigint;
  /** Human-readable summary of each action, for logs and the bot's receipt. */
  summary: string[];
};

const u64 = (data: Uint8Array, off: number) => new DataView(data.buffer, data.byteOffset).getBigUint64(off, true);
const u32 = (data: Uint8Array, off: number) => new DataView(data.buffer, data.byteOffset).getUint32(off, true);

/**
 * Check the instructions (decompiled from the client's transaction) against
 * the policy. `publicKey` is the Falcon key the bot registered for this user:
 * the advance must be for that wallet and no other.
 */
export function checkRelayInstructions(
  instructions: TransactionInstruction[],
  feePayer: PublicKey,
  publicKey: Uint8Array,
  policy: RelayPolicy
): RelayCheck {
  const { relayer } = policy;
  if (!feePayer.equals(relayer)) throw new RelayRejected("Fee payer is not this relayer");
  if (instructions.length !== 2) throw new RelayRejected("Expected exactly [Advance, Passthrough]");
  const [advance, passthrough] = instructions;

  const vector = findVectorPda(FALCON512, publicKey)[0];
  const wallet = findSystemPda(vector)[0];

  if (!advance.programId.equals(PROGRAM_ID) || advance.data[0] !== ADVANCE_DISCRIMINATOR) {
    throw new RelayRejected("First instruction is not a Vector advance");
  }
  if (advance.keys.length !== 2 || !advance.keys[0].pubkey.equals(vector) || !advance.keys[1].pubkey.equals(SYSVAR_INSTRUCTIONS)) {
    throw new RelayRejected("Advance must list only this wallet's vector account");
  }
  if (advance.data.length !== 1 + 8 + FALCON512.signatureLen) throw new RelayRejected("Advance is not one Falcon-512 signature");

  const { signers, actions } = decodePassthrough(passthrough);
  if (signers.length === 0 || signers.some((s) => !s.vector.equals(vector))) {
    throw new RelayRejected("Passthrough signs for an account other than this wallet");
  }
  const signerAddresses = signers.map((s) => (s.system ? wallet : vector));
  if (actions.length === 0 || actions.length > 8) throw new RelayRejected("1 to 8 actions per transaction");

  let reimbursement = 0n;
  const summary: string[] = [];
  const relayerAt = (ix: TransactionInstruction) => ix.keys.map((k, i) => (k.pubkey.equals(relayer) ? i : -1)).filter((i) => i >= 0);

  for (const ix of actions) {
    const p = ix.programId;
    const where = relayerAt(ix);
    if (p.equals(SystemProgram.programId)) {
      if (ix.data.length !== 12 || u32(ix.data, 0) !== SYSTEM_TRANSFER || ix.keys.length !== 2) {
        throw new RelayRejected("Only System transfers are relayed");
      }
      const [from, to] = ix.keys.map((k) => k.pubkey);
      if (!from.equals(wallet)) throw new RelayRejected("System transfer must come from the wallet address");
      const lamports = u64(ix.data, 4);
      if (to.equals(relayer)) {
        reimbursement += lamports;
        summary.push(`fee ${lamports} lamports`);
        continue;
      }
      if (where.length) throw new RelayRejected("Relayer may only receive the fee");
      summary.push(`send ${lamports} lamports to ${to.toBase58()}`);
    } else if (p.equals(TOKEN_PROGRAM_ID) || p.equals(TOKEN_2022_PROGRAM_ID)) {
      if (where.length) throw new RelayRejected("Relayer may not appear in a token instruction");
      const op = ix.data[0];
      if (op === TOKEN_TRANSFER_CHECKED && ix.data.length === 10 && ix.keys.length === 4) {
        if (!ix.keys[3].pubkey.equals(wallet)) throw new RelayRejected("Token transfer authority must be the wallet address");
        summary.push(`send ${u64(ix.data, 1)} base units of ${ix.keys[1].pubkey.toBase58()}`);
      } else if (op === TOKEN_CLOSE_ACCOUNT && ix.data.length === 1 && ix.keys.length === 3) {
        if (!ix.keys[2].pubkey.equals(wallet) || !ix.keys[1].pubkey.equals(wallet)) {
          throw new RelayRejected("Closed token account rent must return to the wallet address");
        }
        summary.push(`close token account ${ix.keys[0].pubkey.toBase58()}`);
      } else {
        throw new RelayRejected("Only TransferChecked and CloseAccount token instructions are relayed");
      }
    } else if (p.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (where.length) throw new RelayRejected("Relayer may not pay for token accounts");
      const op = ix.data.length === 0 ? ATA_CREATE : ix.data[0];
      if ((op !== ATA_CREATE && op !== ATA_CREATE_IDEMPOTENT) || ix.keys.length !== 6) {
        throw new RelayRejected("Only associated token account creation is relayed");
      }
      if (!ix.keys[0].pubkey.equals(wallet)) throw new RelayRejected("Token account rent must be paid by the wallet address");
      summary.push(`create token account for ${ix.keys[2].pubkey.toBase58()}`);
    } else if (p.equals(PROGRAM_ID)) {
      if (where.length) throw new RelayRejected("Relayer may not appear in a Vector withdraw");
      if (ix.data[0] !== WITHDRAW_DISCRIMINATOR || ix.data.length !== 9 || ix.keys.length !== 2) {
        throw new RelayRejected("Only Vector withdraw is relayed");
      }
      if (!ix.keys[0].pubkey.equals(vector) || !ix.keys[1].pubkey.equals(wallet)) {
        throw new RelayRejected("Vector withdraw must go from this vector to its own wallet address");
      }
      summary.push(`sweep ${u64(ix.data, 1)} lamports from the vector account`);
    } else {
      throw new RelayRejected(`Program ${p.toBase58()} is not relayed (use your own fee wallet for that)`);
    }
    // No action may name the relayer as a signer, whatever program it is.
    for (const i of where) if (ix.keys[i].isSigner) throw new RelayRejected("Relayer may not sign an action");
  }

  // Belt and braces: the relayer may not be a signer address of the passthrough.
  if (signerAddresses.some((a) => a.equals(relayer))) throw new RelayRejected("Relayer cannot be a wallet");
  if (reimbursement < policy.minReimbursement) {
    throw new RelayRejected(`Fee reimbursement ${reimbursement} lamports is below the required ${policy.minReimbursement}`);
  }
  return { vector, wallet, reimbursement, summary };
}
