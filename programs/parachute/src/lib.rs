//! Parachute: price-touch cover for perp traders.
//!
//! A trader pays a premium. If the Pyth price touches their trigger
//! (normally their liquidation price) before the cover expires, the
//! vault pays them a fixed USDC amount automatically. No claim and no
//! proof of liquidation: anyone can post a verified Pyth update from
//! inside the window and the payout goes straight to the trader.
//!
//! Underwriters deposit USDC into one vault and receive shares. Premiums
//! raise the share price and payouts lower it. Every payout is fully
//! backed: the program refuses cover the vault can't pay, and refuses
//! withdrawals that would leave active cover unbacked.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, TransferChecked};
use pyth_solana_receiver_sdk::price_update::{PriceUpdateV2, VerificationLevel};

pub mod ed25519;
pub mod errors;
pub mod logic;

use errors::ParachuteError;
use logic::*;

declare_id!("E7qgczEZw2PqkaKGxVRRoiysrcMW5dmVqScoYv3WFxJf");

pub const CONFIG_SEED: &[u8] = b"config";
pub const VAULT_SEED: &[u8] = b"vault";
pub const SHARES_SEED: &[u8] = b"shares";
pub const POLICY_SEED: &[u8] = b"policy";
/// Domain separator for signed quotes.
pub const QUOTE_DOMAIN: &[u8] = b"PARACHUTE_QUOTE_V1";
/// After expiry, a trigger with an in-window price is still accepted for
/// this long, so a touch near the end of the window can't be raced by `expire`.
pub const GRACE_SECS: i64 = 600;
pub const MIN_DURATION_SECS: u32 = 60;
pub const MAX_DURATION_SECS: u32 = 7 * 24 * 3600;

pub const STATUS_ACTIVE: u8 = 0;
pub const STATUS_PAID: u8 = 1;
pub const STATUS_EXPIRED: u8 = 2;

