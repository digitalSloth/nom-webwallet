import { computed, effectScope, ref, watch } from 'vue'
import type { PlasmaLevel } from '../account-service'
import { AccountService } from '../account-service'
import { RewardsService } from '../rewards-service'
import { reportNodeFailure } from '../node-health'
import type { BalanceInfo } from '@/types'
import { addNumberDecimals, QSR_ZTS, ZNN_ZTS } from 'znn-typescript-sdk'
import { tokenDecimals } from '../token-decimals'
import { onChainChange } from '../chain-change'

// Module-level reactive state — shared across every useAccount() caller
const balances = ref<BalanceInfo[]>([])
const plasmaLevel = ref<PlasmaLevel>('low')
const currentPlasma = ref<number>(0)
const maxPlasma = ref<number>(0)
const fusedQsr = ref('0')
const unreceivedCount = ref(0)
const isLoading = ref(false)
const error = ref<string | null>(null)
const accountHeight = ref<number>(0)
const delegatedPillar = ref<string | null>(null)
const totalZnnRewards = ref<string>('0')
const totalQsrRewards = ref<string>('0')
// The address whose balances the last successful read covered.
const loadedFor = ref<string | null>(null)
// Bumped when the account changes and when a full load starts. A read
// that resolves after a newer bump belongs to an older load, so it is
// dropped instead of overwriting the state of the account now shown.
let generation = 0
// Loads in flight. isLoading stays true until the last one settles.
let pendingLoads = 0

function beginLoad(): void {
  pendingLoads++
  isLoading.value = true
}

function endLoad(): void {
  pendingLoads--
  isLoading.value = pendingLoads > 0
}

function resetAccountState() {
  balances.value = []
  plasmaLevel.value = 'low'
  currentPlasma.value = 0
  maxPlasma.value = 0
  fusedQsr.value = '0'
  unreceivedCount.value = 0
  accountHeight.value = 0
  delegatedPillar.value = null
  totalZnnRewards.value = '0'
  totalQsrRewards.value = '0'
  loadedFor.value = null
}

// The extension popup has no staking UI, so it skips the delegation and
// rewards reads.
let stakingEnabled = true

export function configureAccountData(options: { staking: boolean }): void {
  stakingEnabled = options.staking
}

// Computed balances
const znnBalance = computed(() => {
  const znn = balances.value.find((b) => b.tokenStandard === ZNN_ZTS.toString())
  return znn ? addNumberDecimals(znn.balance, znn.decimals) : '0'
})

const qsrBalance = computed(() => {
  const qsr = balances.value.find((b) => b.tokenStandard === QSR_ZTS.toString())
  return qsr ? addNumberDecimals(qsr.balance, qsr.decimals) : '0'
})

const tokenCount = computed(() => {
  return balances.value.filter((b) => BigInt(b.balance) > 0n).length
})

const POLL_INTERVAL_MS = 30_000

let pollTimer: ReturnType<typeof setInterval> | null = null

function startPolling(fn: () => void) {
  stopPolling()
  pollTimer = setInterval(fn, POLL_INTERVAL_MS)
}

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

// The address watcher is shared by every caller: the first call starts
// it in a detached scope, so it outlives the component that made the
// call and later calls add no second watcher. Every caller passes the
// active account, so the first caller's address stands for all.
let addressWatcherStarted = false
let reloadActive: (() => void) | null = null

function startAddressWatcher(address: () => string | null, load: () => Promise<void>): void {
  if (addressWatcherStarted) return
  addressWatcherStarted = true
  reloadActive = () => {
    if (address()) void load()
  }
  effectScope(true).run(() => {
    watch(address, (newAddress) => {
      generation++
      resetAccountState()
      if (newAddress) {
        void load()
        startPolling(load)
      } else {
        stopPolling()
      }
    })
  })
}

// Balances and plasma belong to one chain: a chain switch drops any
// read still in flight, clears the state and reloads from the new node.
onChainChange(() => {
  generation++
  resetAccountState()
  reloadActive?.()
})

