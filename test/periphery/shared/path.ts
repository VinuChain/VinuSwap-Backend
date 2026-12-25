import { FeeAmount } from '../../core/shared/utilities'

const FEE_SIZE = 3

export function encodePath(path: string[], fees: FeeAmount[]): string {
  if (path.length != fees.length + 1) {
    throw new Error('path/fee lengths do not match')
  }

  let encoded = '0x'
  for (let i = 0; i < fees.length; i++) {
    encoded += path[i].slice(2)
    encoded += fees[i].toString(16).padStart(2 * FEE_SIZE, '0')
  }
  encoded += path[path.length - 1].slice(2)

  return encoded.toLowerCase()
}
