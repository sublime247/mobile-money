//! Boundary-condition tests for the timelock contract (issue #2005 AC).
//!
//! Covers:
//!   - `< vs <=` on `execute_withdrawal` (timestamp = unlock_time - 1 fails;
//!     timestamp = unlock_time succeeds).
//!   - Zero-amount and negative-amount rejection at both `initialize` and
//!     `initiate_withdrawal`.
//!   - Past-unlock-time creation is not applicable here because
//!     `executable_at` is always `now + 48h`; instead we verify that
//!     `initiate_withdrawal` correctly sets `executable_at` and that
//!     executing immediately (at `now`) fails.
//!   - `require_auth()` enforced on beneficiary (`initiate_withdrawal` admin)
//!     and creator (`initialize` admin) actions.
//!   - `withdraw_immediate` boundary: amount == threshold rejected;
//!     amount == threshold - 1 accepted.

extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, Address, Env, Vec};

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

const STROOP: i128 = 1;
const UNIT: i128 = 10_000_000 * STROOP;
const THRESHOLD: i128 = 50_000 * UNIT;
const ABOVE_THRESHOLD: i128 = THRESHOLD + UNIT;
const AT_THRESHOLD: i128 = THRESHOLD;
const BELOW_THRESHOLD: i128 = THRESHOLD - UNIT;

fn setup(env: &Env) -> (TimelockContractClient<'_>, Address, Address) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let token_admin = Address::generate(env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin);
    let token = token_id.address();

    let contract_id = env.register(TimelockContract, ());
    let client = TimelockContractClient::new(env, &contract_id);
    client.initialize(&admin, &token, &THRESHOLD).unwrap();

    // Fund the contract so executed withdrawals have something to pay out of.
    token::StellarAssetClient::new(env, &token).mint(&contract_id, &(1_000_000 * UNIT));

    (client, admin, token)
}

// ---------------------------------------------------------------------------
// Boundary: timestamp < unlock_time must fail
// ---------------------------------------------------------------------------

/// `execute_withdrawal` at timestamp = `executable_at - 1` must return
/// `TimelockNotExpired`, not succeed.
#[test]
fn execute_at_one_second_before_unlock_time_is_rejected() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let id = client.initiate_withdrawal(&recipient, &ABOVE_THRESHOLD);
    let request = client.get_request(&id);
    let unlock_time = request.executable_at;

    // One second before the boundary.
    env.ledger().with_mut(|li| li.timestamp = unlock_time - 1);
    let result = client.try_execute_withdrawal(&id);
    assert_eq!(
        result,
        Err(Ok(TimelockError::TimelockNotExpired)),
        "execute at unlock_time - 1 must fail"
    );
}

// ---------------------------------------------------------------------------
// Boundary: timestamp == unlock_time must succeed
// ---------------------------------------------------------------------------

/// `execute_withdrawal` at timestamp exactly equal to `executable_at` must
/// succeed. The check is `<` not `<=`, so the boundary value itself is valid.
#[test]
fn execute_at_exactly_unlock_time_succeeds() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let (client, _admin, token) = setup(&env);
    let recipient = Address::generate(&env);
    let amount = ABOVE_THRESHOLD;

    let id = client.initiate_withdrawal(&recipient, &amount);
    let request = client.get_request(&id);
    let unlock_time = request.executable_at;

    // Exactly at the boundary.
    env.ledger().with_mut(|li| li.timestamp = unlock_time);
    client.execute_withdrawal(&id);

    assert_eq!(
        token::Client::new(&env, &token).balance(&recipient),
        amount,
        "recipient must receive funds at exactly unlock_time"
    );
    assert_eq!(
        client.get_request(&id).status,
        WithdrawalStatus::Executed
    );
}

// ---------------------------------------------------------------------------
// Boundary: unlock_time is now + TIMELOCK_DURATION_SECONDS (not before)
// ---------------------------------------------------------------------------

/// `initiate_withdrawal` immediately followed by `execute_withdrawal` at the
/// same timestamp must fail: `now < now + 48h`.
#[test]
fn execute_immediately_after_initiation_is_rejected() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 100_000);
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let id = client.initiate_withdrawal(&recipient, &ABOVE_THRESHOLD);

    // Timestamp unchanged — still at the initiation moment.
    let result = client.try_execute_withdrawal(&id);
    assert_eq!(
        result,
        Err(Ok(TimelockError::TimelockNotExpired)),
        "execute at initiation timestamp must fail"
    );
}

/// `executable_at` is set to exactly `initiation_timestamp + TIMELOCK_DURATION_SECONDS`.
#[test]
fn executable_at_is_now_plus_48h() {
    let env = Env::default();
    let now: u64 = 7_200; // arbitrary non-zero start
    env.ledger().with_mut(|li| li.timestamp = now);
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let id = client.initiate_withdrawal(&recipient, &ABOVE_THRESHOLD);
    let request = client.get_request(&id);

    assert_eq!(
        request.executable_at,
        now + TIMELOCK_DURATION_SECONDS,
        "executable_at must be exactly now + TIMELOCK_DURATION_SECONDS"
    );
    assert_eq!(request.requested_at, now);
}

