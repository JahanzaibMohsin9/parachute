// End-to-end tests of the compiled program in LiteSVM.
// Needs an SBPF v1 build at target/test/parachute.so (LiteSVM 0.8 cannot load
// SBPF v3, which devnet now requires; same source, see README "Run it").
// Override with PROGRAM_SO.
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import {
  AccountLayout,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createInitializeAccount3Instruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
} from "@solana/spl-token";
import { Clock, FailedTransactionMetadata, LiteSVM } from "litesvm";
import {
  PROGRAM_ID,
  PYTH_RECEIVER_PROGRAM_ID,
  SIDE_LONG,
  SIDE_SHORT,
  SOL_USD_FEED_ID,
  STATUS_ACTIVE,
  STATUS_EXPIRED,
  STATUS_PAID,
  GRACE_SECS,
  buyCoverIx,
  closePolicyIx,
  configPda,
  decodeConfig,
  decodePolicy,
  depositIx,
  encodePriceUpdateV2,
  expireIx,
  initializeIx,
  policyPda,
  quoteSignatureIx,
  setConfigIx,
  shareMintPda,
  signQuote,
  triggerIx,
  vaultPda,
  withdrawIx,
  type Quote,
} from "../sdk/src/index.ts";

const SO = process.env.PROGRAM_SO ?? "target/test/parachute.so";
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const PX = (n: number) => BigInt(Math.round(n * 1e8)); // Pyth expo -8
const T0 = 1_765_000_000n;

let svm: LiteSVM;
const admin = Keypair.generate();
const quoteSigner = Keypair.generate();
const lp = Keypair.generate();
const trader = Keypair.generate();
const keeper = Keypair.generate();
const mintAuth = Keypair.generate();
const usdcMint = Keypair.generate();
const accts = new Map<string, PublicKey>();
let nonceCounter = 1n;

function now(): bigint {
  return svm.getClock().unixTimestamp;
}

function setTime(ts: bigint) {
  const c = svm.getClock();
  svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, ts));
}

function send(ixs: TransactionInstruction[], signers: Keypair[]) {
  svm.expireBlockhash();
  const tx = new Transaction();
  tx.recentBlockhash = svm.latestBlockhash();
  tx.feePayer = signers[0].publicKey;
  tx.add(...ixs);
  tx.sign(...signers);
  return svm.sendTransaction(tx);
}

function ok(ixs: TransactionInstruction[], signers: Keypair[]) {
  const res = send(ixs, signers);
  if (res instanceof FailedTransactionMetadata) {
    assert.fail(`tx failed: ${res.toString()}\n${res.meta().logs().join("\n")}`);
  }
  return res;
}

function fails(ixs: TransactionInstruction[], signers: Keypair[], errorName: string) {
  const res = send(ixs, signers);
  assert.ok(res instanceof FailedTransactionMetadata, `expected failure with ${errorName}, but tx succeeded`);
  const logs = (res as FailedTransactionMetadata).meta().logs().join("\n");
  assert.match(logs, new RegExp(errorName), `expected ${errorName}; logs:\n${logs}`);
}

function tokenAccount(owner: PublicKey, mint: PublicKey, label: string): PublicKey {
  const kp = Keypair.generate();
  const rent = svm.minimumBalanceForRentExemption(BigInt(AccountLayout.span));
  ok(
    [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: kp.publicKey,
        lamports: Number(rent),
        space: AccountLayout.span,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeAccount3Instruction(kp.publicKey, mint, owner),
    ],
    [admin, kp],
  );
  accts.set(label, kp.publicKey);
  return kp.publicKey;
}

function balance(acct: PublicKey): bigint {
  const a = svm.getAccount(acct);
  assert.ok(a, "token account missing");
  return AccountLayout.decode(Buffer.from(a.data)).amount;
}

