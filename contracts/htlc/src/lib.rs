#![no_std]
#![allow(clippy::too_many_arguments)]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env, Vec,
};

/// Typed errors returned by HTLC contract methods.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u32)]
pub enum ContractError {
    /// Contract has already been initialized.
    AlreadyInitialized = 1,
    /// Contract has not yet been initialized.
    NotInitialized = 2,
    /// Preimage must be exactly 32 bytes.
    InvalidPreimageLength = 3,
    /// SHA-256(preimage) does not equal the stored hashlock.
    InvalidPreimage = 4,
    /// The HTLC has already been claimed or refunded; no further state changes are allowed.
    AlreadySettled = 5,
    /// The timelock has not yet expired; refund is not available.
    TimelockNotExpired = 6,
    /// A signer supplied for multi-sig is not in the approved list.
    UnauthorizedSigner = 7,
    /// Fewer approved signatures were provided than required.
    InsufficientSignatures = 8,
    /// The required_signatures count is invalid for the given approved_signers list.
    InvalidMultisigConfig = 9,
}

/// Emitted when the receiver (or approved signers) successfully claims the HTLC.
#[contractevent(topics = ["htlc", "claimed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HtlcClaimed {
    /// The swap identity — SHA-256 of the hashlock, stable across the HTLC lifecycle.
    #[topic]
    pub swap_id: BytesN<32>,
    /// Address that received the tokens.
    #[topic]
    pub claimer: Address,
    /// Token amount transferred.
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct HtlcState {
    pub sender: Address,
    pub receiver: Address,
    pub token: Address,
    pub amount: i128,
    pub hashlock: BytesN<32>,
    pub timelock: u64,
    pub claimed: bool,
    pub refunded: bool,
    pub approved_signers: Vec<Address>,
    pub required_signatures: u32,
}

const HTLC: &str = "HTLC";

// ── TTL constants ─────────────────────────────────────────────────────────────
//
// Every entry point bumps instance TTL so active HTLC entries never expire
// prematurely into Soroban archival storage.
//
// MIN_TTL_THRESHOLD : extend is a no-op when remaining TTL already exceeds this.
// TARGET_TTL        : ledger count we restore the TTL to on each interaction.
const MIN_TTL_THRESHOLD: u32 = 1_000;
const TARGET_TTL: u32 = 10_000;

#[contract]
pub struct HtlcContract;

#[contractimpl]
impl HtlcContract {
    /// Initialize the HTLC. The sender must authorize this call and
    /// transfer `amount` tokens into the contract's own account.
    /// Optionally provide a list of approved signers and required signature count for multi-sig approval.
    pub fn initialize(
        env: Env,
        sender: Address,
        receiver: Address,
        token: Address,
        amount: i128,
        hashlock: BytesN<32>,
        timelock: u64,
        approved_signers: Vec<Address>,
        required_signatures: u32,
    ) -> Result<(), ContractError> {
        sender.require_auth();

        assert!(amount > 0, "amount must be positive");
        if env.storage().instance().has(&HTLC) {
            return Err(ContractError::AlreadyInitialized);
        }

        // Ensure timelock is in the future
        assert!(
            timelock > env.ledger().timestamp(),
            "timelock must be in the future"
        );

        // Validate multi-sig parameters if provided
        if !approved_signers.is_empty() {
            if required_signatures == 0 || required_signatures > approved_signers.len() {
                return Err(ContractError::InvalidMultisigConfig);
            }
        }

        // Pull funds from the sender into this contract.
        token::Client::new(&env, &token).transfer(&sender, env.current_contract_address(), &amount);

        env.storage().instance().set(
            &HTLC,
            &HtlcState {
                sender,
                receiver,
                token,
                amount,
                hashlock,
                timelock,
                claimed: false,
                refunded: false,
                approved_signers,
                required_signatures,
            },
        );

        // Extend the TTL of the instance storage to set up state renewal rules
        env.storage().instance().extend_ttl(1000, 10000);
        Ok(())
    }

