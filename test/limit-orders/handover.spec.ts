// Handover artefacts that need no fork (spec §9.3): the committed standard-JSON verification input reproduces the
// artifact's bytecode under solc 0.8.26, the Safe acceptance template has the fields step 4 requires, and the
// validator has two outcomes: it passes only when every check agrees, and any difference, failed read or error stops
// the handover. The strict reader's own formats are in strict-rpc.spec.ts.
// The fork rehearsal of the whole handover is handover.fork.spec.ts.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'chai'
import { artifacts, ethers, network } from 'hardhat'
import { utils } from 'ethers'
import { OUT, standardInput } from '../../scripts/limit-orders/verify-input'
import { TEMPLATE_PATH, SELECTORS, EXPECTED, SAFE_ABI, LOG_CHUNK, creationData, deployTxChecks, simulateAcceptance, stateChecks, validateSafeTx } from '../../scripts/limit-orders/handover-lib'
import { advice, runSafeAcceptance } from '../../scripts/limit-orders/safe-acceptance'
import { StrictReader, eip1193Transport } from '../../scripts/limit-orders/strict-rpc'
import { ProviderError } from 'hardhat/internal/core/providers/errors'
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

  // The local Hardhat network through the same strict reader the CLI uses.
  const local = () => new StrictReader(eip1193Transport(network.provider))

  // A scripted chain-207 node, answering raw JSON-RPC: the audited runtime at AT, created by TX from the Deployer EOA
  // with the audited input in block 100 (the constructor's OwnershipTransferred(0, Deployer EOA) log), VinuSafe
  // nominated in block 120, and the snapshot at block 150. Each test overrides only what it tests; a function answer
  // may throw, as a failed request would. `seen` records the block every state read named and every log filter.
  const AT = '0x00000000000000000000000000000000000000A7'
  const TX = utils.hexZeroPad('0x07', 32)
  const H = (n: number) => utils.hexZeroPad(utils.hexValue(n), 32)
  const PIN = { blockHash: H(150), requireCanonical: true }
  const timeout = () => Object.assign(new Error('timeout'), { code: 'TIMEOUT' })
  const zero = ethers.constants.AddressZero
  let lo: utils.Interface
  const topic = (e: string) => lo.getEventTopic(e)
  const ownership = (event: string, from: string, to: string, block: number) => ({
    address: AT, topics: [topic(event), utils.hexZeroPad(from, 32), utils.hexZeroPad(to, 32)], data: '0x', blockNumber: utils.hexValue(block), transactionHash: H(9000 + block), removed: false,
  })
  let EVENTS: any[]
  let ACCEPTED: Record<string, any>
  before(async () => {
    lo = new utils.Interface((await artifacts.readArtifact('LimitOrderSettlement')).abi)
    EVENTS = [ownership('OwnershipTransferred', zero, EXPECTED.deployer, 100), ownership('OwnershipTransferStarted', EXPECTED.deployer, EXPECTED.vinuSafe, 120)]
    ACCEPTED = { owner: EXPECTED.vinuSafe, pendingOwner: zero, events: [...EVENTS, ownership('OwnershipTransferred', EXPECTED.deployer, EXPECTED.vinuSafe, 140)] }
  })
  async function chain(over: Record<string, any> = {}) {
    const art = await artifacts.readArtifact('LimitOrderSettlement')
    const safeI = new utils.Interface(SAFE_ABI)
    const a: Record<string, any> = {
      chainId: 207,
      tx: { hash: TX, from: EXPECTED.deployer.toLowerCase(), to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) },
      receipt: { transactionHash: TX, contractAddress: AT.toLowerCase(), status: '0x1', blockNumber: '0x64', blockHash: H(100) },
      code: art.deployedBytecode,
      blockNumber: 150,
      blockHash: (n: number) => H(n),
      ROUTER: EXPECTED.router, WVC: EXPECTED.wvc, FACTORY: EXPECTED.factory, DEPLOY_BLOCK: 100,
      owner: EXPECTED.deployer, pendingOwner: EXPECTED.vinuSafe, paused: true, nextOrderId: 1,
      events: EVENTS, nonce: 5, safeTxHash: utils.hexZeroPad('0x5afe', 32), acceptance: '0x',
      ...over,
    }
    const v = (k: string, ...args: any[]) => (typeof a[k] === 'function' ? a[k](...args) : a[k])
    const seen = { blocks: [] as unknown[], logs: [] as any[], calls: 0 }
    const transport = {
      async request(method: string, params: any[]): Promise<unknown> {
        switch (method) {
          case 'eth_chainId': return utils.hexValue(v('chainId'))
          case 'eth_blockNumber': return utils.hexValue(v('blockNumber'))
          case 'eth_getBlockByNumber': return { number: params[0], hash: v('blockHash', Number(params[0])) }
          case 'eth_getTransactionByHash': return v('tx')
          case 'eth_getTransactionReceipt': return v('receipt')
          case 'eth_getCode': seen.blocks.push(params[1]); return v('code')
          case 'eth_getLogs': {
            const f = params[0]
            seen.logs.push(f)
            if (a.logs) return a.logs(f)
            return v('events').filter((l: any) => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock) && f.topics[0].includes(l.topics[0]))
          }
          case 'eth_call': {
            const [t, block] = params
            seen.blocks.push(block)
            seen.calls++
            if (t.data === SELECTORS.acceptOwnership && t.from === EXPECTED.vinuSafe) return v('acceptance')
            if (utils.getAddress(t.to) === EXPECTED.vinuSafe) {
              const f = safeI.getFunction(t.data.slice(0, 10))
              return safeI.encodeFunctionResult(f, [v(f.name === 'nonce' ? 'nonce' : 'safeTxHash')])
            }
            const f = lo.getFunction(t.data.slice(0, 10))
            return lo.encodeFunctionResult(f, [v(f.name)])
          }
        }
        throw new Error(`unexpected ${method}`)
      },
    }
    return { r: new StrictReader(transport), seen }
  }
  const file = () => ({ ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), to: AT, nonce: '5', safeTxHash: utils.hexZeroPad('0x5afe', 32) })
  const template = () => JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'))
  const snap150 = { number: 150, hash: H(150) }

  it('the acceptance simulation passes only on empty return data at the given block and stops on anything else', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // A real revert on this network: VinuSafe is not the pending owner yet.
    const reverted = await simulateAcceptance(local(), at, await local().block())
    expect(reverted.callOk).to.equal(false)
    expect(reverted.problem).to.match(/^eth_call of acceptOwnership\(\) from VinuSafe failed /)
    // A real success once VinuSafe is nominated.
    await (await s.settlement.connect(s.owner).transferOwnership(EXPECTED.vinuSafe)).wait()
    expect(await simulateAcceptance(local(), at, await local().block())).to.deep.equal({ callOk: true })
    // Return data, a malformed answer, or any error stops it; it ran at the snapshot block, by hash.
    const cases: [unknown, RegExp][] = [
      ['0x01', /returned 0x01, expected 0x$/],
      ['0x00', /returned 0x00, expected 0x$/],
      ...[null, '0x1', '', 'reverted', 1, {}].map((bad) => [bad, /failed \(RPC_MALFORMED\): eth_call: .* is not byte data/] as [unknown, RegExp]),
      ...[new ProviderError('execution reverted', -32000), new ProviderError('Too Many Requests', -32005), timeout()].map((e) => [() => { throw e }, / failed \(/] as [unknown, RegExp]),
    ]
    for (const [acceptance, re] of cases) {
      const c = await chain({ acceptance })
      const r = await simulateAcceptance(c.r, AT, snap150)
      expect(r.callOk, String(acceptance)).to.equal(false)
      expect(r.problem, String(acceptance)).to.match(re)
      expect(c.seen.blocks).to.deep.equal([PIN])
    }
  })

  it('a deploy transaction that is not this settlement\'s audited, canonical creation is a problem', async () => {
    const s = await deployStack()
    const at = s.settlement.address
    // Its own creation: the sender and the input (local addresses and owner, not the chain-207 constructor arguments)
    // differ, and the block is known.
    const own = await deployTxChecks(local(), at, s.settlement.deployTransaction.hash)
    expect(own.block).to.equal((await s.settlement.deployTransaction.wait()).blockNumber)
    expect(own.problems).to.deep.equal([
      `deploy transaction sent by ${s.owner.address}, not the Deployer EOA`,
      'deploy transaction input != audited creation code + expected constructor arguments',
    ])
    // Another contract's creation, a call, and an unknown hash.
    const other = await deployTxChecks(local(), at, s.tokenA.deployTransaction.hash)
    expect(other.problems).to.include(`deploy transaction created ${s.tokenA.address}, not ${at}`)
    const call = (await (await s.settlement.connect(s.owner).pause()).wait()).transactionHash
    expect((await deployTxChecks(local(), at, call)).problems).to.include('deploy transaction is not a contract creation')
    const unknown = utils.hexZeroPad('0x01', 32)
    expect(await deployTxChecks(local(), at, unknown)).to.deep.equal({ problems: [`deploy transaction ${unknown} not found`] })
    // A missing or malformed hash is refused before any check runs.
    for (const bad of [undefined, '', '0x1234']) {
      await deployTxChecks(local(), at, bad as any).then(
        () => expect.fail(`accepted ${bad}`),
        (e) => expect(e.message).to.match(/set LO_DEPLOY_TX/)
      )
    }
    // The node's answers must be the transaction asked for, agree on its block, and that block must be canonical.
    expect((await deployTxChecks((await chain()).r, AT, TX)).problems).to.deep.equal([])
    const other32 = utils.hexZeroPad('0x08', 32)
    const tx = { hash: TX, from: EXPECTED.deployer.toLowerCase(), to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) }
    const identity: [Record<string, any>, string[]][] = [
      [{ tx: { ...tx, hash: other32 } }, [`the transaction lookup for ${TX} returned ${other32}`]],
      [{ receipt: { transactionHash: other32, contractAddress: AT, status: '0x1', blockNumber: '0x64', blockHash: H(100) } }, [`the receipt lookup for ${TX} returned ${other32}`]],
      [{ tx: { ...tx, blockNumber: '0x65', blockHash: H(101) } }, ['the deploy transaction and its receipt disagree on the block']],
      [{ tx: { ...tx, blockNumber: null, blockHash: null } }, ['the deploy transaction and its receipt disagree on the block']],
      [{ blockHash: (n: number) => (n === 100 ? H(100100) : H(n)) }, ["the deploy transaction's block 100 is not the canonical block at that height"]],
    ]
    for (const [over, problems] of identity) {
      expect((await deployTxChecks((await chain(over)).r, AT, TX)).problems, JSON.stringify(over)).to.deep.equal(problems)
    }
  })

  it('the operator advice is nothing on a pass and STOP on any problem', () => {
    expect(advice({ ok: true, problems: [] }, false)).to.equal(undefined)
    expect(advice({ ok: true, problems: [] }, true)).to.equal(undefined)
    const pre = advice({ ok: false, problems: ['x'] }, false)!
    expect(pre).to.match(/^STOP: a pre-accept check failed\. Do not sign or execute\. Only if every reason above is /)
    expect(pre).to.match(/Otherwise follow §9\.3 step 4: abandon this deployment/)
    const post = advice({ ok: false, problems: ['x'] }, true)!
    expect(post).to.match(/^STOP: a post-acceptance check failed\. Do not publish and do not unpause\. Only if every reason above is /)
    expect(post).to.match(/Otherwise follow §9\.3 step 4: pause from the Safe if unpaused/)
  })

  it('the state checks report every difference as a problem, in either phase', async () => {
    // The scripted chain passes as it stands, in each phase, so each case below changes only what it tests.
    expect((await stateChecks((await chain()).r, AT, TX, 'pre-accept')).problems).to.deep.equal([])
    expect((await stateChecks((await chain(ACCEPTED)).r, AT, TX, 'post-accept')).problems).to.deep.equal([])
    const placed = { address: AT, topics: [topic('OrderPlaced')], data: '0x', blockNumber: utils.hexValue(100 + LOG_CHUNK + 5), transactionHash: H(7), removed: false }
    const noCtor = 'no OwnershipTransferred(0, Deployer EOA) log in the deploy block: the log scan is incomplete or the constructor did not run'
    const noStart = 'no OwnershipTransferStarted(Deployer EOA, VinuSafe) log since the deploy block: step 3 has not run or the log scan is incomplete'
    const noAccept = 'no OwnershipTransferred(Deployer EOA, VinuSafe) log since the deploy block: the acceptance has not run or the log scan is incomplete'
    let hashReads = 0
    const pre: [Record<string, any>, string[]][] = [
      [{ tx: { hash: TX, from: EXPECTED.deployer, to: null, input: '0x00', blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction input != audited creation code + expected constructor arguments']],
      [{ tx: { hash: TX, from: EXPECTED.router, to: null, input: await creationData(), blockNumber: '0x64', blockHash: H(100) } }, [`deploy transaction sent by ${EXPECTED.router}, not the Deployer EOA`]],
      [{ tx: { hash: TX, from: EXPECTED.deployer, to: AT, input: await creationData(), blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction is not a contract creation']],
      [{ receipt: { transactionHash: TX, contractAddress: EXPECTED.router, status: '0x1', blockNumber: '0x64', blockHash: H(100) } }, [`deploy transaction created ${EXPECTED.router}, not ${AT}`]],
      [{ tx: null }, [`deploy transaction ${TX} not found`]],
      // A snapshot before the deployment: nothing after it can be judged.
      [{ blockNumber: 99 }, ["snapshot block 99 precedes the deploy transaction's block 100"]],
      // No code, or other code: the getters may not exist, so the checks stop there.
      [{ code: '0x' }, ['runtime code differs from the artifact']],
      [{ code: '0x', receipt: { transactionHash: TX, contractAddress: AT, status: '0x0', blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction reverted', 'runtime code differs from the artifact']],
      [{ code: '0x6000' }, ['runtime code differs from the artifact']],
      [{ ROUTER: EXPECTED.wvc }, ['ROUTER()']],
      [{ WVC: EXPECTED.router, FACTORY: EXPECTED.router }, ['WVC()', 'FACTORY()']],
      [{ DEPLOY_BLOCK: 99 }, ["DEPLOY_BLOCK() 99 != the deploy transaction's block 100"]],
      [{ DEPLOY_BLOCK: 151 }, ["DEPLOY_BLOCK() 151 != the deploy transaction's block 100", 'DEPLOY_BLOCK() 151 is after the snapshot block 150']],
      // The other phase's ownership, or no nomination yet, stops the pre-accept checks.
      [ACCEPTED, ['owner() != Deployer EOA', 'pendingOwner() != VinuSafe']],
      [{ pendingOwner: zero, events: EVENTS.slice(0, 1) }, ['pendingOwner() != VinuSafe', noStart]],
      [{ owner: EXPECTED.router }, ['owner() != Deployer EOA']],
      [{ paused: false }, ['paused() != true']],
      [{ nextOrderId: 2 }, ['nextOrderId() == 2, expected 1']],
      [{ blockNumber: 100 + 2 * LOG_CHUNK, events: [...EVENTS, placed] }, ['1 Unpaused/OrderPlaced log(s) since the deploy block']],
      // A node that answers [] for blocks it does not have looks clean: the logs that must exist are missing.
      [{ logs: () => [] }, [noCtor, noStart]],
      [{ events: EVENTS.slice(1) }, [noCtor]],
      // The snapshot block changed hash while the checks ran (a reorg, or a second backend on another branch).
      [{ blockHash: (n: number) => (n === 150 && hashReads++ > 0 ? H(150150) : H(n)) }, [`block 150 changed hash during the checks (${H(150)} then ${H(150150)})`]],
    ]
    for (const [over, problems] of pre) {
      hashReads = 0
      expect((await stateChecks((await chain(over)).r, AT, TX, 'pre-accept')).problems, JSON.stringify(over)).to.deep.equal(problems)
    }
    const post: [Record<string, any>, string[]][] = [
      [{}, ['owner() != VinuSafe', 'pendingOwner() != 0', noAccept]], // the acceptance has not executed
      [{ ...ACCEPTED, owner: EXPECTED.deployer }, ['owner() != VinuSafe']],
      [{ ...ACCEPTED, paused: false, events: [...ACCEPTED.events, { ...placed, topics: [topic('Unpaused')], blockNumber: '0x8c' }] }, ['paused() != true', '1 Unpaused/OrderPlaced log(s) since the deploy block']],
      [{ ...ACCEPTED, tx: { hash: TX, from: EXPECTED.deployer, to: null, input: '0x00', blockNumber: '0x64', blockHash: H(100) } }, ['deploy transaction input != audited creation code + expected constructor arguments']],
      [{ ...ACCEPTED, logs: () => [] }, [noCtor, noAccept]],
    ]
    for (const [over, problems] of post) {
      const c = await chain(over)
      expect((await stateChecks(c.r, AT, TX, 'post-accept')).problems, JSON.stringify(over)).to.deep.equal(problems)
      // The CLI's post-accept run is the same checks, and it stops on them.
      const cli = await runSafeAcceptance((await chain(over)).r, { settlement: AT, deployTx: TX, phase: 'post-accept' })
      expect(cli).to.deep.include({ ok: false, mode: 'post-accept', problems })
      expect(advice(cli, true)).to.match(/^STOP/)
    }
  })

  it('every state read names the snapshot block by hash, and the log scan covers the deploy block to the snapshot', async () => {
    const c = await chain({ blockNumber: 100 + LOG_CHUNK + 50 })
    const s = await stateChecks(c.r, AT, TX, 'pre-accept')
    expect(s.problems).to.deep.equal([])
    const pin = { blockHash: H(100 + LOG_CHUNK + 50), requireCanonical: true }
    expect(c.seen.blocks.length).to.be.greaterThan(8) // code, ROUTER, WVC, FACTORY, DEPLOY_BLOCK, owner, pendingOwner, paused, nextOrderId
    for (const b of c.seen.blocks) expect(b).to.deep.equal(pin)
    const all = ['Unpaused', 'OrderPlaced', 'OwnershipTransferStarted', 'OwnershipTransferred'].map(topic)
    expect(c.seen.logs).to.deep.equal([
      { address: AT, topics: [all], fromBlock: utils.hexValue(100), toBlock: utils.hexValue(100 + LOG_CHUNK - 1) },
      { address: AT, topics: [all], fromBlock: utils.hexValue(100 + LOG_CHUNK), toBlock: utils.hexValue(100 + LOG_CHUNK + 50) },
    ])
    expect(s.reads).to.deep.include({ block: 100 + LOG_CHUNK + 50, blockHash: pin.blockHash })
  })

  it('a read that fails stops every check, carrying the problems found before it, and nothing can pass', async () => {
    const fail = () => { throw timeout() }
    const reads = ['tx', 'receipt', 'code', 'blockNumber', 'blockHash', 'ROUTER', 'WVC', 'FACTORY', 'DEPLOY_BLOCK', 'owner', 'pendingOwner', 'paused', 'nextOrderId', 'logs']
    for (const k of reads) {
      const over = { [k]: fail }
      await stateChecks((await chain(over)).r, AT, TX, 'pre-accept').then(() => expect.fail(`${k}: passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
      await runSafeAcceptance((await chain({ ...ACCEPTED, ...over })).r, { settlement: AT, deployTx: TX, phase: 'post-accept' })
        .then(() => expect.fail(`${k}: post-accept passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
      await validateSafeTx((await chain(over)).r, file(), template(), AT, { deployTx: TX }).then(() => expect.fail(`${k}: validation passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
    }
    for (const k of ['nonce', 'safeTxHash']) {
      await validateSafeTx((await chain({ [k]: fail })).r, file(), template(), AT, { deployTx: TX }).then(() => expect.fail(`${k}: passed`), (e) => expect(e.code, k).to.equal('TIMEOUT'))
    }
    // An unpaused contract seen after acceptance, then a failed read: the STOP still names what was seen.
    const seenThenFail = await runSafeAcceptance((await chain({ ...ACCEPTED, paused: false, nextOrderId: fail })).r, { settlement: AT, deployTx: TX, phase: 'post-accept' }).catch((e) => e)
    expect(seenThenFail).to.be.instanceOf(Error)
    expect(seenThenFail.code).to.equal('TIMEOUT')
    expect(seenThenFail.message).to.equal('timeout [problems found before this failure: paused() != true]')
    // A malformed answer is a failed read too (strict-rpc.spec.ts covers each format).
    await stateChecks((await chain({ paused: () => { throw Object.assign(new Error('eth_call: paused() returned non-canonical data'), { code: 'RPC_MALFORMED' }) } })).r, AT, TX, 'pre-accept')
      .then(() => expect.fail('passed'), (e) => expect(e.code).to.equal('RPC_MALFORMED'))
  })

  it('the Safe file validation passes only when the file, the nonce, the simulation and the state agree, all at one block', async () => {
    const clean = await chain()
    const ok = await validateSafeTx(clean.r, file(), template(), AT, { deployTx: TX })
    expect(ok).to.deep.include({ ok: true, problems: [], callOk: true, safeNonce: '5' })
    expect(ok.state).to.deep.include({ block: 150, blockHash: H(150) })
    for (const b of clean.seen.blocks.slice(0, -1)) expect(b).to.deep.equal(PIN) // the last read is the nonce re-read at the latest block
    const reverting = () => { throw new ProviderError('execution reverted', -32000) }
    const cases: [Record<string, any>, RegExp[]][] = [
      [{ acceptance: reverting }, [/^eth_call of acceptOwnership\(\) from VinuSafe failed \(-32000\)/]],
      [{ acceptance: '0x01' }, [/returned 0x01, expected 0x$/]],
      [{ pendingOwner: zero, events: EVENTS.slice(0, 1), acceptance: reverting }, [/failed \(-32000\)/, /^pendingOwner\(\) != VinuSafe$/, /^no OwnershipTransferStarted/]],
      [{ ...ACCEPTED, acceptance: reverting }, [/failed \(-32000\)/, /^owner\(\) != Deployer EOA$/, /^pendingOwner\(\) != VinuSafe$/]],
      [{ receipt: { transactionHash: TX, contractAddress: EXPECTED.router, status: '0x1', blockNumber: '0x64', blockHash: H(100) } }, [/^deploy transaction created /]],
      [{ code: '0x6000', acceptance: reverting }, [/failed \(-32000\)/, /^runtime code differs/]],
      [{ nonce: 6 }, [/^nonce 5 != VinuSafe\.nonce\(\) 6: regenerate the file$/]],
      [{ safeTxHash: utils.hexZeroPad('0x01', 32) }, [/^safeTxHash 0x0*5afe != 0x0+1$/]],
    ]
    for (const [over, res] of cases) {
      const r = await validateSafeTx((await chain(over)).r, file(), template(), AT, { deployTx: TX })
      expect(r.ok, JSON.stringify(over)).to.equal(false)
      expect(r.problems, JSON.stringify(over)).to.have.length(res.length)
      res.forEach((re, i) => expect(r.problems[i], JSON.stringify(over)).to.match(re))
      expect(advice(r, false)).to.match(/^STOP/)
    }
    // A Safe transaction mined while the checks ran makes the file stale.
    let reads = 0
    const moving = await validateSafeTx((await chain({ nonce: () => (reads++ < 1 ? 5 : 6) })).r, file(), template(), AT, { deployTx: TX })
    expect(moving).to.deep.include({ ok: false, problems: ['VinuSafe.nonce() moved from 5 to 6 during validation: regenerate the file'] })
  })

  it('the Safe file must match its schema exactly, checked before any chain read', async () => {
    const bad: [Record<string, any>, RegExp][] = [
      [{ chainId: 1 }, /^chainId 1 != 207$/],
      [{ chainId: '207' }, /^chainId "207" != 207$/],
      [{ safe: EXPECTED.router }, /^safe: /],
      [{ safe: [EXPECTED.vinuSafe] }, /^safe is not an address string: /],
      [{ to: EXPECTED.router }, /^to: /],
      [{ to: AT.slice(0, 41) }, /^to is not an address string/],
      [{ value: '1' }, /^value: 1 != 0$/],
      [{ value: 0 }, /^value is not a decimal string: 0$/],
      [{ value: [0] }, /^value is not a decimal string/],
      [{ value: '00' }, /^value is not a decimal string/],
      [{ data: '0x8da5cb5b' }, /^data: /],
      [{ data: '0x7' }, /^data is not a hex byte string/],
      [{ operation: 1 }, /^operation 1 != 0 \(CALL\)$/],
      [{ operation: '0' }, /^operation "0" != 0 \(CALL\)$/],
      [{ safeTxGas: '1' }, /^safeTxGas: 1 != 0$/],
      [{ baseGas: 0 }, /^baseGas is not a decimal string/],
      [{ gasPrice: '1' }, /^gasPrice: 1 != 0$/],
      [{ gasToken: EXPECTED.wvc }, /^gasToken: /],
      [{ refundReceiver: EXPECTED.wvc }, /^refundReceiver: /],
      [{ nonce: 5 }, /^nonce is not a decimal string/],
      [{ nonce: 'invalid' }, /^nonce is not a decimal string/],
      [{ safeTxHash: undefined }, /^safeTxHash missing$/],
      [{ safeTxHash: '0x01' }, /^safeTxHash is not a 32-byte hex string/],
      [{ description: 'sign me' }, /^description differs from the template$/],
      [{ nonceRule: undefined }, /^nonceRule missing$/],
      [{ extra: 1 }, /^unknown key extra$/],
    ]
    for (const [over, re] of bad) {
      const c = await chain()
      const v = await validateSafeTx(c.r, JSON.parse(JSON.stringify({ ...file(), ...over })), template(), AT, { deployTx: TX })
      expect(v.ok, JSON.stringify(over)).to.equal(false)
      expect(v.problems.join('\n'), JSON.stringify(over)).to.match(new RegExp(re.source, 'm'))
      expect(c.seen.calls, JSON.stringify(over)).to.equal(0)
    }
    for (const notObject of [null, [], 'x', 1]) {
      expect((await validateSafeTx((await chain()).r, notObject, template(), AT, { deployTx: TX })).problems).to.deep.equal(['the Safe file is not a JSON object'])
    }
  })

  it('the CLI refuses an empty LO_SAFE_TX and says whether it generated or validated a file', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-cli-'))
    try {
      const out = path.join(tmp, 'gen.json')
      await runSafeAcceptance((await chain()).r, { settlement: AT, deployTx: TX, safeTx: '', out }).then(
        () => expect.fail('accepted an empty LO_SAFE_TX'),
        (e) => expect(e.message).to.match(/LO_SAFE_TX is set but empty/)
      )
      expect(fs.existsSync(out)).to.equal(false)
      const gen = await runSafeAcceptance((await chain()).r, { settlement: AT, deployTx: TX, out })
      expect(gen).to.deep.include({ ok: true, mode: 'generated', file: out })
      const val = await runSafeAcceptance((await chain()).r, { settlement: AT, deployTx: TX, safeTx: out })
      expect(val).to.deep.include({ ok: true, mode: 'validated', file: out })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
