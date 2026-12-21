# Schema Registry Contract

The schema registry contract manages allowed schema version transitions for contract upgrades (#2265). It tracks which version jumps are permitted and provides a dry-run capability for validating transitions.

## Features

- **Initialize**: Set up the registry with an admin address
- **Register Transition**: Define allowed version transitions (admin-only)
- **Check Support**: Query if a specific transition is supported
- **Registry Version**: Get the current metadata version (increments with each registration)
- **Dry Run**: Validate a transition without side effects
- **Execute Migration**: Run a registered transition once (admin-only) and store a receipt (#2288)
- **Get Receipt**: Read the receipt of an executed migration
- **Verify Migration**: Recompute a receipt's digest from its inputs and check it matches

## Usage

```rust
// Initialize with admin
SchemaRegistry::initialize(env, admin_address)?;

// Register supported transitions
SchemaRegistry::register_transition(env, 0, 1)?;
SchemaRegistry::register_transition(env, 1, 2)?;

// Check if transition is allowed
let supported = SchemaRegistry::is_transition_supported(env, 0, 1)?;

// Get registry metadata version
let version = SchemaRegistry::registry_version(env)?;

// Dry run a transition (read-only, no mutations)
let result = SchemaRegistry::dry_run(env, 0, 2)?;

// Execute a registered transition once and keep its receipt
let receipt = SchemaRegistry::execute_migration(env, 0, 1)?;

// Read the receipt and check it against its recorded inputs
let stored = SchemaRegistry::get_receipt(env, 0, 1)?;
let valid = SchemaRegistry::verify_migration(env, 0, 1)?;
```

## Acceptance Criteria

✓ Only admin can register transitions  
✓ `dry_run` writes nothing to storage  
✓ Unsupported jumps are reported as such  
✓ A migration cannot execute twice  
✓ Executing an unregistered transition is rejected  
✓ Receipts verify against their inputs  
✓ Full test coverage included  

## Tests

Run with:
```bash
cd contracts && cargo test schema-registry
```
