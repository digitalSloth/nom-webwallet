import { beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  getUnlockedWallets: vi.fn<() => string[]>(),
  deleteWallet: vi.fn(async () => {}),
}))

const recorder = vi.hoisted(() => ({
  begin: vi.fn(),
  release: vi.fn(async () => {}),
  removeFrom: vi.fn(async () => {}),
}))
vi.mock('../send-recorder', () => ({ getSendRecorder: () => recorder }))
vi.mock('../wallet-service', () => ({
  WalletService: { getInstance: () => service },
}))

const { useWallet } = await import('./useWallet')

beforeEach(() => {
  service.getSnapshot.mockResolvedValue({ wallets: [], activeWallet: null, activeAccount: null })
})

describe('useWallet.refreshLockState', () => {
  it('drops a wallet the service no longer reports', async () => {
    const wallet = useWallet()
    service.getUnlockedWallets.mockReturnValue(['z1a', 'z1b'])
    await wallet.loadWalletData()
    expect(wallet.unlockedWallets.value).toEqual(['z1a', 'z1b'])

    service.getUnlockedWallets.mockReturnValue(['z1b'])
    wallet.refreshLockState()

    expect(wallet.unlockedWallets.value).toEqual(['z1b'])
  })

  it('keeps the same array object when the list is unchanged', async () => {
    const wallet = useWallet()
    service.getUnlockedWallets.mockReturnValue(['z1a'])
    await wallet.loadWalletData()
    const before = wallet.unlockedWallets.value

    service.getUnlockedWallets.mockReturnValue(['z1a'])
    wallet.refreshLockState()

    expect(wallet.unlockedWallets.value).toBe(before)
  })

  it('replaces the array when the same count holds a different wallet', async () => {
    const wallet = useWallet()
    service.getUnlockedWallets.mockReturnValue(['z1a'])
    await wallet.loadWalletData()

    service.getUnlockedWallets.mockReturnValue(['z1b'])
    wallet.refreshLockState()

    expect(wallet.unlockedWallets.value).toEqual(['z1b'])
  })
})

describe('useWallet.deleteWallet', () => {
  it('deletes the send records of the removed wallet accounts through the active recorder', async () => {
    const wallet = useWallet()
    service.getSnapshot.mockResolvedValue({
      wallets: [
        { baseAddress: 'z1base', accounts: [{ address: 'z1a' }, { address: 'z1b' }] },
        { baseAddress: 'z1other', accounts: [{ address: 'z1c' }] },
      ],
      activeWallet: null,
      activeAccount: null,
    })
    service.getUnlockedWallets.mockReturnValue([])
    await wallet.loadWalletData()

    await wallet.deleteWallet('z1base')

    expect(service.deleteWallet).toHaveBeenCalledWith('z1base')
    expect(recorder.removeFrom).toHaveBeenCalledWith(new Set(['z1a', 'z1b']))
  })
})

describe('useWallet.loadWalletData', () => {
  const snapshot = (name: string) => ({
    wallets: [{ baseAddress: name, accounts: [] }],
    activeWallet: null,
    activeAccount: null,
  })

  it('applies the newest read when an older one resolves last', async () => {
    const wallet = useWallet()
    service.getUnlockedWallets.mockReturnValue([])
    let finishOld!: (value: unknown) => void
    service.getSnapshot
      .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)))
      .mockResolvedValueOnce(snapshot('z1new'))

    const older = wallet.loadWalletData()
    expect(await wallet.loadWalletData()).toBe(true)
    finishOld(snapshot('z1old'))

    expect(await older).toBe(true)
    expect(wallet.wallets.value.map((w) => w.baseAddress)).toEqual(['z1new'])
    expect(wallet.isLoading.value).toBe(false)
  })

  it('resolves an overtaken read only after the newest read applied', async () => {
    const wallet = useWallet()
    service.getUnlockedWallets.mockReturnValue([])
    let finishNew!: (value: unknown) => void
    service.getSnapshot
      .mockResolvedValueOnce(snapshot('z1old'))
      .mockReturnValueOnce(new Promise((resolve) => (finishNew = resolve)))

    const older = wallet.loadWalletData()
    const newer = wallet.loadWalletData()
    let olderDone = false
    void older.then(() => (olderDone = true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(olderDone).toBe(false)

    finishNew(snapshot('z1new'))
    await Promise.all([older, newer])
    expect(wallet.wallets.value.map((w) => w.baseAddress)).toEqual(['z1new'])
  })
})

describe('useWallet.ensureLoaded', () => {
  it('reads again after a failed first load', async () => {
    vi.resetModules()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fresh = (await import('./useWallet')).useWallet()
    service.getUnlockedWallets.mockReturnValue([])
    service.getSnapshot.mockClear()
    service.getSnapshot.mockRejectedValueOnce(new Error('storage'))

    await fresh.ensureLoaded()
    expect(fresh.error.value).toBe('storage')
    await fresh.ensureLoaded()
    await fresh.ensureLoaded()

    expect(service.getSnapshot).toHaveBeenCalledTimes(2)
    expect(fresh.error.value).toBeNull()
  })
})
