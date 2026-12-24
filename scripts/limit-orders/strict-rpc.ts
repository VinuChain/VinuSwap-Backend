// Strict JSON-RPC reads for the §9.3 handover checks (handover-lib.ts, deploy.ts, safe-acceptance.ts).
//
// Every read the validator makes goes through StrictReader, and anything it cannot vouch for throws, so a lagging,
// inconsistent, erroring or malformed RPC answer stops the check instead of passing it:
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

/// A JSON-RPC endpoint over HTTP(S). The URL can hold credentials, so errors never include it.
export function httpTransport(url: string, timeoutMs = 30_000): Transport {
  const u = new URL(url)
  const lib = u.protocol === 'http:' ? http : https
  let nextId = 1
  const post = (body: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = lib.request(
        { hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: 'POST', auth: u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : undefined, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: timeoutMs },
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
      const { status, text } = await post(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      if (status !== 200) throw rpcError(method, `HTTP ${status}: ${text.slice(0, 120)}`)
      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        throw rpcError(method, `response is not JSON: ${text.slice(0, 120)}`)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw rpcError(method, 'response is not one JSON-RPC object')
      if (body.jsonrpc !== '2.0') throw rpcError(method, 'response is not JSON-RPC 2.0')
      if (body.id !== id) throw rpcError(method, `response id ${JSON.stringify(body.id)} != request id ${id}`)
      if ('error' in body) throw rpcError(method, `error ${JSON.stringify(body.error).slice(0, 160)}`, body.error?.code)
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

function rpcError(method: string, detail: string, code?: unknown) {
  return Object.assign(new Error(`${method}: ${detail}`), { code: code ?? 'RPC_MALFORMED' })
}

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/i
const DATA = /^0x([0-9a-f]{2})*$/i
const HASH = /^0x[0-9a-f]{64}$/i
const ADDRESS = /^0x[0-9a-f]{40}$/i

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
  transactionHash: string
}

export class StrictReader {
  constructor(readonly transport: Transport) {}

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
    return { number, hash: hash('eth_getBlockByNumber.hash', b.hash) }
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
      throw rpcError('eth_call', `${fn}() returned ${ret.slice(0, 74)}, which does not decode`)
    }
    // ethers v5 defers some decode errors (an address with high bits set) until the value is read: re-encoding reads
    // every value, so those throw here too.
    let canonical = false
    try {
      canonical = iface.encodeFunctionResult(fn, decoded).toLowerCase() === ret.toLowerCase()
    } catch {
      canonical = false
    }
    if (!canonical) throw rpcError('eth_call', `${fn}() returned non-canonical data ${ret.slice(0, 140)}`)
    return decoded
  }

  async tx(txHash: string): Promise<TxRecord | null> {
    const t: any = await this.get('eth_getTransactionByHash', [txHash])
    if (t === null) return null
    if (!t || typeof t !== 'object') throw rpcError('eth_getTransactionByHash', 'result is not an object')
    const blockNumber = t.blockNumber === null ? null : quantity('tx.blockNumber', t.blockNumber)
    const blockHash = t.blockHash === null ? null : hash('tx.blockHash', t.blockHash)
    return { hash: hash('tx.hash', t.hash), from: address('tx.from', t.from), to: t.to === null ? null : address('tx.to', t.to), input: data('tx.input', t.input), blockNumber, blockHash }
  }

  async receipt(txHash: string): Promise<ReceiptRecord | null> {
    const r: any = await this.get('eth_getTransactionReceipt', [txHash])
    if (r === null) return null
    if (!r || typeof r !== 'object') throw rpcError('eth_getTransactionReceipt', 'result is not an object')
    const status = quantity('receipt.status', r.status)
    if (status > 1) throw rpcError('eth_getTransactionReceipt', `status ${r.status}`)
    return {
      transactionHash: hash('receipt.transactionHash', r.transactionHash),
      contractAddress: r.contractAddress === null ? null : address('receipt.contractAddress', r.contractAddress),
      status,
      blockNumber: quantity('receipt.blockNumber', r.blockNumber),
      blockHash: hash('receipt.blockHash', r.blockHash),
    }
  }

  /// Logs of one address over [fromBlock, toBlock]. Each log must be from that address, inside that range, and not
  /// removed. An empty list is not proof that nothing happened: the caller requires the logs it knows must exist.
  async logs(addr: string, topics: (string | string[] | null)[], fromBlock: number, toBlock: number): Promise<LogRecord[]> {
    const out: any = await this.get('eth_getLogs', [{ address: addr, topics, fromBlock: utils.hexValue(fromBlock), toBlock: utils.hexValue(toBlock) }])
    if (!Array.isArray(out)) throw rpcError('eth_getLogs', 'result is not an array')
    return out.map((l: any) => {
      if (!l || typeof l !== 'object' || l.removed === true) throw rpcError('eth_getLogs', 'a log is malformed or removed')
      const log: LogRecord = {
        address: address('log.address', l.address),
        topics: Array.isArray(l.topics) ? l.topics.map((t: unknown) => hash('log.topic', t)) : (() => { throw rpcError('eth_getLogs', 'log.topics is not an array') })(),
        data: data('log.data', l.data),
        blockNumber: quantity('log.blockNumber', l.blockNumber),
        transactionHash: hash('log.transactionHash', l.transactionHash),
      }
      if (log.address.toLowerCase() !== addr.toLowerCase()) throw rpcError('eth_getLogs', `a log from ${log.address}, not ${addr}`)
      if (log.blockNumber < fromBlock || log.blockNumber > toBlock) throw rpcError('eth_getLogs', `a log in block ${log.blockNumber}, outside ${fromBlock}-${toBlock}`)
      return log
    })
  }
}

const pin = (blockHash: string) => ({ blockHash: hash('blockHash', blockHash), requireCanonical: true })

function quantity(what: string, v: unknown): number {
  if (typeof v !== 'string' || !QUANTITY.test(v)) throw rpcError(what, `${JSON.stringify(v)} is not a quantity`)
  const n = Number(v)
  if (!Number.isSafeInteger(n)) throw rpcError(what, `${v} is too large`)
  return n
}
function data(what: string, v: unknown): string {
  if (typeof v !== 'string' || !DATA.test(v)) throw rpcError(what, `${JSON.stringify(v)?.slice(0, 80)} is not byte data`)
  return v
}
function hash(what: string, v: unknown): string {
  if (typeof v !== 'string' || !HASH.test(v)) throw rpcError(what, `${JSON.stringify(v)} is not a 32-byte hash`)
  return v
}
function address(what: string, v: unknown): string {
  if (typeof v !== 'string' || !ADDRESS.test(v)) throw rpcError(what, `${JSON.stringify(v)} is not an address`)
  return utils.getAddress(v.toLowerCase())
}
