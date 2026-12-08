import {
  accountBlockProblem,
  encryptedMessageParamsProblem,
  ERR_INVALID_PARAMS,
  ERR_NOT_CONNECTED,
  ERR_TOO_MANY_REQUESTS,
  ERR_TRANSPORT_OR_SEND_FAILED,
  ERR_UNKNOWN_METHOD,
  ERR_WALLET_UNAVAILABLE,
  INTERNAL_MESSAGE_CHANNEL,
  openParamsProblem,
  PROVIDER_MESSAGE_CHANNEL,
  PROVIDER_PORT_NAME,
  sendTransactionParamsProblem,
  ZNN_ACCOUNTS,
  ZNN_CHAIN_ID,
  ZNN_CONNECT,
  ZNN_DECRYPT_INSCRIPTIONS,
  ZNN_DECRYPT_MESSAGES,
  ZNN_DISCONNECT,
  ZNN_IS_GRANTED,
  ZNN_NODE_URL,
  ZNN_REQUEST_MESSAGE_ACCESS,
  ZNN_SEND_ENCRYPTED_MESSAGE,
  ZNN_SEND_TRANSACTION,
  ZNN_SIGN,
  ZNN_SIGN_AND_SEND_BLOCK,
  type ApprovalsRebindMessage,
  type ApprovalsSettleMessage,
  type InboxEntry,
  type PortMessageToWorker,
  type PortRequestMessage,
  type PortResyncMessage,
  type PromptingMethod,
  type ReadOnlyRequest,
  type ReadOnlyResponse,
  type SitesRevokeMessage,
} from '@/core/inpage-protocol'
import { messageProblem } from '@/core/message-guard'
import { encryptedMessageRequest, type MessageToOpen } from '@/core/message-envelope'
import { sealParamsProblem, type SealedToOpen } from '@/core/sealed-box'
import {
  grant,
  grantMessages,
  isAccountGranted,
  isGranted,
  isSecureMessageOrigin,
  isWebOrigin,
  revoke,
  revokeAll,
  revokeMessages,
  touch,
} from '@/core/site-permissions'
import {
  addressOfPublicKey,
  decryptForOrigin,
  decryptInscriptionsForOrigin,
  hexToBytes,
} from './message-decrypt'
import { getActiveAccountAddress, getChainId, getNodeUrl, hasAnyWallet } from './public-state'
import { disconnectAllPorts, disconnectPortsForOrigin, registerPort } from './ports'
import {
  addToInbox,
  isTracked,
  openOrFocusApprovalWindow,
  rebindConnect,
  redeliverTo,
  rejectWhere,
  settle,
  trackedIds,
} from './approval-inbox'
import { panelWindowFor, rejectClosedPanels } from './side-panel-approvals'

/**
 * Channel routing, permission checks, and answers for both the read-only
 * one-shot channel (§6.3, §6.4) and the prompting port channel, plus the
 * approval window's internal settle notification (§6.5). Registered
 * synchronously at module top level — background.ts imports this module for
 * its side effect — so any message wakes a terminated worker.
 */

const PROMPTING_METHODS: readonly PromptingMethod[] = [
  ZNN_CONNECT,
  ZNN_SIGN,
  ZNN_SEND_TRANSACTION,
  ZNN_SIGN_AND_SEND_BLOCK,
  ZNN_REQUEST_MESSAGE_ACCESS,
  ZNN_SEND_ENCRYPTED_MESSAGE,
]

// One decrypt at a time per origin: each call runs a key derivation and up to
// 50 key agreements synchronously, so a flood from one origin must queue. Each
// queued call holds its params (up to about 1 MB), so the queue has a depth cap.
const decryptChains = new Map<string, Promise<unknown>>()
const decryptsPending = new Map<string, number>()
const MAX_PENDING_DECRYPTS_PER_ORIGIN = 4

const TOO_MANY_DECRYPTS_ERROR = {
  code: ERR_TOO_MANY_REQUESTS,
  message: 'Too many pending decrypt requests.',
}