    /// Claim funds by providing the preimage as raw bytes.
    ///
    /// The preimage **must** be exactly 32 bytes; any other length returns
    /// `ContractError::InvalidPreimageLength` before the hash is computed.
    /// A second claim or any claim after a refund returns
    /// `ContractError::AlreadySettled`.
    ///
    /// On success emits an `HtlcClaimed` event carrying the swap ID
    /// (the hashlock itself, as a stable identifier) and the claimer address.
    ///
    /// If multi-sig is enabled, requires authorization from the required number of approved signers.
    pub fn claim(env: Env, preimage: Bytes, signers: Vec<Address>) -> Result<(), ContractError> {
        let mut state: HtlcState = env
            .storage()
            .instance()
            .get(&HTLC)
            .expect("not initialised");

        // Guard: reject any attempt to modify an already-settled HTLC.
        if state.claimed || state.refunded {
            return Err(ContractError::AlreadySettled);
        }

        // Enforce exact 32-byte preimage length before hashing.
        if preimage.len() != 32 {
            return Err(ContractError::InvalidPreimageLength);
        }

        // Verify SHA-256(preimage) == hashlock.
        let hash: BytesN<32> = env.crypto().sha256(&preimage).into();
        if hash != state.hashlock {
            return Err(ContractError::InvalidPreimage);
        }

        // Multi-signature verification if approved signers are configured.
        if !state.approved_signers.is_empty() {
            let mut valid_signature_count = 0u32;
            for signer in signers.iter() {
                let is_approved = state
                    .approved_signers
                    .iter()
                    .any(|approved| approved == signer);
                if !is_approved {
                    return Err(ContractError::UnauthorizedSigner);
                }
                signer.require_auth();
                valid_signature_count += 1;
            }

            if valid_signature_count < state.required_signatures {
                return Err(ContractError::InsufficientSignatures);
            }
        } else {
            // No multi-sig — receiver must authorize.
            state.receiver.require_auth();
        }

        let claimer = state.receiver.clone();
        let amount = state.amount;
        let swap_id = state.hashlock.clone();

        // Transfer funds to the receiver.
        token::Client::new(&env, &state.token).transfer(
            &env.current_contract_address(),
            &state.receiver,
            &state.amount,
        );

        state.claimed = true;
        env.storage().instance().set(&HTLC, &state);
        env.storage().instance().extend_ttl(1000, 10000);

        // Emit HtlcClaimed event.
        HtlcClaimed {
            swap_id,
            claimer,
            amount,
        }
        .publish(&env);

        Ok(())
    }

    /// Refund funds to the sender after the timelock has expired.
    /// Returns `ContractError::AlreadySettled` if the HTLC was already claimed or refunded.
    pub fn refund(env: Env) -> Result<(), ContractError> {
        let mut state: HtlcState = env
            .storage()
            .instance()
            .get(&HTLC)
            .expect("not initialised");

        if state.claimed || state.refunded {
            return Err(ContractError::AlreadySettled);
        }

        // Check if timelock has expired.
        if env.ledger().timestamp() < state.timelock {
            return Err(ContractError::TimelockNotExpired);
        }

        // Transfer funds back to the sender.
        token::Client::new(&env, &state.token).transfer(
            &env.current_contract_address(),
            &state.sender,
            &state.amount,
        );

        state.refunded = true;
        env.storage().instance().set(&HTLC, &state);
        env.storage().instance().extend_ttl(1000, 10000);

        Ok(())
    }

    /// Return current HTLC state (read-only).
    pub fn get_state(env: Env) -> HtlcState {
        let state = env
            .storage()
            .instance()
            .get(&HTLC)
            .expect("not initialised");
        env.storage().instance().extend_ttl(MIN_TTL_THRESHOLD, TARGET_TTL);
        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::{Client as TokenClient, StellarAssetClient},
        Address, Bytes, BytesN, Env,
    };

    fn preimage_bytes(env: &Env) -> Bytes {
        Bytes::from_array(env, &[1u8; 32])
    }

    fn setup(
        custom_issuer: Option<Address>,
    ) -> (Env, Address, Address, Address, HtlcContractClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();

        let sender = Address::generate(&env);
        let receiver = Address::generate(&env);

        // Deploy a test SAC token.
        let token_admin = custom_issuer.unwrap_or_else(|| Address::generate(&env));
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
        let token_sac = StellarAssetClient::new(&env, &token_id.address());
        token_sac.mint(&sender, &1_000_000);

        let contract_id = env.register(HtlcContract, ());
        let client = HtlcContractClient::new(&env, &contract_id);

        (env, sender, receiver, token_id.address(), client)
    }

    fn hashlock_for(env: &Env, preimage: &Bytes) -> BytesN<32> {
        env.crypto().sha256(preimage).into()
    }

    fn init_htlc(
        env: &Env,
        client: &HtlcContractClient,
        sender: &Address,
        receiver: &Address,
        token: &Address,
        amount: i128,
        timelock: u64,
    ) {
        let preimage = preimage_bytes(env);
        let hashlock = hashlock_for(env, &preimage);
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
    }

    #[test]
    fn test_htlc_happy_path() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let preimage = preimage_bytes(&env);
        let hashlock = hashlock_for(&env, &preimage);
        let timelock = 1000;

        env.ledger().set_timestamp(100);

        client
            .initialize(
                &sender,
                &receiver,
                &token,
                &amount,
                &hashlock,
                &timelock,
                &Vec::new(&env),
                &0u32,
            )
            .unwrap();

        let state = client.get_state();
        assert_eq!(state.amount, amount);
        assert!(!state.claimed);

