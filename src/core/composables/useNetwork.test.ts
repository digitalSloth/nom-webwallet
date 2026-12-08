import { beforeEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'
import {
  DEFAULT_NODE_URL,
  NODE_RETRY_MS,
  STORAGE_KEY_CHAIN_ID,
  STORAGE_KEY_NETWORK_ID,
  STORAGE_KEY_SELECTED_NODE,
} from '@/config'

const OTHER_NODE = 'wss://other.example:35998'

const state = {
  nodeUrl: DEFAULT_NODE_URL,
  walletChain: 1,
  // Chain id the frontier momentum reports, per node url.
  chains: {} as Record<string, number | Error>,
  // A frontier read of this node url waits on the promise.
  holds: {} as Partial<Record<string, Promise<void>>>,
  // What ensureConfigLoaded applies, as the persisted node and chain.
  persisted: null as { url: string; chainId: number } | null,
}

const store = vi.fn<(key: string, value: unknown) => Promise<void>>(async () => {})
let gate: Promise<void> | null = null

const zenonService = {
  getNodeUrl: () => state.nodeUrl,
  getChainId: () => state.walletChain,
  getNetworkId: () => 1,
  ensureConfigLoaded: async () => {
    if (state.persisted) {
      state.nodeUrl = state.persisted.url
      state.walletChain = state.persisted.chainId
    }
  },
  changeNode: vi.fn(async (url: string) => {
    if (gate) await gate
    state.nodeUrl = url
  }),
  getZenon: () => ({
    ledger: {
      getFrontierMomentum: async () => {
        const url = state.nodeUrl
        if (state.holds[url]) await state.holds[url]
        const chain = state.chains[url] ?? 1
        if (chain instanceof Error) throw chain
        return { height: 42, chainIdentifier: chain }
      },
    },
  }),
}

const updateNetworkConfig = vi.fn()

vi.mock('../zenon-service', () => ({
  ZenonService: { getInstance: () => zenonService, updateNetworkConfig },
  readPersistedChainId: async () => 1,
  readPersistedNetworkId: async () => 1,
}))
vi.mock('../transaction-service', () => ({
  TransactionService: { getInstance: () => ({ ensureInitialized: async () => {} }) },
}))
vi.mock('../storage/storage-service', () => ({
  storageService: { set: (k: string, v: unknown) => store(k, v) },
}))

type Mod = typeof import('./useNetwork')
type Health = typeof import('../node-health')
let mod: Mod
let health: Health

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.clearAllMocks()
  store.mockImplementation(async () => {})
  state.nodeUrl = DEFAULT_NODE_URL
  state.walletChain = 1
  state.chains = {}
  state.holds = {}
  state.persisted = null
  gate = null
  mod = await import('./useNetwork')
  health = await import('../node-health')
})

const entry = (url: string, chainId: number, networkId = chainId) => ({ url, chainId, networkId })

