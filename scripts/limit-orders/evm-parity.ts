// EVM gas parity between chain 207's own node and the Hardhat fork the gas report runs on.
//
//   LO_PARITY_OUT=docs/limit-orders/evm-parity.json VINUSWAP_RPC_URL=http://127.0.0.1:8547 npx hardhat run scripts/limit-orders/evm-parity.ts
//
// Block N is the latest block, or LO_FORK_BLOCK to replay a recorded one (only through an archive node: the public
// RPC keeps about 10 blocks of state, spec F13). The RPC must report chain id 207 (checked first). The output records
// N's hash, and the fork is checked against it.
// For the same transactions at the same state, it finds the exact lowest passing gas limit twice: on chain 207 with
// eth_call at block N (read-only, nothing is sent), and on a Hardhat fork of block N. The transactions are a VC ->
// USDT and a VC -> VINU router swap paid in native VC, and the creation of LimitOrderSettlement itself.
// Output: JSON with both figures and their difference, printed and, when LO_PARITY_OUT names a file, written there
// (docs/limit-orders/evm-parity.json, rendered into gas-report.md by gas-report-md.js).
import fs from 'fs'
import { ethers, network } from 'hardhat'
import { utils } from 'ethers'
import { CHAIN_ID, LIVE, RPC, forkAt, upstreamBlock } from '../../test/limit-orders/shared/fork'
import { encodePath } from '../../test/limit-orders/shared/fixture'
import { lowestBy, probe } from '../../test/limit-orders/shared/gas'

const FROM = LIVE.DEPLOYER_EOA // any account holding a little VC; eth_call needs no signature

// The exact lowest passing limit. Only a revert or out-of-gas moves the bounds: a timeout, rate limit or missing fork
// state stops the run instead of inflating the figure (probe), and the result is confirmed at both sides (lowestBy).
async function lowest(call: (gas: number) => Promise<boolean>, label: string, cap = 6_000_000): Promise<number> {
  if (!(await call(cap))) throw new Error(`${label}: fails at cap`)
  return lowestBy(call, cap, label)
}

async function main() {
  const remote = new ethers.providers.StaticJsonRpcProvider(RPC, CHAIN_ID)
  const up = await upstreamBlock(remote) // checks eth_chainId == 207 first
  const block = up.number
  const tag = utils.hexValue(block)
  const ts = up.timestamp
  const router = await ethers.getContractAt('SwapRouter', LIVE.ROUTER)
  const value = utils.parseEther('0.01')
  const cases = [
    { name: 'router exactInput VC->USDT (1 hop), native VC', path: encodePath([LIVE.WVC, LIVE.USDT], [3000]) },
    { name: 'router exactInput VC->VINU (1 hop, fee 10000), native VC', path: encodePath([LIVE.WVC, LIVE.VINU], [10000]) },
  ]
  const txs: { name: string; to?: string; data: string; value: typeof value }[] = cases.map((c) => ({
    name: c.name,
    to: LIVE.ROUTER,
    value,
    data: router.interface.encodeFunctionData('exactInput', [{ path: c.path, recipient: FROM, deadline: ts + 3600, amountIn: value, amountOutMinimum: 0 }]),
  }))
  // The settlement's own code: its creation (constructor reads the router, pauses, stores the owner; code deposit).
  const Settlement = await ethers.getContractFactory('LimitOrderSettlement')
  txs.push({
    name: 'LimitOrderSettlement creation (constructor + code deposit)',
    value: utils.parseEther('0'),
    data: Settlement.getDeployTransaction(LIVE.ROUTER, LIVE.WVC, LIVE.FACTORY, FROM).data as string,
  })
  const bal = await remote.getBalance(FROM, block)
  if (bal.lt(value.mul(2))) throw new Error(`${FROM} holds too little VC at ${block}`)

  // Chain 207's own EVM, at block N.
  const onChain: number[] = []
  for (const t of txs) {
    onChain.push(
      await lowest((gas) => probe(() => remote.send('eth_call', [{ from: FROM, to: t.to, data: t.data, value: utils.hexValue(t.value), gas: utils.hexValue(gas) }, tag])), `${t.name} on chain 207`)
    )
  }

  // Hardhat's EVM on a fork of block N. It executes in a new block N+1 (Hardhat has no hardfork history for chain
  // 207's own blocks) one second later. The pools' oracle write happens in both unless a swap already wrote an
  // observation in block N itself; `lastObservationAtN` reports that per pool.
  await forkAt(up)
  await network.provider.send('evm_setNextBlockTimestamp', [ts + 1])
  await network.provider.send('evm_mine', [])
  // State at N+1 is N's state (an empty block), so these reads describe block N.
  const lastObservationAtN: Record<string, boolean> = {}
  for (const pa of [LIVE.POOL_USDT_WVC, LIVE.POOL_VINU_WVC]) {
    const pool = await ethers.getContractAt('VinuSwapPool', pa)
    const s0 = await pool.slot0()
    const obs = await pool.observations(s0.observationIndex)
    lastObservationAtN[pa] = obs.blockTimestamp === ts
  }
  const onFork: number[] = []
  for (const t of txs) {
    onFork.push(
      await lowest((gas) => probe(() => network.provider.send('eth_call', [{ from: FROM, to: t.to, data: t.data, value: utils.hexValue(t.value), gas: utils.hexValue(gas) }, 'latest'])), `${t.name} on the fork`)
    )
  }
  const rows = txs.map((t, i) => ({ name: t.name, chain207: onChain[i], hardhatFork: onFork[i], diff: onFork[i] - onChain[i] }))
  const out = JSON.stringify({ block, hash: up.hash, timestamp: ts, lastObservationAtN, rows }, null, 2)
  console.log(out)
  if (process.env.LO_PARITY_OUT) fs.writeFileSync(process.env.LO_PARITY_OUT, out + '\n')
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
