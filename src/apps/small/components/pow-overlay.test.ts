import { effectScope, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { must } from '@/test/must'
import { usePowOverlay } from './pow-overlay'

function setup(generating: boolean, phase: string | null, background = false) {
  const src = {
    generating: ref(generating),
    phase: ref<string | null>(phase),
    background: () => background,
  }
  const scope = effectScope()
  const state = must(scope.run(() => usePowOverlay(src)))
  return { src, state, scope }
}

describe('usePowOverlay', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens when PoW starts during a foreground send and closes when the send ends', async () => {
    const { src, state } = setup(false, 'preparing')
    expect(state.shown.value).toBe(false)
    src.generating.value = true
    await nextTick()
    expect(state.shown.value).toBe(true)
    src.phase.value = null
    await nextTick()
    expect(state.shown.value).toBe(false)
  })

  it('opens at mount when PoW for a send is already running', () => {
    const { state } = setup(true, 'preparing')
    expect(state.shown.value).toBe(true)
  })

  it('opens when a send starts while PoW from an earlier send still runs', async () => {
    const { src, state } = setup(true, null)
    expect(state.shown.value).toBe(false)
    src.phase.value = 'preparing'
    await nextTick()
    expect(state.shown.value).toBe(true)
  })

  it('stays closed for a background send', () => {
    const { state } = setup(true, 'preparing', true)
    expect(state.shown.value).toBe(false)
  })

  it('ticks the clock while shown and stops when the scope ends', () => {
    vi.useFakeTimers()
    const { state, scope } = setup(true, 'preparing')
    const start = state.startedAt.value
    vi.advanceTimersByTime(3000)
    expect(state.now.value - start).toBeGreaterThanOrEqual(3000)
    scope.stop()
    const stopped = state.now.value
    vi.advanceTimersByTime(3000)
    expect(state.now.value).toBe(stopped)
  })
})
