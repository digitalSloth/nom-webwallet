import {computed, ref} from 'vue'
import {WalletService} from '../wallet-service'
import type {Wallet} from '@/types'
import {getSendRecorder} from '../send-recorder'

// Module-level reactive state — shared across every useWallet() caller
const wallets = ref<Wallet[]>([])
const activeWallet = ref<Wallet | null>(null)
const activeAccountAddress = ref<string | null>(null)
const unlockedWallets = ref<string[]>([])
const isLoading = ref(false)
const error = ref<string | null>(null)

// Cached one-time initial load — shared so the router guard and the app shell
// don't each trigger a separate load on startup.
let loadPromise: Promise<boolean> | null = null
let latestLoad = 0
let latestResult: Promise<boolean> = Promise.resolve(true)

// Computed
const isActiveWalletUnlocked = computed(() => {
  return activeWallet.value ? unlockedWallets.value.includes(activeWallet.value.baseAddress) : false
})

const hasWallets = computed(() => wallets.value.length > 0)

export function useWallet() {
  const walletService = WalletService.getInstance()

  // Load all wallet data
  // Resolves true when the storage read succeeded, false when it failed.
  // Callers that must know their own call's outcome read this, not the
  // shared `error` ref, which a concurrent load resets. A load that a newer
  // one overtook applies nothing and resolves with the newest load, so the
  // state a caller reads afterwards is never older than its own read.
  function loadWalletData(): Promise<boolean> {
    const load = ++latestLoad
    const result = readWalletData(load)
    latestResult = result
    return result
  }

  async function readWalletData(load: number): Promise<boolean> {
    isLoading.value = true
    error.value = null

    try {
      const snapshot = await walletService.getSnapshot()
      if (load !== latestLoad) return latestResult

      wallets.value = snapshot.wallets
      activeWallet.value = snapshot.activeWallet
      activeAccountAddress.value = snapshot.activeAccount
      unlockedWallets.value = walletService.getUnlockedWallets()
      return true
    } catch (err) {
      console.error('Failed to load wallet data:', err)
      if (load !== latestLoad) return latestResult
      error.value = err instanceof Error ? err.message : 'Failed to load wallet data'
      return false
    } finally {
      if (load === latestLoad) isLoading.value = false
    }
  }

  // Load wallet data once; subsequent callers reuse the same promise, and a
  // failed load is dropped so the next call reads again.
  // Lets the router guard read accurate state even on a hard refresh.
  async function ensureLoaded(): Promise<void> {
    const attempt = (loadPromise ??= loadWalletData())
    if (!(await attempt) && loadPromise === attempt) loadPromise = null
  }

  // Import wallet from mnemonic
  async function importWallet(mnemonic: string, password: string, name?: string): Promise<Wallet> {
    isLoading.value = true
    error.value = null

    try {
      const wallet = await walletService.importWallet(mnemonic, password, name)
      await loadWalletData()
      return wallet
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to import wallet'
      throw err
    } finally {
      isLoading.value = false
    }
  }

  // Import a phrase, or restore the existing wallet it belongs to under a new password
  async function restoreWallet(mnemonic: string, password: string, name?: string): Promise<Wallet> {
    isLoading.value = true
    error.value = null

    try {
      const wallet = await walletService.restoreWallet(mnemonic, password, name)
      await loadWalletData()
      return wallet
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to restore wallet'
      throw err
    } finally {
      isLoading.value = false
    }
  }

  // Unlock wallet
  async function unlockWallet(address: string, password: string): Promise<void> {
    error.value = null

    try {
      await walletService.unlockWallet(address, password)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to unlock wallet'
      throw err
    }
  }

  // Lock wallet
  function lockWallet(address: string): void {
    walletService.lockWallet(address)
    unlockedWallets.value = walletService.getUnlockedWallets()
  }

  // Lock all wallets
  function lockAllWallets(): void {
    walletService.lockAll()
    unlockedWallets.value = []
  }

  // Set active wallet
  async function setActiveWallet(address: string): Promise<void> {
    error.value = null

    try {
      await walletService.setActiveWallet(address)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to set active wallet'
      throw err
    }
  }

  // Set active account
  async function setActiveAccount(address: string): Promise<void> {
    error.value = null

    try {
      await walletService.setActiveAccount(address)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to set active account'
      throw err
    }
  }

  // Rename wallet
  async function renameWallet(address: string, newName: string): Promise<void> {
    error.value = null

    try {
      await walletService.renameWallet(address, newName)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to rename wallet'
      throw err
    }
  }

  // Rename account
  async function renameAccount(
    walletAddress: string,
    accountAddress: string,
    newLabel: string
  ): Promise<void> {
    error.value = null

    try {
      await walletService.renameAccount(walletAddress, accountAddress, newLabel)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to rename account'
      throw err
    }
  }

  // Hide / show account
  async function setAccountHidden(
    walletAddress: string,
    accountAddress: string,
    hidden: boolean
  ): Promise<void> {
    error.value = null

    try {
      await walletService.setAccountHidden(walletAddress, accountAddress, hidden)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to update account visibility'
      throw err
    }
  }

  // Delete wallet
  async function deleteWallet(address: string): Promise<void> {
    error.value = null

    try {
      const removed = wallets.value.find((w) => w.baseAddress === address)
      await walletService.deleteWallet(address)
      if (removed) {
        const addresses = new Set(removed.accounts.map((a) => a.address))
        await getSendRecorder().removeFrom?.(addresses)
      }
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to delete wallet'
      throw err
    }
  }

  // Export mnemonic after verifying the wallet password
  async function exportMnemonicWithPassword(address: string, password: string): Promise<string> {
    return walletService.exportMnemonicWithPassword(address, password)
  }

  // Re-encrypt a wallet's key file under a new password
  async function changePassword(address: string, current: string, next: string): Promise<void> {
    await walletService.changePassword(address, current, next)
    await loadWalletData()
  }

  // Derive new account
  async function deriveAccount(walletAddress: string, label?: string): Promise<void> {
    error.value = null

    try {
      await walletService.deriveAccount(walletAddress, label)
      await loadWalletData()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to derive account'
      throw err
    }
  }

  // Re-reads which wallets are unlocked. Applies session expiry without a storage read.
  function refreshLockState(): void {
    const next = walletService.getUnlockedWallets()
    const current = unlockedWallets.value
    if (next.length !== current.length || next.some((a, i) => a !== current[i])) {
      unlockedWallets.value = next
    }
  }

  return {
    // State
    wallets,
    activeWallet,
    activeAccountAddress,
    unlockedWallets,
    isLoading,
    error,

    // Computed
    isActiveWalletUnlocked,
    hasWallets,

    // Methods
    loadWalletData,
    refreshLockState,
    ensureLoaded,
    importWallet,
    restoreWallet,
    unlockWallet,
    lockWallet,
    lockAllWallets,
    setActiveWallet,
    setActiveAccount,
    renameWallet,
    renameAccount,
    setAccountHidden,
    deleteWallet,
    exportMnemonicWithPassword,
    changePassword,
    deriveAccount,
  }
}
