<script setup lang="ts">
/**
 * Listening Statistics & Analytics page:
 *  - KPI cards (total time, total plays, unique tracks, active days)
 *  - 14-day listening activity bar chart
 *  - Top Songs, Top Artists, Top Albums, Top Genres
 *  - Recently played timeline
 */
import { computed } from 'vue'
import Artwork from '../components/artwork/Artwork.vue'
import ViewHeading from '../components/common/ViewHeading.vue'
import { coverFor } from '../stores/enrichment'
import { trackByPath } from '../stores/library'
import {
  activeDaysCount,
  formatListenTime,
  listeningStats,
  resetListeningStats,
  totalListeningMs,
  totalPlays,
  uniqueTracksPlayed,
} from '../stores/stats'
import UiIcon from '../ui/UiIcon.vue'

const allItems = computed(() => Object.values(listeningStats.byPath))

const topSongs = computed(() =>
  [...allItems.value]
    .sort((a, b) => b.totalMs - a.totalMs || b.plays - a.plays)
    .slice(0, 10),
)
const maxSongMs = computed(() => topSongs.value[0]?.totalMs || 1)

function aggregate(keyFn: (s: (typeof allItems.value)[number]) => string) {
  const map = new Map<string, { name: string; plays: number; totalMs: number; samplePath: string }>()
  for (const s of allItems.value) {
    const key = keyFn(s).trim()
    if (!key) continue
    const cur = map.get(key)
    if (cur) {
      cur.plays += s.plays
      cur.totalMs += s.totalMs
    } else {
      map.set(key, { name: key, plays: s.plays, totalMs: s.totalMs, samplePath: s.path })
    }
  }
  return [...map.values()].sort((a, b) => b.totalMs - a.totalMs || b.plays - a.plays).slice(0, 8)
}

const topArtists = computed(() => aggregate((s) => s.artist))
const maxArtistMs = computed(() => topArtists.value[0]?.totalMs || 1)

const topAlbums = computed(() => aggregate((s) => s.album))
const maxAlbumMs = computed(() => topAlbums.value[0]?.totalMs || 1)

const topGenres = computed(() => aggregate((s) => s.genre))
const maxGenreMs = computed(() => topGenres.value[0]?.totalMs || 1)

const GENRE_COLORS = ['#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#f43f5e', '#6366f1']

const last14Days = computed(() => {
  const days: { key: string; label: string; ms: number; plays: number }[] = []
  const now = new Date()
  for (let i = 13; i >= 0; --i) {
    const d = new Date(now)
    d.setDate(now.getDate() - i)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    const key = `${y}-${m}-${day}`
    const stat = listeningStats.byDay[key]
    days.push({
      key,
      label: `${day}.${m}`,
      ms: stat?.ms ?? 0,
      plays: stat?.plays ?? 0,
    })
  }
  return days
})
const maxDayMs = computed(() => Math.max(1, ...last14Days.value.map((d) => d.ms)))

const recentItems = computed(() =>
  [...allItems.value]
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt)
    .slice(0, 10),
)

function coverForPath(path: string): Blob | null {
  const tr = trackByPath.value.get(path)
  return tr ? coverFor(tr) : null
}

function handleReset(): void {
  if (window.confirm('Reset all listening statistics?')) resetListeningStats()
}
</script>

