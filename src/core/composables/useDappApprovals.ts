import { computed, ref } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import {
  approvalQueue,
  dequeueApproval,
  getHandlers,
  handledSinceEmpty,
  rebindApproval,
  type ApprovalHandlers,
  type PendingApproval,
} from '../dapp-approvals'
import { sessionManager } from '../session-manager'
import { signMessage } from '../message-signing'
import { InvalidParamsError } from '../message-guard'
import { TransactionService } from '../transaction-service'
import { readPersistedChainId } from '../zenon-service'
import { adoptPersistedNetwork } from '../persisted-network'
import { isAccountGranted } from '../site-permissions'
import { STORAGE_KEY_WALLETS } from '@/config'
import { useWallet } from './useWallet'
import { runActivity } from './useActivity'
import { decodeContractCall, isEmbeddedContract } from '../contract-call'
import { assertNoUnresolvedCall } from '../contract-guard'
import { coreTokenSymbol } from '../approval-display'
import type { TxMeta } from '../send-recorder'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { sealMessageBlock } from '../message-send'
import { trackTransaction } from './useTxTracker'

// Module-level reactive state — shared across every useDappApprovals() caller
const isBusy = ref(false)

/** Thrown before publishing when the approval expired or was dropped mid-send. */
class ApprovalLapsedError extends Error {}

/** What the dialog must tell the user after the last approve() call. */
export type ApproveNotice = 'accountChanged' | 'needsUnlock' | null
const notice = ref<ApproveNotice>(null)

const currentApproval = computed<PendingApproval | null>(() => approvalQueue.value[0] ?? null)
const pendingCount = computed(() => approvalQueue.value.length)
const queuePosition = computed(() => ({
  index: handledSinceEmpty.value + 1,
  total: handledSinceEmpty.value + approvalQueue.value.length,
}))

/**
 * Settles a pending approval exactly once. A handler failure — relay I/O from
 * phase 2 onward — is logged and swallowed rather than retried as a second
 * `handlers.reject` call; the approval is dequeued regardless of outcome.
 */
async function settle(id: string, call: () => Promise<void>): Promise<void> {
  try {
    await call()
  } catch (err) {
    console.error('dApp approval handler failed', err)
  } finally {
    dequeueApproval(id)
  }
}

/**
 * The approval window keeps its own wallet copy. This reloads it when
 * another window switches the wallet or account, so the lock state, the
 * unlock prompt and the mismatch warning follow the wallet that will sign.
 * The binding stays on `approval.account`.
 */
export function watchWalletStorage(): () => void {
  const wallet = useWallet()
  const listener: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (
    changes,
    areaName
  ) => {
    if (areaName === 'local' && STORAGE_KEY_WALLETS in changes) void wallet.loadWalletData()
  }
  chrome.storage.onChanged.addListener(listener)
  return () => chrome.storage.onChanged.removeListener(listener)
}

function dappMeta(block: AccountBlockTemplate, origin: string): TxMeta {
  const to = block.toAddress.toString()
  const contract = isEmbeddedContract(to)
  const decoded = contract ? decodeContractCall(to, block.data) : null
  const tokenStandard = block.tokenStandard.toString()
  const symbol = coreTokenSymbol(tokenStandard)
  return {
    kind: contract ? 'contract' : 'send',
    title: decoded ? `${decoded.contract} · ${decoded.method}` : 'dApp transaction',
    amount: block.amount.toString(),
    tokenStandard,
    ...(symbol ? { decimals: 8, symbol } : {}),
    recipient: to,
    origin,
  }
}

