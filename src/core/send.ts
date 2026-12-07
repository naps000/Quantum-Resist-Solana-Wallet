/** Assemble, sign (as fee payer) and send a V1 transaction. Shared by the CLI and the bot. */
import { Connection, Keypair, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";

import { createV1Transaction, type V1Limits } from "./vector.js";

/** Falcon-512 verification is about 170K CU; the actions add little. */
export const WALLET_TX_LIMITS: V1Limits = { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 16 * 1024 * 1024 };

export async function buildSignedTx(
  connection: Connection,
  feePayer: Keypair,
  instructions: TransactionInstruction[],
  limits: V1Limits = WALLET_TX_LIMITS
): Promise<VersionedTransaction> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const tx = createV1Transaction({ feePayer: feePayer.publicKey, instructions, recentBlockhash: blockhash, limits });
  await tx.sign([feePayer]);
  return tx;
}

export async function sendAndConfirm(connection: Connection, tx: VersionedTransaction): Promise<string> {
  const sig = await connection.sendTransaction(tx, { skipPreflight: false, maxRetries: 3n });
  const { value } = await connection.confirmTransaction(sig, "confirmed");
  if (value.err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return sig;
}

export async function sendInstructions(
  connection: Connection,
  feePayer: Keypair,
  instructions: TransactionInstruction[],
  limits?: V1Limits
): Promise<string> {
  return sendAndConfirm(connection, await buildSignedTx(connection, feePayer, instructions, limits));
}