#[program]
pub mod parachute {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, args: InitArgs) -> Result<()> {
        require!(
            params_ok(args.max_liability_bps, args.min_distance_bps, args.max_price_age_secs),
            ParachuteError::InvalidConfig
        );
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.quote_signer = args.quote_signer;
        c.usdc_mint = ctx.accounts.usdc_mint.key();
        c.feed_id = args.feed_id;
        c.paused = false;
        c.max_tvl = args.max_tvl;
        c.max_payout = args.max_payout;
        c.max_liability_bps = args.max_liability_bps;
        c.min_distance_bps = args.min_distance_bps;
        c.max_price_age_secs = args.max_price_age_secs;
        c.total_liability = 0;
        c.policies_sold = 0;
        c.policies_paid = 0;
        c.bump = ctx.bumps.config;
        c.vault_bump = ctx.bumps.vault;
        c.shares_bump = ctx.bumps.share_mint;
        Ok(())
    }

    pub fn set_config(ctx: Context<SetConfig>, args: ConfigArgs) -> Result<()> {
        let c = &mut ctx.accounts.config;
        if let Some(v) = args.new_admin {
            c.admin = v;
        }
        if let Some(v) = args.quote_signer {
            c.quote_signer = v;
        }
        if let Some(v) = args.paused {
            c.paused = v;
        }
        if let Some(v) = args.max_tvl {
            c.max_tvl = v;
        }
        if let Some(v) = args.max_payout {
            c.max_payout = v;
        }
        if let Some(v) = args.max_liability_bps {
            c.max_liability_bps = v;
        }
        if let Some(v) = args.min_distance_bps {
            c.min_distance_bps = v;
        }
        if let Some(v) = args.max_price_age_secs {
            c.max_price_age_secs = v;
        }
        // The admin can tune risk, but not past the program's bounds.
        require!(
            params_ok(c.max_liability_bps, c.min_distance_bps, c.max_price_age_secs),
            ParachuteError::InvalidConfig
        );
        Ok(())
    }

    /// Underwriter deposits USDC and receives vault shares.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        let c = &ctx.accounts.config;
        require!(!c.paused, ParachuteError::Paused);
        let assets = ctx.accounts.vault.amount;
        let new_assets = assets.checked_add(amount).ok_or(ParachuteError::MathOverflow)?;
        require!(new_assets <= c.max_tvl, ParachuteError::TvlCapExceeded);
        let shares = shares_for_deposit(amount, assets, ctx.accounts.share_mint.supply)?;

        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.depositor_usdc.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.usdc_mint.decimals,
        )?;

        let seeds: &[&[u8]] = &[CONFIG_SEED, &[c.bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.share_mint.to_account_info(),
                    to: ctx.accounts.depositor_shares.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                &[seeds],
            ),
            shares,
        )?;
        emit!(Deposited { depositor: ctx.accounts.depositor.key(), amount, shares });
        Ok(())
    }

    /// Underwriter burns shares for USDC. Only free liquidity can leave:
    /// money backing active cover stays in the vault. Works while paused.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
        let c = &ctx.accounts.config;
        let assets = ctx.accounts.vault.amount;
        let amount = assets_for_shares(shares, assets, ctx.accounts.share_mint.supply)?;
        require!(amount > 0, ParachuteError::ZeroAmount);
        require!(
            amount <= free_liquidity(assets, c.total_liability),
            ParachuteError::InsufficientFreeLiquidity
        );

        token::burn(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Burn {
                    mint: ctx.accounts.share_mint.to_account_info(),
                    from: ctx.accounts.withdrawer_shares.to_account_info(),
                    authority: ctx.accounts.withdrawer.to_account_info(),
                },
            ),
            shares,
        )?;

        let seeds: &[&[u8]] = &[CONFIG_SEED, &[c.bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.withdrawer_usdc.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.usdc_mint.decimals,
        )?;
        emit!(Withdrawn { withdrawer: ctx.accounts.withdrawer.key(), amount, shares });
        Ok(())
    }

    /// Buy cover using a quote signed by the quote signer. The transaction
    /// must put the ed25519 signature check directly before this instruction.
    pub fn buy_cover(ctx: Context<BuyCover>, quote: Quote) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        require!(!c.paused, ParachuteError::Paused);

        // 1. The quote is genuine and meant for this buyer and this deployment.
        let message = quote_message(&ctx.accounts.config.key(), &quote)?;
        ed25519::verify_previous_ed25519(
            &ctx.accounts.instructions.to_account_info(),
            &c.quote_signer,
            &message,
        )?;
        require_keys_eq!(quote.buyer, ctx.accounts.buyer.key(), ParachuteError::WrongBuyer);
        require!(now <= quote.valid_until, ParachuteError::QuoteExpired);
        require!(quote.feed_id == c.feed_id, ParachuteError::WrongFeed);
        require!(
            (quote.side == SIDE_LONG || quote.side == SIDE_SHORT)
                && quote.trigger_price > 0
                && quote.premium > 0
                && quote.payout > quote.premium
                && quote.duration_secs >= MIN_DURATION_SECS
                && quote.duration_secs <= MAX_DURATION_SECS,
            ParachuteError::InvalidQuote
        );
        require!(quote.payout <= c.max_payout, ParachuteError::PayoutCapExceeded);

        // 2. The live price is fresh and safely away from the trigger, so the
        //    buyer can't buy cover that is already touched.
        let pu = &ctx.accounts.price_update;
        require!(pu.verification_level.gte(VerificationLevel::Full), ParachuteError::UnverifiedPrice);
        let m = &pu.price_message;
        require!(m.feed_id == quote.feed_id, ParachuteError::WrongFeed);
        require!(m.exponent == quote.expo, ParachuteError::WrongExponent);
        require!(
            m.publish_time >= now - c.max_price_age_secs as i64,
            ParachuteError::StalePrice
        );
        require!(conf_ok(m.price, m.conf, BUY_MAX_CONF_BPS), ParachuteError::LowConfidence);
        require!(
            is_safely_away(quote.side, m.price, quote.trigger_price, c.min_distance_bps),
            ParachuteError::TooCloseToTrigger
        );

        // 3. Take the premium, then check the vault can back the payout.
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.buyer_usdc.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.buyer.to_account_info(),
                },
            ),
            quote.premium,
            ctx.accounts.usdc_mint.decimals,
        )?;
        ctx.accounts.vault.reload()?;
        let assets = ctx.accounts.vault.amount;
        let c = &mut ctx.accounts.config;
        require!(
            liability_ok(c.total_liability, quote.payout, assets, c.max_liability_bps),
            ParachuteError::LiabilityCapExceeded
        );
        c.total_liability = c
            .total_liability
            .checked_add(quote.payout)
            .ok_or(ParachuteError::MathOverflow)?;
        c.policies_sold = c.policies_sold.saturating_add(1);

        // 4. Record the policy. The window starts now.
        let p = &mut ctx.accounts.policy;
        p.owner = quote.buyer;
        p.feed_id = quote.feed_id;
        p.side = quote.side;
        p.trigger_price = quote.trigger_price;
        p.expo = quote.expo;
        p.payout = quote.payout;
        p.premium = quote.premium;
        p.start_ts = now;
        p.expiry_ts = now + quote.duration_secs as i64;
        p.nonce = quote.nonce;
        p.status = STATUS_ACTIVE;
        p.settled_price = 0;
        p.settled_publish_time = 0;
        p.bump = ctx.bumps.policy;

        emit!(CoverBought {
            policy: p.key(),
            owner: p.owner,
            side: p.side,
            trigger_price: p.trigger_price,
            payout: p.payout,
            premium: p.premium,
            expiry_ts: p.expiry_ts,
        });
        Ok(())
    }

    /// Permissionless: anyone who holds a verified Pyth update from inside the
    /// cover window, at or past the trigger, can trigger the payout. The
    /// USDC goes straight to the policy owner. Works while paused.
    pub fn trigger(ctx: Context<Trigger>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &ctx.accounts.policy;
        require!(p.status == STATUS_ACTIVE, ParachuteError::PolicyNotActive);
        require!(now <= p.expiry_ts + GRACE_SECS, ParachuteError::OutsideWindow);

        let pu = &ctx.accounts.price_update;
        require!(pu.verification_level.gte(VerificationLevel::Full), ParachuteError::UnverifiedPrice);
        let m = &pu.price_message;
        require!(m.feed_id == p.feed_id, ParachuteError::WrongFeed);
        require!(m.exponent == p.expo, ParachuteError::WrongExponent);
        require!(in_window(m.publish_time, p.start_ts, p.expiry_ts), ParachuteError::OutsideWindow);
        require!(is_touched(p.side, m.price, p.trigger_price), ParachuteError::NotTouched);
        require!(conf_ok(m.price, m.conf, TRIGGER_MAX_CONF_BPS), ParachuteError::LowConfidence);

        let payout = p.payout;
        let (price, publish_time) = (m.price, m.publish_time);
        let bump = ctx.accounts.config.bump;
        let seeds: &[&[u8]] = &[CONFIG_SEED, &[bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.owner_usdc.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                &[seeds],
            ),
            payout,
            ctx.accounts.usdc_mint.decimals,
        )?;

        let c = &mut ctx.accounts.config;
        c.total_liability = c.total_liability.saturating_sub(payout);
        c.policies_paid = c.policies_paid.saturating_add(1);
        let p = &mut ctx.accounts.policy;
        p.status = STATUS_PAID;
        p.settled_price = price;
        p.settled_publish_time = publish_time;
        emit!(CoverPaid { policy: p.key(), owner: p.owner, payout, price, publish_time });
        Ok(())
    }

    /// Permissionless: once the window and grace period are over, release
    /// the liability and mark the policy expired.
    pub fn expire(ctx: Context<Expire>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &mut ctx.accounts.policy;
        require!(p.status == STATUS_ACTIVE, ParachuteError::PolicyNotActive);
        require!(now > p.expiry_ts + GRACE_SECS, ParachuteError::NotExpired);
        let c = &mut ctx.accounts.config;
        c.total_liability = c.total_liability.saturating_sub(p.payout);
        p.status = STATUS_EXPIRED;
        emit!(CoverExpired { policy: p.key(), owner: p.owner });
        Ok(())
    }

    /// The owner closes a settled policy and gets its rent back.
    pub fn close_policy(ctx: Context<ClosePolicy>) -> Result<()> {
        let p = &ctx.accounts.policy;
        require!(
            p.status == STATUS_PAID || p.status == STATUS_EXPIRED,
            ParachuteError::PolicyStillOpen
        );
        Ok(())
    }
}