export function useAccount(accountAddress: string | null | (() => string | null)) {
  const accountService = AccountService.getInstance()
  const rewardsService = RewardsService.getInstance()

  // Handles both a static and a reactive address
  const readAddress = (): string | null =>
    typeof accountAddress === 'function' ? accountAddress() : accountAddress
  const address = computed(readAddress)

  function isStale(startedAt: number, target: string): boolean {
    return startedAt !== generation || address.value !== target
  }

  const isNewAccount = computed(
    () =>
      address.value !== null &&
      loadedFor.value === address.value &&
      accountHeight.value === 0 &&
      balances.value.every((b) => BigInt(b.balance) === 0n)
  )

  // Load account balances
  async function loadBalances() {
    if (!address.value) {
      balances.value = []
      return
    }

    const target = address.value
    const startedAt = generation
    beginLoad()
    error.value = null

    try {
      const accInfo = await accountService.getAccountInfo(target)
      if (isStale(startedAt, target)) return

      balances.value = Object.entries(accInfo?.balanceInfoMap || {}).map(([zts, info]) => ({
        tokenStandard: zts,
        balance: info.balance.toString(),
        decimals: tokenDecimals(zts, info.token.decimals),
        symbol: info.token.symbol,
        name: info.token.name,
      }))

      // Update account height from blockCount
      accountHeight.value = accInfo?.blockCount || 0
      loadedFor.value = target
    } catch (err) {
      reportNodeFailure()
      if (isStale(startedAt, target)) return
      error.value = err instanceof Error ? err.message : 'Failed to load balances'
      console.error('Failed to load account balances:', err)
    } finally {
      endLoad()
    }
  }

  // Load plasma info
  async function loadPlasmaInfo() {
    if (!address.value) {
      plasmaLevel.value = 'low'
      currentPlasma.value = 0
      maxPlasma.value = 0
      fusedQsr.value = '0'
      return
    }

    const target = address.value
    const startedAt = generation
    try {
      const [plasmaInfo, quote] = await Promise.all([
        accountService.getPlasmaInfo(target),
        accountService.getBasicSendQuote(target),
      ])
      if (isStale(startedAt, target)) return
      currentPlasma.value = plasmaInfo.currentPlasma
      maxPlasma.value = plasmaInfo.maxPlasma
      fusedQsr.value = plasmaInfo.qsrAmount.toString()
      plasmaLevel.value = accountService.getPlasmaLevel(quote.available, quote.perSend)
    } catch (err) {
      console.error('Failed to load plasma info:', err)
      if (isStale(startedAt, target)) return
      plasmaLevel.value = 'low'
      currentPlasma.value = 0
      maxPlasma.value = 0
      fusedQsr.value = '0'
    }
  }

  // Load unreceived blocks count
  async function loadUnreceivedCount() {
    if (!address.value) {
      unreceivedCount.value = 0
      return
    }

    const target = address.value
    const startedAt = generation
    try {
      const result = await accountService.getUnreceivedBlocks(target, 0, 1)
      if (isStale(startedAt, target)) return
      unreceivedCount.value = result.count || result.list?.length || 0
    } catch (err) {
      console.error('Failed to load unreceived count:', err)
      if (isStale(startedAt, target)) return
      unreceivedCount.value = 0
    }
  }

  // Load delegation info
  async function loadDelegationInfo() {
    if (!address.value) {
      delegatedPillar.value = null
      return
    }

    const target = address.value
    const startedAt = generation
    try {
      const delegation = await accountService.getDelegatedPillar(target)
      if (isStale(startedAt, target)) return
      delegatedPillar.value = delegation?.name || null
    } catch (err) {
      console.error('Failed to load delegation info:', err)
      if (isStale(startedAt, target)) return
      delegatedPillar.value = null
    }
  }

  // Load rewards info
  async function loadRewardsInfo() {
    if (!address.value) {
      totalZnnRewards.value = '0'
      totalQsrRewards.value = '0'
      return
    }

    const target = address.value
    const startedAt = generation
    try {
      const rewards = await rewardsService.getAllUncollectedRewards(target)
      if (isStale(startedAt, target)) return

      const znnTotal = rewards.reduce((sum, reward) => {
        return sum + BigInt(reward.reward.znnAmount.toString())
      }, 0n)

      const qsrTotal = rewards.reduce((sum, reward) => {
        return sum + BigInt(reward.reward.qsrAmount.toString())
      }, 0n)

      totalZnnRewards.value = addNumberDecimals(znnTotal.toString(), 8)
      totalQsrRewards.value = addNumberDecimals(qsrTotal.toString(), 8)
    } catch (err) {
      console.error('Failed to load rewards info:', err)
      if (isStale(startedAt, target)) return
      totalZnnRewards.value = '0'
      totalQsrRewards.value = '0'
    }
  }

  // Load unreceived blocks (paginated)
  async function loadUnreceivedBlocks(page: number = 0, pageSize: number = 10) {
    if (!address.value) {
      return { list: [], count: 0, more: false }
    }

    try {
      return await accountService.getUnreceivedBlocks(address.value, page, pageSize)
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to load unreceived blocks'
      console.error('Failed to load unreceived blocks:', err)
      return { list: [], count: 0, more: false }
    }
  }

  // Load all account data
  async function loadAccountData() {
    if (!address.value) return

    generation++
    beginLoad()
    error.value = null

    try {
      await Promise.all([
        loadBalances(),
        loadPlasmaInfo(),
        loadUnreceivedCount(),
        ...(stakingEnabled ? [loadDelegationInfo(), loadRewardsInfo()] : []),
      ])
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Failed to load account data'
    } finally {
      endLoad()
    }
  }

  // Refresh all data
  async function refresh() {
    await loadAccountData()
  }

  // Reload data and maintain polling when the address changes
  startAddressWatcher(readAddress, loadAccountData)

  return {
    // State
    balances,
    plasmaLevel,
    currentPlasma,
    maxPlasma,
    fusedQsr,
    unreceivedCount,
    isLoading,
    error,
    accountHeight,
    delegatedPillar,
    totalZnnRewards,
    totalQsrRewards,

    // Computed
    znnBalance,
    qsrBalance,
    tokenCount,
    isNewAccount,

    // Methods
    loadBalances,
    loadPlasmaInfo,
    loadUnreceivedCount,
    loadDelegationInfo,
    loadRewardsInfo,
    loadUnreceivedBlocks,
    loadAccountData,
    refresh,
  }
}
