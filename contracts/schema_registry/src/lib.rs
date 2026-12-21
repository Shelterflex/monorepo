#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, Bytes, BytesN, Env, Symbol, Vec,
};

/// Error types for the schema registry contract (#2265, #2288)
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum SchemaRegistryError {
    AlreadyInitialized = 2001,
    NotInitialized = 2002,
    NotAuthorized = 2003,
    InvalidTransition = 2004,
    TransitionNotSupported = 2005,
    AlreadyExecuted = 2006,
    ReceiptNotFound = 2007,
}

/// Data storage keys for the schema registry
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Version,
    Transitions,
    /// Receipt of an executed migration, keyed by (from_version, to_version)
    Receipt(u32, u32),
}

/// Represents a supported schema version transition
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transition {
    from_version: u32,
    to_version: u32,
}

/// Proof that a registered transition was executed.
/// `digest` is SHA-256 over the other fields, so `verify_migration` can confirm
/// that the stored receipt still matches the inputs it was built from.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationReceipt {
    pub from_version: u32,
    pub to_version: u32,
    pub ledger_sequence: u32,
    pub registry_version: u32,
    pub digest: BytesN<32>,
}

/// The schema registry contract manages allowed schema version transitions
#[contract]
pub struct SchemaRegistry;

#[contractimpl]
impl SchemaRegistry {
    /// Initialize the schema registry with an admin address.
    /// Can only be called once.
    pub fn initialize(env: Env, admin: Address) -> Result<(), SchemaRegistryError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(SchemaRegistryError::AlreadyInitialized);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Version, &0u32);
        env.storage()
            .instance()
            .set::<_, Vec<Transition>>(&DataKey::Transitions, &Vec::new(&env));

        env.events().publish(
            (
                Symbol::new(&env, "SchemaRegistry"),
                Symbol::new(&env, "initialized"),
            ),
            admin,
        );

        Ok(())
    }

    /// Register a supported schema version transition.
    /// Only the admin can register transitions.
    pub fn register_transition(
        env: Env,
        from_version: u32,
        to_version: u32,
    ) -> Result<(), SchemaRegistryError> {
        Self::check_initialized(&env)?;
        Self::check_admin(&env)?;

        if from_version >= to_version {
            return Err(SchemaRegistryError::InvalidTransition);
        }

        let mut transitions: Vec<Transition> = env
            .storage()
            .instance()
            .get(&DataKey::Transitions)
            .unwrap_or_else(|| Vec::new(&env));

        let new_transition = Transition {
            from_version,
            to_version,
        };

        // Avoid duplicate transitions
        if !transitions.iter().any(|t| t == &new_transition) {
            transitions.push_back(new_transition.clone());
        }

        env.storage()
            .instance()
            .set(&DataKey::Transitions, &transitions);

        // Increment registry version to track metadata changes
        let current_version: u32 = env.storage().instance().get(&DataKey::Version).unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::Version, &(current_version + 1));

        env.events().publish(
            (
                Symbol::new(&env, "SchemaRegistry"),
                Symbol::new(&env, "transition_registered"),
            ),
            (from_version, to_version),
        );

        Ok(())
    }

    /// Check if a transition from `from_version` to `to_version` is supported.
    /// Returns true if the transition is registered, false otherwise.
    pub fn is_transition_supported(
        env: Env,
        from_version: u32,
        to_version: u32,
    ) -> Result<bool, SchemaRegistryError> {
        Self::check_initialized(&env)?;

        if from_version >= to_version {
            return Ok(false);
        }

        let transitions: Vec<Transition> = env
            .storage()
            .instance()
            .get(&DataKey::Transitions)
            .unwrap_or_else(|| Vec::new(&env));

        Ok(transitions
            .iter()
            .any(|t| t.from_version == from_version && t.to_version == to_version))
    }

    /// Get the current registry version. This increments each time a transition is registered.
    pub fn registry_version(env: Env) -> Result<u32, SchemaRegistryError> {
        Self::check_initialized(&env)?;

        let version: u32 = env.storage().instance().get(&DataKey::Version).unwrap_or(0);

        Ok(version)
    }

    /// Dry run a schema version transition without writing anything.
    /// Returns Ok(true) if the transition is supported, Ok(false) if not supported.
    /// This is a read-only operation with no side effects.
    pub fn dry_run(
        env: Env,
        from_version: u32,
        to_version: u32,
    ) -> Result<bool, SchemaRegistryError> {
        Self::check_initialized(&env)?;

        // This is a pure read operation - no state mutations
        Self::is_transition_supported(env, from_version, to_version)
    }

    /// Execute a registered transition and record a receipt for it.
    /// Only the admin can execute. Each transition can execute at most once.
    pub fn execute_migration(
        env: Env,
        from_version: u32,
        to_version: u32,
    ) -> Result<MigrationReceipt, SchemaRegistryError> {
        Self::check_admin(&env)?;

        if !Self::is_transition_supported(env.clone(), from_version, to_version)? {
            return Err(SchemaRegistryError::TransitionNotSupported);
        }

        let key = DataKey::Receipt(from_version, to_version);
        if env.storage().persistent().has(&key) {
            return Err(SchemaRegistryError::AlreadyExecuted);
        }

        let ledger_sequence = env.ledger().sequence();
        let registry_version: u32 = env.storage().instance().get(&DataKey::Version).unwrap_or(0);

        let digest = Self::receipt_digest(
            &env,
            from_version,
            to_version,
            ledger_sequence,
            registry_version,
        );

        let receipt = MigrationReceipt {
            from_version,
            to_version,
            ledger_sequence,
            registry_version,
            digest,
        };
        env.storage().persistent().set(&key, &receipt);

        env.events().publish(
            (
                Symbol::new(&env, "SchemaRegistry"),
                Symbol::new(&env, "migration_executed"),
            ),
            (from_version, to_version),
        );

        Ok(receipt)
    }

    /// Get the receipt of an executed migration.
    pub fn get_receipt(
        env: Env,
        from_version: u32,
        to_version: u32,
    ) -> Result<MigrationReceipt, SchemaRegistryError> {
        Self::check_initialized(&env)?;

        env.storage()
            .persistent()
            .get(&DataKey::Receipt(from_version, to_version))
            .ok_or(SchemaRegistryError::ReceiptNotFound)
    }

    /// Recompute the digest of a stored receipt from its recorded inputs and
    /// compare it with the stored digest. Returns Ok(true) if they match.
    pub fn verify_migration(
        env: Env,
        from_version: u32,
        to_version: u32,
    ) -> Result<bool, SchemaRegistryError> {
        let receipt = Self::get_receipt(env.clone(), from_version, to_version)?;

        let expected = Self::receipt_digest(
            &env,
            receipt.from_version,
            receipt.to_version,
            receipt.ledger_sequence,
            receipt.registry_version,
        );

        Ok(expected == receipt.digest)
    }

    // ── Internal helpers ──────────────────────────────────────────────────────

    fn check_initialized(env: &Env) -> Result<(), SchemaRegistryError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(SchemaRegistryError::NotInitialized);
        }
        Ok(())
    }

    fn check_admin(env: &Env) -> Result<(), SchemaRegistryError> {
        Self::check_initialized(env)?;

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(SchemaRegistryError::NotInitialized)?;

        // Soroban authorization: the admin must have authorized this invocation.
        admin.require_auth();

        Ok(())
    }

    fn receipt_digest(
        env: &Env,
        from_version: u32,
        to_version: u32,
        ledger_sequence: u32,
        registry_version: u32,
    ) -> BytesN<32> {
        let mut preimage = Bytes::new(env);
        preimage.extend_from_slice(&from_version.to_be_bytes());
        preimage.extend_from_slice(&to_version.to_be_bytes());
        preimage.extend_from_slice(&ledger_sequence.to_be_bytes());
        preimage.extend_from_slice(&registry_version.to_be_bytes());

        env.crypto().sha256(&preimage).to_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    /// Register the contract, mock auths and initialize it with a generated admin.
    fn setup(env: &Env) -> SchemaRegistryClient<'_> {
        env.mock_all_auths();
        let contract_id = env.register(SchemaRegistry, ());
        let client = SchemaRegistryClient::new(env, &contract_id);
        let admin = Address::generate(env);
        client.initialize(&admin);
        client
    }

    #[test]
    fn test_initialize_twice_rejected() {
        let env = Env::default();
        let client = setup(&env);

        let admin = Address::generate(&env);
        assert_eq!(
            client.try_initialize(&admin),
            Err(Ok(SchemaRegistryError::AlreadyInitialized))
        );
    }

    #[test]
    fn test_register_transition() {
        let env = Env::default();
        let client = setup(&env);

        client.register_transition(&0, &1);
        assert!(client.is_transition_supported(&0, &1));
    }

    #[test]
    fn test_invalid_transition() {
        let env = Env::default();
        let client = setup(&env);

        assert_eq!(
            client.try_register_transition(&1, &1),
            Err(Ok(SchemaRegistryError::InvalidTransition))
        );
    }

    #[test]
    fn test_dry_run_no_side_effects() {
        let env = Env::default();
        let client = setup(&env);

        client.register_transition(&0, &1);
        let initial_version = client.registry_version();

        assert!(client.dry_run(&0, &1));
        assert!(!client.dry_run(&1, &2));

        assert_eq!(initial_version, client.registry_version());
    }

    #[test]
    fn test_registry_version_increments() {
        let env = Env::default();
        let client = setup(&env);

        assert_eq!(client.registry_version(), 0);
        client.register_transition(&0, &1);
        assert_eq!(client.registry_version(), 1);
        client.register_transition(&1, &2);
        assert_eq!(client.registry_version(), 2);
    }

    #[test]
    fn test_migration_executes_once() {
        let env = Env::default();
        let client = setup(&env);
        client.register_transition(&0, &1);

        let receipt = client.execute_migration(&0, &1);
        assert_eq!(receipt.from_version, 0);
        assert_eq!(receipt.to_version, 1);

        assert_eq!(
            client.try_execute_migration(&0, &1),
            Err(Ok(SchemaRegistryError::AlreadyExecuted))
        );
    }

    #[test]
    fn test_unregistered_transition_rejected() {
        let env = Env::default();
        let client = setup(&env);

        assert_eq!(
            client.try_execute_migration(&5, &6),
            Err(Ok(SchemaRegistryError::TransitionNotSupported))
        );
        assert_eq!(
            client.try_get_receipt(&5, &6),
            Err(Ok(SchemaRegistryError::ReceiptNotFound))
        );
    }

    #[test]
    fn test_receipt_is_stored_and_verifies() {
        let env = Env::default();
        let client = setup(&env);
        client.register_transition(&0, &1);

        let receipt = client.execute_migration(&0, &1);
        assert_eq!(client.get_receipt(&0, &1), receipt);
        assert!(client.verify_migration(&0, &1));
    }

    #[test]
    fn test_verify_missing_receipt_rejected() {
        let env = Env::default();
        let client = setup(&env);
        client.register_transition(&0, &1);

        assert_eq!(
            client.try_verify_migration(&0, &1),
            Err(Ok(SchemaRegistryError::ReceiptNotFound))
        );
    }
}
