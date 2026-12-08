import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { QSR_ZTS, TokenStandard, ZNN_ZTS } from 'znn-typescript-sdk'
import { confirmRequest } from '@/shared/lib/send-draft'

const accountService = {
  getAccountInfo: vi.fn(),
  getPlasmaInfo: vi.fn(),
  getBasicSendQuote: vi.fn(),
  getPlasmaLevel: vi.fn(() => 'low'),
  getUnreceivedBlocks: vi.fn(),
  getDelegatedPillar: vi.fn(),
}
const rewardsService = { getAllUncollectedRewards: vi.fn() }

vi.mock('@/core/account-service', () => ({
  AccountService: { getInstance: () => accountService },
}))
const reportNodeFailure = vi.fn()
vi.mock('@/core/node-health', () => ({ reportNodeFailure: () => reportNodeFailure() }))
vi.mock('@/core/rewards-service', () => ({
  RewardsService: { getInstance: () => rewardsService },
}))

import { configureAccountData, useAccount } from './useAccount'

const ADDRESS = 'z1qzal6c5s9rjnnxd2z7dvdhjxpmmj4fmw56a0mz'

beforeEach(() => {
  configureAccountData({ staking: true })
  vi.clearAllMocks()
  accountService.getAccountInfo.mockResolvedValue({ balanceInfoMap: {}, blockCount: 0 })
  accountService.getPlasmaInfo.mockResolvedValue({ currentPlasma: 0 })
  accountService.getBasicSendQuote.mockResolvedValue({ available: 0, perSend: 21_000 })
  accountService.getPlasmaLevel.mockReturnValue('low')
  accountService.getUnreceivedBlocks.mockResolvedValue({ list: [], count: 0, more: false })
  accountService.getDelegatedPillar.mockResolvedValue(null)
  rewardsService.getAllUncollectedRewards.mockResolvedValue([])
})

describe('loadAccountData', () => {
  it('reads delegation and rewards by default', async () => {
    await useAccount(ADDRESS).loadAccountData()

    expect(accountService.getDelegatedPillar).toHaveBeenCalledWith(ADDRESS)
    expect(rewardsService.getAllUncollectedRewards).toHaveBeenCalledWith(ADDRESS)
  })

  it('skips delegation and rewards when staking is disabled', async () => {
    configureAccountData({ staking: false })

    await useAccount(ADDRESS).loadAccountData()

    expect(accountService.getDelegatedPillar).not.toHaveBeenCalled()
    expect(rewardsService.getAllUncollectedRewards).not.toHaveBeenCalled()
    expect(accountService.getAccountInfo).toHaveBeenCalledWith(ADDRESS)
    expect(accountService.getPlasmaInfo).toHaveBeenCalledWith(ADDRESS)
    expect(accountService.getUnreceivedBlocks).toHaveBeenCalled()
  })

  it('reads nothing without an address', async () => {
    await useAccount(null).loadAccountData()

    expect(accountService.getAccountInfo).not.toHaveBeenCalled()
  })
})