export function useDappApprovals(): {
  approvals: ComputedRef<PendingApproval[]>
  currentApproval: ComputedRef<PendingApproval | null>
  pendingCount: ComputedRef<number>
  queuePosition: ComputedRef<{ index: number; total: number }>
  isBusy: Ref<boolean>
  notice: Ref<ApproveNotice>
  accountMismatch: ComputedRef<boolean>
  needsUnlockPrompt: ComputedRef<boolean>
  settleEmptyLocked(close: () => void): void
  approve(id: string): Promise<{ kind: 'sendBlock'; hash: string } | null>
  changeConnectAccount(id: string, address: string): Promise<'changed' | 'refused'>
  reject(id: string): Promise<void>
} {
  const wallet = useWallet()

  const accountMismatch = computed(() => {
    const approval = currentApproval.value
    const active = wallet.activeAccountAddress.value
    return approval !== null && active !== null && active !== approval.account
  })

  // Unlocking the active wallet only helps when it is the wallet that will
  // sign. After a switch to another account the request is refused, so the
  // prompt would ask for a password that cannot help.
  const needsUnlockPrompt = computed(
    () =>
      wallet.activeWallet.value !== null &&
      !wallet.isActiveWalletUnlocked.value &&
      !accountMismatch.value
  )

  // Runs when the grace period after an empty, locked queue ends. Sessions
  // are shared across windows, so this window never locks. A pending notice
  // keeps the window open until the idle timer or "Lock and close".
  function settleEmptyLocked(close: () => void): void {
    if (currentApproval.value || isBusy.value) return
    if (notice.value) {
      notice.value = null
      return
    }
    close()
  }

  // `id` is the approval the caller saw rendered when the click happened. If
  // the queue head has since moved on — the previous head settled between the
  // click and this call — this is a no-op rather than acting on whatever is
  // now current, so a click can never approve/reject a different request
  // than the one on screen when it was made.
  async function approve(id: string): Promise<{ kind: 'sendBlock'; hash: string } | null> {
    notice.value = null
    const approval = currentApproval.value
    if (!approval || approval.id !== id || isBusy.value) return null

    isBusy.value = true
    try {
      // Guard: expiry. Responding to an expired request is worse than silence.
      if (approval.expiresAt !== undefined && approval.expiresAt <= Date.now()) {
        dequeueApproval(approval.id)
        return null
      }

      // Guard: missing handlers. Fetched before any handler.reject call below,
      // so an entry with no handlers cannot wedge the head of the queue.
      const handlers: ApprovalHandlers | undefined = getHandlers(approval.id)
      if (!handlers) {
        dequeueApproval(approval.id)
        return null
      }

      // The approval can expire, or its session can end and drop it, during
      // any await below. Checked after each one and right before publishing:
      // a lapsed approval is dequeued without an answer, like an expired one.
      const isLive = (): boolean =>
        (approval.expiresAt === undefined || approval.expiresAt > Date.now()) &&
        getHandlers(approval.id) === handlers

      // Re-read storage rather than trusting this window's copy: another
      // window may have switched the active account or chain since this one
      // loaded, and the dApp has already been told about that switch.
      const [loaded, chainId] = await Promise.all([wallet.loadWalletData(), readPersistedChainId()])
      if (!isLive()) {
        dequeueApproval(approval.id)
        return null
      }
      // A failed read leaves this window's previous copy in place, which is
      // not the re-read the guard below relies on.
      if (!loaded) {
        await settle(approval.id, () => handlers.reject({ reason: 'walletLocked' }))
        return null
      }
      const activeWallet = wallet.activeWallet.value
      const activeAddress = wallet.activeAccountAddress.value
      const account = activeWallet?.accounts.find((acc) => acc.address === activeAddress)

      if (!activeWallet || !activeAddress || !account) {
        await settle(approval.id, () => handlers.reject({ reason: 'walletLocked' }))
        return null
      }

      // Guard: binding. The approval signs only with the account and chain
      // it was shown with. Everything below signs with the locals read
      // above (activeWallet, account), never with the wallet refs: the
      // storage listener can reload those refs at any await.
      if (account.address !== approval.account || chainId !== approval.chainId) {
        notice.value = 'accountChanged'
        await settle(approval.id, () => handlers.reject({ reason: 'accountChanged' }))
        return null
      }

      // Guard: grant. An in-page site revoked while its request waited, or
      // one never approved for the signing account, gets no signature and
      // no send.
      if (
        approval.surface === 'inpage' &&
        approval.action.kind !== 'connect' &&
        !(await isAccountGranted(approval.origin, account.address))
      ) {
        await settle(approval.id, () => handlers.reject({ reason: 'notConnected' }))
        return null
      }

      if (approval.action.kind === 'connect') {
        await settle(approval.id, () =>
          handlers.resolve({ kind: 'connect', address: account.address })
        )
        return null
      }

      // Guard: locked wallet, for messageAccess, signMessage and sendBlock. The active
      // wallet has no session in this window (a session timeout, or a wallet
      // switch that landed after the last refresh), so this keeps the request
      // and reports needsUnlock. The approval screen shows the unlock field
      // for the active wallet.
      const keyStore = sessionManager.getKeyStore(activeWallet.baseAddress)
      if (!keyStore) {
        notice.value = 'needsUnlock'
        return null
      }
      if (approval.action.kind === 'messageAccess') {
        await settle(approval.id, () =>
          handlers.resolve({ kind: 'messageAccess', address: account.address })
        )
        return null
      }
      const keyPair = keyStore.getKeyPair(account.index)
      const action = approval.action

      try {
        if (action.kind === 'signMessage') {
          const { message } = action
          const { signature, publicKey } = signMessage(message, keyPair)
          await settle(approval.id, () =>
            handlers.resolve({
              kind: 'signMessage',
              message,
              address: account.address,
              publicKey,
              signature,
            })
          )
        } else {
          // A message is sealed here, in the trusted context that signs, from
          // the exact content the approval screen showed.
          const block =
            action.kind === 'sendMessage'
              ? sealMessageBlock(action, keyPair, approval.chainId)
              : action.block
          const meta = {
            ...dappMeta(block, approval.origin),
            ...(action.kind === 'sendMessage' ? { title: 'Encrypted message' } : {}),
          }
          // Publishes to the node another window may have switched to since
          // this one loaded.
          await adoptPersistedNetwork()
          const call = await assertNoUnresolvedCall(block, account.address)
          const sent = await runActivity('Sending dApp transaction', () =>
            TransactionService.getInstance().sendEmbeddedContractBlock(
              block,
              keyPair,
              () => {
                if (!isLive()) throw new ApprovalLapsedError()
              },
              { ...meta, from: account.address, ...(call ? { call } : {}) }
            )
          )
          void trackTransaction('dApp transaction', sent, meta)
          await settle(approval.id, () => handlers.resolve({ kind: 'sendBlock', block: sent }))
          return { kind: 'sendBlock', hash: sent.hash.toString() }
        }
      } catch (err) {
        if (err instanceof ApprovalLapsedError) {
          dequeueApproval(approval.id)
        } else if (err instanceof InvalidParamsError) {
          await settle(approval.id, () =>
            handlers.reject({ reason: 'invalidParams', detail: err.message })
          )
        } else {
          const detail = err instanceof Error ? err.message : 'Failed to send.'
          await settle(approval.id, () => handlers.reject({ reason: 'sendFailed', detail }))
        }
      }
      return null
    } finally {
      isBusy.value = false
    }
  }

  // Re-binds the pending connect to another stored account and makes that
  // account the active one, so the account on screen, the page entry and
  // the active account agree again. approve() still re-checks all three.
  async function changeConnectAccount(id: string, address: string): Promise<'changed' | 'refused'> {
    notice.value = null
    const approval = currentApproval.value
    if (!approval || approval.id !== id || approval.action.kind !== 'connect' || isBusy.value) {
      return 'refused'
    }

    isBusy.value = true
    try {
      const handlers = getHandlers(id)
      if (!handlers) return 'refused'
      const isLive = (): boolean =>
        (approval.expiresAt === undefined || approval.expiresAt > Date.now()) &&
        getHandlers(id) === handlers
      if (!isLive()) return 'refused'

      const loaded = await wallet.loadWalletData()
      if (!loaded || !isLive()) return 'refused'

      const known = wallet.wallets.value.some((w) => w.accounts.some((a) => a.address === address))
      if (!known) return 'refused'

      if (handlers.rebind) {
        let ok = false
        try {
          ok = await handlers.rebind(address)
        } catch {
          ok = false
        }
        if (!ok || !isLive()) return 'refused'
      }

      try {
        await wallet.setActiveAccount(address)
      } catch {
        return 'refused'
      }

      return rebindApproval(id, address) ? 'changed' : 'refused'
    } finally {
      isBusy.value = false
    }
  }

  async function reject(id: string): Promise<void> {
    notice.value = null
    const approval = currentApproval.value
    if (!approval || approval.id !== id || isBusy.value) return

    isBusy.value = true
    try {
      if (approval.expiresAt !== undefined && approval.expiresAt <= Date.now()) {
        dequeueApproval(approval.id)
        return
      }

      const handlers = getHandlers(approval.id)
      if (!handlers) {
        dequeueApproval(approval.id)
        return
      }

      await settle(approval.id, () => handlers.reject({ reason: 'userRejected' }))
    } finally {
      isBusy.value = false
    }
  }

  return {
    approvals: approvalQueue,
    currentApproval,
    pendingCount,
    queuePosition,
    isBusy,
    notice,
    accountMismatch,
    needsUnlockPrompt,
    settleEmptyLocked,
    approve,
    changeConnectAccount,
    reject,
  }
}
