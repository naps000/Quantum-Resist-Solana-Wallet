/**
 * The parts of Blueshift's Vector TypeScript SDK the wallet uses, imported
 * file by file from the pinned submodule in `vendor/vector` so the browser
 * bundle only carries Falcon-512 (not the other schemes' crypto).
 *
 * PROGRAM_ID is rewritten to the ID in `vector.config.json` by
 * `scripts/pin-program-id.mjs` (runs on `npm install`).
 */
export {
  FALCON512,
  FALCON_SECRET_KEY_LEN,
  falcon512Keygen,
  falcon512PublicKey,
  createInitializeFalcon512,
  signAdvanceInstructionFalcon512,
  signDigestFalcon512,
  type Falcon512Keypair,
} from "../../vendor/vector/sdk/ts/src/schemes/falcon512.js";
export {
  PROGRAM_ID,
  VECTOR_HEADER_LEN,
  ADVANCE_DISCRIMINATOR,
  PASSTHROUGH_DISCRIMINATOR,
  INITIALIZE_DISCRIMINATOR,
  WITHDRAW_DISCRIMINATOR,
  vectorAccountLen,
  findVectorPda,
  findSystemPda,
  deserializeVectorAccount,
  type VectorAccount,
} from "../../vendor/vector/sdk/ts/src/scheme.js";
export {
  createAdvanceInstruction,
  createMultiPassthroughInstruction,
  createWithdrawSubinstruction,
  type PassthroughSigner,
} from "../../vendor/vector/sdk/ts/src/instructions.js";
export { advanceVectorDigest } from "../../vendor/vector/sdk/ts/src/digest.js";
export { createV1Transaction, type V1Limits } from "../../vendor/vector/sdk/ts/src/transaction.js";
