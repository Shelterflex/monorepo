# Schema Registry Contract

The schema registry contract manages allowed schema version transitions for contract upgrades (#2265). It tracks which version jumps are permitted and provides a dry-run capability for validating transitions.

## Features

- **Initialize**: Set up the registry with an admin address
- **Register Transition**: Define allowed version transitions (admin-only)
- **Check Support**: Query if a specific transition is supported
- **Registry Version**: Get the current metadata version (increments with each registration)
- **Dry Run**: Validate a transition without side effects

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
```

## Acceptance Criteria

✓ Only admin can register transitions  
✓ `dry_run` writes nothing to storage  
✓ Unsupported jumps are reported as such  
✓ Full test coverage included  

## Tests

Run with:
```bash
cd contracts && cargo test schema-registry
```