describe('useNetwork selectNode', () => {
  it('reverts and stores nothing when the node is on another chain', async () => {
    state.chains[OTHER_NODE] = 3
    const net = mod.useNetwork()

    const err = await net.selectNode(entry(OTHER_NODE, 1)).catch((e) => e)

    expect(err).toBeInstanceOf(mod.NodeChainMismatchError)
    expect(err.nodeChainId).toBe(3)
    expect(err.expectedChainId).toBe(1)
    expect(zenonService.changeNode).toHaveBeenLastCalledWith(DEFAULT_NODE_URL)
    expect(state.nodeUrl).toBe(DEFAULT_NODE_URL)
    expect(net.currentNode.value).toBe(DEFAULT_NODE_URL)
    expect(store).not.toHaveBeenCalled()
    expect(updateNetworkConfig).not.toHaveBeenCalled()
    expect(net.nodeDown.value).toBe(false)
    expect(net.isConnected.value).toBe(true)
    expect(net.error.value).toBe(err.message)
  })

  it('reverts the same way when the node is unreachable, with a plain error', async () => {
    state.chains[OTHER_NODE] = new Error('connect timeout')
    const net = mod.useNetwork()

    const err = await net.selectNode(entry(OTHER_NODE, 1)).catch((e) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(mod.NodeChainMismatchError)
    expect(err.message).toBe('connect timeout')
    expect(state.nodeUrl).toBe(DEFAULT_NODE_URL)
    expect(store).not.toHaveBeenCalled()
    expect(net.nodeDown.value).toBe(false)
    expect(net.isConnected.value).toBe(true)
  })

  it('still rejects with the mismatch when another check resolves chain 1 meanwhile', async () => {
    state.chains[OTHER_NODE] = 3
    const net = mod.useNetwork()
    let open: () => void = () => {}
    gate = new Promise<void>((resolve) => (open = resolve))

    const change = net.selectNode(entry(OTHER_NODE, 1)).catch((e) => e)
    // A check on the previous node (chain 1) completes while selectNode waits.
    await expect(net.checkConnection()).resolves.toBe(1)
    open()

    expect(await change).toBeInstanceOf(mod.NodeChainMismatchError)
    expect(store).not.toHaveBeenCalled()
  })

  it('stores the node and its IDs, applies them and updates the refs', async () => {
    state.chains[OTHER_NODE] = 3
    const net = mod.useNetwork()

    await net.selectNode(entry(OTHER_NODE, 3))

    expect(store).toHaveBeenCalledWith(STORAGE_KEY_SELECTED_NODE, OTHER_NODE)
    expect(store).toHaveBeenCalledWith(STORAGE_KEY_CHAIN_ID, 3)
    expect(store).toHaveBeenCalledWith(STORAGE_KEY_NETWORK_ID, 3)
    expect(updateNetworkConfig).toHaveBeenCalledWith(3, 3)
    expect(net.currentNode.value).toBe(OTHER_NODE)
    expect(net.chainId.value).toBe(3)
    expect(net.networkId.value).toBe(3)
    expect(net.error.value).toBeNull()
  })

  it('writes the previous values back and reconnects when persisting fails', async () => {
    state.chains[OTHER_NODE] = 3
    const net = mod.useNetwork()
    store.mockImplementation(async (key, value) => {
      if (key === STORAGE_KEY_CHAIN_ID && value === 3) throw new Error('disk')
    })

    const err = await net.selectNode(entry(OTHER_NODE, 3)).catch((e) => e)

    expect(err.message).toBe('disk')
    expect(store).toHaveBeenCalledWith(STORAGE_KEY_SELECTED_NODE, DEFAULT_NODE_URL)
    expect(store).toHaveBeenCalledWith(STORAGE_KEY_CHAIN_ID, 1)
    expect(store).toHaveBeenCalledWith(STORAGE_KEY_NETWORK_ID, 1)
    expect(updateNetworkConfig).not.toHaveBeenCalled()
    expect(zenonService.changeNode).toHaveBeenLastCalledWith(DEFAULT_NODE_URL)
    expect(net.currentNode.value).toBe(DEFAULT_NODE_URL)
    expect(net.chainId.value).toBe(1)
    expect(net.isConnected.value).toBe(true)
    expect(net.error.value).toBe('disk')
  })

  it('keeps isConnected true when the current node fails the new chain check', async () => {
    const net = mod.useNetwork()
    await net.checkConnection()

    const err = await net.selectNode(entry(DEFAULT_NODE_URL, 3)).catch((e) => e)

    expect(err).toBeInstanceOf(mod.NodeChainMismatchError)
    expect(zenonService.changeNode).toHaveBeenCalledTimes(1)
    expect(net.isConnected.value).toBe(true)
    expect(net.chainId.value).toBe(1)
    expect(store).not.toHaveBeenCalled()
  })
})

describe('useNetwork selectNode ordering', () => {
  it('changes the node and connection state only after the chain config is applied', async () => {
    state.chains[OTHER_NODE] = 3
    const net = mod.useNetwork()
    const order: string[] = []
    updateNetworkConfig.mockImplementationOnce(() => order.push('config'))
    watch(net.currentNode, (url) => order.push(`node ${url}`), { flush: 'sync' })
    watch(net.isConnected, (on) => order.push(`connected ${on}`), { flush: 'sync' })
    watch(net.chainId, (id) => order.push(`chain ${id}`), { flush: 'sync' })

    await net.selectNode(entry(OTHER_NODE, 3))

    expect(order).toEqual(['config', `node ${OTHER_NODE}`, 'chain 3', 'connected true'])
  })

  it('leaves the node and connection state alone when the chain check fails', async () => {
    state.chains[OTHER_NODE] = 3
    const net = mod.useNetwork()
    await net.checkConnection()
    const seen: string[] = []
    watch(net.currentNode, (url) => seen.push(url), { flush: 'sync' })

    await net.selectNode(entry(OTHER_NODE, 1)).catch(() => {})

    expect(seen).toEqual([])
  })

  it('starts a second switch only after the first one settles', async () => {
    const THIRD_NODE = 'wss://third.example:35998'
    const net = mod.useNetwork()
    let open: () => void = () => {}
    gate = new Promise<void>((resolve) => (open = resolve))

    const first = net.selectNode(entry(OTHER_NODE, 1))
    const second = net.selectNode(entry(THIRD_NODE, 1))
    await vi.advanceTimersByTimeAsync(0)
    expect(zenonService.changeNode).toHaveBeenCalledTimes(1)

    open()
    await Promise.all([first, second])

    expect(zenonService.changeNode.mock.calls.map((call) => call[0])).toEqual([
      OTHER_NODE,
      THIRD_NODE,
    ])
    expect(net.currentNode.value).toBe(THIRD_NODE)
  })
})

describe('useNetwork chain change', () => {
  async function resetSpy() {
    const reset = vi.fn()
    ;(await import('../chain-change')).onChainChange(reset)
    return reset
  }

  it('resets the chain caches once a switch to another chain is applied', async () => {
    state.chains[OTHER_NODE] = 3
    const reset = await resetSpy()
    const order: string[] = []
    updateNetworkConfig.mockImplementationOnce(() => order.push('config'))
    reset.mockImplementation(() => order.push('reset'))

    await mod.useNetwork().selectNode(entry(OTHER_NODE, 3))

    expect(order).toEqual(['config', 'reset'])
  })

  it('keeps the caches on a switch within the same chain or a failed switch', async () => {
    state.chains[OTHER_NODE] = 3
    const reset = await resetSpy()
    const net = mod.useNetwork()

    await net.selectNode(entry(OTHER_NODE, 1)).catch(() => {})
    await net.selectNode(entry(DEFAULT_NODE_URL, 1))

    expect(reset).not.toHaveBeenCalled()
  })

  it('resets the caches when another window persisted a different chain', async () => {
    const reset = await resetSpy()
    const net = mod.useNetwork()

    await net.syncNetworkConfig()
    expect(reset).not.toHaveBeenCalled()

    state.walletChain = 3
    await net.syncNetworkConfig()
    expect(reset).toHaveBeenCalledOnce()
  })
})

describe('useNetwork initialize', () => {
  const SAVED = 'wss://saved.example:35998'

  it('shows the saved node and chain while the first connection check runs', async () => {
    state.persisted = { url: SAVED, chainId: 3 }
    let open: () => void = () => {}
    state.holds[SAVED] = new Promise<void>((resolve) => (open = resolve))
    const net = mod.useNetwork()

    const init = net.initialize()
    await vi.advanceTimersByTimeAsync(0)

    expect(net.currentNode.value).toBe(SAVED)
    expect(net.chainId.value).toBe(3)
    open()
    await init
  })

  it('rolls a failed node switch during boot back to the saved node', async () => {
    state.persisted = { url: SAVED, chainId: 3 }
    state.chains[SAVED] = 3
    state.chains[OTHER_NODE] = 1
    let open: () => void = () => {}
    state.holds[SAVED] = new Promise<void>((resolve) => (open = resolve))
    const net = mod.useNetwork()

    const init = net.initialize()
    await vi.advanceTimersByTimeAsync(0)
    const change = net.selectNode(entry(OTHER_NODE, 3)).catch((e) => e)
    await vi.advanceTimersByTimeAsync(0)
    open()

    expect(await change).toBeInstanceOf(mod.NodeChainMismatchError)
    await init
    expect(zenonService.changeNode).toHaveBeenLastCalledWith(SAVED)
    expect(net.currentNode.value).toBe(SAVED)
    expect(net.chainId.value).toBe(3)
  })
})

describe('useNetwork checkConnection', () => {
  it('returns the chain id and clears nodeDown on success', async () => {
    health.reportNodeFailure()
    state.chains[DEFAULT_NODE_URL] = 3
    const net = mod.useNetwork()

    await expect(net.checkConnection()).resolves.toBe(3)

    expect(net.nodeDown.value).toBe(false)
    expect(net.isConnected.value).toBe(true)
  })

  it('returns null and sets nodeDown on failure', async () => {
    state.chains[DEFAULT_NODE_URL] = new Error('down')
    const net = mod.useNetwork()

    await expect(net.checkConnection()).resolves.toBeNull()

    expect(net.nodeDown.value).toBe(true)
    expect(net.isConnected.value).toBe(false)
    expect(net.error.value).toBe('down')
  })
})

describe('useNetwork initialize retry', () => {
  async function outageThenRecovery(options: { nodeRetry: boolean } | null) {
    if (options) mod.configureNetwork(options)
    state.chains[DEFAULT_NODE_URL] = new Error('down')
    const net = mod.useNetwork()
    await net.initialize()
    expect(net.nodeDown.value).toBe(true)
    state.chains[DEFAULT_NODE_URL] = 1
    await vi.advanceTimersByTimeAsync(NODE_RETRY_MS)
    return net
  }

  it('retries and clears nodeDown with nodeRetry on', async () => {
    const net = await outageThenRecovery({ nodeRetry: true })

    expect(net.nodeDown.value).toBe(false)
    expect(net.isConnected.value).toBe(true)
  })

  it('does not retry with nodeRetry off', async () => {
    const net = await outageThenRecovery({ nodeRetry: false })

    expect(net.nodeDown.value).toBe(true)
  })

  it('does not retry with the defaults', async () => {
    const net = await outageThenRecovery(null)

    expect(net.nodeDown.value).toBe(true)
  })
})