/** Queues `decrypt` behind the origin's earlier ones, or returns null when the queue is full. */
function decryptInTurn<T>(origin: string, decrypt: () => Promise<T>): Promise<T> | null {
  const pending = decryptsPending.get(origin) ?? 0
  if (pending >= MAX_PENDING_DECRYPTS_PER_ORIGIN) return null
  decryptsPending.set(origin, pending + 1)

  const previous = decryptChains.get(origin) ?? Promise.resolve()
  const run = previous.then(decrypt)
  const tail = run.then(
    () => undefined,
    () => undefined
  )
  decryptChains.set(origin, tail)
  void tail.then(() => {
    const left = (decryptsPending.get(origin) ?? 1) - 1
    if (left > 0) decryptsPending.set(origin, left)
    else decryptsPending.delete(origin)
    if (decryptChains.get(origin) === tail) decryptChains.delete(origin)
  })
  return run
}

const INSECURE_ORIGIN_ERROR = {
  code: ERR_NOT_CONNECTED,
  message: 'Message access needs an https page or a localhost page.',
}

const DISCONNECTED_ERROR = {
  code: ERR_NOT_CONNECTED,
  message: 'The site was disconnected from the wallet.',
}

const ACCOUNT_NOT_CONNECTED_ERROR = {
  code: ERR_NOT_CONNECTED,
  message: 'The active account is not connected to this site.',
}

const MESSAGES_REVOKED_ERROR = {
  code: ERR_NOT_CONNECTED,
  message: 'Message access was revoked for this site.',
}

// --- Read-only, one-shot channel (§6.3, §6.4) ---

function isReadOnlyRequest(message: unknown): message is ReadOnlyRequest {
  const m = message as Partial<ReadOnlyRequest> | undefined
  return !!m && m.channel === PROVIDER_MESSAGE_CHANNEL && typeof m.method === 'string'
}

async function handleReadOnlyRequest(
  message: ReadOnlyRequest,
  sender: chrome.runtime.MessageSender
): Promise<ReadOnlyResponse> {
  const origin = sender.origin
  if (!isWebOrigin(origin)) {
    return { granted: false, error: { code: ERR_NOT_CONNECTED, message: 'No sender origin.' } }
  }

  const granted = await isGranted(origin)

  switch (message.method) {
    case ZNN_IS_GRANTED:
      return { granted }

    // Only an account approved for this origin is shared, so a site
    // never learns the addresses of the wallet's other accounts.
    case ZNN_ACCOUNTS: {
      if (!granted) return { granted, result: [] }
      void touch(origin)
      const address = await getActiveAccountAddress()
      const shared = address !== null && (await isAccountGranted(origin, address))
      return { granted, result: shared ? [address] : [] }
    }

    // The chain id is public, non-sensitive data, answered regardless of
    // grant, matching desktop's znn_info (§2.1).
    case ZNN_CHAIN_ID:
      return { granted, result: await getChainId() }

    // The node URL can be a private custom endpoint, with a path or query
    // that grants access to it, so only a connected origin gets it.
    case ZNN_NODE_URL:
      if (!granted) {
        return {
          granted,
          error: { code: ERR_NOT_CONNECTED, message: 'Connect to the wallet to read its node.' },
        }
      }
      return { granted, result: await getNodeUrl() }

    // Answered only for a connected origin whose account has a message
    // grant; decryptForOrigin re-checks the grant and the unlock on every
    // call. It never prompts.
    case ZNN_DECRYPT_MESSAGES: {
      if (!isSecureMessageOrigin(origin)) return { granted, error: INSECURE_ORIGIN_ERROR }
      if (!granted) {
        return {
          granted,
          error: { code: ERR_NOT_CONNECTED, message: 'Connect to the wallet to read messages.' },
        }
      }
      const problem = openParamsProblem(message.params)
      if (problem) {
        return { granted, error: { code: ERR_INVALID_PARAMS, message: problem } }
      }
      void touch(origin)
      const items = message.params as MessageToOpen[]
      const queued = decryptInTurn(origin, () => decryptForOrigin(origin, items))
      if (!queued) return { granted, error: TOO_MANY_DECRYPTS_ERROR }
      return { granted, ...(await queued) }
    }

    // The same gate and the same per-origin queue as ZNN_DECRYPT_MESSAGES.
    case ZNN_DECRYPT_INSCRIPTIONS: {
      if (!isSecureMessageOrigin(origin)) return { granted, error: INSECURE_ORIGIN_ERROR }
      if (!granted) {
        return {
          granted,
          error: {
            code: ERR_NOT_CONNECTED,
            message: 'Connect to the wallet to read inscriptions.',
          },
        }
      }
      const problem = sealParamsProblem(message.params)
      if (problem) {
        return { granted, error: { code: ERR_INVALID_PARAMS, message: problem } }
      }
      void touch(origin)
      const items = message.params as SealedToOpen[]
      const queued = decryptInTurn(origin, () => decryptInscriptionsForOrigin(origin, items))
      if (!queued) return { granted, error: TOO_MANY_DECRYPTS_ERROR }
      return { granted, ...(await queued) }
    }

    // The page's queued requests settle too, so none of them can be approved
    // once the site is disconnected.
    case ZNN_DISCONNECT:
      if (granted) await revoke(origin)
      await rejectWhere((e) => e.origin === origin, DISCONNECTED_ERROR)
      // The site's other tabs hold the grant's address too.
      disconnectPortsForOrigin(origin)
      return { granted: false }

    default:
      return {
        granted,
        error: {
          code: ERR_UNKNOWN_METHOD,
          message: `Unknown method '${message.method as string}'.`,
        },
      }
  }
}

