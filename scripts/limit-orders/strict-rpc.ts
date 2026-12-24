// Strict JSON-RPC reads for the §9.3 handover checks (handover-lib.ts, deploy.ts, safe-acceptance.ts).
//
// Every read the validator makes goes through StrictReader, and anything it cannot vouch for throws, so an erroring or
// malformed RPC answer stops the check instead of passing it (handover-lib adds the checks for a node that is behind
// the deployment or inconsistent within a run):
//   - over HTTP, a response must be HTTP 200 with one JSON-RPC 2.0 object carrying the request's id, no `error` member
//     and a `result` member;
//   - every result must have the exact shape and format the method defines (quantities, 20- and 32-byte hex, byte data);
//   - a view call's return data must be the canonical ABI encoding of its decoded value (so a bool is 0 or 1, an address
//     has 12 zero bytes in front, and empty, short or oversized data is refused);
//   - state reads (eth_call, eth_getCode) name their block by hash with requireCanonical (EIP-1898), never `latest`.
// It cannot detect an RPC that lies consistently: see docs/limit-orders/handover/README.md.
import http from 'http'
import https from 'https'
import { utils } from 'ethers'

export interface Transport {
  request(method: string, params: unknown[]): Promise<unknown>
}

/// A JSON-RPC endpoint over HTTP(S). The URL can hold credentials, so errors never include it or any part of it, even
/// when the endpoint echoes it back: a body that is not a JSON-RPC answer is never shown, a node's error and a
/// transport error are shown with every part of the URL redacted, and a malformed or out-of-range endpoint-supplied
/// value is shown only as its kind or length (see shown()). Well-formed values (hashes, addresses, return data) can
/// appear in a check's problems: they are the diagnostics.
export function httpTransport(url: string, timeoutMs = 30_000): Transport {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw Object.assign(new Error('invalid RPC URL'), { code: 'RPC_URL' }) // Node's own error carries the input
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error('RPC URL must be http or https'), { code: 'RPC_URL' })
  const lib = u.protocol === 'http:' ? http : https
  // The host too (some providers put the key in a subdomain), and each path segment and query value on its own.
  const parts = [...u.pathname.split('/'), ...[...u.searchParams.values()]]
  const secrets = [u.href, u.host + u.pathname, u.host, u.hostname, u.pathname.length > 1 ? u.pathname : '', u.search, u.username, u.password, ...parts]
    .flatMap((x) => [x, safeDecode(x)])
    .filter((x) => x.length > 1)
    .sort((a, b) => b.length - a.length)
  const scrub = (text: string) => secrets.reduce((t, x) => t.split(x).join('<redacted>'), text).slice(0, 160)
  let nextId = 1
  const post = (body: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = lib.request(
        { hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: 'POST', auth: u.username ? `${safeDecode(u.username)}:${safeDecode(u.password)}` : undefined, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: timeoutMs },
        (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (c) => (text += c))
          res.on('error', reject)
          res.on('aborted', () => reject(new Error('response aborted')))
          res.on('end', () => (res.complete ? resolve({ status: res.statusCode ?? 0, text }) : reject(new Error('response ended before it was complete'))))
        }
      )
      req.on('timeout', () => req.destroy(new Error('request timed out')))
      req.on('error', reject)
      req.end(body)
    })
  return {
    async request(method, params) {
      const id = nextId++
      let status: number
      let text: string
      try {
        ;({ status, text } = await post(JSON.stringify({ jsonrpc: '2.0', id, method, params })))
      } catch (e: any) {
        throw rpcError(method, `request failed: ${scrub(String(e?.message ?? e))}`, typeof e?.code === 'string' ? e.code : 'RPC_TRANSPORT')
      }
      // A body that is not a JSON-RPC answer is never shown: only its size (it can echo the request URL in any form).
      if (status !== 200) throw rpcError(method, `HTTP ${status} (${text.length}-byte body not shown)`)
      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        throw rpcError(method, `response is not JSON (${text.length}-byte body not shown)`)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw rpcError(method, 'response is not one JSON-RPC object')
      if (body.jsonrpc !== '2.0') throw rpcError(method, 'response is not JSON-RPC 2.0')
      if (body.id !== id) throw rpcError(method, `response id ${shown(body.id)} != request id ${id}`)
      if ('error' in body) throw rpcError(method, `error ${scrub(JSON.stringify(body.error) ?? 'null')}`, typeof body.error?.code === 'number' ? body.error.code : 'RPC_ERROR')
      if (!('result' in body)) throw rpcError(method, 'response has no result')
      return body.result
    },
  }
}

/// An EIP-1193 provider, such as the in-process Hardhat network of the fork rehearsal (answers from the local node).
export function eip1193Transport(p: { request(args: { method: string; params?: unknown[] }): Promise<unknown> }): Transport {
  return {
    async request(method, params) {
      const result = await p.request({ method, params })
      if (result === undefined) throw rpcError(method, 'response has no result')
      return result
    },
  }
}

