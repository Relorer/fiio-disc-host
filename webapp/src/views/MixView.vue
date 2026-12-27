<script setup lang="ts">
/**
 * Dedicated detail page for a generated Home mix, styled after AlbumView.
 * Uses the same square MixCover hero, action pills (Play, Shuffle, Save copy),
 * breadcrumb trail, and TrackList with duration & artwork.
 */
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Artwork from '../components/artwork/Artwork.vue'
import MixCover from '../components/home/MixCover.vue'
import { formatDuration, type LibraryTrack } from '../domain/track'
import { locale } from '../i18n'
import { playInBrowser } from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { ensureGeneratedMixes, generatedMixes } from '../stores/generatedMixes'
import { addTrackToHostPlaylist, createHostPlaylist } from '../stores/hostState'
import { trackByPath } from '../stores/library'
import { openTrackMenu } from '../stores/ui'
import UiIcon from '../ui/UiIcon.vue'
import { useCrumbs } from './crumbs'

const route = useRoute()
const router = useRouter()
const isRu = computed(() => locale.value.toLowerCase().startsWith('ru'))
const saved = ref(false)

onMounted(() => ensureGeneratedMixes())

const mixId = computed(() => decodeURIComponent(String(route.params.id ?? '')))
const mix = computed(() => generatedMixes.value.find((m) => m.id === mixId.value) ?? null)
const displayTitle = computed(() => (mix.value ? mix.value.aiTitle || mix.value.title : ''))

const mixTracks = computed<LibraryTrack[]>(() =>
  (mix.value?.paths ?? [])
    .map((p) => trackByPath.value.get(p))
    .filter((t): t is LibraryTrack => Boolean(t)),
)

const totalDurationMs = computed(() =>
  mixTracks.value.reduce((sum, track) => sum + (track.durationMs ?? 0), 0),
)

const totalDurationLabel = computed(() => {
  const mins = Math.round(totalDurationMs.value / 60_000)
  if (mins <= 0) return ''
  if (mins >= 60) {
    const h = Math.floor(mins / 60)
    const m = mins % 60
    return isRu.value ? `${h} ч ${m} мин` : `${h} hr ${m} min`
  }
  return isRu.value ? `${mins} мин` : `${mins} min`
})

const topArtists = computed(() => {
  const names: string[] = []
  const seen = new Set<string>()
  for (const t of mixTracks.value) {
    const a = t.artist?.trim()
    if (a && !seen.has(a)) {
      seen.add(a)
      names.push(a)
      if (names.length >= 4) break
    }
  }
  return names.join(', ')
})

useCrumbs(() => [
  { text: isRu.value ? 'Главная' : 'Home', to: '/' },
  { text: displayTitle.value || (isRu.value ? 'Микс' : 'Mix') },
])

function playAll(from = 0): void {
  if (!mixTracks.value.length) return
  playInBrowser(mixTracks.value, from)
}

function playShuffle(): void {
  if (!mixTracks.value.length) return
  const shuffled = [...mixTracks.value].sort(() => Math.random() - 0.5)
  playInBrowser(shuffled, 0)
}

async function saveCopy(): Promise<void> {
  if (!mix.value || !mixTracks.value.length || saved.value) return
  const suffix = isRu.value ? ' (Сохранён)' : ' (Saved)'
  const created = await createHostPlaylist(`${displayTitle.value}${suffix}`)
  if (!created) return
  for (const track of mixTracks.value) {
    if (track.path) await addTrackToHostPlaylist(created.id, track.path)
  }
  saved.value = true
}
</script>

