import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createFakePort, installFakeChrome, settleStorage } from '@/test/fake-chrome'

const WALLETS_KEY = 'nom-wallet-storage'
const A = 'z1qyqszqgpqyqszqgpqyqszqgpqyqszqgp3cfdqg'
const B = 'z1qzal6c5s9rjnnxd2z7dvdhjxpmmj4fmw56a0mz'
const C = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
const SITE_A = 'https://a.example'
const SITE_B = 'https://b.example'

let env: ReturnType<typeof installFakeChrome>
let permissions: typeof import('@/core/site-permissions')

function storage(wallets: { base: string; accounts: string[] }[], active: string | null) {
  return {
    wallets: wallets.map((w) => ({
      baseAddress: w.base,
      accounts: w.accounts.map((address, index) => ({ address, index })),
    })),
    activeWalletAddress: wallets[0]?.base ?? null,
    activeAccountAddress: active,
  }
}

async function openPort(origin: string, tabId: number) {
  const port = createFakePort(origin, tabId)
  const { registerPort } = await import('@/sw/ports')
  registerPort(port as unknown as chrome.runtime.Port)
  return port
}

async function walletsChange(oldValue: unknown, newValue: unknown) {
  env.emitStorageChange({ [WALLETS_KEY]: { oldValue, newValue } }, 'local')
  await settleStorage()
}

beforeEach(async () => {
  vi.resetModules()
  env = installFakeChrome()
  permissions = await import('@/core/site-permissions')
  await import('@/sw/public-state')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('public state accountsChanged', () => {
  it('sends the new address only to origins approved for it', async () => {
    await permissions.grant(SITE_A, A)
    await permissions.grant(SITE_B, B)
    const portA = await openPort(SITE_A, 1)
    const portB = await openPort(SITE_B, 2)
    const wallet = [{ base: A, accounts: [A, B] }]

    await walletsChange(storage(wallet, A), storage(wallet, B))

    expect(portA.posted).toEqual([{ kind: 'event', name: 'accountsChanged', data: [] }])
    expect(portB.posted).toEqual([{ kind: 'event', name: 'accountsChanged', data: [B] }])
  })

  it('sends nothing when the active address stays the same', async () => {
    await permissions.grant(SITE_A, A)
    const port = await openPort(SITE_A, 1)

    await walletsChange(
      storage([{ base: A, accounts: [A] }], A),
      storage([{ base: A, accounts: [A, B] }], A)
    )

    expect(port.posted).toEqual([])
  })
})

describe('public state wallet removal', () => {
  it('prunes the removed wallet’s accounts from every grant', async () => {
    await permissions.grant(SITE_A, A)
    await permissions.grant(SITE_A, C)
    await permissions.grantMessages(SITE_A, B)
    await permissions.grant(SITE_B, C)

    await walletsChange(
      storage(
        [
          { base: A, accounts: [A, B] },
          { base: C, accounts: [C] },
        ],
        C
      ),
      storage([{ base: C, accounts: [C] }], C)
    )

    const [siteA, siteB] = await permissions.list()
    expect(siteA.accounts).toEqual([C])
    expect(siteA).not.toHaveProperty('messageAccounts')
    expect(siteB.accounts).toEqual([C])
  })

  it('revokes every grant and closes every port when the last wallet goes', async () => {
    await permissions.grant(SITE_A, A)
    const port = await openPort(SITE_A, 1)
    let postedAtDisconnect: unknown[] = []
    const disconnect = vi.spyOn(port, 'disconnect').mockImplementation(() => {
      postedAtDisconnect = [...port.posted]
    })

    await walletsChange(storage([{ base: A, accounts: [A] }], A), storage([], null))

    expect(await permissions.list()).toEqual([])
    expect(disconnect).toHaveBeenCalled()
    expect(postedAtDisconnect).toContainEqual({
      kind: 'event',
      name: 'accountsChanged',
      data: [],
    })
  })
})
