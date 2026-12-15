import { onScopeDispose, ref, watch } from 'vue'
import type { Ref } from 'vue'

export interface PowOverlaySources {
  generating: Readonly<Ref<boolean>>
  phase: Readonly<Ref<string | null>>
  background: () => boolean
}

/**
 * The PoW overlay's visibility and clock. It opens while PoW runs during
 * a foreground send, including PoW already running when the overlay
 * mounts or when the send starts, and closes when the send ends.
 */
export function usePowOverlay(src: PowOverlaySources) {
  const shown = ref(false)
  const startedAt = ref(0)
  const now = ref(0)
  let timer: ReturnType<typeof setInterval> | undefined

  function stopTimer(): void {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  watch(
    [src.generating, src.phase],
    ([generating, phase]) => {
      if (phase === null) {
        shown.value = false
        stopTimer()
        return
      }
      if (!generating || shown.value || src.background()) return
      shown.value = true
      startedAt.value = Date.now()
      now.value = startedAt.value
      timer = setInterval(() => {
        now.value = Date.now()
      }, 1000)
    },
    { immediate: true }
  )

  onScopeDispose(stopTimer)

  return { shown, startedAt, now }
}
