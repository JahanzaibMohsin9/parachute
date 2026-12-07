use anchor_lang::prelude::*;

#[error_code]
#[derive(PartialEq)]
pub enum ParachuteError {
    #[msg("New cover and deposits are paused")]
    Paused,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("The vault was drained by payouts; deposits are closed until it is reset")]
    VaultDrained,
    #[msg("Deposit would take the vault over its TVL cap")]
    TvlCapExceeded,
    #[msg("Withdrawal would leave active cover unbacked")]
    InsufficientFreeLiquidity,
    #[msg("The vault cannot back this much cover")]
    LiabilityCapExceeded,
    #[msg("Payout is above the per-policy cap")]
    PayoutCapExceeded,
    #[msg("Missing or malformed ed25519 quote signature")]
    BadSignatureInstruction,
    #[msg("Quote was not signed by the quote signer")]
    WrongQuoteSigner,
    #[msg("Signed message does not match the quote")]
    QuoteMismatch,
    #[msg("Quote has expired")]
    QuoteExpired,
    #[msg("Quote is for a different buyer")]
    WrongBuyer,
    #[msg("Quote is invalid")]
    InvalidQuote,
    #[msg("Price feed does not match")]
    WrongFeed,
    #[msg("Price update is not fully verified")]
    UnverifiedPrice,
    #[msg("Price update is too old")]
    StalePrice,
    #[msg("Price exponent does not match the policy")]
    WrongExponent,
    #[msg("Price is too close to the trigger to sell cover")]
    TooCloseToTrigger,
    #[msg("Policy is not active")]
    PolicyNotActive,
    #[msg("Price update is outside the cover window")]
    OutsideWindow,
    #[msg("Price has not touched the trigger")]
    NotTouched,
    #[msg("Cover window (plus grace period) has not ended yet")]
    NotExpired,
    #[msg("Only paid or expired policies can be closed")]
    PolicyStillOpen,
    // New codes go last, so existing numbers never change.
    #[msg("Risk settings are outside the program's bounds")]
    InvalidConfig,
    #[msg("Price confidence interval is too wide")]
    LowConfidence,
}