<template>
  <ViewHeading eyebrow="ANALYTICS" title="Listening Stats" :meta="`${totalPlays} plays · ${formatListenTime(totalListeningMs)}`">
    <button
      v-if="allItems.length"
      type="button"
      class="inline-flex items-center gap-6 self-end rounded-full border border-line bg-raised px-14 py-7 text-footnote text-muted hover:bg-hover hover:text-accent"
      @click="handleReset"
    >
      <UiIcon name="trash" class="size-14" />
      <span>Reset stats</span>
    </button>
  </ViewHeading>

  <!-- KPI Summary Cards -->
  <section class="mb-22 grid grid-cols-4 gap-12 compact:grid-cols-2">
    <div class="rounded-14 border border-line bg-raised p-16">
      <p class="m-0 text-caption text-muted">Total time</p>
      <p class="mt-6 mb-0 text-title1 font-bold text-ink tabular-nums">{{ formatListenTime(totalListeningMs) }}</p>
    </div>
    <div class="rounded-14 border border-line bg-raised p-16">
      <p class="m-0 text-caption text-muted">Total plays</p>
      <p class="mt-6 mb-0 text-title1 font-bold text-ink tabular-nums">{{ totalPlays }}</p>
    </div>
    <div class="rounded-14 border border-line bg-raised p-16">
      <p class="m-0 text-caption text-muted">Unique tracks</p>
      <p class="mt-6 mb-0 text-title1 font-bold text-ink tabular-nums">{{ uniqueTracksPlayed }}</p>
    </div>
    <div class="rounded-14 border border-line bg-raised p-16">
      <p class="m-0 text-caption text-muted">Active days</p>
      <p class="mt-6 mb-0 text-title1 font-bold text-ink tabular-nums">{{ activeDaysCount }}</p>
    </div>
  </section>

  <div v-if="!allItems.length" class="max-w-640 rounded-14 border border-line bg-raised p-24 text-body text-muted">
    No listening history yet. Play any track for at least 30 seconds (or 80% of its length) to start building your
    statistics.
  </div>

  <template v-else>
    <!-- 14-day activity bar chart -->
    <section class="mb-22 rounded-14 border border-line bg-raised p-18">
      <div class="mb-14 flex items-baseline justify-between">
        <h2 class="m-0 text-callout font-semibold">Activity (last 14 days)</h2>
        <span class="text-caption text-muted">Hover bars for details</span>
      </div>
      <div class="grid h-140 grid-cols-14 items-end gap-6">
        <div
          v-for="day in last14Days"
          :key="day.key"
          class="group flex h-full flex-col items-center justify-end gap-6"
          :title="`${day.label}: ${formatListenTime(day.ms)} · ${day.plays} plays`"
        >
          <div class="relative flex w-full flex-1 items-end">
            <div
              class="w-full rounded-t-6 bg-accent/80 transition-all duration-300 group-hover:bg-accent"
              :style="{ height: day.ms > 0 ? `${Math.max(6, Math.round((day.ms / maxDayMs) * 100))}%` : '3px', opacity: day.ms > 0 ? 1 : 0.25 }"
            />
          </div>
          <span class="text-[10px] text-muted tabular-nums phone:hidden">{{ day.label }}</span>
        </div>
      </div>
    </section>

    <!-- Two-column breakdown -->
    <div class="grid grid-cols-2 gap-18 compact:grid-cols-1">
      <!-- Top Songs -->
      <section class="rounded-14 border border-line bg-raised p-18">
        <h2 class="mt-0 mb-14 text-callout font-semibold">Top Songs</h2>
        <div class="grid gap-10">
          <div v-for="(s, i) in topSongs" :key="s.path" class="flex items-center gap-10">
            <span class="w-18 text-right text-caption font-semibold text-muted tabular-nums">{{ i + 1 }}</span>
            <div class="size-38 shrink-0 overflow-hidden rounded-6 bg-soft">
              <Artwork :title="s.title" :cover="coverForPath(s.path)" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-baseline justify-between gap-8">
                <span class="truncate text-footnote font-semibold text-ink">{{ s.title }}</span>
                <span class="shrink-0 text-caption text-muted tabular-nums">
                  {{ s.plays }}× · {{ formatListenTime(s.totalMs) }}
                </span>
              </div>
              <p class="m-0 truncate text-caption text-muted">{{ s.artist || 'Unknown artist' }}</p>
              <div class="mt-4 h-4 overflow-hidden rounded-full bg-soft">
                <div
                  class="h-full rounded-full bg-accent"
                  :style="{ width: `${Math.max(4, Math.round((s.totalMs / maxSongMs) * 100))}%` }"
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Top Artists -->
      <section class="rounded-14 border border-line bg-raised p-18">
        <h2 class="mt-0 mb-14 text-callout font-semibold">Top Artists</h2>
        <p v-if="!topArtists.length" class="m-0 text-footnote text-muted">No artist tags yet.</p>
        <div v-else class="grid gap-12">
          <div v-for="(a, i) in topArtists" :key="a.name" class="grid gap-4">
            <div class="flex items-baseline justify-between gap-8">
              <span class="truncate text-footnote font-semibold text-ink">
                <span class="mr-6 text-muted tabular-nums">{{ i + 1 }}.</span>{{ a.name }}
              </span>
              <span class="shrink-0 text-caption text-muted tabular-nums">
                {{ a.plays }}× · {{ formatListenTime(a.totalMs) }}
              </span>
            </div>
            <div class="h-6 overflow-hidden rounded-full bg-soft">
              <div
                class="h-full rounded-full bg-progress-fill"
                :style="{ width: `${Math.max(5, Math.round((a.totalMs / maxArtistMs) * 100))}%` }"
              />
            </div>
          </div>
        </div>
      </section>

      <!-- Top Albums -->
      <section class="rounded-14 border border-line bg-raised p-18">
        <h2 class="mt-0 mb-14 text-callout font-semibold">Top Albums</h2>
        <p v-if="!topAlbums.length" class="m-0 text-footnote text-muted">No album tags yet.</p>
        <div v-else class="grid gap-10">
          <div v-for="al in topAlbums" :key="al.name" class="flex items-center gap-10">
            <div class="size-38 shrink-0 overflow-hidden rounded-6 bg-soft">
              <Artwork :title="al.name" :cover="coverForPath(al.samplePath)" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-baseline justify-between gap-8">
                <span class="truncate text-footnote font-semibold text-ink">{{ al.name }}</span>
                <span class="shrink-0 text-caption text-muted tabular-nums">
                  {{ al.plays }}× · {{ formatListenTime(al.totalMs) }}
                </span>
              </div>
              <div class="mt-4 h-4 overflow-hidden rounded-full bg-soft">
                <div
                  class="h-full rounded-full bg-accent/75"
                  :style="{ width: `${Math.max(5, Math.round((al.totalMs / maxAlbumMs) * 100))}%` }"
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Top Genres -->
      <section class="rounded-14 border border-line bg-raised p-18">
        <h2 class="mt-0 mb-14 text-callout font-semibold">Top Genres</h2>
        <p v-if="!topGenres.length" class="m-0 text-footnote text-muted">No genre tags yet.</p>
        <div v-else class="grid gap-10">
          <div v-for="(g, i) in topGenres" :key="g.name" class="grid gap-4">
            <div class="flex items-baseline justify-between gap-8">
              <span class="flex items-center gap-7 truncate text-footnote font-semibold text-ink">
                <span
                  class="size-9 shrink-0 rounded-full"
                  :style="{ backgroundColor: GENRE_COLORS[i % GENRE_COLORS.length] }"
                />
                <span class="truncate">{{ g.name }}</span>
              </span>
              <span class="shrink-0 text-caption text-muted tabular-nums">
                {{ g.plays }}× · {{ formatListenTime(g.totalMs) }}
              </span>
            </div>
            <div class="h-6 overflow-hidden rounded-full bg-soft">
              <div
                class="h-full rounded-full"
                :style="{
                  width: `${Math.max(5, Math.round((g.totalMs / maxGenreMs) * 100))}%`,
                  backgroundColor: GENRE_COLORS[i % GENRE_COLORS.length],
                }"
              />
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- Recent plays -->
    <section class="mt-18 rounded-14 border border-line bg-raised p-18">
      <h2 class="mt-0 mb-12 text-callout font-semibold">Recently played</h2>
      <div class="divide-y divide-line">
        <div v-for="r in recentItems" :key="r.path" class="flex items-center gap-10 py-8">
          <div class="size-34 shrink-0 overflow-hidden rounded-6 bg-soft">
            <Artwork :title="r.title" :cover="coverForPath(r.path)" />
          </div>
          <div class="min-w-0 flex-1">
            <p class="m-0 truncate text-footnote font-medium text-ink">{{ r.title }}</p>
            <p class="m-0 truncate text-caption text-muted">{{ r.artist || 'Unknown artist' }}</p>
          </div>
          <span class="shrink-0 text-caption text-muted tabular-nums">{{ r.plays }}×</span>
          <span class="w-56 shrink-0 text-right text-caption text-muted tabular-nums">
            {{ formatListenTime(r.totalMs) }}
          </span>
        </div>
      </div>
    </section>
  </template>
</template>