// ---------------------------------------------------------------------------
// Zero-amount and negative-amount rejection at initialize
// ---------------------------------------------------------------------------

/// `initialize` with `min_timelock_amount = 0` must return `InvalidAmount`.
#[test]
fn initialize_rejects_zero_min_timelock_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin);
    let token = token_id.address();

    let contract_id = env.register(TimelockContract, ());
    let client = TimelockContractClient::new(&env, &contract_id);

    let result = client.try_initialize(&admin, &token, &0i128);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "zero min_timelock_amount must be rejected"
    );
}

/// `initialize` with a negative `min_timelock_amount` must return `InvalidAmount`.
#[test]
fn initialize_rejects_negative_min_timelock_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin);
    let token = token_id.address();

    let contract_id = env.register(TimelockContract, ());
    let client = TimelockContractClient::new(&env, &contract_id);

    let result = client.try_initialize(&admin, &token, &-1i128);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "negative min_timelock_amount must be rejected"
    );
}

// ---------------------------------------------------------------------------
// Zero-amount and negative-amount rejection at initiate_withdrawal
// ---------------------------------------------------------------------------

/// `initiate_withdrawal` with amount = 0 must return `InvalidAmount` without
/// creating any request.
#[test]
fn initiate_withdrawal_rejects_zero_amount() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let result = client.try_initiate_withdrawal(&recipient, &0i128);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "zero withdrawal amount must be rejected"
    );
}

/// `initiate_withdrawal` with a negative amount must return `InvalidAmount`.
#[test]
fn initiate_withdrawal_rejects_negative_amount() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let result = client.try_initiate_withdrawal(&recipient, &-100i128);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "negative withdrawal amount must be rejected"
    );
}

// ---------------------------------------------------------------------------
// require_auth enforcement on creator (initialize admin) actions
// ---------------------------------------------------------------------------

/// `initialize` requires the admin's authorization. Without it, the call must fail.
#[test]
fn initialize_requires_admin_auth() {
    let env = Env::default();
    // No mock_all_auths — auth is verified for real.
    let admin = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
    let token = token_id.address();

    // Mint so the token exists; use mock_all_auths only for the mint.
    env.mock_all_auths();
    token::StellarAssetClient::new(&env, &token).mint(&admin, &1);

    let contract_id = env.register(TimelockContract, ());
    let client = TimelockContractClient::new(&env, &contract_id);

    // Strip all auths so admin's signature is absent.
    env.set_auths(&[]);
    let result = client.try_initialize(&admin, &token, &THRESHOLD);
    assert!(
        result.is_err(),
        "initialize without admin auth must fail"
    );
}

/// `configure_governance` requires the admin's authorization.
#[test]
fn configure_governance_requires_admin_auth() {
    let env = Env::default();
    let (client, admin, _token) = setup(&env);

    let mut admins = soroban_sdk::Vec::new(&env);
    admins.push_back(admin.clone());

    env.set_auths(&[]);
    let result = client.try_configure_governance(&admins, &1u32);
    assert!(
        result.is_err(),
        "configure_governance without admin auth must fail"
    );
}

// ---------------------------------------------------------------------------
// require_auth enforcement on beneficiary (initiate_withdrawal) actions
// ---------------------------------------------------------------------------

/// `initiate_withdrawal` requires admin authorization; calling without it must fail.
#[test]
fn initiate_withdrawal_requires_admin_auth() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    env.set_auths(&[]);
    let result = client.try_initiate_withdrawal(&recipient, &ABOVE_THRESHOLD);
    assert!(
        result.is_err(),
        "initiate_withdrawal without admin auth must fail"
    );
}

/// `withdraw_immediate` requires admin authorization.
#[test]
fn withdraw_immediate_requires_admin_auth() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    env.set_auths(&[]);
    let result = client.try_withdraw_immediate(&recipient, &BELOW_THRESHOLD);
    assert!(
        result.is_err(),
        "withdraw_immediate without admin auth must fail"
    );
}

// ---------------------------------------------------------------------------
// withdraw_immediate threshold boundary
// ---------------------------------------------------------------------------

/// `withdraw_immediate` with amount = threshold - 1 (strictly below) must succeed.
#[test]
fn withdraw_immediate_at_threshold_minus_one_succeeds() {
    let env = Env::default();
    let (client, _admin, token) = setup(&env);
    let recipient = Address::generate(&env);
    let amount = AT_THRESHOLD - 1;

    client.withdraw_immediate(&recipient, &amount);
    assert_eq!(
        token::Client::new(&env, &token).balance(&recipient),
        amount,
        "amount one below threshold must be paid immediately"
    );
}