<template>
  <div v-if="mix" class="grid gap-28">
    <!-- Album-style detail hero -->
    <header class="flex flex-wrap items-end gap-28 phone:gap-18">
      <div class="size-220 shrink-0 overflow-hidden rounded-14 bg-soft shadow-[0_18px_42px_rgba(0,0,0,0.22)] phone:size-150">
        <MixCover
          :title="displayTitle"
          :cover-paths="mix.coverPaths"
          :cover-style="mix.coverStyle"
          :palette="mix.palette"
          :seed="mix.seed"
        />
      </div>

      <div class="min-w-0 flex-1">
        <p class="m-0 text-caption font-semibold tracking-wider text-muted uppercase">
          {{ isRu ? 'СГЕНЕРИРОВАННЫЙ ПЛЕЙЛИСТ' : 'GENERATED PLAYLIST' }}
        </p>
        <h1 class="mt-6 mb-0 text-[clamp(28px,4vw,44px)] leading-[1.08] font-bold tracking-heading text-ink">
          {{ displayTitle }}
        </h1>
        <p v-if="topArtists" class="mt-8 mb-0 truncate text-body font-medium text-secondary">
          {{ topArtists }}
        </p>
        <p class="mt-6 mb-0 text-footnote text-muted">
          {{ mix.subtitle }} · {{ mixTracks.length }}
          {{ isRu ? 'треков' : 'tracks' }}
          <template v-if="totalDurationLabel"> · {{ totalDurationLabel }}</template>
        </p>

        <div class="mt-18 flex flex-wrap items-center gap-10">
          <button
            type="button"
            :disabled="!mixTracks.length"
            class="inline-flex items-center gap-8 rounded-full bg-accent px-22 py-10 text-body font-semibold text-white transition-transform hover:scale-[1.02] hover:opacity-92 disabled:opacity-40"
            @click="playAll(0)"
          >
            <UiIcon name="play" filled class="size-16" />
            <span>{{ isRu ? 'Слушать' : 'Play' }}</span>
          </button>
          <button
            type="button"
            :disabled="!mixTracks.length"
            class="inline-flex items-center gap-8 rounded-full border border-line bg-soft px-18 py-10 text-body font-medium text-ink hover:bg-hover disabled:opacity-40"
            @click="playShuffle"
          >
            <UiIcon name="shuffle" class="size-15" />
            <span>{{ isRu ? 'Перемешать' : 'Shuffle' }}</span>
          </button>
          <button
            type="button"
            :disabled="saved || !mixTracks.length"
            class="inline-flex items-center gap-8 rounded-full border border-line bg-soft px-16 py-10 text-body font-medium text-ink hover:bg-hover disabled:opacity-55"
            @click="saveCopy"
          >
            <UiIcon :name="saved ? 'check' : 'add-music'" class="size-15" />
            <span>{{ saved ? (isRu ? 'Сохранено' : 'Saved') : isRu ? 'Сохранить копию' : 'Save copy' }}</span>
          </button>
        </div>
      </div>
    </header>

    <!-- Album-style tracklist -->
    <section aria-label="Tracks" class="grid gap-2">
      <div class="grid grid-cols-[36px_minmax(0,1fr)_minmax(0,0.8fr)_70px_36px] items-center gap-12 border-b border-line px-10 pb-8 text-caption font-medium text-muted phone:grid-cols-[28px_minmax(0,1fr)_56px_32px]">
        <span class="text-right">#</span>
        <span>{{ isRu ? 'Трек' : 'Title' }}</span>
        <span class="phone:hidden">{{ isRu ? 'Альбом' : 'Album' }}</span>
        <span class="text-right">{{ isRu ? 'Время' : 'Time' }}</span>
        <span />
      </div>

      <div
        v-for="(track, idx) in mixTracks"
        :key="track.path ?? idx"
        class="group grid grid-cols-[36px_minmax(0,1fr)_minmax(0,0.8fr)_70px_36px] items-center gap-12 rounded-10 px-10 py-8 hover:bg-hover phone:grid-cols-[28px_minmax(0,1fr)_56px_32px]"
      >
        <button
          type="button"
          class="border-0 bg-transparent p-0 text-right text-caption text-muted tabular-nums group-hover:text-ink"
          @click="playAll(idx)"
        >
          {{ idx + 1 }}
        </button>

        <button
          type="button"
          class="flex min-w-0 items-center gap-12 border-0 bg-transparent p-0 text-left"
          @click="playAll(idx)"
        >
          <div class="size-40 shrink-0 overflow-hidden rounded-6 bg-soft">
            <Artwork :title="track.title" :cover="coverFor(track)" class="size-full" />
          </div>
          <div class="min-w-0 flex-1">
            <p class="m-0 truncate text-body font-medium text-ink">{{ track.title }}</p>
            <p class="m-0 truncate text-caption text-muted">{{ track.artist || '—' }}</p>
          </div>
        </button>

        <span class="truncate text-footnote text-muted phone:hidden">{{ track.album || '—' }}</span>

        <span class="text-right text-caption text-muted tabular-nums">
          {{ formatDuration(track.durationMs) }}
        </span>

        <button
          type="button"
          aria-label="Menu"
          class="grid size-30 place-items-center rounded-full border-0 bg-transparent text-muted opacity-0 hover:bg-soft hover:text-ink group-hover:opacity-100"
          @click="openTrackMenu(track, { kind: 'library', track }, $event.currentTarget as HTMLElement)"
        >
          <UiIcon name="more" class="size-15" />
        </button>
      </div>
    </section>
  </div>

  <div v-else class="grid justify-items-start gap-12 py-40">
    <p class="m-0 text-body text-muted">{{ isRu ? 'Плейлист не найден.' : 'Playlist not found.' }}</p>
    <button
      type="button"
      class="rounded-full border border-line bg-soft px-16 py-8 text-footnote text-ink hover:bg-hover"
      @click="router.push('/')"
    >
      {{ isRu ? 'На главную' : 'Back to Home' }}
    </button>
  </div>
</template>
