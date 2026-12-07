/**
 * A stand-in for the bot server and Solana RPC, for trying the Mini App in a
 * browser without Telegram, a validator or SOL:
 *
 *   npm run build:app && npx tsx scripts/miniapp-mock-server.ts   # http://localhost:8788
 *
 * /api/relay runs the real relay policy and the Vector SDK's offline Falcon
 * verifier on what the Mini App signed, then pretends to send it.
 * Set MOCK_ACTIVE=1 to start with an activated wallet holding 1 SOL.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

import { Keypair, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

import { verifyAdvanceTransaction } from "../vendor/vector/sdk/ts/src/verify.js";
import { FALCON512, PROGRAM_ID, vectorAccountLen } from "../src/core/vector.js";
import { fromBase64, toBase64 } from "../src/core/bytes.js";
import { checkRelayInstructions } from "../src/core/relay.js";
import { walletAddresses } from "../src/core/wallet.js";

const PORT = Number(process.env.PORT ?? 8788);
const DIST = new URL("../app/dist/", import.meta.url).pathname;
const relayer = await Keypair.generate();
const NONCE = new Uint8Array(32).fill(7);
const FEE = 20_000n;

const state = {
  publicKey: undefined as Uint8Array | undefined,
  active: process.env.MOCK_ACTIVE === "1",
  lamports: process.env.MOCK_ACTIVE === "1" ? 1_000_000_000n : 0n,
  debt: 0n,
  relayed: [] as { ok: boolean; summary?: string[]; error?: string }[],
};

const ctx = (value: unknown) => ({ context: { slot: 1000 }, value });

function rpc(method: string, params: any[]): unknown {
  const addrs = state.publicKey ? walletAddresses(state.publicKey) : undefined;
  switch (method) {
    case "getSlot":
      return 1000;
    case "getBalance":
      return ctx(addrs && params[0] === addrs.address.toBase58() ? Number(state.lamports) : 0);
    case "getTokenAccountsByOwner":
      return ctx([]);
    case "getMultipleAccounts":
      return ctx(params[0].map(() => null));
    case "getMinimumBalanceForRentExemption":
      return 8_546_880;
    case "getLatestBlockhash":
      return ctx({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 2000 });
    case "getAccountInfo": {
      if (!state.active || !addrs || params[0] !== addrs.vector.toBase58()) return ctx(null);
      const data = new Uint8Array(vectorAccountLen(FALCON512));
      data.set(NONCE, 0);
      data[72] = FALCON512.id;
      return ctx({ data: [toBase64(data), "base64"], executable: false, lamports: 8_546_880, owner: PROGRAM_ID.toBase58(), rentEpoch: 0, space: data.length });
    }
    default:
      throw new Error(`mock RPC: ${method} not implemented`);
  }
}

const read = async (req: import("node:http").IncomingMessage) => {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
};

createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  };
  try {
    if (path === "/api/config")
      return send(200, { relayer: relayer.publicKey.toBase58(), programId: PROGRAM_ID.toBase58(), cluster: "devnet", feeLamports: FEE, activationMinDeposit: 10_000_000, initRent: 8_546_880 });
    if (path === "/api/rpc") {
      const call = await read(req);
      return send(200, { jsonrpc: "2.0", id: call.id, result: rpc(call.method, call.params ?? []) });
    }
    if (path === "/api/me") {
      if (!state.publicKey) return send(200, { registered: false });
      const a = walletAddresses(state.publicKey);
      return send(200, { registered: true, address: a.address.toBase58(), vector: a.vector.toBase58(), debt: state.debt, activated: state.active });
    }
    if (path === "/api/register") {
      state.publicKey = fromBase64((await read(req)).publicKey);
      return send(200, { ...walletAddresses(state.publicKey) });
    }
    if (path === "/api/activate") {
      if (state.lamports < 10_000_000n) return send(400, { error: "Deposit first" });
      state.active = true;
      state.debt = 8_546_880n + 10_000n;
      return send(200, { signature: "mockActivate", debt: state.debt });
    }
    if (path === "/api/relay") {
      try {
        const tx = VersionedTransaction.deserialize(fromBase64((await read(req)).tx));
        const { instructions, payerKey } = TransactionMessage.decompile(tx.message);
        const check = checkRelayInstructions(instructions, payerKey, state.publicKey!, { relayer: relayer.publicKey, minReimbursement: FEE + state.debt });
        const v = verifyAdvanceTransaction({ transaction: instructions, feePayer: relayer.publicKey, vectors: [{ scheme: FALCON512, identity: state.publicKey!, nonce: NONCE }], slot: 1000n });
        if (!v.ok) throw new Error(`Falcon signature invalid: ${v.signers[0]?.error?.message}`);
        state.relayed.push({ ok: true, summary: check.summary });
        state.debt = 0n;
        return send(200, { signature: "mockSig" + state.relayed.length, summary: check.summary });
      } catch (e) {
        state.relayed.push({ ok: false, error: (e as Error).message });
        return send(400, { error: (e as Error).message });
      }
    }
    if (path === "/mock/state") return send(200, { ...state, publicKey: undefined });
    if (path === "/mock/fund") {
      state.lamports = 1_000_000_000n;
      return send(200, {});
    }
    const file = join(DIST, path === "/" ? "index.html" : path);
    const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
    res.end(await readFile(file));
  } catch (e) {
    send(500, { error: (e as Error).message });
  }
}).listen(PORT, () => console.log(`Mock Mini App server on http://localhost:${PORT}`));
