//! Pure functions holding every number the program decides on.
//! They take no accounts, so they are unit-tested on the host.

use crate::errors::ParachuteError;

/// Side 0: the trader is long, so cover pays if the price falls to the trigger.
pub const SIDE_LONG: u8 = 0;
/// Side 1: the trader is short, so cover pays if the price rises to the trigger.
pub const SIDE_SHORT: u8 = 1;

pub const BPS: u64 = 10_000;

/// Has the price touched the trigger for this side?
pub fn is_touched(side: u8, price: i64, trigger: i64) -> bool {
    match side {
        SIDE_LONG => price <= trigger,
        SIDE_SHORT => price >= trigger,
        _ => false,
    }
}

/// At purchase, the price must be at least `min_distance_bps` away from the
/// trigger, on the safe side. Without this, a buyer could buy cover that has
/// already been touched (or is about to be) and collect at once.
pub fn is_safely_away(side: u8, price: i64, trigger: i64, min_distance_bps: u16) -> bool {
    if price <= 0 || trigger <= 0 {
        return false;
    }
    let p = price as i128;
    let t = trigger as i128;
    let d = min_distance_bps as i128;
    match side {
        // price >= trigger * (1 + d)
        SIDE_LONG => p * (BPS as i128) >= t * (BPS as i128 + d),
        // price <= trigger * (1 - d)
        SIDE_SHORT => p * (BPS as i128) <= t * (BPS as i128 - d),
        _ => false,
    }
}

/// Is `publish_time` inside the cover window [start, expiry]?
pub fn in_window(publish_time: i64, start: i64, expiry: i64) -> bool {
    publish_time >= start && publish_time <= expiry
}

/// Shares minted for a deposit of `amount` into a vault holding `assets`
/// with `supply` shares outstanding.
pub fn shares_for_deposit(amount: u64, assets: u64, supply: u64) -> Result<u64, ParachuteError> {
    if amount == 0 {
        return Err(ParachuteError::ZeroAmount);
    }
    if supply == 0 {
        return Ok(amount);
    }
    if assets == 0 {
        // Shares exist but the vault is empty (every payout drained it).
        // A new deposit would be shared with worthless old shares.
        return Err(ParachuteError::VaultDrained);
    }
    let s = (amount as u128) * (supply as u128) / (assets as u128);
    let s = u64::try_from(s).map_err(|_| ParachuteError::MathOverflow)?;
    if s == 0 {
        return Err(ParachuteError::ZeroAmount);
    }
    Ok(s)
}

/// USDC returned for burning `shares`. Rounds down, in the vault's favour.
pub fn assets_for_shares(shares: u64, assets: u64, supply: u64) -> Result<u64, ParachuteError> {
    if shares == 0 || supply == 0 {
        return Err(ParachuteError::ZeroAmount);
    }
    let a = (shares as u128) * (assets as u128) / (supply as u128);
    u64::try_from(a).map_err(|_| ParachuteError::MathOverflow)
}

/// Bounds on the admin's risk settings. They keep a careless or compromised
/// admin key from switching off the checks that stop cover being bought after
/// the fact: prices may be at most a minute old, and cover is never sold
/// closer than 0.25% to the trigger.
pub const PRICE_AGE_SECS_MIN: u32 = 5;
pub const PRICE_AGE_SECS_MAX: u32 = 60;
pub const MIN_DISTANCE_BPS_FLOOR: u16 = 25;
pub const MIN_DISTANCE_BPS_CEIL: u16 = 5_000;

/// Are these risk settings inside the bounds above? Liability may be at most
/// the whole vault (100%), and must allow some cover.
pub fn params_ok(max_liability_bps: u16, min_distance_bps: u16, max_price_age_secs: u32) -> bool {
    (1..=BPS as u16).contains(&max_liability_bps)
        && (MIN_DISTANCE_BPS_FLOOR..=MIN_DISTANCE_BPS_CEIL).contains(&min_distance_bps)
        && (PRICE_AGE_SECS_MIN..=PRICE_AGE_SECS_MAX).contains(&max_price_age_secs)
}

/// Pyth publishes a confidence interval with every price. Cover is only sold
/// on a price whose interval is within 2% of the price...
pub const BUY_MAX_CONF_BPS: u64 = 200;
/// ...and paid on one within 5%: looser, because touches tend to happen when
/// the market is moving fast, and a trader shouldn't lose a payout to a wide
/// but honest interval. Wider than this, the publishers disagree too much for
/// the price to settle money on; the keeper waits for the next one.
pub const TRIGGER_MAX_CONF_BPS: u64 = 500;

/// Is `conf` at most `max_bps` of `price`?
pub fn conf_ok(price: i64, conf: u64, max_bps: u64) -> bool {
    price > 0 && (conf as u128) * (BPS as u128) <= (price as u128) * (max_bps as u128)
}

