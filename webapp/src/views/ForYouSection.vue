<script setup lang="ts">
import { computed } from 'vue'
import SectionHeading from '../components/common/SectionHeading.vue'
import MixCard from '../components/home/MixCard.vue'
import { GLOBAL_KINDS } from '../domain/autoPlaylists'
import { listArtists } from '../domain/listArt'
import { t } from '../i18n'
import { autoPlaylists, autoPreviews, kindList } from '../stores/autoPlaylists'
import { trackByPath } from '../stores/library'
import { listenToKind } from './autoLists'

// Fill the fourth slot with new additions when listening history is sparse.
const HOME_KINDS = [...GLOBAL_KINDS.filter((kind) => kind !== 'recently_added'), 'recently_added' as const]
const cards = computed(() =>
  HOME_KINDS.flatMap((kind) => {
    const list = kindList(kind)
    const title = list?.name ?? t(`auto_name_${kind}`)
    const entries = list ? (autoPlaylists.entries[list.name] ?? []) : autoPreviews.value[kind]
    if (!list && !entries.length) return []
    const { names, more } = listArtists(entries, trackByPath.value)
    const artists = names.length
      ? more
        ? t('list_artists_more', { names: names.join(', ') })
        : names.join(', ')
      : null
    // A list not made yet opens as a preview of its kind.
    const to = { name: 'list', params: { name: title }, ...(list ? {} : { query: { kind } }) }
    return [{ kind, title, artists, to }]
  }).slice(0, 4),
)
</script>

<template>
  <section v-if="cards.length" :aria-label="t('for_you')" data-testid="for-you" class="@container">
    <SectionHeading :title="t('home_mixes')" />
    <div class="grid grid-cols-4 gap-16 @max-[605px]:grid-cols-2 @max-[605px]:gap-10">
      <MixCard
        v-for="(card, index) in cards"
        :key="card.kind"
        :data-kind="card.kind"
        :index="index"
        :title="card.title"
        :artists="card.artists"
        :to="card.to"
        @play="listenToKind(card.kind)"
      />
    </div>
  </section>
</template>
