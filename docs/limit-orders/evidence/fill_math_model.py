# Property test of the L-SPEC fill arithmetic (spec section "fill"): requiredOut rounds up, fee pro rata rounds
# down with the remainder on the final fill, partial-fill legality (minFillIn, no dust remainder), and that an open
# remainder never drops below minFillIn (so the final remainder needs no exception).
import random
U128 = 2**128 - 1
def ceil_div(a, b): return -(-a // b)
def legal(amountIn, filled, minFillIn, fillIn):
    rem = amountIn - filled
    if fillIn == 0 or fillIn > rem: return False
    if minFillIn == 0: return fillIn == rem                       # all-or-nothing
    if fillIn < minFillIn: return False                            # chunk too small (no exception needed: see below)
    after = rem - fillIn
    return after == 0 or after >= minFillIn                        # never leave dust below minFillIn
def run(trials=200000, seed=207):
    rnd = random.Random(seed); fills_total = 0
    for _ in range(trials):
        amountIn = rnd.choice([rnd.randint(1, 10**6), rnd.randint(1, U128)])
        minOut = rnd.choice([rnd.randint(1, 10**6), rnd.randint(1, U128)])
        fee = rnd.choice([0, rnd.randint(1, 10**4), rnd.randint(1, U128)])
        minFill = rnd.choice([0, rnd.randint(1, amountIn)])
        filled = paid = outSum = 0; n = 0
        assert minOut * amountIn < 2**256          # uint128*uint128 never overflows uint256
        while filled < amountIn:
            rem = amountIn - filled
            assert minFill == 0 or rem >= minFill, "open remainder never drops below minFillIn"
            # random legal fillIn: try a few candidates, fall back to the whole remainder
            cands = [rem] + [rnd.randint(1, rem) for _ in range(3)]
            fillIn = next((c for c in cands[1:] if legal(amountIn, filled, minFill, c)), rem)
            assert legal(amountIn, filled, minFill, fillIn)
            req = ceil_div(minOut * fillIn, amountIn)
            f = (fee - paid) if fillIn == rem else (fee * fillIn) // amountIn
            # per-fill price never worse than the limit: req/fillIn >= minOut/amountIn
            assert req * amountIn >= minOut * fillIn
            assert 0 <= f and paid + f <= fee
            filled += fillIn; paid += f; outSum += req; n += 1
        assert paid == fee, "fees must sum exactly to keeperFee"
        assert minOut <= outSum <= minOut + n - 1, "sum of minimums within rounding of minAmountOut"
        fills_total += n
    # explicit illegal cases
    assert not legal(100, 0, 0, 50)             # all-or-nothing forbids partial
    assert not legal(100, 0, 30, 20)            # below minFillIn
    assert not legal(100, 0, 30, 80)            # leaves dust 20 < 30
    assert legal(100, 70, 30, 30)               # final remainder equal to minFillIn
    assert not legal(100, 0, 30, 0) and not legal(100, 0, 30, 101)
    print(f"OK: {trials} random orders, {fills_total} fills; all properties held")
run()
