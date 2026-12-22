# VINU fee-discount pilot

Owner decision: pilot VINU fee discounts on one or two pools, only if they can
be switched on and off per pool. They can. `OverridableFeeManager` (OFM) keeps a
per-pool override, and every current-factory pool calls OFM on every swap step.

All figures were read live from `https://rpc.vinuchain.org` (chain 207) at blocks
15,701,171–15,701,271 (2026-12-22). Machine-readable copy:
[`discount-pilot.json`](discount-pilot.json). Raw survey:
[`state-snapshot.json`](state-snapshot.json). Reproduce with
`npx ts-node --transpile-only scripts/owner-actions/{survey,pilot}.ts`. The scripts
use a provider that refuses every method except reads. They send nothing.

## Recommendation

| Item | Value |
|---|---|
| Discount instance | **TieredDiscount #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3`** (the unreferenced one) |
| Pilot pools | **VINU/VIR 0.3% `0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A`** and **VIR/WVC 0.3% `0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43`** |
| Tier table | Optional recalibration **B** (thresholds ÷100) if you want the pilot to discount anyone at all. See "Tiers". |
| Switch on | `OFM.setFeeManagerOverride(pool, 0xE86F…65E3)`, once per pool |
| Switch off | `OFM.setFeeManagerOverride(pool, 0x0)`, once per pool |
| Who sends it | The OFM owner. Today that is the deployer EOA. After the [migration](multisig-migration.md) it is VinuSafe `0xA529…B93a`, using the files in [`vinusafe/`](vinusafe/). |
| Cost | About 0.0012 VC per toggle from the EOA (28.7k gas at 40.98 gwei), or about 0.006 VC per Safe transaction (one `approveHash` plus one `execTransaction`) |
| LP revenue at risk | About 0 VC on the 90-day sample. The worst case (every swap at the 75% tier) is 709 VC over 90 days across both pools (about $0.20 at the on-chain VC/USDT price). |

## Live state (confirmed on chain)

| Read | Result |
|---|---|
| `OFM.owner()` | `0x12BD0b15D5010De455DCe7944265Fe1D35a84023` (the deployer EOA) |
| `OFM.defaultFeeManager()` | `0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be` (NoDiscount, so `computeFee(f) == f`). Storage slot 2 holds the same value. |
| `Controller.defaultFeeManager(factory 0xd74d…3EEe)` | OFM `0xA15770c5692646667c195446996e1fE9D210374c` |
| Current-factory pools | **46** (the August record said 35; 11 more were created since then by third parties through the permissionless `createStandardPool`). All 46 have `feeManager() == OFM`. 12 have liquidity. |
| `OFM.feeManagerOverride(pool)` | `0x0` for **all 46** (the per-pool table is in `discount-pilot.json` under `liveState.currentFactoryPools`) |
| Net effect today | No discount on any current-factory pool. Discounts are live only on the six legacy pools, which hardwire TieredDiscount #1. |

## The two TieredDiscount deployments

| | #1 `0x58818859dD0179498c530f549270F40fEB48579E` | #2 `0xE86FA507cb7E4E16DA7377baf70845D0016F65E3` |
|---|---|---|
| Deployed | 2024-06-28, deployer nonce 91 (legacy generation) | 2024-12-05, deployer nonce 258 (current generation) |
| `owner()` | deployer EOA | deployer EOA |
| `token()` | VINU `0x00c1E515EA9579856304198EFb15f525A0bb50f6` | VINU `0x00c1E515EA9579856304198EFb15f525A0bb50f6` |
| `DENOMINATOR()` | 10000 | 10000 |
| Runtime code keccak | `0x154613ccacb7a9c333b1c24975b563c6e6ab99e76b74441504113e9374864c72` | `0xb700cbecf960df9aa01a6784fe3c922f145e0cb8e4109afcf51f5a0628b6ad29` |
| Runtime size | 2945 B | 2945 B |
| Referenced by | the `feeManager` immutable of all 6 legacy pools | **nothing**: no pool's `feeManager` and no OFM override, across all 46 current and 6 legacy pools |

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
distinct `tx.origin` addresses** swapped on any VinuSwap pool. The largest VINU
balance among them is 24.4 B, about a quarter of tier 0 (100 B). VINU supply is
900 T, and on-chain 100 B VINU ≈ 139k VC.

| Option | Table | Who qualifies today (of the 22 recent traders) | Calldata |
|---|---|---|---|
| **A**: keep | as above | nobody | none. Byte-identical restore: `calldata.updateInfo.A_restore` |
| **B**: thresholds ÷100 | 1 B → 5%, 5 B → 10%, 10 B → 25%, 50 B → 50%, 100 B → 75% | 3 addresses (one at 25%, two at 5%) | below |

`TieredDiscount(0xE86F…65E3).updateInfo(VINU, [1e27, 5e27, 1e28, 5e28, 1e29], [500, 1000, 2500, 5000, 7500])`:

```
0x29a8067600000000000000000000000000c1e515ea9579856304198efb15f525a0bb50f60000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000000050000000000000000000000000000000000000000033b2e3c9fd0803ce800000000000000000000000000000000000000000000001027e72f1f128130880000000000000000000000000000000000000000000000204fce5e3e250261100000000000000000000000000000000000000000000000a18f07d736b90be5500000000000000000000000000000000000000000000001431e0fae6d7217caa0000000000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000001f400000000000000000000000000000000000000000000000000000000000003e800000000000000000000000000000000000000000000000000000000000009c400000000000000000000000000000000000000000000000000000000000013880000000000000000000000000000000000000000000000000000000000001d4c
```

Under B, anyone can buy the top tier (75%) for about 139k VC of VINU. Under A it
costs about 13.9 M VC. At current volumes either amount dwarfs the fees it saves.
Revisit this if volume grows. Keeping the 75% cap is an owner call. Audit M-1
suggests a cap below 100%, and `updateInfo` can lower it at any time.

Whichever option you pick, this transaction doubles as the Safe canary in the
[migration](multisig-migration.md): file `vinusafe/01-…tiersB.json`, or
`01alt-…tiersA-noop.json` for A, which rewrites the live table unchanged.

## Pilot pools

The table ranks current-factory pools by 90-day swap volume (blocks
14,858,079–15,701,171, 1,835 swaps in total). The ranking uses gross input
valued at on-chain VC prices.

| Pool | Pair, fee | TVL (VC) | Swaps | Volume (VC) | LP fees (VC) | Distinct origins |
|---|---|---|---|---|---|---|
| `0x8FA5…be5A` | VIR/USDT 0.3% | 210,466 | 183 | 401,351 | 1,204.1 | 5 |
| **`0xb5A8…7B43`** | **VIR/WVC 0.3%** | **505,380** | **217** | **309,297** | **927.9** | **6** |
| `0xB032…AF57` | VIN/WVC 0.3% | 3,585,731 | 42 | 103,785 | 311.4 | 10 |
| **`0xd93f…2A`** | **VINU/VIR 0.3%** | **4,495** | **87** | **5,673** | **17.0** | **4** |
| `0x5174…B9cC` | VINU/WVC 1% | 1,604 | 65 | 2,122 | 21.2 | 5 |

- **VINU/VIR 0.3%** is the VINU pool. It has the most swaps and the largest TVL
  of any current-factory VINU pair.
- **VIR/WVC 0.3%** has the most swaps of any current pool, the second-highest
  volume, and 2.4× the TVL of VIR/USDT. That gives a meaningful sample with
  bounded LP exposure.

LPs earn the whole fee on these pools (`feeProtocol == 0` on every
current-factory pool).

### LP fee-revenue impact (90-day sample)

Method: for each swap, the nominal LP fee is gross input × fee / 1e6. The
foregone fee is that amount × the discount for the `tx.origin`'s VINU balance. The
balance is read **now**: historical state is not served for old blocks, so the
estimate assumes holders kept their balances.

| Pool | LP fees, 90 d | Option A foregone | Option B foregone | Worst case (all at 75%) |
|---|---|---|---|---|
| VINU/VIR 0.3% | 17.02 VC | 0 (0 origins qualify) | 0 (0 origins) | 12.8 VC |
| VIR/WVC 0.3% | 927.89 VC | 0 (0 origins) | 0.014 VC (1 origin, < 0.01%) | 695.9 VC |

Total LP fees on all current-factory pools over 90 days: 2,518.7 VC (about $0.70
at 1 VC ≈ $0.000276 from the USDT/WVC pools). Most VinuSwap volume still runs on
the legacy USDT/WVC pool (652 swaps, 20.7 M VC), which is not a pilot candidate.

Gas: with the pilot on, every swap on a pilot pool also calls
`TieredDiscount.computeFee`: one `VINU.balanceOf(tx.origin)`, then a loop over the
tiers. The quoter's `gasEstimate` for a 100 VC swap rises from 101.0k to 108.8k
gas when no tier is reached, and to 121.4k when the holder qualifies. That is
+8–20% per swap, about 0.0004 VC at today's gas price. Every trader on those
pools pays it, discount or not.

## Calldata

Target for all four transactions: **OFM `0xA15770c5692646667c195446996e1fE9D210374c`**, value 0.

