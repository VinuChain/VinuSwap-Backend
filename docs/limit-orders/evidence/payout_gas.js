// Measures the §5.9 native-payout rule against the live WVC on chain 207, using eth_call with state overrides only.
// A Harness contract (given a VC balance by override) runs the payout: it attempts the VC call with gasleft()-RESERVE,
// copying no return data, and falls back to WVC.deposit + WVC.transfer + an event when the call fails. Every address
// is fresh, so access is cold and both WVC balances start at 0. Payees:
//   burner      a contract whose fallback loops forever (burns all forwarded gas)
//   delegated   an EOA with EIP-7702 delegated code (0xef0100 ++ burner), checking chain 207 runs the delegate
//   returnBomb  a contract that RETURNs 65,536 bytes successfully (must receive VC)
//   revertBomb  a contract that REVERTs with 65,536 bytes (must receive WVC; its payload is confirmed produced)
//   eoa         a plain EOA (must receive VC)
// Asserts the values §5.9 states and exits 1 on any difference. Errors other than a JSON-RPC execution error abort the run.
const path = require('path'); const repo = process.argv[2] || process.cwd();
const solc = require(path.join(repo, 'node_modules', 'solc'));
const { ethers } = require(path.join(repo, 'node_modules', 'ethers'));
const WVC = '0xEd8c5530a0A086a12f57275728128a60DFf04230';
const src = `
pragma solidity 0.8.26;
interface IW { function deposit() external payable; function transfer(address,uint256) external returns (bool); }
contract Burner { fallback() external payable { while (true) {} } }
contract ReturnBomb { fallback() external payable { assembly { return(0, 65536) } } }
contract RevertBomb { fallback() external payable { assembly { revert(0, 65536) } } }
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
const C = out.contracts['h.sol']; const code = (n) => '0x' + C[n].evm.deployedBytecode.object;
const p = new ethers.providers.JsonRpcProvider('https://rpc.vinuchain.org');
const iface = new ethers.utils.Interface(C.Harness.abi);
const fresh = () => ethers.Wallet.createRandom().address;
const H = fresh(), BURN = fresh(), DELEG = fresh(), RET = fresh(), REV = fresh(), EOA = fresh(), FROM = fresh();
const amount = ethers.utils.parseEther('0.03');
const ov = {
  [H]: { code: code('Harness'), balance: ethers.utils.hexValue(ethers.utils.parseEther('1')) },
  [BURN]: { code: code('Burner') }, [RET]: { code: code('ReturnBomb') }, [REV]: { code: code('RevertBomb') },
  [DELEG]: { code: '0xef0100' + BURN.slice(2).toLowerCase() },
};
let fails = 0;
const expect = (label, cond) => { if (!cond) { console.error('FAIL:', label); fails++; } };
async function run(reserve, to, gas) {
  const data = iface.encodeFunctionData('run', [reserve, 10000, to, amount]);
  try {
    const r = await p.send('eth_call', [{ from: FROM, to: H, data, gas: ethers.utils.hexValue(gas) }, 'latest', ov]);
    const [native, left] = iface.decodeFunctionResult('run', r); return { ok: true, native, left: left.toNumber() };
  } catch (e) {
    // Only a JSON-RPC error response counts as an execution result. Transport, parsing or decoding failures abort the run.
    if (!e.error || typeof e.error.code !== 'number' || typeof e.error.message !== 'string') throw e;
    let reason = null;
    if (typeof e.error.data === 'string' && e.error.data.startsWith('0x08c379a0')) {
      reason = ethers.utils.defaultAbiCoder.decode(['string'], '0x' + e.error.data.slice(10))[0];
    }
    return { ok: false, err: e.error.message, reason };
  }
}
const show = (r) => (r.ok ? `${r.native ? 'VC' : 'WVC'} gasLeftAfter=${r.left}` : `REVERT ${r.err}`);
(async () => {
  console.log('block', await p.getBlockNumber());
  for (const gas of [250000, 1000000]) {
    const r60 = await run(60000, BURN, gas), r80 = await run(80000, BURN, gas), r100 = await run(100000, BURN, gas);
    console.log(`burner gas=${gas}: reserve 60000 ${show(r60)} | 80000 ${show(r80)} | 100000 ${show(r100)}`);
    expect(`reserve 60000 reverts in execution (gas ${gas})`, !r60.ok && /execution reverted/.test(r60.err));
    expect(`reserve 80000 leaves 7826 after WVC fallback (gas ${gas})`, r80.ok && !r80.native && r80.left === 7826);
    expect(`reserve 100000 leaves 27826 after WVC fallback (gas ${gas})`, r100.ok && !r100.native && r100.left === 27826);
  }
  const d = await run(100000, DELEG, 250000); console.log('7702-delegated burner EOA, reserve 100000:', show(d));
  expect('delegated EOA runs its delegate (burns gas, gets WVC, 25226 left: 2,600 less than the plain burner)', d.ok && !d.native && d.left === 25226);
  const rb = await run(100000, RET, 250000); console.log('successful 65,536-byte return, reserve 100000:', show(rb));
  expect('return bomb receives VC', rb.ok && rb.native);
  // The same return-bomb payee at the lowest gas that passes the InsufficientPayoutGas check cannot pay for its
  // own memory expansion, so the payout falls back to WVC (binary search for that lowest passing gas).
  let lo = 100000, hi = 250000;
  // Only an InsufficientPayoutGas revert moves the lower bound; any other failure aborts the search.
  const below = (r) => !r.ok && r.reason === 'InsufficientPayoutGas';
  expect('lower search bound fails the InsufficientPayoutGas check', below(await run(100000, RET, lo)));
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1; const r = await run(100000, RET, mid);
    if (r.ok) hi = mid; else if (below(r)) lo = mid; else throw new Error(`unexpected failure at gas ${mid}: ${r.err}`);
  }
  const rbBelow = await run(100000, RET, hi - 1); console.log(`65,536-byte return at ${hi - 1}:`, show(rbBelow));
  expect('one gas below the lowest passing gas fails the InsufficientPayoutGas check', below(rbBelow));
  const rbMin = await run(100000, RET, hi); console.log(`65,536-byte return at the lowest passing gas (${hi}):`, show(rbMin));
  expect('return bomb at the lowest passing gas falls back to WVC', rbMin.ok && !rbMin.native);
  const vb = await run(100000, REV, 250000); console.log('65,536-byte revert, reserve 100000:', show(vb));
  expect('revert bomb receives WVC', vb.ok && !vb.native);
  // At harness gas 250,000 the payee is forwarded gasleft() − 100,000, which is over 100,000 gas (the intrinsic cost
  // and the harness's own work take well under 50,000). Show that the payee produces its full 65,536-byte revert
  // payload with far less: a direct call at 60,000 total, about 39,000 after the 21,000 intrinsic. So the WVC outcome
  // above comes from the large-revert path, not from running out of gas.
  let revLen = -1;
  try { await p.send('eth_call', [{ from: FROM, to: REV, data: '0x', gas: ethers.utils.hexValue(60000) }, 'latest', ov]); }
  catch (err) {
    if (!err.error || typeof err.error.code !== 'number') throw err;
    if (typeof err.error.data === 'string') revLen = (err.error.data.length - 2) / 2;
  }
  console.log('revert bomb called directly with gas 60000: revert data bytes =', revLen);
  expect('revert bomb produces its full 65,536-byte payload within the gas the fixture forwards', revLen === 65536);
  const e = await run(100000, EOA, 250000); console.log('plain EOA, reserve 100000:', show(e));
  expect('plain EOA receives VC', e.ok && e.native);
  if (fails) process.exit(1); console.log('OK: all §5.9 payout values as stated');
})();
