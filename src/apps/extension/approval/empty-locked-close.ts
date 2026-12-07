import { watch } from 'vue'

/**
 * Calls `settle` a grace period after the approval window is ready with an
 * empty queue, a locked wallet and no result on screen, including when it
 * is in that state the moment it becomes ready. Any change to those inputs
 * calls `onChange` and restarts the decision. Returns the stop function.
 */
export function watchEmptyLockedClose(options: {
  ready: () => boolean
  approval: () => unknown
  unlocked: () => boolean
  result: () => string | null
  onChange: () => void
  settle: () => void
  graceMs: number
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = watch(
    [options.ready, options.approval, options.unlocked, options.result],
    ([ready, approval, unlocked, result]) => {
      options.onChange()
      clearTimeout(timer)
      timer = undefined
      if (ready && !approval && !unlocked && result === null) {
        timer = setTimeout(options.settle, options.graceMs)
      }
    },
    { immediate: true }
  )
  return () => {
    stop()
    clearTimeout(timer)
  }
}