/// Can the vault take on `extra` more liability? Total liability may not
/// exceed `max_liability_bps` of the vault's assets.
pub fn liability_ok(total_liability: u64, extra: u64, assets: u64, max_liability_bps: u16) -> bool {
    let new_total = (total_liability as u128) + (extra as u128);
    new_total * (BPS as u128) <= (assets as u128) * (max_liability_bps as u128)
}

/// USDC an underwriter may withdraw without leaving active cover unbacked.
pub fn free_liquidity(assets: u64, total_liability: u64) -> u64 {
    assets.saturating_sub(total_liability)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn touch_long_and_short() {
        assert!(is_touched(SIDE_LONG, 100, 100));
        assert!(is_touched(SIDE_LONG, 99, 100));
        assert!(!is_touched(SIDE_LONG, 101, 100));
        assert!(is_touched(SIDE_SHORT, 100, 100));
        assert!(is_touched(SIDE_SHORT, 101, 100));
        assert!(!is_touched(SIDE_SHORT, 99, 100));
        assert!(!is_touched(7, 1, 1));
    }

    #[test]
    fn distance_check() {
        // Long, trigger 100, 1% minimum distance: price must be >= 101.
        assert!(is_safely_away(SIDE_LONG, 101, 100, 100));
        assert!(!is_safely_away(SIDE_LONG, 100, 100, 100));
        assert!(!is_safely_away(SIDE_LONG, 99, 100, 100));
        // Short, trigger 100, 1%: price must be <= 99.
        assert!(is_safely_away(SIDE_SHORT, 99, 100, 100));
        assert!(!is_safely_away(SIDE_SHORT, 100, 100, 100));
        assert!(!is_safely_away(SIDE_LONG, 0, 100, 100));
        // Big Pyth-scale numbers (expo -8) don't overflow.
        assert!(is_safely_away(SIDE_LONG, 20_000_000_000, 15_000_000_000, 500));
    }

    #[test]
    fn admin_bounds() {
        assert!(params_ok(5_000, 100, 20));
        assert!(params_ok(10_000, 25, 5));
        assert!(params_ok(1, 5_000, 60));
        assert!(!params_ok(0, 100, 20), "no cover at all");
        assert!(!params_ok(10_001, 100, 20), "liability above the vault");
        assert!(!params_ok(5_000, 0, 20), "cover at the trigger");
        assert!(!params_ok(5_000, 24, 20));
        assert!(!params_ok(5_000, 100, 61), "prices older than a minute");
        assert!(!params_ok(5_000, 100, 4));
        assert!(!params_ok(5_000, 100, u32::MAX));
    }

    #[test]
    fn confidence() {
        // $150.00000000 with a $3 interval is exactly 2%.
        assert!(conf_ok(15_000_000_000, 300_000_000, BUY_MAX_CONF_BPS));
        assert!(!conf_ok(15_000_000_000, 300_000_001, BUY_MAX_CONF_BPS));
        assert!(conf_ok(15_000_000_000, 750_000_000, TRIGGER_MAX_CONF_BPS));
        assert!(!conf_ok(15_000_000_000, 750_000_001, TRIGGER_MAX_CONF_BPS));
        assert!(!conf_ok(0, 0, BUY_MAX_CONF_BPS));
        assert!(conf_ok(i64::MAX, u64::MAX / 1_000, BUY_MAX_CONF_BPS), "no overflow");
    }

    #[test]
    fn window() {
        assert!(in_window(10, 10, 20));
        assert!(in_window(20, 10, 20));
        assert!(!in_window(9, 10, 20));
        assert!(!in_window(21, 10, 20));
    }

    #[test]
    fn share_math() {
        assert_eq!(shares_for_deposit(1_000, 0, 0).unwrap(), 1_000);
        // The vault doubled from premiums, so new deposits get half the shares.
        assert_eq!(shares_for_deposit(1_000, 2_000, 1_000).unwrap(), 500);
        assert_eq!(assets_for_shares(500, 3_000, 1_500).unwrap(), 1_000);
        assert!(shares_for_deposit(0, 1, 1).is_err());
        assert!(shares_for_deposit(10, 0, 10).is_err());
        // Rounding to zero shares is rejected.
        assert!(shares_for_deposit(1, 1_000_000, 1).is_err());
    }

    #[test]
    fn liability_caps() {
        // 50% cap on 1000 assets: up to 500 liability.
        assert!(liability_ok(400, 100, 1_000, 5_000));
        assert!(!liability_ok(400, 101, 1_000, 5_000));
        assert_eq!(free_liquidity(1_000, 300), 700);
        assert_eq!(free_liquidity(100, 300), 0);
    }
}
