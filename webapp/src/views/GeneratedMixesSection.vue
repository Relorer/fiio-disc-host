<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import MixCard from '../components/home/MixCard.vue'
import type { GeneratedMix } from '../domain/generatedMixes'
import type { LibraryTrack } from '../domain/track'
import { t } from '../i18n'
import { playInBrowser } from '../stores/browser'
import {
  ensureGeneratedMixes,
  generatedMixes,
  mixesProgressPct,
  mixesProgressText,
  mixesRefreshing,
} from '../stores/generatedMixes'
import { trackByPath, tracks } from '../stores/library'
import UiIconButton from '../ui/UiIconButton.vue'

const scroller = ref<HTMLElement | null>(null)

onMounted(() => ensureGeneratedMixes())
watch(
  () => tracks.value.length,
  (len) => {
    if (len > 0 && !generatedMixes.value.length) ensureGeneratedMixes()
  },
)

function displayTitle(mix: GeneratedMix): string {
  return mix.aiTitle || mix.title
}

function mixTracks(mix: GeneratedMix): LibraryTrack[] {
  return mix.paths.map((p) => trackByPath.value.get(p)).filter((t): t is LibraryTrack => Boolean(t))
}

function mixArtists(mix: GeneratedMix): string {
  const names: string[] = []
  const seen = new Set<string>()
  for (const p of mix.paths) {
    const a = trackByPath.value.get(p)?.artist?.trim()
    if (a && !seen.has(a)) {
      seen.add(a)
      names.push(a)
      if (names.length >= 4) break
    }
  }
  return names.join(', ') || mix.subtitle
}

let dragging = false
let dragged = false
let dragStartX = 0
let dragStartScroll = 0

function onPointerDown(event: PointerEvent): void {
  const el = scroller.value
  if (!el || event.pointerType !== 'mouse' || event.button !== 0) return
  if (el.scrollWidth <= el.clientWidth + 2) return
  dragging = true
  dragged = false
  dragStartX = event.clientX
  dragStartScroll = el.scrollLeft
}

function onPointerMove(event: PointerEvent): void {
  const el = scroller.value
  if (!dragging || !el) return
  const dx = event.clientX - dragStartX
  if (Math.abs(dx) > 6) dragged = true
  if (dragged) {
    event.preventDefault()
    el.scrollLeft = dragStartScroll - dx
  }
}

function onPointerUp(): void {
  dragging = false
  if (dragged)
    setTimeout(() => {
      dragged = false
    }, 0)
}

const hasPrevious = ref(false)
const hasNext = ref(false)
function updateArrows() {
  const el = scroller.value
  if (!el) return
  hasPrevious.value = el.scrollLeft > 1
  hasNext.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
}
watch(scroller, (el, _, cleanup) => {
  if (!el) return
  const resize = new ResizeObserver(updateArrows)
  resize.observe(el)
  cleanup(() => resize.disconnect())
})
watch(generatedMixes, updateArrows, { flush: 'post' })

function scroll(direction: number) {
  const el = scroller.value
  if (el)
    el.scrollBy({
      left: el.clientWidth * direction,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
}

function preventDragClick(event: MouseEvent) {
  if (!dragged) return
  event.preventDefault()
  event.stopPropagation()
}

function playMix(mix: GeneratedMix): void {
  const list = mixTracks(mix)
  if (!list.length) return
  playInBrowser(list, 0)
}
</script>

<template>
  <section v-if="generatedMixes.length || mixesRefreshing" :aria-label="t('for_you')" class="@container">
    <SectionHeading :title="t('home_mixes')">
      <div v-if="hasPrevious || hasNext" class="flex gap-4">
        <UiIconButton
          icon="chevron"
          class="rotate-90"
          :disabled="!hasPrevious"
          :label="t('home_previous_mixes')"
          @click="scroll(-1)"
        />
        <UiIconButton
          icon="chevron"
          class="-rotate-90"
          :disabled="!hasNext"
          :label="t('home_next_mixes')"
          @click="scroll(1)"
        />
      </div>
    </SectionHeading>
    <div
      v-if="mixesRefreshing"
      class="mb-12 flex items-center gap-10 text-footnote text-muted"
      role="status"
      aria-live="polite"
    >
      <span class="size-12 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent" />
      <span>{{ mixesProgressText }}</span>
      <div class="h-4 w-88 overflow-hidden rounded-full bg-soft">
        <div
          class="h-full rounded-full bg-accent transition-[width] duration-300"
          :style="{ width: `${Math.max(12, mixesProgressPct)}%` }"
        />
      </div>
    </div>

    <div
      ref="scroller"
      class="-m-4 flex snap-x snap-mandatory scroll-px-4 [scrollbar-width:none] gap-16 overflow-x-auto overscroll-x-contain p-4 select-none @max-[605px]:gap-10"
      @scroll="updateArrows"
      @click.capture="preventDragClick"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerleave="onPointerUp"
    >
      <MixCard
        v-for="(mix, index) in generatedMixes"
        :key="mix.id"
        :index="index"
        :title="displayTitle(mix)"
        :artists="mixArtists(mix)"
        :to="{ name: 'mix', params: { id: mix.id } }"
        class="w-[calc((100%-48px)/4)] shrink-0 snap-start @max-[605px]:w-[calc((100%-10px)/2)]"
        @play="playMix(mix)"
      />
    </div>
  </section>
</template>