/// The exact bytes the quote signer signs: domain || config || borsh(quote).
pub fn quote_message(config: &Pubkey, quote: &Quote) -> Result<Vec<u8>> {
    let mut msg = Vec::with_capacity(QUOTE_DOMAIN.len() + 32 + 128);
    msg.extend_from_slice(QUOTE_DOMAIN);
    msg.extend_from_slice(&config.to_bytes());
    quote
        .serialize(&mut msg)
        .map_err(|_| error!(ParachuteError::InvalidQuote))?;
    Ok(msg)
}

// ---------------------------------------------------------------- state

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub quote_signer: Pubkey,
    pub usdc_mint: Pubkey,
    pub feed_id: [u8; 32],
    pub paused: bool,
    /// Deposits may not take the vault above this (USDC base units).
    pub max_tvl: u64,
    /// Largest payout one policy may have.
    pub max_payout: u64,
    /// Total liability may not exceed this share of the vault (bps).
    pub max_liability_bps: u16,
    /// At purchase, the price must be this far from the trigger (bps).
    pub min_distance_bps: u16,
    /// The price used at purchase must be at most this old.
    pub max_price_age_secs: u32,
    pub total_liability: u64,
    pub policies_sold: u64,
    pub policies_paid: u64,
    pub bump: u8,
    pub vault_bump: u8,
    pub shares_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Policy {
    pub owner: Pubkey,
    pub feed_id: [u8; 32],
    pub side: u8,
    pub trigger_price: i64,
    pub expo: i32,
    pub payout: u64,
    pub premium: u64,
    pub start_ts: i64,
    pub expiry_ts: i64,
    pub nonce: u64,
    pub status: u8,
    pub settled_price: i64,
    pub settled_publish_time: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq)]
