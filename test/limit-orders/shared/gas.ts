// Gas measurement helpers for the limit-order suite and gas report (spec §5.9, §8.1).
// The search below cannot be a fixed limit: §8.1 defines est as the exact lowest gas limit at which the call passes, and
// PAYOUT_SLACK = min(est - x), FILL_GAS, the payout-gas boundary tests and the EVM parity check are all measured from
// est. A fixed limit with a margin shows only that a call passes there, not where it stops passing.
import { ethers, network } from 'hardhat'
import { BigNumber, utils } from 'ethers'

export interface Tx {
  from: string
  to: string
  data: string
  value?: BigNumber
  gasPrice?: string // a hex quantity
}

const hexValue = (tx: Tx) => (tx.value ? utils.hexValue(tx.value) : undefined)

// An eth_call that failed because the call itself failed at that gas limit: it reverted or ran out of gas. The
// in-process Hardhat network throws a SolidityError with no `code` for a revert and a -32000 "Transaction ran out of
// gas" for exhaustion; a geth-style node answers -32000 or 3 with an execution message. Anything else (a Hardhat or
// ethers transport error, the fork proxy's -32603 "upstream ..." error, missing fork state) decides nothing about the
// gas limit, so a gas search must stop rather than count it as a failure.
// A node's coded answer (-32000 or 3) counts only with an execution message; the in-process network's VM wording
// counts only on an error with no code (a SolidityError), so a gateway's coded "revert: ..." never moves a bound.
const NODE_EXECUTION = /^(execution reverted|out of gas|gas required exceeds allowance|intrinsic gas too low|contract creation code storage out of gas|invalid opcode|stack (underflow|overflow)|Transaction ran out of gas)/i
const LOCAL_VM = /^(VM Exception while processing transaction|Transaction reverted|reverted\b|revert\b|invalid opcode)/i
function isExecutionFailure(e: any): boolean {
  // ethers v5's fetchJson wraps a node's JSON-RPC error answer as SERVER_ERROR "processing response error" with the
  // answer in `error`; a transport failure (an HTTP status, a timeout) carries no such numeric answer.
  if (e?.code === 'SERVER_ERROR' && typeof e?.error?.code === 'number') e = e.error
  if (!e || e._isHardhatError === true || typeof e.code === 'string') return false
  const msg = String(e.message ?? '')
  if (e.code === undefined) return LOCAL_VM.test(msg)
  return (e.code === -32000 || e.code === 3) && NODE_EXECUTION.test(msg)
}

// One gas-search probe: true if `send` returns byte data, false if the call failed at this limit, and it throws on
// anything inconclusive (a transport failure or a malformed result).
export async function probe(send: () => Promise<unknown>): Promise<boolean> {
  let ret: unknown
  try {
    ret = await send()
  } catch (e: any) {
    if (isExecutionFailure(e)) return false
    throw new Error(`gas search stopped: an eth_call failed for a reason other than gas (${String(e?.code ?? 'error')}): ${String(e?.message ?? e).slice(0, 160)}`)
  }
  if (typeof ret !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(ret)) throw new Error(`gas search stopped: malformed eth_call result ${JSON.stringify(ret)?.slice(0, 80)}`)
  return true
}

// The exact lowest passing limit by binary search over `ok`, then confirmed: it passes again and one gas less fails.
export async function lowestBy(ok: (gas: number) => Promise<boolean>, cap: number, label = 'transaction'): Promise<number> {
  let lo = 21_000
  let hi = cap
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (await ok(mid)) hi = mid
    else lo = mid
  }
  if (!(await ok(hi)) || (await ok(hi - 1))) throw new Error(`${label}: the lowest passing limit ${hi} did not reproduce (passes at ${hi}, fails at ${hi - 1})`)
  return hi
}

// eth_call against the pending block, so the simulated block context (timestamp, and with it any pool oracle write)
// is the one the next mined transaction gets.
async function callOk(tx: Tx, gas: number): Promise<boolean> {
  return probe(() => network.provider.send('eth_call', [{ ...tx, gas: utils.hexValue(gas), value: hexValue(tx) }, 'pending']))
}

async function revertData(tx: Tx, gas: number): Promise<string> {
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
// Only a revert or out-of-gas moves the bounds (probe); the result is confirmed at both sides (lowestBy).
export async function lowestPassingGas(tx: Tx, cap = 2_000_000): Promise<number> {
  if (!(await callOk(tx, cap))) throw new Error(`transaction fails even at ${cap} gas: ${await revertData(tx, cap)}`)
  return lowestBy((gas) => callOk(tx, gas), cap)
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

// The revert data of a mined, reverted transaction, from its trace ('0x' when it succeeded).
export async function minedRevertData(hash: string): Promise<string> {
  const t = await network.provider.send('debug_traceTransaction', [hash, { disableStorage: true, disableMemory: true, disableStack: true }])
  if (!t.failed) return '0x'
  const v: string = t.returnValue ?? ''
  return v.startsWith('0x') ? v : '0x' + v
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