/** Write a Pyth PriceUpdateV2 account owned by the receiver program. */
function priceAccount(price: bigint, publishTime: bigint, opts: { fullyVerified?: boolean; feedId?: string; expo?: number; conf?: bigint } = {}) {
  const pk = Keypair.generate().publicKey;
  const data = encodePriceUpdateV2(
    {
      feedId: opts.feedId ?? SOL_USD_FEED_ID,
      price,
      conf: opts.conf ?? 5_000_000n,
      exponent: opts.expo ?? -8,
      publishTime,
      prevPublishTime: publishTime - 1n,
      emaPrice: price,
      emaConf: 5_000_000n,
    },
    { fullyVerified: opts.fullyVerified ?? true },
  );
  svm.setAccount(pk, {
    lamports: Number(svm.minimumBalanceForRentExemption(BigInt(data.length))),
    data,
    owner: PYTH_RECEIVER_PROGRAM_ID,
    executable: false,
  });
  return pk;
}

function makeQuote(over: Partial<Quote> = {}): Quote {
  return {
    buyer: trader.publicKey,
    feedId: SOL_USD_FEED_ID,
    side: SIDE_LONG,
    triggerPrice: PX(135),
    expo: -8,
    payout: USDC(50),
    premium: USDC(1.5),
    durationSecs: 86_400,
    validUntil: now() + 60n,
    nonce: nonceCounter++,
    ...over,
  };
}

/** Instructions to buy `q`. By default the quote signer signs exactly `q`. */
function buyIxs(q: Quote, priceUpdate: PublicKey, opts: { signer?: Keypair; signedQuote?: Quote } = {}) {
  const signer = opts.signer ?? quoteSigner;
  const signed = opts.signedQuote ?? q;
  const sig = signQuote(configPda(), signed, signer.secretKey);
  return [
    quoteSignatureIx(configPda(), signed, signer.publicKey, sig),
    buyCoverIx(q, usdcMint.publicKey, accts.get("traderUsdc")!, priceUpdate),
  ];
}

function config() {
  return decodeConfig(svm.getAccount(configPda())!.data);
}
function policy(owner: PublicKey, nonce: bigint) {
  return decodePolicy(svm.getAccount(policyPda(owner, nonce))!.data);
}

before(() => {
  assert.ok(existsSync(SO), `${SO} not found: build the program first`);
  svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM_ID, SO);
  for (const k of [admin, lp, trader, keeper]) svm.airdrop(k.publicKey, 100_000_000_000n);
  setTime(T0);

  const mintRent = svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE));
  ok(
    [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: usdcMint.publicKey,
        lamports: Number(mintRent),
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(usdcMint.publicKey, 6, mintAuth.publicKey, null),
    ],
    [admin, usdcMint],
  );
  const lpUsdc = tokenAccount(lp.publicKey, usdcMint.publicKey, "lpUsdc");
  const traderUsdc = tokenAccount(trader.publicKey, usdcMint.publicKey, "traderUsdc");
  ok(
    [
      createMintToInstruction(usdcMint.publicKey, lpUsdc, mintAuth.publicKey, USDC(10_000)),
      createMintToInstruction(usdcMint.publicKey, traderUsdc, mintAuth.publicKey, USDC(1_000)),
    ],
    [admin, mintAuth],
  );
});

