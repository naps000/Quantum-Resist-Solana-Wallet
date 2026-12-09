/**
 * Telegram Mini App: a non-custodial, Falcon-512 Solana wallet.
 *
 * Everything secret happens here, on the user's device:
 *   24-word phrase -> Falcon-512 key (src/core/mnemonic.ts)
 *   phrase entropy encrypted with the user's password -> Telegram CloudStorage
 *   every send is signed here with Falcon-512, then handed to the bot's relayer,
 *   which can pay for it but cannot change it.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

import { createV1Transaction, type Falcon512Keypair } from "../../src/core/vector.js";
import { entropyMnemonic, isValidMnemonic, keypairFromMnemonic, mnemonicEntropy, newMnemonic, normalizeMnemonic } from "../../src/core/mnemonic.js";
import { decryptKeystore, encryptKeystore, parseKeystore, MIN_PASSWORD_LEN, type Keystore } from "../../src/core/keystore.js";
import {
  DEFAULT_VALID_SLOTS,
  authorize,
  fetchVectorState,
  fingerprint,
  solTransfer,
  tokenHoldings,
  tokenTransfer,
  walletAddresses,
  type TokenHolding,
} from "../../src/core/wallet.js";
import { formatAmount, parseAmount } from "../../src/core/token.js";
import { toBase64 } from "../../src/core/bytes.js";
import { api, connection, type Me, type ServerConfig } from "./api.js";
import { haptic, keystoreStorage, openLink, setBack, tg } from "./telegram.js";

// ── Tiny DOM helpers (no innerHTML with data) ───────────────────────────

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k in el && typeof v !== "string") (el as any)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}
const root = document.getElementById("app")!;
function render(...nodes: Child[]) {
  root.replaceChildren(...(nodes.filter(Boolean) as Node[]));
  window.scrollTo(0, 0);
}
const nextFrame = () => new Promise((r) => setTimeout(r, 30));

function addr(a: string, big = false) {
  return h("div", { class: big ? "addr big" : "addr" }, ...a.match(/.{1,4}/g)!.map((g) => h("span", {}, g)));
}
const sol = (l: bigint) => formatAmount(l, 9);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

function errorLine() {
  const el = h("div", { class: "error", role: "alert" });
  return Object.assign(el, {
    show(e: unknown) {
      el.textContent = e instanceof Error ? e.message : String(e);
      haptic("error");
    },
  });
}

function progress() {
  const bar = h("i");
  const el = h("div", { class: "progress" }, bar);
  return Object.assign(el, { set: (p: number) => (bar.style.width = `${Math.round(p * 100)}%`) });
}

function top() {
  const ready = S.vectorReady;
  return h(
    "div",
    { class: "top" },
    h("span", { class: "mark" }, h("i", { class: ready ? "dot on" : "dot" }), "Falcon-512 wallet"),
    h("span", { class: "net" }, S.cfg?.cluster ?? "")
  );
}

// ── State ───────────────────────────────────────────────────────────────

const S: {
  cfg?: ServerConfig;
  ks?: Keystore;
  keypair?: Falcon512Keypair;
  me?: Me;
  sol: bigint;
  tokens: TokenHolding[];
  vectorReady: boolean;
} = { sol: 0n, tokens: [], vectorReady: false };

const RENT_EXEMPT_SYSTEM = 890_880n;

async function refresh() {
  if (!S.ks) return;
  const address = new PublicKey(S.ks.address);
  const [lamports, tokens, me, state] = await Promise.all([
    connection.getBalance(address),
    tokenHoldings(connection, address).catch(() => []),
    api.me().catch(() => S.me ?? { registered: false }),
    S.keypair ? fetchVectorState(connection, S.keypair.publicKey).catch(() => null) : Promise.resolve(null),
  ]);
  S.sol = BigInt(lamports);
  S.tokens = tokens.filter((t) => t.amount > 0n);
  S.me = me;
  S.vectorReady = Boolean(state);
}

// ── Signing + relaying ──────────────────────────────────────────────────

/** Sign `actions` plus the relayer's fee with Falcon-512 and hand them to the relayer. */
async function signAndRelay(actions: TransactionInstruction[]): Promise<string> {
  const keypair = S.keypair!;
  const cfg = S.cfg!;
  const relayer = new PublicKey(cfg.relayer);
  const [state, me, slot] = await Promise.all([fetchVectorState(connection, keypair.publicKey), api.me(), connection.getSlot()]);
  if (!state) throw new Error("Activate the wallet first");
  const reimburse = BigInt(cfg.feeLamports) + BigInt(me.debt ?? "0");
  const { instructions } = authorize({
    keypair,
    nonce: state.nonce,
    feePayer: relayer,
    validUntil: BigInt(slot) + BigInt(DEFAULT_VALID_SLOTS),
    actions: [...actions, solTransfer(keypair.publicKey, relayer, reimburse)],
  });
  // The relayer replaces the blockhash and limits; neither is covered by the Falcon signature.
  const tx = createV1Transaction({ feePayer: relayer, instructions, recentBlockhash: "11111111111111111111111111111111" });
  const { signature } = await api.relay(toBase64(tx.serialize()));
  return signature;
}

