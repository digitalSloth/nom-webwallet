import { ref, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import type { SessionTypes } from '@walletconnect/types'
import {
  STORAGE_KEY_CHAIN_ID,
  STORAGE_KEY_NETWORK_ID,
  STORAGE_KEY_SELECTED_NODE,
  STORAGE_KEY_WALLETS,
  WALLETCONNECT_ENABLED,
} from '@/config'
import { WalletConnectService, walletConnectSessions } from '../walletconnect-service'
import { readSessionMeta, type SessionMeta } from '../walletconnect-session-meta'
import { adoptPersistedNetwork } from '../persisted-network'
import { useWallet } from './useWallet'
import { useNetwork } from './useNetwork'

/**
 * Module-level singleton state for pairing and sessions only — approvals
 * belong to useDappApprovals. `sessions` itself lives in
 * walletconnect-service.ts (the module that receives the client's events);
 * this composable only adds the operation-status state around calling it,
 * matching useNetwork.ts's isChecking/error pattern.
 */
const isInitialized = ref(false)
const isPairing = ref(false)
const error = ref<string | null>(null)
const sessionMeta = ref<Record<string, SessionMeta>>({})
let metaReads = 0
let watchersStarted = false

// Only the newest read may assign, so a slow older read never overwrites it.
async function reloadSessionMeta(): Promise<void> {
  const count = ++metaReads
  try {
    const meta = await readSessionMeta()
    if (count === metaReads) sessionMeta.value = meta
  } catch (err) {
    console.error('Failed to read session meta:', err)
  }
}

export function useWalletConnect(): {
  isEnabled: boolean
  isInitialized: Ref<boolean>
  isPairing: Ref<boolean>
  sessions: ComputedRef<SessionTypes.Struct[]>
  error: Ref<string | null>
  initialize(): Promise<void>
  pair(uri: string): Promise<void>
  disconnect(topic: string): Promise<void>
  /** Session meta by topic. Web only: stays {} in the extension. */
  sessionMeta: Readonly<Ref<Record<string, SessionMeta>>>
  /** Ends every session in list order, continuing past failures; rejects with the first error after trying all. */
  disconnectAll(): Promise<void>
} {
  const service = WalletConnectService.getInstance()

  function startWatchers(): void {
    if (watchersStarted) return
    watchersStarted = true

    const wallet = useWallet()
    const network = useNetwork()

    watch(wallet.activeAccountAddress, (address) => {
      if (address) void service.setActiveAccount(address)
    })
    watch(network.chainId, (chainId) => void service.emitChainIdChange(chainId))

    if (!__IS_EXTENSION__) {
      watch(walletConnectSessions, () => void reloadSessionMeta(), { immediate: true })
    }

    // The extension's WalletConnect window keeps its own copy of wallet and
    // network state, and hears about a switch made in another window (the
    // main popup) only through storage. Re-reading it here moves the refs
    // above, so their watchers send the session events. A node switch also
    // moves this window's connection, so screens and znn_info show that node.
    if (__IS_EXTENSION__) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return
        if (STORAGE_KEY_WALLETS in changes) void wallet.loadWalletData()
        if (STORAGE_KEY_SELECTED_NODE in changes) {
          adoptPersistedNetwork().catch((err: unknown) =>
            console.error('Could not connect to the stored node:', err)
          )
        } else if (STORAGE_KEY_CHAIN_ID in changes || STORAGE_KEY_NETWORK_ID in changes) {
          void network.syncNetworkConfig()
        }
      })
    }
  }

  async function initialize(): Promise<void> {
    if (!WALLETCONNECT_ENABLED || isInitialized.value) return

    error.value = null
    try {
      await service.initialize()
      isInitialized.value = true
      startWatchers()
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to initialize WalletConnect'
      throw err
    }
  }

  async function pair(uri: string): Promise<void> {
    isPairing.value = true
    error.value = null
    try {
      await service.pair(uri)
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to pair'
      throw err
    } finally {
      isPairing.value = false
    }
  }

  async function disconnect(topic: string): Promise<void> {
    await service.disconnect(topic)
  }

  async function disconnectAll(): Promise<void> {
    let first: unknown
    let failed = false
    for (const { topic } of [...walletConnectSessions.value]) {
      try {
        await service.disconnect(topic)
      } catch (err) {
        if (!failed) {
          failed = true
          first = err
        }
      }
    }
    if (failed) throw first
  }

  return {
    isEnabled: WALLETCONNECT_ENABLED,
    isInitialized,
    isPairing,
    sessions: walletConnectSessions,
    error,
    initialize,
    pair,
    disconnect,
    sessionMeta,
    disconnectAll,
  }
}
