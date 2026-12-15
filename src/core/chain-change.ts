/**
 * Address-keyed caches hold data read from one chain. Each registers a
 * reset here, and useNetwork runs them when the chain id changes, so a
 * page never shows the previous chain's data as loaded for an address.
 */
const resets: Array<() => void> = []

export function onChainChange(reset: () => void): void {
  resets.push(reset)
}

export function notifyChainChange(): void {
  for (const reset of resets) reset()
}
