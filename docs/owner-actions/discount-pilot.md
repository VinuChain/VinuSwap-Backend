# VINU fee-discount pilot

Owner decision: pilot VINU fee discounts on one or two pools, only if they can
be switched on and off per pool. They can. `OverridableFeeManager` (OFM) keeps a
per-pool override, and every current-factory pool calls OFM on every swap step.

All figures were read live from `https://rpc.vinuchain.org` (chain 207) on
2026-12-23 and 2026-12-24 (UTC). The survey (`state-snapshot.json`: pools, the 90-day trader sample,
prices) was read at blocks 15,710,768–15,710,809. The pilot evidence in
`discount-pilot.json` (live state, holder, quotes, gas, toggles) was refreshed at
block 15,722,138: every state read of that run (live state, tables, liquidity,
balances, quotes, toggle calls, and the VINU Transfer scan when it runs) is pinned to it;
only the toggles' `eth_estimateGas` and the gas price (`eth_gasPrice`) are live observations at the latest block. `rpc.vinuchain.org` serves state for only about the last 13 blocks (about 90 s; older blocks answer `missing trie node`), so a pinned run must finish its state reads within that window: `pilot.ts` and `check.ts pilot` run the VINU `Transfer` log scan (history, no state) only when the holder choice needs it (a discount must show and neither the pinned holder, if any, nor the largest survey trader qualifies): they then run the scan unpinned and restart from the beginning at a fresh block (one shared mechanism, `pilot-constants.ts` `withTransferScan`), scanning after the pin only the few new blocks and reading code and balances at the pinned block, concurrently; otherwise they never scan. A required read that overruns the window fails the run closed; run it again. In routing-only mode (`PILOT_ROUTING_ONLY=yes`), `check.ts pilot` runs its required reads first, and an informational read that expires after them is reported as a `WARN` line without failing the check. The VINU holders outside the trader sample ("Tiers") were read at
block 15,713,180. Machine-readable copy:
[`discount-pilot.json`](discount-pilot.json). Raw survey:
[`state-snapshot.json`](state-snapshot.json). Reproduce by running, in this order:

```
npx ts-node --transpile-only scripts/owner-actions/survey.ts
npx ts-node --transpile-only scripts/owner-actions/pilot.ts
```

The scripts use a provider that refuses every method except reads. They send
nothing. Both tier tables are pinned in `scripts/owner-actions/pilot-constants.ts`;
`pilot.ts` stops if either live table matches neither pinned table, so a
re-run can never adopt a changed table as the new baseline. It also stops if a
pilot pool has no liquidity or any quote on it reverts, and it simulates every
toggle from the OFM's live owner (the EOA before migration step 2, the Safe
after), so it can be re-run at any point of the migration.

## Recommendation