function safeDecode(x: string) {
  try {
    return decodeURIComponent(x)
  } catch {
    return x
  }
}

function rpcError(method: string, detail: string, code?: unknown) {
  return Object.assign(new Error(`${method}: ${detail}`), { code: code ?? 'RPC_MALFORMED' })
}

const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/
const DATA = /^0x([0-9a-fA-F]{2})*$/
const HASH = /^0x[0-9a-fA-F]{64}$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

export interface Snapshot {
  number: number
  hash: string
}
export interface TxRecord {
  hash: string
  from: string
  to: string | null
  input: string
  blockNumber: number | null
  blockHash: string | null
}
export interface ReceiptRecord {
  transactionHash: string
  contractAddress: string | null
  status: number
  blockNumber: number
  blockHash: string
}
export interface LogRecord {
  address: string
  topics: string[]
  data: string
  blockNumber: number
  blockHash: string
  logIndex: number
  transactionHash: string
}

export class StrictReader {
  constructor(readonly transport: Transport) {}

  // Every block hash this reader has seen, with its height. One hash names one block, so an answer that gives a hash
  // a second height is inconsistent and stops the run, whichever method gave it.
  private readonly heights = new Map<string, number>()
  private sawBlock(what: string, blockHash: string, n: number) {
    const was = this.heights.get(blockHash.toLowerCase())
    if (was !== undefined && was !== n) throw rpcError(what, `block hash ${blockHash} names both block ${was} and block ${n}`)
    this.heights.set(blockHash.toLowerCase(), n)
  }

  private async get(method: string, params: unknown[]): Promise<unknown> {
    return this.transport.request(method, params)
  }

  async chainId(): Promise<number> {
    return quantity('eth_chainId', await this.get('eth_chainId', []))
  }

  async blockNumber(): Promise<number> {
    return quantity('eth_blockNumber', await this.get('eth_blockNumber', []))
  }

  /// The block at `n` (latest when omitted): its number and hash, the snapshot every state read is pinned to.
  async block(n?: number): Promise<Snapshot> {
    const at = n ?? (await this.blockNumber())
    const b: any = await this.get('eth_getBlockByNumber', [utils.hexValue(at), false])
    if (!b || typeof b !== 'object') throw rpcError('eth_getBlockByNumber', `block ${at} not found`)
    const number = quantity('eth_getBlockByNumber.number', b.number)
    if (number !== at) throw rpcError('eth_getBlockByNumber', `asked for block ${at}, got ${number}`)
    const h = hash('eth_getBlockByNumber.hash', b.hash)
    this.sawBlock('eth_getBlockByNumber', h, number)
    return { number, hash: h }
  }

  async code(address: string, blockHash: string): Promise<string> {
    return data('eth_getCode', await this.get('eth_getCode', [address, pin(blockHash)]))
  }

  async call(tx: { from?: string; to: string; data: string; value?: string }, blockHash: string): Promise<string> {
    return data('eth_call', await this.get('eth_call', [tx, pin(blockHash)]))
  }

  /// A view function's result, accepted only as its canonical ABI encoding.
  async view(iface: utils.Interface, to: string, fn: string, args: unknown[], blockHash: string): Promise<utils.Result> {
    const ret = await this.call({ to, data: iface.encodeFunctionData(fn, args) }, blockHash)
    let decoded: utils.Result
    try {
      decoded = iface.decodeFunctionResult(fn, ret)
    } catch {
      throw rpcError('eth_call', `${fn}() returned data that does not decode (${utils.hexDataLength(ret)} bytes)`) // never the bytes: they can echo the URL
    }
    // ethers v5 defers some decode errors (an address with high bits set) until the value is read: re-encoding reads
    // every value, so those throw here too.
    let canonical = false
    try {
      canonical = iface.encodeFunctionResult(fn, decoded).toLowerCase() === ret.toLowerCase()
    } catch {
      canonical = false
    }
    if (!canonical) throw rpcError('eth_call', `${fn}() returned non-canonical data (${utils.hexDataLength(ret)} bytes)`)
    return decoded
  }

  async tx(txHash: string): Promise<TxRecord | null> {
    const t: any = await this.get('eth_getTransactionByHash', [txHash])
    if (t === null) return null
    if (!t || typeof t !== 'object') throw rpcError('eth_getTransactionByHash', 'result is not an object')
    const blockNumber = t.blockNumber === null ? null : quantity('tx.blockNumber', t.blockNumber)
    const blockHash = t.blockHash === null ? null : hash('tx.blockHash', t.blockHash)
    if (blockHash !== null && blockNumber !== null) this.sawBlock('eth_getTransactionByHash', blockHash, blockNumber)
    return { hash: hash('tx.hash', t.hash), from: address('tx.from', t.from), to: t.to === null ? null : address('tx.to', t.to), input: data('tx.input', t.input), blockNumber, blockHash }
  }

