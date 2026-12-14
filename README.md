# Parachute

**Liquidation cover for perp traders on Solana.** Pick your liquidation price and pay a small premium. If SOL touches that price before the cover ends, a fully backed vault pays you a fixed amount in USDC, automatically. Pyth settles it on-chain. There is no claim to file.

**[Try it on devnet →](https://parachute-seven.vercel.app)** No wallet setup needed: tap **Try it free in 30 seconds** (an in-browser burner wallet, funded with 100 test USDC and a little devnet SOL), then **Protect**.

**[Watch the 3-minute demo →](https://youtu.be/xQjngR_6MAM)** The live app, and a real payout filmed as it happened.

| | |
|---|---|
| Track | Perps & Prediction Markets (Solana hackathon, Dec 2026) |
| Status | Live on devnet: program [`E7qgcz…FxJf`](https://explorer.solana.com/address/E7qgczEZw2PqkaKGxVRRoiysrcMW5dmVqScoYv3WFxJf?cluster=devnet), web app on Vercel, keeper paying touches against real Pyth prices (a scheduled sweep, [below](#the-keeper)) |
| Demo video | [youtu.be/xQjngR_6MAM](https://youtu.be/xQjngR_6MAM) (2:49) |
| Proof | 5 covers paid out automatically on real SOL price moves, most within ~5–6 seconds of the Pyth update ([below](#proof-it-works)) |
| Tests | 38 passing: 12 Rust unit tests, 13 SDK tests, 13 end-to-end tests against the compiled program |
| Stack | Anchor 1.2.2 (SBPF v3), Pyth Solana Receiver 2.0, ed25519 precompile, TypeScript SDK, Next.js 16 |

## The problem

A leveraged trader can be right about direction and still lose everything to a two-minute wick. The price spikes through the liquidation level, the position is closed, and an hour later the price is back. It happens most often when the trader is asleep.

Centralized exchanges sell protection against this, but only for positions on their own platform. Traders on Solana perp venues such as Phoenix have nothing comparable.

## The solution

Parachute sells **one-touch cover** on the SOL/USD price:

1. **Protect.** The trader enters their liquidation price (or the app estimates it from entry and leverage), a payout and a window. The app shows the chance of a touch and the premium. One wallet approval buys the cover.
2. **Watch.** A keeper streams Pyth prices. Anyone can run one, because triggering is permissionless.
3. **Get paid.** When a verified Pyth price inside the window reaches the trigger, the keeper posts that exact signed update and calls `trigger`. The program checks it and pays the owner from the vault in the same transaction.

Underwriters deposit USDC into the vault, receive shares, and earn the premiums. The program refuses any cover the vault cannot fully back.

### Why a price touch instead of proof of liquidation

A Solana program cannot read past transactions, and a closed position looks the same whether the trader closed it or was liquidated. A price touch solves both problems:

- **No liquidation oracle.** A Wormhole-verified Pyth update is the proof, and anyone can post it.
- **No moral hazard.** Getting yourself liquidated on purpose earns nothing; only the market price matters.
- **Works with any venue.** The cover is tied to a price, not to an account on one exchange, so it sits in the wallet next to a Phoenix position.

### Why not just lower leverage?

Lower leverage also survives wicks, but it ties up more margin for as long as the position is open, and it shrinks the gain on every move. Cover is bought for a window: a CPI print, an FOMC meeting, a thin weekend, a night asleep. The trader keeps their leverage for the trade, and if a wick takes the position, the payout is capital to get back in. The app shows the chance of a touch next to the premium, so when a touch is likely the cost says so, and lowering leverage is the cheaper choice.

## Why Solana

- **Pyth publishes every 400ms** and verifying a signed update on-chain is cheap, so the payout can follow a wick within seconds instead of going through a claims process.
- **Cheap transactions** keep the fees for a four-transaction purchase (post price, verify, buy, reclaim rent) under a cent, which makes small, short covers viable.
- **Permissionless settlement.** No trusted party decides whether a policy pays; the program checks the signed price itself.

## How it works

```mermaid
flowchart TD
    T(["Trader"]) -->|"1. trigger, payout, window"| Q["Quote API<br/>prices the touch, signs the quote"]
    Q -->|"2. signed quote"| T
    T -->|"3. one wallet approval"| BUY["Post a fresh Pyth price,<br/>ed25519 quote check + buy_cover"]
    BUY -->|"premium in, payout reserved"| V[("USDC vault")]
    U(["Underwriters"]) -->|"deposit USDC for shares"| V
    P["Pyth price stream"] --> K["Keeper<br/>(anyone can run one)"]
    K -->|"4. price touches the trigger"| TR["Post that signed price<br/>+ trigger"]
    TR -->|"program verifies the touch"| V
    V -->|"5. USDC payout, same transaction"| T
```

### Pricing

The premium is the payout times the probability that the price touches the trigger before expiry. This uses the reflection principle for a driftless random walk: `P = 2·N(−|ln(trigger/spot)| / (σ√T))`. A load (25% by default) is added, the premium is never below 1% of the payout (at least $0.25), and cover with more than a 50% chance of paying is not sold. See [`sdk/src/pricing.ts`](sdk/src/pricing.ts).

σ is the higher of an 80% floor and SOL's realized volatility over the last 24 hours and 7 days, measured from public hourly SOL-USD candles and refreshed every 15 minutes, so premiums rise when the market gets rough. The app shows which figure each quote used.

What $100 of cover costs on a SOL long at the 80% floor (chance of a touch in brackets):

| Leverage | Liquidation distance | 1 hour | 6 hours | 24 hours | 3 days |
|---|---|---|---|---|---|
| 3x | 30.8% | $1.00 (0.0%) | $1.00 (0.0%) | $1.00 (0.0%) | $1.00 (0.0%) |
| 5x | 17.5% | $1.00 (0.0%) | $1.00 (0.0%) | $1.00 (0.0%) | $1.00 (0.8%) |
| 10x | 7.5% | $1.00 (0.0%) | $1.00 (0.0%) | $7.83 (6.3%) | $35.31 (28.2%) |
| 20x | 2.5% | $1.00 (0.3%) | $28.33 (22.7%) | not sold | not sold |

Cover is cheap where a touch is unlikely and expensive where it is likely, which is the point: a 10x trader holding through a volatile day pays about 8% of the payout for a backstop. In a week when SOL's realized volatility is near 120%, the same 24-hour cover costs about $29. Regenerate the table with `npx tsx scripts/pricing-table.ts`.

The quote server signs each quote. The program verifies that signature with Solana's native ed25519 precompile, so the server can set the price but cannot change anything else about the policy.

## Proof it works

These policies were paid by the keeper on devnet on 6 and 7 Dec 2026, against real SOL/USD prices from Pyth, with no claim filed. Each link is the payout transaction.

| Policy | Cover | Pyth price at touch | Paid | Payout transaction |
|---|---|---|---|---|
| [`3qdgXT…`](https://explorer.solana.com/address/3qdgXTiKt6NWFwe69m48kzjF2UTRpw7JJZD7EHwp9fYc?cluster=devnet) | $10 if SOL ≤ $61.5616 (premium $6.03) | $61.5091 | $10 USDC | [43VCQZ…](https://explorer.solana.com/tx/43VCQZfSm73B4MMzLpquC9UpEUpbQssF6kHKkoGwQdYLvYDVegwDDMJxmiH4hFjzsG1SmidSEGBRoNZ2kVLWmApB?cluster=devnet) |
| [`B9R7Xo…`](https://explorer.solana.com/address/B9R7XofyDS4X2zgihfLNj4SSmch3qJwtvSJ3E6GSEE4U?cluster=devnet) | $10 if SOL ≤ $61.4506 (premium $6.02) | $61.4339 | $10 USDC | [2t6U63…](https://explorer.solana.com/tx/2t6U63P63XmTcX2ce96aRMRZuNuGWoHdsdNEmfNcAjggPVhzGMT74DDDJym9AWgFFd8ZAKsRveSPUCQQi2jzqe4J?cluster=devnet) |
| [`BDN2yW…`](https://explorer.solana.com/address/BDN2yWPLfUnAXHY9Fdc2BQum2w6j3MTao1TZMrFMfTQz?cluster=devnet) | $20 if SOL ≤ $60.78 (premium $11.06), bought in the web app | $60.74 | $20 USDC | [pWZ73e…](https://explorer.solana.com/tx/pWZ73e9VeCx1gzDxSbkCPrp1fj2Zog2VM7C5kkXbq4nZMjuTLfch32QioTQ3gbZpbMfMnTiRzBhvjnhWPncYC6y?cluster=devnet) |
| [`CMFyUk…`](https://explorer.solana.com/address/CMFyUkcuhB4JtqHrWE1iRLebs3hgex8BEH5q1fUXfY8q?cluster=devnet) | $20 if SOL ≤ $60.82 (premium $12.46), bought in the web app | $60.74 | $20 USDC | [2Rs5zE…](https://explorer.solana.com/tx/2Rs5zEYjG3FpqeUYAdBzwkaPwrxxt7aFYsvV9bfWpBh1scrSNUD2uMXwmH62ZFZJrAbWnSkQdcMXcP38tTfXAG51?cluster=devnet) |
| [`7K9ayR…`](https://explorer.solana.com/address/7K9ayRCLzGdwzxMX86Ts7rnM3VzdSAeSy6wvGFNxZyV5?cluster=devnet) | $10 if SOL ≤ $60.30 within 1 hour (premium $5.66), bought in the web app, [filmed](https://youtu.be/xQjngR_6MAM?t=80) | $60.2952 | $10 USDC | [4Y6ua5…](https://explorer.solana.com/tx/4Y6ua54NvzKDfyQ3dvUm9suAPfT1vzAWivUxbh5uQHJVgtjbEEYPqgnNCYkbQ8RXnpcLYBDo5VejJz3VuUSGR766?cluster=devnet) |

After the `BDN2yW…` payout, the app showed the policy as **Paid at $60.74** and the trader's balance as $108.94 ($100 − $11.06 premium + $20 payout). The keeper also expired finished covers after their grace period, and after a restart it re-checked every second of a 30-minute gap (1,804 prices, none missing).

These are demo setups: the covers were bought 0.6–1% from the price so that a payout would happen while testing, which is why the premiums are high (a touch was likely). Devnet runs with a 0.5% minimum distance for this reason; the default is 1%. The live app lists every payout as it happens, with its transaction, under **Recent payouts**.

To check any policy yourself: `npx tsx scripts/show-policy.ts <policy> [payout tx]`. To see the deployed program refuse out-of-bounds admin settings (simulated, nothing sent): `npx tsx scripts/check-bounds.ts`.

## Security

The program assumes the quote server, the keeper and every caller may be wrong or hostile, and checks everything that moves money.

| Risk | Mitigation |
|---|---|
| Forged or edited quote | The previous instruction must be a native ed25519 verification of exactly `domain ‖ config ‖ borsh(quote)` by the configured quote key, with every offset inside that instruction. |
| Quote replay | The policy account is derived from `(buyer, nonce)`, so a second use fails. Quotes also expire and name their buyer. |
| Buying cover after the touch (posting an old price during a crash) | `buy_cover` requires a fully verified Pyth price at most 20s old and at least 1% (devnet demo 0.5%) on the safe side of the trigger. The payout is also capped per policy. **Residual risk:** inside that 20s window, a buyer who sees the market fall can still post the slightly older price. The minimum distance, the confidence check and the per-policy cap limit what that is worth. A quote also stays valid for 75 seconds, so a buyer can hold one and buy only if the price moves toward the trigger in that time; the same limits apply. The fix, on the roadmap, is to sign the spot price into the quote and require the on-chain price at purchase to be at least as far from the trigger. |
| Fake or weak price data | The price account must be owned by the Pyth Receiver, fully verified (`VerificationLevel::Full`), for the configured feed and exponent. Pyth's confidence interval must be within 2% of the price to sell cover and within 5% to pay it, so a print the publishers disagree on can't settle money. The keeper skips such prices and waits for the next one. |
| A touch from before the cover started | `trigger` requires `start ≤ publish_time ≤ expiry`. |
| A late touch racing `expire` | `trigger` accepts an in-window price until 10 minutes after expiry; `expire` only works after that. |
| Payout sent to someone else | The payout account must be a USDC account owned by the policy owner. |
| Vault insolvency | Caps on payout per policy, total liability as a share of the vault, and TVL. Withdrawals cannot touch reserved liability. |
| Tying up the vault with cheap cover | The vault can only back so much at once, so the quote server keeps one buyer from filling it: far-away cover still costs at least 1% of the payout, and one wallet can hold at most 5 active covers and $300 of payouts. On devnet the faucet is rationed per wallet, per IP and globally (counted from its own on-chain history). |
| First-deposit share inflation | The admin seeds the first deposit, and a deposit that rounds to zero shares is rejected. |
| Admin key | It can pause new cover, change caps and rotate the quote signer. The program bounds the risk settings: prices at most 60s old, cover at least 0.25% from the trigger, and liability at most 100% of the vault. It has no instruction to move vault funds, block payouts or block withdrawals. It is still trusted with pricing: through a quote signer it controls, it could sell itself underpriced cover, limited by the per-policy and liability caps. A multisig comes before mainnet. |
| Reusing a quote | A quote can be used again only after its policy has been settled and closed, within the quote's 75-second life. It still needs a fresh price safely away from the trigger, so this only buys the same cover again at the quoted price. |
| Underwriters exiting before a payout | Underwriters can withdraw unreserved USDC at any time. One who sees a payout coming could leave at the pre-payout share price and shift that loss to the others. A withdrawal delay is on the roadmap. |

### Program instructions

| Instruction | Caller | What it does |
|---|---|---|
| `initialize` | admin | Creates the config, the USDC vault and the share mint |
| `set_config` | admin | Pause, caps (within the program's bounds), quote signer |
| `deposit` / `withdraw` | underwriters | USDC in for shares, or shares back for USDC (limited to unreserved funds; works while paused) |
| `buy_cover` | trader | Verifies the signed quote and a fresh price, takes the premium, reserves the payout |
| `trigger` | anyone | Verifies an in-window touch and pays the owner (works while paused) |
| `expire` | anyone | Releases the reserved payout after expiry plus the 10-minute grace period |
| `close_policy` | owner | Reclaims rent from a settled policy |

## The keeper

[`keeper/`](keeper/src/index.ts) pays touched cover and expires finished cover. It runs in two modes:

- **Streaming** (`npm run keeper`): follows Pyth prices live and pays a touch within seconds. This is how the four payouts [above](#proof-it-works) were made.
- **Sweep** (`KEEPER_ONCE=1`): checks every second since the last sweep against signed Pyth Benchmarks updates, pays what was touched, then exits. The devnet deployment runs it [about once a minute on GitHub Actions](.github/workflows/keeper.yml), so there is no server to keep up and payouts land within minutes. A touch stays payable until 10 minutes after the cover ends, and a late or failed run is re-checked by the next one.

It is built to keep paying through real-world failures:

- **It works without a Pyth API key.** If Hermes or Benchmarks refuse or fail, the app and the keeper use Pyth's [sponsored price accounts](sdk/src/pyth.ts) on Solana instead. The program checks them exactly like a price we post: same owner, full verification, feed, confidence and age.
- **Missed seconds are recovered.** After a restart or a dropped stream it re-checks every second it missed (up to an hour) using Pyth Benchmarks, which returns a signed update for each second of a one-minute window per request.
- **Failed payouts are retried** with backoff on the next touching price, and if the Parachute transaction fails after the price was posted, the temporary price accounts are still closed and their rent reclaimed.
- **It runs anywhere, with no special rights.** `trigger` and `expire` are permissionless, so the keeper needs only a key with a little SOL for fees (this deployment's has its own key, not the admin's), and any number of keepers can run at once.

## Repository

```
programs/parachute/   Anchor program and Rust unit tests
sdk/                  TypeScript client: encoders, PDAs, quotes, pricing, Pyth transaction builders
tests/                End-to-end tests (LiteSVM) against the compiled program
keeper/               Price watcher that triggers payouts and expires finished cover
web/                  Next.js app (Protect, Your cover, Underwrite), quote API, devnet faucet
scripts/              Deploy, setup, live devnet end-to-end run, policy inspector
```

## Run it yourself

Prerequisites: Node 22+, Rust, Docker (for the Solana build tools), and a Pyth Hermes API key (required by Hermes since Aug 2026; available from Pyth).

```bash
npm install

# Unit tests
cargo test --lib
npm run test:unit

# Build the program for SBPF v3 (required by devnet since SIMD-0500)
docker run --rm -v "$PWD:/work" -v parachute-target:/cache/target -w /work solanafoundation/anchor:v1.0.2 \
  bash -lc 'export CARGO_TARGET_DIR=/cache/target && cd programs/parachute && cargo build-sbf --tools-version v1.58 --arch v3 --sbf-out-dir /work/target/deploy'

# End-to-end tests use an SBPF v1 build of the same source (LiteSVM 0.8 cannot load v3)
docker run --rm -v "$PWD:/work" -v parachute-target-v1:/cache/target -w /work solanafoundation/anchor:v1.0.2 \
  bash -lc 'export CARGO_TARGET_DIR=/cache/target && cd programs/parachute && cargo build-sbf --tools-version v1.58 --arch v1 --sbf-out-dir /work/target/test'
npm run test:program   # Linux or macOS; on Windows run it inside a node:24 container
```

Deploy to devnet and run the app:

```bash
# keys/ (gitignored) needs admin.json, quote-signer.json and program.json (solana-keygen new -o ...).
# For your own program id, put program.json's address in declare_id! (programs/parachute/src/lib.rs)
# and PROGRAM_ID (sdk/src/constants.ts), then rebuild. Fund admin.json with ~4 devnet SOL
# (https://faucet.solana.com). Solana CLI 3.x cannot read SBPF v3 files, so the repo includes
# a resumable web3.js deployer.
npx tsx scripts/deploy-program.ts --url https://api.devnet.solana.com
RPC_URL=https://api.devnet.solana.com npx tsx scripts/setup.ts

cp web/.env.example web/.env.local     # add HERMES_API_KEY
npm run dev                            # http://localhost:3000

npx tsx scripts/fund-keeper.ts        # creates keys/keeper.json and funds it from the admin key
KEEPER_KEYPAIR=keys/keeper.json HERMES_API_KEY=... RPC_URL=https://api.devnet.solana.com npm run keeper
# or one sweep and exit, as the GitHub Actions workflow does: add KEEPER_ONCE=1
```

On devnet the app offers a **Burner Wallet** (an in-browser key that survives a refresh) and a **Try it free** button that connects it and sends 100 test USDC plus a little devnet SOL for fees.

## Limits and roadmap

This is a hackathon build: unaudited and capped. Known limits:

- One market (SOL/USD). Volatility comes from exchange candles because Pyth offers no candle API; the touch itself is always settled on Pyth.
- The quote signer is a hot key on the web server. A compromised signer could sell underpriced cover, but only within the per-policy and total liability caps.
- A payout needs a keeper online within an hour of the touch, or before the cover's grace period ends.
- **The devnet demo currently runs on that fallback.** After submissions closed, our Pyth API key lost access to SOL/USD, so on 14 Dec 2026 we added it to restore the demo. Those accounts update about every 15–40 seconds rather than every 400ms, so a purchase may wait for the next update, and a wick that comes and goes between two updates may not pay. With Hermes and Benchmarks access, every second is checked.
- Basis risk: cover follows Pyth's SOL/USD price, not your venue's mark price. It can pay when your position survives, or not pay when a venue's own price wicks further than Pyth's. Set the trigger with a margin.

Next:

- More markets (BTC, ETH, then any Pyth feed), with volatility measured by the keeper from the Pyth prices it already streams.
- A "Protect" button inside perp venues and wallets through Solana Actions.
- A withdrawal delay for underwriters, and the quoted spot price checked on-chain at purchase.
- Upgrade authority behind a multisig, an audit, then mainnet with small caps.

## License

[MIT](LICENSE)
