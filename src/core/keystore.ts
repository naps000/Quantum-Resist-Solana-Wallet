/**
 * Encrypted keystore: the recovery phrase's 32 bytes of entropy, sealed with
 * a password (scrypt -> XChaCha20-Poly1305). The same JSON is used by the CLI
 * (a file) and the Telegram Mini App (Telegram CloudStorage, which holds up to
 * 4,096 characters per key; a keystore is about 600).
 *
 * The public part (address, vector account, key fingerprint) is stored in the
 * clear so a locked wallet can show its address, and it is bound to the
 * ciphertext as associated data: editing the shown address breaks decryption.
 */
import { scryptAsync } from "@noble/hashes/scrypt";
import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import { randomBytes } from "@noble/hashes/utils";

import { fromBase64, toBase64, utf8 } from "./bytes.js";

export type KeystorePublic = {
  /** The wallet's receiving address (the vector account's system PDA). */
  address: string;
  /** The Vector account (PDA) that holds the Falcon key and nonce. */
  vector: string;
  /** First 16 hex chars of sha256(Falcon public key). */
  fingerprint: string;
};

export type Keystore = KeystorePublic & {
  kind: "qrw-keystore";
  version: 1;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: { name: "xchacha20poly1305"; nonce: string };
  ciphertext: string;
};

/** 2^16 x 8 x 128 B = 64 MiB per unlock: slow for a guesser, still fine on a phone. */
export const DEFAULT_SCRYPT = { N: 2 ** 16, r: 8, p: 1 };
export const MIN_PASSWORD_LEN = 8;

function aad(pub: KeystorePublic): Uint8Array {
  return utf8(`qrw-keystore/v1|${pub.address}|${pub.vector}|${pub.fingerprint}`);
}

async function deriveKey(password: string, kdf: Keystore["kdf"], onProgress?: (p: number) => void) {
  return scryptAsync(utf8(password.normalize("NFKC")), fromBase64(kdf.salt), {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    dkLen: 32,
    onProgress,
  });
}

export async function encryptKeystore(
  entropy: Uint8Array,
  password: string,
  pub: KeystorePublic,
  opts: { N?: number; onProgress?: (p: number) => void } = {}
): Promise<Keystore> {
  if (entropy.length !== 32) throw new Error("Keystore expects 32 bytes of phrase entropy");
  if (password.length < MIN_PASSWORD_LEN) throw new Error(`Use a password of at least ${MIN_PASSWORD_LEN} characters`);
  const kdf = { name: "scrypt" as const, ...DEFAULT_SCRYPT, N: opts.N ?? DEFAULT_SCRYPT.N, salt: toBase64(randomBytes(16)) };
  const key = await deriveKey(password, kdf, opts.onProgress);
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305(key, nonce, aad(pub)).encrypt(entropy);
  key.fill(0);
  return {
    kind: "qrw-keystore",
    version: 1,
    ...pub,
    kdf,
    cipher: { name: "xchacha20poly1305", nonce: toBase64(nonce) },
    ciphertext: toBase64(ciphertext),
  };
}

export class WrongPasswordError extends Error {
  constructor() {
    super("Wrong password (or the keystore was modified)");
  }
}

export async function decryptKeystore(ks: Keystore, password: string, onProgress?: (p: number) => void): Promise<Uint8Array> {
  assertKeystore(ks);
  const key = await deriveKey(password, ks.kdf, onProgress);
  try {
    return xchacha20poly1305(key, fromBase64(ks.cipher.nonce), aad(ks)).decrypt(fromBase64(ks.ciphertext));
  } catch {
    throw new WrongPasswordError();
  } finally {
    key.fill(0);
  }
}

export function assertKeystore(ks: unknown): asserts ks is Keystore {
  const k = ks as Keystore;
  if (!k || k.kind !== "qrw-keystore" || k.version !== 1) throw new Error("Not a qrw keystore (version 1)");
  if (k.kdf?.name !== "scrypt" || k.cipher?.name !== "xchacha20poly1305") throw new Error("Unsupported keystore cipher");
  if (k.kdf.N < 2 ** 14 || k.kdf.N > 2 ** 20 || k.kdf.r !== 8 || k.kdf.p < 1 || k.kdf.p > 4) {
    throw new Error("Keystore scrypt parameters out of range");
  }
}

export function parseKeystore(json: string): Keystore {
  const ks = JSON.parse(json);
  assertKeystore(ks);
  return ks;
}
