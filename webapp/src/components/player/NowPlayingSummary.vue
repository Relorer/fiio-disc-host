<script setup lang="ts">
/** Left block of the player bar: cover, title and artist, favorite. The title
 * opens the track's album and the artist their page when routes are given. */
import type { RouteLocationRaw } from 'vue-router'
import { creditSeparator } from '../../domain/artist'
import Artwork from '../artwork/Artwork.vue'
import UiIconButton from '../../ui/UiIconButton.vue'

withDefaults(
  defineProps<{
    openLabel: string
    expanded: boolean
    title: string
    subtitle: string
    artworkTitle: string | null
    cover: Blob | null
    favoriteLabel: string
    favorite: boolean | null
    favoriteDisabled: boolean
    /** Optional Dislike button shown tightly beside Like (Host mode). */
    showDislike?: boolean
    disliked?: boolean
    /** Optional three-dots actions menu button for the currently playing track. */
    showMenu?: boolean
    /** Optional compact format & quality badge (e.g. "FLAC · 96 kHz / 24-bit"). */
    quality?: string | null
    titleTo?: RouteLocationRaw | null
    /** The subtitle as links (each artist of a joint credit), instead of plain text. */
    subtitleLinks?: { text: string; to: RouteLocationRaw }[] | null
    /** Where playback comes from; shown after the artist on wide screens. */
    context?: { text: string; to: RouteLocationRaw | null } | null
  }>(),
  {
    showDislike: false,
    disliked: false,
    showMenu: false,
    quality: null,
    titleTo: null,
    subtitleLinks: null,
    context: null,
  },
)
const emit = defineEmits<{ open: [opener: HTMLElement]; favorite: []; dislike: []; menu: [opener: HTMLElement] }>()
</script>

<template>
  <div class="flex min-w-0 items-center gap-12 phone:gap-10">
    <button
      type="button"
      :aria-label="openLabel"
      aria-controls="now-panel"
      :aria-expanded="expanded"
      class="shrink-0 rounded-8 p-0 outline-offset-3 hover:scale-[1.04] aria-expanded:outline-2 aria-expanded:outline-accent phone:rounded-7"
      @click="emit('open', $event.currentTarget as HTMLElement)"
    >
      <span class="block size-56 overflow-hidden rounded-8 bg-soft phone:size-44 phone:rounded-7">
        <Transition
          mode="out-in"
          enter-from-class="opacity-0 scale-[0.96]"
          enter-active-class="transition-[opacity,scale] duration-300 ease-out motion-reduce:transition-none"
          leave-active-class="transition-opacity duration-150 ease-in motion-reduce:transition-none"
          leave-to-class="opacity-0"
        >
          <Artwork :key="artworkTitle ?? 'none'" :title="artworkTitle" :cover="cover" />
        </Transition>
      </span>
    </button>
    <div class="min-w-0">
      <RouterLink
        v-if="titleTo"
        :to="titleTo"
        class="block w-fit max-w-full truncate text-body font-semibold hover:underline hover:underline-offset-3 focus-visible:underline"
        data-testid="track-title"
        >{{ title }}</RouterLink
      >
      <strong v-else class="block truncate text-body font-semibold" data-testid="track-title">{{ title }}</strong>
      <span class="mt-6 flex min-w-0 items-baseline gap-5 text-footnote text-muted">
        <span v-if="subtitleLinks?.length" class="min-w-0 truncate">
          <template v-for="(link, index) in subtitleLinks" :key="link.text"
            >{{ creditSeparator(index, subtitleLinks.length)
            }}<RouterLink
              :to="link.to"
              class="hover:text-ink hover:underline hover:underline-offset-3 focus-visible:text-ink focus-visible:underline"
              >{{ link.text }}</RouterLink
            ></template
          >
        </span>
        <span v-else class="min-w-0 truncate">{{ subtitle }}</span>
        <template v-if="context">
          <span aria-hidden="true" class="compact:hidden">·</span>
          <RouterLink
            v-if="context.to"
            :to="context.to"
            class="min-w-0 truncate hover:text-ink hover:underline hover:underline-offset-3 compact:hidden"
            >{{ context.text }}</RouterLink
          >
          <span v-else class="min-w-0 truncate compact:hidden">{{ context.text }}</span>
        </template>
        <span
          v-if="quality"
          class="shrink-0 rounded-5 border border-line bg-soft px-5 py-1 text-[10px] leading-tight font-semibold tracking-wide text-secondary uppercase compact:hidden"
        >
          {{ quality }}
        </span>
      </span>
    </div>
    <div class="ml-auto flex shrink-0 items-center gap-4 rail:hidden">
      <UiIconButton
        icon="heart"
        :label="favoriteLabel"
        :pressed="favorite ?? false"
        :disabled="favoriteDisabled"
        class="not-aria-pressed:text-muted [&>svg]:size-17"
        @click="emit('favorite')"
      />
      <UiIconButton
        v-if="showDislike"
        icon="ban"
        label="Dislike"
        :pressed="disliked"
        class="not-aria-pressed:text-muted [&>svg]:size-16"
        @click="emit('dislike')"
      />
      <UiIconButton
        v-if="showMenu"
        icon="more"
        label="Track actions"
        class="text-muted [&>svg]:size-16"
        @click="emit('menu', $event.currentTarget as HTMLElement)"
      />
    </div>
  </div>
</template>
