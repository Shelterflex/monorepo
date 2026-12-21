# governance

A Soroban smart contract that implements on-chain governance for the protocol.
Stakeholders stake tokens, open proposals, and vote — all weighted by staked
balance and enforced within a fixed voting window.

## Overview

| Function | Description |
|---|---|
| `init(admin, min_proposer_stake, voting_period, quorum_bps)` | Initialize the contract once. `quorum_bps` is the quorum in basis points (0–10,000). |
| `stake(staker, amount)` | Record a staked deposit for `staker`. |
| `unstake(staker, amount)` | Withdraw a previously recorded stake. |
| `staked_balance(staker)` | Read the current staked balance of an address. |
| `create_proposal(proposer, title)` | Open a new proposal. The proposer must hold at least `min_proposer_stake`. Snapshots the total stake. Returns the proposal id. |
| `vote(voter, proposal_id, support)` | Cast a weighted vote. Allowed only while the proposal is `Active` and inside its voting window; each address may vote once. |
| `finalize_proposal(proposal_id)` | Permissionless. Once the voting window has closed, sets the outcome to `Passed` or `Rejected`. |
| `execute_proposal(proposal_id)` | Permissionless. Moves a `Passed` proposal to `Executed`. One-shot. |
| `cancel_proposal(caller, proposal_id)` | Cancel an `Active` proposal. Callable by the proposer or the admin. |
| `get_proposal(proposal_id)` | Read the full proposal record, including `status` and `snapshotted_total_staked`. |

## Proposal lifecycle

```
Active ──finalize (window closed)──▶ Passed ──execute──▶ Executed
  │                                  Rejected
  └──cancel (proposer or admin)────▶ Cancelled
```

Every transition checks the current status. Any call that does not fit the
diagram fails with `InvalidProposalState`.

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
- **Quorum** — `finalize_proposal` requires `votes_for + votes_against` to be at
  least `quorum_bps / 10,000` of `snapshotted_total_staked`. The total is
  captured at creation, so stakes added later do not raise the bar. Meeting
  quorum exactly is enough. Failing it by one vote is not.
- **Majority** — `votes_for` must be strictly greater than `votes_against`. A
  tie is `Rejected`.
- **Finalize timing** — `finalize_proposal` fails with `VotingStillOpen` until
  `ledger >= end_ledger`.
- **Cancellation** — only the proposer or the admin may cancel, and only while
  the proposal is `Active`. Cancelled proposals accept no votes.

## Events

| Topics | Data |
|---|---|
| `("governance", "initialized")` | `(admin, min_proposer_stake, voting_period)` |
| `("governance", "staked")` | `(staker, amount, new_balance)` |
| `("governance", "unstaked")` | `(staker, amount, new_balance)` |
| `("governance", "proposal_created")` | `(id, proposer, title, start_ledger, end_ledger)` |
| `("governance", "voted")` | `(proposal_id, voter, support, weight)` |
| `("governance", "finalized")` | `(proposal_id, passed)` |
| `("governance", "executed")` | `proposal_id` |
| `("governance", "cancelled")` | `proposal_id` |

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
