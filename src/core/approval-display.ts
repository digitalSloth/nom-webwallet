import { Buffer } from 'buffer'
import { addNumberDecimals, QSR_ZTS, ZNN_ZTS } from 'znn-typescript-sdk'
import type { PendingApproval } from './dapp-approvals'
import { decodeContractCall, isEmbeddedContract } from './contract-call'
import { labelLineBreakRuns } from './message-approval-view'
import { messageSegments } from './message-guard'
import type { MessageSegment } from './message-guard'
import { isSecureMessageOrigin } from './site-permissions'

export function coreTokenSymbol(tokenStandard: string): 'ZNN' | 'QSR' | null {
  if (tokenStandard === ZNN_ZTS.toString()) return 'ZNN'
  if (tokenStandard === QSR_ZTS.toString()) return 'QSR'
  return null
}

export function formatApprovalAmount(
  amount: bigint | string | number,
  tokenStandard: string
): string {
  const symbol = coreTokenSymbol(tokenStandard)
  if (symbol) return `${addNumberDecimals(amount, 8)} ${symbol}`
  return `${amount} raw units (${tokenStandard})`
}

// Every byte that will be signed and published, shown alongside any decoded
// view so nothing is hidden at approval time.
export function approvalDataHex(data: Uint8Array): string {
  return Buffer.from(data).toString('hex')
}

// A remote icon is fetched from this privileged page, which tells its host
// the user's IP and when the request was shown. So a WalletConnect peer the
// user has not connected to yet gets no icon. An in-page request's icon is
// the tab's favicon, which the browser has already loaded.
export function approvalPeerIcon(approval: PendingApproval): string | null {
  if (approval.surface === 'walletconnect' && approval.action.kind === 'connect') return null
  const icon = approval.peer.icons[0]
  return icon && icon.startsWith('https://') ? icon : null
}

export const MAX_PEER_NAME_CHARS = 64
export const MAX_PEER_URL_CHARS = 128

/**
 * A dApp-supplied name or URL as one line for the request header: hidden
 * and reordering code points show as U+XXXX labels, line breaks and tabs as
 * spaces, and the shown text stops at `maxChars` code points with an
 * ellipsis, so a long or crafted value cannot push the real site out of view.
 */
export function peerTextView(text: string, maxChars: number): MessageSegment[] {
  const view: MessageSegment[] = []
  let left = maxChars
  for (const segment of messageSegments(text.replace(/[\n\t]/g, ' '))) {
    const chars = Array.from(segment.text)
    if (chars.length > left) {
      if (!segment.hidden && left > 0) {
        view.push({ text: chars.slice(0, left).join(''), hidden: false })
      }
      view.push({ text: '…', hidden: false })
      return view
    }
    view.push(segment)
    left -= chars.length
  }
  return view
}

/** True for an in-page request from a plain-http page that is not on this computer. */
export function isInsecurePageRequest(approval: PendingApproval): boolean {
  return approval.surface === 'inpage' && !isSecureMessageOrigin(approval.origin)
}

/**
 * The requesting site's host (without a leading `www.`) when a message to
 * sign does not name it, else null. A signature over text that names no
 * site can be replayed to any service that accepts the same text. The host
 * counts as named only as a whole domain: not inside a longer one such as
 * `myapp.com` for `app.com` or `app.com.evil.net`. Null when the origin
 * has no host.
 */
export function unnamedSiteHost(message: string, origin: string): string | null {
  let host: string
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return null
  }
  if (!host) return null
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = new RegExp(`(?<![a-z0-9.-])(?:www\\.)?${escaped}(?![a-z0-9-]|\\.[a-z0-9])`, 'i')
  return named.test(message) ? null : host
}

export interface DecodedCallView {
  contract: string
  method: string
  args: Array<{ name: string; parts: MessageSegment[] }>
  /** Hidden code points across all arguments, not counting line break labels. */
  hiddenCharCount: number
}

/**
 * `text` as display segments: hidden code points as U+XXXX labels and runs
 * of 3 or more line breaks as `N line breaks` labels. The count covers the
 * hidden code points only.
 */
function labelledText(text: string): { parts: MessageSegment[]; hiddenCharCount: number } {
  const segments = messageSegments(text)
  return {
    parts: labelLineBreakRuns(segments).segments,
    hiddenCharCount: segments.filter((part) => part.hidden).length,
  }
}

// Argument values come from the dApp, so they are labelled the same way as
// a signed message.
export function decodedCallView(toAddress: string, data: Uint8Array): DecodedCallView | null {
  const call = decodeContractCall(toAddress, data)
  if (!call) return null
  const args = call.args.map((arg) => ({ name: arg.name, ...labelledText(arg.value) }))
  return {
    ...call,
    args,
    hiddenCharCount: args.reduce((sum, arg) => sum + arg.hiddenCharCount, 0),
  }
}

// Caps so a hostile payload cannot freeze the window: the scan, the parse
// and the pretty-print only run inside them.
export const MAX_JSON_DEPTH = 16
export const MAX_JSON_TOKENS = 2000

export interface DataTextView {
  /** The text as shown: pretty-printed when `json` is true. */
  parts: MessageSegment[]
  json: boolean
  hiddenCharCount: number
}

/**
 * Compact form of `text` with the whitespace outside strings removed, or
 * null when it nests deeper or holds more separators than the caps allow.
 */
function compactJson(text: string): string | null {
  let out = ''
  let depth = 0
  let tokens = 0
  let inString = false
  let escaped = false
  for (const char of text) {
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') continue
    if (char === '"') inString = true
    else if (char === '{' || char === '[') {
      if (++depth > MAX_JSON_DEPTH) return null
    } else if (char === '}' || char === ']') depth--
    else if ((char === ',' || char === ':') && ++tokens > MAX_JSON_TOKENS) return null
    out += char
  }
  return out
}

/**
 * Pretty-printed `text` when it is a JSON object that the pretty print
 * reproduces exactly (so a duplicate key, a big number or an escape is
 * never silently rewritten), else null.
 */
function prettyJsonObject(text: string): string | null {
  if (!text.trimStart().startsWith('{')) return null
  const compact = compactJson(text)
  if (compact === null) return null
  try {
    const value: unknown = JSON.parse(compact)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    return JSON.stringify(value) === compact ? JSON.stringify(value, null, 2) : null
  } catch {
    return null
  }
}

/**
 * The readable form of a send's `data`, or null when the data is not text
 * to show: empty, an embedded contract destination (a contract call) or
 * not well-formed UTF-8. Hidden code points show as U+XXXX labels and
 * runs of 3 or more line breaks as `N line breaks` labels.
 */
export function dataTextView(toAddress: string, data: Uint8Array): DataTextView | null {
  if (data.length === 0 || isEmbeddedContract(toAddress)) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    return null
  }
  const pretty = prettyJsonObject(text)
  return { ...labelledText(pretty ?? text), json: pretty !== null }
}
