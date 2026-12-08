import { describe, expect, it } from 'vitest'
import { QSR_ZTS, TokenStandard, ZNN_ZTS } from 'znn-typescript-sdk'
import { tokenDecimals } from './token-decimals'

const CUSTOM = TokenStandard.fromCore(new Uint8Array(10).fill(2)).toString()

describe('tokenDecimals', () => {
  it.each([
    { name: 'ZNN', zts: ZNN_ZTS.toString() },
    { name: 'QSR', zts: QSR_ZTS.toString() },
  ])('uses 8 for $name whatever the node reports', ({ zts }) => {
    expect(tokenDecimals(zts, 6)).toBe(8)
    expect(tokenDecimals(zts, 0)).toBe(8)
    expect(tokenDecimals(zts, undefined)).toBe(8)
  })

  it('uses the reported decimals for another token', () => {
    expect(tokenDecimals(CUSTOM, 6)).toBe(6)
  })

  it('uses 0 for another token without token info', () => {
    expect(tokenDecimals(CUSTOM, undefined)).toBe(0)
  })
})
