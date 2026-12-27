<script setup lang="ts">
/**
 * Streaming-service generated mixes shelf for Home.
 * Shows dynamic covers (abstract / collage / combined), optional Chrome local AI titles,
 * hover Play button, manual Refresh, and an inline modal to preview or save a mix.
 */
import { computed, onMounted, ref, watch } from 'vue'
import Artwork from '../artwork/Artwork.vue'
import SectionHeading from '../common/SectionHeading.vue'
import MixCover from './MixCover.vue'
import type { GeneratedMix } from '../../domain/generatedMixes'
import { formatDuration, type LibraryTrack } from '../../domain/track'
import { locale } from '../../i18n'
import { playInBrowser } from '../../stores/browser'
import { coverFor } from '../../stores/enrichment'
import { ensureGeneratedMixes, generatedMixes, mixesRefreshing, refreshGeneratedMixes } from '../../stores/generatedMixes'
import { addTrackToHostPlaylist, createHostPlaylist } from '../../stores/hostState'
import { trackByPath, tracks } from '../../stores/library'
import UiIcon from '../../ui/UiIcon.vue'
import UiTextButton from '../../ui/UiTextButton.vue'

const isRu = computed(() => locale.value.toLowerCase().startsWith('ru'))
const openMix = ref<GeneratedMix | null>(null)
const savedIds = ref<Set<string>>(new Set())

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
      if (names.length >= 3) break
    }
  }
  return names.join(', ') || mix.subtitle
}

function playMix(mix: GeneratedMix, from = 0): void {
  const list = mixTracks(mix)
  if (!list.length) return
  playInBrowser(list, from)
}

async function saveMix(mix: GeneratedMix): Promise<void> {
  const list = mixTracks(mix)
  if (!list.length) return
  const created = await createHostPlaylist(displayTitle(mix))
  if (!created) return
  for (const track of list) {
    if (track.path) await addTrackToHostPlaylist(created.id, track.path)
  }
  savedIds.value = new Set([...savedIds.value, mix.id])
}
</script>

<template>
  <section v-if="generatedMixes.length" :aria-label="isRu ? 'Собрано для вас' : 'Made for you'">
    <SectionHeading
      :title="isRu ? 'Собрано для вас' : 'Made for you'"
      :subtitle="isRu ? 'Обновляется автоматически по статистике прослушиваний' : 'Refreshes automatically from your listening stats'"
    >
      <UiTextButton :disabled="mixesRefreshing" @click="refreshGeneratedMixes(true)">
        {{ isRu ? 'Обновить' : 'Refresh' }}
      </UiTextButton>
    </SectionHeading>

    <div class="grid grid-cols-4 gap-14 compact:grid-cols-3 rail:grid-cols-2 phone:grid-cols-2 phone:gap-10">
      <article v-for="mix in generatedMixes" :key="mix.id" class="group relative min-w-0">
        <button
          type="button"
          class="block aspect-[3/4] w-full overflow-hidden rounded-14 border-0 bg-transparent p-0 text-left shadow-[0_12px_30px_rgba(0,0,0,0.16)]"
          @click="openMix = mix"
        >
          <MixCover
            :title="displayTitle(mix)"
            :subtitle="mixArtists(mix)"
            :cover-paths="mix.coverPaths"
            :cover-style="mix.coverStyle"
            :palette="mix.palette"
            :seed="mix.seed"
          />
        </button>
        <button
          type="button"
          :aria-label="displayTitle(mix)"
          class="absolute right-12 bottom-12 grid size-40 translate-y-4 place-items-center rounded-full border border-white/30 bg-white/22 p-0 text-white opacity-0 shadow-[0_6px_18px_rgba(0,0,0,0.28)] backdrop-blur-md transition-[opacity,translate,scale,background-color] duration-200 group-hover:translate-y-0 group-hover:opacity-100 hover:scale-[1.06] hover:bg-white/34"
          @click.stop="playMix(mix)"
        >
          <UiIcon name="play" filled class="size-16 translate-x-1" />
        </button>
      </article>
    </div>

    <!-- Mix preview dialog -->
    <div
      v-if="openMix"
      class="fixed inset-0 z-50 grid place-items-center bg-black/55 p-16 backdrop-blur-xs"
      @click.self="openMix = null"
    >
      <div class="flex max-h-[82vh] w-full max-w-620 flex-col overflow-hidden rounded-20 border border-line bg-raised shadow-2xl">
        <div class="flex items-center justify-between gap-16 border-b border-line p-20">
          <div class="flex min-w-0 items-center gap-14">
            <div class="size-68 shrink-0 overflow-hidden rounded-12">
              <MixCover
                :title="displayTitle(openMix)"
                :cover-paths="openMix.coverPaths"
                :cover-style="openMix.coverStyle"
                :palette="openMix.palette"
                :seed="openMix.seed"
              />
            </div>
            <div class="min-w-0">
              <h3 class="m-0 truncate text-title3 font-bold">{{ displayTitle(openMix) }}</h3>
              <p class="mt-4 mb-0 truncate text-footnote text-muted">
                {{ openMix.subtitle }} · {{ mixTracks(openMix).length }}
              </p>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-8">
            <button
              type="button"
              class="inline-flex items-center gap-6 rounded-full bg-accent px-14 py-8 text-footnote font-semibold text-accent-ink hover:opacity-90"
              @click="playMix(openMix)"
            >
              <UiIcon name="play" filled class="size-14" />
              <span>{{ isRu ? 'Слушать' : 'Play' }}</span>
            </button>
            <button
              type="button"
              :disabled="savedIds.has(openMix.id)"
              class="rounded-full border border-line bg-soft px-12 py-8 text-footnote text-ink hover:bg-hover disabled:opacity-55"
              @click="saveMix(openMix)"
            >
              {{ savedIds.has(openMix.id) ? (isRu ? 'Сохранено' : 'Saved') : isRu ? 'Сохранить' : 'Save' }}
            </button>
            <button
              type="button"
              aria-label="Close"
              class="grid size-32 place-items-center rounded-full bg-soft text-ink hover:bg-hover"
              @click="openMix = null"
            >
              <UiIcon name="close" class="size-14" />
            </button>
          </div>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto p-12">
          <button
            v-for="(track, idx) in mixTracks(openMix)"
            :key="track.path ?? idx"
            type="button"
            class="flex w-full items-center gap-12 rounded-10 border-0 bg-transparent px-10 py-8 text-left hover:bg-hover"
            @click="playMix(openMix, idx)"
          >
            <span class="w-22 shrink-0 text-right text-caption text-muted tabular-nums">{{ idx + 1 }}</span>
            <div class="size-38 shrink-0 overflow-hidden rounded-6 bg-soft">
              <Artwork :title="track.title" :cover="coverFor(track)" class="size-full" />
            </div>
            <div class="min-w-0 flex-1">
              <p class="m-0 truncate text-body font-medium text-ink">{{ track.title }}</p>
              <p class="m-0 truncate text-caption text-muted">{{ track.artist || '—' }}</p>
            </div>
            <span class="shrink-0 text-caption text-muted tabular-nums">{{ formatDuration(track.durationMs) }}</span>
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
