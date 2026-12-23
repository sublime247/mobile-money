#![cfg(test)]

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{token::StellarAssetClient, Address, Bytes, BytesN, Env, Vec};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn setup_token(env: &Env) -> (Address, Address) {
    let token_admin = Address::generate(env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
    (token_admin, token_id.address())
}

fn mint(env: &Env, token: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token).mint(to, &amount);
}

/// Canonical 32-byte preimage used in every happy-path test.
fn good_preimage(env: &Env) -> Bytes {
    Bytes::from_array(env, &[42u8; 32])
}

fn hashlock_of(env: &Env, preimage: &Bytes) -> BytesN<32> {
    env.crypto().sha256(preimage).into()
}

/// Deploy and initialize an HTLC contract (no multi-sig).
fn deploy_htlc(
    env: &Env,
    sender: &Address,
    receiver: &Address,
    token: &Address,
    amount: i128,
    timelock: u64,
) -> HtlcContractClient<'_> {
    let preimage = good_preimage(env);
    let hashlock = hashlock_of(env, &preimage);
    let contract_id = env.register(HtlcContract, ());
    let client = HtlcContractClient::new(env, &contract_id);
    client
        .initialize(
            sender,
            receiver,
            token,
            &amount,
            &hashlock,
            &timelock,
            &Vec::new(env),
            &0u32,
        )
        .unwrap();
    client
}

// ---------------------------------------------------------------------------
// Happy-path tests (carried over from the original test.rs, updated for the
// new Bytes preimage and Result-returning API)
// ---------------------------------------------------------------------------

#[test]
fn test_htlc_happy_path() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 100_000i128;
    mint(&env, &token, &sender, amount);

    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, 1000);

    let tc = soroban_sdk::token::Client::new(&env, &token);
    assert_eq!(tc.balance(&client.address), amount);
    assert_eq!(tc.balance(&receiver), 0);

    let preimage = good_preimage(&env);
    client.claim(&preimage, &Vec::new(&env)).unwrap();

    assert_eq!(tc.balance(&client.address), 0);
    assert_eq!(tc.balance(&receiver), amount);
    assert!(client.get_state().claimed);
}

#[test]
fn test_htlc_refund_after_timelock() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 100_000i128;
    mint(&env, &token, &sender, amount);

    let timelock = 1000u64;
    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, timelock);

    // Advance to exactly the timelock boundary.
    env.ledger().set_timestamp(timelock);

    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&sender),
        0
    );
    client.refund().unwrap();
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&sender),
        amount
    );
    assert!(client.get_state().refunded);
}

#[test]
fn test_htlc_refund_before_timelock_fails() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 100_000i128;
    mint(&env, &token, &sender, amount);

    let timelock = 1000u64;
    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, timelock);

    env.ledger().set_timestamp(timelock - 1);

    let result = client.try_refund();
    assert_eq!(result, Err(Ok(ContractError::TimelockNotExpired)));
}

// ---------------------------------------------------------------------------
// New acceptance-criteria tests
// ---------------------------------------------------------------------------

/// A preimage that is correct content but the wrong length (not 32 bytes)
/// must be rejected with `InvalidPreimageLength` before the hash is compared.
#[test]
fn test_claim_wrong_preimage_length_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 50_000i128;
    mint(&env, &token, &sender, amount);

    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, 2000);

    // 16-byte preimage — wrong length.
    let short_preimage = Bytes::from_slice(&env, &[42u8; 16]);
    let result = client.try_claim(&short_preimage, &Vec::new(&env));
    assert_eq!(result, Err(Ok(ContractError::InvalidPreimageLength)));

    // 64-byte preimage — also wrong length.
    let long_preimage: Bytes = {
        let mut b = good_preimage(&env);
        b.append(&good_preimage(&env));
        b
    };
    let result2 = client.try_claim(&long_preimage, &Vec::new(&env));
    assert_eq!(result2, Err(Ok(ContractError::InvalidPreimageLength)));

    // Balance is untouched.
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&client.address),
        amount
    );
}

/// A 32-byte preimage that does not hash to the stored hashlock must be
/// rejected with `InvalidPreimage`.
#[test]
fn test_claim_wrong_preimage_value_rejected() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 50_000i128;
    mint(&env, &token, &sender, amount);

    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, 2000);

    // All-zeroes is exactly 32 bytes but not the correct preimage.
    let wrong_preimage = Bytes::from_array(&env, &[0u8; 32]);
    let result = client.try_claim(&wrong_preimage, &Vec::new(&env));
    assert_eq!(result, Err(Ok(ContractError::InvalidPreimage)));

    // No funds moved.
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&client.address),
        amount
    );
}

/// A second claim after a successful claim must return `AlreadySettled`.
/// No token transfer may occur on the second call.
#[test]
fn test_double_claim_returns_already_settled() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 100_000i128;
    mint(&env, &token, &sender, amount);

    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, 5000);

    let preimage = good_preimage(&env);

    // First claim succeeds.
    client.claim(&preimage, &Vec::new(&env)).unwrap();
    assert!(client.get_state().claimed);
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&receiver),
        amount
    );

    // Second claim with the same preimage must fail with AlreadySettled.
    let result = client.try_claim(&preimage, &Vec::new(&env));
    assert_eq!(result, Err(Ok(ContractError::AlreadySettled)));

    // Receiver balance has not changed (no second transfer).
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&receiver),
        amount
    );
}

/// A refund attempt on an already-claimed HTLC must return `AlreadySettled`.
#[test]
fn test_refund_after_claim_returns_already_settled() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 75_000i128;
    mint(&env, &token, &sender, amount);

    let timelock = 1000u64;
    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, timelock);

    let preimage = good_preimage(&env);
    client.claim(&preimage, &Vec::new(&env)).unwrap();

    // Advance past the timelock and try to refund — must still be AlreadySettled.
    env.ledger().set_timestamp(timelock + 1);
    let result = client.try_refund();
    assert_eq!(result, Err(Ok(ContractError::AlreadySettled)));

    // Sender received nothing.
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&sender),
        0
    );
}

/// A claim attempt on an already-refunded HTLC must return `AlreadySettled`.
#[test]
fn test_claim_after_refund_returns_already_settled() {
    let env = Env::default();
    env.mock_all_auths();

    let sender = Address::generate(&env);
    let receiver = Address::generate(&env);
    let (_token_admin, token) = setup_token(&env);

    let amount = 60_000i128;
    mint(&env, &token, &sender, amount);

    let timelock = 500u64;
    env.ledger().set_timestamp(0);
    let client = deploy_htlc(&env, &sender, &receiver, &token, amount, timelock);

    env.ledger().set_timestamp(timelock);
    client.refund().unwrap();
    assert!(client.get_state().refunded);

    // A correct claim after a refund must be AlreadySettled, not transfer funds again.
    let preimage = good_preimage(&env);
    let result = client.try_claim(&preimage, &Vec::new(&env));
    assert_eq!(result, Err(Ok(ContractError::AlreadySettled)));

    // Receiver got nothing.
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&receiver),
        0
    );
}
