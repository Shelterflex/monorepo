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
    pub fn init(
        env: Env,
        admin: Address,
        min_proposer_stake: i128,
        voting_period: u32,
    ) -> Result<(), GovernanceError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(GovernanceError::AlreadyInitialized);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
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

        let proposal = Proposal {
            proposer: proposer.clone(),
            title: title.clone(),
            start_ledger,
            end_ledger,
            votes_for: 0,
            votes_against: 0,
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

    /// Return the proposal record for `proposal_id`.
    pub fn get_proposal(env: Env, proposal_id: u32) -> Result<Proposal, GovernanceError> {
        Self::bump_instance(&env);
        env.storage()
            .persistent()
            .get(&DataKey::Proposal(proposal_id))
            .ok_or(GovernanceError::ProposalNotFound)
    }

    // ── Internal helpers ──────────────────────────────────────────────────────

    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::{Governance, GovernanceError, GovernanceClient};
    use soroban_sdk::{
        testutils::{Address as _, Ledger, LedgerInfo},
        Address, Env, String,
    };

    // Default voting period in ledgers used by most tests.
    const VOTING_PERIOD: u32 = 1_000;
    // Minimum stake used by most tests.
    const MIN_STAKE: i128 = 100;

    fn setup(env: &Env) -> (Address, GovernanceClient<'_>) {
        let contract_id = env.register(Governance, ());
        let client = GovernanceClient::new(env, &contract_id);
        let admin = Address::generate(env);
        client.init(&admin, &MIN_STAKE, &VOTING_PERIOD);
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

        let result = client.try_init(&admin, &MIN_STAKE, &VOTING_PERIOD);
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

        client.init(&admin, &MIN_STAKE, &VOTING_PERIOD);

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
}
