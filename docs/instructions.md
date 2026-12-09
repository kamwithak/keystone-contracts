# Instructions

The [IDL](../idl/keystone_finance.json) has every account, argument, event and error. This is the overview.

## Setup

Run once by the admin. `initialize` only accepts the program's upgrade authority, so nobody can claim the vault between deploying and initializing.

| | |
|---|---|
| `initialize(params)` | Create the vault and the ksUSD mint |
| `set_oracles()` | Pin the Pyth accounts for SOL and jitoSOL, and Jito's stake pool. Can be called again. |
| `enable_lending()` | Pin the Kamino USDC reserve |
| `enable_phoenix(perp_asset_id)` | Pin the vault's Phoenix accounts |

## Holders

Anyone can call these.

| | |
|---|---|
| `deposit(usdc_amount)` | Pay in USDC, get ksUSD at the current share price |
| `withdraw_instant(shares)` | Burn ksUSD, get USDC from what the vault has on hand |
| `request_withdrawal(shares)` | Burn ksUSD and join the queue |
| `process_withdrawal()` | Pay the next request in the queue. Open to anyone; the rent goes back to the requester. |
| `claim_wind_down(shares)` | After a wind-down, take a share of the USDC |

## Keeper

Only the vault's `authorized_keeper`, which matches nobody until the admin sets it, except where noted.

| | |
|---|---|
| `open_position(...)` | Buy jitoSOL, post margin and short SOL, or add to a position already open |
| `close_position(...)` | Buy the short back, withdraw the margin and sell the jitoSOL |
| `rebalance_hedge(...)` | Resize the short to match the jitoSOL. Takes no size. |
| `reduce_position(lots, ...)` | Close part of both halves. **Open to anyone** below the hard margin floor, but then only toward margin. |
| `add_margin(usdc_amount, ...)` | Move USDC to Phoenix. Nothing moves it back except closing. |
| `attest_nav(new_nav_usdc)` | Report what the vault is worth while hedged |
| `lend_idle_usdc(usdc_amount)` | Lend on Kamino |
| `unlend_usdc(collateral_amount)` | Take it back |
| `settle(funding_apr_bps_now)` | Refresh NAV, the funding average, fees, and the peg and loss checks. **Open to anyone**, but only the keeper's funding rate counts. |
| `emergency_close(...)` | Close everything. **Open to anyone** once the loss limit has tripped or the vault is paused. |

## Admin

| | |
|---|---|
| `set_pause(paused)` | Stop deposits and new positions. Instant withdrawals stay open. |
| `update_params(args)` | Change limits, within fixed bounds |
| `collect_fees()` | Pay out the fees already set aside. Only while parked. |
| `reset_peak()` | Reset the loss limit's reference price. Only once the price is back at its peak. |
| `transfer_admin(new_admin)`, `accept_admin()` | Hand over in two steps, so a wrong address cannot lock the vault |
| `init_wind_down()` | Shut the vault for good. Needs the position closed and nothing lent. |

## Defaults

| Parameter | Default | |
|---|---|---|
| `liquidity_buffer_bps` | 10% | Kept back from the hedge for withdrawals |
| `instant_buffer_bps` | 2% | The part of that never lent |
| `funding_threshold_normal_bps` | 0.12% | Lowest average funding at which the vault may open |
| `min_dwell_seconds` | 12 hours | Between switches |
| `funding_max_staleness_seconds` | 6 hours | Oldest funding average it may open on |
| `min_margin_bps` | 9% | Margin as a share of what is deployed, so at most about 10x |
| `delta_band_bps` | 0.25% | Mismatch before the hedge may be resized |
| `max_swap_slippage_bps` | 0.5% | Against Pyth, for swaps and for Phoenix fills |
| `max_nav_change_bps_per_hour` | 10% | Fastest NAV may be reported to move |
| `emergency_close_dd_bps` | 5% | Fall from the peak that opens `emergency_close`, on two settles in a row |
| `lst_depeg_bps` | 5% | jitoSOL discount that pauses the vault |
| `perf_fee_bps` | 20% | Above the high-water mark |
| `hurdle_apr_bps` | 4% | How fast that mark rises. Meant to be set to the live lending rate. |
| `deposit_cap_usdc` | $500,000 | 0 pauses deposits |

Four limits start switched off, because the right value has to be measured first: `max_position_base_lots`, `max_rebalance_clip_lots`, `hard_margin_floor_bps` and the rate limit on deposits. `npm run status` in keystone-keeper shows which are set.

## Passing accounts

The trading instructions call several programs at once, so part of the account list comes in `remaining_accounts`, with a count for each group:

| | Order |
|---|---|
| `open_position` | Jupiter's route, then Phoenix's arena accounts |
| `close_position`, `reduce_position`, `emergency_close` | arena accounts, then the route |
| `rebalance_hedge`, `add_margin` | arena accounts |

[`position.ts`](https://github.com/kamwithak/keystone-keeper/blob/main/src/lib/position.ts) in keystone-keeper builds them.
