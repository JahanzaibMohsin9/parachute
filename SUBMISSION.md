# Parachute: submission kit

Copy for the hackathon form, plus the checklist of what's left to do before Tue 8 Dec, 4pm ET.

## One-liner

Parachute pays perp traders in USDC, automatically and within the minute, if SOL touches their liquidation price. Pyth settles it, a fully backed vault pays it, and no claim is needed.

## Problem

Perp traders lose positions to short wicks, often while they sleep. A 2-minute spike to the liquidation price wipes out a trade that would have been fine an hour later. Centralized exchanges sell "perp protection" for this, but only inside their own walls. On-chain traders on Phoenix and elsewhere have nothing.

## What we built

- **A Solana program (Anchor)** that sells one-touch cover:
  - The trader picks a trigger (their liquidation price), a payout and a window, and pays a premium.
  - If a fully verified Pyth price inside the window touches the trigger, anyone can post that price, and the program pays the owner in the same transaction.
- **A quote server** that prices each cover from the touch probability (reflection principle) and signs it. The program checks the signature with the native ed25519 precompile, so it trusts the premium and nothing else.
- **An underwriter vault.** LPs deposit USDC for shares and earn premiums. The program refuses cover the vault can't fully back, and refuses withdrawals that would leave cover unbacked.
- **A keeper** that streams Pyth and pays out touches automatically. After any outage it backfills every missed second from Pyth Benchmarks (signed updates, 60 seconds per request), so a wick it didn't see live still pays. Triggering is permissionless, so anyone can run it.
- **A web app** (Next.js, works in the Solflare and Phantom in-app browsers, and on devnet offers a one-click burner wallet plus a faucet that also covers gas, so judges can try it with zero setup) with three parts:
  - "Protect this position": paste your liquidation price, see the chance and the price, approve once.
  - "Your cover": live status, payouts, rent reclaim.
  - "Underwrite": TVL, backed liability, deposits and withdrawals.

## Why it has to be on Solana

- Pyth publishes every 400ms, and verifying a signed update on-chain is cheap. The payout can follow a wick within seconds instead of a claims process.
- The cover sits in the trader's wallet next to their Phoenix position, and it pays to their wallet.
- Settlement needs no trusted party. The proof is a Wormhole-verified Pyth price that anyone can post.

## Why a price touch and not "proof of liquidation"

A Solana program can't read past transactions, and a closed position looks the same whether the trader closed it or got liquidated. So Parachute pays on a price touch. This removes the need for a liquidation oracle and removes the moral hazard: getting yourself liquidated on purpose earns nothing.

## How it is secured

The README has the full threat model. In short:

- Quotes are signed and domain-separated, bound to one buyer and one deployment, single-use and short-lived.
- At purchase, the price must be fully verified, at most 20s old and at least 1% from the trigger (0.5% on the devnet demo, so a short cover can touch on camera). This stops anyone buying cover that has already touched.
- A payout needs a fully verified Pyth price published inside the window. It can only go to a USDC account owned by the policy owner.
- The vault has caps: per-policy payout, total liability as a share of the vault, and TVL.
- 11 end-to-end tests run against the compiled program, including 10 kinds of rejected purchase.

## Judging fit

| Criterion | Parachute |
|---|---|
| Real user, real problem | Leveraged perp traders on Phoenix, inside Solflare. Wick liquidations are the most common complaint in perp trading. |
| Working end to end | Live on devnet with real Pyth prices. Verified in the browser: faucet, quote, buy (one click, four transactions), the cover list, LP deposit and withdrawal. Four covers paid out on devnet across three real SOL wicks, automatically, about 5 seconds after Pyth published the price (link below). One was bought in the browser with the burner wallet, and the app flipped it to "Paid at $60.74". |
| Why Solana | 400ms Pyth plus cheap verification means payouts land in the same minute. It lives in the wallet next to the position. |
| Execution | Tests on the compiled program, threat model, caps, honest limits. |
| One wedge | One market (SOL/USD), one product (touch cover), one button. |

## What's next after the hackathon

- More markets (BTC, ETH, then any Pyth feed).
- Volatility from Pyth's own data instead of a fixed σ.
- A "Protect" button inside Phoenix and Solflare via Solana Actions.
- An audit, then mainnet with small caps.

## Links (fill in)

- GitHub: https://github.com/JahanzaibMohsin9/parachute
- Live demo: https://parachute-seven.vercel.app (devnet; pick "Burner Wallet", tap "Get 100 test USDC", then Protect)
- Video (3 min, follow the script in README.md):
- Devnet program: `E7qgczEZw2PqkaKGxVRRoiysrcMW5dmVqScoYv3WFxJf` (https://explorer.solana.com/address/E7qgczEZw2PqkaKGxVRRoiysrcMW5dmVqScoYv3WFxJf?cluster=devnet)
- A live payout: SOL wicked to $61.5091 against a $61.5616 trigger, and the keeper paid $10 USDC from the vault about 5 seconds after Pyth published it, with no claim filed (https://explorer.solana.com/tx/43VCQZfSm73B4MMzLpquC9UpEUpbQssF6kHKkoGwQdYLvYDVegwDDMJxmiH4hFjzsG1SmidSEGBRoNZ2kVLWmApB?cluster=devnet)

## Checklist before submitting

1. Done: pushed to GitHub. `keys/`, `.env`, `.env.local`, `target/` and `node_modules` are gitignored (`web/.env.example` is meant to be pushed). Check `git status` before the first push.
2. Done: deployed to Vercel (project `parachute`, root `web`, Node 24, secrets stored as sensitive). To redeploy after changes: `vercel deploy --prod` from the repo root; `.vercelignore` keeps `keys/` and env files out of the upload. Set the env vars from `web/.env.example`:
   - `HERMES_API_KEY`
   - `QUOTE_SIGNER_SECRET`: the contents of `keys/quote-signer.json` (a JSON byte array), because file paths don't work there.
   - `FAUCET_MINT_AUTHORITY_SECRET`: the contents of `keys/faucet.json` (created by setup). Devnet only: it is the test USDC mint authority and holds a little devnet SOL for gas drips. The admin key never goes on the host.
3. Keep the keeper running during judging (any machine): `npm run keeper` with the env in the README.
4. Record the 3-minute video from the demo script.
