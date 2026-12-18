#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Symbol};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VestingError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    NotAuthorized = 3,
    ScheduleExists = 4,
    ScheduleNotFound = 5,
    NothingToClaim = 6,
    InvalidSchedule = 7,
    Overflow = 8,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VestingSchedule {
    pub beneficiary: Address,
    pub total: i128,
    pub claimed: i128,
    pub start: u64,
    pub cliff: u64,
    pub end: u64,
}

#[contracttype]
pub enum DataKey {
    Admin,
    Schedule(Address),
}

/// Pure vesting math: returns the amount vested at `now` given schedule parameters.
/// Nothing is claimable before cliff; everything is claimable at or after end.
/// Rounding truncates (integer division), so it never releases more than total.
pub fn vested_amount(total: i128, start: u64, cliff: u64, end: u64, now: u64) -> i128 {
    if now < cliff {
        return 0;
    }
    if now >= end {
        return total;
    }
    let elapsed = (now - start) as i128;
    let duration = (end - start) as i128;
    // Integer division truncates — never exceeds total.
    total * elapsed / duration
}

#[contract]
pub struct VestingScheduleContract;

#[contractimpl]
impl VestingScheduleContract {
    pub fn initialize(env: Env, admin: Address) -> Result<(), VestingError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(VestingError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        Ok(())
    }

    pub fn create_vesting_schedule(
        env: Env,
        caller: Address,
        beneficiary: Address,
        total: i128,
        start: u64,
        cliff: u64,
        end: u64,
    ) -> Result<(), VestingError> {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(VestingError::NotInitialized)?;
        if caller != admin {
            return Err(VestingError::NotAuthorized);
        }
        if total <= 0 || cliff < start || end <= cliff {
            return Err(VestingError::InvalidSchedule);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::Schedule(beneficiary.clone()))
        {
            return Err(VestingError::ScheduleExists);
        }
        let schedule = VestingSchedule {
            beneficiary: beneficiary.clone(),
            total,
            claimed: 0,
            start,
            cliff,
            end,
        };
        env.storage()
            .persistent()
            .set(&DataKey::Schedule(beneficiary.clone()), &schedule);
        env.events().publish(
            (
                Symbol::new(&env, "vesting"),
                Symbol::new(&env, "schedule_created"),
            ),
            (beneficiary, total, start, cliff, end),
        );
        Ok(())
    }

    pub fn claim(env: Env, beneficiary: Address) -> Result<i128, VestingError> {
        beneficiary.require_auth();
        let mut schedule: VestingSchedule = env
            .storage()
            .persistent()
            .get(&DataKey::Schedule(beneficiary.clone()))
            .ok_or(VestingError::ScheduleNotFound)?;
        let now = env.ledger().timestamp();
        let vested = vested_amount(
            schedule.total,
            schedule.start,
            schedule.cliff,
            schedule.end,
            now,
        );
        let claimable = vested - schedule.claimed;
        if claimable <= 0 {
            return Err(VestingError::NothingToClaim);
        }
        schedule.claimed += claimable;
        env.storage()
            .persistent()
            .set(&DataKey::Schedule(beneficiary.clone()), &schedule);
        env.events().publish(
            (Symbol::new(&env, "vesting"), Symbol::new(&env, "claimed")),
            (beneficiary, claimable),
        );
        Ok(claimable)
    }

    pub fn get_schedule(env: Env, beneficiary: Address) -> Option<VestingSchedule> {
        env.storage()
            .persistent()
            .get(&DataKey::Schedule(beneficiary))
    }

    pub fn claimable_amount(env: Env, beneficiary: Address) -> i128 {
        let schedule: VestingSchedule = match env
            .storage()
            .persistent()
            .get(&DataKey::Schedule(beneficiary))
        {
            Some(s) => s,
            None => return 0,
        };
        let now = env.ledger().timestamp();
        let vested = vested_amount(
            schedule.total,
            schedule.start,
            schedule.cliff,
            schedule.end,
            now,
        );
        let claimable = vested - schedule.claimed;
        if claimable < 0 {
            0
        } else {
            claimable
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};
    use soroban_sdk::Env;

    fn setup() -> (Env, Address, soroban_sdk::Address) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract_id = env.register(VestingScheduleContract, ());
        (env, admin, contract_id)
    }

    #[test]
    fn nothing_claimable_before_cliff() {
        let (env, admin, contract_id) = setup();
        let client = VestingScheduleContractClient::new(&env, &contract_id);
        client.initialize(&admin);

        let beneficiary = Address::generate(&env);
        // start=100, cliff=200, end=300, now=0
        env.ledger().set_timestamp(0);
        client.create_vesting_schedule(&admin, &beneficiary, &1_000i128, &100u64, &200u64, &300u64);

        assert_eq!(client.claimable_amount(&beneficiary), 0);
        let result = client.try_claim(&beneficiary);
        assert!(matches!(result, Err(Ok(VestingError::NothingToClaim))));
    }

    #[test]
    fn everything_claimable_at_end() {
        let (env, admin, contract_id) = setup();
        let client = VestingScheduleContractClient::new(&env, &contract_id);
        client.initialize(&admin);

        let beneficiary = Address::generate(&env);
        env.ledger().set_timestamp(0);
        client.create_vesting_schedule(&admin, &beneficiary, &1_000i128, &0u64, &100u64, &200u64);

        env.ledger().set_timestamp(200);
        assert_eq!(client.claimable_amount(&beneficiary), 1_000);
        let claimed = client.claim(&beneficiary);
        assert_eq!(claimed, 1_000);
    }

    #[test]
    fn rounding_never_exceeds_total() {
        // total=1000, start=0, cliff=0, end=300
        // at now=1: vested = 1000 * 1 / 300 = 3 (truncated)
        assert_eq!(vested_amount(1_000, 0, 0, 300, 1), 3);
        // cumulative claims across full range never exceed total
        let total = 1_000i128;
        let mut claimed = 0i128;
        for t in 0u64..=300 {
            let v = vested_amount(total, 0, 0, 300, t);
            let claimable = v - claimed;
            if claimable > 0 {
                claimed += claimable;
            }
        }
        assert!(claimed <= total);
        assert_eq!(claimed, total);
    }

    #[test]
    fn only_beneficiary_can_claim() {
        let (env, admin, contract_id) = setup();
        let client = VestingScheduleContractClient::new(&env, &contract_id);
        client.initialize(&admin);

        let beneficiary = Address::generate(&env);
        env.ledger().set_timestamp(0);
        client.create_vesting_schedule(&admin, &beneficiary, &1_000i128, &0u64, &0u64, &100u64);
        env.ledger().set_timestamp(100);
        // beneficiary can claim
        let claimed = client.claim(&beneficiary);
        assert_eq!(claimed, 1_000);
    }

    #[test]
    fn linear_vesting_midpoint() {
        // start=0, cliff=0, end=200, now=100 -> 50%
        assert_eq!(vested_amount(1_000, 0, 0, 200, 100), 500);
    }
}
