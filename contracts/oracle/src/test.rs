extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, testutils::Ledger, Address, Env};

fn setup_feed(
    env: &Env,
    max_staleness: u64,
    max_deviation_bps: u32,
) -> (
    OracleContractClient<'_>,
    Address,
    Address,
    Address,
    Address,
) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let feeder = Address::generate(env);
    let asset_in = Address::generate(env);
    let asset_out = Address::generate(env);

    let oracle_id = env.register(OracleContract, ());
    let client = OracleContractClient::new(env, &oracle_id);
    client.initialize_feed(&admin, &max_staleness, &max_deviation_bps);
    client.set_feeder(&feeder, &true);

    (client, admin, feeder, asset_in, asset_out)
}

#[test]
fn update_and_get_price_succeeds_within_staleness_window() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);

    let (client, _admin, feeder, asset_in, asset_out) = setup_feed(&env, 300, 500);
    client.update_price(&feeder, &asset_in, &asset_out, &10_000, &false);

    // At exactly max_staleness boundary (1_300 - 1_000 == 300), still fresh.
    env.ledger().with_mut(|li| li.timestamp = 1_300);
    let feed = client.get_price(&asset_in, &asset_out);
    assert_eq!(feed.price, 10_000);
    assert_eq!(feed.updated_at, 1_000);
}

#[test]
fn get_price_rejects_stale_timestamp() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);

    let (client, _admin, feeder, asset_in, asset_out) = setup_feed(&env, 300, 500);
    client.update_price(&feeder, &asset_in, &asset_out, &10_000, &false);

    // One second past max_staleness -> StalePrice.
    env.ledger().with_mut(|li| li.timestamp = 1_301);
    let res = client.try_get_price(&asset_in, &asset_out);
    assert_eq!(res, Err(Ok(OracleError::StalePrice)));
}

#[test]
fn update_price_rejects_excessive_deviation_without_override() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);

    // Max 5% (500 bps) deviation.
    let (client, _admin, feeder, asset_in, asset_out) = setup_feed(&env, 300, 500);
    client.update_price(&feeder, &asset_in, &asset_out, &10_000, &false);

    // +5% (10_500) is within limit.
    client.update_price(&feeder, &asset_in, &asset_out, &10_500, &false);
    assert_eq!(client.get_price(&asset_in, &asset_out).price, 10_500);

    // +10% jump (11_550) without override -> DeviationTooHigh.
    let res = client.try_update_price(&feeder, &asset_in, &asset_out, &11_550, &false);
    assert_eq!(res, Err(Ok(OracleError::DeviationTooHigh)));

    // -10% drop (9_450) without override -> DeviationTooHigh.
    let res = client.try_update_price(&feeder, &asset_in, &asset_out, &9_450, &false);
    assert_eq!(res, Err(Ok(OracleError::DeviationTooHigh)));

    // Explicit override allows the large jump.
    client.update_price(&feeder, &asset_in, &asset_out, &12_000, &true);
    assert_eq!(client.get_price(&asset_in, &asset_out).price, 12_000);
}

#[test]
fn update_price_rejects_unauthorized_feeder() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);

    let (client, _admin, _feeder, asset_in, asset_out) = setup_feed(&env, 300, 500);
    let intruder = Address::generate(&env);

    let res = client.try_update_price(&intruder, &asset_in, &asset_out, &10_000, &false);
    assert_eq!(res, Err(Ok(OracleError::Unauthorized)));
}

#[test]
fn revoked_feeder_cannot_update_price() {
    let env = Env::default();
    env.ledger().with_mut(|li| li.timestamp = 1_000);

    let (client, _admin, feeder, asset_in, asset_out) = setup_feed(&env, 300, 500);
    client.set_feeder(&feeder, &false);

    let res = client.try_update_price(&feeder, &asset_in, &asset_out, &10_000, &false);
    assert_eq!(res, Err(Ok(OracleError::Unauthorized)));
}

#[test]
fn update_price_rejects_non_positive_price() {
    let env = Env::default();
    let (client, _admin, feeder, asset_in, asset_out) = setup_feed(&env, 300, 500);

    assert_eq!(
        client.try_update_price(&feeder, &asset_in, &asset_out, &0, &false),
        Err(Ok(OracleError::InvalidAmount))
    );
    assert_eq!(
        client.try_update_price(&feeder, &asset_in, &asset_out, &-100, &false),
        Err(Ok(OracleError::InvalidAmount))
    );
}
