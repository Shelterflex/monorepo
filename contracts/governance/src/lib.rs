#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, Env, String, Symbol,
};

// ── TTL constants (ledgers) ───────────────────────────────────────────────────

/// How long instance storage is kept alive after each touch (~30 days at 5s/ledger).
const INSTANCE_TTL_EXTEND: u32 = 518_400;
/// Threshold below which we extend (half the target).
const INSTANCE_TTL_THRESHOLD: u32 = 259_200;

/// How long a proposal's persistent storage lives after it is last accessed.
const PROPOSAL_TTL_EXTEND: u32 = 518_400;
const PROPOSAL_TTL_THRESHOLD: u32 = 259_200;

/// Quorum is expressed in basis points: 10_000 = 100% of the snapshotted stake.
const BPS_DENOMINATOR: i128 = 10_000;

// ── Error type ────────────────────────────────────────────────────────────────

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GovernanceError {
    /// Contract has already been initialized.
    AlreadyInitialized = 1,
    /// Caller is not the admin.
    NotAuthorized = 2,
    /// Proposer's stake is below the required minimum.
    InsufficientStake = 3,
    /// The proposal ID does not exist.
    ProposalNotFound = 4,
    /// Vote was cast outside the open voting window.
    VotingWindowClosed = 5,
    /// This address has already voted on this proposal.
    AlreadyVoted = 6,
    /// Amount is zero or negative.
    InvalidAmount = 7,
    /// Unstake would leave less than zero staked.
    InsufficientBalance = 8,
    /// An init parameter is out of range (quorum above 10_000 basis points).
    InvalidParameter = 9,
    /// Arithmetic overflowed while evaluating quorum.
    ArithmeticOverflow = 10,
    /// Finalization was requested before the voting window closed.
    VotingStillOpen = 11,
    /// The proposal is not in a status that allows this transition.
    InvalidProposalState = 12,
}

// ── Storage key types ─────────────────────────────────────────────────────────

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Admin address set at init.
    Admin,
    /// Minimum stake required to open a proposal.
    MinProposerStake,
    /// How many ledgers a proposal's voting window stays open.
    VotingPeriod,
    /// Next proposal id counter.
    NextProposalId,
    /// Staked balance per address.
    Stake(Address),
    /// Proposal record.
    Proposal(u32),
    /// Vote weight cast by an address on a proposal (0 = not yet voted).
    Vote(u32, Address),
    /// Quorum in basis points of the snapshotted total stake, set at init.
    QuorumBps,
    /// Sum of all staked balances, maintained by stake and unstake.
    TotalStaked,
}