function explorer(kind: "tx" | "address", id: string) {
  const c = S.cfg?.cluster === "mainnet-beta" ? "" : `?cluster=${S.cfg?.cluster}`;
  return `https://explorer.solana.com/${kind}/${id}${c}`;
}

// ── Onboarding ──────────────────────────────────────────────────────────

function viewWelcome() {
  setBack();
  render(
    top(),
    h("h1", {}, "A Solana wallet a quantum computer can't open"),
    h(
      "p",
      { class: "hint" },
      "It is controlled by a Falcon-512 key (NIST's post-quantum signature) instead of Ed25519. The key is made on this device from 24 words and never leaves it unencrypted."
    ),
    h("div", { class: "spacer" }),
    h("button", { onclick: () => viewCreate(newMnemonic()) }, "Create a new wallet"),
    h("button", { class: "ghost", onclick: viewRestore }, "Restore from 24 words"),
    h("p", { class: "foot" }, "Experimental and unaudited. Keep small amounts only.")
  );
}

function viewCreate(phrase: string) {
  setBack(viewWelcome);
  const words = phrase.split(" ");
  render(
    top(),
    h("h1", {}, "Your recovery phrase"),
    h("p", { class: "hint" }, "Write these 24 words on paper, in order. They are the only way back into this wallet. Anyone who sees them owns it."),
    h("ol", { class: "words" }, ...words.map((w) => h("li", {}, w))),
    h("div", { class: "note warn" }, "This is a Falcon-512 phrase. Never type it into Phantom, Solflare or any other wallet: it would open an unrelated, unprotected wallet."),
    h("button", { onclick: () => viewVerify(phrase) }, "I wrote it down")
  );
}

function viewVerify(phrase: string) {
  setBack(() => viewCreate(phrase));
  const words = phrase.split(" ");
  const picks = [...new Set(Array.from({ length: 12 }, () => Math.floor(Math.random() * 24)))].slice(0, 3).sort((a, b) => a - b);
  const inputs = picks.map(() => h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: false }));
  const err = errorLine();
  render(
    top(),
    h("h1", {}, "Check your copy"),
    ...picks.flatMap((i, n) => [h("label", {}, `Word #${i + 1}`), inputs[n]]),
    err,
    h(
      "button",
      {
        onclick: () => {
          const ok = picks.every((i, n) => inputs[n].value.trim().toLowerCase() === words[i]);
          ok ? viewPassword(phrase) : err.show("That doesn't match. Check your paper copy.");
        },
      },
      "Continue"
    )
  );
}

function viewRestore() {
  setBack(viewWelcome);
  const area = h("textarea", { placeholder: "word1 word2 … word24", autocapitalize: "off", autocomplete: "off", spellcheck: false });
  const err = errorLine();
  render(
    top(),
    h("h1", {}, "Restore"),
    h("p", { class: "hint" }, "Enter the 24 words of a wallet made with this app or the qrw CLI."),
    area,
    err,
    h(
      "button",
      {
        onclick: () => (isValidMnemonic(area.value) ? viewPassword(normalizeMnemonic(area.value)) : err.show("Not a valid 24-word phrase. Check spelling and order.")),
      },
      "Continue"
    )
  );
}