// --- Prompting, port channel (§6.4) ---

function isPromptingMethod(method: string): method is PromptingMethod {
  return (PROMPTING_METHODS as readonly string[]).includes(method)
}

/** The params check plus the public key to address match, so a bad key opens no window. */
function encryptedMessageProblem(params: unknown): string | null {
  const problem = encryptedMessageParamsProblem(params)
  if (problem) return problem
  const { to, publicKey } = encryptedMessageRequest(params)
  return addressOfPublicKey(hexToBytes(publicKey)) === to
    ? null
    : 'The public key does not belong to the recipient.'
}

/**
 * What the inbox keeps of a request: only the fields the method's validator
 * knows, re-shaped. A page cannot park an oversized extra field in the
 * session area, and the approval screens read the same fields as before.
 * Call it only for params that passed `validateParams`.
 */
function inboxParams(method: PromptingMethod, params: unknown): unknown {
  switch (method) {
    case ZNN_CONNECT:
    case ZNN_REQUEST_MESSAGE_ACCESS:
      return undefined
    case ZNN_SIGN:
      return params
    case ZNN_SEND_TRANSACTION: {
      const { to, tokenStandard, amount } = params as Record<string, unknown>
      return { to, tokenStandard, amount }
    }
    case ZNN_SIGN_AND_SEND_BLOCK: {
      const block = params as Record<string, unknown>
      if (block.blockType === 3) return { blockType: 3, fromBlockHash: block.fromBlockHash }
      return {
        blockType: 2,
        toAddress: block.toAddress,
        tokenStandard: block.tokenStandard,
        amount: block.amount,
        ...(block.data !== undefined && { data: block.data }),
      }
    }
    case ZNN_SEND_ENCRYPTED_MESSAGE: {
      const { to, publicKey, content } = encryptedMessageRequest(params)
      return {
        to,
        publicKey,
        body: content.body,
        ...(content.replyTo !== null && { replyTo: content.replyTo }),
      }
    }
  }
}

function validateParams(method: PromptingMethod, params: unknown): string | null {
  switch (method) {
    case ZNN_CONNECT:
    case ZNN_REQUEST_MESSAGE_ACCESS:
      return null
    case ZNN_SIGN:
      return messageProblem(params)
    case ZNN_SEND_TRANSACTION:
      return sendTransactionParamsProblem(params)
    case ZNN_SIGN_AND_SEND_BLOCK:
      return accountBlockProblem(params)
    case ZNN_SEND_ENCRYPTED_MESSAGE:
      return encryptedMessageProblem(params)
  }
}

