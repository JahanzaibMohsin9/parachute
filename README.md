# Parachute

**Price-touch cover for perp traders on Solana.** Tap "Protect this position" and pay a small premium. If the SOL price touches your liquidation price before the cover ends, a fully backed vault pays you a fixed USDC amount automatically. Pyth settles it. There's no claim and no proof of liquidation.

> Built for the Solana Foundation *Perps and Prediction Markets* hackathon (Dec 2026).
>
> **Try it on devnet: https://parachute-seven.vercel.app** (pick "Burner Wallet", tap "Get 100 test USDC", then Protect).

## Why

Perp traders on Phoenix and other venues get liquidated by short wicks, often while asleep. Centralized exchanges sell "perp protection" (Bybit Perp Protect, for example), but you can only use it there. Parachute brings the same idea on-chain:

- **In your wallet, for any venue.** The cover is keyed to a price, not a venue account, so it works next to a Phoenix position opened in Solflare.
- **Instant and automatic.** Anyone can post a verified Pyth update that shows the touch, and the payout goes straight to the trader in the same transaction.
- **Fully backed.** The program refuses cover the vault can't pay and refuses withdrawals that would leave cover unbacked.

## How it works

```
Trader ──quote request──▶ Quote API (prices the touch probability, signs the quote)
   │
   └─ one wallet approval:
        1. post a fresh, fully verified Pyth SOL/USD update   (Pyth Receiver)
        2. ed25519 check of the signed quote + buy_cover        (Parachute)
        3. close the temporary Pyth accounts (rent back)

Keeper (anyone) ── streams Pyth ── price touches trigger inside the window?
   └─ post that exact signed update + trigger ──▶ vault pays the owner
```

### Why it triggers on a price touch, not a proven liquidation

A Solana program can't read past transactions. A closed perp position also looks the same on-chain whether the trader closed it or it was liquidated. So Parachute is a **one-touch digital**: it pays if the Pyth price reaches the trigger (normally your liquidation price) during the window. This has two good side effects:

- No oracle for "was I liquidated?" is needed. A signed Pyth update is the proof.
- No moral hazard. Buying cover and then getting yourself liquidated on purpose gains nothing.

### Pricing

The premium is the payout times the touch probability from the reflection principle, `P = 2·N(−|ln(trigger/spot)| / (σ√T))`, plus a load (25% by default) and a $0.25 floor. Cover with more than a 50% chance of paying isn't sold. See [sdk/src/pricing.ts](sdk/src/pricing.ts).

## Program

[programs/parachute/src/lib.rs](programs/parachute/src/lib.rs) is built with Anchor 1.2.2 and the Pyth Solana Receiver SDK 2.0.

| Instruction | Who | What |
|---|---|---|
| `initialize` | admin | Config, USDC vault PDA, share mint PDA |
| `set_config` | admin | Pause, caps, quote signer |
| `deposit` / `withdraw` | underwriters | USDC in, shares out. Withdrawals are limited to free liquidity, and withdrawing still works while paused |
| `buy_cover` | trader | Verifies the signed quote and a fresh price safely away from the trigger, takes the premium and reserves the payout |
| `trigger` | anyone | Takes a verified Pyth update inside the window at or past the trigger and pays the owner. Works while paused |
| `expire` | anyone | After expiry plus a 10-minute grace period, releases the liability |
| `close_policy` | owner | Reclaims rent from a settled policy |

## Threat model and mitigations

| Risk | Mitigation |
|---|---|
| Forged or edited quote (a cheaper premium) | Quotes are signed by the quote key. The program checks that the previous instruction is a native ed25519 verification of exactly `domain ‖ config ‖ borsh(quote)` by that key, with every offset inside the same instruction. |
| Quote replay | The policy PDA is seeded by `(buyer, nonce)`, so a second use fails at `init`. Quotes also expire (`valid_until`) and name their buyer. |
| Buying cover that's already touched (posting an older price during a crash) | `buy_cover` requires a fully verified Pyth price at most `max_price_age_secs` (20s) old that is at least `min_distance_bps` (1% by default; the devnet demo runs at 0.5%) from the trigger on the safe side. To exploit this, the price would have to move further than that inside those 20s, and the payout is still capped per policy. Shorten the age or widen the distance to tighten it further. |
| Fake or weak price data | `Account<PriceUpdateV2>` enforces Pyth Receiver ownership. The program requires `VerificationLevel::Full`, the configured feed id and a matching exponent. |
| A touch from before the cover started | `trigger` requires `start_ts ≤ publish_time ≤ expiry_ts`. |
| A late touch racing `expire` | `trigger` accepts an in-window update until 10 minutes after expiry. `expire` only works after that. |
| Payout redirected to someone else | The payout account must be a USDC token account owned by the policy owner (`token::authority = policy.owner`). |
| Vault insolvency | Each policy is capped (`max_payout`). Total liability is capped at `max_liability_bps` of the vault. TVL is capped. Withdrawals can't touch reserved liability. |
| Share inflation on the first deposit | The admin seeds the first deposit. A deposit that rounds to zero shares is rejected. |
| Admin key | It can pause, change caps and rotate the quote signer. It cannot move vault funds or block payouts and withdrawals. The upgrade authority should be a multisig before real TVL. |

