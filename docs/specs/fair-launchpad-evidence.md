# Fair launchpad spec: live-read evidence

Evidence for section 3 of the [fair launchpad spec](fair-launchpad.md). Every
call is a read-only `eth_call`, `eth_estimateGas`, `eth_getStorageAt` or
`vc_getRules` against `https://rpc.vinuchain.org` (chain 207). Nothing is
signed or sent, and no key is used.

## How to re-run

Save the script below as `reads.js` in this repository's root, then run
`node reads.js` (it uses this repo's ethers v5). It reads at `latest`.
`rpc.vinuchain.org` isn't an archive node, so a replay at an older block
returns `missing trie node`. The values the spec relies on are configuration
that only an owner transaction can change, so a re-run at `latest` is the
check. Lines marked `[mutable]` are sampled ordinary state that user activity
or Safe transactions change (the Safe's nonce, a position, NPM's NFT supply,
the latest block hash). They show that the read works, not a fixed value. Simulated
calls (`createStandardPool`, `createPool`, `lock`) run from a fresh random
address, so their results don't depend on any account.

Revert reasons are shown decoded (the script prints the raw `Error(string)`
data). `positions(1)` is read once: the script exits with an error
unless that one raw response is exactly 352 bytes (11 words, since ABI
decoding ignores trailing words), and only then decodes the same
response, printing its word count, decoded field count, liquidity and
`lockedUntil` (the 11th field). Before any read, a self-test feeds the
check 10-, 11- and 12-word fixtures and exits with an error unless only
the 11-word one passes.

```js
// Read-only eth_call reads against VinuChain 207. No signing, no keys.
const { ethers } = require('ethers') // ethers v5, as in this repo's devDependencies;
const p = new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const A = {
  controller: '0x47fF80713b1d66DdA47237AB374F3080E2075528',
  factory: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
  npm: '0xF699ec0764741f66F81068665eFFAeefA3c6037a',
  ofm: '0xA15770c5692646667c195446996e1fE9D210374c',
  safe: '0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a',
  wvc: '0xEd8c5530a0A086a12f57275728128a60DFf04230',
  vinu: '0x00c1E515EA9579856304198EFb15f525A0bb50f6',
  eoa: '0x12BD0b15D5010De455DCe7944265Fe1D35a84023',
};
const I = new ethers.utils.Interface([
  'function owner() view returns (address)',
  'function defaultFeeManager(address) view returns (address)',
  'function defaultTickSpacing(address,uint24) view returns (int24)',
  'function createStandardPool(address,address,address,uint24,uint160) returns (address)',
  'function createPool(address,address,address,uint24,int24,address,uint160) returns (address)',
  'function getPool(address,address,uint24) view returns (address)',
  'function factory() view returns (address)',
  'function WETH9() view returns (address)',
  'function lock(uint256,uint256,uint256)',
  // VinuSwap's positions() returns 11 words: nonce, operator, token0, token1, fee, tickLower, tickUpper,
  // liquidity, feeGrowthInside0LastX128, feeGrowthInside1LastX128, lockedUntil (owed amounts are in tokensOwed())
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint256)',
  'function totalSupply() view returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function nonce() view returns (uint256)',
  'function transferOwnership(address)',
  'function acceptOwnership()',
  'function pendingOwner() view returns (address)',
]);
async function call(to, fn, args = [], from) {
  try {
    const data = I.encodeFunctionData(fn, args);
    const r = await p.call({ to, data, from }, BLOCK);
    try { return I.decodeFunctionResult(fn, r).map(String).join(','); } catch { return 'raw:' + r; }
  } catch (e) {
    return 'REVERT:' + (e.error?.message || e.reason || e.message).slice(0, 160);
  }
}
// positions() must return exactly 11 words (352 bytes); decode only the response that was checked
function checkedPositions(raw) {
  const bytes = (raw.length - 2) / 2;
  if (bytes !== 352) throw new Error('positions(1) returned ' + bytes + ' bytes, expected 352 (11 words)');
  return I.decodeFunctionResult('positions', raw).map(String);
}
function selfTest() {
  const word = (n) => n.toString(16).padStart(64, '0');
  for (const k of [10, 11, 12]) {
    const raw = '0x' + Array.from({ length: k }, (_, i) => word(i)).join('');
    let ok = true;
    try { checkedPositions(raw); } catch { ok = false; }
    if (ok !== (k === 11)) throw new Error('self-test: a ' + k + '-word positions() return was ' + (ok ? 'accepted' : 'refused'));
  }
  console.log('self-test: 10 and 12 words refused, 11 accepted');
}
let BLOCK;
(async () => {
  selfTest();
  const b = await p.getBlock('latest');
  BLOCK = b.number;
  console.log('block', b.number, 'ts', b.timestamp, new Date(b.timestamp * 1000).toISOString(), 'chainId', (await p.getNetwork()).chainId);
  console.log('Controller.owner', await call(A.controller, 'owner'));
  console.log('Factory.owner', await call(A.factory, 'owner'));
  console.log('OFM.owner', await call(A.ofm, 'owner'));
  console.log('Controller.defaultFeeManager(factory)', await call(A.controller, 'defaultFeeManager', [A.factory]));
  for (const f of [100, 500, 2500, 3000, 5000, 10000]) console.log('defaultTickSpacing', f, await call(A.controller, 'defaultTickSpacing', [A.factory, f]));
  console.log('NPM.factory', await call(A.npm, 'factory'), 'NPM.WETH9', await call(A.npm, 'WETH9'));
  console.log('[mutable] NPM.totalSupply', await call(A.npm, 'totalSupply'));
  console.log('Safe VERSION', await call(A.safe, 'VERSION'), 'threshold', await call(A.safe, 'getThreshold'), 'owners', await call(A.safe, 'getOwners'));
  console.log('[mutable] Safe nonce', await call(A.safe, 'nonce'));
  console.log('Safe code size', ((await p.getCode(A.safe, BLOCK)).length - 2) / 2);
  // selectors present in live bytecode
  const sel = (s) => ethers.utils.id(s).slice(2, 10);
  const ctrlCode = await p.getCode(A.controller, BLOCK);
  const npmCode = await p.getCode(A.npm, BLOCK);
  for (const s of ['createStandardPool(address,address,address,uint24,uint160)', 'createPool(address,address,address,uint24,int24,address,uint160)', 'setDefaultFeeManager(address,address)', 'setDefaultTickSpacing(address,uint24,int24)', 'transferFactoryOwnership(address,address)', 'renounceOwnership()', 'transferOwnership(address)'])
    console.log('Controller has', s, ctrlCode.includes(sel(s)));
  console.log('NPM has lock(uint256,uint256,uint256)', npmCode.includes(sel('lock(uint256,uint256,uint256)')));
  // Permissionless createStandardPool, simulated from a random non-owner address with two fresh addresses
  const rnd = ethers.Wallet.createRandom().address;
  const t1 = ethers.Wallet.createRandom().address, t2 = ethers.Wallet.createRandom().address;
  const price1 = ethers.BigNumber.from(2).pow(96).toString();
  console.log('eth_call createStandardPool(new,new,3000) from random', await call(A.controller, 'createStandardPool', [A.factory, t1, t2, 3000, price1], rnd));
  console.log('eth_call createStandardPool(new,new,2500) from random', await call(A.controller, 'createStandardPool', [A.factory, t1, t2, 2500, price1], rnd));
  console.log('eth_call createPool from random (owner-only)', await call(A.controller, 'createPool', [A.factory, t1, t2, 3000, 60, A.ofm, price1], rnd));
  // Existing pair: first creator wins; a second creation reverts
  console.log('getPool(VINU,WVC,10000)', await call(A.factory, 'getPool', [A.vinu, A.wvc, 10000]));
  console.log('eth_call createStandardPool(VINU,WVC,10000) again', await call(A.controller, 'createStandardPool', [A.factory, A.vinu, A.wvc, 10000, price1], rnd));
  // lock on someone else's NFT from a random address must revert
  const owner1 = await call(A.npm, 'ownerOf', [1]);
  // One raw response: checked for exactly 11 words (352 bytes), then that same response decoded
  const rawPos = await p.call({ to: A.npm, data: I.encodeFunctionData('positions', [1]) }, BLOCK);
  const w = checkedPositions(rawPos);
  console.log('[mutable] NPM.ownerOf(1)', owner1, 'positions(1)', (rawPos.length - 2) / 64, 'raw words (352 bytes, checked);', w.length, 'decoded fields; liquidity', w[7], '; lockedUntil', w[10]);
  console.log('eth_call lock(1, now+1d) from random', await call(A.npm, 'lock', [1, b.timestamp + 86400, b.timestamp + 600], rnd));
  // Controller is single-step Ownable: no acceptOwnership/pendingOwner
  console.log('Controller.pendingOwner', await call(A.controller, 'pendingOwner'));
  // Added for the graduation design (section 5.5) and the handover preflight (section 6)
  // vc_getRules takes an epoch, not a block, so this reads the current epoch's rules
  const rules = await p.send('vc_getRules', ['latest']);
  console.log('[current epoch] vc_getRules MaxBlockGas', rules.Blocks.MaxBlockGas, 'MaxEventGas', rules.Economy.Gas.MaxEventGas, 'Upgrades.Shanghai', rules.Upgrades.Shanghai);
  const cs = new ethers.utils.Interface(['function createStandardPool(address,address,address,uint24,uint160) returns (address)']);
  for (let k = 0; k < 3; k++) {
    const a = ethers.Wallet.createRandom().address, c = ethers.Wallet.createRandom().address;
    const g = ethers.BigNumber.from(await p.send('eth_estimateGas', [{ from: rnd, to: A.controller, data: cs.encodeFunctionData('createStandardPool', [A.factory, a, c, 10000, price1]) }, ethers.utils.hexValue(BLOCK)]));
    console.log('estimateGas createStandardPool(new,new,10000) from random', g.toString(), '(an estimate; corroboration only)');
  }
  const poolCode = await p.getCode('0x5174703D6Ae67c044459bC41E55019A03b52B9cC', BLOCK);
  const poolBytes = (poolCode.length - 2) / 2;
  console.log('VINU/WVC pool runtime bytes', poolBytes, '| code deposit gas', poolBytes * 200, '| x5', poolBytes * 1000, '> MaxBlockGas:', poolBytes * 1000 > rules.Blocks.MaxBlockGas);
  const g = rules.Economy.Gas, d = rules.Dag;
  const capParents = g.MaxEventGas - g.EventGas - (d.MaxParents - d.MaxFreeParents) * g.ParentGas - d.MaxExtraData * g.ExtraDataGas;
  console.log('tx gas-limit cap, most parents and extra data', capParents);
  // 64 = basiccheck.MaxBlockVotesPerEvent in the node source
  console.log('BlockVotesBaseGas', g.BlockVotesBaseGas, 'BlockVoteGas', g.BlockVoteGas, 'EpochVoteGas', g.EpochVoteGas, 'MisbehaviourProofGas', g.MisbehaviourProofGas);
  console.log('tx gas-limit cap, also most block votes and an epoch vote', capParents - (g.BlockVotesBaseGas + 64 * g.BlockVoteGas + g.EpochVoteGas));
  const sm = new ethers.Contract(A.safe, ['function getModulesPaginated(address,uint256) view returns (address[],address)'], p);
  console.log('Safe singleton (slot 0)', ethers.utils.getAddress('0x' + (await p.getStorageAt(A.safe, 0, BLOCK)).slice(26)));
  console.log('Safe guard slot', await p.getStorageAt(A.safe, '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8', BLOCK));
  console.log('Safe fallback handler', ethers.utils.getAddress('0x' + (await p.getStorageAt(A.safe, '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5', BLOCK)).slice(26)));
  console.log('Safe modules', JSON.stringify((await sm.getModulesPaginated('0x0000000000000000000000000000000000000001', 10, { blockTag: BLOCK }))[0]));
  // blockhash(block.number - 1) is available to contracts: init code NUMBER 1 SWAP1 SUB BLOCKHASH, returned as 32 bytes
  console.log('[mutable] blockhash(number-1) via eth_call', await p.call({ data: '0x43600190034060005260206000f3' }, BLOCK));
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
```

## Output at block 15,716,285 (2026-12-24 03:26:20 UTC)

This is the first run, before the script gained the last block of reads
(gas rules, pool size and gas, Safe internals, `blockhash`), the corrected
11-field `positions()` decoding and block pinning, and before it labelled
`NPM.totalSupply` `[mutable]`: here it's printed on the `NPM.factory` line,
but it changes as positions are minted and burned. Revert reasons and
`positions(1)` were decoded by hand from its raw output.

```text
block 15716285 ts 1798082780 2026-12-24T03:26:20.000Z chainId 207
Controller.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Factory.owner 0x47fF80713b1d66DdA47237AB374F3080E2075528
OFM.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Controller.defaultFeeManager(factory) 0xA15770c5692646667c195446996e1fE9D210374c
defaultTickSpacing 100 0
defaultTickSpacing 500 10
defaultTickSpacing 2500 0
defaultTickSpacing 3000 60
defaultTickSpacing 5000 0
defaultTickSpacing 10000 200
NPM.factory 0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe NPM.WETH9 0xEd8c5530a0A086a12f57275728128a60DFf04230 NPM.totalSupply 33
Safe VERSION 1.4.1 threshold 2 owners 0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279,0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE,0x864bDC3E088dcC201262F0102af61FbdAbB1A511 nonce 22
Safe code size 171
Controller has createStandardPool(address,address,address,uint24,uint160) true
Controller has createPool(address,address,address,uint24,int24,address,uint160) true
Controller has setDefaultFeeManager(address,address) true
Controller has setDefaultTickSpacing(address,uint24,int24) true
Controller has transferFactoryOwnership(address,address) true
Controller has renounceOwnership() true
Controller has transferOwnership(address) true
NPM has lock(uint256,uint256,uint256) true
eth_call createStandardPool(new,new,3000) from random 0x2834B08bB72c419F82a84431e96157fDe06b5c55
eth_call createStandardPool(new,new,2500) from random REVERT "Tick spacing not set"
eth_call createPool from random (owner-only) REVERT "Ownable: caller is not the owner"
getPool(VINU,WVC,10000) 0x5174703D6Ae67c044459bC41E55019A03b52B9cC
eth_call createStandardPool(VINU,WVC,10000) again REVERT (no reason string)
NPM.ownerOf(1) 0x12BD0b15D5010De455DCe7944265Fe1D35a84023 positions(1) 11 words; liquidity 0x440bdceba9a; lockedUntil 0
eth_call lock(1, now+1d) from random REVERT "Not approved"
Controller.pendingOwner REVERT (no reason string)
```

## Re-run at block 15,716,879 (2026-12-24 04:56:02 UTC)

This run used the previous version of the script, which printed
`NPM.totalSupply` on the `NPM.factory` line without the `[mutable]` label.
It is ordinary state. Every configuration value from the first run is unchanged. Lines marked
`[mutable]` are ordinary state (the Safe's nonce, a position, the latest
block hash), not configuration. `vc_getRules` takes an epoch, not a block,
so it reads the current epoch's rules (`[current epoch]`). Every other call
is pinned to this block. The pool address that a simulated
`createStandardPool` returns differs between runs, because each run uses
fresh random token addresses. The `eth_estimateGas` figures are only
corroboration: section 5.5's bound rests on the pool's runtime size.

```text
block 15716879 ts 1798088162 2026-12-24T04:56:02.000Z chainId 207
Controller.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Factory.owner 0x47fF80713b1d66DdA47237AB374F3080E2075528
OFM.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Controller.defaultFeeManager(factory) 0xA15770c5692646667c195446996e1fE9D210374c
defaultTickSpacing 100 0
defaultTickSpacing 500 10
defaultTickSpacing 2500 0
defaultTickSpacing 3000 60
defaultTickSpacing 5000 0
defaultTickSpacing 10000 200
NPM.factory 0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe NPM.WETH9 0xEd8c5530a0A086a12f57275728128a60DFf04230 NPM.totalSupply 33
Safe VERSION 1.4.1 threshold 2 owners 0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279,0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE,0x864bDC3E088dcC201262F0102af61FbdAbB1A511
[mutable] Safe nonce 22
Safe code size 171
Controller has createStandardPool(address,address,address,uint24,uint160) true
Controller has createPool(address,address,address,uint24,int24,address,uint160) true
Controller has setDefaultFeeManager(address,address) true
Controller has setDefaultTickSpacing(address,uint24,int24) true
Controller has transferFactoryOwnership(address,address) true
Controller has renounceOwnership() true
Controller has transferOwnership(address) true
NPM has lock(uint256,uint256,uint256) true
eth_call createStandardPool(new,new,3000) from random 0xeA37bf59f6bb9322c2398b10371230586EB6A402
eth_call createStandardPool(new,new,2500) from random REVERT "Tick spacing not set"
eth_call createPool from random (owner-only) REVERT "Ownable: caller is not the owner"
getPool(VINU,WVC,10000) 0x5174703D6Ae67c044459bC41E55019A03b52B9cC
eth_call createStandardPool(VINU,WVC,10000) again REVERT (no reason string)
[mutable] NPM.ownerOf(1) 0x12BD0b15D5010De455DCe7944265Fe1D35a84023 positions(1) 11 fields; liquidity 4676108860058 ; lockedUntil 0
eth_call lock(1, now+1d) from random REVERT "Not approved"
Controller.pendingOwner REVERT (no reason string)
[current epoch] vc_getRules MaxBlockGas 20500000 MaxEventGas 10028000
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
VINU/WVC pool runtime bytes 22158 | code deposit gas 4431600 | x5 22158000 > MaxBlockGas: true
effective tx gas-limit cap 9980000
Safe singleton (slot 0) 0x4C8E030234284C3A857cFA413b0D793aB8844429
Safe guard slot 0x0000000000000000000000000000000000000000000000000000000000000000
Safe fallback handler 0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850
Safe modules []
[mutable] blockhash(number-1) via eth_call 0x0000218c000004aee85d455dc7307c64450712edb29982c301755d67ce46ff09
```

## Re-run at block 15,717,147 (2026-12-24 05:34:21 UTC)

This run used the script as it stood at commit 45eae27, not the one
above. That version also printed `Upgrades.Shanghai`, the vote and proof
gas rules, and the transaction cap with and without the most block votes
and an epoch vote, but it decoded `positions(1)` and printed only the
decoded field count, with no raw word count or length check. The re-run
at block 15,720,370 below is the first to length-check one response and
decode that same response.
Every configuration value is the same as at block 15,716,879. Only
`[mutable]` lines, the random token addresses and the gas estimates
differ.

```text
block 15717147 ts 1798090461 2026-12-24T05:34:21.000Z chainId 207
Controller.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Factory.owner 0x47fF80713b1d66DdA47237AB374F3080E2075528
OFM.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Controller.defaultFeeManager(factory) 0xA15770c5692646667c195446996e1fE9D210374c
defaultTickSpacing 100 0
defaultTickSpacing 500 10
defaultTickSpacing 2500 0
defaultTickSpacing 3000 60
defaultTickSpacing 5000 0
defaultTickSpacing 10000 200
NPM.factory 0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe NPM.WETH9 0xEd8c5530a0A086a12f57275728128a60DFf04230
[mutable] NPM.totalSupply 33
Safe VERSION 1.4.1 threshold 2 owners 0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279,0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE,0x864bDC3E088dcC201262F0102af61FbdAbB1A511
[mutable] Safe nonce 22
Safe code size 171
Controller has createStandardPool(address,address,address,uint24,uint160) true
Controller has createPool(address,address,address,uint24,int24,address,uint160) true
Controller has setDefaultFeeManager(address,address) true
Controller has setDefaultTickSpacing(address,uint24,int24) true
Controller has transferFactoryOwnership(address,address) true
Controller has renounceOwnership() true
Controller has transferOwnership(address) true
NPM has lock(uint256,uint256,uint256) true
eth_call createStandardPool(new,new,3000) from random 0xd31550280Fb463E1D8C823113C3db6d3bD06A19d
eth_call createStandardPool(new,new,2500) from random REVERT "Tick spacing not set"
eth_call createPool from random (owner-only) REVERT "Ownable: caller is not the owner"
getPool(VINU,WVC,10000) 0x5174703D6Ae67c044459bC41E55019A03b52B9cC
eth_call createStandardPool(VINU,WVC,10000) again REVERT (no reason string)
[mutable] NPM.ownerOf(1) 0x12BD0b15D5010De455DCe7944265Fe1D35a84023 positions(1) 11 fields; liquidity 4676108860058 ; lockedUntil 0
eth_call lock(1, now+1d) from random REVERT "Not approved"
Controller.pendingOwner REVERT (no reason string)
[current epoch] vc_getRules MaxBlockGas 20500000 MaxEventGas 10028000 Upgrades.Shanghai true
estimateGas createStandardPool(new,new,10000) from random 4681936 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
VINU/WVC pool runtime bytes 22158 | code deposit gas 4431600 | x5 22158000 > MaxBlockGas: true
tx gas-limit cap, most parents and extra data 9980000
BlockVotesBaseGas 1024 BlockVoteGas 512 EpochVoteGas 1536 MisbehaviourProofGas 71536
tx gas-limit cap, also most block votes and an epoch vote 9944672
Safe singleton (slot 0) 0x4C8E030234284C3A857cFA413b0D793aB8844429
Safe guard slot 0x0000000000000000000000000000000000000000000000000000000000000000
Safe fallback handler 0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850
Safe modules []
[mutable] blockhash(number-1) via eth_call 0x0000218c00000dea0d8380be44b48e2983e0964f9b49f42f116660947434e843
```

## Re-run at block 15,720,162 (2026-12-24 13:12:22 UTC)

This run used the script as it stood at commit 4980546, not the one
above: it decoded `positions(1)` from one call and counted the raw
return words (exactly 11; ABI decoding would ignore a trailing word) on
a second, separate call at the same block, so the count checked a
different response from the one decoded. The re-run at block
15,720,370 below is the first in which one response is length-checked
and then decoded. Every configuration value is the same as at block
15,717,147. Only `[mutable]` lines, the random token addresses and the gas
estimates differ. Revert reasons are shown decoded, as above.

```text
block 15720162 ts 1798117942 2026-12-24T13:12:22.000Z chainId 207
Controller.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Factory.owner 0x47fF80713b1d66DdA47237AB374F3080E2075528
OFM.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Controller.defaultFeeManager(factory) 0xA15770c5692646667c195446996e1fE9D210374c
defaultTickSpacing 100 0
defaultTickSpacing 500 10
defaultTickSpacing 2500 0
defaultTickSpacing 3000 60
defaultTickSpacing 5000 0
defaultTickSpacing 10000 200
NPM.factory 0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe NPM.WETH9 0xEd8c5530a0A086a12f57275728128a60DFf04230
[mutable] NPM.totalSupply 33
Safe VERSION 1.4.1 threshold 2 owners 0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279,0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE,0x864bDC3E088dcC201262F0102af61FbdAbB1A511
[mutable] Safe nonce 22
Safe code size 171
Controller has createStandardPool(address,address,address,uint24,uint160) true
Controller has createPool(address,address,address,uint24,int24,address,uint160) true
Controller has setDefaultFeeManager(address,address) true
Controller has setDefaultTickSpacing(address,uint24,int24) true
Controller has transferFactoryOwnership(address,address) true
Controller has renounceOwnership() true
Controller has transferOwnership(address) true
NPM has lock(uint256,uint256,uint256) true
eth_call createStandardPool(new,new,3000) from random 0x968d64306657d38046EE131c1f17426f8dEC09d5
eth_call createStandardPool(new,new,2500) from random REVERT "Tick spacing not set"
eth_call createPool from random (owner-only) REVERT "Ownable: caller is not the owner"
getPool(VINU,WVC,10000) 0x5174703D6Ae67c044459bC41E55019A03b52B9cC
eth_call createStandardPool(VINU,WVC,10000) again REVERT (no reason string)
[mutable] NPM.ownerOf(1) 0x12BD0b15D5010De455DCe7944265Fe1D35a84023 positions(1) 11 raw words (11 as expected) ; 11 decoded fields; liquidity 4676108860058 ; lockedUntil 0
eth_call lock(1, now+1d) from random REVERT "Not approved"
Controller.pendingOwner REVERT (no reason string)
[current epoch] vc_getRules MaxBlockGas 20500000 MaxEventGas 10028000 Upgrades.Shanghai true
estimateGas createStandardPool(new,new,10000) from random 4681936 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681914 (an estimate; corroboration only)
VINU/WVC pool runtime bytes 22158 | code deposit gas 4431600 | x5 22158000 > MaxBlockGas: true
tx gas-limit cap, most parents and extra data 9980000
BlockVotesBaseGas 1024 BlockVoteGas 512 EpochVoteGas 1536 MisbehaviourProofGas 71536
tx gas-limit cap, also most block votes and an epoch vote 9944672
Safe singleton (slot 0) 0x4C8E030234284C3A857cFA413b0D793aB8844429
Safe guard slot 0x0000000000000000000000000000000000000000000000000000000000000000
Safe fallback handler 0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850
Safe modules []
[mutable] blockhash(number-1) via eth_call 0x0000218e0000088c31036247d81fb9c295f2117f3dd966cee75d351dde810473
```

## Re-run at block 15,720,370 (2026-12-24 13:44:20 UTC)

This run used the script above, which now reads `positions(1)` once,
exits with an error unless that response is exactly 352 bytes, and
decodes the same response. Its self-test first fed the check 10-, 11-
and 12-word fixtures: only the 11-word one passed. A copy of the script
that appends one word to the live response exited with code 1
(`FAILED: positions(1) returned 384 bytes, expected 352 (11 words)`).
Every configuration value is the same as at block 15,720,162. Only
`[mutable]` lines, the random token addresses and the gas estimates
differ. Revert reasons are shown decoded, as above.

```text
self-test: 10 and 12 words refused, 11 accepted
block 15720370 ts 1798119860 2026-12-24T13:44:20.000Z chainId 207
Controller.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Factory.owner 0x47fF80713b1d66DdA47237AB374F3080E2075528
OFM.owner 0x12BD0b15D5010De455DCe7944265Fe1D35a84023
Controller.defaultFeeManager(factory) 0xA15770c5692646667c195446996e1fE9D210374c
defaultTickSpacing 100 0
defaultTickSpacing 500 10
defaultTickSpacing 2500 0
defaultTickSpacing 3000 60
defaultTickSpacing 5000 0
defaultTickSpacing 10000 200
NPM.factory 0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe NPM.WETH9 0xEd8c5530a0A086a12f57275728128a60DFf04230
[mutable] NPM.totalSupply 33
Safe VERSION 1.4.1 threshold 2 owners 0x5d0F30Cf17d3a08d76a108f23e2062ae533D5279,0x2DFE6AAC8b6666424EF5E20A06861AAc46d410dE,0x864bDC3E088dcC201262F0102af61FbdAbB1A511
[mutable] Safe nonce 22
Safe code size 171
Controller has createStandardPool(address,address,address,uint24,uint160) true
Controller has createPool(address,address,address,uint24,int24,address,uint160) true
Controller has setDefaultFeeManager(address,address) true
Controller has setDefaultTickSpacing(address,uint24,int24) true
Controller has transferFactoryOwnership(address,address) true
Controller has renounceOwnership() true
Controller has transferOwnership(address) true
NPM has lock(uint256,uint256,uint256) true
eth_call createStandardPool(new,new,3000) from random 0x39cfc65Fe52F60F9C9c7E4523F1321825d85A2bA
eth_call createStandardPool(new,new,2500) from random REVERT "Tick spacing not set"
eth_call createPool from random (owner-only) REVERT "Ownable: caller is not the owner"
getPool(VINU,WVC,10000) 0x5174703D6Ae67c044459bC41E55019A03b52B9cC
eth_call createStandardPool(VINU,WVC,10000) again REVERT (no reason string)
[mutable] NPM.ownerOf(1) 0x12BD0b15D5010De455DCe7944265Fe1D35a84023 positions(1) 11 raw words (352 bytes, checked); 11 decoded fields; liquidity 4676108860058 ; lockedUntil 0
eth_call lock(1, now+1d) from random REVERT "Not approved"
Controller.pendingOwner REVERT (no reason string)
[current epoch] vc_getRules MaxBlockGas 20500000 MaxEventGas 10028000 Upgrades.Shanghai true
estimateGas createStandardPool(new,new,10000) from random 4681926 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681936 (an estimate; corroboration only)
estimateGas createStandardPool(new,new,10000) from random 4681924 (an estimate; corroboration only)
VINU/WVC pool runtime bytes 22158 | code deposit gas 4431600 | x5 22158000 > MaxBlockGas: true
tx gas-limit cap, most parents and extra data 9980000
BlockVotesBaseGas 1024 BlockVoteGas 512 EpochVoteGas 1536 MisbehaviourProofGas 71536
tx gas-limit cap, also most block votes and an epoch vote 9944672
Safe singleton (slot 0) 0x4C8E030234284C3A857cFA413b0D793aB8844429
Safe guard slot 0x0000000000000000000000000000000000000000000000000000000000000000
Safe fallback handler 0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850
Safe modules []
[mutable] blockhash(number-1) via eth_call 0x0000218e000010357cf93f6c5dd4483eef3fefd4868995e4143e4b504061dddd
```

On VinuChain a block hash is the ID of the block's Atropos event. Its first
8 bytes encode the epoch and the Lamport time, and the remaining 24 bytes
are a hash. Spec section 5.5 explains why a transaction computed from it
can't land in that block, and why it can't land in an earlier one only if
the ordering property holds (section 5.5; unproven, and a deployment gate).