// The tab title and favicon URL come from the page, and the inbox keeps them in
// the session area, so each has a bound. A favicon URL is dropped rather than
// cut, because a cut URL points somewhere else.
const MAX_TAB_TITLE_CHARS = 200
const MAX_FAVICON_URL_CHARS = 2048

function boundedFavicon(url: string | undefined): string | undefined {
  return url !== undefined && url.length <= MAX_FAVICON_URL_CHARS ? url : undefined
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}

async function handlePortRequest(
  port: chrome.runtime.Port,
  message: PortRequestMessage
): Promise<void> {
  const sender = port.sender
  const origin = sender?.origin
  const tabId = sender?.tab?.id
  const frameId = sender?.frameId
  const { id, method, params } = message

  // Can't attribute this request to one site and frame; nothing safe to do.
  if (!isWebOrigin(origin) || tabId === undefined || frameId === undefined) return

  // Idempotent by id: a request whose id is already tracked creates nothing
  // and replies accepted again — without this a lost `accepted` would turn
  // one re-sent request into two dialogs (§6.4).
  if (await isTracked(id)) {
    port.postMessage({ kind: 'accepted', id })
    return
  }

  if (!isPromptingMethod(method)) {
    port.postMessage({
      kind: 'outcome',
      id,
      error: { code: ERR_UNKNOWN_METHOD, message: `Unknown method '${method}'.` },
    })
    return
  }

  // znn_connect is exempt from the not-granted rule — it arrives from an
  // ungranted origin by definition, so without this exemption the surface
  // could never bootstrap (§6.4).
  if (method !== ZNN_CONNECT && !(await isGranted(origin))) {
    port.postMessage({
      kind: 'outcome',
      id,
      error: { code: ERR_NOT_CONNECTED, message: 'Origin is not connected.' },
    })
    return
  }

  const needsSecureOrigin =
    method === ZNN_REQUEST_MESSAGE_ACCESS || method === ZNN_SEND_ENCRYPTED_MESSAGE
  if (needsSecureOrigin && !isSecureMessageOrigin(origin)) {
    port.postMessage({ kind: 'outcome', id, error: INSECURE_ORIGIN_ERROR })
    return
  }

  if (!(await hasAnyWallet())) {
    port.postMessage({
      kind: 'outcome',
      id,
      error: { code: ERR_WALLET_UNAVAILABLE, message: 'No wallet exists.' },
    })
    return
  }

  // Validated in the worker, before any window opens — a malformed request
  // never becomes a dialog (§6.4).
  const problem = validateParams(method, params)
  if (problem) {
    port.postMessage({ kind: 'outcome', id, error: { code: ERR_INVALID_PARAMS, message: problem } })
    return
  }

  const account = await getActiveAccountAddress()
  if (!account) {
    port.postMessage({
      kind: 'outcome',
      id,
      error: { code: ERR_WALLET_UNAVAILABLE, message: 'No active account.' },
    })
    return
  }

  // Every request but connect signs with, or reveals, the active account,
  // so that account must be one the origin was approved for.
  if (method !== ZNN_CONNECT && !(await isAccountGranted(origin, account))) {
    port.postMessage({ kind: 'outcome', id, error: ACCOUNT_NOT_CONNECTED_ERROR })
    return
  }

  const tab = sender?.tab
  const panelWindowId = await panelWindowFor(tab?.windowId)
  // The tab's title and favicon belong to the top frame's site, so a subframe
  // request carries neither and shows under its own origin.
  const isTopFrame = frameId === 0
  const entry: InboxEntry = {
    id,
    origin,
    tabId,
    frameId,
    topFrameHost: isTopFrame ? undefined : hostOf(tab?.url),
    title: isTopFrame ? tab?.title?.slice(0, MAX_TAB_TITLE_CHARS) : undefined,
    favicon: isTopFrame ? boundedFavicon(tab?.favIconUrl) : undefined,
    method,
    params: inboxParams(method, params),
    account,
    chainId: await getChainId(),
    createdAt: Date.now(),
    ...(panelWindowId !== undefined && { panelWindowId }),
  }

  const added = await addToInbox(entry)
  if (added === 'tracked') {
    port.postMessage({ kind: 'accepted', id })
    return
  }
  if (added === 'full') {
    port.postMessage({
      kind: 'outcome',
      id,
      error: { code: ERR_TOO_MANY_REQUESTS, message: 'Too many pending requests.' },
    })
    return
  }

  // Write before reply: the inbox write above is awaited before `accepted`
  // goes out, so a resync racing the accept can never see this id as
  // unknown while it is about to become a live dialog (§6.4). Getting this
  // order wrong is the worst failure in the design — the page could give up
  // on an id the user then approves, publishing against an abandoned request.
  try {
    port.postMessage({ kind: 'accepted', id })
  } catch {
    // The port dropped; the page reconnects and its resync finds the id tracked.
  }

  // The side panel claims its own entries from the inbox, so no window opens.
  // A panel that closed while the entry was being added missed the entry's
  // close sweep, so check again now that the entry is in the inbox.
  if (entry.panelWindowId !== undefined) {
    await rejectClosedPanels()
    return
  }

  // The entry is in the inbox now, so a window failure must settle it: an
  // entry no window was ever stamped with is never rejected by
  // windows.onRemoved, and would hold its inbox slot until the browser
  // restarts. The outcome reaches the page now, or on its next resync.
  try {
    await openOrFocusApprovalWindow()
  } catch (err) {
    console.error('Could not open the approval window.', err)
    await settle(id, {
      error: { code: ERR_TRANSPORT_OR_SEND_FAILED, message: 'Could not open the approval window.' },
    })
  }
}

