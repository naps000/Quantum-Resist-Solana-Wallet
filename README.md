# Quantum-Resist-Solana-Wallet

Created by [Naps000](https://github.com/naps000). Sibling of [Quantum-Resistant-Token](https://github.com/naps000/Quantum-Resistant-Token) ([qubitsol.io](https://qubitsol.io)), and built on the same Falcon-512 Vector program.

A Solana wallet whose owner key is **Falcon-512**, a NIST post-quantum signature, instead of Ed25519. It comes two ways:

- **`qrw` CLI**: create, restore, send and receive from a terminal, with your own fee wallet.
- **Telegram wallet**: a bot plus a Mini App. The key is made and kept **on the user's device**; the bot only pays network fees and is paid back inside each transaction.

Status: **experimental and unaudited.** Use devnet and small amounts.

## TL;DR

- A 24-word phrase derives a Falcon-512 key. The key is registered with Blueshift's [Vector](https://github.com/blueshift-gg/vector) program, which only lets that key move the wallet's funds.
- Your **address is a program address (PDA)**. It has no Ed25519 private key, so a quantum computer running Shor's algorithm has nothing to recover.
- Every send is one transaction, `[Advance, Passthrough]`. `Advance` carries a Falcon signature over the whole transaction; `Passthrough` runs the transfer with your address as signer. Whoever pays the fee cannot change a byte of it.
- The Telegram bot never sees a key. It pays the network fee, takes it back from your wallet in the same transaction, and refuses anything that could cost it money.

## How the wallet works

One Falcon key controls two PDAs of the Vector program:

| | Seeds | Owner | Use |
| --- | --- | --- | --- |
| **Wallet address** | `[vector account]` | System program | Receives SOL and tokens and owns token accounts, like any wallet. **Share this one.** |
| Vector account | `["vector", 4, sha256(falcon pubkey)]` | Vector | Stores the Falcon key (1,024-byte prepared form) and the nonce. Not for deposits. |

```mermaid
flowchart LR
    P["24-word phrase<br/>(on your device)"] -->|"PBKDF2 + HKDF"| K["Falcon-512 key"]
    K -->|"sha256(pubkey)"| V["Vector account (PDA)<br/>holds key + nonce"]
    V -->|"system PDA"| A["Wallet address (PDA)<br/>holds SOL + tokens"]
    K -.->|"signs every send"| T["[Advance, Passthrough]"]
    T -->|"Vector verifies Falcon,<br/>then signs as"| A
```

Spending:

```mermaid
sequenceDiagram
    autonumber
    participant D as Your device<br/>(Mini App or CLI)
    participant R as Fee payer<br/>(Telegram relayer or your own wallet)
    participant V as Vector program
    D->>D: Build the transfer + the fee repayment
    D->>D: Falcon-512 sign over every instruction,<br/>the fee payer, the nonce and an expiry slot
    D->>R: Signed instructions (no key)
    R->>R: Check the rules, simulate, add blockhash, sign as fee payer
    R->>V: Send
    V->>V: Verify Falcon (about 170K CU), move the nonce
    V->>V: Passthrough: sign as your wallet address
    V-->>D: Transfer done, fee paid back to the relayer
    Note over R,V: Changing the recipient, amount or fee payer breaks the signature.<br/>Replaying fails because the nonce moved.
```

### Keys and backup

- Phrase: 24 BIP-39 words (256 bits). Falcon seed = `HKDF-SHA512(BIP-39 seed, salt "qrw", info "qrw/falcon-512/v1", 48 bytes)`. `@noble/post-quantum` is pinned to an exact version and a test vector fails CI if an upgrade changes the derived key.
- **The phrase is not a Phantom/Solflare phrase.** Importing it into an Ed25519 wallet opens an unrelated, unprotected wallet. The apps say so at creation.
- Keystore: the phrase's entropy encrypted with your password (scrypt N=2^16, XChaCha20-Poly1305). The address and fingerprint sit beside it in the clear and are bound to the ciphertext, so a tampered address fails to decrypt. The CLI writes it to a file; the Mini App stores it in **Telegram CloudStorage** (per bot and user, synced across your devices; Telegram only ever holds ciphertext).

## The Telegram wallet

```mermaid
flowchart LR
    subgraph device["Your phone"]
        M["Mini App<br/>phrase, password, Falcon signing"]
        C[("Telegram CloudStorage<br/>encrypted keystore")]
        M <--> C
    end
    subgraph server["Bot server (this repo)"]
        B["grammY bot<br/>/balance, deposit alerts"]
        API["API<br/>register, activate, relay"]
        RPC["Read-only RPC proxy"]
        F["Relayer fee wallet<br/>(Ed25519, small float)"]
    end
    M -->|"signed instructions"| API
    M --> RPC
    API --> F
    F -->|"pays fee, is repaid in-tx"| S["Solana"]
```

What the user does:

1. Opens the bot, taps **Open wallet**, creates or restores a wallet and sets a password.
2. Deposits at least 0.01 SOL (configurable) to the address, then taps **Activate**. The relayer pays the vector account's rent (about 0.0085 SOL), and the Mini App immediately signs a transaction that pays it back.
3. Sends SOL or tokens. Each send includes a small repayment to the relayer (default 0.00002 SOL), shown on the review screen.

### What the relayer will pay for

A fee payer is a signer of every instruction that names it, so a careless relayer can be drained by a transaction that slips in `transfer(from: relayer, ...)`. `src/core/relay.ts` therefore accepts only:

- exactly `[Advance, Passthrough]` for the wallet registered to that Telegram user, with one Falcon-512 signature;
- actions from a short list: System transfer **from the user's wallet address**, token `TransferChecked`/`CloseAccount` with the wallet as authority, associated-token-account creation **paid by the wallet**, and Vector `Withdraw` from the user's own vector account to its own wallet address;
- the relayer's address only as the **recipient** of transfers from the wallet, adding up to at least the fee plus any activation debt.

Then the bot verifies the Falcon signature offline against the on-chain nonce, rebuilds the transaction with its own blockhash and limits (neither is covered by the Falcon signature, so client-chosen priority fees are ignored), simulates it, and refuses it if the relayer's balance would go down. Activations are capped per day and once per Telegram user.

For anything else (swaps, staking), use the CLI with your own fee wallet: the wallet can sign any instruction through Passthrough; the relayer just won't pay for it.

## What is and is not protected

| Part | Quantum-resistant? |
| --- | --- |
| Your wallet address and its SOL and tokens | **Yes**: a PDA, moved only by a Falcon-512 signature |
| Your vector account | **Yes** |
| Relayer / your own fee wallet | No (Ed25519). Keep only fee money in it; it cannot move your funds |
| Wallets you send to, and the apps you use | No, until Solana's own post-quantum upgrade |
| **The Vector program itself** | **Only once its upgrade authority is removed or moved.** See below |

**The upgrade authority matters more for a wallet than for the token.** The deployment this repo points at, `EuyAVczcqD22LQyUHXjrz4jGehsccHUARTTSWfj1oz8m` (devnet and mainnet), is upgradeable, and its authority is an Ed25519 wallet. Whoever holds that key, or a quantum computer that recovers it, could upgrade Vector and move every wallet's funds. Before inviting real users, either make the program immutable (`solana program set-upgrade-authority <ID> --final`) or hand the authority to a Falcon-512 vector account, so upgrades themselves need a Falcon signature. Until then, treat the wallet as a demo.

Also: the Mini App is web code served by the bot. A compromised server could serve a page that steals phrases as they are typed. Host the built `app/dist` from this public repo (Vercel or similar) and keep the bot server minimal.

## Quick start

Needs Node 22+.

```bash
git clone --recursive https://github.com/naps000/Quantum-Resist-Solana-Wallet
cd Quantum-Resist-Solana-Wallet
npm install          # also pins the Vector program ID from vector.config.json
npm test
```

### CLI

```bash
npx tsx src/cli.ts create                         # 24 words + keys/wallet.keystore.json
npx tsx src/cli.ts address
npx tsx src/cli.ts init      --rpc https://api.devnet.solana.com --fee-wallet ~/.config/solana/id.json
npx tsx src/cli.ts balance
npx tsx src/cli.ts send --to <ADDRESS> --amount 0.1
npx tsx src/cli.ts send --to <ADDRESS> --amount 5 --mint <MINT>
npx tsx src/cli.ts sweep                          # stray SOL on the vector account -> wallet address
```

`--fee-wallet` is any Solana CLI keypair. It pays fees (and the one-time 0.0085 SOL rent in `init`) but holds no authority over the wallet.

### Telegram bot

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Make a relayer wallet and fund it with a little SOL: `solana-keygen new -o keys/relayer.json`.
3. `cp .env.example .env` and fill in `BOT_TOKEN`, `PUBLIC_URL`, `RPC_URL`, `RELAYER_KEYPAIR`.
4. `npm run build:app && npm run bot`

Telegram only opens Mini Apps over HTTPS. Locally, run `cloudflared tunnel --url http://localhost:8787` and use its URL as `PUBLIC_URL`. In production, put the bot behind TLS, or host `app/dist` on Vercel, set `<meta name="qrw-api">` in `app/index.html` to the bot's origin and `CORS_ORIGIN` on the bot.

Commands: `/start`, `/wallet`, `/balance`, `/address`, `/security`. The bot also messages users when SOL arrives.

### Try the Mini App without Telegram or SOL

```bash
npm run build:app
npx tsx scripts/miniapp-mock-server.ts            # http://localhost:8788
```

A stand-in for the bot and RPC. Its `/api/relay` runs the real relay rules and the Vector SDK's offline Falcon verifier on what the page signed.

## Layout

| Path | What |
| --- | --- |
| `src/core/` | Shared by CLI, bot and Mini App: phrase and key derivation, keystore, wallet transactions, relay rules |
| `src/cli.ts` | `qrw` CLI |
| `src/bot/` | Telegram bot, relayer, Mini App API, read-only RPC proxy, Telegram `initData` check |
| `app/` | Mini App (plain TypeScript, bundled with esbuild into `app/dist`) |
| `vendor/vector` | Blueshift's Vector, pinned to the same commit as Quantum-Resistant-Token |
| `vector.config.json` | Vector program ID; `scripts/pin-program-id.mjs` writes it into the SDK on install |
| `test/` | Offline tests: derivation test vector, keystore, Falcon signatures checked as Vector checks them, relay attack cases, Telegram auth |

## Next steps

- Run the full flow on devnet (activate, send SOL, send a token, sweep) and add it as a CI job, like the token repo's devnet simulation.
- Move the Vector upgrade authority to a Falcon vault, or make the program immutable.
- Token names and logos in the Mini App (Metaplex / Token-2022 metadata).
- Optional: let users pay the activation rent themselves instead of the relayer fronting it.
- An audit before any meaningful amount of money goes through it.