        client.claim(&preimage, &Vec::new(&env)).unwrap();

        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&receiver), amount);
        assert!(client.get_state().claimed);
    }

    #[test]
    fn test_htlc_refund() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let timelock = 1000;

        env.ledger().set_timestamp(100);
        init_htlc(&env, &client, &sender, &receiver, &token, amount, timelock);

        env.ledger().set_timestamp(1001);
        client.refund().unwrap();

        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&sender), 1_000_000);
        assert!(client.get_state().refunded);
    }

    #[test]
    fn test_setup_with_custom_issuer() {
        let env = Env::default();
        let custom_issuer = Address::generate(&env);
        let (env_out, _sender, _receiver, token, _client) = setup(Some(custom_issuer.clone()));

        let token_sac = StellarAssetClient::new(&env_out, &token);
        let recipient = Address::generate(&env_out);
        token_sac.mint(&recipient, &100);

        let token_client = TokenClient::new(&env_out, &token);
        assert_eq!(token_client.balance(&recipient), 100);
    }

    #[test]
    fn test_multisig_claim() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let preimage = preimage_bytes(&env);
        let hashlock = hashlock_for(&env, &preimage);
        let timelock = 1000;

        env.ledger().set_timestamp(100);

        let signer1 = Address::generate(&env);
        let signer2 = Address::generate(&env);
        let signer3 = Address::generate(&env);

        let mut approved_signers: Vec<Address> = Vec::new(&env);
        approved_signers.push_back(signer1.clone());
        approved_signers.push_back(signer2.clone());
        approved_signers.push_back(signer3.clone());

        client
            .initialize(
                &sender,
                &receiver,
                &token,
                &amount,
                &hashlock,
                &timelock,
                &approved_signers,
                &2u32,
            )
            .unwrap();

        let state = client.get_state();
        assert_eq!(state.approved_signers.len(), 3);
        assert_eq!(state.required_signatures, 2);

        let mut signers: Vec<Address> = Vec::new(&env);
        signers.push_back(signer1.clone());
        signers.push_back(signer2.clone());
        client.claim(&preimage, &signers).unwrap();

        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&receiver), amount);
        assert!(client.get_state().claimed);
    }

    #[test]
    fn test_multisig_insufficient_signatures() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let preimage = preimage_bytes(&env);
        let hashlock = hashlock_for(&env, &preimage);
        let timelock = 1000;

        env.ledger().set_timestamp(100);

        let signer1 = Address::generate(&env);
        let signer2 = Address::generate(&env);
        let signer3 = Address::generate(&env);

        let mut approved_signers: Vec<Address> = Vec::new(&env);
        approved_signers.push_back(signer1.clone());
        approved_signers.push_back(signer2.clone());
        approved_signers.push_back(signer3.clone());

        client
            .initialize(
                &sender,
                &receiver,
                &token,
                &amount,
                &hashlock,
                &timelock,
                &approved_signers,
                &2u32,
            )
            .unwrap();

        let mut signers: Vec<Address> = Vec::new(&env);
        signers.push_back(signer1.clone());

        let result = client.try_claim(&preimage, &signers);
        assert_eq!(result, Err(Ok(ContractError::InsufficientSignatures)));
    }

    #[test]
    fn test_multisig_unapproved_signer() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let preimage = preimage_bytes(&env);
        let hashlock = hashlock_for(&env, &preimage);
        let timelock = 1000;

        env.ledger().set_timestamp(100);

        let signer1 = Address::generate(&env);
        let signer2 = Address::generate(&env);

        let mut approved_signers: Vec<Address> = Vec::new(&env);
        approved_signers.push_back(signer1.clone());
        approved_signers.push_back(signer2.clone());

        client
            .initialize(
                &sender,
                &receiver,
                &token,
                &amount,
                &hashlock,
                &timelock,
                &approved_signers,
                &1u32,
            )
            .unwrap();

        let unapproved = Address::generate(&env);
        let mut signers: Vec<Address> = Vec::new(&env);
        signers.push_back(unapproved);

        let result = client.try_claim(&preimage, &signers);
        assert_eq!(result, Err(Ok(ContractError::UnauthorizedSigner)));
    }

    #[test]
    fn test_multisig_invalid_required_signatures() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let preimage = preimage_bytes(&env);
        let hashlock = hashlock_for(&env, &preimage);
        let timelock = 1000;

        env.ledger().set_timestamp(100);

        let signer1 = Address::generate(&env);
        let signer2 = Address::generate(&env);

        let mut approved_signers: Vec<Address> = Vec::new(&env);
        approved_signers.push_back(signer1.clone());
        approved_signers.push_back(signer2.clone());

        // required_signatures (3) > approved_signers.len() (2)
        let result = client.try_initialize(
            &sender,
            &receiver,
            &token,
            &amount,
            &hashlock,
            &timelock,
            &approved_signers,
            &3u32,
        );
        assert_eq!(result, Err(Ok(ContractError::InvalidMultisigConfig)));
    }

    #[test]
    fn test_htlc_refund_before_timelock_fails() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let timelock = 1000;

        env.ledger().set_timestamp(100);
        init_htlc(&env, &client, &sender, &receiver, &token, amount, timelock);

        env.ledger().set_timestamp(999);
        let result = client.try_refund();
        assert_eq!(result, Err(Ok(ContractError::TimelockNotExpired)));
    }

    #[test]
    fn test_htlc_refund_exact_timelock() {
        let (env, sender, receiver, token, client) = setup(None);
        let amount: i128 = 500_000;
        let timelock = 1000;

        env.ledger().set_timestamp(100);
        init_htlc(&env, &client, &sender, &receiver, &token, amount, timelock);

        env.ledger().set_timestamp(1000);
        client.refund().unwrap();

        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&sender), 1_000_000);
        assert!(client.get_state().refunded);
    }
}