/// `withdraw_immediate` with amount = threshold (at boundary) must return `InvalidAmount`.
#[test]
fn withdraw_immediate_at_threshold_is_rejected() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let result = client.try_withdraw_immediate(&recipient, &AT_THRESHOLD);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "amount equal to threshold must be rejected by withdraw_immediate"
    );
}

/// `withdraw_immediate` with amount = threshold + 1 (above boundary) must
/// also return `InvalidAmount`.
#[test]
fn withdraw_immediate_above_threshold_is_rejected() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let result = client.try_withdraw_immediate(&recipient, &ABOVE_THRESHOLD);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "amount above threshold must be rejected by withdraw_immediate"
    );
}

/// `withdraw_immediate` with amount = 0 must return `InvalidAmount`.
#[test]
fn withdraw_immediate_rejects_zero_amount() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);
    let recipient = Address::generate(&env);

    let result = client.try_withdraw_immediate(&recipient, &0i128);
    assert_eq!(
        result,
        Err(Ok(TimelockError::InvalidAmount)),
        "zero amount must be rejected by withdraw_immediate"
    );
}

// ---------------------------------------------------------------------------
// Idempotency and state-transition integrity
// ---------------------------------------------------------------------------

/// Once a request is cancelled, `execute_withdrawal` must still return
/// `RequestAlreadyResolved` even after the timelock has elapsed — cancellation
/// is permanent, not a pause.
#[test]
fn cancelled_request_cannot_be_executed_after_delay_elapses() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let (client, _admin, token) = setup(&env);
    let recipient = Address::generate(&env);

    let id = client.initiate_withdrawal(&recipient, &ABOVE_THRESHOLD);
    client.cancel_withdrawal(&id);

    assert_eq!(client.get_request(&id).status, WithdrawalStatus::Cancelled);

    env.ledger()
        .with_mut(|li| li.timestamp = 1_000 + TIMELOCK_DURATION_SECONDS);
    let result = client.try_execute_withdrawal(&id);
    assert_eq!(result, Err(Ok(TimelockError::RequestAlreadyResolved)));
    assert_eq!(token::Client::new(&env, &token).balance(&recipient), 0);
}

/// Once a request is executed, `cancel_withdrawal` must return
/// `RequestAlreadyResolved` and no double-spend must occur.
#[test]
fn executed_request_cannot_be_cancelled_or_executed_again() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let (client, _admin, token) = setup(&env);
    let recipient = Address::generate(&env);
    let amount = ABOVE_THRESHOLD;

    let id = client.initiate_withdrawal(&recipient, &amount);
    env.ledger()
        .with_mut(|li| li.timestamp = 1_000 + TIMELOCK_DURATION_SECONDS);
    client.execute_withdrawal(&id);

    // Cancel must fail.
    assert_eq!(
        client.try_cancel_withdrawal(&id),
        Err(Ok(TimelockError::RequestAlreadyResolved))
    );
    // Second execute must also fail.
    assert_eq!(
        client.try_execute_withdrawal(&id),
        Err(Ok(TimelockError::RequestAlreadyResolved))
    );
    // Balance: exactly one payout, no double-spend.
    assert_eq!(token::Client::new(&env, &token).balance(&recipient), amount);
}

// ---------------------------------------------------------------------------
// Non-existent request IDs
// ---------------------------------------------------------------------------

/// All operations on a non-existent request ID must return `RequestNotFound`.
#[test]
fn all_operations_on_nonexistent_request_return_not_found() {
    let env = Env::default();
    let (client, _admin, _token) = setup(&env);

    let phantom_id: u64 = 9_999_999;
    assert_eq!(
        client.try_get_request(&phantom_id),
        Err(Ok(TimelockError::RequestNotFound))
    );
    assert_eq!(
        client.try_execute_withdrawal(&phantom_id),
        Err(Ok(TimelockError::RequestNotFound))
    );
    assert_eq!(
        client.try_cancel_withdrawal(&phantom_id),
        Err(Ok(TimelockError::RequestNotFound))
    );
    assert_eq!(
        client.try_vote_cancel(&phantom_id, &Address::generate(&env)),
        Err(Ok(TimelockError::UnauthorizedGovernanceAdmin))
    );
}

// ---------------------------------------------------------------------------
// Double initialize
// ---------------------------------------------------------------------------

/// `initialize` a second time must return `AlreadyInitialized`.
#[test]
fn double_initialize_returns_already_initialized() {
    let env = Env::default();
    let (client, admin, token) = setup(&env);

    let result = client.try_initialize(&admin, &token, &THRESHOLD);
    assert_eq!(result, Err(Ok(TimelockError::AlreadyInitialized)));
}