function viewPassword(phrase: string) {
  setBack(viewWelcome);
  const p1 = h("input", { type: "password", autocomplete: "new-password" });
  const p2 = h("input", { type: "password", autocomplete: "new-password" });
  const err = errorLine();
  const bar = progress();
  const btn = h("button", {}, "Create wallet");
  btn.onclick = async () => {
    if (p1.value.length < MIN_PASSWORD_LEN) return err.show(`Use at least ${MIN_PASSWORD_LEN} characters.`);
    if (p1.value !== p2.value) return err.show("Passwords don't match.");
    btn.disabled = true;
    try {
      btn.textContent = "Deriving your Falcon-512 key…";
      await nextFrame();
      const keypair = keypairFromMnemonic(phrase);
      bar.set(0.15);
      const { vector, address } = walletAddresses(keypair.publicKey);
      btn.textContent = "Encrypting…";
      const ks = await encryptKeystore(
        mnemonicEntropy(phrase),
        p1.value,
        { address: address.toBase58(), vector: vector.toBase58(), fingerprint: fingerprint(keypair.publicKey).slice(0, 16) },
        { onProgress: (p) => bar.set(0.15 + p * 0.75) }
      );
      btn.textContent = "Saving…";
      await keystoreStorage.save(JSON.stringify(ks));
      await api.register(toBase64(keypair.publicKey));
      bar.set(1);
      S.ks = ks;
      S.keypair = keypair;
      haptic("success");
      await home();
    } catch (e) {
      err.show(e);
      btn.disabled = false;
      btn.textContent = "Create wallet";
    }
  };
  render(
    top(),
    h("h1", {}, "Set a password"),
    h("p", { class: "hint" }, "It encrypts your key on this device and in your Telegram cloud storage. It can't be reset: the 24 words are your backup."),
    h("label", {}, "Password"),
    p1,
    h("label", {}, "Repeat password"),
    p2,
    err,
    bar,
    btn
  );
}

function viewLocked() {
  setBack();
  const ks = S.ks!;
  const pw = h("input", { type: "password", autocomplete: "current-password", onkeydown: (e: KeyboardEvent) => e.key === "Enter" && btn.click() });
  const err = errorLine();
  const bar = progress();
  const btn = h("button", {}, "Unlock");
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      btn.textContent = "Checking password…";
      const entropy = await decryptKeystore(ks, pw.value, (p) => bar.set(p * 0.8));
      btn.textContent = "Deriving your Falcon-512 key…";
      await nextFrame();
      const keypair = keypairFromMnemonic(entropyMnemonic(entropy));
      if (fingerprint(keypair.publicKey).slice(0, 16) !== ks.fingerprint) throw new Error("Key does not match this keystore");
      bar.set(1);
      S.keypair = keypair;
      await api.register(toBase64(keypair.publicKey)).catch(() => {});
      haptic("success");
      await home();
    } catch (e) {
      err.show(e);
      btn.disabled = false;
      btn.textContent = "Unlock";
      bar.set(0);
    }
  };
  render(top(), h("h1", {}, "Unlock"), addr(ks.address), h("p", { class: "hint" }, `Key fingerprint ${ks.fingerprint}`), h("label", {}, "Password"), pw, err, bar, btn);
  pw.focus();
}

// ── Home ────────────────────────────────────────────────────────────────

