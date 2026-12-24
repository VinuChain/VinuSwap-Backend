# Fair launchpad spec: live-read evidence

Evidence for section 3 of the [fair launchpad spec](fair-launchpad.md). Every
call is a read-only RPC read against `https://rpc.vinuchain.org` (chain 207):
`eth_call`, `eth_estimateGas`, `eth_getStorageAt`, `eth_getCode`,
`eth_getBlockByNumber`, `eth_chainId` (ethers v5 falls back to `net_version`
if it fails) and `vc_getRules`. If the latest-block read returns nothing,
ethers also polls `eth_blockNumber` before retrying it. Nothing is signed or
sent, and no supplied key is needed: the simulations' `from` and token
addresses come from throwaway random wallets, used only for their addresses.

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
// Read-only RPC reads (listed above) against VinuChain 207.
// Nothing is signed or sent; random wallets only supply addresses, and no
// key needs to be supplied.
const { ethers } = require('ethers') // ethers v5, as in this repo's dependencies;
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

## Output at block 15,720,370 (2026-12-24 13:44:20 UTC)

This is the retained run of the script above, the one the spec cites, with its
revert lines decoded for reading. The node returns a call that reverts with a
reason as a JSON-RPC error (code 3) carrying the `Error(string)` data. ethers
v5 returns that data as the call's result (`checkError` in
`@ethersproject/providers`), so the script prints those lines as
`raw:0x08c379a0…`. They are shown here as `REVERT "<reason>"`, with the reason
ABI-decoded. A revert with no data comes back as the node error
`execution reverted` (code -32000, no data), which the script prints as
`REVERT:processing response error (…)`, shown here as
`REVERT (no reason string)`. Every other line is as printed. The script's
self-test first fed the `positions(1)` length check 10-, 11- and 12-word
fixtures: only the 11-word one passed. A copy of the script that appends one
word to the live response exited with code 1
(`FAILED: positions(1) returned 384 bytes, expected 352 (11 words)`). A re-run
at block 15,722,479 printed the same lines, apart from the block, the
`[mutable]` block hash, the simulated pool address and the gas estimates,
which differ between runs. `vc_getRules` takes an epoch, not a block, so it
reads the current epoch's rules (`[current epoch]`). The chain-ID read takes
no block, and the latest-block read selects this block; every other contract,
storage, code and gas-estimate read is pinned to it. The pool address a
simulated `createStandardPool` returns differs between runs, because each run
uses fresh random token addresses, and the `eth_estimateGas` figures are only
corroboration: section 5.5's bound rests on the pool's runtime size. Earlier
runs, at blocks 15,716,285, 15,716,879, 15,717,147 and 15,720,162, read the
same configuration values with earlier versions of the script; the file keeps
only this one.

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
