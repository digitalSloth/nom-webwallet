import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const OLD_NODE = 'wss://old.example:35998'
const NEW_NODE = 'wss://new.example:35998'

const store = new Map<string, unknown>()
const zenon = {
  nodeUrl: OLD_NODE,
  getNodeUrl: () => zenon.nodeUrl,
  changeNode: vi.fn(async (url: string) => {
    zenon.nodeUrl = url
  }),
}
const network = {
  currentNode: ref(OLD_NODE),
  syncNetworkConfig: vi.fn(async () => {}),
}

vi.mock('@/core/storage/storage-service', () => ({
  storageService: { get: async (key: string) => (store.has(key) ? store.get(key) : null) },
}))
vi.mock('@/core/zenon-service', () => ({ ZenonService: { getInstance: () => zenon } }))
vi.mock('@/core/composables/useNetwork', () => ({ useNetwork: () => network }))

const { adoptPersistedNetwork } = await import('@/core/persisted-network')

beforeEach(() => {
  store.clear()
  zenon.nodeUrl = OLD_NODE
  network.currentNode.value = OLD_NODE
  vi.clearAllMocks()
})

describe('adoptPersistedNetwork', () => {
  it('switches to the node another window stored', async () => {
    store.set('nom-wallet-selected-node', NEW_NODE)

    await adoptPersistedNetwork()

    expect(zenon.changeNode).toHaveBeenCalledWith(NEW_NODE)
    expect(network.currentNode.value).toBe(NEW_NODE)
  })

  it('applies the stored chain and network ids', async () => {
    await adoptPersistedNetwork()

    expect(network.syncNetworkConfig).toHaveBeenCalledTimes(1)
  })

  it('keeps the connection when the stored node is the current one', async () => {
    store.set('nom-wallet-selected-node', OLD_NODE)

    await adoptPersistedNetwork()

    expect(zenon.changeNode).not.toHaveBeenCalled()
  })

  it('keeps the connection when no node is stored', async () => {
    await adoptPersistedNetwork()

    expect(zenon.changeNode).not.toHaveBeenCalled()
  })

  it('rejects when the stored node cannot be reached and still shows the stored node', async () => {
    store.set('nom-wallet-selected-node', NEW_NODE)
    zenon.changeNode.mockRejectedValueOnce(new Error('Connection timed out'))

    await expect(adoptPersistedNetwork()).rejects.toThrow('Connection timed out')
    expect(network.currentNode.value).toBe(NEW_NODE)
  })
})
