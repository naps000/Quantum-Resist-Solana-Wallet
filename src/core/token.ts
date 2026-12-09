/**
 * Minimal SPL Token / Token-2022 helpers, written against @solana/web3.js 3
 * without @solana/spl-token (whose 0.4 line expects the web3.js 1 API).
 */
import { Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const MINT_DECIMALS_OFFSET = 44;
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;
const TRANSFER_CHECKED = 12;
const CREATE_IDEMPOTENT = 1;

export type MintInfo = { mint: PublicKey; tokenProgram: PublicKey; decimals: number };

/** Read a mint's owning token program (Token or Token-2022) and its decimals. */
export async function getMintInfo(connection: Connection, mint: PublicKey): Promise<MintInfo> {
  const info = await connection.getAccountInfo(mint);
  if (!info) throw new Error(`Mint ${mint.toBase58()} not found on this cluster`);
  const owner = info.owner;
  if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) {
    throw new Error(`${mint.toBase58()} is not a token mint (owner ${owner.toBase58()})`);
  }
  if (info.data.length < 82) throw new Error(`${mint.toBase58()} has no mint data`);
  return { mint, tokenProgram: owner, decimals: info.data[MINT_DECIMALS_OFFSET] };
}

/** The associated token account of `owner` for `mint`. `owner` may be a PDA, such as a vault. */
export async function findAssociatedTokenAddress(
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey
): Promise<PublicKey> {
  const [ata] = await PublicKey.findProgramAddress(
    [owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

/** Create `owner`'s associated token account if it does not exist; a no-op if it does. */
export function createAssociatedTokenAccountIdempotent(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(CREATE_IDEMPOTENT),
  });
}

/**
 * `TransferChecked`: move `amount` base units from `source` to `destination`,
 * signed by `owner`. Token-2022 mints with a transfer hook need extra
 * accounts and are not supported here.
 */
export function createTransferCheckedInstruction(
  source: PublicKey,
  mint: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
  amount: bigint,
  decimals: number,
  tokenProgram: PublicKey
): TransactionInstruction {
  const data = new Uint8Array(10);
  data[0] = TRANSFER_CHECKED;
  new DataView(data.buffer).setBigUint64(1, amount, true);
  data[9] = decimals;
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/** A token account's balance in base units, or null if the account does not exist. */
export async function getTokenBalance(connection: Connection, tokenAccount: PublicKey): Promise<bigint | null> {
  const info = await connection.getAccountInfo(tokenAccount);
  if (!info || info.data.length < TOKEN_ACCOUNT_AMOUNT_OFFSET + 8) return null;
  return new DataView(info.data.buffer, info.data.byteOffset).getBigUint64(TOKEN_ACCOUNT_AMOUNT_OFFSET, true);
}

/** "12.5" with 6 decimals -> 12500000n. Refuses more decimals than the mint has. */
export function parseAmount(text: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new Error(`Not an amount: ${text}`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`${text} has more than ${decimals} decimals`);
  return BigInt(m[1] + frac.padEnd(decimals, "0"));
}

/** 12500000n with 6 decimals -> "12.5". */
export function formatAmount(amount: bigint, decimals: number): string {
  if (decimals === 0) return amount.toString();
  const s = amount.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
