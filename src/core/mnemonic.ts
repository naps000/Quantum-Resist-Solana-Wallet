/**
 * Recovery phrase -> Falcon-512 key.
 *
 * A wallet is a 24-word BIP-39 phrase (256 bits of entropy). The Falcon-512
 * keypair is derived from it deterministically:
 *
 *   bip39Seed = BIP-39 PBKDF2-HMAC-SHA512(phrase, "mnemonic" || passphrase, 2048)   (64 bytes)
 *   falconSeed = HKDF-SHA512(ikm = bip39Seed, salt = "qrw", info = "qrw/falcon-512/v1", L = 48)
 *   keypair = Falcon-512 keygen(falconSeed)   (@noble/post-quantum 0.6.1)
 *
 * The phrase is the only backup a user needs. Two caveats:
 *  - Falcon keygen from a seed is deterministic for a given implementation.
 *    `@noble/post-quantum` is pinned to an exact version and a test vector in
 *    test/core.test.ts fails if an upgrade ever changes the derived key.
 *  - This is NOT a Solana/BIP-44 Ed25519 derivation. Importing the phrase into
 *    Phantom gives an unrelated (and quantum-vulnerable) wallet. Never do it.
 */
import { generateMnemonic, mnemonicToEntropy, entropyToMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { hkdf } from "@noble/hashes/hkdf";
import { sha512 } from "@noble/hashes/sha2";

import { falcon512Keygen, type Falcon512Keypair } from "./vector.js";
import { utf8 } from "./bytes.js";

export const FALCON_SEED_INFO = "qrw/falcon-512/v1";
export const MNEMONIC_WORDS = 24;

/** Lowercase, single-spaced. */
export function normalizeMnemonic(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).join(" ");
}

export function newMnemonic(): string {
  return generateMnemonic(wordlist, 256);
}

export function isValidMnemonic(phrase: string): boolean {
  const p = normalizeMnemonic(phrase);
  return p.split(" ").length === MNEMONIC_WORDS && validateMnemonic(p, wordlist);
}

export function assertMnemonic(phrase: string): string {
  const p = normalizeMnemonic(phrase);
  if (!isValidMnemonic(p)) {
    throw new Error(`Not a valid ${MNEMONIC_WORDS}-word recovery phrase (check spelling and word order)`);
  }
  return p;
}

/** 32 bytes of entropy <-> phrase. The keystore encrypts the entropy, not the 1,281-byte secret key. */
export const mnemonicEntropy = (phrase: string): Uint8Array => mnemonicToEntropy(assertMnemonic(phrase), wordlist);
export const entropyMnemonic = (entropy: Uint8Array): string => entropyToMnemonic(entropy, wordlist);

export function falconSeedFromMnemonic(phrase: string, passphrase = ""): Uint8Array {
  const seed = mnemonicToSeedSync(assertMnemonic(phrase), passphrase);
  return hkdf(sha512, seed, utf8("qrw"), utf8(FALCON_SEED_INFO), 48);
}

/** The Falcon-512 keypair behind a phrase. Takes a moment: Falcon keygen is the slow part. */
export function keypairFromMnemonic(phrase: string, passphrase = ""): Falcon512Keypair {
  return falcon512Keygen(falconSeedFromMnemonic(phrase, passphrase));
}
