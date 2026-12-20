# governance

A Soroban smart contract that implements on-chain governance for the protocol.
Stakeholders stake tokens, open proposals, and vote — all weighted by staked
balance and enforced within a fixed voting window.

## Overview

| Function | Description |
|---|---|
| `init(admin, min_proposer_stake, voting_period)` | Initialize the contract once. |
| `stake(staker, amount)` | Record a staked deposit for `staker`. |
| `unstake(staker, amount)` | Withdraw a previously recorded stake. |
| `staked_balance(staker)` | Read the current staked balance of an address. |
| `create_proposal(proposer, title)` | Open a new proposal. The proposer must hold at least `min_proposer_stake`. Returns the proposal id. |
| `vote(voter, proposal_id, support)` | Cast a weighted vote. Allowed only inside the proposal's voting window; each address may vote once. |
| `get_proposal(proposal_id)` | Read the full proposal record. |

## Rules

- **Minimum proposer stake** — `create_proposal` panics with `InsufficientStake`
  if the caller's staked balance is below `min_proposer_stake`.
- **Voting window** — votes are accepted for ledgers in
  `[start_ledger, start_ledger + voting_period)`.  Votes outside this range are
  rejected with `VotingWindowClosed`.
- **One vote per address** — a second vote from the same address on the same
  proposal is rejected with `AlreadyVoted`.
- **Weighted by stake** — each vote carries the voter's staked balance at the
  time the vote is cast.

## Events

| Topics | Data |
|---|---|
| `("governance", "initialized")` | `(admin, min_proposer_stake, voting_period)` |
| `("governance", "staked")` | `(staker, amount, new_balance)` |
| `("governance", "unstaked")` | `(staker, amount, new_balance)` |
| `("governance", "proposal_created")` | `(id, proposer, title, start_ledger, end_ledger)` |
| `("governance", "voted")` | `(proposal_id, voter, support, weight)` |

## Storage

Instance storage holds the admin address, configuration, and the proposal
counter.  Per-address stakes and proposal records live in persistent storage;
vote receipts also use persistent storage.  All persistent entries have their
TTL bumped on every access to keep them alive for approximately 30 days.

## Running the tests

```bash
cd contracts
cargo test -p governance
```