**Known limits for the hackathon build:**
- Payouts need someone to post the touching price. The keeper does it live in seconds. After a disconnect or restart, it backfills the missed seconds from Pyth Benchmarks, which returns the signed update for every second of a 60-second window in one request (up to `BACKFILL_MAX_SECS`, 1 hour by default; a 30-minute gap takes about two minutes). Hermes' own per-second history endpoint allows only about 10 requests a minute, too few to scan a gap. So a touch is missed only if every keeper is down for longer than that, or stays down until the cover's 10-minute grace period after expiry has passed.
- One market (SOL/USD).
- Fixed volatility in pricing.
- The quote signer is a hot key on the web server.
- Not audited.

Keep the caps small.

## Repo layout

```
programs/parachute/   Anchor program and host unit tests (cargo test)
sdk/                  TypeScript client: encoders, PDAs, quotes, pricing, Pyth tx builders
tests/                LiteSVM end-to-end tests against the compiled .so
keeper/               Streams Pyth, triggers payouts, expires finished cover, backfills gaps from Pyth Benchmarks,
                      backs off failed triggers, keeps a small keep-alive RPC pool (public RPCs cap new
                      connections per IP), self-heals that pool and logs a heartbeat every 5 minutes
web/                  Next.js app (Protect / Your cover / Underwrite), quote API, devnet faucet
scripts/setup.ts      Initialize the program and seed the vault (devnet)
scripts/deploy-program.ts   Resumable loader-v3 deploy (Solana CLI 3.x can't read SBPF v3)
scripts/e2e-devnet.ts       The app's buy flow against live devnet, with a keypair wallet
scripts/show-policy.ts      A policy's terms and status, and a payout tx's USDC movements
```

## Run it

Prerequisites: Node 20+ (22+ for the end-to-end tests), Rust, Docker (for the Solana build tools), and a **Pyth Hermes API key**. Hermes needs one since Pyth's Aug 2026 upgrade; get it at Pyth Terminal.

**Build for SBPF v3.** Since early December 2026, devnet rejects new SBPF v0, v1 and v2 deployments (SIMD-0500; the loader logs "Detected sbpf_version required by the executable which are not enabled"). Build with platform-tools v1.58 and `--arch v3`, as below. Mainnet still accepts older versions, but v3 is active there too.

```bash
npm install

# Host unit tests (Rust logic + TypeScript SDK)
cargo test --lib
npm run test:unit

# Build the program and run the end-to-end tests (in the Anchor image)
docker run --rm -v "$PWD:/work" -v parachute-target:/cache/target -w /work solanafoundation/anchor:v1.0.2 \
  bash -lc 'export CARGO_TARGET_DIR=/cache/target && cd programs/parachute && cargo build-sbf --tools-version v1.58 --arch v3 --sbf-out-dir /work/target/deploy'

# End-to-end tests run an SBPF v1 build of the same source, because LiteSVM 0.8
# can't load v3. Build it to target/test/:
docker run --rm -v "$PWD:/work" -v parachute-target-v1:/cache/target -w /work solanafoundation/anchor:v1.0.2   bash -lc 'export CARGO_TARGET_DIR=/cache/target && cd programs/parachute && cargo build-sbf --tools-version v1.58 --arch v1 --sbf-out-dir /work/target/test'
# LiteSVM needs Node 22+ on Linux or macOS (Node 20 aborts with
# std::bad_alloc inside the addon, and there's no Windows binary). On Windows:
# (copies the repo inside the container so your Windows node_modules stays untouched)
docker run --rm -v "$PWD:/src:ro" node:24-slim bash -c 'mkdir /p && cd /src &&
  tar --exclude=./node_modules --exclude=./web/node_modules --exclude=./web/.next --exclude=./target/release --exclude=./target/debug -cf - . | (cd /p && tar -xf -) &&
  cd /p && npm ci --workspace sdk --include-workspace-root && npm run test:program'
```

### Devnet

The devnet RPC faucet is closed, so fund the admin key (about 4 SOL) at https://faucet.solana.com first. Then `scripts/deploy-devnet.ps1` (Windows) runs both steps below. By hand:

```bash
# keys/ holds program.json (program id), admin.json, quote-signer.json and buffer.json (gitignored)
# Solana CLI 3.x can't parse SBPF v3 ELFs, so deploy with the bundled web3.js deployer.
# It's resumable, throttles itself for the public RPC, verifies the buffer before
# deploying, and upgrades the program if it already exists.
npx tsx scripts/deploy-program.ts --url https://api.devnet.solana.com
RPC_URL=https://api.devnet.solana.com npx tsx scripts/setup.ts

cp web/.env.example web/.env.local     # set HERMES_API_KEY
npm run dev                            # http://localhost:3000

KEEPER_KEYPAIR=keys/admin.json HERMES_API_KEY=... RPC_URL=https://api.devnet.solana.com npm run keeper
```

