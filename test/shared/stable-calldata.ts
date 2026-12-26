// Calldata inputs that keep hardhat-gas-reporter's figures the same from run to run (#126). Calldata costs 4 gas per
// zero byte and 16 per nonzero byte, so a value whose bytes change between runs moves the figures in 12-gas steps.
// Hardhat's chain starts at the real time, so any value taken from the chain clock is different in every run.

// A fixed deadline, 2106-02-07 (the largest uint32), far past any time a test moves the chain to. For deadlines that
// only have to be valid; a test about expiry keeps a deadline relative to the chain clock.
export const FAR_DEADLINE = 2 ** 32 - 1

// For values that must stay relative to the chain clock (lock times, order expiries): rounds `t` up so that none of its
// low three bytes is zero, by setting each one's lowest bit. Its value then still follows the clock, but it always has
// the same number of zero bytes and so the same calldata gas. The next byte up is nonzero for any time after 1970-07 and
// before 2106. Adds at most 0x010101 s (18 h 16 min 33 s), so only use it where a test leaves that much room.
export function noZeroBytes(t: number): number {
  let out = t
  for (const bit of [2 ** 0, 2 ** 8, 2 ** 16]) {
    if (Math.floor(out / bit) % 2 === 0) out += bit
  }
  return out
}

// Whether none of the low three bytes of `t` is zero. Not the same as noZeroBytes(t) === t, which also needs each
// byte's lowest bit set.
export function hasNoZeroBytes(t: number): boolean {
  return [2 ** 0, 2 ** 8, 2 ** 16].every((unit) => Math.floor(t / unit) % 256 !== 0)
}
