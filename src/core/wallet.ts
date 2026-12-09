/**
 * The quantum-resistant wallet.
 *
 * One Falcon-512 key controls two addresses, both PDAs of the Vector program
 * (so neither has an Ed25519 private key a quantum computer could recover):
 *
 *   vector account  ["vector", 4, sha256(falcon pubkey)]   owned by Vector; holds the
 *                   Falcon key and the nonce. Not where funds live.
 *   wallet address  [vector account]                        owned by the System program,
 *                   so it behaves like a normal wallet: it receives SOL, owns token
 *                   accounts, and can be the `from` of a System transfer. This is the
 *                   address users share.
 *
 * Spending is one transaction, [Advance, Passthrough]:
 *   Advance      carries a Falcon-512 signature over the whole transaction, the fee
 *                payer, the vector's current nonce and an expiry slot
 *   Passthrough  runs the signed actions with the wallet address (and, for a sweep,
 *                the vector account) as signer
 *
 * Whoever pays the fee (your own Ed25519 fee wallet, or the Telegram relayer)
 * cannot change a byte of it: any change breaks the Falcon signature.
 */
import { Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2";

import {
  FALCON512,
  PROGRAM_ID,
  advanceVectorDigest,
  createInitializeFalcon512,
  createMultiPassthroughInstruction,
  createWithdrawSubinstruction,
  deserializeVectorAccount,
  findSystemPda,
  findVectorPda,
  signAdvanceInstructionFalcon512,
  vectorAccountLen,
  type Falcon512Keypair,
  type PassthroughSigner,
  type VectorAccount,
} from "./vector.js";
import { toHex } from "./bytes.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotent,
  createTransferCheckedInstruction,
  findAssociatedTokenAddress,
  type MintInfo,
} from "./token.js";

/** Slots a signature stays valid: about a minute. Long enough to relay, short enough that a stale one dies. */
export const DEFAULT_VALID_SLOTS = 150;

export type WalletAddresses = { vector: PublicKey; address: PublicKey };

export function vectorAddress(publicKey: Uint8Array): PublicKey {
  return findVectorPda(FALCON512, publicKey)[0];
}

export function walletAddresses(publicKey: Uint8Array): WalletAddresses {
  const vector = vectorAddress(publicKey);
  return { vector, address: findSystemPda(vector)[0] };
}

/** sha256(Falcon public key), hex. The first 16 chars are a fingerprint people can compare. */
export function fingerprint(publicKey: Uint8Array): string {
  return toHex(sha256(publicKey));
}

/** Read the vector account, or null if it is not initialized yet. */
export async function fetchVectorState(connection: Connection, publicKey: Uint8Array): Promise<VectorAccount | null> {
  const vector = vectorAddress(publicKey);
  const info = await connection.getAccountInfo(vector);
  if (!info) return null;
  if (!info.owner.equals(PROGRAM_ID)) throw new Error(`${vector.toBase58()} is not owned by the Vector program`);
  const data = Uint8Array.from(info.data);
  if (data.length < vectorAccountLen(FALCON512)) return null; // funded but not initialized
  return deserializeVectorAccount(data);
}

export async function assertProgramDeployed(connection: Connection): Promise<void> {
  const info = await connection.getAccountInfo(PROGRAM_ID);
  if (!info || !info.executable) {
    throw new Error(`The Vector program ${PROGRAM_ID.toBase58()} is not deployed on this cluster`);
  }
}

/** Lamports the vector account needs for rent (1,100 bytes). Whoever initializes pays it, once. */
export function initRent(connection: Connection): Promise<bigint> {
  return connection.getMinimumBalanceForRentExemption(vectorAccountLen(FALCON512)).then(BigInt);
}

/** Register the Falcon key with Vector. Anyone can pay; no Falcon signature is needed. */
export function buildInitialize(feePayer: PublicKey, publicKey: Uint8Array): TransactionInstruction[] {
  return [createInitializeFalcon512(feePayer, publicKey)];
}

// ── Actions (they run inside the Passthrough) ───────────────────────────