describe('loadPlasmaInfo', () => {
  it('sets current and max plasma from the account service', async () => {
    accountService.getPlasmaInfo.mockResolvedValue({
      currentPlasma: 5,
      maxPlasma: 10,
      qsrAmount: 0n,
    })
    const account = useAccount(ADDRESS)

    await account.loadPlasmaInfo()

    expect(account.currentPlasma.value).toBe(5)
    expect(account.maxPlasma.value).toBe(10)
  })

  it('sets the level from the basic-send quote', async () => {
    accountService.getBasicSendQuote.mockResolvedValue({ available: 231_000, perSend: 23_100 })
    accountService.getPlasmaLevel.mockReturnValue('high')
    accountService.getPlasmaInfo.mockResolvedValue({ currentPlasma: 5, maxPlasma: 10, qsrAmount: 0n })
    const account = useAccount(ADDRESS)

    await account.loadPlasmaInfo()

    expect(accountService.getBasicSendQuote).toHaveBeenCalledWith(ADDRESS)
    expect(accountService.getPlasmaLevel).toHaveBeenCalledWith(231_000, 23_100)
    expect(account.plasmaLevel.value).toBe('high')
  })

  it('falls back to low with empty plasma when the quote fails', async () => {
    accountService.getPlasmaInfo.mockResolvedValue({ currentPlasma: 5, maxPlasma: 10, qsrAmount: 7n })
    accountService.getBasicSendQuote.mockRejectedValue(new Error('offline'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const account = useAccount(ADDRESS)

    await account.loadPlasmaInfo()

    expect(account.plasmaLevel.value).toBe('low')
    expect(account.currentPlasma.value).toBe(0)
    expect(account.maxPlasma.value).toBe(0)
    expect(account.fusedQsr.value).toBe('0')
    log.mockRestore()
  })

  it('sets fusedQsr from the plasma info as a string', async () => {
    accountService.getPlasmaInfo.mockResolvedValue({
      currentPlasma: 5,
      maxPlasma: 10,
      qsrAmount: 1234500000000n,
    })
    const account = useAccount(ADDRESS)

    await account.loadPlasmaInfo()

    expect(account.fusedQsr.value).toBe('1234500000000')
  })

  it('resets fusedQsr to 0 when a later load fails', async () => {
    accountService.getPlasmaInfo.mockResolvedValue({ currentPlasma: 5, maxPlasma: 10, qsrAmount: 7n })
    const account = useAccount(ADDRESS)
    await account.loadPlasmaInfo()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    accountService.getPlasmaInfo.mockRejectedValue(new Error('offline'))

    await account.loadPlasmaInfo()

    expect(account.fusedQsr.value).toBe('0')
    log.mockRestore()
  })

  it('resets max plasma when a later load fails', async () => {
    accountService.getPlasmaInfo.mockResolvedValue({ currentPlasma: 5, maxPlasma: 10 })
    const account = useAccount(ADDRESS)
    await account.loadPlasmaInfo()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    accountService.getPlasmaInfo.mockRejectedValue(new Error('offline'))

    await account.loadPlasmaInfo()

    expect(account.maxPlasma.value).toBe(0)
    expect(account.currentPlasma.value).toBe(0)
    log.mockRestore()
  })

  it('sets max plasma to 0 without an address', async () => {
    accountService.getPlasmaInfo.mockResolvedValue({ currentPlasma: 5, maxPlasma: 10 })
    await useAccount(ADDRESS).loadPlasmaInfo()
    const account = useAccount(null)

    await account.loadPlasmaInfo()

    expect(account.maxPlasma.value).toBe(0)
  })
})

describe('isNewAccount', () => {
  const OTHER = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
  const info = (over: Record<string, unknown> = {}) => ({ balanceInfoMap: {}, blockCount: 0, ...over })
  const entry = (balance: bigint) => ({
    ZNN: { balance, token: { symbol: 'ZNN', decimals: 8, tokenStandard: 'zts1znn' } },
  })
  let fresh: typeof import('./useAccount').useAccount

  beforeEach(async () => {
    vi.resetModules()
    fresh = (await import('./useAccount')).useAccount
  })

  it('is false before the first load', () => {
    expect(fresh(ADDRESS).isNewAccount.value).toBe(false)
  })

  it('is true after a load with no blocks and no balances', async () => {
    const account = fresh(ADDRESS)

    await account.loadBalances()

    expect(account.isNewAccount.value).toBe(true)
  })

  it('is true with a zero balance entry', async () => {
    accountService.getAccountInfo.mockResolvedValue(info({ balanceInfoMap: entry(0n) }))
    const account = fresh(ADDRESS)

    await account.loadBalances()

    expect(account.isNewAccount.value).toBe(true)
  })

  it('is false with a non-zero balance', async () => {
    accountService.getAccountInfo.mockResolvedValue(info({ balanceInfoMap: entry(1n) }))
    const account = fresh(ADDRESS)

    await account.loadBalances()

    expect(account.isNewAccount.value).toBe(false)
  })

  it('is false when the account has blocks', async () => {
    accountService.getAccountInfo.mockResolvedValue(info({ blockCount: 3 }))
    const account = fresh(ADDRESS)

    await account.loadBalances()

    expect(account.isNewAccount.value).toBe(false)
  })

  it('is false for a second address before its own load', async () => {
    const current = ref(ADDRESS)
    const account = fresh(() => current.value)
    await account.loadBalances()
    expect(account.isNewAccount.value).toBe(true)

    current.value = OTHER

    expect(account.isNewAccount.value).toBe(false)
  })

  it('is false after a failed load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    accountService.getAccountInfo.mockRejectedValue(new Error('offline'))
    const account = fresh(ADDRESS)

    await account.loadBalances()

    expect(account.isNewAccount.value).toBe(false)
  })

  it('is false for a second address whose load fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const current = ref(ADDRESS)
    const account = fresh(() => current.value)
    await account.loadBalances()
    current.value = OTHER
    accountService.getAccountInfo.mockRejectedValue(new Error('offline'))

    await account.loadBalances()

    expect(account.isNewAccount.value).toBe(false)
  })
})