The keeper needs any key with a little SOL for fees (triggering is permissionless; it never needs admin rights). The public RPC rate-limits per IP, so keepers on one machine share one budget: run one there, and a dedicated RPC for anything beyond a demo.

On devnet the wallet menu also offers a **Burner Wallet**: an in-browser devnet key, so anyone can try the whole flow without setting up a devnet wallet. Unlike the stock adapter, it is kept in localStorage (`web/src/lib/burner.ts`), so a refresh keeps the same address, the cover bought with it and any payout made to it. The app shows a **Get 100 test USDC** button, which also tops up near-empty wallets with 0.05 devnet SOL for fees. The test mint's authority is a separate faucet key (`keys/faucet.json`, created by setup), so the admin key never needs to be on a web host.

### Mainnet

Mainnet deployment uses real SOL and USDC, so the owner does it themselves:

1. Deploy with an upgrade authority you control.
2. Run `scripts/setup.ts` with `USDC_MINT=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v SEED_USDC=0` and small caps.
3. Deposit liquidity from the Underwrite tab.

## Demo script (3 minutes)

1. **The problem (20s).** A Phoenix SOL long at 10x shows its liquidation price. "One wick and it's gone."
2. **Protect it (60s).** Open Parachute in Solflare (or pick the Burner Wallet and tap the faucet) and paste the liquidation price. The app quotes, for example, "pay $3.98, get $50 if SOL touches $57.22 in 24h, 6.4% chance" (a 10x long from $61.86; real numbers from the devnet run). Approve once. Four transactions land: the verified Pyth price is posted (two), the cover is bought, and the temporary accounts' rent is reclaimed.
3. **The wick (60s).** Before recording, buy two or three 1-hour covers with triggers about 0.6% from the price (devnet runs with `min_distance_bps` at 0.5%, so the app allows it, and each has roughly an even chance of touching within the hour). Keep the keeper running. When SOL touches one, the keeper logs `TOUCH`, then `PAID`, and the policy flips to **Paid at $X** with an explorer link. No claim was filed. As a backup, show the LiteSVM test `trigger: only a verified, in-window touch pays`.
4. **Why Solana (20s).** Pyth updates every 400ms with cheap verification, payouts land the same minute, and it lives in the wallet next to Phoenix.
5. **Underwriters (20s).** The vault tab shows TVL, backed liability, utilization and share price. Premiums accrue to LPs, and the program enforces full backing.

## Status

| Check | Result |
|---|---|
| Rust unit tests (logic, ed25519 parsing, discriminators, quote vector) | passing |
| SDK unit tests (byte-identical quote encoding vs Rust, pricing, layouts) | passing |
| LiteSVM end-to-end suite against the compiled program (11 tests: buy, 10 kinds of rejected quote, caps, withdraw limits, trigger, short side, expiry and grace, pause, solvency) | passing (Node 24, SBPF v1 build of the same source) |
| Next.js production build and type check | passing |
| Devnet deployment (SBPF v3) | live: `E7qgczEZw2PqkaKGxVRRoiysrcMW5dmVqScoYv3WFxJf`, test USDC mint `7YLyAZydt63nMszHfQtMCpFLTTtt16ZgxHRAQ9i6vWKj` |
| Live devnet flow, scripted (`scripts/e2e-devnet.ts`) | passing: faucet, unsigned preview quote, signed quote, verified Pyth post, `buy_cover`, rent reclaim, and a `trigger` at the live price refused with `NotTouched` |
| Live devnet flow, in the browser with the burner wallet | passing: faucet (USDC and gas), quote, a too-likely trigger refused with its odds, Protect (4 transactions from one click), Your cover, deposit, withdraw-all, the same burner address after reloads. Then the full loop: a $20, 1-hour cover bought in the browser at a $60.78 trigger for $11.06, SOL touched $60.74, the keeper paid it, and Your cover flipped to **Paid at $60.74** with the balance at $108.94 ($100 − $11.06 + $20) |
| Live payout on devnet, no claim filed | passing: a 1-hour long cover paying $10 if SOL ≤ $61.5616 (policy `3qdgXTiKt6NWFwe69m48kzjF2UTRpw7JJZD7EHwp9fYc`). Pyth published $61.5091 at 21:58:50 UTC on 6 Dec 2026; the keeper posted it, triggered and was paid out within 5 seconds: [payout tx](https://explorer.solana.com/tx/43VCQZfSm73B4MMzLpquC9UpEUpbQssF6kHKkoGwQdYLvYDVegwDDMJxmiH4hFjzsG1SmidSEGBRoNZ2kVLWmApB?cluster=devnet), $10.00 from the vault to the owner. Check it with `npx tsx scripts/show-policy.ts 3qdgXTiKt6NWFwe69m48kzjF2UTRpw7JJZD7EHwp9fYc 43VCQZfS…` |
| Keeper on devnet | passing: streams Pyth; paid four live touches (above; `B9R7X…` at $61.4339 vs $61.4506; and two browser covers at $60.74, retried after a network drop expired the first attempt); expired finished covers after their grace period; backfilled a 30-minute gap (1,804 seconds, none missing) after a restart |
