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

// Node and transport messages are never shown: an endpoint, a proxy or a client library can echo any part of the URL,
// which can hold credentials, in any encoding or case. An error shows its code and, for the few messages an operator
// acts on, a fixed label.
const LABELS: [RegExp, string][] = [
  [/execution reverted/i, 'execution reverted'],
  [/missing trie node/i, 'missing trie node'],
  [/header not found|unknown block/i, 'block not found'],
  [/insufficient funds/i, 'insufficient funds'],
  [/nonce too low/i, 'nonce too low'],
  [/replacement transaction underpriced/i, 'replacement transaction underpriced'],
  [/already known/i, 'already known'],
  [/timed? ?out/i, 'timed out'],
  [/rate limit|too many requests/i, 'rate limited'],
]

/// A fixed label for a message, or 'message not shown': never any of the message's own text.
export function messageLabel(message: unknown): string {
  const text = String(message ?? '')
  return LABELS.find(([re]) => re.test(text))?.[1] ?? 'message not shown'
}

/// An error's code, when it is a number or a plain identifier, or undefined.
export function safeCode(e: any): string | number | undefined {
  const c = e?.code
  return typeof c === 'number' || (typeof c === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(c)) ? c : undefined
}

/// An error from a path that can carry the RPC URL (Node's HTTP client, the signer's provider): its code and a fixed
/// label, never its message.
export function describeError(e: any): string {
  return `${safeCode(e) ?? 'no code'}: ${messageLabel(e?.message)}`
}

/// A JSON-RPC endpoint over HTTP(S). The URL can hold credentials, so errors never include it or any part of it, even
/// when the endpoint echoes it back: a body that is not a JSON-RPC answer is never shown, a node's error and a
/// transport error show only their code and a fixed label (describeError), and a malformed or out-of-range
/// endpoint-supplied value is shown only as its kind or length (see shown()). Well-formed values (hashes, addresses,
/// return data) can appear in a check's problems: they are the diagnostics.
export function httpTransport(url: string, timeoutMs = 30_000): Transport {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw Object.assign(new Error('invalid RPC URL'), { code: 'RPC_URL' }) // Node's own error carries the input
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error('RPC URL must be http or https'), { code: 'RPC_URL' })
  const lib = u.protocol === 'http:' ? http : https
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
        throw transient(rpcError(method, `request failed (${describeError(e)})`, safeCode(e) ?? 'RPC_TRANSPORT'))
      }
      // A body that is not a JSON-RPC answer is never shown: only its size (it can echo the request URL in any form).
      if (status !== 200) {
        const e = rpcError(method, `HTTP ${status} (${text.length}-byte body not shown)`)
        throw status === 429 || status >= 500 ? transient(e) : e
      }
      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        throw rpcError(method, `response is not JSON (${text.length}-byte body not shown)`)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw rpcError(method, 'response is not one JSON-RPC object')
      if (body.jsonrpc !== '2.0') throw rpcError(method, 'response is not JSON-RPC 2.0')
      if (body.id !== id) throw rpcError(method, `response id ${shown(body.id)} != request id ${id}`)
      if ('error' in body) {
        const code = typeof body.error?.code === 'number' ? body.error.code : undefined
        throw rpcError(method, `error ${code ?? 'without a numeric code'}: ${messageLabel(body.error?.message)}`, code ?? 'RPC_ERROR')
      }
      if (!('result' in body)) throw rpcError(method, 'response has no result')
      return body.result
    },
  }
}

// A request that got no answer from the node (a transport failure, HTTP 429 or 5xx): asking again can succeed.
function transient(e: Error) {
  return Object.assign(e, { transient: true })
}

/// `t`, asking again after a transient failure, up to `tries` times in all with a doubling delay. Safe because
/// StrictReader only reads. An answer from the node is never asked for again, however wrong it is, and the last failure
/// is thrown as it is, so a read that keeps failing still stops the check.
export function retrying(t: Transport, tries = 5, delayMs = 1_000): Transport {
  return {
    async request(method, params) {
      for (let i = 1; ; i++) {
        try {
          return await t.request(method, params)
        } catch (e: any) {
          if (!e?.transient || i >= tries) throw e
          await new Promise((r) => setTimeout(r, delayMs * 2 ** (i - 1)))
        }
      }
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
  timestamp: number // seconds, the block's own
}
export interface TxRecord {
  hash: string
  from: string
  to: string | null
  input: string
  nonce: number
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

  /// The account's transaction count: 'latest' is its next nonce, and a higher 'pending' means the node holds a
  /// transaction from it that is not mined. The one read here that names no block hash: no check of state rests on it.
  async nonce(account: string, tag: 'latest' | 'pending'): Promise<number> {
    return quantity('eth_getTransactionCount', await this.get('eth_getTransactionCount', [account, tag]))
  }

  /// The block at `n` (latest when omitted): its number, hash and timestamp, the snapshot every state read is pinned to.
  async block(n?: number): Promise<Snapshot> {
    const at = n ?? (await this.blockNumber())
    const b: any = await this.get('eth_getBlockByNumber', [utils.hexValue(at), false])
    if (!b || typeof b !== 'object') throw rpcError('eth_getBlockByNumber', `block ${at} not found`)
    const number = quantity('eth_getBlockByNumber.number', b.number)
    if (number !== at) throw rpcError('eth_getBlockByNumber', `asked for block ${at}, got ${number}`)
    const h = hash('eth_getBlockByNumber.hash', b.hash)
    return { number, hash: h, timestamp: quantity('eth_getBlockByNumber.timestamp', b.timestamp) }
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
    return { hash: hash('tx.hash', t.hash), from: address('tx.from', t.from), to: t.to === null ? null : address('tx.to', t.to), input: data('tx.input', t.input), nonce: quantity('tx.nonce', t.nonce), blockNumber, blockHash }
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
    return rec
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