// ── On-chain data types ───────────────────────────────────────────────────────

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposal {
    /// Author of the proposal.
    pub proposer: Address,
    /// Human-readable description.
    pub title: String,
    /// Ledger sequence at which the proposal was created.
    pub start_ledger: u32,
    /// Ledger sequence after which votes are no longer accepted.
    pub end_ledger: u32,
    /// Accumulated yes-votes (sum of stake weights).
    pub votes_for: i128,
    /// Accumulated no-votes (sum of stake weights).
    pub votes_against: i128,
    /// Lifecycle status. Starts `Active`; set to `Passed` or `Rejected` by
    /// `finalize_proposal`, then `Executed` by `execute_proposal`, or to
    /// `Cancelled` by `cancel_proposal` while still `Active`.
    pub status: ProposalStatus,
    /// Total staked balance captured at creation. Quorum is measured against
    /// this value, so later stakes cannot move the goalposts.
    pub snapshotted_total_staked: i128,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ProposalStatus {
    Active,
    Passed,
    Rejected,
    Executed,
    Cancelled,
}

// ── Contract ──────────────────────────────────────────────────────────────────

#[contract]
pub struct Governance;

#[contractimpl]
impl Governance {
    // ── Admin / init ──────────────────────────────────────────────────────────

    /// Initialize the governance contract.
    ///
    /// * `min_proposer_stake` – minimum stake (in token base units) an address
    ///   must hold to open a proposal.
    /// * `voting_period` – number of ledgers the voting window stays open.
    /// * `quorum_bps` – minimum participation, as basis points of the total
    ///   stake snapshotted at proposal creation (0..=10_000).
    pub fn init(
        env: Env,
        admin: Address,
        min_proposer_stake: i128,
        voting_period: u32,
        quorum_bps: u32,
    ) -> Result<(), GovernanceError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(GovernanceError::AlreadyInitialized);
        }
        if i128::from(quorum_bps) > BPS_DENOMINATOR {
            return Err(GovernanceError::InvalidParameter);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::QuorumBps, &quorum_bps);
        env.storage().instance().set(&DataKey::TotalStaked, &0i128);
        env.storage()
            .instance()
            .set(&DataKey::MinProposerStake, &min_proposer_stake);
        env.storage()
            .instance()
            .set(&DataKey::VotingPeriod, &voting_period);
        env.storage()
            .instance()
            .set(&DataKey::NextProposalId, &0u32);

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "initialized"),
            ),
            (admin, min_proposer_stake, voting_period),
        );

        Ok(())
    }

    // ── Stake accounting ──────────────────────────────────────────────────────

    /// Record that `staker` has deposited `amount` tokens.
    /// (Token transfer is handled by the caller; this contract only tracks
    /// the logical balance used for voting weight.)
    pub fn stake(env: Env, staker: Address, amount: i128) -> Result<(), GovernanceError> {
        staker.require_auth();

        if amount <= 0 {
            return Err(GovernanceError::InvalidAmount);
        }

        let current: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Stake(staker.clone()))
            .unwrap_or(0);

        let new_balance = current + amount;
        Self::adjust_total_staked(&env, amount);
        env.storage()
            .persistent()
            .set(&DataKey::Stake(staker.clone()), &new_balance);
        env.storage().persistent().extend_ttl(
            &DataKey::Stake(staker.clone()),
            PROPOSAL_TTL_THRESHOLD,
            PROPOSAL_TTL_EXTEND,
        );

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "staked"),
            ),
            (staker, amount, new_balance),
        );

        Ok(())
    }

    /// Record that `staker` has withdrawn `amount` tokens.
    pub fn unstake(env: Env, staker: Address, amount: i128) -> Result<(), GovernanceError> {
        staker.require_auth();

        if amount <= 0 {
            return Err(GovernanceError::InvalidAmount);
        }

        let current: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Stake(staker.clone()))
            .unwrap_or(0);

        if amount > current {
            return Err(GovernanceError::InsufficientBalance);
        }

        let new_balance = current - amount;
        Self::adjust_total_staked(&env, -amount);
        if new_balance == 0 {
            env.storage()
                .persistent()
                .remove(&DataKey::Stake(staker.clone()));
        } else {
            env.storage()
                .persistent()
                .set(&DataKey::Stake(staker.clone()), &new_balance);
            env.storage().persistent().extend_ttl(
                &DataKey::Stake(staker.clone()),
                PROPOSAL_TTL_THRESHOLD,
                PROPOSAL_TTL_EXTEND,
            );
        }

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "unstaked"),
            ),
            (staker, amount, new_balance),
        );

        Ok(())
    }

    /// Return the staked balance of `staker`.
    pub fn staked_balance(env: Env, staker: Address) -> i128 {
        Self::bump_instance(&env);
        env.storage()
            .persistent()
            .get(&DataKey::Stake(staker))
            .unwrap_or(0)
    }

    // ── Proposal creation ─────────────────────────────────────────────────────

    /// Open a new governance proposal.
    ///
    /// The caller must hold at least `min_proposer_stake` staked tokens.
    /// Returns the new proposal id.
    pub fn create_proposal(
        env: Env,
        proposer: Address,
        title: String,
    ) -> Result<u32, GovernanceError> {
        proposer.require_auth();

        let min_stake: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MinProposerStake)
            .unwrap_or(0);

        let proposer_stake: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Stake(proposer.clone()))
            .unwrap_or(0);

        if proposer_stake < min_stake {
            return Err(GovernanceError::InsufficientStake);
        }

        let voting_period: u32 = env
            .storage()
            .instance()
            .get(&DataKey::VotingPeriod)
            .unwrap_or(0);

        let start_ledger = env.ledger().sequence();
        let end_ledger = start_ledger + voting_period;

        let proposal_id: u32 = env
            .storage()
            .instance()
            .get(&DataKey::NextProposalId)
            .unwrap_or(0);

        let snapshotted_total_staked: i128 = Self::total_staked(&env);

        let proposal = Proposal {
            proposer: proposer.clone(),
            title: title.clone(),
            start_ledger,
            end_ledger,
            votes_for: 0,
            votes_against: 0,
            status: ProposalStatus::Active,
            snapshotted_total_staked,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), &proposal);
        env.storage().persistent().extend_ttl(
            &DataKey::Proposal(proposal_id),
            PROPOSAL_TTL_THRESHOLD,
            PROPOSAL_TTL_EXTEND,
        );

        env.storage()
            .instance()
            .set(&DataKey::NextProposalId, &(proposal_id + 1));

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "proposal_created"),
            ),
            (proposal_id, proposer, title, start_ledger, end_ledger),
        );

        Ok(proposal_id)
    }

    // ── Voting ────────────────────────────────────────────────────────────────

    /// Cast a vote on proposal `proposal_id`.
    ///
    /// Rules enforced:
    /// * The current ledger must be inside `[start_ledger, end_ledger)`.
    /// * Each address may vote at most once per proposal.
    /// * Vote weight equals the voter's staked balance at vote time.
    pub fn vote(
        env: Env,
        voter: Address,
        proposal_id: u32,
        support: bool,
    ) -> Result<(), GovernanceError> {
        voter.require_auth();

        let mut proposal: Proposal = env
            .storage()
            .persistent()
            .get(&DataKey::Proposal(proposal_id))
            .ok_or(GovernanceError::ProposalNotFound)?;

        // Cancelled, passed or rejected proposals accept no further votes.
        if proposal.status != ProposalStatus::Active {
            return Err(GovernanceError::InvalidProposalState);
        }

        let current_ledger = env.ledger().sequence();

        // Voting window: [start_ledger, end_ledger)
        if current_ledger < proposal.start_ledger || current_ledger >= proposal.end_ledger {
            return Err(GovernanceError::VotingWindowClosed);
        }

        // One vote per address per proposal
        let vote_key = DataKey::Vote(proposal_id, voter.clone());
        if env.storage().persistent().has(&vote_key) {
            return Err(GovernanceError::AlreadyVoted);
        }

        let weight: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Stake(voter.clone()))
            .unwrap_or(0);

        // Record the vote weight so we can detect double-vote attempts
        env.storage().persistent().set(&vote_key, &weight);
        env.storage().persistent().extend_ttl(
            &vote_key,
            PROPOSAL_TTL_THRESHOLD,
            PROPOSAL_TTL_EXTEND,
        );

        if support {
            proposal.votes_for += weight;
        } else {
            proposal.votes_against += weight;
        }

        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), &proposal);
        env.storage().persistent().extend_ttl(
            &DataKey::Proposal(proposal_id),
            PROPOSAL_TTL_THRESHOLD,
            PROPOSAL_TTL_EXTEND,
        );

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "voted"),
            ),
            (proposal_id, voter, support, weight),
        );

        Ok(())
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    /// Close a proposal whose voting window has ended and record its outcome.
    ///
    /// Permissionless, and allowed once `ledger >= end_ledger`. The proposal
    /// passes only if both rules hold:
    /// * **Quorum** – votes cast (for + against) are at least `quorum_bps` of
    ///   the `snapshotted_total_staked`. The boundary counts as met.
    /// * **Majority** – `votes_for` is strictly greater than `votes_against`,
    ///   so a tie is rejected.
    pub fn finalize_proposal(env: Env, proposal_id: u32) -> Result<(), GovernanceError> {
        let mut proposal = Self::load_proposal(&env, proposal_id)?;

        if proposal.status != ProposalStatus::Active {
            return Err(GovernanceError::InvalidProposalState);
        }
        if env.ledger().sequence() < proposal.end_ledger {
            return Err(GovernanceError::VotingStillOpen);
        }

        let quorum_bps: u32 = env
            .storage()
            .instance()
            .get(&DataKey::QuorumBps)
            .unwrap_or(0);
        let participation = proposal
            .votes_for
            .checked_add(proposal.votes_against)
            .ok_or(GovernanceError::ArithmeticOverflow)?;
        let quorum_met = Self::quorum_met(
            participation,
            proposal.snapshotted_total_staked,
            quorum_bps,
        )?;
        let majority = proposal.votes_for > proposal.votes_against;
        let passed = quorum_met && majority;

        proposal.status = if passed {
            ProposalStatus::Passed
        } else {
            ProposalStatus::Rejected
        };
        Self::store_proposal(&env, proposal_id, &proposal);

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "finalized"),
            ),
            (proposal_id, passed),
        );

        Ok(())
    }

    /// Mark a passed proposal as executed. Permissionless and one-shot.
    ///
    /// The contract records the transition and emits `executed`. Acting on the
    /// proposal is left to whatever consumes that event.
    pub fn execute_proposal(env: Env, proposal_id: u32) -> Result<(), GovernanceError> {
        let mut proposal = Self::load_proposal(&env, proposal_id)?;

        if proposal.status != ProposalStatus::Passed {
            return Err(GovernanceError::InvalidProposalState);
        }

        proposal.status = ProposalStatus::Executed;
        Self::store_proposal(&env, proposal_id, &proposal);

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "executed"),
            ),
            proposal_id,
        );

        Ok(())
    }

    /// Cancel an `Active` proposal. Only the proposer or the admin may cancel.
    pub fn cancel_proposal(
        env: Env,
        caller: Address,
        proposal_id: u32,
    ) -> Result<(), GovernanceError> {
        caller.require_auth();

        let mut proposal = Self::load_proposal(&env, proposal_id)?;

        if proposal.status != ProposalStatus::Active {
            return Err(GovernanceError::InvalidProposalState);
        }

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(GovernanceError::NotAuthorized)?;
        if caller != proposal.proposer && caller != admin {
            return Err(GovernanceError::NotAuthorized);
        }

        proposal.status = ProposalStatus::Cancelled;
        Self::store_proposal(&env, proposal_id, &proposal);

        Self::bump_instance(&env);

        env.events().publish(
            (
                Symbol::new(&env, "governance"),
                Symbol::new(&env, "cancelled"),
            ),
            proposal_id,
        );

        Ok(())
    }

    /// Return the proposal record for `proposal_id`.
    pub fn get_proposal(env: Env, proposal_id: u32) -> Result<Proposal, GovernanceError> {
        Self::bump_instance(&env);
        env.storage()
            .persistent()
            .get(&DataKey::Proposal(proposal_id))
            .ok_or(GovernanceError::ProposalNotFound)
    }

    // ── Internal helpers ──────────────────────────────────────────────────────

    fn load_proposal(env: &Env, proposal_id: u32) -> Result<Proposal, GovernanceError> {
        env.storage()
            .persistent()
            .get(&DataKey::Proposal(proposal_id))
            .ok_or(GovernanceError::ProposalNotFound)
    }

    fn store_proposal(env: &Env, proposal_id: u32, proposal: &Proposal) {
        env.storage()
            .persistent()
            .set(&DataKey::Proposal(proposal_id), proposal);
        env.storage().persistent().extend_ttl(
            &DataKey::Proposal(proposal_id),
            PROPOSAL_TTL_THRESHOLD,
            PROPOSAL_TTL_EXTEND,
        );
    }

    fn total_staked(env: &Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalStaked)
            .unwrap_or(0)
    }

    fn adjust_total_staked(env: &Env, delta: i128) {
        let total = Self::total_staked(env) + delta;
        env.storage().instance().set(&DataKey::TotalStaked, &total);
    }

    /// True when `participation / total_staked >= quorum_bps / 10_000`.
    /// Both sides are cross-multiplied so no division or rounding is involved.
    fn quorum_met(
        participation: i128,
        total_staked: i128,
        quorum_bps: u32,
    ) -> Result<bool, GovernanceError> {
        let lhs = participation
            .checked_mul(BPS_DENOMINATOR)
            .ok_or(GovernanceError::ArithmeticOverflow)?;
        let rhs = total_staked
            .checked_mul(i128::from(quorum_bps))
            .ok_or(GovernanceError::ArithmeticOverflow)?;
        Ok(lhs >= rhs)
    }

    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::{Governance, GovernanceClient, GovernanceError, ProposalStatus};
    use soroban_sdk::{
        testutils::{Address as _, Ledger, LedgerInfo},
        Address, Env, String,
    };

    // Default voting period in ledgers used by most tests.
    const VOTING_PERIOD: u32 = 1_000;
    // Minimum stake used by most tests.
    const MIN_STAKE: i128 = 100;
    // 20% of the snapshotted total stake must take part for a proposal to pass.
    const QUORUM_BPS: u32 = 2_000;

    fn setup(env: &Env) -> (Address, GovernanceClient<'_>) {
        let contract_id = env.register(Governance, ());
        let client = GovernanceClient::new(env, &contract_id);
        let admin = Address::generate(env);
        client.init(&admin, &MIN_STAKE, &VOTING_PERIOD, &QUORUM_BPS);
        (admin, client)
    }

    fn advance_ledger(env: &Env, by: u32) {
        let current = env.ledger().sequence();
        env.ledger().set(LedgerInfo {
            sequence_number: current + by,
            timestamp: env.ledger().timestamp() + (by as u64) * 5,
            protocol_version: 22,
            network_passphrase: soroban_sdk::bytes!(env, 0x00),
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 16,
            min_persistent_entry_ttl: 2_073_600,
            max_entry_ttl: 6_312_000,
        });
    }

    // ── Init ─────────────────────────────────────────────────────────────────

    #[test]
    fn double_init_is_rejected() {
        let env = Env::default();
        let (admin, client) = setup(&env);

        let result = client.try_init(&admin, &MIN_STAKE, &VOTING_PERIOD, &QUORUM_BPS);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::AlreadyInitialized
        );
    }

    // ── Stake accounting ──────────────────────────────────────────────────────

    #[test]
    fn stake_and_balance_round_trip() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let user = Address::generate(&env);
        client.stake(&user, &500);
        assert_eq!(client.staked_balance(&user), 500);
    }

    #[test]
    fn unstake_reduces_balance() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let user = Address::generate(&env);
        client.stake(&user, &500);
        client.unstake(&user, &200);
        assert_eq!(client.staked_balance(&user), 300);
    }

    #[test]
    fn unstake_beyond_balance_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let user = Address::generate(&env);
        client.stake(&user, &100);

        let result = client.try_unstake(&user, &101);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InsufficientBalance
        );
    }

    #[test]
    fn zero_stake_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let user = Address::generate(&env);
        let result = client.try_stake(&user, &0);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidAmount
        );
    }

    // ── Proposal creation ─────────────────────────────────────────────────────

    #[test]
    fn create_proposal_succeeds_with_sufficient_stake() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);

        let title = String::from_str(&env, "My proposal");
        let id = client.create_proposal(&proposer, &title);
        assert_eq!(id, 0);
    }

    #[test]
    fn create_proposal_rejected_below_min_stake() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &(MIN_STAKE - 1));

        let title = String::from_str(&env, "My proposal");
        let result = client.try_create_proposal(&proposer, &title);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InsufficientStake
        );
    }

    #[test]
    fn create_proposal_rejected_with_no_stake() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        let title = String::from_str(&env, "My proposal");
        let result = client.try_create_proposal(&proposer, &title);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InsufficientStake
        );
    }

    #[test]
    fn proposal_ids_increment() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);

        let title = String::from_str(&env, "P");
        let id0 = client.create_proposal(&proposer, &title);
        let id1 = client.create_proposal(&proposer, &title);
        assert_eq!(id0, 0);
        assert_eq!(id1, 1);
    }

    // ── Voting ────────────────────────────────────────────────────────────────

    #[test]
    fn vote_inside_window_succeeds() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(&env, "P");
        let id = client.create_proposal(&proposer, &title);

        let voter = Address::generate(&env);
        client.stake(&voter, &200);
        client.vote(&voter, &id, &true);

        let proposal = client.get_proposal(&id);
        assert_eq!(proposal.votes_for, 200);
        assert_eq!(proposal.votes_against, 0);
    }

    #[test]
    fn vote_against_accumulates() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(&env, "P");
        let id = client.create_proposal(&proposer, &title);

        let voter = Address::generate(&env);
        client.stake(&voter, &300);
        client.vote(&voter, &id, &false);

        let proposal = client.get_proposal(&id);
        assert_eq!(proposal.votes_for, 0);
        assert_eq!(proposal.votes_against, 300);
    }

    #[test]
    fn double_vote_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(&env, "P");
        let id = client.create_proposal(&proposer, &title);

        let voter = Address::generate(&env);
        client.stake(&voter, &100);
        client.vote(&voter, &id, &true);

        let result = client.try_vote(&voter, &id, &true);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::AlreadyVoted
        );
    }

    #[test]
    fn vote_before_window_opens_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(Governance, ());
        let client = GovernanceClient::new(&env, &contract_id);
        let admin = Address::generate(&env);

        // Set the starting ledger high enough that we can go backwards.
        env.ledger().set(LedgerInfo {
            sequence_number: 1_000,
            timestamp: 5_000,
            protocol_version: 22,
            network_passphrase: soroban_sdk::bytes!(&env, 0x00),
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 16,
            min_persistent_entry_ttl: 2_073_600,
            max_entry_ttl: 6_312_000,
        });

        client.init(&admin, &MIN_STAKE, &VOTING_PERIOD, &QUORUM_BPS);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(&env, "P");
        let id = client.create_proposal(&proposer, &title);

        // Rewind to before the proposal was created.
        env.ledger().set(LedgerInfo {
            sequence_number: 999,
            timestamp: 4_995,
            protocol_version: 22,
            network_passphrase: soroban_sdk::bytes!(&env, 0x00),
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 16,
            min_persistent_entry_ttl: 2_073_600,
            max_entry_ttl: 6_312_000,
        });

        let voter = Address::generate(&env);
        client.stake(&voter, &100);
        let result = client.try_vote(&voter, &id, &true);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::VotingWindowClosed
        );
    }

    #[test]
    fn vote_after_window_closes_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(&env, "P");
        let id = client.create_proposal(&proposer, &title);

        // Jump past the end of the voting window.
        advance_ledger(&env, VOTING_PERIOD + 1);

        let voter = Address::generate(&env);
        client.stake(&voter, &100);
        let result = client.try_vote(&voter, &id, &true);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::VotingWindowClosed
        );
    }

    #[test]
    fn vote_on_nonexistent_proposal_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let voter = Address::generate(&env);
        client.stake(&voter, &100);
        let result = client.try_vote(&voter, &999, &true);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::ProposalNotFound
        );
    }

    #[test]
    fn multiple_voters_weights_accumulate() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);

        let proposer = Address::generate(&env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(&env, "P");
        let id = client.create_proposal(&proposer, &title);

        let voter_a = Address::generate(&env);
        let voter_b = Address::generate(&env);
        client.stake(&voter_a, &400);
        client.stake(&voter_b, &600);
        client.vote(&voter_a, &id, &true);
        client.vote(&voter_b, &id, &false);

        let proposal = client.get_proposal(&id);
        assert_eq!(proposal.votes_for, 400);
        assert_eq!(proposal.votes_against, 600);
    }

    // ── Lifecycle helpers ─────────────────────────────────────────────────────

    /// Open a proposal from a freshly staked proposer. With only the proposer
    /// staked, the snapshot is `MIN_STAKE`, so quorum needs `QUORUM_BPS` of it.
    fn new_proposal(env: &Env, client: &GovernanceClient<'_>) -> (Address, u32) {
        let proposer = Address::generate(env);
        client.stake(&proposer, &MIN_STAKE);
        let title = String::from_str(env, "P");
        let id = client.create_proposal(&proposer, &title);
        (proposer, id)
    }

    /// Stake `weight` for a fresh voter and cast a vote with it.
    fn cast(env: &Env, client: &GovernanceClient<'_>, id: u32, weight: i128, support: bool) {
        let voter = Address::generate(env);
        client.stake(&voter, &weight);
        client.vote(&voter, &id, &support);
    }

    fn status_of(client: &GovernanceClient<'_>, id: u32) -> ProposalStatus {
        client.get_proposal(&id).status
    }

    // ── Finalization: quorum and majority ─────────────────────────────────────

    #[test]
    fn finalize_is_rejected_while_voting_window_is_open() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 200, true);

        let result = client.try_finalize_proposal(&id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::VotingStillOpen
        );
    }

    #[test]
    fn quorum_exactly_at_boundary_passes() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        // Snapshot is 100 and quorum is 20%, so 20 votes cast is exactly enough.
        cast(&env, &client, id, 20, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);
        assert_eq!(status_of(&client, id), ProposalStatus::Passed);
    }

    #[test]
    fn quorum_one_below_boundary_rejects() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        // 19 of 20 required votes: unanimous yes, but quorum is not met.
        cast(&env, &client, id, 19, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);
        assert_eq!(status_of(&client, id), ProposalStatus::Rejected);
    }

    #[test]
    fn tie_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        // Quorum is met (60 >= 20) but yes and no are equal.
        cast(&env, &client, id, 30, true);
        cast(&env, &client, id, 30, false);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);
        assert_eq!(status_of(&client, id), ProposalStatus::Rejected);
    }

    #[test]
    fn majority_by_one_vote_passes() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 31, true);
        cast(&env, &client, id, 30, false);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);
        assert_eq!(status_of(&client, id), ProposalStatus::Passed);
    }

    #[test]
    fn quorum_uses_snapshot_not_stake_added_later() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);

        // A large stake arriving after creation must not raise the quorum bar.
        // Against the live total (10_120) quorum would need 2_024 votes.
        let whale = Address::generate(&env);
        client.stake(&whale, &10_000);
        cast(&env, &client, id, 20, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);
        assert_eq!(status_of(&client, id), ProposalStatus::Passed);
    }

    #[test]
    fn init_rejects_quorum_above_100_percent() {
        let env = Env::default();
        let contract_id = env.register(Governance, ());
        let client = GovernanceClient::new(&env, &contract_id);
        let admin = Address::generate(&env);

        let result = client.try_init(&admin, &MIN_STAKE, &VOTING_PERIOD, &10_001);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidParameter
        );
    }

    #[test]
    fn finalize_twice_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 20, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);

        let result = client.try_finalize_proposal(&id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
    }

    // ── Execution ─────────────────────────────────────────────────────────────

    #[test]
    fn execute_before_finalize_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 20, true);

        advance_ledger(&env, VOTING_PERIOD);
        let result = client.try_execute_proposal(&id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
    }

    #[test]
    fn passed_proposal_executes_exactly_once() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 20, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);
        client.execute_proposal(&id);
        assert_eq!(status_of(&client, id), ProposalStatus::Executed);

        let result = client.try_execute_proposal(&id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
    }

    #[test]
    fn rejected_proposal_cannot_execute() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 19, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);

        let result = client.try_execute_proposal(&id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
    }

    // ── Cancellation ──────────────────────────────────────────────────────────

    #[test]
    fn proposer_can_cancel_active_proposal() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (proposer, id) = new_proposal(&env, &client);

        client.cancel_proposal(&proposer, &id);
        assert_eq!(status_of(&client, id), ProposalStatus::Cancelled);
    }

    #[test]
    fn admin_can_cancel_active_proposal() {
        let env = Env::default();
        env.mock_all_auths();
        let (admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);

        client.cancel_proposal(&admin, &id);
        assert_eq!(status_of(&client, id), ProposalStatus::Cancelled);
    }

    #[test]
    fn stranger_cannot_cancel() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);

        let stranger = Address::generate(&env);
        let result = client.try_cancel_proposal(&stranger, &id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::NotAuthorized
        );
    }

    #[test]
    fn cancel_after_finalize_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (admin, client) = setup(&env);
        let (_proposer, id) = new_proposal(&env, &client);
        cast(&env, &client, id, 20, true);

        advance_ledger(&env, VOTING_PERIOD);
        client.finalize_proposal(&id);

        let result = client.try_cancel_proposal(&admin, &id);
        assert_eq!(
            result.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
    }

    #[test]
    fn cancelled_proposal_cannot_finalize_execute_or_take_votes() {
        let env = Env::default();
        env.mock_all_auths();
        let (_admin, client) = setup(&env);
        let (proposer, id) = new_proposal(&env, &client);
        client.cancel_proposal(&proposer, &id);

        let voter = Address::generate(&env);
        client.stake(&voter, &20);
        let vote = client.try_vote(&voter, &id, &true);
        assert_eq!(
            vote.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );

        advance_ledger(&env, VOTING_PERIOD);
        let finalize = client.try_finalize_proposal(&id);
        assert_eq!(
            finalize.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
        let execute = client.try_execute_proposal(&id);
        assert_eq!(
            execute.unwrap_err().unwrap(),
            GovernanceError::InvalidProposalState
        );
    }
}