describe('loadBalances token precision', () => {
  it.each([
    { symbol: 'ZNN', tokenStandard: ZNN_ZTS.toString() },
    { symbol: 'QSR', tokenStandard: QSR_ZTS.toString() },
  ])('uses eight decimals for $symbol send amounts', async ({ symbol, tokenStandard }) => {
    accountService.getAccountInfo.mockResolvedValue({
      balanceInfoMap: { [tokenStandard]: { balance: 1n, token: { symbol, decimals: 6 } } },
    })
    const account = useAccount(ADDRESS)

    await account.loadBalances()

    const [token] = account.balances.value
    expect(token).toMatchObject({ tokenStandard, balance: '1', decimals: 8 })
    const request = confirmRequest(
      {
        tokenStandard: token.tokenStandard,
        symbol,
        decimals: token.decimals,
        amount: '0.00000001',
        recipient: 'recipient-1',
        from: ADDRESS,
        chainId: 1,
      },
      ADDRESS
    )
    expect(request?.amount).toBe(1n)
  })

  it('keeps the precision of a custom token with a native symbol', async () => {
    const tokenStandard = TokenStandard.fromCore(new Uint8Array(10).fill(2)).toString()
    accountService.getAccountInfo.mockResolvedValue({
      balanceInfoMap: { [tokenStandard]: { balance: 1n, token: { symbol: 'ZNN', decimals: 6 } } },
    })
    const account = useAccount(ADDRESS)

    await account.loadBalances()

    expect(account.balances.value).toMatchObject([{ tokenStandard, balance: '1', decimals: 6 }])
  })
})

describe('loadBalances node health', () => {
  it('reports a node failure when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    accountService.getAccountInfo.mockRejectedValue(new Error('offline'))

    await useAccount(ADDRESS).loadBalances()

    expect(reportNodeFailure).toHaveBeenCalledOnce()
  })

  it('reports nothing when the read succeeds', async () => {
    await useAccount(ADDRESS).loadBalances()

    expect(reportNodeFailure).not.toHaveBeenCalled()
  })
})

describe('account switch', () => {
  const OTHER = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
  const znn = (balance: bigint) => ({
    [ZNN_ZTS.toString()]: { balance, token: { symbol: 'ZNN', decimals: 8 } },
  })
  const never = () => new Promise(() => {})
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  let fresh: typeof import('./useAccount').useAccount

  // Reads for ADDRESS wait on `gate`; reads for OTHER resolve at once with
  // values distinct from those of ADDRESS.
  function serveByAddress(gate: Promise<unknown>) {
    const pick = <T>(address: string, first: T, other: T) =>
      address === ADDRESS ? gate.then(() => first) : Promise.resolve(other)
    accountService.getAccountInfo.mockImplementation((a: string) =>
      pick(
        a,
        { balanceInfoMap: znn(1000n), blockCount: 4 },
        { balanceInfoMap: znn(5n), blockCount: 2 }
      )
    )
    accountService.getPlasmaInfo.mockImplementation((a: string) =>
      pick(
        a,
        { currentPlasma: 9, maxPlasma: 9, qsrAmount: 7n },
        { currentPlasma: 1, maxPlasma: 2, qsrAmount: 3n }
      )
    )
    accountService.getBasicSendQuote.mockImplementation((a: string) =>
      pick(a, { available: 100, perSend: 1 }, { available: 0, perSend: 1 })
    )
    accountService.getPlasmaLevel.mockImplementation((...[available]: number[]) =>
      available > 0 ? 'high' : 'low'
    )
    accountService.getUnreceivedBlocks.mockImplementation((a: string) =>
      pick(a, { list: [], count: 3 }, { list: [], count: 0 })
    )
    accountService.getDelegatedPillar.mockImplementation((a: string) =>
      pick(a, { name: 'pillar-a' }, null)
    )
    rewardsService.getAllUncollectedRewards.mockImplementation((a: string) =>
      pick(a, [{ reward: { znnAmount: 100000000n, qsrAmount: 200000000n } }], [])
    )
  }

  beforeEach(async () => {
    vi.resetModules()
    fresh = (await import('./useAccount')).useAccount
  })

  it('keeps the new account state when the previous account reads resolve late', async () => {
    let release!: () => void
    serveByAddress(new Promise<void>((resolve) => (release = resolve)))
    const current = ref<string | null>(ADDRESS)
    const account = fresh(() => current.value)
    const loadFirst = account.loadAccountData()

    current.value = OTHER
    await nextTick()
    await flush()
    release()
    await loadFirst

    expect(account.balances.value).toMatchObject([{ balance: '5' }])
    expect(account.accountHeight.value).toBe(2)
    expect(account.currentPlasma.value).toBe(1)
    expect(account.maxPlasma.value).toBe(2)
    expect(account.fusedQsr.value).toBe('3')
    expect(account.plasmaLevel.value).toBe('low')
    expect(account.unreceivedCount.value).toBe(0)
    expect(account.delegatedPillar.value).toBeNull()
    expect(account.totalZnnRewards.value).toBe('0')
    expect(account.totalQsrRewards.value).toBe('0')
    current.value = null
    await nextTick()
  })

  it('drops reads from the previous chain and reloads after a chain change', async () => {
    const { notifyChainChange } = await import('../chain-change')
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    accountService.getAccountInfo
      .mockImplementationOnce(() =>
        gate.then(() => ({ balanceInfoMap: znn(1000n), blockCount: 4 }))
      )
      .mockResolvedValue({ balanceInfoMap: znn(7n), blockCount: 1 })
    const current = ref<string | null>(ADDRESS)
    const account = fresh(() => current.value)
    const loadOld = account.loadAccountData()

    notifyChainChange()
    await flush()
    expect(account.balances.value).toMatchObject([{ balance: '7' }])

    release()
    await loadOld
    expect(account.balances.value).toMatchObject([{ balance: '7' }])
    current.value = null
    await nextTick()
  })

  it('clears the previous account state before the new account loads', async () => {
    serveByAddress(Promise.resolve())
    const current = ref<string | null>(ADDRESS)
    const account = fresh(() => current.value)
    await account.loadAccountData()
    expect(account.unreceivedCount.value).toBe(3)

    accountService.getAccountInfo.mockImplementation(never)
    accountService.getPlasmaInfo.mockImplementation(never)
    accountService.getUnreceivedBlocks.mockImplementation(never)
    accountService.getDelegatedPillar.mockImplementation(never)
    rewardsService.getAllUncollectedRewards.mockImplementation(never)
    current.value = OTHER
    await nextTick()

    expect(account.balances.value).toEqual([])
    expect(account.znnBalance.value).toBe('0')
    expect(account.accountHeight.value).toBe(0)
    expect(account.currentPlasma.value).toBe(0)
    expect(account.fusedQsr.value).toBe('0')
    expect(account.unreceivedCount.value).toBe(0)
    expect(account.delegatedPillar.value).toBeNull()
    expect(account.totalZnnRewards.value).toBe('0')
    current.value = null
    await nextTick()
  })

  it('is not a new account after a lock until its reload finishes', async () => {
    const current = ref<string | null>(ADDRESS)
    const account = fresh(() => current.value)
    await account.loadBalances()
    expect(account.isNewAccount.value).toBe(true)

    current.value = null
    await nextTick()
    accountService.getAccountInfo.mockImplementation(never)
    current.value = ADDRESS
    await nextTick()

    expect(account.isNewAccount.value).toBe(false)
    current.value = null
    await nextTick()
  })
})