/** Send SOL from the wallet address. */
export function solTransfer(publicKey: Uint8Array, to: PublicKey, lamports: bigint): TransactionInstruction {
  return SystemProgram.transfer({ fromPubkey: walletAddresses(publicKey).address, toPubkey: to, lamports });
}

/**
 * Send SPL / Token-2022 tokens from the wallet address's token account to
 * `to`'s associated token account, creating it if needed. The wallet address
 * pays that rent itself, so a relayer never does.
 */
export async function tokenTransfer(publicKey: Uint8Array, mint: MintInfo, to: PublicKey, amount: bigint): Promise<TransactionInstruction[]> {
  const { address } = walletAddresses(publicKey);
  const source = await findAssociatedTokenAddress(address, mint.mint, mint.tokenProgram);
  const destination = await findAssociatedTokenAddress(to, mint.mint, mint.tokenProgram);
  return [
    createAssociatedTokenAccountIdempotent(address, destination, to, mint.mint, mint.tokenProgram),
    createTransferCheckedInstruction(source, mint.mint, destination, address, amount, mint.decimals, mint.tokenProgram),
  ];
}

/** Move SOL that landed on the vector account (above its rent) to the wallet address. Signed as the vector account. */
export function vectorSweep(publicKey: Uint8Array, lamports: bigint): TransactionInstruction {
  return createWithdrawSubinstruction(FALCON512, publicKey, walletAddresses(publicKey).address, lamports);
}

// ── Authorizing ─────────────────────────────────────────────────────────

export type Authorized = {
  /** [Advance, Passthrough]: put them in a V1 transaction paid by `feePayer`, in this order, and nothing else. */
  instructions: TransactionInstruction[];
  /** The vector's nonce once this lands. */
  nextNonce: Uint8Array;
  validUntil: bigint;
};

/**
 * Sign `actions` with the Falcon key. `asVector` actions (a sweep) are signed
 * as the vector account; everything else as the wallet address. The signature
 * covers every instruction, `feePayer` and `validUntil`.
 */
export function authorize(params: {
  keypair: Falcon512Keypair;
  nonce: Uint8Array;
  feePayer: PublicKey;
  validUntil: bigint;
  actions: TransactionInstruction[];
  asVector?: boolean;
}): Authorized {
  const { keypair, nonce, feePayer, validUntil, actions, asVector = false } = params;
  if (actions.length === 0) throw new Error("Nothing to sign");
  const signers: PassthroughSigner[] = [{ scheme: FALCON512, identity: keypair.publicKey, system: true }];
  if (asVector) signers.push({ scheme: FALCON512, identity: keypair.publicKey });
  const passthrough = createMultiPassthroughInstruction(signers, actions);
  const advance = signAdvanceInstructionFalcon512(keypair, nonce, [], [passthrough], feePayer, validUntil);
  const nextNonce = advanceVectorDigest(FALCON512, nonce, keypair.publicKey, [], [passthrough], feePayer, validUntil);
  return { instructions: [advance, passthrough], nextNonce, validUntil };
}

// ── Reading balances ────────────────────────────────────────────────────

export type TokenHolding = { mint: PublicKey; tokenProgram: PublicKey; account: PublicKey; amount: bigint; decimals: number };

const MINT_DECIMALS_OFFSET = 44;

/** Every token account the wallet address owns, Token and Token-2022, with decimals. */
export async function tokenHoldings(connection: Connection, owner: PublicKey): Promise<TokenHolding[]> {
  const out: Omit<TokenHolding, "decimals">[] = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const { value } = await connection.getTokenAccountsByOwner(owner, { programId });
    for (const { pubkey, account } of value) {
      const data = Uint8Array.from(account.data as Uint8Array);
      if (data.length < 72) continue;
      const view = new DataView(data.buffer, data.byteOffset);
      out.push({ mint: new PublicKey(data.slice(0, 32)), tokenProgram: programId, account: pubkey, amount: view.getBigUint64(64, true) });
    }
  }
  if (out.length === 0) return [];
  const mints = await connection.getMultipleAccountsInfo(out.map((h) => h.mint));
  return out.map((h, i) => ({ ...h, decimals: mints[i] ? Uint8Array.from(mints[i]!.data)[MINT_DECIMALS_OFFSET] : 0 }));
}
