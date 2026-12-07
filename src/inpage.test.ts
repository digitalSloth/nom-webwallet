import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeWindow {
  location: { origin: string }
  postMessage: ReturnType<typeof vi.fn>
  addEventListener: ReturnType<typeof vi.fn>
  zenon?: Record<string, unknown>
}

function stubWindow(origin: string): FakeWindow {
  const fake: FakeWindow = { location: { origin }, postMessage: vi.fn(), addEventListener: vi.fn() }
  vi.stubGlobal('window', fake)
  return fake
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('inpage provider', () => {
  it('posts requests to its own origin', async () => {
    const fake = stubWindow('https://dapp.example')
    await import('@/inpage')

    void (fake.zenon?.connect as () => Promise<string>)()

    expect(fake.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'znn-contentscript', method: 'znn_connect' }),
      'https://dapp.example'
    )
  })

  it("posts to '*' from an opaque origin", async () => {
    const fake = stubWindow('null')
    await import('@/inpage')

    void (fake.zenon?.connect as () => Promise<string>)()

    expect(fake.postMessage).toHaveBeenCalledWith(expect.anything(), '*')
  })

  it('freezes window.zenon', async () => {
    const fake = stubWindow('https://dapp.example')
    await import('@/inpage')

    expect(Object.isFrozen(fake.zenon)).toBe(true)
    expect(() => {
      ;(fake.zenon as Record<string, unknown>).connect = () => 'forged'
    }).toThrow(TypeError)
  })
})
