import { QSR_ZTS, ZNN_ZTS } from 'znn-typescript-sdk'

const NATIVE_TOKEN_STANDARDS = new Set([ZNN_ZTS.toString(), QSR_ZTS.toString()])

/**
 * The decimals to show for a token. ZNN and QSR use the protocol's 8
 * decimals whatever the node reports. Any other token uses the
 * node-reported decimals, or 0 when the node sent no token info, so
 * the amount shows in raw base units.
 */
export function tokenDecimals(tokenStandard: string, reported: number | undefined): number {
  if (NATIVE_TOKEN_STANDARDS.has(tokenStandard.toLowerCase())) return 8
  return reported ?? 0
}

/**
 * The symbol to show for a token: ZNN or QSR by token standard, else
 * the node-reported symbol, or '' when the node sent no token info.
 */
export function tokenSymbol(tokenStandard: string, reported: string | undefined): string {
  const standard = tokenStandard.toLowerCase()
  if (standard === ZNN_ZTS.toString()) return 'ZNN'
  if (standard === QSR_ZTS.toString()) return 'QSR'
  return reported ?? ''
}
