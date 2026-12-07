import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ findToken: vi.fn() }))

vi.mock('../token-service', () => ({
  TokenService: { getInstance: () => ({ findToken: mocks.findToken }) },
}))

import { useToken } from './useToken'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('useToken.loadTokenInfo', () => {
  it('stores the token the node returns', async () => {
    const token = { symbol: 'ZNN' }
    mocks.findToken.mockResolvedValue(token)
    const t = useToken()

    await t.loadTokenInfo('zts1')

    expect(mocks.findToken).toHaveBeenCalledWith('zts1')
    expect(t.tokenInfo.value).toEqual(token)
    expect(t.error.value).toBeNull()
  })

  it('stores no token and no error when the node has no such token', async () => {
    mocks.findToken.mockResolvedValue(null)
    const t = useToken()

    await t.loadTokenInfo('zts1')

    expect(t.tokenInfo.value).toBeNull()
    expect(t.error.value).toBeNull()
  })

  it('sets the error when the node read fails', async () => {
    mocks.findToken.mockRejectedValue(new Error('node down'))
    const t = useToken()

    await t.loadTokenInfo('zts1')

    expect(t.tokenInfo.value).toBeNull()
    expect(t.error.value).toBe('node down')
    expect(t.isLoading.value).toBe(false)
  })
})
