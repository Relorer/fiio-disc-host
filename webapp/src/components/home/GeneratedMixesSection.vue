<script setup lang="ts">
/**
 * Streaming-service generated mixes row for Home:
 *  - Uses the exact SectionHeading + UiTextButton style as "Your albums / All albums"
 *  - Single horizontal scrolling carousel of 5 square cards per view
 *  - Title & artists below each square cover
 *  - Clicking a card opens its dedicated album-style page (/mix/:id)
 *  - Live progress indicator while generating client-side in RAM
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import SectionHeading from '../common/SectionHeading.vue'
import MixCover from './MixCover.vue'
import type { GeneratedMix } from '../../domain/generatedMixes'
import type { LibraryTrack } from '../../domain/track'
import { locale } from '../../i18n'
import { playInBrowser } from '../../stores/browser'
import {
  ensureGeneratedMixes,
  generatedMixes,
  mixesProgressPct,
  mixesProgressText,
  mixesRefreshing,
  refreshGeneratedMixes,
} from '../../stores/generatedMixes'
import { trackByPath, tracks } from '../../stores/library'
import UiIcon from '../../ui/UiIcon.vue'
import UiTextButton from '../../ui/UiTextButton.vue'

const router = useRouter()
const isRu = computed(() => locale.value.toLowerCase().startsWith('ru'))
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
  return mix.paths
    .map((p) => trackByPath.value.get(p))
    .filter((t): t is LibraryTrack => Boolean(t))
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
  if (dragged) setTimeout(() => { dragged = false }, 0)
}

function openMixPage(mix: GeneratedMix): void {
  if (dragged) return
  void router.push({ name: 'mix', params: { id: mix.id } })
}

function playMix(mix: GeneratedMix): void {
  const list = mixTracks(mix)
  if (!list.length) return
  playInBrowser(list, 0)
}
</script>

<template>
  <section
    v-if="generatedMixes.length || mixesRefreshing"
    :aria-label="isRu ? 'Подобранные плейлисты для вас' : 'Featured playlists for you'"
  >
    <SectionHeading
      :title="isRu ? 'Подобранные плейлисты для вас' : 'Featured playlists for you'"
      :subtitle="isRu ? 'Обновляются автоматически по статистике прослушиваний' : 'Updated automatically from your listening history'"
    >
      <div class="flex shrink-0 items-center gap-14">
        <UiTextButton :disabled="mixesRefreshing" @click="refreshGeneratedMixes(true)">
          {{ isRu ? 'Обновить' : 'Refresh' }}
        </UiTextButton>
        <UiTextButton icon="arrow" @click="router.push('/playlists')">
          {{ isRu ? 'Ещё' : 'More' }}
        </UiTextButton>
      </div>
    </SectionHeading>

    <div
      v-if="mixesRefreshing"
      class="mb-12 flex items-center gap-10 text-footnote text-muted"
      role="status"
      aria-live="polite"
    >
      <span class="size-12 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent" />
      <span>{{ mixesProgressText || (isRu ? 'Генерация плейлистов…' : 'Generating playlists…') }}</span>
      <div class="h-4 w-88 overflow-hidden rounded-full bg-soft">
        <div
          class="h-full rounded-full bg-accent transition-[width] duration-300"
          :style="{ width: `${Math.max(12, mixesProgressPct)}%` }"
        />
      </div>
    </div>

    <!-- Horizontal square carousel: 5 cards per row on desktop, mouse drag-to-scroll -->
    <div
      ref="scroller"
      class="flex cursor-grab snap-x snap-mandatory gap-14 overflow-x-auto pb-8 select-none [scrollbar-width:none] active:cursor-grabbing [&::-webkit-scrollbar]:hidden"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerleave="onPointerUp"
    >
      <article
        v-for="mix in generatedMixes"
        :key="mix.id"
        class="group w-[calc((100%-56px)/5)] shrink-0 snap-start compact:w-[calc((100%-42px)/4)] rail:w-[calc((100%-28px)/3)] phone:w-[calc((100%-14px)/2)]"
      >
        <div class="relative aspect-square w-full overflow-hidden rounded-10 bg-soft">
          <button
            type="button"
            class="block size-full border-0 bg-transparent p-0"
            @click="openMixPage(mix)"
          >
            <MixCover
              :title="displayTitle(mix)"
              :cover-paths="mix.coverPaths"
              :cover-style="mix.coverStyle"
              :palette="mix.palette"
              :seed="mix.seed"
            />
          </button>
          <button
            type="button"
            :aria-label="displayTitle(mix)"
            class="absolute right-10 bottom-10 grid size-36 translate-y-4 place-items-center rounded-full border border-white/30 bg-black/55 p-0 text-white opacity-0 backdrop-blur-md transition-[opacity,translate,scale,background-color] duration-200 group-hover:translate-y-0 group-hover:opacity-100 hover:scale-[1.06] hover:bg-black/75"
            @click.stop="playMix(mix)"
          >
            <UiIcon name="play" filled class="size-14 translate-x-1" />
          </button>
        </div>

        <button
          type="button"
          class="mt-8 block w-full border-0 bg-transparent p-0 text-left"
          @click="openMixPage(mix)"
        >
          <p class="m-0 line-clamp-2 text-[14px] leading-snug font-semibold text-ink">
            {{ displayTitle(mix) }}
          </p>
          <p class="mt-2 mb-0 line-clamp-2 text-[12px] leading-snug text-muted">
            {{ mixArtists(mix) }}
          </p>
        </button>
      </article>
    </div>
  </section>
</template>