async function handlePortResync(
  port: chrome.runtime.Port,
  message: PortResyncMessage
): Promise<void> {
  const sender = port.sender
  const tabId = sender?.tab?.id
  const frameId = sender?.frameId
  if (tabId === undefined || frameId === undefined) return

  const tracked = await trackedIds()
  const known = message.ids.filter((id) => tracked.has(id))
  const unknown = message.ids.filter((id) => !tracked.has(id))

  // Ids still pending in the inbox are tracked but have no outcome yet —
  // redeliverTo() is a no-op for those, which is correct: the user is still
  // deciding, and nothing more is required (§6.4).
  if (known.length > 0) await redeliverTo(tabId, frameId, known)
  port.postMessage({ kind: 'resyncResult', unknown })
}

// --- The approval window's internal settle channel (§6.5) ---

function isApprovalsSettleMessage(message: unknown): message is ApprovalsSettleMessage {
  const m = message as Partial<ApprovalsSettleMessage> | undefined
  return (
    !!m &&
    m.channel === INTERNAL_MESSAGE_CHANNEL &&
    m.kind === 'approvals.settle' &&
    typeof m.id === 'string'
  )
}

/**
 * A content script's `sender.url` is the page it's injected into; only our
 * own extension pages (the approval window) have a chrome-extension:// url.
 * Without this check, a page's content script could forge an
 * {channel:'internal'} message and settle someone else's pending request
 * with an attacker-chosen result — the Syrius extension's own router gates
 * its internal channel the same way.
 */
function isFromOwnExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return !!sender.url && sender.url.startsWith(chrome.runtime.getURL(''))
}

async function handleApprovalsSettle(message: ApprovalsSettleMessage): Promise<void> {
  // settle() is a no-op for an entry that is already settled (e.g. a
  // window-close race), and then grants nothing either.
  await settle(message.id, { result: message.result, error: message.error }, async (entry) => {
    if (entry.method === ZNN_CONNECT && !message.error) {
      // Grant before delivering the outcome, so the port stays open under its
      // granted-origin condition once the request completes (§6.5).
      await grant(entry.origin, entry.account, { title: entry.title, favicon: entry.favicon })
    }
    if (entry.method === ZNN_REQUEST_MESSAGE_ACCESS && !message.error) {
      await grantMessages(entry.origin, entry.account)
    }
  })
}

