# Fair launchpad spec: live-read evidence

Evidence for section 3 of the [fair launchpad spec](fair-launchpad.md). Every
call is a read-only `eth_call`, `eth_estimateGas`, `eth_getStorageAt` or
`vc_getRules` against `https://rpc.vinuchain.org` (chain 207). Nothing is
signed or sent, and no key is used.

## How to re-run

Save the script below as `reads.js` in this repository's root, then run
`node reads.js` (it uses this repo's ethers v5). It reads at `latest`.
`rpc.vinuchain.org` isn't an archive node, so a replay at an older block
returns `missing trie node`. Every value is configuration that only an owner
transaction can change, so a re-run at `latest` is the check. Simulated
calls (`createStandardPool`, `createPool`, `lock`) run from a fresh random
address, so their results don't depend on any account.

Revert reasons are shown decoded (the script prints the raw `Error(string)`
data). `positions(1)` is shown as its word count, liquidity and
`lockedUntil` (the 11th field).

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
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint128,uint128,uint256)',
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
let BLOCK;
(async () => {
  const b = await p.getBlock('latest');
  BLOCK = b.number;
  console.log('block', b.number, 'ts', b.timestamp, new Date(b.timestamp * 1000).toISOString(), 'chainId', (await p.getNetwork()).chainId);
  console.log('Controller.owner', await call(A.controller, 'owner'));
  console.log('Factory.owner', await call(A.factory, 'owner'));
  console.log('OFM.owner', await call(A.ofm, 'owner'));
  console.log('Controller.defaultFeeManager(factory)', await call(A.controller, 'defaultFeeManager', [A.factory]));
  for (const f of [100, 500, 2500, 3000, 5000, 10000]) console.log('defaultTickSpacing', f, await call(A.controller, 'defaultTickSpacing', [A.factory, f]));
  console.log('NPM.factory', await call(A.npm, 'factory'), 'NPM.WETH9', await call(A.npm, 'WETH9'), 'NPM.totalSupply', await call(A.npm, 'totalSupply'));
  console.log('Safe VERSION', await call(A.safe, 'VERSION'), 'threshold', await call(A.safe, 'getThreshold'), 'owners', await call(A.safe, 'getOwners'), 'nonce', await call(A.safe, 'nonce'));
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
  console.log('NPM.ownerOf(1)', owner1, 'positions(1)', await call(A.npm, 'positions', [1]));
  console.log('eth_call lock(1, now+1d) from random', await call(A.npm, 'lock', [1, b.timestamp + 86400, b.timestamp + 600], rnd));
  // Controller is single-step Ownable: no acceptOwnership/pendingOwner
  console.log('Controller.pendingOwner', await call(A.controller, 'pendingOwner'));
  // Added for the graduation design (section 5.5) and the handover preflight (section 6)
  const rules = await p.send('vc_getRules', ['latest']);
  console.log('vc_getRules MaxBlockGas', rules.Blocks.MaxBlockGas, 'MaxEventGas', rules.Economy.Gas.MaxEventGas);
  const cs = new ethers.utils.Interface(['function createStandardPool(address,address,address,uint24,uint160) returns (address)']);
  for (let k = 0; k < 3; k++) {
    const a = ethers.Wallet.createRandom().address, c = ethers.Wallet.createRandom().address;
    const g = await p.estimateGas({ from: rnd, to: A.controller, data: cs.encodeFunctionData('createStandardPool', [A.factory, a, c, 10000, price1]) });
    console.log('estimateGas createStandardPool(new,new,10000) from random', g.toString(), '| x5 > MaxBlockGas:', g.mul(5).gt(rules.Blocks.MaxBlockGas));
  }
  const sm = new ethers.Contract(A.safe, ['function getModulesPaginated(address,uint256) view returns (address[],address)'], p);
  console.log('Safe singleton (slot 0)', ethers.utils.getAddress('0x' + (await p.getStorageAt(A.safe, 0)).slice(26)));
  console.log('Safe guard slot', await p.getStorageAt(A.safe, '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8'));
  console.log('Safe fallback handler', ethers.utils.getAddress('0x' + (await p.getStorageAt(A.safe, '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5')).slice(26)));
  console.log('Safe modules', JSON.stringify((await sm.getModulesPaginated('0x0000000000000000000000000000000000000001', 10))[0]));
  // blockhash(block.number - 1) is available to contracts: init code NUMBER 1 SWAP1 SUB BLOCKHASH, returned as 32 bytes
  console.log('blockhash(number-1) via eth_call', await p.call({ data: '0x43600190034060005260206000f3' }));
})();
```

## Output at block 15,716,285 (2026-12-24 03:26:20 UTC)

This is the first run, before the script gained the last block of reads
(gas rules, pool gas, Safe internals, `blockhash`).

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

## Re-run at block 15,716,759 (2026-12-24 04:37:43 UTC)

Every value from the first run is unchanged. The pool address that a
simulated `createStandardPool` returns differs, because each run uses fresh
random token addresses.

```text
block 15716759 ts 1798087063 2026-12-24T04:37:43.000Z chainId 207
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
eth_call createStandardPool(new,new,3000) from random 0x29FB9db14aA000Ee7e7D2524F414fC8080D9c83D
eth_call createStandardPool(new,new,2500) from random REVERT "Tick spacing not set"
eth_call createPool from random (owner-only) REVERT "Ownable: caller is not the owner"
getPool(VINU,WVC,10000) 0x5174703D6Ae67c044459bC41E55019A03b52B9cC
eth_call createStandardPool(VINU,WVC,10000) again REVERT (no reason string)
NPM.ownerOf(1) 0x12BD0b15D5010De455DCe7944265Fe1D35a84023 positions(1) 11 words; liquidity 0x440bdceba9a; lockedUntil 0
eth_call lock(1, now+1d) from random REVERT "Not approved"
Controller.pendingOwner REVERT (no reason string)
vc_getRules MaxBlockGas 20500000 MaxEventGas 10028000
estimateGas createStandardPool(new,new,10000) from random 4681926 | x5 > MaxBlockGas: true
estimateGas createStandardPool(new,new,10000) from random 4681936 | x5 > MaxBlockGas: true
estimateGas createStandardPool(new,new,10000) from random 4681924 | x5 > MaxBlockGas: true
Safe singleton (slot 0) 0x4C8E030234284C3A857cFA413b0D793aB8844429
Safe guard slot 0x0000000000000000000000000000000000000000000000000000000000000000
Safe fallback handler 0xA5372D1FAe060Fab58129B5e0Cc750D7F13BF850
Safe modules []
blockhash(number-1) via eth_call 0x0000218c0000006314c50a4228ec95162101ba304a77d09e0373a0c398f08997
```

On VinuChain the first 8 bytes of a block hash encode the epoch and the
Lamport time. The remaining 24 bytes are a hash, and they're what makes the
launch token's candidate addresses unknown before the block (spec section
5.5).