pub struct Quote {
    pub buyer: Pubkey,
    pub feed_id: [u8; 32],
    pub side: u8,
    pub trigger_price: i64,
    pub expo: i32,
    pub payout: u64,
    pub premium: u64,
    pub duration_secs: u32,
    pub valid_until: i64,
    pub nonce: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct InitArgs {
    pub quote_signer: Pubkey,
    pub feed_id: [u8; 32],
    pub max_tvl: u64,
    pub max_payout: u64,
    pub max_liability_bps: u16,
    pub min_distance_bps: u16,
    pub max_price_age_secs: u32,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, Default)]
pub struct ConfigArgs {
    pub new_admin: Option<Pubkey>,
    pub quote_signer: Option<Pubkey>,
    pub paused: Option<bool>,
    pub max_tvl: Option<u64>,
    pub max_payout: Option<u64>,
    pub max_liability_bps: Option<u16>,
    pub min_distance_bps: Option<u16>,
    pub max_price_age_secs: Option<u32>,
}

// ---------------------------------------------------------------- events

#[event]
pub struct Deposited {
    pub depositor: Pubkey,
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct Withdrawn {
    pub withdrawer: Pubkey,
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct CoverBought {
    pub policy: Pubkey,
    pub owner: Pubkey,
    pub side: u8,
    pub trigger_price: i64,
    pub payout: u64,
    pub premium: u64,
    pub expiry_ts: i64,
}

#[event]
pub struct CoverPaid {
    pub policy: Pubkey,
    pub owner: Pubkey,
    pub payout: u64,
    pub price: i64,
    pub publish_time: i64,
}

#[event]
pub struct CoverExpired {
    pub policy: Pubkey,
    pub owner: Pubkey,
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(
        init, payer = admin, seeds = [VAULT_SEED], bump,
        token::mint = usdc_mint, token::authority = config,
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        init, payer = admin, seeds = [SHARES_SEED], bump,
        mint::decimals = usdc_mint.decimals, mint::authority = config,
    )]
    pub share_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub depositor: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = usdc_mint)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [SHARES_SEED], bump = config.shares_bump)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = usdc_mint, token::authority = depositor)]
    pub depositor_usdc: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint, token::authority = depositor)]
    pub depositor_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub withdrawer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = usdc_mint)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [SHARES_SEED], bump = config.shares_bump)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = usdc_mint)]
    pub withdrawer_usdc: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint, token::authority = withdrawer)]
    pub withdrawer_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(quote: Quote)]
