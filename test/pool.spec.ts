import { BigNumber } from "ethers"

import chai from "chai"
import chaiAsPromised from "chai-as-promised"

import hre from 'hardhat'

import { ethers } from "hardhat"
import type { BigNumberish, Contract, ContractFactory } from "ethers"
import { time } from "@nomicfoundation/hardhat-network-helpers"

import { readSourcePoolInitCodeHash } from '../scripts/main_scripts/preflight'
import { encodePriceSqrt, MaxUint128 } from './core/shared/utilities'
import getPermitNFTSignature from './periphery/shared/getPermitNFTSignature'

chai.use(chaiAsPromised)
const expect = chai.expect

let deployer: any

let controllerBlueprint : ContractFactory
let tieredDiscountBlueprint : ContractFactory
let overridableFeeManagerBlueprint : ContractFactory
let noDiscountBlueprint : ContractFactory
let halfDiscountBlueprint : ContractFactory
let fixedFeeBlueprint : ContractFactory
let factoryBlueprint : ContractFactory
let poolContractBlueprint: ContractFactory
let routerBlueprint : ContractFactory
let nftDescriptorLibraryContract : any
let positionDescriptorBlueprint : ContractFactory
let positionManagerBlueprint : ContractFactory

let erc20Blueprint : ContractFactory
let noDiscountContract : any
let factoryContract : any
let poolContract: any
let routerContract : any
let positionManagerContract : any

let mnemonicCounter = 1

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

const MONE = BigNumber.from('1000000000000000000') //10**18
const FEE = 25
const TICK_SPACING = 2
const PRICE_2 = encodePriceSqrt(2, 1)


let TOKEN_0 : string
let TOKEN_1 : string
let WETH : string

let token0Contract : any
let token1Contract : any

const checkQuery = async (methodName : string, params : Array<any>, expected : Array<any>, referenceContract : Contract) => {
    const serialize = x => Array.isArray(x) ? x.map(serialize) : String(x)

    let parsedExpected = serialize(expected)
    if (parsedExpected.length == 1) {
        parsedExpected = parsedExpected[0]
    }

    expect(await referenceContract[methodName](...params)).to.be.deep.equal(parsedExpected)
}

const nextUser = async () => {
    const allUsers = await ethers.getSigners()
    if (mnemonicCounter < allUsers.length) {
        return allUsers[mnemonicCounter++]
    }

    const user = ethers.Wallet.createRandom().connect(ethers.provider)
    mnemonicCounter++
    await deployer.sendTransaction({
        to: user.address,
        value: ethers.utils.parseEther('10')
    })
    return user
}

const newUsers = async (...tokenInfos : Array<Array<[string, BigNumberish]>>) => {
    const users : Array<any> = []
    for (const tokenInfo of tokenInfos) {
        const user = await nextUser()

        for (const [token, amount] of tokenInfo) {
            const tokenContract = token == TOKEN_0 ? token0Contract : token1Contract
            await tokenContract.connect(user).mint(amount)
        }

        users.push(user)
    }

    return users
}

const farDeadline = async () => await time.latest() + 1000000

const createPool = async (feeManager : string, fee = FEE, tickSpacing = TICK_SPACING) : Promise<any> => {
    const tx = await factoryContract.createPool(TOKEN_0, TOKEN_1, fee, tickSpacing, feeManager)
    return poolContractBlueprint.attach((await tx.wait()).events[0].args.pool)
}

// Deploys the router and position manager for the current factory
const deployPeriphery = async () => {
    routerContract = await routerBlueprint.deploy(factoryContract.address, WETH)

    const positionDescriptorContract = await positionDescriptorBlueprint.deploy(
        WETH,
        hre.ethers.utils.formatBytes32String('VinuSwap Position')
    )

    positionManagerContract = await positionManagerBlueprint.deploy(
        factoryContract.address,
        WETH,
        positionDescriptorContract.address
    )
}

const approvePositionManager = async (amount0 : BigNumberish, amount1 : BigNumberish) => {
    await token0Contract.connect(deployer).approve(positionManagerContract.address, amount0)
    await token1Contract.connect(deployer).approve(positionManagerContract.address, amount1)
}

// Mints a full-range position owned by the deployer
const mintFullRange = async (amount0Desired : BigNumberish, amount1Desired : BigNumberish, fee = FEE) => {
    await approvePositionManager(amount0Desired, amount1Desired)
    await positionManagerContract.connect(deployer).mint({
        token0 : TOKEN_0,
        token1 : TOKEN_1,
        fee,
        tickLower : -887272,
        tickUpper : 887272,
        amount0Desired,
        amount1Desired,
        amount0Min : 0,
        amount1Min : 0,
        recipient : deployer.address,
        deadline : await farDeadline()
    })
}

const decreaseLiquidity = async (liquidity : BigNumberish) =>
    positionManagerContract.connect(deployer).decreaseLiquidity({
        tokenId : 1,
        liquidity,
        amount0Min : 0,
        amount1Min : 0,
        deadline : await farDeadline()
    })

const collect = async (amount0Max : BigNumberish, amount1Max : BigNumberish) =>
    positionManagerContract.connect(deployer).collect({
        tokenId : 1,
        recipient : deployer.address,
        amount0Max,
        amount1Max
    })

// Approves the router for `amountIn` of token0 and returns the swap, not yet sent
const prepareSwap = async (user : any, amountIn : BigNumberish, amountOutMinimum : BigNumberish = 0, fee = FEE) => {
    await token0Contract.connect(user).approve(routerContract.address, amountIn)

    const swapParams = {
        tokenIn : TOKEN_0,
        tokenOut : TOKEN_1,
        fee,
        recipient : user.address,
        deadline : await farDeadline(),
        amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96 : 0
    }
    return () => routerContract.connect(user).exactInputSingle(swapParams)
}


