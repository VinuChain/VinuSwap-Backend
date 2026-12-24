// Read-only chain-207 evidence for the L-SPEC limit-order spec (eth_call / eth_getCode / vc_ reads only).
const path = require('path');
const repo = process.argv[2] || process.cwd();
const { ethers } = require(path.join(repo, 'node_modules', 'ethers'));
const p = new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const A = {
  OFM: '0xA15770c5692646667c195446996e1fE9D210374c',
  NODISC: '0xb96178F0517A4E2268B85a76ccFeA7E8382Ca1be',
  TD_LEGACY: '0x58818859dD0179498c530f549270F40fEB48579E',
  CONTROLLER: '0x47fF80713b1d66DdA47237AB374F3080E2075528',
  FACTORY: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
  ROUTER: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
  QUOTER: '0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C',
  WVC: '0xEd8c5530a0A086a12f57275728128a60DFf04230',
  SAFE: '0xA529d46D97C9be7b93F44A9A0Ca4672C4591B93a',
  POOL_USDT_WVC: '0x2f50d5E141A5B9F148187008DE4795A4Be407112',
  POOL_VINU_WVC: '0x5174703D6Ae67c044459bC41E55019A03b52B9cC',
  LEGACY_POOL_USDT_WVC: '0xa97FA6E9A764306107F2103a2024Cfe660c5dA33',
  LEGACY_POOL_VINU_USDT: '0x3424b0dd7715C8db92414DB0c5A9E5FA0D51cCb5',
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  CREATE2_DEPLOYER: '0x4e59b44847b379578588920cA78FbF26c0B4956C',
  DEPLOYER: '0x12BD0b15D5010De455DCe7944265Fe1D35a84023',
};
const c = (addr, abi) => new ethers.Contract(addr, abi, p);
let failures = 0;
async function safe(label, f) { try { const v = await f(); console.log(label, '=', typeof v === 'object' ? JSON.stringify(v) : String(v)); return v; } catch (e) { failures++; console.log(label, '= ERROR', (e.reason || e.message).slice(0, 160)); } }
(async () => {
  const net = await p.getNetwork();
  const block = await p.getBlock('latest');
  console.log('chainId =', net.chainId, '| block =', block.number, '| timestamp =', block.timestamp, new Date(block.timestamp * 1000).toISOString(), '| baseFee =', block.baseFeePerGas && block.baseFeePerGas.toString());
  const BT = { blockTag: block.number };
  const pool = ['function feeManager() view returns (address)', 'function fee() view returns (uint24)', 'function factory() view returns (address)'];
  for (const k of ['POOL_USDT_WVC', 'POOL_VINU_WVC', 'LEGACY_POOL_USDT_WVC', 'LEGACY_POOL_VINU_USDT']) {
    await safe(`${k}.feeManager()`, () => c(A[k], pool).feeManager(BT));
    await safe(`${k}.factory()`, () => c(A[k], pool).factory(BT));
  }
  const ofm = c(A.OFM, ['function defaultFeeManager() view returns (address)', 'function feeManagerOverride(address) view returns (address)', 'function owner() view returns (address)']);
  await safe('OFM.defaultFeeManager()', () => ofm.defaultFeeManager(BT));
  await safe('OFM.feeManagerOverride(USDT/WVC)', () => ofm.feeManagerOverride(A.POOL_USDT_WVC, BT));
  await safe('OFM.feeManagerOverride(VINU/WVC)', () => ofm.feeManagerOverride(A.POOL_VINU_WVC, BT));
  await safe('OFM.owner()', () => ofm.owner(BT));
  await safe('Controller.owner()', () => c(A.CONTROLLER, ['function owner() view returns (address)']).owner(BT));
  const td = c(A.TD_LEGACY, ['function token() view returns (address)', 'function thresholds(uint256) view returns (uint256)', 'function discounts(uint256) view returns (uint16)', 'function computeFeeFor(uint24,address) view returns (uint24)', 'function owner() view returns (address)']);
  await safe('TieredDiscount(legacy).token()', () => td.token(BT));
  await safe('TieredDiscount(legacy).thresholds(0)', () => td.thresholds(0, BT));
  await safe('TieredDiscount(legacy).discounts(0)', () => td.discounts(0, BT));
  await safe('TieredDiscount(legacy).computeFeeFor(2500, DEPLOYER)', () => td.computeFeeFor(2500, A.DEPLOYER, BT));
  // NoDiscount computeFee from two different callers: identical result proves caller-independence
  const nd = c(A.NODISC, ['function computeFee(uint24) view returns (uint24)']);
  await safe('NoDiscount.computeFee(3000) from 0x..01', () => p.call({ to: A.NODISC, from: '0x0000000000000000000000000000000000000001', data: nd.interface.encodeFunctionData('computeFee', [3000]) }, block.number));
  await safe('OFM.computeFee(3000) as pool USDT/WVC', () => p.call({ to: A.OFM, from: A.POOL_USDT_WVC, data: nd.interface.encodeFunctionData('computeFee', [3000]) }, block.number));
  const router = c(A.ROUTER, ['function WETH9() view returns (address)', 'function factory() view returns (address)']);
  await safe('SwapRouter.WETH9()', () => router.WETH9(BT));
  await safe('SwapRouter.factory()', () => router.factory(BT));
  const safeC = c(A.SAFE, ['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)', 'function VERSION() view returns (string)', 'function nonce() view returns (uint256)']);
  await safe('VinuSafe.VERSION()', () => safeC.VERSION(BT));
  await safe('VinuSafe.getThreshold()', () => safeC.getThreshold(BT));
  await safe('VinuSafe.getOwners()', () => safeC.getOwners(BT));
  await safe('VinuSafe.nonce()', () => safeC.nonce(BT));
  for (const k of ['PERMIT2', 'CREATE2_DEPLOYER', 'SAFE', 'DEPLOYER']) await safe(`codeSize(${k})`, async () => (await p.getCode(A[k], block.number)).length / 2 - 1);
  const rules = await safe('vc_getRules(latest).Economy (keys)', async () => { const r = await p.send('vc_getRules', ['latest']); return { NetworkID: r.NetworkID, QuotaCacheAddress: r.Economy.QuotaCacheAddress, EconomyKeys: Object.keys(r.Economy) }; });
  const quotaAddr = rules && rules.QuotaCacheAddress;
  if (quotaAddr) {
    const q = c(quotaAddr, ['function minStake() view returns (uint256)', 'function totalStake() view returns (uint256)', 'function getStake(address) view returns (uint256)']);
    await safe('Quota.minStake()', () => q.minStake(BT));
    await safe('Quota.totalStake()', () => q.totalStake(BT));
  }
  await safe('vc_getPaybackBalance(DEPLOYER)', () => p.send('vc_getPaybackBalance', [A.DEPLOYER, 'latest']));
  await safe('eth_gasPrice', async () => (await p.getGasPrice()).toString());
  if (failures) { console.error(`FAILED: ${failures} read(s) errored`); process.exit(1); }
  console.log('OK: all reads succeeded');
})().catch((e) => { console.error(e); process.exit(1); });
