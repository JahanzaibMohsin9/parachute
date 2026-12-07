//! Checks that the instruction just before ours is a native ed25519
//! signature check over exactly our message, by the expected signer.
//!
//! The ed25519 program has already verified the signature when the
//! transaction runs. Our job is only to make sure it verified the right
//! public key and the right bytes.

use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

use crate::errors::ParachuteError;

pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

const HEADER_LEN: usize = 2; // num_signatures (u8) + padding (u8)
const OFFSETS_LEN: usize = 14; // 7 x u16
const THIS_INSTRUCTION: u16 = u16::MAX;

fn read_u16(data: &[u8], at: usize) -> Result<u16> {
    let b = data
        .get(at..at + 2)
        .ok_or(error!(ParachuteError::BadSignatureInstruction))?;
    Ok(u16::from_le_bytes([b[0], b[1]]))
}

fn slice(data: &[u8], offset: u16, len: usize) -> Result<&[u8]> {
    let start = offset as usize;
    data.get(start..start + len)
        .ok_or(error!(ParachuteError::BadSignatureInstruction))
}

/// Parse a single-signature ed25519 instruction's data into (pubkey, message).
/// Every offset must point inside this same instruction (index u16::MAX),
/// so the signed bytes can't be swapped for bytes elsewhere in the tx.
pub fn parse_ed25519_data(data: &[u8]) -> Result<([u8; 32], Vec<u8>)> {
    require!(
        data.len() >= HEADER_LEN + OFFSETS_LEN && data[0] == 1,
        ParachuteError::BadSignatureInstruction
    );
    let o = HEADER_LEN;
    let _sig_offset = read_u16(data, o)?;
    let sig_ix = read_u16(data, o + 2)?;
    let pk_offset = read_u16(data, o + 4)?;
    let pk_ix = read_u16(data, o + 6)?;
    let msg_offset = read_u16(data, o + 8)?;
    let msg_size = read_u16(data, o + 10)?;
    let msg_ix = read_u16(data, o + 12)?;
    require!(
        sig_ix == THIS_INSTRUCTION && pk_ix == THIS_INSTRUCTION && msg_ix == THIS_INSTRUCTION,
        ParachuteError::BadSignatureInstruction
    );
    let mut pk = [0u8; 32];
    pk.copy_from_slice(slice(data, pk_offset, 32)?);
    let msg = slice(data, msg_offset, msg_size as usize)?.to_vec();
    Ok((pk, msg))
}

/// Require that the previous instruction verified `expected_signer` signing `expected_message`.
pub fn verify_previous_ed25519(
    ix_sysvar: &AccountInfo,
    expected_signer: &Pubkey,
    expected_message: &[u8],
) -> Result<()> {
    let current = load_current_index_checked(ix_sysvar)?;
    require!(current > 0, ParachuteError::BadSignatureInstruction);
    let prev = load_instruction_at_checked((current - 1) as usize, ix_sysvar)?;
    require!(
        prev.program_id.to_bytes() == ED25519_PROGRAM_ID.to_bytes(),
        ParachuteError::BadSignatureInstruction
    );
    require!(prev.accounts.is_empty(), ParachuteError::BadSignatureInstruction);
    let (pk, msg) = parse_ed25519_data(&prev.data)?;
    require!(pk == expected_signer.to_bytes(), ParachuteError::WrongQuoteSigner);
    require!(msg == expected_message, ParachuteError::QuoteMismatch);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build instruction data the way web3.js `Ed25519Program.createInstructionWithPublicKey` does.
    fn build(pk: [u8; 32], msg: &[u8], ix_index: u16) -> Vec<u8> {
        let pk_off: u16 = 16;
        let sig_off: u16 = pk_off + 32;
        let msg_off: u16 = sig_off + 64;
        let mut d = vec![1u8, 0u8];
        for v in [sig_off, ix_index, pk_off, ix_index, msg_off, msg.len() as u16, ix_index] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(&pk);
        d.extend_from_slice(&[7u8; 64]);
        d.extend_from_slice(msg);
        d
    }

    #[test]
    fn parses_web3js_layout() {
        let pk = [9u8; 32];
        let (got_pk, got_msg) = parse_ed25519_data(&build(pk, b"hello", u16::MAX)).unwrap();
        assert_eq!(got_pk, pk);
        assert_eq!(got_msg, b"hello");
    }

    #[test]
    fn rejects_cross_instruction_offsets() {
        assert!(parse_ed25519_data(&build([1u8; 32], b"x", 0)).is_err());
    }

    #[test]
    fn rejects_truncated() {
        let mut d = build([1u8; 32], b"hello", u16::MAX);
        d.truncate(d.len() - 2);
        assert!(parse_ed25519_data(&d).is_err());
        assert!(parse_ed25519_data(&[1u8]).is_err());
    }
}
