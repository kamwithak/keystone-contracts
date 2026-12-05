pub mod vault;

pub use vault::{PositionMode, Vault, WithdrawalRequest};
// Delta maths — pure, and deliberately outside `Vault` so they can be tested
// without constructing one. See `vault::delta_tests`.
pub use vault::{delta_bps, hedge_target_lots, hedge_within_tolerance, jitosol_to_sol_1e9, short_order_lots, lots_to_usdc, max_lots_for_collateral, max_permissionless_reduce_lots, perp_equity_usdc};