| Item | Value |
|---|---|
| Discount instance | **TieredDiscount #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3`** (no pool routes through it until the pilot is on) |
| Pilot pools | **VIR/WVC 0.3% `0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43`** and **VINU/WVC 1% `0x5174703D6Ae67c044459bC41E55019A03b52B9cC`**. See "Pilot pools" for why, and for VINU/VIR, the earlier choice that lost its liquidity. |
| Tier table | **B** (thresholds ÷100) for the pilot: the generator emits ON files only while table B is live, because the approved pilot runs under table B (at the survey block, table A discounted none of the surveyed traders; 4 non-trading holders do qualify under A, see "Tiers"). The canary itself may be `01` (sets B) or `01alt` (keeps A); after `01alt`, `01b` sets B before the pilot can start. |
| Switch on | `OFM.setFeeManagerOverride(pool, 0xE86F…65E3)`, once per pool |
| Switch off | `OFM.setFeeManagerOverride(pool, 0x0)`, once per pool |
| Who sends it | The OFM owner. Today that is the deployer EOA. After the [migration](multisig-migration.md) it is VinuSafe `0xA529…B93a`, using the files in [`vinusafe/`](vinusafe/). |
| Cost | From the EOA, at 40.98 gwei: switching a pool on writes a fresh storage slot, 46,491 gas (≈ 0.0019 VC); `eth_estimateGas` for switching off while already off (a no-op write) is 28,543 gas (≈ 0.0012 VC), and switching off while on clears the slot and costs no more than switching on. From the Safe: one `approveHash` (52.8k gas on each of this Safe's 31 past approvals) plus one `execTransaction`. Simulated per file at the Safe's live nonce (in the migration run starting at block 15,722,160), `execTransaction` needs at least 105,200 gas for the table-B canary and 90,800 for the table-A no-op; `PACKET.md` lists each with a gas limit to use (+20%: 127,000 and 109,000). ON files exist only once table B is live and are measured then (80,128, limit 97,000, in the `a9c33a7` reference). OFF files exist only in a stop packet, which measures them when it is generated; an estimate is about 62,900 gas (a harness measured 60,142 for a no-op clear, about 2,800 below a real one), so a limit near 76,000. This Safe's 22 past executions used 60.6k (median) to 85.6k, which is an observation, not a bound. About 0.0054 VC per ON transaction, 0.0047 VC per OFF (estimate) and 0.0065 VC for the canary. |
| LP revenue at risk | About 0 VC on the 90-day sample under table A, 0.25 VC under B. The worst case (every swap at the 75% tier) is 1,128.7 VC over 90 days across both pools (about $0.31 at the on-chain VC/USDT price). |

## Live state (confirmed on chain)

| Read | Result |
|---|---|
| `OFM.owner()` | `0x12BD0b15D5010De455DCe7944265Fe1D35a84023` (the deployer EOA) |
| `OFM.defaultFeeManager()` | `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be` (NoDiscount, so `computeFee(f) == f`). Storage slot 2 holds the same value. |
| `Controller.defaultFeeManager(factory 0xd74d…3EEe)` | OFM `0xA15770c5692646667c195446996e1fE9D210374c` |
| Current-factory pools | **47** (the August record said 35; 12 more were created since then by third parties through the permissionless `createStandardPool`, one of them, `0x1162D41fEb76Fe5D5290ce91c6D64B3147A9c6D8` (1% fee), after the survey: `pilot.ts` lists the pools live from the factory's `PoolCreated` logs and marks it `notInSnapshot`). All 47 have `feeManager() == OFM`. 10 had liquidity at the survey block 15,710,768, and 12 in the migration run starting at block 15,722,160 (pools listed up to block 15,722,166, its `poolScanBlock`, then liquidity read at the latest block; `migration-inventory.json`). |
| `OFM.feeManagerOverride(pool)` | `0x0` for **all 47** (the per-pool table is in `discount-pilot.json` under `liveState.currentFactoryPools`) |
| Net effect today | No discount on any current-factory pool. Discounts are live only on legacy-factory pools: all 15 route through tiered managers (TieredDiscount #1 on the six surveyed legacy pools, three older tiered managers on the other nine), and every one returns 75% off for a 10 T VINU holder. Six of the 15 have liquidity (block 15,714,276): five on TieredDiscount #1 and `0xA82d…EE83` on an older manager. |

## The two TieredDiscount deployments

| | #1 `0x58818859dD0179498c530f549270F40fEB48579E` | #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3` |
|---|---|---|
| Deployed | 2024-06-28, deployer nonce 91 (legacy generation) | 2024-12-05, deployer nonce 258 (current generation) |
| `owner()` | deployer EOA | deployer EOA |
| `token()` | VINU `0x00c1E515EA9579856304198EFb15f525A0bb50f6` | VINU `0x00c1E515EA9579856304198EFb15f525A0bb50f6` |
| `DENOMINATOR()` | 10000 | 10000 |
| Runtime code keccak | `0x154613ccacb7a9c333b1c24975b563c6e6ab99e76b74441504113e9374864c72` | `0xb700cbecf960df9aa01a6784fe3c922f145e0cb8e4109afcf51f5a0628b6ad29` |
| Runtime size | 2945 B | 2945 B |
| Referenced by | the `feeManager` immutable of six of the 15 legacy-factory pools (the other nine use three older tiered managers) | **nothing**: no pool's `feeManager` and no OFM override, across all 47 current-factory and all 15 legacy-factory pools (`check.ts pools`, block 15,717,528) |

The two runtimes differ only in bytes 2902–2933. That range is the 32-byte IPFS
hash inside the trailing CBOR metadata, so the executable code is identical (see
[verification.md](verification.md)). Neither build has the zero-token guard that
HEAD `TieredDiscount.sol` adds.

Both instances hold the same tier table (read with `thresholds(i)` and
`discounts(i)` until the call reverts, and confirmed in storage slots 2 and 3):

| i | threshold (wei) | VINU | discount |
|---|---|---|---|
| 0 | 100000000000000000000000000000 | 100 B | 500 bps (5%) |
| 1 | 500000000000000000000000000000 | 500 B | 1000 bps (10%) |
| 2 | 1000000000000000000000000000000 | 1 T | 2500 bps (25%) |
| 3 | 5000000000000000000000000000000 | 5 T | 5000 bps (50%) |
| 4 | 10000000000000000000000000000000 | 10 T | 7500 bps (75%) |

**Why #2.** Tuning #1 with `updateInfo` changes fees on the six legacy pools
immediately, because their `feeManager` is immutable. #2 has no effect anywhere
until an override routes a pool to it. So the pilot can be retuned, or the
override removed, without ever touching legacy-pool fees.

## Tiers

The #2 table is not misconfigured: it equals #1 and passes every `updateInfo`
rule. But it discounts nobody who trades today. Over the last 90 days only **22
distinct `tx.origin` addresses** swapped on any VinuSwap pool, current or legacy. The largest VINU
balance among them is 24.4 B, about a quarter of tier 0 (100 B). VINU supply is
900 T, and on-chain 100 B VINU ≈ 147k VC.

| Option | Table | Who qualifies today (of the 22 recent traders) | Calldata |
|---|---|---|---|
| **A**: keep | as above | nobody | none. Restoring A: `calldata.updateInfo.A_restore`, table A as recorded (the baseline). While #2 holds table A, as at this report's block, it leaves #2's table unchanged; after a table-B canary it changes #2's live table back to the recorded baseline. `A_restore.fn` names which, compared exactly with each live table |
| **B**: thresholds ÷100 | 1 B → 5%, 5 B → 10%, 10 B → 25%, 50 B → 50%, 100 B → 75% | 4 addresses (one at 25%, three at 5%) | below |

Holders outside the trader sample also qualify. A full scan of the VINU
`Transfer` history (241 EOAs that ever sent or received VINU; block 15,713,180)
finds:

- Under table A, 4 EOAs qualify, none of them a recent trader:
  - `0xeC78bC29E9CFe99802a2620F973D3C966CbB63C4` (~795 T VINU) and
    `0x59C43FF121ef137Dd8F08d286c3531339AE4b9Ac` (~99.6 T) at 75%;
  - `0xeB00524f87BFb149f9eF28C9a9F29A86c2Bf077c` (~733 B) at 10%;
  - `0x1F2aC2470A9e11F772Aa69334eFe218E7E74E394` (100 B) at 5%.
- Under table B, 36 EOAs qualify: the same four at 75%, one at 50%, and the
  rest at 5–25%. Four of the 36 are recent traders (the row above).

So "table A discounts nobody" holds for the people who trade today, not for every
holder: if one of these addresses starts trading through a pilot pool, it gets
its tier's discount under either table.
[#19](https://github.com/VinuChain/VinuSwap-Backend/issues/19) decides on this.

`TieredDiscount(0xE86F…65E3).updateInfo(VINU, [1e27, 5e27, 1e28, 5e28, 1e29], [500, 1000, 2500, 5000, 7500])`:

```
0x29a8067600000000000000000000000000c1e515ea9579856304198efb15f525a0bb50f60000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000000050000000000000000000000000000000000000000033b2e3c9fd0803ce800000000000000000000000000000000000000000000001027e72f1f128130880000000000000000000000000000000000000000000000204fce5e3e250261100000000000000000000000000000000000000000000000a18f07d736b90be5500000000000000000000000000000000000000000000001431e0fae6d7217caa0000000000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000001f400000000000000000000000000000000000000000000000000000000000003e800000000000000000000000000000000000000000000000000000000000009c400000000000000000000000000000000000000000000000000000000000013880000000000000000000000000000000000000000000000000000000000001d4c
```

Under B, the top tier (75%) needs 100 B VINU, worth about 147k VC at the
current spot price; under A it needs 10 T VINU, about 14.7 M VC at spot. These
are spot valuations (balance × marginal price), not acquisition costs: buying
that much VINU would move the price far beyond spot, given the liquidity in the
VINU pools, so the real cost is higher. At current volumes either amount dwarfs the fees it saves.
Revisit this if volume grows. Keeping the 75% cap is an owner call. Audit M-1
suggests a cap below 100%, and `updateInfo` can lower it at any time.

Whichever option you pick, this transaction doubles as the Safe canary in the
[migration](multisig-migration.md): file `vinusafe/01-…tiersB.json`, or
`01alt-…tiersA-noop.json` for A, which rewrites #2's table A unchanged: `check.ts td2`, run right
before it executes, requires #2 to hold exactly table A.

## Pilot pools

The window is blocks 14,931,575–15,710,768: the first block at or after head
time − 90 days, found by binary search on block timestamps. It holds 1,784
swaps: 631 on current-factory pools and 1,153 on the six legacy pools. Every
current-factory pool that had a swap in the window, by volume (gross input
valued at on-chain VC spot prices; TVL at the head block):

| Pool | Pair, fee | Liquidity now | TVL (VC) | Swaps | Volume (VC) | LP fees (VC) | Distinct origins |
|---|---|---|---|---|---|---|---|
| `0x8FA5…be5A` | VIR/USDT 0.3% | yes | 295,235 | 175 | 602,744 | 1,808.2 | 5 |
| **`0xb5A8…7B43`** | **VIR/WVC 0.3%** | **yes** | **231,387** | **220** | **494,473** | **1,483.4** | **8** |
| `0xB032…AF57` | VIN/WVC 0.3% | yes | 3,585,731 | 40 | 95,865 | 287.6 | 9 |
| `0xd93f…7a2A` | VINU/VIR 0.3% | **none** | 0 | 84 | 8,122 | 24.4 | 4 |
| `0xD0Ee…7498` | USDT/ETH 0.3% | none | 0 | 4 | 4,688 | 14.1 | 2 |
| **`0x5174…B9cC`** | **VINU/WVC 1%** | **yes** | **1,649** | **61** | **2,146** | **21.5** | **5** |
| `0xD83B…5D70` | VIN/WVC 1% | none: withdrawn during the survey, not yet collected | 165,806 | 7 | 1,340 | 13.4 | 3 |
| `0xDD5f…7762` | VIN/VIR 1% | none | 0 | 13 | 1,052 | 10.5 | 5 |
| `0x2f50…7112` | USDT/WVC 0.3% | yes | 888 | 24 | 410 | 1.2 | 4 |
| `0x4820…748a` | BTC/USDT 0.3% | none | 0 | 1 | 185 | 0.6 | 1 |
| `0x4617…B82F` | VINU/ORE 0.05% | none | 0 | 1 | 15 | 0.0 | 1 |
| `0xa72B…3A50` | VINU/VIN 1% | yes | 11 | 1 | 0.15 | 0.0 | 1 |

Volumes and LP fees count only swaps whose input token has a VC price (`discount-pilot.json` → `impact.pools[].valuation`). Every swap in this sample is valued: BTC/USDT and VINU/ORE each contain a token with no VC price, but each had one swap, paid in its priced token (185 VC and 15 VC).

- **VIR/WVC 0.3%** has the most swaps of any current pool (220, from 8
  traders) and the second-highest volume. It gives the pilot a meaningful
  sample.
- **VINU/WVC 1%** is the most active current-factory VINU pool that still has
  liquidity (61 swaps; VINU/VIN 1% `0xa72B…3A50` also has liquidity but traded
  once). A VINU pair is where VINU holders, the people the discount rewards,
  already trade. Its small TVL keeps the LP exposure small.
- **VINU/VIR 0.3% `0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A`** was the first
  choice. Its only position was withdrawn at block 15,704,226 (Burn, tx
  `0x98f4f10f0ee7343cb3707e2ef89372ac75ba9d853f5f91b9c6aebb7dcb0987a8`;
  Collect at 15,704,229), after the first packet was generated, and every quote
  on it now reverts. That is why the generators now refuse a pool without
  liquidity, and why the packet must be regenerated before each signing session.
- VIR/USDT has more volume than VIR/WVC but fewer swaps and traders; it stays
  the comparison pool.

LPs earn the whole fee on these pools (`feeProtocol == 0` on every
current-factory pool).

### LP fee-revenue impact (90-day sample)

These figures are an undiscounted counterfactual (`impact.basis`): every sampled
swap is valued at its pool's fee tier as if no discount applied, not realized LP
revenue, so a sample taken while a pilot runs would count its discounted swaps at
the nominal fee too. Each figure is computed from unrounded sums and rounded once.

Method: for each swap, the nominal LP fee is gross input × fee / 1e6. That is
the whole swap fee, and all of it goes to LPs only while the pool's protocol fee
(`feeProtocol`) is 0, as it is on every current-factory pool at the survey
block. `pilot.ts` withholds the LP figures for a pool with a protocol fee at the
survey, and for a pool that emitted any `SetFeeProtocol` from the window's start
through the pilot run's block, which covers the survey's `feeProtocol` read
(taken after the window's last block); `impact.feeProtocolInWindow` records the
range and the logs: none. The
foregone fee is that amount × the discount for the `tx.origin`'s VINU balance. The
balance is read **now**: historical state is not served for old blocks, so the
estimate assumes holders kept their balances. Swap sizes are likewise valued at
today's spot prices (the WVC pair with the most WVC for each token), not at the
price on the day of each swap.

| Pool | LP fees, 90 d | Option A foregone | Option B foregone | Worst case (all at 75%) |
|---|---|---|---|---|
| VIR/WVC 0.3% | 1,483.42 VC | 0 (0 origins qualify) | 0.033 VC (3 origins, 26 swaps, < 0.01%) | 1,112.56 VC |
| VINU/WVC 1% | 21.46 VC | 0 (0 origins) | 0.222 VC (1 origin, 14 swaps, 1.03%) | 16.10 VC |

Total LP fees on all current-factory pools over 90 days: 3,664.8 VC (about $0.99
at 1 VC ≈ $0.000271 from the USDT/WVC pools). Most VinuSwap volume still runs on
the legacy USDT/WVC pool (625 swaps, 20.3 M VC), which is not a pilot candidate.

Gas: with the pilot on, a pilot pool calls `TieredDiscount.computeFee` on
**every swap step** (`VinuSwapPool.swap` calls the fee manager once per step, so a
swap that crosses initialized ticks pays it once per step). Each call does one
`VINU.balanceOf(tx.origin)` and walks the tiers until the first one the balance
misses, so each extra tier reached costs more. Measured per tier with the
quoter's `gasEstimate` for a single-step 100 VC swap: the pool's override set
to #2 and a tier table the holder reaches up to tier k, against the same quote
with the pilot off (`discount-pilot.json` → `simulations.gasOverheadByTier`).
Break-even is the swap size at which the fee saved (`size × fee × discount`)
equals the extra gas at 40.98 gwei:

| Tier reached | VIR/WVC 0.3%: extra gas | Break-even swap | VINU/WVC 1%: extra gas | Break-even swap |
|---|---|---|---|---|
| pilot off | 101,936 total | — | 100,877 total | — |
| none (every trader) | +10,312 (+10.1%) | no saving | +7,812 (+7.7%) | no saving |
| 5% | +17,129 (+16.8%) | 4.68 VC | +14,645 (+14.5%) | 1.20 VC |
| 10% | +19,996 (+19.6%) | 2.73 VC | +17,496 (+17.3%) | 0.72 VC |
| 25% | +22,863 (+22.4%) | 1.25 VC | +20,373 (+20.2%) | 0.33 VC |
| 50% | +25,730 (+25.2%) | 0.70 VC | +23,242 (+23.0%) | 0.19 VC |
| 75% | +26,283 (+25.8%) | 0.48 VC | +23,837 (+23.6%) | 0.13 VC |

Every trader on a pilot pool pays the "none" overhead, discount or not. Under
B, three traders on the pilot pools would have qualified, with 40 swaps in the
window. The 25%-tier holder made 14 swaps on VINU/WVC (12 of 1–10 VC, 2 of
10–100 VC; break-even 0.33 VC) and 15 on VIR/WVC (all 1–10 VC, 21.6 VC in
total; break-even 1.25 VC). The two 5%-tier traders made 11 swaps of about
10 VC each on VIR/WVC (break-even 4.68 VC). So under B the discount would just
outweigh the extra gas for them, by fractions of a cent. At today's sizes and
gas price the pilot is a behaviour test, not a saving for traders.

## Calldata

Target for all four transactions: **OFM `0xA15770c5692646667c195446996e1fE9D210374c`**, value 0.

| Action | Function | Data |
|---|---|---|
| ON, VIR/WVC | `setFeeManagerOverride(0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43, 0xE86FA507cb7E4E16DA7377baf70845D0016F65E3)` | `0x115b0345000000000000000000000000b5a8f3ef5f891e6473fd4ff29b5ac545c87e7b43000000000000000000000000e86fa507cb7e4e16da7377baf70845d0016f65e3` |
| ON, VINU/WVC | `setFeeManagerOverride(0x5174703D6Ae67c044459bC41E55019A03b52B9cC, 0xE86FA507cb7E4E16DA7377baf70845D0016F65E3)` | `0x115b03450000000000000000000000005174703d6ae67c044459bc41e55019a03b52b9cc000000000000000000000000e86fa507cb7e4e16da7377baf70845d0016f65e3` |
| OFF, VIR/WVC | `setFeeManagerOverride(0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43, 0x0)` | `0x115b0345000000000000000000000000b5a8f3ef5f891e6473fd4ff29b5ac545c87e7b430000000000000000000000000000000000000000000000000000000000000000` |
| OFF, VINU/WVC | `setFeeManagerOverride(0x5174703D6Ae67c044459bC41E55019A03b52B9cC, 0x0)` | `0x115b03450000000000000000000000005174703d6ae67c044459bc41e55019a03b52b9cc0000000000000000000000000000000000000000000000000000000000000000` |

Setting the override to `0x0` hands the pool back to `defaultFeeManager`
(NoDiscount). That is the exact pre-pilot state, so it is also the emergency
stop. **There is no single global stop for the pilot.** `OFM.computeFee` checks
the per-pool override first and only falls back to `defaultFeeManager` when the
override is `0x0`, so `setDefaultFeeManager(...)` never reaches a pool that has
an override (and the default is already NoDiscount). Stopping means clearing
each active override, one transaction per pilot pool.

To stop, regenerate with `PILOT_INTENT=stop migration.ts`, then `packet.ts` and
`audit.ts`, and skip `survey.ts` and `pilot.ts`. `migration.ts` then emits only
the OFF transactions for the pools that are on, numbered from the live Safe
nonce, with no canary or ON file ahead of them. It builds them from live state
alone, on a separate path that reads only the Safe (identity, owners, nonce),
the OFM's owner and default, and each pilot pool's override. It needs no
liquidity, quote or qualifying holder, so a pool that has gone dry, the likely
reason to stop, can still be switched off. It never reads the inventory, the
factories, the pools or the Safe's history, so none of them can block a stop,
and it carries the batch's EOA steps over unchanged. It only warns about the
rest: a pilot pool with an override that is neither `0x0` nor TieredDiscount #2
(no OFF file for it), an OFM the Safe does not own yet (then the OFM's owner
sends `setFeeManagerOverride(pool, 0x0000000000000000000000000000000000000000)`
itself), or
an OFM default that is not NoDiscount (then clearing an override falls back to
that default, so OFF does not remove the discount until
`setDefaultFeeManager(0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be)` runs).
`audit.ts` fails the stop files in the last two cases. For a stop batch,
`audit.ts` audits only the Safe files and `PACKET.md`. The OFF files must be
exactly one per selected pool that is on now, so an empty stop batch fails
while a pool is still on.

The stop packet's `PACKET.md` prints exactly these commands. Its only gate
before signing is the pilot check with `PILOT_ROUTING_ONLY=yes`, and so is every
check after a file. That mode requires each pool's override, the OFM default and
the undiscounted OFM fee of each pool expected off (and, with a named table A or
B, that table and the VINU token). TieredDiscount #2's owner and fees, the
fee() of each pool expected on, the holders, liquidity and quotes are
informational, so a
drained pool that is still on never fails the check before or between the OFF
files. `check.ts ownership` and `check.ts pools` are printed as informational
only.

The last OFF file's "Check after it executes" command is the final check: it
carries the stop's `PILOT_POOLS`, so it passes with the other pilot pool left
running or on a foreign override (an unscoped `pilot off any` would fail on that
pool). `check.ts pools` is informational after a stop: it confirms that no pool
of the nine factories keeps an override or references TieredDiscount #2 (an
approved pilot pool you left running may keep it), and stays red while a
foreign override remains. If the stop packet's OFF files are stale and regenerating is not possible, any signer can build the
same call in the VinuSafe UI: `setFeeManagerOverride(pool, 0x0000000000000000000000000000000000000000)` on the OFM
`0xA15770c5692646667c195446996e1fE9D210374c` (the full 20-byte zero address; the
UI rejects a bare `0x0`). Before approving it, check that: the routing-only pilot
check (`TARGET_SAFE=<the Safe> PILOT_ROUTING_ONLY=yes PILOT_ACTIVATE='' PILOT_HOLDER='' PILOT_POOLS=<pool> check.ts pilot on any`,
every variable it reads stated; `PILOT_HOLDER=''` also clears an inherited
`HOLDER`, and a Safe other than the approved one also needs its
`EXPECT_OWNERS` and `EXPECT_THRESHOLD`) shows
the pool on; the nonce the UI shows equals the Safe's live `nonce()`; an
`eth_call` of that call from the Safe to the OFM succeeds; and the Safe's
`getTransactionHash` for it equals the hash the UI shows. After it executes, run
the same check with `pilot off any`.

### Simulated before sending

Each call above was simulated with `eth_call` state overrides. The OFM mapping
slot `keccak256(pool, 3)` was set to #2, and for option B the threshold slots
`keccak256(2) + i` were rewritten. Inputs worth about 100 VC (53.16 VIR into
VIR/WVC, 100 WVC into VINU/WVC), from the holder `0xDAAA428bFA92cB15326986cd490243801659447f` (24.4 B VINU,
the largest live balance among the 22 recent traders, which reaches a tier of
table B) and from a zero-VINU address. The holder rule (`pilot-constants.ts`
`pickHolder`, shared by `pilot.ts` and `check.ts`): `PILOT_HOLDER` if set;
otherwise the largest live balance among the survey's traders; if none reaches
a tier of the table the evidence is for, the largest live balance among every
EOA in VINU's whole `Transfer` history (284 sender or receiver addresses,
contracts included, at block 15,712,541; a holder that never traded is found
this way); and if no live address qualifies,
a fork-funded fallback: the synthetic address `FALLBACK_HOLDER` (no code, no
key), given the table's third threshold by state override. `pilot.ts` and `migration.ts` label that case "no live holder
qualifies"; the ON files are still generated, and whether to activate then is
[#19](https://github.com/VinuChain/VinuSwap-Backend/issues/19)'s decision. A
pinned `PILOT_HOLDER` that reaches no tier while a live address does stops
`pilot.ts` and fails `check.ts`; if no live address does either, the fallback
replaces it, and `discount-pilot.json` records the pin as `holder.requested`,
so `migration.ts` accepts the same `PILOT_HOLDER` (a qualifying survey trader
names the better live address without the `Transfer` scan). With no survey trader
and no discount to show (`check.ts` only), the fixed comparison address
`FALLBACK_HOLDER` is used at its live balance. A pinned `PILOT_HOLDER` must
be an EOA (the discount keys on `tx.origin`, which a contract never is): a
contract or the zero address is refused.

| Scenario | VIR/WVC, holder out | VIR/WVC, non-holder out | VINU/WVC, holder out | VINU/WVC, non-holder out |
|---|---|---|---|---|
| today | 107.7134 WVC | same | 58,323,159.15 VINU | same |
| ON, tiers A | same as today | same | same as today | same |
| ON, tiers B | **107.7943** (+0.075%) | 107.7134 | **58,454,463.08** (+0.225%) | 58,323,159.15 |

The holder reaches the 25% tier under B: a quarter of a 0.3% fee is +0.075%,
and a quarter of a 1% fee is +0.25% minus price impact. Every toggle (on and
off, both pools) was also simulated, recorded in `discount-pilot.json` under
`simulations.toggles`: from the OFM's current owner (the EOA today) it succeeds,
with `eth_estimateGas`; from the target Safe, with OFM's owner slot set to the
Safe, it succeeds; once the Safe owns OFM, from the EOA it must revert; from any
other address it reverts with `Ownable: caller is not the owner`. A transport
error never counts as a revert. `audit.ts` repeats this for every calldata in
the pack and also runs each VinuSafe file through `approveHash` and
`execTransaction` from the Safe's own owners.

## Checks after each toggle

Run `npx ts-node --transpile-only scripts/owner-actions/check.ts pilot <on|off|mixed> <A|B|any>`,
naming the state you expect for every selected pool (`off A` before the canary,
`off B` after it, `on B` with the pilot running), or
`PILOT_EXPECT=<pool>:on,<pool>:off … check.ts pilot mixed <A|B|any>` while the pools
differ (half-way through switching on or off). `any` leaves the table unpinned
and takes the expected fees from the live table. `PACKET.md` prints the exact
command after every Safe file, pinning `pilot.ts`'s evidence holder with
`PILOT_HOLDER` in a start packet, so generation and every check use one holder.
`PILOT_HOLDER=<address>` uses a different VINU holder, `PILOT_POOLS=<pool>` checks one pool, and `PILOT_ROUTING_ONLY=yes`
(printed by stop and ownership packets) requires only checks 1, 3 (the
override) and 5 for a pool expected off, plus the table in check 2 when it is A
or B. It reports the rest without failing, and a read that fails there is a
`WARN`. The script exits 1 if anything required differs from the stated state:

1. `OFM.defaultFeeManager()` is still NoDiscount `0xb961…1be`.
2. TieredDiscount #2: `owner()` is the EOA or the target Safe, `token()` is VINU,
   and the whole tier table equals pinned table A or B, whichever was named
   (with `any`, it is printed and not checked).
3. Per pilot pool, `OFM.feeManagerOverride(pool)` is exactly `0xE86F…65E3` (on)
   or `0x0` (off). A pool expected on must have liquidity (a pool without it is a
   named failure, and the next pool is still checked), unless
   `PILOT_ROUTING_ONLY=yes`. A pool expected off may be drained: its liquidity is
   printed, and only the quotes in step 6 are skipped.
4. `TieredDiscount#2.computeFee(fee)` via `eth_call` **from the holder** equals
   the fee computed independently from the holder's live VINU balance and the
   named table (`fee × (10000 − discount) / 10000`, rounded down). From the
   non-holder (the fixed address `check.ts` names `NON_HOLDER`) it
   equals the fee for that address's live balance, because anyone can send it VINU (zero today, so
   `fee`). This works because `eth_call` sets `tx.origin` to `from`.
5. `OFM.computeFee(fee)` via `eth_call` **from the pool address** equals the
   independently computed fee for the pool's own VINU balance when on (in that
   call `tx.origin` is the pool), and `fee` when off. Calling OFM *from a holder*
   proves nothing: OFM keys the override on `msg.sender`, so a holder caller
   always gets the default NoDiscount fee.
6. End to end through `pool.swap`: `VinuSwapQuoter.quoteExactInputSingle` via
   `eth_call` from the holder returns more than from the non-holder when on and
   the holder's tier gives a lower fee than the non-holder's, and exactly the
   same amount when both fees are equal. A quote that reverts is a named
   failure. Skipped for a drained pool, and for every pool with
   `PILOT_ROUTING_ONLY=yes`.

Today's run of `check.ts pilot off A` passes every check.

## tx.origin caveats

`TieredDiscount.computeFee` reads `IERC20(VINU).balanceOf(tx.origin)`, not
`msg.sender` and not the swap recipient:

- **Relayed and smart-wallet swaps break attribution.** If a relayer, an ERC-4337
  bundler, a meta-transaction forwarder or a Safe owner sends the transaction,
  the discount follows *that* EOA's VINU balance, not the user's or the
  contract wallet's. VINU held in a Safe or other contract wallet never counts.
- Router and aggregator calls still work. On the pilot pools, 224 of 281 swaps
  went through the SwapRouter and 57 through an 11.4 KB non-router contract
  (`0x020c038BF101d49F5778dad0292af10205E9465e`). Its `tx.origin` is still the trader's EOA.
- Every quote must be an `eth_call` *from the user's address*. A quote sent
  without `from` (so `tx.origin` is `0x0`) shows the undiscounted output. The
  user then receives slightly more than quoted, which is harmless but hides
  the discount. Before a pilot launch, the VinuSwap frontend's quoter calls
  should pass `from: <connected wallet>` (tracked in VinuChain/VinuSwap-Frontend#125).
- The balance is read at swap time, so it can be dressed up inside the same
  transaction: an EOA that has pre-approved a contract can have VINU sent to it
  and pulled back. VinuSwap pools have no `flash()`, which bounds this, but
  any other VINU liquidity on chain makes it possible.
