#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Symbol, Vec, String};

/// Error types for the schema registry contract (#2265)
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum SchemaRegistryError {
    AlreadyInitialized = 2001,
    NotInitialized = 2002,
    NotAuthorized = 2003,
    InvalidTransition = 2004,
    TransitionNotSupported = 2005,
}

/// Data storage keys for the schema registry
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Version,
    Transitions,
}

/// Represents a supported schema version transition
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transition {
    from_version: u32,
    to_version: u32,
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
        env.storage().instance().set::<_, Vec<Transition>>(&DataKey::Transitions, &Vec::new(&env));

        env.events().publish(
            (Symbol::new(&env, "SchemaRegistry"), Symbol::new(&env, "initialized")),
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

        let mut transitions: Vec<Transition> = env.storage()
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

        env.storage().instance().set(&DataKey::Transitions, &transitions);

        // Increment registry version to track metadata changes
        let current_version: u32 = env.storage()
            .instance()
            .get(&DataKey::Version)
            .unwrap_or(0);
        env.storage().instance().set(&DataKey::Version, &(current_version + 1));

        env.events().publish(
            (Symbol::new(&env, "SchemaRegistry"), Symbol::new(&env, "transition_registered")),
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

        let transitions: Vec<Transition> = env.storage()
            .instance()
            .get(&DataKey::Transitions)
            .unwrap_or_else(|| Vec::new(&env));

        Ok(transitions.iter().any(|t| {
            t.from_version == from_version && t.to_version == to_version
        }))
    }

    /// Get the current registry version. This increments each time a transition is registered.
    pub fn registry_version(env: Env) -> Result<u32, SchemaRegistryError> {
        Self::check_initialized(&env)?;

        let version: u32 = env.storage()
            .instance()
            .get(&DataKey::Version)
            .unwrap_or(0);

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

    // ── Internal helpers ──────────────────────────────────────────────────────

    fn check_initialized(env: &Env) -> Result<(), SchemaRegistryError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(SchemaRegistryError::NotInitialized);
        }
        Ok(())
    }

    fn check_admin(env: &Env) -> Result<(), SchemaRegistryError> {
        Self::check_initialized(env)?;

        let admin: Address = env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(SchemaRegistryError::NotInitialized)?;

        admin.require_auth();

        if let Ok(caller) = env.invoker() {
            if caller != admin {
                return Err(SchemaRegistryError::NotAuthorized);
            }
        } else {
            return Err(SchemaRegistryError::NotAuthorized);
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Env};

    #[test]
    fn test_initialize() {
        let env = Env::default();
        let admin = Address::random(&env);

        let result = SchemaRegistry::initialize(env.clone(), admin.clone());
        assert!(result.is_ok());

        // Cannot initialize twice
        let result = SchemaRegistry::initialize(env, admin);
        assert_eq!(result, Err(SchemaRegistryError::AlreadyInitialized));
    }

    #[test]
    fn test_register_transition() {
        let env = Env::default();
        let admin = Address::random(&env);

        SchemaRegistry::initialize(env.clone(), admin.clone()).unwrap();

        // Register a valid transition
        env.mock_all_auths();
        let result = SchemaRegistry::register_transition(env.clone(), 0, 1);
        assert!(result.is_ok());

        // Verify transition was registered
        let supported = SchemaRegistry::is_transition_supported(env.clone(), 0, 1).unwrap();
        assert!(supported);
    }

    #[test]
    fn test_invalid_transition() {
        let env = Env::default();
        let admin = Address::random(&env);

        SchemaRegistry::initialize(env.clone(), admin).unwrap();

        env.mock_all_auths();
        // Invalid: from >= to
        let result = SchemaRegistry::register_transition(env, 1, 1);
        assert_eq!(result, Err(SchemaRegistryError::InvalidTransition));
    }

    #[test]
    fn test_dry_run_no_side_effects() {
        let env = Env::default();
        let admin = Address::random(&env);

        SchemaRegistry::initialize(env.clone(), admin).unwrap();

        env.mock_all_auths();
        SchemaRegistry::register_transition(env.clone(), 0, 1).unwrap();
        let initial_version = SchemaRegistry::registry_version(env.clone()).unwrap();

        // Dry run should not change version
        let _result = SchemaRegistry::dry_run(env.clone(), 1, 2).unwrap();
        let final_version = SchemaRegistry::registry_version(env).unwrap();

        assert_eq!(initial_version, final_version);
    }

    #[test]
    fn test_registry_version_increments() {
        let env = Env::default();
        let admin = Address::random(&env);

        SchemaRegistry::initialize(env.clone(), admin).unwrap();
        let v0 = SchemaRegistry::registry_version(env.clone()).unwrap();

        env.mock_all_auths();
        SchemaRegistry::register_transition(env.clone(), 0, 1).unwrap();
        let v1 = SchemaRegistry::registry_version(env.clone()).unwrap();

        SchemaRegistry::register_transition(env.clone(), 1, 2).unwrap();
        let v2 = SchemaRegistry::registry_version(env).unwrap();

        assert_eq!(v0, 0);
        assert_eq!(v1, 1);
        assert_eq!(v2, 2);
    }
}