describe("parachute", () => {
  test("initialize", () => {
    ok(
      [
        initializeIx(admin.publicKey, usdcMint.publicKey, {
          quoteSigner: quoteSigner.publicKey,
          feedId: SOL_USD_FEED_ID,
          maxTvl: USDC(5_000),
          maxPayout: USDC(200),
          maxLiabilityBps: 5_000,
          minDistanceBps: 100,
          maxPriceAgeSecs: 30,
        }),
      ],
      [admin],
    );
    const c = config();
    assert.equal(c.admin.toBase58(), admin.publicKey.toBase58());
    assert.equal(c.feedId, SOL_USD_FEED_ID);
    assert.equal(c.maxLiabilityBps, 5_000);
    tokenAccount(lp.publicKey, shareMintPda(), "lpShares");
  });

  test("deposit mints shares 1:1 at first, and respects the TVL cap", () => {
    ok([depositIx(lp.publicKey, usdcMint.publicKey, accts.get("lpUsdc")!, accts.get("lpShares")!, USDC(1_000))], [lp]);
    assert.equal(balance(vaultPda()), USDC(1_000));
    assert.equal(balance(accts.get("lpShares")!), USDC(1_000));
    fails(
      [depositIx(lp.publicKey, usdcMint.publicKey, accts.get("lpUsdc")!, accts.get("lpShares")!, USDC(4_001))],
      [lp],
      "TvlCapExceeded",
    );
  });

  test("buy cover: premium in, liability recorded, policy written", () => {
    const q = makeQuote();
    const before = balance(accts.get("traderUsdc")!);
    ok(buyIxs(q, priceAccount(PX(150), now() - 2n)), [trader]);
    assert.equal(balance(accts.get("traderUsdc")!), before - q.premium);
    assert.equal(balance(vaultPda()), USDC(1_001.5));
    assert.equal(config().totalLiability, q.payout);
    const p = policy(trader.publicKey, q.nonce);
    assert.equal(p.status, STATUS_ACTIVE);
    assert.equal(p.triggerPrice, PX(135));
    assert.equal(BigInt(p.startTs), now());
    assert.equal(BigInt(p.expiryTs), now() + 86_400n);
  });

  test("buy cover rejects forged, tampered, stale, unsafe and replayed quotes", () => {
    const fresh = () => priceAccount(PX(150), now() - 2n);
    // Signed by someone other than the quote signer.
    fails(buyIxs(makeQuote(), fresh(), { signer: Keypair.generate() }), [trader], "WrongQuoteSigner");
    // Buyer lowers the premium after the quote was signed.
    const q = makeQuote();
    fails(buyIxs({ ...q, premium: 1n }, fresh(), { signedQuote: q }), [trader], "QuoteMismatch");
    // No signature instruction at all.
    fails([buyCoverIx(makeQuote(), usdcMint.publicKey, accts.get("traderUsdc")!, fresh())], [trader], "BadSignatureInstruction");
    // Quote has expired.
    fails(buyIxs(makeQuote({ validUntil: now() - 1n }), fresh()), [trader], "QuoteExpired");
    // Price used at purchase is too old.
    fails(buyIxs(makeQuote(), priceAccount(PX(150), now() - 31n)), [trader], "StalePrice");
    // Price is already within 1% of the trigger (here: below it).
    fails(buyIxs(makeQuote(), priceAccount(PX(136), now())), [trader], "TooCloseToTrigger");
    fails(buyIxs(makeQuote(), priceAccount(PX(130), now())), [trader], "TooCloseToTrigger");
    // Only partially verified by Wormhole.
    fails(buyIxs(makeQuote(), priceAccount(PX(150), now(), { fullyVerified: false })), [trader], "UnverifiedPrice");
    // Wrong feed.
    fails(buyIxs(makeQuote(), priceAccount(PX(150), now(), { feedId: "ab".repeat(32) })), [trader], "WrongFeed");
    // Payout above the per-policy cap.
    fails(buyIxs(makeQuote({ payout: USDC(201) }), fresh()), [trader], "PayoutCapExceeded");
    // Replaying a nonce that was already used.
    // The policy PDA already exists, so init can't run again. (The runtime words
    // this as "already in use" or "invalid instruction data" depending on version.)
    const replayed = policyPda(trader.publicKey, 1n);
    const before = Buffer.from(svm.getAccount(replayed)!.data);
    const cfgBefore = config();
    fails(buyIxs(makeQuote({ nonce: 1n }), fresh()), [trader], "already in use|invalid instruction data");
    assert.deepEqual(Buffer.from(svm.getAccount(replayed)!.data), before);
    assert.equal(config().policiesSold, cfgBefore.policiesSold);
    assert.equal(config().totalLiability, cfgBefore.totalLiability);
  });

  test("vault refuses cover it can't back", () => {
    // 50% cap on ~1001.5 USDC: the 50 sold + three 150s = 500, so a fourth 150 must fail.
    for (let i = 0; i < 3; i++) ok(buyIxs(makeQuote({ payout: USDC(150), premium: USDC(4) }), priceAccount(PX(150), now())), [trader]);
    fails(buyIxs(makeQuote({ payout: USDC(150), premium: USDC(4) }), priceAccount(PX(150), now())), [trader], "LiabilityCapExceeded");
  });

  test("withdraw only frees money not backing cover", () => {
    const c = config();
    const assets = balance(vaultPda());
    const free = assets - c.totalLiability;
    // Try to take everything: must fail.
    fails(
      [withdrawIx(lp.publicKey, usdcMint.publicKey, accts.get("lpUsdc")!, accts.get("lpShares")!, USDC(1_000))],
      [lp],
      "InsufficientFreeLiquidity",
    );
    // A small withdrawal works, and pays more than 1:1 because premiums accrued.
    const before = balance(accts.get("lpUsdc")!);
    ok([withdrawIx(lp.publicKey, usdcMint.publicKey, accts.get("lpUsdc")!, accts.get("lpShares")!, USDC(100))], [lp]);
    const got = balance(accts.get("lpUsdc")!) - before;
    assert.ok(got > USDC(100) && got <= free, `withdrew ${got}`);
  });

  test("trigger: only a verified, in-window touch pays, and only once", () => {
    const q = makeQuote({ payout: USDC(40), premium: USDC(1) });
    // Free up room first: the earlier policies still hold liability.
    ok([setConfigIx(admin.publicKey, { maxLiabilityBps: 9_000 })], [admin]);
    ok(buyIxs(q, priceAccount(PX(150), now())), [trader]);
    const pol = policyPda(trader.publicKey, q.nonce);
    const start = now();
    setTime(start + 3_600n);
    const trig = (price: bigint, t: bigint, o: { fullyVerified?: boolean; conf?: bigint } = {}) =>
      [triggerIx(pol, usdcMint.publicKey, accts.get("traderUsdc")!, priceAccount(price, t, o))];

    fails(trig(PX(136), now()), [keeper], "NotTouched");
    // A touch from before the cover started doesn't count.
    fails(trig(PX(120), start - 1n), [keeper], "OutsideWindow");
    fails(trig(PX(120), now(), { fullyVerified: false }), [keeper], "UnverifiedPrice");
    // A price whose confidence interval is over 5% wide doesn't settle money.
    fails(trig(PX(120), now(), { conf: PX(6.01) }), [keeper], "LowConfidence");
    // The payout must go to the policy owner's account, not the keeper's.
    const keeperUsdc = tokenAccount(keeper.publicKey, usdcMint.publicKey, "keeperUsdc");
    fails([triggerIx(pol, usdcMint.publicKey, keeperUsdc, priceAccount(PX(120), now()))], [keeper], "ConstraintTokenOwner");

    const liabilityBefore = config().totalLiability;
    const traderBefore = balance(accts.get("traderUsdc")!);
    ok(trig(PX(135), now() - 10n), [keeper]); // exactly at the trigger counts
    assert.equal(balance(accts.get("traderUsdc")!), traderBefore + q.payout);
    assert.equal(config().totalLiability, liabilityBefore - q.payout);
    const p = policy(trader.publicKey, q.nonce);
    assert.equal(p.status, STATUS_PAID);
    assert.equal(p.settledPrice, PX(135));
    fails(trig(PX(120), now()), [keeper], "PolicyNotActive");
    // Owner reclaims the account rent.
    ok([closePolicyIx(trader.publicKey, q.nonce)], [trader]);
    assert.equal(svm.getAccount(pol), null);
  });

  test("short cover pays on a rise", () => {
    const q = makeQuote({ side: SIDE_SHORT, triggerPrice: PX(170), payout: USDC(20), premium: USDC(0.5) });
    ok(buyIxs(q, priceAccount(PX(150), now())), [trader]);
    const pol = policyPda(trader.publicKey, q.nonce);
    fails([triggerIx(pol, usdcMint.publicKey, accts.get("traderUsdc")!, priceAccount(PX(120), now()))], [keeper], "NotTouched");
    ok([triggerIx(pol, usdcMint.publicKey, accts.get("traderUsdc")!, priceAccount(PX(171), now()))], [keeper]);
    assert.equal(policy(trader.publicKey, q.nonce).status, STATUS_PAID);
  });

  test("expire: only after the window plus grace; a late but in-window touch still pays during grace", () => {
    const a = makeQuote({ payout: USDC(10), premium: USDC(0.3), durationSecs: 3_600 });
    const b = makeQuote({ payout: USDC(10), premium: USDC(0.3), durationSecs: 3_600 });
    ok(buyIxs(a, priceAccount(PX(150), now())), [trader]);
    ok(buyIxs(b, priceAccount(PX(150), now())), [trader]);
    const start = now();
    const pa = policyPda(trader.publicKey, a.nonce);
    const pb = policyPda(trader.publicKey, b.nonce);

    setTime(start + 3_600n + 60n); // after expiry, inside grace
    fails([expireIx(pa)], [keeper], "NotExpired");
    // A touch that happened inside the window can still be submitted during grace.
    ok([triggerIx(pb, usdcMint.publicKey, accts.get("traderUsdc")!, priceAccount(PX(134), start + 3_500n))], [keeper]);
    // But a touch after expiry doesn't count.
    fails([triggerIx(pa, usdcMint.publicKey, accts.get("traderUsdc")!, priceAccount(PX(120), start + 3_601n))], [keeper], "OutsideWindow");

    setTime(start + 3_600n + BigInt(GRACE_SECS) + 1n);
    const liabilityBefore = config().totalLiability;
    ok([expireIx(pa)], [keeper]);
    assert.equal(policy(trader.publicKey, a.nonce).status, STATUS_EXPIRED);
    assert.equal(config().totalLiability, liabilityBefore - a.payout);
    fails([triggerIx(pa, usdcMint.publicKey, accts.get("traderUsdc")!, priceAccount(PX(120), start + 10n))], [keeper], "PolicyNotActive");
    ok([closePolicyIx(trader.publicKey, a.nonce)], [trader]);
  });

  test("cover isn't sold on a price with a wide confidence interval", () => {
    // 2% of $150 is $3.
    fails(buyIxs(makeQuote(), priceAccount(PX(150), now(), { conf: PX(3.01) })), [trader], "LowConfidence");
  });

  test("the admin can't set risk settings past the program's bounds", () => {
    fails([setConfigIx(admin.publicKey, { maxPriceAgeSecs: 3_600 })], [admin], "InvalidConfig");
    fails([setConfigIx(admin.publicKey, { minDistanceBps: 0 })], [admin], "InvalidConfig");
    fails([setConfigIx(admin.publicKey, { maxLiabilityBps: 10_001 })], [admin], "InvalidConfig");
    ok([setConfigIx(admin.publicKey, { maxPriceAgeSecs: 15, minDistanceBps: 50 })], [admin]);
    assert.equal(config().maxPriceAgeSecs, 15);
    ok([setConfigIx(admin.publicKey, { maxPriceAgeSecs: 30, minDistanceBps: 100 })], [admin]);
  });

  test("pause blocks new cover and deposits; only the admin can pause", () => {
    fails([setConfigIx(trader.publicKey, { paused: true })], [trader], "ConstraintHasOne");
    ok([setConfigIx(admin.publicKey, { paused: true })], [admin]);
    fails(buyIxs(makeQuote(), priceAccount(PX(150), now())), [trader], "Paused");
    fails(
      [depositIx(lp.publicKey, usdcMint.publicKey, accts.get("lpUsdc")!, accts.get("lpShares")!, USDC(1))],
      [lp],
      "Paused",
    );
    ok([setConfigIx(admin.publicKey, { paused: false })], [admin]);
  });

  test("books balance: vault holds at least all outstanding liability", () => {
    assert.ok(balance(vaultPda()) >= config().totalLiability);
  });
});