async function home() {
  setBack();
  render(top(), h("p", { class: "boot" }, "Loading balances…"));
  try {
    await refresh();
  } catch (e) {
    render(top(), h("p", { class: "error" }, (e as Error).message), h("button", { onclick: home }, "Retry"));
    return;
  }
  const ks = S.ks!;
  const cfg = S.cfg!;
  const debt = BigInt(S.me?.debt ?? "0");
  const minDeposit = BigInt(cfg.activationMinDeposit);

  let status: Node | null = null;
  if (!S.vectorReady) {
    const err = errorLine();
    const btn = h("button", { disabled: S.sol < minDeposit }, "Activate");
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = "Registering your Falcon key on Solana…";
      try {
        await api.activate();
        btn.textContent = "Settling the activation…";
        await signAndRelay([]);
        haptic("success");
        await home();
      } catch (e) {
        err.show(e);
        btn.disabled = false;
        btn.textContent = "Activate";
      }
    };
    status = h(
      "div",
      { class: "note" },
      h("b", {}, "Activate to send"),
      h(
        "p",
        { class: "hint" },
        S.sol < minDeposit
          ? `Deposit at least ${sol(minDeposit)} SOL to your address. Activation stores your Falcon key on Solana; the bot fronts the ${sol(BigInt(cfg.initRent))} SOL account rent and your wallet pays it back right after.`
          : `Activation stores your Falcon key on Solana. The bot fronts the ${sol(BigInt(cfg.initRent))} SOL account rent; your wallet pays it back in the next step.`
      ),
      err,
      btn
    );
  } else if (debt > 0n) {
    const err = errorLine();
    const btn = h("button", {}, `Settle ${sol(debt)} SOL activation`);
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await signAndRelay([]);
        await home();
      } catch (e) {
        err.show(e);
        btn.disabled = false;
      }
    };
    status = h("div", { class: "note" }, h("p", { class: "hint" }, "The bot fronted your activation rent. Settle it (or it is added to your next send)."), err, btn);
  }

  render(
    top(),
    h("div", { class: "balance" }, sol(S.sol), h("small", {}, "SOL")),
    h("button", { class: "text", onclick: () => navigator.clipboard?.writeText(ks.address).then(() => haptic("success")) }, `${short(ks.address)} · copy address`),
    h(
      "div",
      { class: "actions" },
      h("button", { onclick: viewReceive }, "Receive"),
      h("button", { onclick: () => viewSend(), disabled: !S.vectorReady }, "Send"),
      h("button", { class: "ghost", onclick: viewSettings }, "Settings")
    ),
    status,
    S.tokens.length
      ? h(
          "div",
          {},
          h("h2", {}, "Tokens"),
          h(
            "div",
            { class: "rows" },
            ...S.tokens.map((t) => h("div", { class: "row" }, h("span", { class: "k" }, short(t.mint.toBase58())), h("span", { class: "v" }, formatAmount(t.amount, t.decimals))))
          )
        )
      : null,
    h("button", { class: "text", onclick: home }, "Refresh"),
    h("p", { class: "foot" }, `Signed with Falcon-512 on this device. Key ${ks.fingerprint}. Experimental and unaudited.`)
  );
}

function viewReceive() {
  setBack(home);
  const ks = S.ks!;
  render(
    top(),
    h("h1", {}, "Receive"),
    h("p", { class: "hint" }, "Send SOL or any Solana token to this address. It is a program address with no Ed25519 private key."),
    addr(ks.address, true),
    h("button", { onclick: () => navigator.clipboard?.writeText(ks.address).then(() => haptic("success")) }, "Copy address"),
    h("button", { class: "ghost", onclick: () => openLink(explorer("address", ks.address)) }, "View on explorer"),
    h("div", { class: "note" }, h("p", { class: "hint" }, "Don't deposit to the vector account (", h("span", { class: "net" }, short(ks.vector)), "). It stores your key, not your funds."))
  );
}

// ── Send ────────────────────────────────────────────────────────────────

type Asset = { label: string; decimals: number; balance: bigint; token?: TokenHolding };

