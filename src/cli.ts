#!/usr/bin/env -S npx tsx
/**
 * qrw: a Solana wallet controlled by a Falcon-512 post-quantum key.
 *
 *   qrw create      [--keystore keys/wallet.keystore.json]   new 24-word phrase + encrypted keystore
 *   qrw restore     [--keystore ...]                         keystore from an existing phrase
 *   qrw address     [--keystore ...]                         addresses (no password needed)
 *   qrw phrase      [--keystore ...]                         show the recovery phrase
 *   qrw init        [--keystore ...]                         register the Falcon key with Vector (fee wallet pays ~0.0085 SOL rent, once)
 *   qrw balance     [--keystore ...]
 *   qrw send        --to <ADDRESS> --amount <AMOUNT> [--mint <MINT>] [--yes]
 *   qrw sweep       [--yes]                                  move stray SOL from the vector account to the wallet address
 *   qrw program-id
 *
 * Common flags: --rpc <URL> (default $RPC_URL or devnet)
 *               --fee-wallet <PATH> (default $FEE_WALLET or ~/.config/solana/id.json): an ordinary
 *               Ed25519 wallet that only pays network fees. Keep only a little SOL in it.
 * The password is prompted for, or read from $QRW_PASSWORD.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";

import { PROGRAM_ID } from "./core/vector.js";
import { entropyMnemonic, keypairFromMnemonic, mnemonicEntropy, newMnemonic, assertMnemonic } from "./core/mnemonic.js";
import { decryptKeystore, encryptKeystore, parseKeystore, MIN_PASSWORD_LEN, type Keystore } from "./core/keystore.js";
import {
  DEFAULT_VALID_SLOTS,
  assertProgramDeployed,
  authorize,
  buildInitialize,
  fetchVectorState,
  fingerprint,
  initRent,
  solTransfer,
  tokenHoldings,
  tokenTransfer,
  vectorSweep,
  walletAddresses,
} from "./core/wallet.js";
import { formatAmount, getMintInfo, parseAmount } from "./core/token.js";
import { sendInstructions } from "./core/send.js";

const { positionals, values: opts } = parseArgs({
  allowPositionals: true,
  options: {
    rpc: { type: "string", default: process.env.RPC_URL ?? "https://api.devnet.solana.com" },
    "fee-wallet": { type: "string", default: process.env.FEE_WALLET ?? join(homedir(), ".config", "solana", "id.json") },
    keystore: { type: "string", default: process.env.QRW_KEYSTORE ?? "keys/wallet.keystore.json" },
    to: { type: "string" },
    amount: { type: "string" },
    mint: { type: "string" },
    "valid-slots": { type: "string", default: String(DEFAULT_VALID_SLOTS) },
    yes: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const connect = () => new Connection(opts.rpc as string, "confirmed");
const sol = (lamports: bigint) => `${formatAmount(lamports, 9)} SOL`;

function need(name: keyof typeof opts): string {
  const v = opts[name];
  if (typeof v !== "string" || !v) throw new Error(`--${name} is required`);
  return v;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(question);
  rl.close();
  return a;
}

/** Read a line without echoing it. */
async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) return ask(question);
  process.stdout.write(question);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  return new Promise((resolve, reject) => {
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          return reject(new Error("Cancelled"));
        }
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function password(confirmIt = false): Promise<string> {
  if (process.env.QRW_PASSWORD) return process.env.QRW_PASSWORD;
  const p = await askHidden("Keystore password: ");
  if (confirmIt) {
    if (p.length < MIN_PASSWORD_LEN) throw new Error(`Use at least ${MIN_PASSWORD_LEN} characters`);
    if ((await askHidden("Repeat password: ")) !== p) throw new Error("Passwords do not match");
  }
  return p;
}

async function confirm(prompt: string, word: string) {
  if (opts.yes) return;
  if ((await ask(`${prompt} Type '${word}' to continue: `)).trim() !== word) throw new Error("Cancelled");
}

function loadKeystore(): Keystore {
  const path = opts.keystore as string;
  if (!existsSync(path)) throw new Error(`No keystore at ${path}. Run qrw create or qrw restore.`);
  return parseKeystore(readFileSync(path, "utf8"));
}

async function unlock() {
  const ks = loadKeystore();
  const entropy = await decryptKeystore(ks, await password());
  process.stdout.write("Deriving the Falcon-512 key... ");
  const keypair = keypairFromMnemonic(entropyMnemonic(entropy));
  console.log("done");
  if (fingerprint(keypair.publicKey).slice(0, 16) !== ks.fingerprint) throw new Error("Keystore fingerprint does not match the derived key");
  return { ks, keypair };
}

function loadFeeWallet(): Promise<Keypair> {
  const path = opts["fee-wallet"] as string;
  let secret: number[];
  try {
    secret = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Could not read the fee wallet at ${path} (a Solana CLI keypair JSON file)`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

async function writeWallet(phrase: string) {
  const path = opts.keystore as string;
  if (existsSync(path)) throw new Error(`${path} already exists; refusing to overwrite a wallet`);
  const pw = await password(true);
  process.stdout.write("Deriving the Falcon-512 key... ");
  const keypair = keypairFromMnemonic(phrase);
  console.log("done");
  const { vector, address } = walletAddresses(keypair.publicKey);
  const ks = await encryptKeystore(mnemonicEntropy(phrase), pw, {
    address: address.toBase58(),
    vector: vector.toBase58(),
    fingerprint: fingerprint(keypair.publicKey).slice(0, 16),
  });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(ks, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  writeFileSync(path.replace(/\.keystore\.json$|\.json$/, "") + ".falcon.pub", keypair.publicKey, { mode: 0o644 });
  console.log(`Keystore:    ${path}`);
  printAddresses(ks);
}

function printAddresses(ks: Keystore) {
  console.log(`Address:     ${ks.address}   <- receive SOL and tokens here`);
  console.log(`Vector:      ${ks.vector}   (holds the Falcon key; not for deposits)`);
  console.log(`Fingerprint: ${ks.fingerprint}`);
  console.log(`Program:     ${PROGRAM_ID.toBase58()}`);
}

async function create() {
  const phrase = newMnemonic();
  console.log("\nRecovery phrase (write it down on paper, in order; it is shown once):\n");
  phrase.split(" ").forEach((w, i) => process.stdout.write(`${String(i + 1).padStart(2)}. ${w.padEnd(10)}${i % 4 === 3 ? "\n" : ""}`));
  console.log("\nThis phrase is a Falcon-512 wallet, not a Phantom/Solflare one. Never import it into an Ed25519 wallet.\n");
  await confirm("Written down?", "yes");
  await writeWallet(phrase);
}

async function restore() {
  await writeWallet(assertMnemonic(await askHidden("Recovery phrase (24 words): ")));
}

async function phrase() {
  const ks = loadKeystore();
  const entropy = await decryptKeystore(ks, await password());
  await confirm("The phrase will be printed in this terminal.", "show");
  console.log(entropyMnemonic(entropy));
}

async function init() {
  const ks = loadKeystore();
  const connection = connect();
  await assertProgramDeployed(connection);
  const { keypair } = await unlock();
  if (await fetchVectorState(connection, keypair.publicKey)) {
    console.log(`Already initialized: ${ks.vector}`);
    return;
  }
  const fee = await loadFeeWallet();
  console.log(`Fee wallet ${fee.publicKey.toBase58()} pays about ${sol(await initRent(connection))} rent for the vector account.`);
  await confirm("", "init");
  const sig = await sendInstructions(connection, fee, buildInitialize(fee.publicKey, keypair.publicKey));
  console.log(`Initialized: ${sig}`);
}

async function balance() {
  const ks = loadKeystore();
  const connection = connect();
  const address = new PublicKey(ks.address);
  printAddresses(ks);
  console.log(`SOL:         ${sol(BigInt(await connection.getBalance(address)))}`);
  const vectorInfo = await connection.getAccountInfo(new PublicKey(ks.vector));
  console.log(`Vector:      ${vectorInfo ? (vectorInfo.owner.equals(PROGRAM_ID) && vectorInfo.data.length > 0 ? "initialized" : "funded, not initialized") : "not initialized (qrw init)"}`);
  for (const h of await tokenHoldings(connection, address)) {
    console.log(`Token:       ${formatAmount(h.amount, h.decimals).padStart(20)}  ${h.mint.toBase58()}`);
  }
}

async function send() {
  const ks = loadKeystore();
  const to = new PublicKey(need("to"));
  if (to.equals(new PublicKey(ks.vector))) throw new Error("That is this wallet's vector account; send to the wallet address instead");
  const connection = connect();
  if (opts.mint) {
    const mint = await getMintInfo(connection, new PublicKey(opts.mint));
    const amount = parseAmount(need("amount"), mint.decimals);
    console.log(`Send ${formatAmount(amount, mint.decimals)} of ${mint.mint.toBase58()} to ${to.toBase58()}`);
    await confirm("", "send");
    const { keypair } = await unlock();
    return signAndSendWith(keypair, await tokenTransfer(keypair.publicKey, mint, to, amount));
  }
  const lamports = parseAmount(need("amount"), 9);
  console.log(`Send ${sol(lamports)} to ${to.toBase58()}`);
  await confirm("", "send");
  const { keypair } = await unlock();
  return signAndSendWith(keypair, [solTransfer(keypair.publicKey, to, lamports)]);
}

async function signAndSendWith(keypair: { publicKey: Uint8Array; secretKey: Uint8Array }, actions: TransactionInstruction[], asVector = false) {
  const connection = connect();
  await assertProgramDeployed(connection);
  const state = await fetchVectorState(connection, keypair.publicKey);
  if (!state) throw new Error("Wallet not initialized on this cluster; run qrw init");
  const fee = await loadFeeWallet();
  const validUntil = BigInt(await connection.getSlot()) + BigInt(Number(opts["valid-slots"]));
  const { instructions } = authorize({ keypair, nonce: state.nonce, feePayer: fee.publicKey, validUntil, actions, asVector });
  console.log(`Sent: ${await sendInstructions(connection, fee, instructions)}`);
}

async function sweep() {
  const ks = loadKeystore();
  const connection = connect();
  const info = await connection.getAccountInfo(new PublicKey(ks.vector));
  if (!info) throw new Error("Vector account does not exist");
  const excess = BigInt(info.lamports) - (await initRent(connection));
  if (excess <= 0n) {
    console.log("Nothing to sweep: the vector account holds only its rent.");
    return;
  }
  console.log(`Sweep ${sol(excess)} from the vector account to ${ks.address}`);
  await confirm("", "sweep");
  const { keypair } = await unlock();
  await signAndSendWith(keypair, [vectorSweep(keypair.publicKey, excess)], true);
}

const commands: Record<string, () => Promise<void>> = {
  create,
  restore,
  address: async () => printAddresses(loadKeystore()),
  phrase,
  init,
  balance,
  send,
  sweep,
  "program-id": async () => console.log(PROGRAM_ID.toBase58()),
};

const command = positionals[0];
if (!command || opts.help || !commands[command]) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, "").trimEnd());
  process.exit(command && !opts.help ? 1 : 0);
}
commands[command]().catch((err: Error) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
