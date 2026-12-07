import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Listener = (event: { source: unknown; data: unknown }) => void

function stubPage(origin: string) {
  const listeners = new Map<string, Listener>()
  const fake = {
    location: { origin },
    postMessage: vi.fn(),
    addEventListener: vi.fn((type: string, listener: Listener) => listeners.set(type, listener)),
  }
  vi.stubGlobal('window', fake)
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: vi.fn(async () => ({ granted: false, result: ['z1account'] })),
      connect: vi.fn(),
    },
  })
  return { fake, listeners }
}

/** Relays a read-only znn_accounts call from the page and returns the reply's postMessage call. */
async function relayAccounts(origin: string) {
  const { fake, listeners } = stubPage(origin)
  await import('@/content-script')
  listeners.get('message')?.({
    source: fake,
    data: { target: 'znn-contentscript', id: 'page-1', method: 'znn_accounts' },
  })
  await vi.waitFor(() => expect(fake.postMessage).toHaveBeenCalled())
  return fake.postMessage.mock.calls[0]
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('content script relay', () => {
  it('posts replies to the page origin', async () => {
    const [reply, targetOrigin] = await relayAccounts('https://dapp.example')

    expect(reply).toMatchObject({ target: 'znn-inpage', id: 'page-1', result: ['z1account'] })
    expect(targetOrigin).toBe('https://dapp.example')
  })

  it("posts replies to '*' from an opaque origin", async () => {
    const [, targetOrigin] = await relayAccounts('null')

    expect(targetOrigin).toBe('*')
  })
})