pub struct BuyCover<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = usdc_mint)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = usdc_mint, token::authority = buyer)]
    pub buyer_usdc: Account<'info, TokenAccount>,
    /// One policy per (buyer, nonce): reusing a quote fails here.
    #[account(
        init, payer = buyer, space = 8 + Policy::INIT_SPACE,
        seeds = [POLICY_SEED, buyer.key().as_ref(), &quote.nonce.to_le_bytes()], bump,
    )]
    pub policy: Account<'info, Policy>,
    /// Owner is checked by Anchor: it must belong to the Pyth receiver program.
    pub price_update: Account<'info, PriceUpdateV2>,
    /// CHECK: address-constrained to the instructions sysvar.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Trigger<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = usdc_mint)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut, seeds = [VAULT_SEED], bump = config.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        seeds = [POLICY_SEED, policy.owner.as_ref(), &policy.nonce.to_le_bytes()],
        bump = policy.bump,
    )]
    pub policy: Account<'info, Policy>,
    /// Payout destination: must be a USDC account owned by the policy owner.
    #[account(mut, token::mint = usdc_mint, token::authority = policy.owner)]
    pub owner_usdc: Account<'info, TokenAccount>,
    pub price_update: Account<'info, PriceUpdateV2>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Expire<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [POLICY_SEED, policy.owner.as_ref(), &policy.nonce.to_le_bytes()],
        bump = policy.bump,
    )]
    pub policy: Account<'info, Policy>,
}

#[derive(Accounts)]
pub struct ClosePolicy<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut, close = owner, has_one = owner,
        seeds = [POLICY_SEED, owner.key().as_ref(), &policy.nonce.to_le_bytes()],
        bump = policy.bump,
    )]
    pub policy: Account<'info, Policy>,
}

#[cfg(test)]
mod discriminator_dump {
    use super::*;
    use anchor_lang::Discriminator;

    /// Prints every discriminator so the TypeScript SDK can be checked against them.
    #[test]
    fn dump() {
        let hex = |d: &[u8]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
        println!("ix initialize {}", hex(instruction::Initialize::DISCRIMINATOR));
        println!("ix set_config {}", hex(instruction::SetConfig::DISCRIMINATOR));
        println!("ix deposit {}", hex(instruction::Deposit::DISCRIMINATOR));
        println!("ix withdraw {}", hex(instruction::Withdraw::DISCRIMINATOR));
        println!("ix buy_cover {}", hex(instruction::BuyCover::DISCRIMINATOR));
        println!("ix trigger {}", hex(instruction::Trigger::DISCRIMINATOR));
        println!("ix expire {}", hex(instruction::Expire::DISCRIMINATOR));
        println!("ix close_policy {}", hex(instruction::ClosePolicy::DISCRIMINATOR));
        println!("acct Config {}", hex(Config::DISCRIMINATOR));
        println!("acct Policy {}", hex(Policy::DISCRIMINATOR));
        println!("acct PriceUpdateV2 {}", hex(PriceUpdateV2::DISCRIMINATOR));
        println!("space Config {} Policy {}", 8 + Config::INIT_SPACE, 8 + Policy::INIT_SPACE);
    }
}

#[cfg(test)]
mod quote_vector {
    use super::*;

    /// A fixed quote whose signed bytes the TypeScript SDK must reproduce exactly.
    #[test]
    fn dump_quote_message() {
        let q = Quote {
            buyer: Pubkey::new_from_array([7u8; 32]),
            feed_id: [0xefu8; 32],
            side: 1,
            trigger_price: -12_345_678_901,
            expo: -8,
            payout: 50_000_000,
            premium: 3_250_000,
            duration_secs: 86_400,
            valid_until: 1_765_000_000,
            nonce: 0xdead_beef_cafe,
        };
        let config = Pubkey::new_from_array([3u8; 32]);
        let m = quote_message(&config, &q).unwrap();
        let hex: String = m.iter().map(|b| format!("{b:02x}")).collect();
        println!("quote_message {hex}");
    }
}