| Action | Function | Data |
|---|---|---|
| ON, VINU/VIR | `setFeeManagerOverride(0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A, 0xE86FA507cb7E4E16DA7377baf70845D0016F65E3)` | `0x115b0345000000000000000000000000d93fda8e8a5027c0be24d0ad62ee4683ce027a2a000000000000000000000000e86fa507cb7e4e16da7377baf70845d0016f65e3` |
| ON, VIR/WVC | `setFeeManagerOverride(0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43, 0xE86FA507cb7E4E16DA7377baf70845D0016F65E3)` | `0x115b0345000000000000000000000000b5a8f3ef5f891e6473fd4ff29b5ac545c87e7b43000000000000000000000000e86fa507cb7e4e16da7377baf70845d0016f65e3` |
| OFF, VINU/VIR | `setFeeManagerOverride(0xd93fdA8e8a5027C0Be24d0ad62ee4683ce027a2A, 0x0)` | `0x115b0345000000000000000000000000d93fda8e8a5027c0be24d0ad62ee4683ce027a2a0000000000000000000000000000000000000000000000000000000000000000` |
| OFF, VIR/WVC | `setFeeManagerOverride(0xb5A8F3eF5F891E6473fd4fF29b5aC545c87e7B43, 0x0)` | `0x115b0345000000000000000000000000b5a8f3ef5f891e6473fd4ff29b5ac545c87e7b430000000000000000000000000000000000000000000000000000000000000000` |

Setting the override to `0x0` hands the pool back to `defaultFeeManager`
(NoDiscount). That is the exact pre-pilot state, so it also serves as the
emergency stop. For a faster stop that covers every pool at once,
[OWNERSHIP.md](../OWNERSHIP.md) has the runbook: `setDefaultFeeManager(NoDiscount)`
(already the default) or per-pool overrides to NoDiscount.

### Simulated before sending

Each call above was simulated with `eth_call` state overrides. The OFM mapping
slot `keccak256(pool, 3)` was set to #2, and for option B the threshold slots
`keccak256(2) + i` were rewritten. Results for 100 VC of VIR in, from the
holder `0xDAAA…447f` (24.4 B VINU) and from a zero-VINU address:

| Scenario | VINU/VIR, holder out | VINU/VIR, non-holder out | VIR/WVC, holder out | VIR/WVC, non-holder out |
|---|---|---|---|---|
| today | 69,811,284.92 VINU | same | 99.6606 WVC | same |
| ON, tiers A | same as today | same | same as today | same |
| ON, tiers B | **69,861,542.72** (+0.072%) | 69,811,284.92 | **99.7356** (+0.075%) | 99.6606 |

The +0.07% is the 25% discount on a 0.3% fee. The same calls show:
`setFeeManagerOverride` from the EOA succeeds today; from the target Safe it
succeeds once OFM's owner is the Safe; from any other address it reverts with
`Ownable: caller is not the owner`.

## Checks after each toggle

Run `npx ts-node --transpile-only scripts/owner-actions/check.ts pilot`. Set
`HOLDER=<address>` to use a different tier-qualifying address. The script
performs these reads and exits 1 on any failure:

1. `OFM.feeManagerOverride(pool)` is `0xE86F…65E3` after ON and `0x0` after OFF.
   Pilot pools are checked by default. For all 46 pools, rerun `survey.ts`.
2. `OFM.defaultFeeManager()` is still NoDiscount `0xb961…1be`.
3. `TieredDiscount#2.computeFee(fee)` via `eth_call` **from a holder address**
   returns the discounted fee (3000 → 2250 at 25%). From a zero-VINU address it
   returns 3000. This works because `eth_call` sets `tx.origin` to `from`.
4. `OFM.computeFee(fee)` via `eth_call` **from the pool address** equals
   `TieredDiscount#2.computeFeeFor(fee, pool)` when ON and `fee` when OFF.
   Calling OFM *from a holder* proves nothing: OFM keys the override on
   `msg.sender`, so a holder caller always gets the default NoDiscount fee.
5. End to end through `pool.swap`: `VinuSwapQuoter.quoteExactInputSingle` via
   `eth_call` from the holder returns more than from a non-holder when ON with a
   reachable tier, and the same amount when OFF.

Today's run passes all of the above in the OFF state.

## tx.origin caveats

`TieredDiscount.computeFee` reads `IERC20(VINU).balanceOf(tx.origin)`, not
`msg.sender` and not the swap recipient:

- **Relayed and smart-wallet swaps break attribution.** If a relayer, an ERC-4337
  bundler, a meta-transaction forwarder or a Safe owner sends the transaction,
  the discount follows *that* EOA's VINU balance, not the user's or the
  contract wallet's. VINU held in a Safe or other contract wallet never counts.
- Router and aggregator calls still work. On the pilot pools, 244 of 304 swaps
  went through the SwapRouter and 60 through an 11.4 KB non-router contract
  (`0x020c…465e`). Its `tx.origin` is still the trader's EOA.
- Every quote must be an `eth_call` *from the user's address*. A quote sent
  without `from` (so `tx.origin` is `0x0`) shows the undiscounted output. The
  user then receives slightly more than quoted, which is harmless but hides
  the discount. Before a pilot launch, the VinuSwap frontend's quoter calls
  should pass `from: <connected wallet>`.
- The balance is read at swap time, so it can be dressed up inside the same
  transaction: an EOA that has pre-approved a contract can have VINU sent to it
  and pulled back. VinuSwap pools have no `flash()`, which bounds this, but
  any other VINU liquidity on chain makes it possible.
