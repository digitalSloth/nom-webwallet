import { STORAGE_KEY_SELECTED_NODE } from '@/config'
import { storageService } from './storage/storage-service'
import { ZenonService } from './zenon-service'
import { useNetwork } from './composables/useNetwork'

/**
 * Adopts the node, chain id and network id in storage right now. Another
 * window (the popup) can switch the node after a long-lived window (the
 * approval window, the WalletConnect window) loaded its own config, so a
 * window calls this before it publishes or reports the node. Reconnects only
 * when the stored node differs from this window's node; a failed reconnect
 * rejects, and the window's node is the stored one either way.
 */
export async function adoptPersistedNetwork(): Promise<void> {
  const network = useNetwork()
  await network.syncNetworkConfig()
  const stored = await storageService.get<string>(STORAGE_KEY_SELECTED_NODE)
  const zenon = ZenonService.getInstance()
  if (!stored || stored === zenon.getNodeUrl()) return
  network.currentNode.value = stored
  await zenon.changeNode(stored)
}
