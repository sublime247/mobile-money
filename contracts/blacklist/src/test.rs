use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    Event, IntoVal,
};

fn setup() -> (Env, Address, BlacklistContractClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(BlacklistContract, ());
    let client = BlacklistContractClient::new(&env, &contract_id);
    client.initialize(&admin);

    (env, admin, client)
}

#[test]
fn test_propose_admin_sets_pending_and_emits_event() {
    let (env, admin, client) = setup();
    let new_admin = Address::generate(&env);

    assert_eq!(client.get_pending_admin(), None);

    client.propose_admin(&new_admin);

    let expected = AdminProposed {
        current_admin: admin.clone(),
        pending_admin: new_admin.clone(),
    };
    assert_eq!(
        env.events().all(),
        [expected.to_xdr(&env, &client.address)]
    );

    assert_eq!(client.get_admin(), admin);
    assert_eq!(client.get_pending_admin(), Some(new_admin));
}

#[test]
fn test_accept_admin_completes_transfer_and_emits_event() {
    let (env, admin, client) = setup();
    let new_admin = Address::generate(&env);

    client.propose_admin(&new_admin);
    client.accept_admin();

    let expected = AdminTransferred {
        old_admin: admin,
        new_admin: new_admin.clone(),
    };
    assert_eq!(
        env.events().all(),
        [expected.to_xdr(&env, &client.address)]
    );

    assert_eq!(client.get_admin(), new_admin);
    assert_eq!(client.get_pending_admin(), None);

    // New admin can now perform admin-only operations.
    let wallet = Address::generate(&env);
    client.add(&wallet, &String::from_str(&env, "sanctions"));
    assert!(client.is_blacklisted(&wallet));
}

#[test]
fn test_accept_admin_without_proposal_fails() {
    let (_env, _admin, client) = setup();

    let result = client.try_accept_admin();
    assert_eq!(result, Err(Ok(BlacklistError::NoPendingAdmin)));
}

#[test]
#[should_panic]
fn test_propose_admin_requires_current_admin_auth() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let new_admin = Address::generate(&env);
    let contract_id = env.register(BlacklistContract, ());
    let client = BlacklistContractClient::new(&env, &contract_id);

    env.mock_all_auths();
    client.initialize(&admin);
    env.set_auths(&[]);

    client.propose_admin(&new_admin);
}

#[test]
#[should_panic]
fn test_accept_admin_rejects_unauthorized_caller() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let pending_admin = Address::generate(&env);
    let attacker = Address::generate(&env);
    let contract_id = env.register(BlacklistContract, ());
    let client = BlacklistContractClient::new(&env, &contract_id);

    env.mock_all_auths();
    client.initialize(&admin);
    client.propose_admin(&pending_admin);

    // Only mock auth for an unrelated address, not pending_admin.
    env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "accept_admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);

    client.accept_admin();
}

#[test]
fn test_accept_admin_with_pending_admin_auth_succeeds() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let pending_admin = Address::generate(&env);
    let contract_id = env.register(BlacklistContract, ());
    let client = BlacklistContractClient::new(&env, &contract_id);

    env.mock_all_auths();
    client.initialize(&admin);
    client.propose_admin(&pending_admin);

    env.mock_auths(&[MockAuth {
        address: &pending_admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "accept_admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);

    client.accept_admin();
    assert_eq!(client.get_admin(), pending_admin);
    assert_eq!(client.get_pending_admin(), None);
}
