import { afterEach, describe, expect, it, vi } from 'vitest'
import { openSendRecordStore } from './send-record-store'

// A connection whose transactions complete at once with an empty result.
function fakeConnection() {
  const conn = {
    onclose: null as (() => void) | null,
    onversionchange: null as (() => void) | null,
    close: vi.fn(),
    transaction: vi.fn(() => {
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null,
        onabort: null,
        objectStore: () => ({ getAll: () => ({ result: [] }) }),
      }
      setTimeout(() => tx.oncomplete?.(), 0)
      return tx
    }),
  }
  return conn
}

type Outcome = { conn: ReturnType<typeof fakeConnection> } | { error: Error }

function installIndexedDb(outcomes: Outcome[]) {
  const open = vi.fn(() => {
    const outcome = outcomes.shift()
    const request = {
      result: undefined as unknown,
      error: null as Error | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onupgradeneeded: null,
      onblocked: null,
    }
    setTimeout(() => {
      if (!outcome) throw new Error('unexpected open')
      if ('error' in outcome) {
        request.error = outcome.error
        request.onerror?.()
      } else {
        request.result = outcome.conn
        request.onsuccess?.()
      }
    }, 0)
    return request
  })
  vi.stubGlobal('indexedDB', { open })
  return open
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('openSendRecordStore', () => {
  it('reuses one connection across calls', async () => {
    const open = installIndexedDb([{ conn: fakeConnection() }])
    const store = openSendRecordStore()

    await store.list()
    await store.list()

    expect(open).toHaveBeenCalledTimes(1)
  })

  it('opens again after a failed open', async () => {
    const open = installIndexedDb([{ error: new Error('denied') }, { conn: fakeConnection() }])
    const store = openSendRecordStore()

    await expect(store.list()).rejects.toThrow('denied')
    expect(await store.list()).toEqual([])
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('opens again after the browser closes the connection', async () => {
    const first = fakeConnection()
    const open = installIndexedDb([{ conn: first }, { conn: fakeConnection() }])
    const store = openSendRecordStore()

    await store.list()
    first.onclose?.()
    await store.list()

    expect(open).toHaveBeenCalledTimes(2)
  })

  it('closes and drops the connection on a version change', async () => {
    const first = fakeConnection()
    const open = installIndexedDb([{ conn: first }, { conn: fakeConnection() }])
    const store = openSendRecordStore()

    await store.list()
    first.onversionchange?.()
    await store.list()

    expect(first.close).toHaveBeenCalled()
    expect(open).toHaveBeenCalledTimes(2)
  })
})