  async receipt(txHash: string): Promise<ReceiptRecord | null> {
    const r: any = await this.get('eth_getTransactionReceipt', [txHash])
    if (r === null) return null
    if (!r || typeof r !== 'object') throw rpcError('eth_getTransactionReceipt', 'result is not an object')
    const status = quantity('receipt.status', r.status)
    if (status > 1) throw rpcError('eth_getTransactionReceipt', 'status is neither 0 nor 1')
    const rec = {
      transactionHash: hash('receipt.transactionHash', r.transactionHash),
      contractAddress: r.contractAddress === null ? null : address('receipt.contractAddress', r.contractAddress),
      status,
      blockNumber: quantity('receipt.blockNumber', r.blockNumber),
      blockHash: hash('receipt.blockHash', r.blockHash),
    }
    this.sawBlock('eth_getTransactionReceipt', rec.blockHash, rec.blockNumber)
    return rec
  }

  /// Logs of one address over [fromBlock, toBlock] whose first topic is one of `topic0s`. Each log must be from that
  /// address, inside that range, have one of those first topics, and say `removed: false`. An empty list is not proof
  /// that nothing happened: callers judge state, and treat logs as corroboration.
  async logs(addr: string, topic0s: string[], fromBlock: number, toBlock: number): Promise<LogRecord[]> {
    const out: any = await this.get('eth_getLogs', [{ address: addr, topics: [topic0s], fromBlock: utils.hexValue(fromBlock), toBlock: utils.hexValue(toBlock) }])
    if (!Array.isArray(out)) throw rpcError('eth_getLogs', 'result is not an array')
    const wanted = topic0s.map((t) => t.toLowerCase())
    return out.map((l: any) => {
      if (!l || typeof l !== 'object' || Array.isArray(l)) throw rpcError('eth_getLogs', 'a log is not an object')
      if (l.removed !== false) throw rpcError('eth_getLogs', `a log has removed = ${shown(l.removed)}, not false`)
      if (!Array.isArray(l.topics) || l.topics.length === 0) throw rpcError('eth_getLogs', 'log.topics is not a non-empty array')
      const log: LogRecord = {
        address: address('log.address', l.address),
        topics: l.topics.map((t: unknown) => hash('log.topic', t)),
        data: data('log.data', l.data),
        blockNumber: quantity('log.blockNumber', l.blockNumber),
        blockHash: hash('log.blockHash', l.blockHash),
        logIndex: quantity('log.logIndex', l.logIndex),
        transactionHash: hash('log.transactionHash', l.transactionHash),
      }
      if (log.address.toLowerCase() !== addr.toLowerCase()) throw rpcError('eth_getLogs', `a log from ${log.address}, not ${addr}`)
      if (log.blockNumber < fromBlock || log.blockNumber > toBlock) throw rpcError('eth_getLogs', `a log in block ${log.blockNumber}, outside ${fromBlock}-${toBlock}`)
      if (!wanted.includes(log.topics[0].toLowerCase())) throw rpcError('eth_getLogs', `a log with topic ${log.topics[0]}, which was not asked for`)
      this.sawBlock('eth_getLogs', log.blockHash, log.blockNumber)
      return log
    })
  }
}

// An endpoint-supplied value for an error message. An endpoint can echo any part of the request URL in any string, hex
// included, so a string shows only its length, and an object or array only its kind.
function shown(v: unknown): string {
  if (typeof v === 'string') return `a string of ${v.length} characters`
  if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') return String(v)
  return Array.isArray(v) ? `an array of ${v.length}` : 'an object'
}

const pin = (blockHash: string) => ({ blockHash: hash('blockHash', blockHash), requireCanonical: true })

function quantity(what: string, v: unknown): number {
  if (typeof v !== 'string' || !QUANTITY.test(v)) throw rpcError(what, `${shown(v)} is not a quantity`)
  const n = Number(v)
  if (!Number.isSafeInteger(n)) throw rpcError(what, `${shown(v)} is too large`)
  return n
}
function data(what: string, v: unknown): string {
  if (typeof v !== 'string' || !DATA.test(v)) throw rpcError(what, `${shown(v)} is not byte data`)
  return v
}
function hash(what: string, v: unknown): string {
  if (typeof v !== 'string' || !HASH.test(v)) throw rpcError(what, `${shown(v)} is not a 32-byte hash`)
  return v
}
function address(what: string, v: unknown): string {
  if (typeof v !== 'string' || !ADDRESS.test(v)) throw rpcError(what, `${shown(v)} is not an address`)
  return utils.getAddress(v.toLowerCase())
}
