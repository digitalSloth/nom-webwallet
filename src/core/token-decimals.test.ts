import { describe, expect, it } from 'vitest'
import { QSR_ZTS, TokenStandard, ZNN_ZTS } from 'znn-typescript-sdk'
import { tokenDecimals, tokenSymbol } from './token-decimals'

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

describe('tokenSymbol', () => {
  it('names ZNN and QSR by token standard whatever the node reports', () => {
    expect(tokenSymbol(ZNN_ZTS.toString(), undefined)).toBe('ZNN')
    expect(tokenSymbol(QSR_ZTS.toString(), 'FAKE')).toBe('QSR')
  })

  it('uses the reported symbol for another token, or none without token info', () => {
    expect(tokenSymbol(CUSTOM, 'ABC')).toBe('ABC')
    expect(tokenSymbol(CUSTOM, undefined)).toBe('')
  })
})