describe('shared address watcher', () => {
  const OTHER = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  let fresh: typeof import('./useAccount').useAccount

  beforeEach(async () => {
    vi.resetModules()
    fresh = (await import('./useAccount')).useAccount
  })

  it('loads once per address change however many callers there are', async () => {
    const current = ref<string | null>(ADDRESS)
    fresh(() => current.value)
    fresh(() => current.value)
    fresh(() => current.value)

    current.value = OTHER
    await nextTick()
    await flush()

    expect(accountService.getAccountInfo).toHaveBeenCalledTimes(1)
    expect(accountService.getAccountInfo).toHaveBeenCalledWith(OTHER)
    current.value = null
    await nextTick()
  })

  it('keeps watching after the scope of the first caller stops', async () => {
    const current = ref<string | null>(ADDRESS)
    const scope = effectScope()
    scope.run(() => fresh(() => current.value))
    scope.stop()

    current.value = OTHER
    await nextTick()
    await flush()

    expect(accountService.getAccountInfo).toHaveBeenCalledWith(OTHER)
    current.value = null
    await nextTick()
  })
})

describe('isLoading', () => {
  let fresh: typeof import('./useAccount').useAccount

  beforeEach(async () => {
    vi.resetModules()
    fresh = (await import('./useAccount')).useAccount
  })

  it('stays true until every read of a full load settles', async () => {
    let releasePlasma!: () => void
    accountService.getPlasmaInfo.mockReturnValue(
      new Promise((resolve) => {
        releasePlasma = () => resolve({ currentPlasma: 0, maxPlasma: 0, qsrAmount: 0n })
      })
    )
    const account = fresh(ADDRESS)

    const load = account.loadAccountData()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The balance read has finished: only a finished read sets isNewAccount.
    expect(account.isNewAccount.value).toBe(true)
    expect(account.isLoading.value).toBe(true)
    releasePlasma()
    await load
    expect(account.isLoading.value).toBe(false)
  })
})
