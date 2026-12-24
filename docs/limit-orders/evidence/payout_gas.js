// Measures the §5.9 native-payout rule against the live WVC on chain 207, using eth_call with state overrides only.
// A Harness contract (given a VC balance by override) runs the payout: it attempts the VC call with gasleft()-RESERVE,
// copying no return data, and falls back to WVC.deposit + WVC.transfer + an event when the call fails. The payees are a
// gas burner (an infinite loop) and a plain EOA. Every address is fresh, so access is cold and both WVC balances start at 0.
// Prints the gas left after the fallback for each reserve. Exits 1 if any assertion fails.
const path = require('path'); const repo = process.argv[2] || process.cwd();
const solc = require(path.join(repo, 'node_modules', 'solc'));
const { ethers } = require(path.join(repo, 'node_modules', 'ethers'));
const WVC = '0xEd8c5530a0A086a12f57275728128a60DFf04230';
const src = `
pragma solidity 0.8.26;
interface IW { function deposit() external payable; function transfer(address,uint256) external returns (bool); }
contract Burner { fallback() external payable { while (true) {} } }
contract Harness {
  event NativePayoutWrapped(address indexed to, uint256 amount);
  function run(uint256 reserve, uint256 minCall, address to, uint256 amount) external returns (bool native, uint256 leftAfter) {
    require(gasleft() >= reserve + minCall, "InsufficientPayoutGas");
    uint256 g = gasleft() - reserve;
    bool ok;
    assembly { ok := call(g, to, amount, 0, 0, 0, 0) }
    if (!ok) {
      IW(${WVC}).deposit{value: amount}();
      require(IW(${WVC}).transfer(to, amount));
      emit NativePayoutWrapped(to, amount);
    }
    return (ok, gasleft());
  }
}`;
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'h.sol': { content: src } },
  settings: { evmVersion: 'shanghai', optimizer: { enabled: true, runs: 200 }, outputSelection: { '*': { '*': ['abi', 'evm.deployedBytecode.object'] } } } })));
if ((out.errors || []).some(e => e.severity === 'error')) { console.error(out.errors); process.exit(1); }
const H = out.contracts['h.sol'].Harness, B = out.contracts['h.sol'].Burner;
const p = new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const iface = new ethers.utils.Interface(H.abi);
const HADDR = ethers.Wallet.createRandom().address, BADDR = ethers.Wallet.createRandom().address, EOA = ethers.Wallet.createRandom().address;
const amount = ethers.utils.parseEther('0.03');
let fails = 0;
async function run(reserve, to, gas) {
  const data = iface.encodeFunctionData('run', [reserve, 10000, to, amount]);
  const ov = { [HADDR]: { code: '0x' + H.evm.deployedBytecode.object, balance: ethers.utils.hexValue(ethers.utils.parseEther('1')) },
               [BADDR]: { code: '0x' + B.evm.deployedBytecode.object } };
  try {
    const r = await p.send('eth_call', [{ from: EOA, to: HADDR, data, gas: ethers.utils.hexValue(gas) }, 'latest', ov]);
    const [native, left] = iface.decodeFunctionResult('run', r); return { ok: true, native, left: left.toNumber() };
  } catch (e) { return { ok: false, err: (e.error && e.error.message) || e.message }; }
}
(async () => {
  console.log('block', await p.getBlockNumber());
  for (const gas of [250000, 1000000]) for (const reserve of [60000, 80000, 100000]) {
    const r = await run(reserve, BADDR, gas);
    console.log(`burner gas=${gas} reserve=${reserve}:`, r.ok ? `wrapped=${!r.native} gasLeftAfterFallback=${r.left}` : `REVERT ${r.err}`);
    if (reserve >= 100000 && !(r.ok && !r.native && r.left > 0)) { console.error('FAIL: reserve', reserve, 'must survive a burner'); fails++; }
  }
  const e = await run(100000, EOA, 250000);
  console.log('EOA payee reserve=100000:', e.ok ? `native=${e.native} gasLeft=${e.left}` : `REVERT ${e.err}`);
  if (!(e.ok && e.native)) { console.error('FAIL: EOA must receive VC natively'); fails++; }
  if (fails) process.exit(1); console.log('OK');
})();
