<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import Artwork from '../components/artwork/Artwork.vue'
import EmptyState from '../components/common/EmptyState.vue'
import PageTabs from '../components/common/PageTabs.vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import { creditLabel } from '../domain/artist'
import { locale, t } from '../i18n'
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
import UiPageHeading from '../ui/UiPageHeading.vue'

const route = useRoute()
const parts = ['overview', 'tracks', 'artists', 'albums', 'genres'] as const
const fields = { artists: 'artist', albums: 'album', genres: 'genre' } as const
const part = computed(() => parts.find((value) => value === route.query.part) ?? 'overview')
const tabs = computed(() =>
  parts.map((value) => ({
    to: { path: '/stats', query: value === 'overview' ? {} : { part: value } },
    text: t(value === 'overview' ? 'stats_overview' : value),
    current: part.value === value,
  })),
)

const totals = computed(() => [
  { label: t('stats_time'), value: formatListenTime(totalListeningMs.value) },
  { label: t('fact_plays'), value: totalPlays.value },
  { label: t('stats_unique'), value: uniqueTracksPlayed.value },
  { label: t('stats_days'), value: activeDaysCount.value },
])
const allItems = computed(() => Object.values(listeningStats.byPath))
const recentItems = computed(() => [...allItems.value].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt).slice(0, 10))

interface Rank {
  key: string
  name: string
  artist: string
  coverPath: string | null
  plays: number
  totalMs: number
}

// Only compute the selected breakdown while playing. Artists, albums and genres share the same ranking.
const ranking = computed(() => {
  const group = part.value
  if (group === 'overview') return []
  const rows = new Map<string, Rank>()
  for (const track of allItems.value) {
    const key = group === 'tracks' ? track.path : track[fields[group]].trim()
    if (!key) continue
    const row = rows.get(key)
    if (row) {
      row.plays += track.plays
      row.totalMs += track.totalMs
    } else {
      rows.set(key, {
        key,
        name: group === 'tracks' ? track.title : group === 'artists' ? creditLabel(key) : key,
        artist: group === 'tracks' && track.artist ? creditLabel(track.artist) : '',
        coverPath: group === 'tracks' || group === 'albums' ? track.path : null,
        plays: track.plays,
        totalMs: track.totalMs,
      })
    }
  }
  return [...rows.values()]
    .sort((a, b) => b.totalMs - a.totalMs || b.plays - a.plays)
    .slice(0, group === 'tracks' ? 10 : 8)
})

const selectedDay = ref<string>()
const days = computed(() => {
  const date = new Date()
  const dateFormat = new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' })
  return Array.from({ length: 14 }, (_, index) => {
    const d = new Date(date)
    d.setDate(date.getDate() - 13 + index)
    const day = String(d.getDate()).padStart(2, '0')
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const key = `${d.getFullYear()}-${month}-${day}`
    const { ms = 0, plays = 0 } = listeningStats.byDay[key] ?? {}
    return {
      key,
      day,
      ms,
      detail: [dateFormat.format(d), formatListenTime(ms), t('play_times', { count: plays })].join(' · '),
    }
  })
})
const peak = computed(() => Math.max(1, ...days.value.map((day) => day.ms)))
const activeDay = computed(() => days.value.find((day) => day.key === selectedDay.value) ?? days.value.at(-1))

function coverForPath(path: string) {
  const track = trackByPath.value.get(path)
  return track ? coverFor(track) : null
}

function handleReset() {
  if (window.confirm(t('stats_reset_confirm'))) resetListeningStats()
}
</script>

