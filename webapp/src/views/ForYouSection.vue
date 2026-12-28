<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import ListArt from '../components/artwork/ListArt.vue'
import { GLOBAL_KINDS } from '../domain/autoPlaylists'
import { listArtists, listBackground } from '../domain/listArt'
import { t } from '../i18n'
import { autoPlaylists, autoPreviews, kindList } from '../stores/autoPlaylists'
import { trackByPath } from '../stores/library'
import UiIcon from '../ui/UiIcon.vue'
import UiTextButton from '../ui/UiTextButton.vue'
import { listenToKind } from './autoLists'

const router = useRouter()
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
    return [{ kind, list, title, artists, to, background: listBackground(kind, title) }]
  }).slice(0, 4),
)
</script>

<template>
  <section v-if="cards.length" :aria-label="t('for_you')" data-testid="for-you">
    <div class="grid grid-cols-4 gap-20 phone:grid-cols-2 phone:gap-10">
      <article v-for="card in cards" :key="card.kind" class="group/card relative min-w-0" :data-kind="card.kind">
        <RouterLink
          :to="card.to"
          :aria-label="t('open_item', { name: card.title })"
          class="mix-poster group relative block aspect-square overflow-hidden rounded-14"
        >
          <ListArt :title="card.title" :background="card.background" thumb />
          <span class="poster-title">{{ card.title }}</span>
        </RouterLink>
        <button
          type="button"
          :aria-label="t('play_item', { name: card.title })"
          :title="t('play_item', { name: card.title })"
          class="absolute top-12 right-12 grid size-40 translate-y-4 place-items-center rounded-full border border-[#ffffff40] bg-[#ffffff2e] p-0 text-white opacity-0 backdrop-blur-[12px] transition-[opacity,translate,scale,background-color] duration-200 group-focus-within/card:translate-y-0 group-focus-within/card:opacity-100 group-hover/card:translate-y-0 group-hover/card:opacity-100 hover:scale-[1.06] hover:bg-[#ffffff45] motion-reduce:translate-y-0 motion-reduce:transition-none [@media(hover:none)]:hidden"
          @click="listenToKind(card.kind)"
        >
          <UiIcon name="play" filled class="size-16 translate-x-1" />
        </button>
        <p class="mt-8 truncate font-semibold">{{ card.title }}</p>
        <p v-if="card.artists" class="mt-3 truncate text-footnote text-muted">{{ card.artists }}</p>
      </article>
    </div>
    <div class="mt-12 flex justify-end">
      <UiTextButton icon="arrow" data-testid="for-you-all" @click="router.push('/playlists')">{{
        t('all_playlists')
      }}</UiTextButton>
    </div>
  </section>
</template>
