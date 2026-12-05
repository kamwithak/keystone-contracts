pub mod jupiter_swap;
pub mod kamino;
pub mod oracle;
pub mod phoenix_cpi;

pub use oracle::{read_sol_usd_1e8, read_jitosol_usd_1e8, require_no_jitosol_depeg};
pub use kamino::kamino_program_id;
pub use jupiter_swap::{jupiter_v6_program_id, route_swap, require_min_received};

use anchor_lang::prelude::*;

/// Jupiter V6 Program ID
pub fn jupiter_program_id() -> Pubkey {
    Pubkey::try_from("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4")
        .expect("Invalid Jupiter program ID")
}
