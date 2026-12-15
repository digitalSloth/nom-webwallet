import { DEFAULT_NODE_URL, STORAGE_KEY_CHAIN_ID, STORAGE_KEY_SELECTED_NODE, STORAGE_KEY_WALLETS } from '@/config'
import type { WalletStorage } from '@/types'
import type { PortEventMessage, ProviderEventName } from '@/core/inpage-protocol'
import { list as listGrantedOrigins, pruneAccounts, revokeAll } from '@/core/site-permissions'
import { broadcastEvent, disconnectAllPorts } from './ports'

/**
 * Reads address/chainId/nodeUrl straight from chrome.storage.local — never
 * via wallet-service.ts or zenon-service.ts, which pull in the SDK. Falls
 * back to DEFAULT_NODE_URL and chain 1 on a fresh install with no persisted
 * config, matching ZenonService's own constructor defaults (§6.8) so the
 * worker and the page never disagree.
 */

export async function getActiveAccountAddress(): Promise<string | null> {
  const stored = await chrome.storage.local.get(STORAGE_KEY_WALLETS)
  const data = stored[STORAGE_KEY_WALLETS] as WalletStorage | undefined
  return data?.activeAccountAddress ?? null
}

/** No wallet in storage at all — there is nothing to unlock into (§6.2). */
export async function hasAnyWallet(): Promise<boolean> {
  const stored = await chrome.storage.local.get(STORAGE_KEY_WALLETS)
  const data = stored[STORAGE_KEY_WALLETS] as WalletStorage | undefined
  return (data?.wallets.length ?? 0) > 0
}

export async function getChainId(): Promise<number> {
  const stored = await chrome.storage.local.get(STORAGE_KEY_CHAIN_ID)
  const value = stored[STORAGE_KEY_CHAIN_ID]
  // Same coercion as zenon-service.ts's sanitizeId, so the chain id a request
  // is bound to here matches what the approval window re-reads.
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1
}

export async function getNodeUrl(): Promise<string> {
  const stored = await chrome.storage.local.get(STORAGE_KEY_SELECTED_NODE)
  const value = stored[STORAGE_KEY_SELECTED_NODE]
  return typeof value === 'string' ? value : DEFAULT_NODE_URL
}

function eventMessage(name: ProviderEventName, data: unknown): PortEventMessage {
  return { kind: 'event', name, data }
}

async function broadcastToGrantedOrigins(message: PortEventMessage): Promise<void> {
  const origins = await listGrantedOrigins()
  for (const { origin } of origins) {
    broadcastEvent(origin, message)
  }
}

// Each origin hears the new address only when it was approved for it,
// and an empty list otherwise, so no site can collect the addresses of
// accounts it was never shown.
async function broadcastAccountsChanged(address: string | null): Promise<void> {
  const origins = await listGrantedOrigins()
  for (const { origin, accounts } of origins) {
    const shared = address !== null && accounts?.includes(address) === true
    broadcastEvent(origin, eventMessage('accountsChanged', shared ? [address] : []))
  }
}

function accountAddresses(data: WalletStorage | undefined): string[] {
  return (data?.wallets ?? []).flatMap((w) => w.accounts.map((a) => a.address))
}

// A removed wallet's accounts leave every grant. With no wallet left,
// every grant goes and every connected page is cut off.
async function dropRemovedAccounts(
  before: WalletStorage | undefined,
  after: WalletStorage | undefined
): Promise<void> {
  if ((before?.wallets.length ?? 0) > 0 && (after?.wallets.length ?? 0) === 0) {
    await revokeAll()
    disconnectAllPorts()
    return
  }
  const remaining = new Set(accountAddresses(after))
  await pruneAccounts(accountAddresses(before).filter((a) => !remaining.has(a)))
}

// Registered synchronously at module top level (background.ts imports this
// module for its side effect), so any storage write wakes a terminated
// worker and is never missed.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return

  if (STORAGE_KEY_WALLETS in changes) {
    // The wallets blob changes for many reasons (rename, derive, hide) that
    // are not an active-account switch — only broadcast when the active
    // address itself actually changed.
    const before = changes[STORAGE_KEY_WALLETS].oldValue as WalletStorage | undefined
    const after = changes[STORAGE_KEY_WALLETS].newValue as WalletStorage | undefined
    const oldAddress = before?.activeAccountAddress ?? null
    const newAddress = after?.activeAccountAddress ?? null
    void dropRemovedAccounts(before, after)
      .catch((err: unknown) => console.error('Pruning site permissions failed', err))
      .then(() => {
        if (oldAddress !== newAddress) return broadcastAccountsChanged(newAddress)
      })
  }

  if (STORAGE_KEY_CHAIN_ID in changes) {
    const value = changes[STORAGE_KEY_CHAIN_ID].newValue
    void broadcastToGrantedOrigins(eventMessage('chainChanged', typeof value === 'number' ? value : 1))
  }

  if (STORAGE_KEY_SELECTED_NODE in changes) {
    const value = changes[STORAGE_KEY_SELECTED_NODE].newValue
    void broadcastToGrantedOrigins(
      eventMessage('nodeChanged', typeof value === 'string' ? value : DEFAULT_NODE_URL)
    )
  }
})
