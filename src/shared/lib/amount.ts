import { Address } from 'znn-typescript-sdk'

const AMOUNT_PATTERN = /^(\d+)(?:\.(\d+))?$/

/** The most decimals a ZTS token can have (go-zenon TokenMaxDecimals). */
export const MAX_DECIMALS = 18

function isDecimals(decimals: number): boolean {
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= MAX_DECIMALS
}

/**
 * Decimal text to raw base units, or null when the text is not a plain
 * amount that fits or `decimals` is not a token precision.
 */
export function parseAmount(input: string, decimals: number): bigint | null {
  if (!isDecimals(decimals)) return null
  const match = AMOUNT_PATTERN.exec(input.trim())
  if (!match) return null
  const fraction = match[2] ?? ''
  if (fraction.length > decimals) return null
  return BigInt(match[1] + fraction.padEnd(decimals, '0'))
}

/**
 * Raw base units to decimal text without trailing zeros; the inverse of
 * parseAmount. Throws a RangeError when `decimals` is not a token
 * precision, since any text it returned would misstate the amount.
 */
export function formatAmount(raw: bigint, decimals: number): string {
  if (!isDecimals(decimals)) throw new RangeError(`Invalid token decimals: ${decimals}`)
  if (raw < 0n) return `-${formatAmount(-raw, decimals)}`
  if (decimals === 0) return raw.toString()
  const digits = raw.toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, -decimals)
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole
}

/**
 * `percent` of `balance`, rounded down to a base unit, as decimal text.
 * Throws like formatAmount on invalid `decimals`.
 */
export function amountShare(balance: bigint, percent: bigint, decimals: number): string {
  return formatAmount((balance * percent) / 100n, decimals)
}

/** Bech32 checksum, `z` prefix and length are all checked by the SDK parser. */
export function isValidAddress(value: string): boolean {
  try {
    Address.parse(value)
    return true
  } catch {
    return false
  }
}