<template>
  <UiPageHeading :title="t('stats')">
    <template v-if="allItems.length" #tabs><PageTabs :label="t('stats')" :tabs="tabs" /></template>
  </UiPageHeading>

  <EmptyState v-if="!allItems.length" icon="clock" :title="t('stats_empty')" :text="t('stats_empty_hint')">
    <RouterLink class="ui-action" to="/tracks"><UiIcon name="music" class="size-15" />{{ t('tracks') }}</RouterLink>
  </EmptyState>

  <template v-else-if="part === 'overview'">
    <div class="@container text-footnote">
      <dl
        class="totals m-0 grid grid-cols-4 gap-x-16 gap-y-20 rounded-14 bg-soft px-20 py-18 wrap-anywhere compact:grid-cols-2 phone:px-16"
      >
        <div v-for="item in totals" :key="item.label" class="min-w-0">
          <dt class="text-footnote text-muted">{{ item.label }}</dt>
          <dd class="m-0 mt-6 text-title2 font-bold tracking-heading tabular-nums phone:text-title3">
            {{ item.value }}
          </dd>
        </div>
      </dl>

      <SectionHeading :title="t('stats_activity')" class="flex-wrap">
        <span class="text-footnote text-muted tabular-nums">{{ activeDay?.detail }}</span>
      </SectionHeading>
      <div
        class="activity grid grid-cols-14"
        data-testid="stats-activity"
        role="group"
        :aria-label="t('stats_activity')"
      >
        <button
          v-for="day in days"
          :key="day.key"
          type="button"
          class="flex min-w-0 flex-col items-center justify-end gap-8 rounded-6 px-5 phone:px-2"
          :aria-label="day.detail"
          :aria-pressed="day.key === activeDay?.key"
          @mouseenter="selectedDay = day.key"
          @focus="selectedDay = day.key"
          @click="selectedDay = day.key"
        >
          <span class="flex h-118 w-full items-end phone:h-88">
            <span
              class="w-full rounded-t-6"
              :class="day.key === activeDay?.key ? 'bg-accent' : day.ms ? 'bg-progress-fill' : 'bg-progress-bg'"
              :style="{ height: day.ms ? Math.max(4, (day.ms / peak) * 100) + '%' : '3px' }"
            />
          </span>
          <span
            class="text-caption text-muted tabular-nums"
            :class="{ 'font-semibold text-ink': day.key === activeDay?.key }"
            >{{ day.day }}</span
          >
        </button>
      </div>
    </div>

    <SectionHeading :title="t('recently_played')" />
    <ul class="m-0 list-none p-0">
      <li v-for="item in recentItems" :key="item.path" class="ui-line flex items-center gap-12 phone:gap-8">
        <div class="size-40 shrink-0 overflow-hidden rounded-6 phone:size-34">
          <Artwork :title="item.title" :cover="coverForPath(item.path)" />
        </div>
        <div class="min-w-0 flex-1">
          <p class="truncate text-body font-medium" :title="item.title">{{ item.title }}</p>
          <p class="mt-5 truncate text-footnote text-muted">{{ item.artist ? creditLabel(item.artist) : '—' }}</p>
        </div>
        <span class="max-w-1/2 text-right text-footnote wrap-anywhere text-muted tabular-nums">
          {{ item.plays }}× · {{ formatListenTime(item.totalMs) }}
        </span>
      </li>
    </ul>
    <button type="button" class="ui-action mt-24" @click="handleReset">
      <UiIcon name="trash" class="size-14" />{{ t('stats_reset') }}
    </button>
  </template>

  <p v-else-if="!ranking.length" class="ui-empty">{{ t('stats_no_tags') }}</p>
  <template v-else>
    <p class="mb-10 text-footnote text-muted">{{ t('stats_ranking') }}</p>
    <ol class="m-0 list-none p-0">
      <li
        v-for="(row, index) in ranking"
        :key="row.key"
        class="stat-line ui-line flex min-h-64 items-center gap-12 phone:gap-8"
      >
        <span class="w-22 shrink-0 text-center text-footnote text-muted tabular-nums">{{ index + 1 }}</span>
        <div v-if="row.coverPath" class="size-40 shrink-0 overflow-hidden rounded-6 phone:size-34">
          <Artwork :title="row.name" :cover="coverForPath(row.coverPath)" />
        </div>
        <div class="min-w-0 flex-1">
          <p class="truncate text-body font-medium" :title="row.name">{{ row.name }}</p>
          <p v-if="row.artist" class="mt-5 truncate text-footnote text-muted">{{ row.artist }}</p>
        </div>
        <div class="flex w-[42%] min-w-0 flex-wrap items-center justify-end gap-x-18 gap-y-6">
          <progress
            class="ui-progress min-w-64 flex-1 phone:order-last"
            :value="row.totalMs"
            :max="ranking[0]?.totalMs || 1"
            aria-hidden="true"
          />
          <span class="w-150 text-right text-footnote wrap-anywhere text-muted tabular-nums phone:w-full">
            {{ row.plays }}× · {{ formatListenTime(row.totalMs) }}
          </span>
        </div>
      </li>
    </ol>
  </template>
</template>

<style scoped>
@container (width < 21em) {
  .totals {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 12px;
  }
  .totals > div {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px 10px;
  }
  .totals dd {
    margin: 0;
  }
  .activity button:nth-child(odd) > span:last-child {
    visibility: hidden;
  }
}
</style>
