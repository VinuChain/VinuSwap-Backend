// Read-only chain-207 evidence for the L-SPEC limit-order spec (eth_call, eth_getCode, eth_getLogs, vc_ reads only).
// Every read is compared with the value the spec states (F1, F3, F6, F7, F8, F10, F13, §10 actors). It exits 1 on
// any RPC error or mismatch. F1 is checked for EVERY current-factory pool, enumerated from the factory's PoolCreated
// logs in chunks of at most 100,000 blocks (F13). F3 is checked for all six legacy pools in
// docs/deployments/vinuchain-207.json.
const path = require('path');
const repo = process.argv[2] || process.cwd();
const { ethers } = require(path.join(repo, 'node_modules', 'ethers'));
const record = require(path.join(repo, 'docs', 'deployments', 'vinuchain-207.json'));
const p = new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const A = {
  OFM: '0xA15770c5692646667c195446996e1fE9D210374c',
  NODISC: '0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be',
  TD_LEGACY: '0x58818859dD0179498c530f549270F40fEB48579E',
  CONTROLLER: '0x47fF80713b1d66DdA47237AB374F3080E2075528',
  FACTORY: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
  FACTORY_DEPLOY_BLOCK: 3198208,
  LEGACY_FACTORIES: ['0x822F75e07E54C7168C7b962fC5155c77A91b5939', '0x9070A6cf592C2602A5d1DA35fc656577f42454C5'],
  ROUTER: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
  WVC: '0xEd8c5530a0A086a12f57275728128a60DFf04230',
  SAFE: '0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a',
  SAFE_SINGLETON: '0x4C8E030234284C3A857cFA413b0D793aB8844429',
  PAYBACK: '0x5D989A2d65d049e2198D91d8ddc31C918f2544AB',
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  CREATE2_DEPLOYER: '0x4e59b44847b379578588920cA78FbF26c0B4956C',
  MULTISEND_141: '0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526',
  MULTISEND_CALLONLY_141: '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
  DEPLOYER: '0x12BD0b15D5010De455DCe7944265Fe1D35a84023',
};
const ZERO = ethers.constants.AddressZero;
const c = (addr, abi) => new ethers.Contract(addr, abi, p);
let failures = 0;
const eqAddr = (a, b) => ethers.utils.getAddress(a) === ethers.utils.getAddress(b);
async function check(label, f, ok) {
  try {
    const v = await f();
    const pass = ok(v);
    console.log(pass ? 'ok  ' : 'FAIL', label, '=', typeof v === 'object' ? JSON.stringify(v) : String(v));
    if (!pass) failures++;
    return v;
  } catch (e) { failures++; console.log('FAIL', label, '= ERROR', (e.reason || e.message).slice(0, 160)); }
}
(async () => {
  const net = await p.getNetwork();
  const block = await p.getBlock('latest');
  console.log('chainId =', net.chainId, '| block =', block.number, '|', new Date(block.timestamp * 1000).toISOString(), '| baseFee =', block.baseFeePerGas && block.baseFeePerGas.toString());
  if (net.chainId !== 207) { console.error('FAIL: not chain 207'); process.exit(1); }
  const BT = { blockTag: block.number };
  const poolAbi = ['function feeManager() view returns (address)', 'function factory() view returns (address)'];
  const ofm = c(A.OFM, ['function defaultFeeManager() view returns (address)', 'function feeManagerOverride(address) view returns (address)', 'function owner() view returns (address)']);

  // F13: the RPC caps eth_getLogs at 100,000 blocks.
  const span = async (n) => { // inclusive span of n blocks ending at head
    try { await p.send('eth_getLogs', [{ fromBlock: ethers.utils.hexValue(block.number - n + 1), toBlock: ethers.utils.hexValue(block.number), address: A.FACTORY }]); return 'accepted'; }
    catch (e) { return (e.error && e.error.message) || e.message; }
  };
  await check('F13 eth_getLogs over an inclusive span of 100,001 blocks is accepted', () => span(100001), (v) => v === 'accepted');
  await check('F13 eth_getLogs over an inclusive span of 100,002 blocks is rejected', () => span(100002), (v) => /limit is 100000/.test(v));

  // F13: state retention near head, and the average block time.
  const probe = async (d) => { try { await p.send('eth_getBalance', [A.WVC, ethers.utils.hexValue(block.number - d)]); return 'ok'; } catch (e) { return (e.error && e.error.message) || e.message; } };
  await check('F13 eth_getBalance 10 blocks back succeeds', () => probe(10), (v) => v === 'ok');
  // Retention between ~10 and ~50 blocks varies between probes, so only the stable ends are asserted.
  await check('F13 eth_getBalance 10,000 blocks back fails (missing trie node)', () => probe(10000), (v) => /missing trie node/.test(v));
  await check('F13 average block time over 10,000 blocks is 7-11 s', async () => (block.timestamp - (await p.getBlock(block.number - 10000)).timestamp) / 10000, (v) => v >= 7 && v <= 11);

  // F1: every current-factory pool asks OverridableFeeManager, with no override, and its default is NoDiscount.
  const topic = ethers.utils.id('PoolCreated(address,address,uint24,int24,address,address)'); // IVinuSwapFactory adds feeManager
  const pools = [];
  for (let from = A.FACTORY_DEPLOY_BLOCK; from <= block.number; from += 100000) {
    const to = Math.min(from + 99999, block.number);
    const logs = await p.getLogs({ address: A.FACTORY, topics: [topic], fromBlock: from, toBlock: to });
    for (const l of logs) pools.push(ethers.utils.getAddress('0x' + l.data.slice(-40)));
  }
  console.log(`current-factory pools from PoolCreated logs: ${pools.length}`);
  if (pools.length === 0) { console.log('FAIL no pools found'); failures++; }
  for (const pool of pools) {
    await check(`F1 ${pool}.feeManager() == OFM`, () => c(pool, poolAbi).feeManager(BT), (v) => eqAddr(v, A.OFM));
    await check(`F1 OFM.feeManagerOverride(${pool}) == 0`, () => ofm.feeManagerOverride(pool, BT), (v) => eqAddr(v, ZERO));
  }
  await check('F1 OFM.defaultFeeManager() == NoDiscount', () => ofm.defaultFeeManager(BT), (v) => eqAddr(v, A.NODISC));
  const nd = new ethers.utils.Interface(['function computeFee(uint24) returns (uint24)']);
  await check('F1 OFM.computeFee(3000) as pool 0x2f50 == 3000', async () => nd.decodeFunctionResult('computeFee', await p.call({ to: A.OFM, from: '0x2f50d5E141A5B9F148187008DE4795A4Be407112', data: nd.encodeFunctionData('computeFee', [3000]) }, block.number))[0], (v) => v === 3000);

  // §10 actors: who controls the fee path of every current pool.
  await check('§10 OFM.owner() == Deployer EOA', () => ofm.owner(BT), (v) => eqAddr(v, A.DEPLOYER));
  await check('§10 Controller.owner() == Deployer EOA', () => c(A.CONTROLLER, ['function owner() view returns (address)']).owner(BT), (v) => eqAddr(v, A.DEPLOYER));
  await check('§10 Deployer EOA has no code', async () => (await p.getCode(A.DEPLOYER, block.number)).length, (v) => v === 2);

  // F3: all six legacy pools ask the legacy TieredDiscount directly and belong to the legacy factories.
  const legacyPools = record.legacy.flatMap((g) => g.pools.map((x) => x.address));
  await check('F3 legacy pool count == 6', async () => legacyPools.length, (v) => v === 6);
  for (const pool of legacyPools) {
    await check(`F3 ${pool}.feeManager() == TieredDiscount`, () => c(pool, poolAbi).feeManager(BT), (v) => eqAddr(v, A.TD_LEGACY));
    await check(`F3 ${pool}.factory() is a legacy factory`, () => c(pool, poolAbi).factory(BT), (v) => A.LEGACY_FACTORIES.some((f) => eqAddr(v, f)));
  }

  // F7: router wiring.
  const router = c(A.ROUTER, ['function WETH9() view returns (address)', 'function factory() view returns (address)']);
  await check('F7 SwapRouter.WETH9() == WVC', () => router.WETH9(BT), (v) => eqAddr(v, A.WVC));
  await check('F7 SwapRouter.factory() == current factory', () => router.factory(BT), (v) => eqAddr(v, A.FACTORY));

  // F10: VinuSafe.
  const safeC = c(A.SAFE, ['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)', 'function VERSION() view returns (string)', 'function nonce() view returns (uint256)']);
  await check('F10 VinuSafe.VERSION() == 1.4.1', () => safeC.VERSION(BT), (v) => v === '1.4.1');
  await check('F10 VinuSafe.getThreshold() == 2', () => safeC.getThreshold(BT), (v) => v.eq(2));
  await check('F10 VinuSafe owners == 3', () => safeC.getOwners(BT), (v) => v.length === 3);
  await check('F10 VinuSafe.nonce() (informational, >= 22)', () => safeC.nonce(BT), (v) => v.gte(22));
  await check('F10 VinuSafe singleton (slot 0)', async () => ethers.utils.getAddress('0x' + (await p.getStorageAt(A.SAFE, 0, block.number)).slice(-40)), (v) => eqAddr(v, A.SAFE_SINGLETON));

  // F8: absent infrastructure.
  for (const k of ['PERMIT2', 'CREATE2_DEPLOYER', 'MULTISEND_141', 'MULTISEND_CALLONLY_141']) {
    await check(`F8 ${k} has no code`, async () => (await p.getCode(A[k], block.number)).length, (v) => v === 2);
  }

  // F6: Payback contract and gas floor.
  await check('F6 vc_getRules: NetworkID 207, QuotaCacheAddress == Payback, MinGasPrice 40 gwei', async () => {
    const r = await p.send('vc_getRules', ['latest']);
    return { NetworkID: r.NetworkID, QuotaCacheAddress: r.Economy.QuotaCacheAddress, MinGasPrice: String(r.Economy.MinGasPrice) };
  }, (v) => Number(v.NetworkID) === 207 && eqAddr(v.QuotaCacheAddress, A.PAYBACK) && v.MinGasPrice === '40000000000');
  await check('F6 Payback.minStake() == 10 VC', () => c(A.PAYBACK, ['function minStake() view returns (uint256)']).minStake(BT), (v) => v.eq(ethers.utils.parseEther('10')));
  await check('F11 eth_gasPrice (informational, >= MinGasPrice)', async () => (await p.getGasPrice()).toString(), (v) => BigInt(v) >= 40000000000n);

  if (failures) { console.error(`FAILED: ${failures} check(s)`); process.exit(1); }
  console.log(`OK: all checks passed (${pools.length} current pools, ${legacyPools.length} legacy pools)`);
})().catch((e) => { console.error(e); process.exit(1); });