function viewSend(prefill?: { to: string; amount: string; asset: number }) {
  setBack(home);
  const assets: Asset[] = [
    { label: "SOL", decimals: 9, balance: S.sol },
    ...S.tokens.map((t) => ({ label: short(t.mint.toBase58()), decimals: t.decimals, balance: t.amount, token: t })),
  ];
  const select = h("select", {}, ...assets.map((a, i) => h("option", { value: String(i) }, `${a.label} · ${formatAmount(a.balance, a.decimals)}`)));
  const to = h("input", { placeholder: "Recipient address", autocomplete: "off", autocapitalize: "off", spellcheck: false, value: prefill?.to ?? "" });
  const amount = h("input", { inputmode: "decimal", placeholder: "0.0", autocomplete: "off", value: prefill?.amount ?? "" });
  if (prefill) select.value = String(prefill.asset);
  const fee = BigInt(S.cfg!.feeLamports) + BigInt(S.me?.debt ?? "0");
  const err = errorLine();

  const max = () => {
    const a = assets[Number(select.value)];
    const v = a.token ? a.balance : a.balance - fee > 0n ? a.balance - fee : 0n;
    amount.value = formatAmount(v, a.decimals);
  };

  const next = () => {
    try {
      const asset = assets[Number(select.value)];
      let recipient: PublicKey;
      try {
        recipient = new PublicKey(to.value.trim());
      } catch {
        throw new Error("That isn't a Solana address");
      }
      if (recipient.toBase58() === S.ks!.vector) throw new Error("That's your own vector account; use a real recipient");
      if (recipient.toBase58() === S.ks!.address) throw new Error("That's your own address");
      const units = parseAmount(amount.value || "0", asset.decimals);
      if (units <= 0n) throw new Error("Enter an amount");
      if (units > asset.balance) throw new Error("More than your balance");
      if (!asset.token) {
        const left = S.sol - units - fee;
        if (left < 0n) throw new Error(`Not enough SOL for the amount plus the ${sol(fee)} SOL fee`);
        if (left > 0n && left < RENT_EXEMPT_SYSTEM) throw new Error(`Leave at least ${sol(RENT_EXEMPT_SYSTEM)} SOL, or send everything (Max)`);
      } else if (S.sol < fee) {
        throw new Error(`You need ${sol(fee)} SOL for the fee (plus rent if the recipient has no token account yet)`);
      }
      viewReview(asset, recipient, units, fee, { to: to.value, amount: amount.value, asset: Number(select.value) });
    } catch (e) {
      err.show(e);
    }
  };

  render(
    top(),
    h("h1", {}, "Send"),
    h("label", {}, "Asset"),
    select,
    h("label", {}, "To"),
    to,
    h("label", {}, "Amount"),
    h("div", { class: "field-row" }, amount, h("button", { class: "ghost", onclick: max }, "Max")),
    err,
    h("button", { onclick: next }, "Review")
  );
}

function viewReview(asset: Asset, recipient: PublicKey, units: bigint, fee: bigint, back: { to: string; amount: string; asset: number }) {
  setBack(() => viewSend(back));
  const err = errorLine();
  const btn = h("button", {}, "Sign with Falcon-512 and send");
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = "Signing…";
    tg?.enableClosingConfirmation?.();
    try {
      const pub = S.keypair!.publicKey;
      const actions = asset.token
        ? await tokenTransfer(pub, { mint: asset.token.mint, tokenProgram: asset.token.tokenProgram, decimals: asset.decimals }, recipient, units)
        : [solTransfer(pub, recipient, units)];
      btn.textContent = "Sending…";
      const signature = await signAndRelay(actions);
      haptic("success");
      viewDone(signature);
    } catch (e) {
      err.show(e);
      btn.disabled = false;
      btn.textContent = "Sign with Falcon-512 and send";
    } finally {
      tg?.disableClosingConfirmation?.();
    }
  };
  render(
    top(),
    h("h1", {}, "Review"),
    h(
      "div",
      { class: "rows" },
      h("div", { class: "row" }, h("span", { class: "k" }, "Amount"), h("span", { class: "v" }, `${formatAmount(units, asset.decimals)} ${asset.label}`)),
      h("div", { class: "row" }, h("span", { class: "k" }, "Network fee"), h("span", { class: "v" }, `${sol(fee)} SOL`))
    ),
    h("label", {}, "To"),
    addr(recipient.toBase58()),
    h("p", { class: "hint" }, "Your signature covers every detail above. The relayer that pays the network fee can't change any of it."),
    err,
    btn
  );
}

