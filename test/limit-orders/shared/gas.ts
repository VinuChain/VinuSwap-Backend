// Gas measurement helpers for the limit-order suite and gas report (spec §5.9, §8.1).
import { ethers, network } from 'hardhat'
import { BigNumber, utils } from 'ethers'

export interface Tx {
  from: string
  to: string
  data: string
  value?: BigNumber
}

const hexValue = (tx: Tx) => (tx.value ? utils.hexValue(tx.value) : undefined)

// eth_call against the pending block, so the simulated block context (timestamp, and with it any pool oracle write)
// is the one the next mined transaction gets.
export async function callOk(tx: Tx, gas: number): Promise<boolean> {
  try {
    await network.provider.send('eth_call', [{ ...tx, gas: utils.hexValue(gas), value: hexValue(tx) }, 'pending'])
    return true
  } catch {
    return false
  }
}

export async function revertData(tx: Tx, gas: number): Promise<string> {
  try {
    await network.provider.send('eth_call', [{ ...tx, gas: utils.hexValue(gas), value: hexValue(tx) }, 'pending'])
    return '0x'
  } catch (e: any) {
    const data = e?.data?.data ?? e?.data ?? e?.error?.data
    return typeof data === 'string' ? data : JSON.stringify(e).match(/0x[0-9a-f]{8,}/)?.[0] ?? '?'
  }
}

// The exact lowest gas limit at which `tx` succeeds, by binary search with eth_call. This is what
// eth_estimateGas is meant to return; Hardhat's estimate is a passing limit, not always the lowest. The search
// stays below `cap` because a gas-burning payee consumes whatever it is forwarded.
export async function lowestPassingGas(tx: Tx, cap = 2_000_000): Promise<number> {
  if (!(await callOk(tx, cap))) throw new Error(`transaction fails even at ${cap} gas: ${await revertData(tx, cap)}`)
  let lo = 21_000
  let hi = cap
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (await callOk(tx, mid)) hi = mid
    else lo = mid
  }
  return hi
}

// Sends `tx` from an unlocked or impersonated account with an exact gas limit. Returns the hash and status; a
// reverted transaction is still mined.
export async function sendExact(tx: Tx, gas: number): Promise<{ hash: string; status: number }> {
  const hash = await network.provider
    .send('eth_sendTransaction', [{ ...tx, gas: utils.hexValue(gas), value: hexValue(tx) }])
    .catch((e: any) => {
      if (e?.data?.txHash) return e.data.txHash
      if (e?.transactionHash) return e.transactionHash
      throw e
    })
  const r = await ethers.provider.getTransactionReceipt(hash)
  return { hash, status: r.status! }
}

export async function structLogs(hash: string): Promise<any[]> {
  const t = await network.provider.send('debug_traceTransaction', [hash, { disableStorage: true, disableMemory: true, disableStack: false }])
  return t.structLogs
}

// Gas left in the frame at `depth` when it returns (RETURN or STOP), from the trace.
export async function frameSpare(hash: string, depth: number): Promise<number> {
  const logs = await structLogs(hash)
  const end = [...logs].reverse().find((l) => l.depth === depth && (l.op === 'RETURN' || l.op === 'STOP'))
  if (!end) throw new Error(`no return at depth ${depth}`)
  return end.gas - end.gasCost
}

// Executed gas x (spec §8.1): the gas limit minus the gas left when execution ends, before any EVM refund or
// penalty. The trace starts after the intrinsic charge, so x = limit - (gas left after the last step).
export async function executedGas(hash: string): Promise<number> {
  const tx = await ethers.provider.getTransaction(hash)
  const logs = await structLogs(hash)
  const last = logs[logs.length - 1]
  return tx.gasLimit.toNumber() - (last.gas - last.gasCost)
}

// Charged gas before EVM refunds on chain 207 (spec §8.1): x + floor((L - x) / 10).
export function charged(x: number, limit: number): number {
  return x + Math.floor((limit - x) / 10)
}

// The keeper's limit (spec §8.1): L = min(ceil(1.25 * est), 1,000,000).
export function keeperLimit(est: number): number {
  return Math.min(Math.ceil(est * 1.25), 1_000_000)
}
