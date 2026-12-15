import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'

import { scrollState, useScrollGate } from './scroll-gate'

function box(scrollTop: number, scrollHeight = 400, clientHeight = 168) {
  return { scrollTop, scrollHeight, clientHeight, children: [] } as unknown as HTMLElement
}

describe('scrollState', () => {
  it('counts a box scrolled down at fractional display scaling as at the end', () => {
    // At 125% the largest scrollTop can fall 1.6px short of the integer
    // scrollHeight minus clientHeight.
    expect(scrollState(box(230.4))).toEqual({ overflows: true, atEnd: true })
  })

  it('keeps a box that is more than a few pixels from the end unread', () => {
    expect(scrollState(box(228))).toEqual({ overflows: true, atEnd: false })
  })

  it('treats a box that fits its text as read', () => {
    expect(scrollState(box(0, 168, 168))).toEqual({ overflows: false, atEnd: true })
  })
})

describe('useScrollGate', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('watches and measures a box that mounts after the screen', async () => {
    const observed: unknown[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(target: unknown) {
          observed.push(target)
        }
        disconnect() {}
      }
    )
    // No component instance here, so the mount hooks only warn.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ref = shallowRef<HTMLElement | null>(null)
    const onUnread = vi.fn()
    const scope = effectScope()
    scope.run(() => useScrollGate(ref, onUnread))

    const late = box(0)
    ref.value = late
    await nextTick()

    expect(observed).toEqual([late])
    expect(onUnread).toHaveBeenLastCalledWith(true)
    scope.stop()
  })
})
