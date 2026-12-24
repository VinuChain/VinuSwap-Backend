// Handover artefacts that need no fork (spec §9.3): the committed standard-JSON verification input reproduces the
// artifact's bytecode under solc 0.8.26, the Safe acceptance template has the fields step 4 requires, and the
// validator has two outcomes: it passes only when every check agrees, and any difference, failed read or error stops
// the handover.
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import { expect } from 'chai'
import { artifacts, ethers } from 'hardhat'
import { BigNumber, utils } from 'ethers'
import { OUT, standardInput } from '../../scripts/limit-orders/verify-input'
import { TEMPLATE_PATH, SELECTORS, EXPECTED, SAFE_ABI, LOG_CHUNK, creationData, deployTxChecks, simulateAcceptance, stateChecks, validateSafeTx } from '../../scripts/limit-orders/handover-lib'
import { advice, runSafeAcceptance } from '../../scripts/limit-orders/safe-acceptance'
import { ProviderError } from 'hardhat/internal/core/providers/errors'
import { HardhatError } from 'hardhat/internal/core/errors'
import { ERRORS } from 'hardhat/internal/core/errors-list'
import { deployStack } from './shared/fixture'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const solc = require('solc')

describe('LimitOrderSettlement handover artefacts', function () {
  this.timeout(600_000)

  it('the committed standard-JSON input is what scripts/limit-orders/verify-input.ts generates', async () => {
    const committed = JSON.parse(fs.readFileSync(OUT, 'utf8'))
    expect(committed).to.deep.equal(await standardInput())
    expect(committed.compilerVersion).to.equal('v0.8.26+commit.8a97fa7a')
    expect(committed.input.settings.evmVersion).to.equal('shanghai')
    expect(committed.input.settings.optimizer).to.deep.equal({ enabled: true, runs: 200 })
  })

  it('recompiling the committed input with solc 0.8.26 reproduces the artifact byte for byte', async () => {
    expect(solc.version()).to.match(/^0\.8\.26\+commit\.8a97fa7a/)
    const committed = JSON.parse(fs.readFileSync(OUT, 'utf8'))
    const out = JSON.parse(solc.compile(JSON.stringify(committed.input)))
    const errors = (out.errors || []).filter((e: any) => e.severity === 'error')
    expect(errors, JSON.stringify(errors)).to.deep.equal([])
    const c = out.contracts['contracts/limit-orders/LimitOrderSettlement.sol'].LimitOrderSettlement
    const art = await artifacts.readArtifact('LimitOrderSettlement')
    expect('0x' + c.evm.bytecode.object).to.equal(art.bytecode)
    expect('0x' + c.evm.deployedBytecode.object).to.equal(art.deployedBytecode)
    expect(c.abi).to.deep.equal(art.abi)
  })

  it('the Safe acceptance template is a value-0 CALL of acceptOwnership() from VinuSafe with no refund', () => {
    const t = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'))
    expect(t.chainId).to.equal(207)
    expect(t.safe).to.equal(EXPECTED.vinuSafe)
    expect(t.data).to.equal(SELECTORS.acceptOwnership)
    expect(t).to.include({ value: '0', operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0' })
    expect(t.gasToken).to.equal('0x0000000000000000000000000000000000000000')
    expect(t.refundReceiver).to.equal('0x0000000000000000000000000000000000000000')
    expect(t.nonceRule).to.match(/VinuSafe\.nonce\(\)/)
  })

  it('the acceptance simulation passes only on empty return data and stops on anything else', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // A real revert on this network: VinuSafe is not the pending owner yet.
    const reverted = await simulateAcceptance(ethers.provider, at)
    expect(reverted.callOk).to.equal(false)
    expect(reverted.problem).to.match(/^eth_call of acceptOwnership\(\) from VinuSafe failed /)
    // A real success once VinuSafe is nominated.
    await (await s.settlement.connect(s.owner).transferOwnership(EXPECTED.vinuSafe)).wait()
    expect(await simulateAcceptance(ethers.provider, at)).to.deep.equal({ callOk: true })
    // Return data, or a result that is not byte data, stops it.
    for (const bad of ['0x01', '0x00', null, undefined, '0x1', '', 'reverted', 1, {}]) {
      const r = await simulateAcceptance({ send: async () => bad }, at)
      expect(r.callOk, String(bad)).to.equal(false)
      expect(r.problem, String(bad)).to.match(/returned .*, expected "0x"$/)
    }
    // So does every error: node reverts (chain 207's -32000 answer, geth's code-3 form), gateway and rate-limit
    // errors that Hardhat raises, and ethers v5 transport failures. None of them can pass.
    const web = new utils.Logger('web/5.8.0')
    const requestBody = JSON.stringify({ method: 'eth_call', params: [{ to: at, data: SELECTORS.acceptOwnership }, 'latest'], id: 1, jsonrpc: '2.0' })
    const errors = [
      new ProviderError('execution reverted', -32000),
      Object.assign(new ProviderError('execution reverted: Ownable2Step: caller is not the new owner', 3), { data: '0x08c379a0' }),
      new HardhatError(ERRORS.NETWORK.INVALID_JSON_RESPONSE, { response: '<html>upstream: execution reverted</html>' }),
      new ProviderError('Too Many Requests error received from rpc.example', -32005),
      new ProviderError('revert: upstream gateway rejected the request', -32603),
      web.makeError('bad response', utils.Logger.errors.SERVER_ERROR, { status: 429, body: '{"error":"too many requests"}', requestBody, requestMethod: 'POST', url: 'https://rpc.example' }),
      web.makeError('timeout', utils.Logger.errors.TIMEOUT, { requestBody, requestMethod: 'POST', timeout: 120000, url: 'https://rpc.example' }),
      'a string thrown',
    ]
    for (const e of errors) {
      const r = await simulateAcceptance({ send: async () => Promise.reject(e) }, at)
      expect(r.callOk, String(e)).to.equal(false)
      expect(r.problem, String(e)).to.match(/ failed \(/)
    }
    // It runs at the block it is given.
    let params: unknown[] = []
    await simulateAcceptance({ send: async (_m, p) => ((params = p), '0x') }, at, '0x96')
    expect(params[1]).to.equal('0x96')
  })

  it('a deploy transaction that is not this settlement\'s audited creation is a problem', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // Its own creation: the sender and the input (local addresses and owner, not the chain-207 constructor arguments)
    // differ, and the block is known.
    const own = await deployTxChecks(ethers.provider, at, s.settlement.deployTransaction.hash)
    expect(own.block).to.equal((await s.settlement.deployTransaction.wait()).blockNumber)
    expect(own.problems).to.deep.equal([
      `deploy transaction sent by ${s.owner.address}, not the Deployer EOA`,
      'deploy transaction input != audited creation code + expected constructor arguments',
    ])
    // Another contract's creation, a call, and an unknown hash.
    const other = await deployTxChecks(ethers.provider, at, s.tokenA.deployTransaction.hash)
    expect(other.problems).to.include(`deploy transaction created ${s.tokenA.address}, not ${at}`)
    const call = (await (await s.settlement.connect(s.owner).pause()).wait()).transactionHash
    expect((await deployTxChecks(ethers.provider, at, call)).problems).to.include('deploy transaction is not a contract creation')
    const unknown = utils.hexZeroPad('0x01', 32)
    expect(await deployTxChecks(ethers.provider, at, unknown)).to.deep.equal({ problems: [`deploy transaction ${unknown} not found`] })
    // A missing or malformed hash is refused before any check runs.
    for (const bad of [undefined, '', '0x1234']) {
      await deployTxChecks(ethers.provider, at, bad as any).then(
        () => expect.fail(`accepted ${bad}`),
        (e) => expect(e.message).to.match(/set LO_DEPLOY_TX/)
      )
    }
  })

  it('the operator advice is nothing on a pass and STOP on any problem', () => {
    expect(advice({ ok: true, problems: [] }, false)).to.equal(undefined)
    expect(advice({ ok: true, problems: [] }, true)).to.equal(undefined)
    expect(advice({ ok: false, problems: ['x'] }, false)).to.match(/^STOP: a pre-accept check failed\. Do not sign or execute\./)
    expect(advice({ ok: false, problems: ['x'] }, true)).to.match(/^STOP: a post-acceptance check failed\. Do not publish and do not unpause\./)
  })

  // A scripted chain-207 view: the audited runtime at AT, created by TX from the Deployer EOA with the audited input in
  // block 100, and read answers each test overrides. A function answer may throw, as an RPC failure would.
  const AT = '0x00000000000000000000000000000000000000A7'
  const TX = utils.hexZeroPad('0x07', 32)
  const timeout = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
  const accepted = { owner: EXPECTED.vinuSafe, pendingOwner: ethers.constants.AddressZero }
  async function chain(over: Record<string, any> = {}) {
    const art = await artifacts.readArtifact('LimitOrderSettlement')
    const lo = new utils.Interface(art.abi)
    const safeI = new utils.Interface(SAFE_ABI)
    const a: Record<string, any> = {
      tx: { hash: TX, from: EXPECTED.deployer, to: null, data: await creationData() },
      receipt: { contractAddress: AT, status: 1, blockNumber: 100 },
      code: art.deployedBytecode,
      blockNumber: 150,
      ROUTER: EXPECTED.router, WVC: EXPECTED.wvc, FACTORY: EXPECTED.factory, DEPLOY_BLOCK: 100,
      owner: EXPECTED.deployer, pendingOwner: EXPECTED.vinuSafe, paused: true, nextOrderId: 1,
      logs: () => [], nonce: 5, safeTxHash: utils.hexZeroPad('0x5afe', 32), acceptance: '0x',
      ...over,
    }
    const v = (k: string, ...args: any[]) => (typeof a[k] === 'function' ? a[k](...args) : a[k])
    const provider: any = {
      _isProvider: true,
      getTransaction: async () => v('tx'),
      getTransactionReceipt: async () => v('receipt'),
      getCode: async () => v('code'),
      getBlockNumber: async () => v('blockNumber'),
      getLogs: async (f: any) => v('logs', f),
      send: async (_m: string, params: unknown[]) => ((provider.lastSend = params), v('acceptance')),
      call: async (t: any) => {
        if (utils.getAddress(t.to) === EXPECTED.vinuSafe) {
          const f = safeI.getFunction(t.data.slice(0, 10))
          return safeI.encodeFunctionResult(f, [v(f.name === 'nonce' ? 'nonce' : 'safeTxHash')])
        }
        const f = lo.getFunction(t.data.slice(0, 10))
        return lo.encodeFunctionResult(f, [v(f.name)])
      },
    }
    return provider
  }
  const file = () => ({ ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), to: AT, nonce: '5', safeTxHash: utils.hexZeroPad('0x5afe', 32) })

  it('the state checks report every difference as a problem, in either phase', async () => {
    // The scripted chain passes as it stands, in each phase, so each case below changes only what it tests.
    expect((await stateChecks(await chain(), AT, TX, 'pre-accept')).problems).to.deep.equal([])
    expect((await stateChecks(await chain(accepted), AT, TX, 'post-accept')).problems).to.deep.equal([])
    const log = { address: AT, topics: [], data: '0x' }
    const pre: [Record<string, any>, string[]][] = [
      [{ tx: { hash: TX, from: EXPECTED.deployer, to: null, data: '0x00' } }, ['deploy transaction input != audited creation code + expected constructor arguments']],
      [{ tx: { hash: TX, from: EXPECTED.router, to: null, data: await creationData() } }, [`deploy transaction sent by ${EXPECTED.router}, not the Deployer EOA`]],
      [{ tx: { hash: TX, from: EXPECTED.deployer, to: AT, data: await creationData() } }, ['deploy transaction is not a contract creation']],
      [{ receipt: { contractAddress: EXPECTED.router, status: 1, blockNumber: 100 } }, [`deploy transaction created ${EXPECTED.router}, not ${AT}`]],
      [{ tx: null }, [`deploy transaction ${TX} not found`]],
      // No code, or other code: the getters may not exist, so the checks stop there.
      [{ code: '0x' }, ['runtime code differs from the artifact']],
      [{ code: '0x', receipt: { contractAddress: AT, status: 0, blockNumber: 100 } }, ['deploy transaction reverted', 'runtime code differs from the artifact']],
      [{ code: '0x6000' }, ['runtime code differs from the artifact']],
      [{ ROUTER: EXPECTED.wvc }, ['ROUTER()']],
      [{ WVC: EXPECTED.router, FACTORY: EXPECTED.router }, ['WVC()', 'FACTORY()']],
      [{ DEPLOY_BLOCK: 99 }, ["DEPLOY_BLOCK() 99 != the deploy transaction's block 100"]],
      // The other phase's ownership, or no nomination yet, stops the pre-accept checks.
      [accepted, ['owner() != Deployer EOA', 'pendingOwner() != VinuSafe']],
      [{ pendingOwner: ethers.constants.AddressZero }, ['pendingOwner() != VinuSafe']],
      [{ owner: EXPECTED.router }, ['owner() != Deployer EOA']],
      [{ paused: false }, ['paused() != true']],
      [{ nextOrderId: 2 }, ['nextOrderId() == 2, expected 1']],
      [{ blockNumber: 100 + 2 * LOG_CHUNK, logs: (f: any) => (f.fromBlock === 100 + LOG_CHUNK ? [log] : []) }, ['1 Unpaused/OrderPlaced log(s) since the deploy block']],
    ]
    for (const [over, problems] of pre) {
      expect((await stateChecks(await chain(over), AT, TX, 'pre-accept')).problems, JSON.stringify(over)).to.deep.equal(problems)
    }
    const post: [Record<string, any>, string[]][] = [
      [{}, ['owner() != VinuSafe', 'pendingOwner() != 0']], // the acceptance has not executed
      [{ ...accepted, owner: EXPECTED.deployer }, ['owner() != VinuSafe']],
      [{ ...accepted, paused: false, logs: () => [log] }, ['paused() != true', '1 Unpaused/OrderPlaced log(s) since the deploy block']],
      [{ ...accepted, tx: { hash: TX, from: EXPECTED.deployer, to: null, data: '0x00' } }, ['deploy transaction input != audited creation code + expected constructor arguments']],
    ]
    for (const [over, problems] of post) {
      const p = await chain(over)
      expect((await stateChecks(p, AT, TX, 'post-accept')).problems, JSON.stringify(over)).to.deep.equal(problems)
      // The CLI's post-accept run is the same checks, and it stops on them.
      const cli = await runSafeAcceptance(p, { settlement: AT, deployTx: TX, phase: 'post-accept' })
      expect(cli).to.deep.include({ ok: false, problems })
      expect(advice(cli, true)).to.match(/^STOP/)
    }
  })

  it('a read that fails stops every check: nothing found before it can be lost and nothing can pass', async () => {
    const fail = () => { throw timeout() }
    const reads = ['tx', 'receipt', 'code', 'blockNumber', 'logs', 'ROUTER', 'WVC', 'FACTORY', 'DEPLOY_BLOCK', 'owner', 'pendingOwner', 'paused', 'nextOrderId']
    for (const k of reads) {
      // Alone, and after a difference has been found.
      for (const extra of [{}, { tx: { hash: TX, from: EXPECTED.router, to: null, data: '0x00' } }]) {
        if (k === 'tx' && Object.keys(extra).length) continue
        const over = { ...extra, [k]: fail }
        await stateChecks(await chain(over), AT, TX, 'pre-accept').then(() => expect.fail(`${k}: passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
        await runSafeAcceptance(await chain({ ...accepted, ...over }), { settlement: AT, deployTx: TX, phase: 'post-accept' })
          .then(() => expect.fail(`${k}: post-accept passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
        await validateSafeTx(await chain(over), file(), AT, { deployTx: TX }).then(() => expect.fail(`${k}: validation passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
      }
    }
    // The Safe's nonce and safeTxHash reads too.
    for (const k of ['nonce', 'safeTxHash']) {
      await validateSafeTx(await chain({ [k]: fail }), file(), AT, { deployTx: TX }).then(() => expect.fail(`${k}: passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
    }
  })

  it('the Safe file validation passes only when every field, the nonce, the state and the simulation agree', async () => {
    const clean = await chain()
    const ok = await validateSafeTx(clean, file(), AT, { deployTx: TX })
    expect(ok).to.deep.include({ ok: true, problems: [], callOk: true, safeNonce: '5' })
    // The acceptance is simulated at the block the state was read at.
    expect(clean.lastSend[1]).to.equal(utils.hexValue(150))
    expect(ok.state).to.deep.include({ block: 150 })
    // A state problem, a simulation that does not pass, or both: each stops it.
    const reverting = () => { throw new ProviderError('execution reverted', -32000) }
    const cases: [Record<string, any>, RegExp[]][] = [
      [{ acceptance: reverting }, [/^eth_call of acceptOwnership\(\) from VinuSafe failed \(-32000\)/]],
      [{ acceptance: '0x01' }, [/returned "0x01", expected "0x"/]],
      [{ pendingOwner: ethers.constants.AddressZero, acceptance: reverting }, [/^pendingOwner\(\) != VinuSafe$/, /failed \(-32000\)/]],
      [{ ...accepted, acceptance: reverting }, [/^owner\(\) != Deployer EOA$/, /^pendingOwner\(\) != VinuSafe$/, /failed \(-32000\)/]],
      [{ receipt: { contractAddress: EXPECTED.router, status: 1, blockNumber: 100 } }, [/^deploy transaction created /]],
      [{ code: '0x6000', acceptance: reverting }, [/^runtime code differs/, /failed \(-32000\)/]],
    ]
    for (const [over, res] of cases) {
      const r = await validateSafeTx(await chain(over), file(), AT, { deployTx: TX })
      expect(r.ok, JSON.stringify(over)).to.equal(false)
      expect(r.problems, JSON.stringify(over)).to.have.length(res.length)
      res.forEach((re, i) => expect(r.problems[i], JSON.stringify(over)).to.match(re))
      expect(advice(r, false)).to.match(/^STOP/)
    }
  })

  it('the Safe file validation stops on a wrong or stale file, including a nonce that moves while it runs', async () => {
    let reads = 0
    const moving = await chain({ nonce: () => BigNumber.from(reads++ === 0 ? 5 : 6) })
    const r = await validateSafeTx(moving, file(), AT, { deployTx: TX })
    expect(r).to.deep.include({ ok: false, problems: ['VinuSafe.nonce() moved from 5 to 6 during validation: regenerate the file'] })
    expect(advice(r, false)).to.match(/^STOP/)
    // Each field that differs from the template, and a stale nonce or hash, is a problem.
    const zero = ethers.constants.AddressZero
    const bad: [Record<string, any>, RegExp][] = [
      [{ chainId: 1 }, /^chainId 1 != 207$/],
      [{ safe: EXPECTED.router }, /^safe: /],
      [{ to: EXPECTED.router }, /^to: /],
      [{ value: '1' }, /^value: 1 != 0$/],
      [{ data: '0x8da5cb5b' }, /^data: /],
      [{ operation: 1 }, /^operation != 0 \(CALL\)$/],
      [{ safeTxGas: '1' }, /^safeTxGas: 1 != 0$/],
      [{ baseGas: '1' }, /^baseGas: 1 != 0$/],
      [{ gasPrice: '1' }, /^gasPrice: 1 != 0$/],
      [{ gasToken: EXPECTED.wvc }, /^gasToken: /],
      [{ refundReceiver: EXPECTED.wvc }, /^refundReceiver: /],
      [{ nonce: '4' }, /^nonce 4 != VinuSafe\.nonce\(\) 5: regenerate the file$/],
      [{ safeTxHash: undefined }, /^safeTxHash missing$/],
      [{ safeTxHash: utils.hexZeroPad('0x01', 32) }, /^safeTxHash 0x0+1 != /],
    ]
    expect(zero).to.equal(file().gasToken)
    for (const [over, re] of bad) {
      const v = await validateSafeTx(await chain(), { ...file(), ...over }, AT, { deployTx: TX })
      expect(v.ok, JSON.stringify(over)).to.equal(false)
      expect(v.problems.join('\n'), JSON.stringify(over)).to.match(new RegExp(re.source, 'm'))
    }
    // A field that cannot even be encoded never passes: it is a problem or the run stops with an error.
    for (const malformed of [{ nonce: undefined }, { nonce: 'invalid' }, { data: '0x7' }, { value: undefined }, { operation: '0' }]) {
      const out = await validateSafeTx(await chain(), { ...file(), ...malformed }, AT, { deployTx: TX }).catch((e: Error) => e)
      if (out instanceof Error) continue
      expect(out.ok, JSON.stringify(malformed)).to.equal(false)
    }
  })
})
