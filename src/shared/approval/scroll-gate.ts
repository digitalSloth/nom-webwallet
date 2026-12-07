import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'

/**
 * Calls `onChange` whenever the box or one of its children changes size, and
 * returns the function that stops watching. Does nothing where the browser
 * has no ResizeObserver.
 */
export function observeBox(box: HTMLElement, onChange: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  const observer = new ResizeObserver(() => onChange())
  observer.observe(box)
  for (const child of box.children) observer.observe(child)
  return () => observer.disconnect()
}

// Display scaling such as 125% or 150% leaves scrollTop fractional, so a
// box scrolled all the way down can stop short of scrollHeight by more
// than a pixel.
export const SCROLL_END_SLACK_PX = 3

/** Whether the box's text overflows it, and whether its end is in view. */
export function scrollState(el: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>): {
  overflows: boolean
  atEnd: boolean
} {
  const overflows = el.scrollHeight > el.clientHeight + 1
  const atEnd =
    !overflows || el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_END_SLACK_PX
  return { overflows, atEnd }
}

/**
 * Tracks a scrollable text box on an approval screen. `onUnread(true)` is
 * reported while the text overflows the box and the user has not scrolled to
 * the end, so the host keeps its confirm button disabled until all of the
 * text has been in view. Reports false when the screen goes away.
 */
export function useScrollGate(
  box: Readonly<Ref<HTMLElement | null>>,
  onUnread: (unread: boolean) => void
) {
  const overflows = ref(false)
  const atEnd = ref(true)

  function measure(): void {
    const el = box.value
    // No box on screen leaves nothing unread.
    const state = el ? scrollState(el) : { overflows: false, atEnd: true }
    overflows.value = state.overflows
    atEnd.value = state.atEnd
  }

  const unread = computed(() => overflows.value && !atEnd.value)
  watch(unread, (value) => onUnread(value), { immediate: true })
  let stopObserving: () => void = () => {}
  // Follows the element, since a box behind a v-if can mount after the
  // screen does. A box that stops overflowing opens the gate; one that
  // starts closes it.
  watch(
    box,
    (el) => {
      stopObserving()
      stopObserving = el ? observeBox(el, measure) : () => {}
      measure()
    },
    { flush: 'post', immediate: true }
  )
  onMounted(() => {
    void nextTick(measure)
    // Line heights change once web fonts finish loading.
    void document.fonts?.ready.then(measure)
  })
  onBeforeUnmount(() => {
    stopObserving()
    onUnread(false)
  })

  return { overflows, measure }
}
