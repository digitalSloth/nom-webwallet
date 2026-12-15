import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'

import { watchEmptyLockedClose } from './empty-locked-close'

const GRACE_MS = 1200

function setup(start: { ready?: boolean; unlocked?: boolean } = {}) {
  const ready = ref(start.ready ?? false)
  const approval = ref<object | null>(null)
  const unlocked = ref(start.unlocked ?? false)
  const result = ref<string | null>(null)
  const settle = vi.fn()
  const onChange = vi.fn()
  const stop = watchEmptyLockedClose({
    ready: () => ready.value,
    approval: () => approval.value,
    unlocked: () => unlocked.value,
    result: () => result.value,
    onChange,
    settle,
    graceMs: GRACE_MS,
  })
  return { ready, approval, unlocked, result, settle, onChange, stop }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('watchEmptyLockedClose', () => {
  it('settles when the window becomes ready empty and locked with nothing else changing', async () => {
    const w = setup()
    vi.advanceTimersByTime(GRACE_MS)
    expect(w.settle).not.toHaveBeenCalled()

    w.ready.value = true
    await nextTick()
    vi.advanceTimersByTime(GRACE_MS)

    expect(w.settle).toHaveBeenCalledOnce()
  })

  it('settles a window that is already ready, empty and locked when the watch starts', () => {
    const w = setup({ ready: true })
    vi.advanceTimersByTime(GRACE_MS)

    expect(w.settle).toHaveBeenCalledOnce()
  })

  it('stays open while unlocked, with a request, or with a result on screen', async () => {
    const w = setup({ ready: true, unlocked: true })
    vi.advanceTimersByTime(GRACE_MS)
    w.unlocked.value = false
    w.approval.value = {}
    await nextTick()
    vi.advanceTimersByTime(GRACE_MS)
    w.approval.value = null
    w.result.value = 'hash'
    await nextTick()
    vi.advanceTimersByTime(GRACE_MS)

    expect(w.settle).not.toHaveBeenCalled()
  })

  it('cancels the grace period when a request arrives and on stop', async () => {
    const w = setup({ ready: true })
    w.approval.value = {}
    await nextTick()
    vi.advanceTimersByTime(GRACE_MS)
    expect(w.settle).not.toHaveBeenCalled()

    w.approval.value = null
    await nextTick()
    w.stop()
    vi.advanceTimersByTime(GRACE_MS)

    expect(w.settle).not.toHaveBeenCalled()
    expect(w.onChange).toHaveBeenCalledTimes(3)
  })
})