function isApprovalsRebindMessage(message: unknown): message is ApprovalsRebindMessage {
  const m = message as Partial<ApprovalsRebindMessage> | undefined
  return (
    !!m &&
    m.channel === INTERNAL_MESSAGE_CHANNEL &&
    m.kind === 'approvals.rebind' &&
    typeof m.id === 'string' &&
    typeof m.account === 'string'
  )
}

// --- useConnectedSites.ts's internal revoke request (§6.7) ---

function isSitesRevokeMessage(message: unknown): message is SitesRevokeMessage {
  const m = message as Partial<SitesRevokeMessage> | undefined
  return !!m && m.channel === INTERNAL_MESSAGE_CHANNEL && m.kind === 'sites.revoke'
}

// The revoked site's queued requests settle before its ports close, so the
// page hears the outcome and none of them can be approved after the revoke.
// A messages-only revoke settles only the pending message access requests.
async function handleSitesRevoke(message: SitesRevokeMessage): Promise<void> {
  const { origin } = message
  if (message.messagesOnly) {
    if (!origin) return
    await revokeMessages(origin)
    await rejectWhere(
      (e) => e.origin === origin && e.method === ZNN_REQUEST_MESSAGE_ACCESS,
      MESSAGES_REVOKED_ERROR
    )
  } else if (origin) {
    await revoke(origin)
    await rejectWhere((e) => e.origin === origin, DISCONNECTED_ERROR)
    disconnectPortsForOrigin(origin)
  } else {
    await revokeAll()
    await rejectWhere(() => true, DISCONNECTED_ERROR)
    disconnectAllPorts()
  }
}

/**
 * Answers a request whose handler threw before its entry reached the inbox
 * (handlePortRequest settles its own failures after that point). Never
 * settles an inbox entry: the id may belong to a re-sent request whose
 * original is still pending.
 */
function failRequest(port: chrome.runtime.Port, id: string, err: unknown): void {
  console.error('dApp request handling failed', err)
  try {
    port.postMessage({
      kind: 'outcome',
      id,
      error: {
        code: ERR_TRANSPORT_OR_SEND_FAILED,
        message: 'The wallet could not handle this request.',
      },
    })
  } catch {
    // The port is gone; the page's resync reports the id unknown and re-sends it.
  }
}

// --- Listener registration ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (isReadOnlyRequest(message)) {
    void handleReadOnlyRequest(message, sender).then(sendResponse)
    return true
  }

  if (!isFromOwnExtensionPage(sender)) return false

  if (isApprovalsSettleMessage(message)) {
    void handleApprovalsSettle(message).then(() => sendResponse({ ok: true }))
    return true
  }

  if (isApprovalsRebindMessage(message)) {
    rebindConnect(message.id, message.account).then(
      (ok) => sendResponse({ ok }),
      (err: unknown) => {
        console.error('Re-binding a connect request failed', err)
        sendResponse({ ok: false })
      }
    )
    return true
  }

  if (isSitesRevokeMessage(message)) {
    handleSitesRevoke(message).then(
      () => sendResponse({ ok: true }),
      (err: unknown) => {
        console.error('Revoking site permissions failed', err)
        sendResponse({ ok: false })
      }
    )
    return true
  }

  return false
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PROVIDER_PORT_NAME) return
  registerPort(port)

  port.onMessage.addListener((message: PortMessageToWorker) => {
    if (message.kind === 'request') {
      handlePortRequest(port, message).catch((err: unknown) => failRequest(port, message.id, err))
    } else if (message.kind === 'resync') {
      handlePortResync(port, message).catch((err: unknown) => console.error('Resync failed', err))
    }
  })
})
