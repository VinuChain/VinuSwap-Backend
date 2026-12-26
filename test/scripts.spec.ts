// Calls the functions the deploy/admin scripts export, on the hardhat network, so Controller/NFPM ABI drift
// (e.g. the 7-arg createPool that initializes inline) fails CI instead of a mainnet run.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'chai'
import { ethers } from 'hardhat'
import { BigNumber } from 'ethers'
import { deployAll } from '../scripts/deploy'
import { encodePrice } from '../sdk/utils'
import { FAR_DEADLINE } from './shared/stable-calldata'
import { Preflight, assertPeripheryInitCodeHash, readSourcePoolInitCodeHash } from '../scripts/main_scripts/preflight'
import { deployCommonContracts, parseAmount, tieredByDefault } from '../scripts/main_scripts/deploy_core'
import { deployPool } from '../scripts/main_scripts/deploy_next_pool'
import { deployQuoter } from '../scripts/main_scripts/deploy_quoter'
import { configureDiscountDefaults, envFlag } from '../scripts/main_scripts/set_default_discount_fee_manager'

const MONE = BigNumber.from(10).pow(18)

describe('deploy scripts (hardhat smoke)', function () {
    this.timeout(300000)
    let recordDir: string
    const savedEnv = { ...process.env }

    before(function () {
        recordDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vinuswap-deployments-'))
        process.env.VINUSWAP_DEPLOYMENTS_DIR = recordDir
        process.env.VINUSWAP_CONFIRM = 'yes'
        delete process.env.VINUSWAP_POOL_FEE_MANAGER
        delete process.env.VINUSWAP_DEFAULT_DISCOUNT
    })

    after(function () {
        process.env = savedEnv
        fs.rmSync(recordDir, { recursive: true, force: true })
    })

    it('scripts/deploy.ts deploys, creates + initializes a pool via Controller.createPool, mints, swaps and collects', async function () {
        // Park the deployer on a nonce whose next two CREATE addresses sort differently as
        // checksummed strings than numerically, so basicSetup's token0/token1 ordering is exercised
        // instead of passing by nonce luck (NFPM.mint reverts on token0 > token1).
        // The starting nonce depends on every test that ran before, so the target is computed, not searched for with
        // transactions: address math is free, so the search can look far ahead (a pair qualifies about 1 time in 27,
        // and no start among nonces 0-59999 needed more than 196 steps), then exactly that many self-transfers park the
        // deployer there (#141).
        const [deployer] = await ethers.getSigners()
        const orderDisagrees = (a: string, b: string) => (a > b) !== (a.toLowerCase() > b.toLowerCase())
        const addressAt = (nonce: number) => ethers.utils.getContractAddress({ from: deployer.address, nonce })
        const start = await deployer.getTransactionCount()
        let target = start
        while (!orderDisagrees(addressAt(target), addressAt(target + 1))) {
            if (++target - start > 100_000) throw new Error(`no qualifying nonce within 100000 of ${start}`)
        }
        for (let n = start; n < target; n++) await deployer.sendTransaction({ to: deployer.address })
        expect(await deployer.getTransactionCount(), 'deployer parked on the qualifying nonce').to.equal(target)
        const d = await deployAll(FAR_DEADLINE) // a fixed deadline, so the gas figures repeat (#126)
        const [token0, token1] = [d.token0Contract.address, d.token1Contract.address]
        expect(orderDisagrees(token0, token1), 'test pair must be one where checksummed and numeric order disagree').to.be.true
        expect(BigNumber.from(token0).lt(BigNumber.from(token1)), 'token0 < token1 numerically').to.be.true
        expect(await d.factoryContract.owner()).to.equal(d.controllerContract.address)
        expect(await d.controllerContract.defaultFeeManager(d.factoryContract.address)).to.equal(d.overridableFeeManagerContract.address)
        expect(await d.overridableFeeManagerContract.defaultFeeManager()).to.equal(d.noDiscountContract.address) // NoDiscount by default, like mainnet
        expect(await d.poolContract.feeManager()).to.equal(d.overridableFeeManagerContract.address)
        expect(await d.positionDescriptorContract.nativeCurrencyLabel()).to.equal('VC')
    })

    it('deploy_core -> deploy_next_pool -> deploy_quoter -> set_default_discount_fee_manager run against the current ABIs', async function () {
        const [deployer, payee] = await ethers.getSigners()
        const erc20 = await ethers.getContractFactory('MockERC20')
        const tokenA = await erc20.deploy()
        const tokenB = await erc20.deploy()
        const vinu = await erc20.deploy()
        const wvc = await (await ethers.getContractFactory('WETH9')).deploy()

        const pre = await Preflight.create()
        const core = await deployCommonContracts(
            pre,
            [payee.address],
            [1000],
            vinu.address,
            [MONE.mul(1000).toString()],
            ['500'],
            wvc.address,
            { '500': 10, '3000': 60, '10000': 200 }
        )
        const controller = await ethers.getContractAt('Controller', core.controller)
        const ofm = await ethers.getContractAt('OverridableFeeManager', core.overridableFeeManager)
        expect(await controller.defaultFeeManager(core.factory)).to.equal(core.overridableFeeManager)
        expect(await ofm.defaultFeeManager()).to.equal(core.noDiscount) // NoDiscount by default, like mainnet
        expect(await controller.defaultTickSpacing(core.factory, 3000)).to.equal(60)
        expect(await (await ethers.getContractAt('NonfungibleTokenPositionDescriptor', core.positionDescriptor)).nativeCurrencyLabel()).to.equal('VC')

        // deploy_next_pool: 7-arg createPool, no separate initialize, fee manager = Controller default
        const sqrtPriceX96 = encodePrice('2').toString()
        const pool = await deployPool(pre, core.controller, core.factory, tokenA.address, tokenB.address, 3000, 5, 60, sqrtPriceX96)
        expect(await pool.feeManager()).to.equal(core.overridableFeeManager)
        expect((await pool.slot0()).sqrtPriceX96.toString()).to.equal(sqrtPriceX96)
        expect((await pool.slot0()).feeProtocol).to.equal(5 + (5 << 4))
        const factory = await ethers.getContractAt('VinuSwapFactory', core.factory)
        expect(await factory.getPool(tokenA.address, tokenB.address, 3000)).to.equal(pool.address)

        // a second deployPool for the same pair must fail in simulation (factory duplicate check), before any tx
        const mutationsBefore = pre.record.mutations.length
        await expect(deployPool(pre, core.controller, core.factory, tokenA.address, tokenB.address, 3000, 0, 60, sqrtPriceX96)).to.be.rejected
        expect(pre.record.mutations.length).to.equal(mutationsBefore)

        // an invalid protocol fee (pool accepts 0 or 4..10) is rejected before the irreversible createPool
        for (const bad of [2, 0.2]) {
            await expect(deployPool(pre, core.controller, core.factory, vinu.address, wvc.address, 3000, bad, 60, sqrtPriceX96)).to.be.rejectedWith(/protocolFeeFraction/)
        }
        expect(pre.record.mutations.length).to.equal(mutationsBefore)
        expect(await factory.getPool(vinu.address, wvc.address, 3000)).to.equal(ethers.constants.AddressZero)

        // deploy_quoter: init-code-hash guard now has a PoolCreated log to derive from
        const quoter = await deployQuoter(pre, core.factory, wvc.address)
        expect(await quoter.factory()).to.equal(core.factory)

        // a TieredDiscount with no tiers (`thresholds` is storage slot 2) is refused before any write
        const slot2 = await ethers.provider.getStorageAt(core.tieredDiscount, 2)
        const setSlot2 = (value: string) => ethers.provider.send('hardhat_setStorageAt', [core.tieredDiscount, '0x2', value])
        await setSlot2(ethers.constants.HashZero)
        await expect(
            configureDiscountDefaults(pre, core.controller, core.factory, core.overridableFeeManager, core.tieredDiscount, true)
        ).to.be.rejectedWith('reports no discount tiers')
        expect(await ofm.defaultFeeManager()).to.equal(core.noDiscount)
        await setSlot2(slot2)

        // set_default_discount_fee_manager: flips OverridableFeeManager default to TieredDiscount and asserts post-state
        await configureDiscountDefaults(pre, core.controller, core.factory, core.overridableFeeManager, core.tieredDiscount, true)
        expect(await ofm.defaultFeeManager()).to.equal(core.tieredDiscount)

        // JSON record: every deploy + mutation with tx hash and block
        const record = JSON.parse(fs.readFileSync(pre.recordPath, 'utf8'))
        expect(record.chainId).to.equal(31337)
        expect(record.signer).to.equal(deployer.address)
        expect(Object.keys(record.deployed)).to.include.members(['Controller', 'VinuSwapFactory', 'NonfungiblePositionManager', 'VinuSwapQuoter'])
        const createPoolRecord = record.mutations.find((m) => m.method === 'createPool')
        expect(createPoolRecord.before).to.equal(ethers.constants.AddressZero)
        expect(createPoolRecord.after).to.equal(pool.address)
        expect(createPoolRecord.txHash).to.match(/^0x[0-9a-f]{64}$/)
        expect(createPoolRecord.blockNumber).to.be.greaterThan(0)
        const flip = record.mutations.find((m) => m.label === 'OverridableFeeManager.setDefaultFeeManager')
        expect(flip.before).to.equal(core.noDiscount)
        expect(flip.after).to.equal(core.tieredDiscount)
    })

    it('refuses every mutation without VINUSWAP_CONFIRM and refuses a signer that is not the owner', async function () {
        const [, other] = await ethers.getSigners()
        const pre = await Preflight.create()
        const factory = await (await ethers.getContractFactory('VinuSwapFactory')).deploy()

        process.env.VINUSWAP_CONFIRM = ''
        await expect(
            pre.mutate({ label: 'setOwner', contract: factory, method: 'setOwner', args: [other.address], readState: () => factory.owner() })
        ).to.be.rejectedWith('VINUSWAP_CONFIRM')
        expect(await factory.owner()).to.not.equal(other.address)

        process.env.VINUSWAP_CONFIRM = factory.address // confirming the exact target is enough
        await pre.mutate({ label: 'setOwner', contract: factory, method: 'setOwner', args: [other.address], readState: () => factory.owner(), expectedAfter: other.address })
        process.env.VINUSWAP_CONFIRM = 'yes'

        const controller = await (await ethers.getContractFactory('Controller')).deploy([other.address], [1])
        await controller.transferOwnership(other.address)
        await expect(pre.assertOwner('Controller', controller)).to.be.rejectedWith('owner is')
    })

    it('init-code-hash guard refuses periphery whose embedded hash cannot reproduce the factory pools', async function () {
        const factory = await (await ethers.getContractFactory('VinuSwapFactory')).deploy()
        // Pool-less factory of unknown origin: refused unless provenance is proven.
        await expect(assertPeripheryInitCodeHash(factory.address)).to.be.rejectedWith('VINUSWAP_INIT_CODE_HASH')
        await assertPeripheryInitCodeHash(factory.address, { deployedFromArtifacts: true }) // same-run deployment
        process.env.VINUSWAP_INIT_CODE_HASH = readSourcePoolInitCodeHash()
        try {
            await assertPeripheryInitCodeHash(factory.address) // declared, matching hash
            process.env.VINUSWAP_INIT_CODE_HASH = '0x' + '11'.repeat(32)
            await expect(assertPeripheryInitCodeHash(factory.address)).to.be.rejectedWith('declares')
        } finally {
            delete process.env.VINUSWAP_INIT_CODE_HASH
        }

        const noDiscount = await (await ethers.getContractFactory('NoDiscount')).deploy()
        const erc20 = await ethers.getContractFactory('MockERC20')
        const a = await erc20.deploy()
        const b = await erc20.deploy()
        await factory.createPool(a.address, b.address, 3000, 60, noDiscount.address)
        await assertPeripheryInitCodeHash(factory.address) // derived from the PoolCreated log

        // A "factory" whose PoolCreated log names a pool the vendored hash cannot reproduce.
        const fake = await (await ethers.getContractFactory('FakeFactory')).deploy()
        await fake.emitPoolCreated(a.address, b.address, 3000, '0x5a5A5a5a5A5a5a5a5a5A5a5A5A5a5a5A5A5A5A5A') // any address but the real pool (fixed, #126)
        await expect(assertPeripheryInitCodeHash(fake.address)).to.be.rejectedWith('does not reproduce pool')

        // The live mainnet factory is pinned to 0xe8b8...; HEAD artifacts embed the local hash.
        await expect(assertPeripheryInitCodeHash('0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe')).to.be.rejectedWith('pinned to')
    })

    it('bytecode check accepts a matching artifact and rejects a mismatching one unless explicitly allowed', async function () {
        const pre = await Preflight.create()
        const noDiscount = await (await ethers.getContractFactory('NoDiscount')).deploy()
        await pre.assertCode('NoDiscount', noDiscount.address, 'NoDiscount')
        await expect(pre.assertCode('NoDiscount', noDiscount.address, 'HalfDiscount')).to.be.rejectedWith('does not match artifact')
        await expect(pre.assertCode('nothing', '0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB')).to.be.rejectedWith('has no code') // fixed, never deployed to (#126)

        process.env.VINUSWAP_ALLOW_BYTECODE_MISMATCH = noDiscount.address
        await pre.assertCode('NoDiscount', noDiscount.address, 'HalfDiscount')
        delete process.env.VINUSWAP_ALLOW_BYTECODE_MISMATCH
    })

    it('encodePrice matches a known sqrtPriceX96', function () {
        // floor(sqrt(2) * 2^96)
        expect(encodePrice('2').toString()).to.equal('112045541949572279837463876454')
    })

    it('parseAmount scales fractional amounts with a suffix', function () {
        expect(parseAmount('100B', 18)).to.equal(BigNumber.from(10).pow(29))
        expect(parseAmount('1.5T', 18)).to.equal(BigNumber.from(15).mul(BigNumber.from(10).pow(29)))
        expect(parseAmount('2.5k', 6)).to.equal(2_500_000_000)
        expect(parseAmount('1000', 18)).to.equal(MONE.mul(1000))
        // A quoted number in deployment_config.json would otherwise concatenate: "18" + 9 = 189.
        for (const bad of ['18' as any, -1]) expect(() => parseAmount('100B', bad)).to.throw('must be a whole number')
    })

    it('refuses a VINUSWAP_DEFAULT_DISCOUNT it does not know before the first deploy', async function () {
        try {
            expect(tieredByDefault()).to.be.false
            process.env.VINUSWAP_DEFAULT_DISCOUNT = 'tiered'
            expect(tieredByDefault()).to.be.true
            process.env.VINUSWAP_DEFAULT_DISCOUNT = 'Tiered'
            const pre = await Preflight.create()
            const [{ address }] = await ethers.getSigners()
            await expect(deployCommonContracts(pre, [address], [1], address, ['1'], ['1'], address)).to.be.rejectedWith('must be "tiered" or unset')
            expect(pre.record.deployed).to.be.empty
        } finally {
            delete process.env.VINUSWAP_DEFAULT_DISCOUNT
        }
    })

    it('envFlag refuses a value it does not know instead of reading it as true', function () {
        const name = 'VINUSWAP_SET_CONTROLLER_DEFAULT'
        try {
            delete process.env[name]
            expect(envFlag(name, true)).to.be.true
            process.env[name] = 'False'
            expect(envFlag(name, true)).to.be.false
            process.env[name] = 'yes'
            expect(envFlag(name, false)).to.be.true
            process.env[name] = 'flase'
            expect(() => envFlag(name, true)).to.throw('must be true or false')
        } finally {
            delete process.env[name]
        }
    })
})
