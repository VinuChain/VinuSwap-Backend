// Parks a deployer on a nonce whose next two CREATE addresses sort one way as checksummed (mixed-case) strings and the
// other way as numbers, so a test that deploys two tokens there exercises the token0/token1 sort on every run instead
// of depending on how many transactions earlier tests sent (#141). Used by test/pool.spec.ts, test/sdk.spec.ts and
// test/scripts.spec.ts.
//
// The target is computed from the sender address and starting nonce: a CREATE address depends only on the sender and
// its nonce, so the search needs no transactions or mined blocks and can look far ahead. Then exactly (target - start)
// self-transfers move the deployer there. Whenever the earlier loops succeeded, that is the same nonce and the same
// number of transfers as they reached, sending one transfer per nonce that did not qualify, so every later nonce and
// the gas figures (#126) stay the same.
//
// Measured for Hardhat account 0 (0xf39F…2266) over starting nonces 0-59,999: about 1 pair in 27 qualifies, and no
// start needed more than 196 transfers. Searching all 100,001 candidates takes a few seconds.
import { expect } from 'chai'
import { utils } from 'ethers'
import type { Signer } from 'ethers'

// Whether checksummed string order and numeric order disagree for two addresses.
export const orderDisagrees = (a: string, b: string): boolean => (a > b) !== (BigInt(a) > BigInt(b))

export const MAX_PARK_STEPS = 100_000

// The first nonce n >= start where the CREATE addresses of n and n + 1 disagree in order. Throws if none is within
// maxSteps of start.
export function disagreeingNonce(from: string, start: number, maxSteps = MAX_PARK_STEPS): number {
  const addressAt = (nonce: number) => utils.getContractAddress({ from, nonce })
  let here = addressAt(start)
  for (let target = start; target - start <= maxSteps; target++) {
    const next = addressAt(target + 1)
    if (orderDisagrees(here, next)) return target
    here = next
  }
  throw new Error(`no nonce within ${maxSteps} of ${start} where checksummed and numeric address order disagree`)
}

// Sends self-transfers until the signer's nonce is disagreeingNonce(its address, its nonce), and returns that nonce.
export async function parkOnDisagreeingPair(signer: Signer): Promise<number> {
  const from = await signer.getAddress()
  const start = await signer.getTransactionCount()
  const target = disagreeingNonce(from, start)
  for (let n = start; n < target; n++) await signer.sendTransaction({ to: from })
  expect(await signer.getTransactionCount(), 'deployer parked on the qualifying nonce').to.equal(target)
  return target
}