describe('test VinuSwapPool', function () {
    this.timeout(120000)

    before(async function() {
        this.timeout(0)

        const [a] = await ethers.getSigners()
        deployer = a

        erc20Blueprint = await hre.ethers.getContractFactory('MockERC20')

        // Park the deployer on a nonce whose next two CREATE addresses sort differently as checksummed strings
        // than numerically (as test/scripts.spec.ts does), so the token sort below is exercised on every run
        // instead of depending on how many contracts earlier files in this Mocha run deployed.
        const orderDisagrees = (x: string, y: string) => (x > y) !== (BigInt(x) > BigInt(y))
        for (let i = 0; ; i++) {
            const nonce = await deployer.getTransactionCount()
            const [x, y] = [nonce, nonce + 1].map((n) => ethers.utils.getContractAddress({ from: deployer.address, nonce: n }))
            if (orderDisagrees(x, y)) break
            if (i === 1000) throw new Error('no nonce within 1000 where checksummed and numeric address order disagree')
            await deployer.sendTransaction({ to: deployer.address })
        }

        token0Contract = await erc20Blueprint.deploy()
        token1Contract = await erc20Blueprint.deploy()

        // token1Contract.address is always greater than token0Contract.address. Compare as numbers: checksummed
        // addresses are mixed-case, so string order differs from the pool's order for some deploy nonces.
        if (BigInt(token0Contract.address) > BigInt(token1Contract.address)) {
            [token0Contract, token1Contract] = [token1Contract, token0Contract]
        }
        if (!orderDisagrees(token0Contract.address, token1Contract.address)) throw new Error('token pair does not exercise the sort')

        TOKEN_0 = token0Contract.address
        TOKEN_1 = token1Contract.address

        const weth9Blueprint = await hre.ethers.getContractFactory('WETH9')
        const weth9Contract = await weth9Blueprint.deploy()
        WETH = weth9Contract.address

        await token0Contract.connect(deployer).mint(MONE.mul(MONE))
        await token1Contract.connect(deployer).mint(MONE.mul(MONE))

        controllerBlueprint = await hre.ethers.getContractFactory('Controller')

        tieredDiscountBlueprint = await hre.ethers.getContractFactory('TieredDiscount')
        overridableFeeManagerBlueprint = await hre.ethers.getContractFactory('OverridableFeeManager')
        noDiscountBlueprint = await hre.ethers.getContractFactory('NoDiscount')
        halfDiscountBlueprint = await hre.ethers.getContractFactory('HalfDiscount')
        fixedFeeBlueprint = await hre.ethers.getContractFactory('FixedFee')

        factoryBlueprint = await hre.ethers.getContractFactory('VinuSwapFactory')

        poolContractBlueprint = await hre.ethers.getContractFactory('VinuSwapPool')

        routerBlueprint = await hre.ethers.getContractFactory('SwapRouter')

        const nftDescriptorLibraryBlueprint = await hre.ethers.getContractFactory('NFTDescriptor')
        nftDescriptorLibraryContract = await nftDescriptorLibraryBlueprint.deploy()

        positionDescriptorBlueprint = await hre.ethers.getContractFactory('NonfungibleTokenPositionDescriptor', {
            libraries: {
                NFTDescriptor: nftDescriptorLibraryContract.address
            }
        })

        positionManagerBlueprint = await hre.ethers.getContractFactory('NonfungiblePositionManager')
    })

    describe('contract deployment', function () {
        // The periphery hardcodes the pool CREATE2 init-code hash
        // (POOL_INIT_CODE_HASH in contracts/periphery/libraries/PoolAddress.sol).
        // Every router / NFPM / quoter callback authorization derives a pool
        // address from it, so it MUST equal the hash of the actual pool creation
        // code the factory deploys. PoolInitHelper recomputes that hash on-chain
        // from VinuSwapPool's creation code under the factory's compiler settings
        // (runs: 1, hardhat.config.ts). These tests lock the periphery constant to
        // the recomputed hash so any optimizer / solc drift fails loudly instead of
        // silently shipping a periphery that computes wrong (non-contract) pool
        // addresses. See audit 04-VinuSwap-Backend.md finding M-2.
        let onChainHash : string

        before(async function () {
            const poolInitHelperBlueprint = await hre.ethers.getContractFactory('PoolInitHelper')
            const poolInitHelperContract = await poolInitHelperBlueprint.deploy()
            onChainHash = await poolInitHelperContract.getInitCodeHash()
        })

        // This always holds (the helper and the factory compile VinuSwapPool
        // identically), and proves the test harness and the on-chain hash are
        // sound independent of any drift.
        it('a factory-created pool resolves to the CREATE2 address from the on-chain init code hash', async function () {
            factoryContract = await factoryBlueprint.deploy()
            const noDiscount = await noDiscountBlueprint.deploy()
            const createdPool = await createPool(noDiscount.address)
            const salt = hre.ethers.utils.keccak256(
                hre.ethers.utils.defaultAbiCoder.encode(['address', 'address', 'uint24'], [TOKEN_0, TOKEN_1, FEE])
            )
            expect(createdPool.address).to.equal(
                hre.ethers.utils.getCreate2Address(factoryContract.address, salt, onChainHash)
            )
        })

        it('periphery POOL_INIT_CODE_HASH matches the on-chain pool init code hash', async function () {
            expect(onChainHash.toLowerCase()).to.equal(readSourcePoolInitCodeHash())
        })
    })

    describe('contract execution', function () {
        beforeEach(async function () {
            factoryContract = await factoryBlueprint.deploy()
            noDiscountContract = await noDiscountBlueprint.deploy()
            poolContract = await createPool(noDiscountContract.address)
            await deployPeriphery()
        })

        describe('sanity checks', function () {
            // These tests do not cover new features, they are only meant
            // to make sure that the contract is working as usual
            let initialToken0Balance : BigNumber
            let initialToken1Balance : BigNumber

            beforeEach(async function () {
                await poolContract.initialize(PRICE_2)

                initialToken0Balance = await token0Contract.balanceOf(deployer.address)
                initialToken1Balance = await token1Contract.balanceOf(deployer.address)

                await mintFullRange(1000, 3000) // We're setting 3k, but only 2k will be taken
                await checkMinted()
            })

            const checkMinted = async () => {
                await checkQuery('liquidity', [], [1414], poolContract)
                await checkQuery('balanceOf', [deployer.address], [initialToken0Balance.sub(1000)], token0Contract)
                await checkQuery('balanceOf', [deployer.address], [initialToken1Balance.sub(2000)], token1Contract)
            }

            describe('liquidity', function () {
                it('deposits and decreases liquidity', async function () {
                    await decreaseLiquidity(707) // Corresponding to 50% of the current liquidity

                    await checkQuery('liquidity', [], [707], poolContract)
                    // Since the current ratio was 2:1, the obtained amounts are 2:1 as well
                    // Note that the amounts are not exact because of rounding
                    await checkQuery('tokensOwed', [1], [499, 999], positionManagerContract)

                    await collect(1000, 2000)

                    await checkQuery('balanceOf', [deployer.address], [initialToken0Balance.sub(1000).add(499)], token0Contract)
                    await checkQuery('balanceOf', [deployer.address], [initialToken1Balance.sub(2000).add(999)], token1Contract)
                })

                it('deposits, decreases and burns', async function () {
                    await decreaseLiquidity(1414) // Corresponding to 100% of the current liquidity

                    await checkQuery('liquidity', [], [0], poolContract)
                    // Since the current ratio was 2:1, the obtained amounts are 2:1 as well
                    // Note that the amounts are not exact because of rounding
                    await checkQuery('tokensOwed', [1], [999, 1999], positionManagerContract)

                    await collect(1000, 2000)

                    await checkQuery('balanceOf', [deployer.address], [initialToken0Balance.sub(1)], token0Contract)
                    await checkQuery('balanceOf', [deployer.address], [initialToken1Balance.sub(1)], token1Contract)

                    await positionManagerContract.connect(deployer).burn(1)
                })
            })

            describe('swapping', function () {
                let alice : any

                beforeEach(async function () {
                    [alice] = await newUsers([[TOKEN_0, 100], [TOKEN_1, 100]])
                })

                afterEach(async function () {
                    // The swap moves neither the liquidity nor the deployer's balances
                    await checkMinted()
                    await checkQuery('balanceOf', [alice.address], [0], token0Contract)
                    await checkQuery('balanceOf', [alice.address], [100 + 171], token1Contract)
                })

                it('swaps with exact input', async function () {
                    const swap = await prepareSwap(alice, 100, 71)
                    await swap()
                })

                it('swaps with exact output', async function () {
                    await token0Contract.connect(alice).approve(routerContract.address, '100')

                    await routerContract.connect(alice).exactOutputSingle({
                        tokenIn : TOKEN_0,
                        tokenOut : TOKEN_1,
                        fee : FEE,
                        recipient : alice.address,
                        deadline : await farDeadline(),
                        amountOut : 171,
                        amountInMaximum : 100,
                        sqrtPriceLimitX96 : 0
                    })
                })
            })
        })

        describe('locking', function () {
            const lock = async (lockedUntil : number, user = deployer) =>
                positionManagerContract.connect(user).lock(1, lockedUntil, await farDeadline())

            const lockedUntil = async () => (await positionManagerContract.positions(1)).lockedUntil

            beforeEach(async function () {
                await poolContract.initialize(PRICE_2)
            })

            describe('with a position', function () {
                let unlockTime : number

                beforeEach(async function () {
                    await mintFullRange(1000, 3000)
                    unlockTime = await time.latest() + 1000
                })

                it('locks a position', async function () {
                    await lock(unlockTime)
                    expect(await lockedUntil()).to.eq(unlockTime)
                })
                it('re-locks a position', async function () {
                    await lock(unlockTime)

                    await time.setNextBlockTimestamp(unlockTime)

                    await lock(unlockTime + 60)
                    expect(await lockedUntil()).to.eq(unlockTime + 60)
                })
                it('locks someone else\'s position when approved', async function () {
                    const [alice] = await newUsers([])

                    const permitDeadline = await time.latest() + 100000
                    const { v, r, s } = await getPermitNFTSignature(deployer, positionManagerContract, alice.address, 1, permitDeadline)
                    await positionManagerContract.permit(alice.address, 1, permitDeadline, v, r, s)
                    expect((await positionManagerContract.positions(1)).nonce).to.eq(1)
                    expect((await positionManagerContract.positions(1)).operator).to.eq(alice.address)

                    await lock(unlockTime, alice)
                    expect(await lockedUntil()).to.eq(unlockTime)
                })
                it('reduces liquidity after the lock deadline', async function () {
                    await lock(unlockTime)

                    await time.setNextBlockTimestamp(unlockTime)

                    await decreaseLiquidity(707) // Corresponding to 50% of the current liquidity
                    await checkQuery('liquidity', [], [707], poolContract)
                })
                it('does not burn a locked position with active liquidity', async function () {
                    await lock(unlockTime)

                    await expect(
                        positionManagerContract.connect(deployer).burn(1)
                    ).to.be.eventually.rejectedWith('Not cleared')
                })
                it('burns a locked position after liquidity and owed tokens are cleared', async function () {
                    await decreaseLiquidity(1414)
                    await collect(1000, 2000)

                    await checkQuery('tokensOwed', [1], [0, 0], positionManagerContract)

                    await lock(unlockTime)
                    expect(await lockedUntil()).to.eq(unlockTime)

                    await positionManagerContract.connect(deployer).burn(1)
                })
                it('increases liquidity while locked', async function () {
                    await lock(unlockTime)

                    const beforePosition = await positionManagerContract.positions(1)

                    await approvePositionManager(50, 100)
                    await positionManagerContract.connect(deployer).increaseLiquidity({
                        tokenId : 1,
                        amount0Desired : 50,
                        amount1Desired : 100,
                        amount0Min: 0,
                        amount1Min : 0,
                        deadline: await farDeadline()
                    })

                    const afterPosition = await positionManagerContract.positions(1)
                    expect(afterPosition.liquidity.gt(beforePosition.liquidity)).to.eq(true)
                })
                it('fails to lock someone else\'s position without being approved', async function () {
                    const [alice] = await newUsers([])

                    await expect(lock(unlockTime, alice)).to.be.eventually.rejectedWith('Not approved')
                })
                it('fails to lock a position after the deadline', async function () {
                    await expect(
                        positionManagerContract.connect(deployer).lock(1, unlockTime, await time.latest() - 1)
                    ).to.be.eventually.rejectedWith('Transaction too old')
                })
                it('fails to lock a position in the past', async function () {
                    await expect(lock(await time.latest() - 1)).to.be.eventually.rejectedWith('Invalid lockedUntil')
                })
                it('fails to lock a position earlier than the current lock', async function () {
                    await lock(unlockTime)

                    await expect(lock(unlockTime - 1)).to.be.eventually.rejectedWith('Invalid lockedUntil')
                })
                it('fails to reduce liquidity before the lock deadline', async function () {
                    await lock(unlockTime)

                    await expect(decreaseLiquidity(707)).to.be.eventually.rejectedWith('Locked')
                })
            })

            it('collects accrued swap fees while locked', async function () {
                const [alice] = await newUsers([[TOKEN_0, 100000]])
                await mintFullRange(1000000, 3000000)
                await lock(await time.latest() + 1000)

                const swap = await prepareSwap(alice, 100000)
                await swap()

                const [owed0, owed1] = await positionManagerContract.callStatic.quoteTokensOwed(1)
                expect(owed0.add(owed1).gt(0)).to.eq(true)

                const balance0Before = await token0Contract.balanceOf(deployer.address)
                const balance1Before = await token1Contract.balanceOf(deployer.address)

                await collect(owed0, owed1)

                expect((await token0Contract.balanceOf(deployer.address)).sub(balance0Before)).to.eq(owed0)
                expect((await token1Contract.balanceOf(deployer.address)).sub(balance1Before)).to.eq(owed1)
                await checkQuery('tokensOwed', [1], [0, 0], positionManagerContract)
            })
            it('fails to lock a non-existent token', async function () {
                await expect(
                    lock(await time.latest() + 100)
                ).to.be.eventually.rejectedWith('ERC721: operator query for nonexistent token')
            })
        })

        describe('controller', function () {
            let alice, bob, charlie, dan

            beforeEach(async function () {
                [alice, bob, charlie, dan] = await newUsers([], [], [], [])
            })

            describe('controller setup', function () {
                it('fails to deploy a controller with no accounts', async function () {
                    await expect(
                        controllerBlueprint.connect(dan).deploy([], [])
                    ).to.be.eventually.rejectedWith('At least one account is required')
                })

                it('fails to deploy a controller with mismatching accounts and shares', async function () {
                    await expect(
                        controllerBlueprint.connect(dan).deploy(
                            [alice.address, bob.address, charlie.address],
                            [100, 200]
                        )
                    ).to.be.eventually.rejectedWith('Accounts and shares must have the same length')
                })

                it('fails to deploy a controller with a zero address account', async function () {
                    await expect(
                        controllerBlueprint.connect(dan).deploy(
                            [alice.address, bob.address, ZERO_ADDRESS],
                            [100, 200, 700]
                        )
                    ).to.be.eventually.rejectedWith('Account must not be the zero address')
                })

                it('fails to deploy a controller with a zero share account', async function () {
                    await expect(
                        controllerBlueprint.connect(dan).deploy(
                            [alice.address, bob.address, charlie.address],
                            [100, 0, 700]
                        )
                    ).to.be.eventually.rejectedWith('Shares must be greater than zero')
                })

                it('fails to deploy a controller with duplicated accounts', async function () {
                    await expect(
                        controllerBlueprint.connect(dan).deploy(
                            [alice.address, bob.address, bob.address],
                            [100, 200, 700]
                        )
                    ).to.be.eventually.rejectedWith('Account already has shares')
                })
            })

            describe('controller usage', function () {
                let controllerContract : any

                beforeEach(async function () {
                    // Alice has 10% of the shares, Bob 20% and Charlie 70%
                    controllerContract = await controllerBlueprint.connect(dan).deploy(
                        [alice.address, bob.address, charlie.address],
                        [100, 200, 700]
                    )
                    await checkQuery('totalShares', [], [1000], controllerContract)
                })

                // Each expected balance is a [token0, token1] pair
                const checkControllerBalances = async (...expected : Array<[BigNumberish, BigNumberish]>) => {
                    for (const [i, user] of [alice, bob, charlie].entries()) {
                        await checkQuery('balanceOf', [user.address, TOKEN_0], [expected[i][0]], controllerContract)
                        await checkQuery('balanceOf', [user.address, TOKEN_1], [expected[i][1]], controllerContract)
                    }
                }

                describe('with a mock pool', function () {
                    let mockPoolContract : any

                    beforeEach(async function () {
                        const mockPoolBlueprint = await ethers.getContractFactory('MockPool')
                        mockPoolContract = await mockPoolBlueprint.deploy(TOKEN_0, TOKEN_1)
                    })

                    const depositFees = async (amount0 : number, amount1 : number) => {
                        await token0Contract.connect(deployer).approve(mockPoolContract.address, amount0)
                        await token1Contract.connect(deployer).approve(mockPoolContract.address, amount1)
                        await mockPoolContract.connect(deployer).deposit(amount0, amount1)
                    }

                    it('collects fees from a mock pool', async function () {
                        await depositFees(1000, 2000)

                        await controllerContract.connect(alice).collectProtocolFees(mockPoolContract.address, 1000, 2000)

                        await checkControllerBalances([100, 200], [200, 400], [700, 1400])
                    })
                    it('collects requests larger than the protocol fees', async function () {
                        await depositFees(1000, 2000)

                        // There's only 1000 and 2000 in the contract, but we request 1100 and 2100
                        await controllerContract.connect(alice).collectProtocolFees(mockPoolContract.address, 1100, 2100)

                        await checkControllerBalances([100, 200], [200, 400], [700, 1400])
                    })
                    it('correctly handles rounding errors', async function () {
                        await depositFees(1000001, 2000001)

                        await controllerContract.connect(alice).collectProtocolFees(mockPoolContract.address, 1000001, 2000001)

                        // Alice receives the dust
                        await checkControllerBalances([100001, 200001], [200000, 400000], [700000, 1400000])
                    })
                    it('fails to collect without being an account or the owner', async function () {
                        await depositFees(1000, 2000)

                        const [eric] = await newUsers([])

                        await expect(
                            controllerContract.connect(eric).collectProtocolFees(mockPoolContract.address, 1000, 2000)
                        ).to.be.eventually.rejectedWith('Not an account or owner')
                    })

                    describe('withdrawing', function () {
                        beforeEach(async function () {
                            await depositFees(1000, 2000)

                            // Dan has no shares, but owns the controller
                            await controllerContract.connect(dan).collectProtocolFees(mockPoolContract.address, 1000, 2000)

                            await checkControllerBalances([100, 200], [200, 400], [700, 1400])
                        })

                        it('withdraws', async function () {
                            await controllerContract.connect(alice).withdraw(TOKEN_0, 40)
                            await checkQuery('balanceOf', [alice.address, TOKEN_0], [60], controllerContract)
                            await checkQuery('balanceOf', [alice.address], [40], token0Contract)
                        })
                        it('fails to withdraw more than the balance', async function () {
                            await expect(
                                controllerContract.connect(alice).withdraw(TOKEN_0, 101)
                            ).to.be.eventually.rejectedWith('Insufficient balance')
                        })
                        it('fails to withdraw 0', async function () {
                            await expect(
                                controllerContract.connect(alice).withdraw(TOKEN_0, 0)
                            ).to.be.eventually.rejectedWith('Cannot withdraw 0')
                        })
                    })
                })

                it('collects fees from an actual pool', async function () {
                    poolContract = await createPool(noDiscountContract.address, 100000, 1)

                    const [eric] = await newUsers([[TOKEN_0, MONE]])
                    await poolContract.initialize(PRICE_2)
                    await mintFullRange(MONE.mul(1000), MONE.mul(2000), 100000)

                    await poolContract.setFeeProtocol(4, 5)
                    await factoryContract.setOwner(controllerContract.address)

                    const swap = await prepareSwap(eric, MONE, 0, 100000)
                    await swap()

                    // The fee is 0.1 MONE in token0 and 0 in token1
                    // The protocol fee is 4, i.e. 25%
                    // So we are expecting 0.1 MONE / 4 = 0.025 MONE token0 and 0 token1
                    const expectedFee = MONE.div(10).div(4)

                    const protocolFees = await poolContract.protocolFees()
                    expect(protocolFees.token0).to.equal(expectedFee)
                    expect(protocolFees.token1).to.equal(0)

                    await controllerContract.connect(dan).collectProtocolFees(poolContract.address, MaxUint128, MaxUint128)

                    const tenth = expectedFee.div(10)
                    await checkControllerBalances([tenth.add(1), 0], [tenth.mul(2).sub(1), 0], [tenth.mul(7).sub(1), 0])
                })

                describe('owning the factory', function () {
                    beforeEach(async function () {
                        await factoryContract.setOwner(controllerContract.address)
                    })

                    const createControllerPool = (controller = controllerContract.connect(dan)) =>
                        controller.createPool(factoryContract.address, TOKEN_0, TOKEN_1, 100000, 1, noDiscountContract.address, PRICE_2)

                    it('creates a pool', async function () {
                        const staticPoolAddress = await createControllerPool(controllerContract.connect(dan).callStatic)

                        expect(staticPoolAddress).to.not.equal(ZERO_ADDRESS)

                        const tx = await createControllerPool()
                        const contractAddress = (await tx.wait()).events[2].args.pool

                        expect(staticPoolAddress).to.equal(contractAddress)

                        poolContract = poolContractBlueprint.attach(contractAddress)
                        await checkQuery('token0', [], [TOKEN_0], poolContract)
                        expect((await poolContract.slot0()).sqrtPriceX96).to.equal(PRICE_2)
                    })
                    it('fails to create a pool without being the owner', async function () {
                        const [eric] = await newUsers([])

                        await expect(
                            createControllerPool(controllerContract.connect(eric))
                        ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                    })
                    it('fails to initialize a pool without being the owner', async function () {
                        const [eric] = await newUsers([])

                        // Controller.initialize is onlyOwner; a non-owner caller is
                        // rejected by the access-control guard before the inner pool
                        // call ever runs.
                        await expect(
                            controllerContract.connect(eric).initialize(poolContract.address, PRICE_2)
                        ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                    })
                    it('sets protocol fees', async function () {
                        await controllerContract.connect(dan).initialize(poolContract.address, PRICE_2)

                        await controllerContract.connect(dan).setFeeProtocol(poolContract.address, 4, 5)

                        // token0's share is in the low 4 bits, token1's in the high 4
                        expect((await poolContract.slot0()).feeProtocol).to.equal(4 + (5 << 4))
                    })
                    it('fails to set protocol fees without being the owner', async function () {
                        const [eric] = await newUsers([])

                        await expect(
                            controllerContract.connect(eric).setFeeProtocol(poolContract.address, 4, 5)
                        ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                    })

                    it('transfers the factory\'s ownership', async function () {
                        await controllerContract.connect(dan).transferFactoryOwnership(factoryContract.address, alice.address)

                        expect(await factoryContract.owner()).to.equal(alice.address)
                    })

                    it('fails to transfer the factory\'s ownership without being the owner', async function () {
                        const [eric] = await newUsers([])

                        await expect(
                            controllerContract.connect(eric).transferFactoryOwnership(factoryContract.address, alice.address)
                        ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                    })

                    describe('standard pool deployment', function () {
                        const setFeeManager = (feeManager : string, factory = factoryContract) =>
                            controllerContract.connect(dan).setDefaultFeeManager(factory.address, feeManager)
                        const setTickSpacing = (fee : number, tickSpacing : number, factory = factoryContract) =>
                            controllerContract.connect(dan).setDefaultTickSpacing(factory.address, fee, tickSpacing)

                        // Anyone may create a standard pool
                        const createStandardPool = async (fee : number) => {
                            const [eric] = await newUsers([])
                            return controllerContract.connect(eric).createStandardPool(factoryContract.address, TOKEN_0, TOKEN_1, fee, PRICE_2)
                        }

                        it('sets the default fee manager', async function () {
                            await setFeeManager(noDiscountContract.address)

                            expect(await controllerContract.defaultFeeManager(factoryContract.address)).to.equal(noDiscountContract.address)
                        })
                        it('resets the default fee manager', async function () {
                            await setFeeManager(noDiscountContract.address)
                            await setFeeManager(ZERO_ADDRESS)

                            expect(await controllerContract.defaultFeeManager(factoryContract.address)).to.equal(ZERO_ADDRESS)
                        })
                        it('fails to set the default fee manager without being the owner', async function () {
                            const [eric] = await newUsers([])

                            await expect(
                                controllerContract.connect(eric).setDefaultFeeManager(factoryContract.address, noDiscountContract.address)
                            ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                        })
                        it('allows setting the default fee manager to the zero address, disabling standard pool creation', async function () {
                            // Current intended behavior of Controller.setDefaultFeeManager:
                            // the zero address is NOT rejected -- it deliberately resets the
                            // default fee manager so that createStandardPool reverts with
                            // 'Fee manager not set'.
                            await setFeeManager(ZERO_ADDRESS)
                            expect(await controllerContract.defaultFeeManager(factoryContract.address)).to.equal(ZERO_ADDRESS)

                            await setTickSpacing(100000, 60)

                            await expect(createStandardPool(100000)).to.be.eventually.rejectedWith('Fee manager not set')
                        })
                        it('sets the default tick spacing', async function () {
                            await setTickSpacing(200, 60)

                            expect(await controllerContract.defaultTickSpacing(factoryContract.address, 200)).to.equal(60)
                        })
                        it('resets the default tick spacing', async function () {
                            await setTickSpacing(200, 60)
                            await setTickSpacing(200, 0)

                            expect(await controllerContract.defaultTickSpacing(factoryContract.address, 200)).to.equal(0)
                        })
                        it('fails to set the default tick spacing without being the owner', async function () {
                            const [eric] = await newUsers([])

                            await expect(
                                controllerContract.connect(eric).setDefaultTickSpacing(factoryContract.address, 200, 60)
                            ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                        })
                        it('allows setting the default tick spacing to zero, disabling standard pool creation', async function () {
                            // Current intended behavior of Controller.setDefaultTickSpacing:
                            // a tick spacing of 0 is valid (require allows tickSpacing >= 0)
                            // and deliberately resets the default so createStandardPool
                            // reverts with 'Tick spacing not set'.
                            await setTickSpacing(200, 0)
                            expect(await controllerContract.defaultTickSpacing(factoryContract.address, 200)).to.equal(0)

                            await setFeeManager(noDiscountContract.address)

                            await expect(createStandardPool(200)).to.be.eventually.rejectedWith('Tick spacing not set')
                        })
                        it('fails to set the default tick spacing to a value greater than 16384', async function () {
                            await expect(setTickSpacing(200, 16384 + 1)).to.be.eventually.rejectedWith('Invalid tick spacing')
                        })
                        it('fails to set the default tick spacing to a negative value', async function () {
                            await expect(setTickSpacing(200, -1)).to.be.eventually.rejectedWith('Invalid tick spacing')
                        })
                        it('deploys a standard pool', async function () {
                            await setFeeManager(noDiscountContract.address)
                            await setTickSpacing(200, 60)

                            const tx = await createStandardPool(200)

                            poolContract = poolContractBlueprint.attach((await tx.wait()).events[2].args.pool)

                            expect(await poolContract.token0()).to.equal(TOKEN_0)
                            expect(await poolContract.token1()).to.equal(TOKEN_1)
                            expect(await poolContract.fee()).to.equal(200)
                            expect(await poolContract.tickSpacing()).to.equal(60)
                            expect(await poolContract.feeManager()).to.equal(noDiscountContract.address)
                        })

                        const invalidSetups : Array<[string, string, () => Promise<any>]> = [
                            ['the default fee manager is not set', 'Fee manager not set', async () => {
                                await setTickSpacing(200, 60)
                            }],
                            ['the default fee manager is set for the wrong factory', 'Fee manager not set', async () => {
                                await setFeeManager(noDiscountContract.address, await factoryBlueprint.deploy())
                                await setTickSpacing(200, 60)
                            }],
                            ['the default tick spacing is not set', 'Tick spacing not set', async () => {
                                await setFeeManager(noDiscountContract.address)
                            }],
                            ['the default tick spacing is set for the wrong factory', 'Tick spacing not set', async () => {
                                await setFeeManager(noDiscountContract.address)
                                await setTickSpacing(200, 60, await factoryBlueprint.deploy())
                            }],
                            ['the default tick spacing is set for a different fee', 'Tick spacing not set', async () => {
                                await setFeeManager(noDiscountContract.address)
                                await setTickSpacing(150, 60)
                            }],
                            ['neither the fee manager nor the tick spacing are set', 'Fee manager not set', async () => {}],
                            ['the fee manager has been reset', 'Fee manager not set', async () => {
                                await setFeeManager(noDiscountContract.address)
                                await setTickSpacing(200, 60)
                                await setFeeManager(ZERO_ADDRESS)
                            }],
                            ['the tick spacing has been reset', 'Tick spacing not set', async () => {
                                await setFeeManager(noDiscountContract.address)
                                await setTickSpacing(200, 60)
                                await setTickSpacing(200, 0)
                            }],
                            ['both the fee manager and the tick spacing have been reset', 'Fee manager not set', async () => {
                                await setFeeManager(noDiscountContract.address)
                                await setTickSpacing(200, 60)
                                await setFeeManager(ZERO_ADDRESS)
                                await setTickSpacing(200, 0)
                            }]
                        ]
                        for (const [condition, error, setUp] of invalidSetups) {
                            it(`fails to deploy a standard pool if ${condition}`, async function () {
                                await setUp()

                                await expect(createStandardPool(200)).to.be.eventually.rejectedWith(error)
                            })
                        }
                    })
                })
            })
        })
    })

    describe('updated deployment', function () {
        // Sanity checks after the various modifications to how deployment works

        beforeEach(async function () {
            noDiscountContract = await noDiscountBlueprint.deploy()
            factoryContract = await factoryBlueprint.deploy()
        })

        it('deploys a pool with a new owner', async function () {
            const [alice] = await newUsers([])
            await factoryContract.setOwner(alice.address)

            factoryContract = factoryContract.connect(alice)
            const pool = await createPool(noDiscountContract.address)
            expect(await pool.factory()).to.equal(factoryContract.address)
        })

        it('fails to deploy with a fee too high', async function () {
            // 100.0001% fee
            await expect(createPool(noDiscountContract.address, 1000001)).to.be.eventually.rejected
        })

        it('fails to deploy with a zero tick spacing', async function () {
            await expect(createPool(noDiscountContract.address, FEE, 0)).to.be.eventually.rejected
        })

        it('fails to deploy with a tick spacing too high', async function () {
            await expect(createPool(noDiscountContract.address, FEE, 16384 + 1)).to.be.eventually.rejected
        })

        it('fails to deploy without being the owner', async function () {
            const [alice] = await newUsers([])
            factoryContract = factoryContract.connect(alice)
            await expect(createPool(noDiscountContract.address)).to.be.eventually.rejected
        })
    })

    describe('fee managers', function () {
        const FEE_TIER_FEE = 100000 // 10%
        const FEE_TIER_TICK_SPACING = 1

        beforeEach(async function () {
            factoryContract = await factoryBlueprint.deploy()
            noDiscountContract = await noDiscountBlueprint.deploy()
        })

        // Creates a pool with the fee manager, adds liquidity and returns a
        // 1 MONE swap of token0, not yet sent
        const prepareFeeTierSwap = async (feeManager : string, postCreationOperation? : (pool : string) => Promise<any>) => {
            poolContract = await createPool(feeManager, FEE_TIER_FEE, FEE_TIER_TICK_SPACING)
            await postCreationOperation?.(poolContract.address)
            await deployPeriphery()

            const [alice] = await newUsers([[TOKEN_0, MONE]])
            await poolContract.initialize(PRICE_2)
            await mintFullRange(MONE.mul(1000), MONE.mul(2000), FEE_TIER_FEE)

            return prepareSwap(alice, MONE, 0, FEE_TIER_FEE)
        }

        const checkSwapFee = async (expectedFee0 : string, feeManager : string, postCreationOperation? : (pool : string) => Promise<any>) => {
            const swap = await prepareFeeTierSwap(feeManager, postCreationOperation)
            await swap()

            const initialToken0Balance = await token0Contract.balanceOf(deployer.address)
            const initialToken1Balance = await token1Contract.balanceOf(deployer.address)
            await collect(MaxUint128, MaxUint128)

            expect((await token0Contract.balanceOf(deployer.address)).sub(initialToken0Balance)).to.equal(expectedFee0)
            expect((await token1Contract.balanceOf(deployer.address)).sub(initialToken1Balance)).to.equal(0)
        }

        // 10% of 1 MONE. The missing 1 wei is due to rounding
        const FULL_FEE = '99999999999999999'
        const HALF_FEE = '49999999999999999'

        describe('overridable fee manager', function () {
            let alice : any
            let halfDiscountContract : any
            let feeManagerContract : any

            const deployFeeManager = async (defaultFeeManager : string) => {
                feeManagerContract = await overridableFeeManagerBlueprint.deploy(defaultFeeManager)
                await feeManagerContract.transferOwnership(alice.address)
                feeManagerContract = feeManagerContract.connect(alice)
            }

            beforeEach(async function () {
                [alice] = await newUsers([])
                halfDiscountContract = await halfDiscountBlueprint.deploy()
                await deployFeeManager(noDiscountContract.address)
            })

            it('deploys a pool with an overridable fee manager', async function () {
                const pool = await createPool(feeManagerContract.address)
                expect(await pool.feeManager()).to.equal(feeManagerContract.address)
            })

            it('checks that the fee manager respects the default when nothing is set', async function () {
                await deployFeeManager(halfDiscountContract.address)

                await checkSwapFee(HALF_FEE, feeManagerContract.address)
            })

            it('checks that the fee manager can be overridden', async function () {
                await checkSwapFee(HALF_FEE, feeManagerContract.address, (pool) =>
                    feeManagerContract.setFeeManagerOverride(pool, halfDiscountContract.address)
                )
            })

            it('checks that the fee manager uses the default when the override is for another address', async function () {
                await checkSwapFee(FULL_FEE, feeManagerContract.address, () =>
                    feeManagerContract.setFeeManagerOverride(alice.address, halfDiscountContract.address)
                )
            })

            it('checks that the fee manager uses the default when the override is reset', async function () {
                await checkSwapFee(FULL_FEE, feeManagerContract.address, async (pool) => {
                    await feeManagerContract.setFeeManagerOverride(pool, halfDiscountContract.address)
                    await feeManagerContract.setFeeManagerOverride(pool, ZERO_ADDRESS)
                })
            })

            it('checks that updating the default fee manager works', async function () {
                await checkSwapFee(HALF_FEE, feeManagerContract.address, () =>
                    feeManagerContract.setDefaultFeeManager(halfDiscountContract.address)
                )
            })

            describe('without being the owner', function () {
                beforeEach(async function () {
                    const [bob] = await newUsers([])
                    feeManagerContract = feeManagerContract.connect(bob)
                })

                it('fails to set the default fee manager', async function () {
                    await expect(
                        feeManagerContract.setDefaultFeeManager(halfDiscountContract.address)
                    ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                })

                it('fails to set the fee manager override', async function () {
                    await expect(
                        feeManagerContract.setFeeManagerOverride(alice.address, halfDiscountContract.address)
                    ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                })

                it('fails to transfer ownership', async function () {
                    await expect(
                        feeManagerContract.transferOwnership(alice.address)
                    ).to.be.eventually.rejectedWith('Ownable: caller is not the owner')
                })
            })
        })

        describe('fee tiers', function () {
            it('checks that the output of computeFee is used correctly (with no discount)', async function () {
                await checkSwapFee(FULL_FEE, noDiscountContract.address)
            })

            it('checks that the output of computeFee is used correctly (with 50% discount)', async function () {
                await checkSwapFee(HALF_FEE, (await halfDiscountBlueprint.deploy()).address)
            })

            it('checks that the output of computeFee is used correctly (with 100% discount)', async function () {
                await checkSwapFee('0', (await fixedFeeBlueprint.deploy(0)).address)
            })

            it('fails to use a fee that is higher than the original', async function () {
                // 10.0001%
                const swap = await prepareFeeTierSwap((await fixedFeeBlueprint.deploy(FEE_TIER_FEE + 1)).address)

                await expect(swap()).to.be.eventually.rejectedWith('IFV')
            })
        })

        describe('tiered discount', function () {
            // We will always assume a base fee of 5000, i.e. 0.5%
            const checkFee = (expectedFee : number, tieredDiscountContract : any) =>
                checkQuery('computeFeeFor', [5000, deployer.address], [expectedFee], tieredDiscountContract)

            let discountTokenContract : any

            beforeEach(async function () {
                discountTokenContract = (await erc20Blueprint.deploy()).connect(deployer)
            })

            it('correctly computes the fee tier', async function () {
                const tieredDiscountContract = await tieredDiscountBlueprint.deploy(
                    discountTokenContract.address,
                    [100, 200, 300],
                    [1000, 2000, 3000]
                )

                // No tokens: 0% discount
                await checkFee(5000, tieredDiscountContract)

                await discountTokenContract.mint(99)
                // Still not enough: 0% discount
                await checkFee(5000, tieredDiscountContract)

                await discountTokenContract.mint(1)
                // Now we have 100 tokens: 10% discount
                await checkFee(4500, tieredDiscountContract)

                await discountTokenContract.mint(100)
                // Now we have 200 tokens: 20% discount
                await checkFee(4000, tieredDiscountContract)

                await discountTokenContract.mint(100)
                // Now we have 300 tokens: 30% discount
                await checkFee(3500, tieredDiscountContract)

                await discountTokenContract.mint(100)
                // Now we have 400 tokens: still 30% discount
                await checkFee(3500, tieredDiscountContract)
            })

            it('correctly handles a 0% discount', async function () {
                const tieredDiscountContract = await tieredDiscountBlueprint.deploy(discountTokenContract.address, [100], [0])

                await discountTokenContract.mint(150)
                await checkFee(5000, tieredDiscountContract)
            })

            it('correctly handles a 100% discount', async function () {
                const tieredDiscountContract = await tieredDiscountBlueprint.deploy(discountTokenContract.address, [100], [10000])

                await discountTokenContract.mint(150)
                await checkFee(0, tieredDiscountContract)
            })

            const invalidInfos : Array<[string, string, number[], number[]]> = [
                ['0 tiers', 'Thresholds must not be empty', [], []],
                ['different parameter lengths', 'Thresholds and discounts must have the same length', [100, 200], [1000]],
                ['non-increasing thresholds', 'Thresholds must be strictly increasing', [100, 100, 101], [100, 200, 300]],
                ['non-increasing discounts', 'Discounts must be strictly increasing', [100, 200, 300], [100, 100, 101]],
                ['a discount that is too high', 'Discounts must not be higher than 100%', [100], [10001]], // 100.01% discount
            ]
            for (const [problem, error, thresholds, discounts] of invalidInfos) {
                it(`fails to deploy a tiered fee manager with ${problem}`, async function () {
                    await expect(
                        tieredDiscountBlueprint.deploy(discountTokenContract.address, thresholds, discounts)
                    ).to.be.rejectedWith(error)
                })
            }

            it('fails to deploy a tiered fee manager with the zero address token', async function () {
                await expect(
                    tieredDiscountBlueprint.deploy(ZERO_ADDRESS, [100], [1000])
                ).to.be.rejectedWith('Token must not be the zero address')
            })

            describe('updating info', function () {
                let tieredDiscountContract : any

                beforeEach(async function () {
                    tieredDiscountContract = await tieredDiscountBlueprint.deploy(discountTokenContract.address, [40], [430])
                })

                it('correctly updates fee tiers', async function () {
                    await tieredDiscountContract.updateInfo(discountTokenContract.address, [100], [10000])

                    await checkFee(5000, tieredDiscountContract)
                    await discountTokenContract.mint(150)
                    await checkFee(0, tieredDiscountContract)
                })

                it('correctly changes the discount token', async function () {
                    const newDiscountTokenContract = await erc20Blueprint.deploy()

                    await tieredDiscountContract.updateInfo(newDiscountTokenContract.address, [100], [10000])

                    // The old token no longer counts
                    await discountTokenContract.mint(150)
                    await checkFee(5000, tieredDiscountContract)
                    await newDiscountTokenContract.connect(deployer).mint(150)
                    await checkFee(0, tieredDiscountContract)
                })
                it('fails to update fee tiers without being the owner', async function () {
                    const [alice] = await newUsers([])

                    await expect(
                        tieredDiscountContract.connect(alice).updateInfo(discountTokenContract.address, [100], [10000])
                    ).to.be.rejectedWith('Ownable: caller is not the owner')
                })

                for (const [problem, error, thresholds, discounts] of invalidInfos) {
                    it(`fails to update fee tiers with ${problem}`, async function () {
                        await expect(
                            tieredDiscountContract.updateInfo(discountTokenContract.address, thresholds, discounts)
                        ).to.be.rejectedWith(error)
                    })
                }

                it('fails to update fee tiers with the zero address token', async function () {
                    await expect(
                        tieredDiscountContract.updateInfo(ZERO_ADDRESS, [100], [1000])
                    ).to.be.rejectedWith('Token must not be the zero address')
                })
            })
        })
    })
})
