/**
 * Progressive rendering composable for large album/artist grids so only a small
 * slice of cards lives in the DOM until the user scrolls toward the bottom.
 */
import { computed, nextTick, onBeforeUnmount, ref, watch, type ComputedRef } from 'vue'

export function useProgressiveList<T>(source: ComputedRef<readonly T[]>, batch = 48) {
  const shown = ref(batch)
  const visible = computed(() => source.value.slice(0, shown.value))
  const sentinel = ref<HTMLElement | null>(null)
  let observer: IntersectionObserver | null = null

  watch(source, () => {
    shown.value = batch
  })

  watch(sentinel, (element) => {
    observer?.disconnect()
    observer = null
    if (!element) return
    if (typeof IntersectionObserver !== 'function') {
      shown.value = Infinity
      return
    }
    observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        shown.value += batch
        void nextTick(() => {
          observer?.unobserve(element)
          if (sentinel.value === element) observer?.observe(element)
        })
      },
      { rootMargin: '800px 0px' },
    )
    observer.observe(element)
  })

  onBeforeUnmount(() => observer?.disconnect())

  return { visible, sentinel, hasMore: computed(() => visible.value.length < source.value.length) }
}