function viewDone(signature: string) {
  setBack(home);
  render(
    top(),
    h("h1", {}, "Sent"),
    h("p", { class: "hint" }, "Confirmed on Solana."),
    addr(signature),
    h("button", { onclick: () => openLink(explorer("tx", signature)) }, "View transaction"),
    h("button", { class: "ghost", onclick: home }, "Done")
  );
}

// ── Settings ────────────────────────────────────────────────────────────

function viewSettings() {
  setBack(home);
  const ks = S.ks!;
  render(
    top(),
    h("h1", {}, "Settings"),
    h(
      "div",
      { class: "rows" },
      h("div", { class: "row" }, h("span", { class: "k" }, "Address"), h("span", { class: "v mono" }, short(ks.address))),
      h("div", { class: "row" }, h("span", { class: "k" }, "Vector account"), h("span", { class: "v mono" }, short(ks.vector))),
      h("div", { class: "row" }, h("span", { class: "k" }, "Key fingerprint"), h("span", { class: "v mono" }, ks.fingerprint)),
      h("div", { class: "row" }, h("span", { class: "k" }, "Program"), h("span", { class: "v mono" }, short(S.cfg!.programId)))
    ),
    h("div", { class: "spacer" }),
    h("button", { class: "ghost", onclick: viewRevealPhrase }, "Show recovery phrase"),
    h(
      "button",
      { class: "ghost", onclick: () => navigator.clipboard?.writeText(JSON.stringify(ks)).then(() => haptic("success")) },
      "Copy encrypted backup"
    ),
    h(
      "button",
      {
        class: "ghost",
        onclick: () => {
          S.keypair = undefined;
          viewLocked();
        },
      },
      "Lock"
    ),
    h("button", { class: "danger", onclick: viewRemove }, "Remove from this Telegram account")
  );
}

function viewRevealPhrase() {
  setBack(viewSettings);
  const pw = h("input", { type: "password", autocomplete: "current-password" });
  const err = errorLine();
  const out = h("div");
  const btn = h("button", {}, "Show");
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const phrase = entropyMnemonic(await decryptKeystore(S.ks!, pw.value));
      out.replaceChildren(h("ol", { class: "words" }, ...phrase.split(" ").map((w) => h("li", {}, w))));
      btn.remove();
    } catch (e) {
      err.show(e);
      btn.disabled = false;
    }
  };
  render(top(), h("h1", {}, "Recovery phrase"), h("p", { class: "hint" }, "Make sure nobody can see your screen."), h("label", {}, "Password"), pw, err, btn, out);
}

function viewRemove() {
  setBack(viewSettings);
  const confirmInput = h("input", { placeholder: "remove", autocapitalize: "off" });
  const err = errorLine();
  render(
    top(),
    h("h1", {}, "Remove wallet"),
    h("p", {}, "This deletes the encrypted key from your Telegram account. Your funds stay on Solana; only your 24 words can bring the wallet back."),
    h("label", {}, "Type remove to confirm"),
    confirmInput,
    err,
    h(
      "button",
      {
        class: "danger",
        onclick: async () => {
          if (confirmInput.value.trim() !== "remove") return err.show("Type remove to confirm.");
          await keystoreStorage.remove();
          S.ks = undefined;
          S.keypair = undefined;
          viewWelcome();
        },
      },
      "Remove"
    )
  );
}

// ── Boot ────────────────────────────────────────────────────────────────

async function boot() {
  tg?.ready();
  tg?.expand();
  try {
    S.cfg = await api.config();
    const stored = await keystoreStorage.load();
    if (stored) {
      S.ks = parseKeystore(stored);
      viewLocked();
    } else viewWelcome();
    if (!tg) root.prepend(h("div", { class: "note warn" }, "Opened outside Telegram: the key is kept in this browser's localStorage and the relayer won't accept requests."));
  } catch (e) {
    render(h("p", { class: "error" }, `Can't reach the wallet server: ${(e as Error).message}`), h("button", { onclick: boot }, "Retry"));
  }
}

boot();
