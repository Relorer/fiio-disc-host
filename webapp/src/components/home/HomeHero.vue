<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import UiIcon from '../../ui/UiIcon.vue'
import CoverCanvas from '../artwork/CoverCanvas.vue'
import ArtistCredit from '../track/ArtistCredit.vue'

defineProps<{
  label: string
  eyebrow: string
  title: string
  description: string
  action: string
  actionDisabled: boolean
  actionTitle?: string
  /** The featured line is still loading: keep its space as a skeleton. */
  loading?: boolean
  /** Observed cover of the featured album, shown on the right as in the reference. */
  cover?: Blob | null
  /** The featured album as links; replaces the first line. */
  featured?: { title: string; to: RouteLocationRaw; credit: string | null } | null
  artistTo?: (name: string) => RouteLocationRaw | null
}>()
const LINK = 'underline-offset-3 hover:text-white hover:underline focus-visible:text-white focus-visible:underline'
const emit = defineEmits<{ play: [] }>()
</script>

<template>
  <section :aria-label="label" class="ui-hero">
    <CoverCanvas v-if="cover" :blob="cover" class="ui-hero-art" />
    <div class="max-w-[74%] min-w-0 phone:max-w-full">
      <span class="text-caption font-semibold tracking-caps text-(--ui-hero-accent) uppercase">{{ eyebrow }}</span>
      <h1
        class="mt-7 mb-6 line-clamp-2 pb-[0.12em] text-[clamp(34px,4.4vw,66px)] leading-[1.12] font-bold tracking-title wrap-anywhere"
      >
        <RouterLink v-if="featured" :to="featured.to" :class="LINK">{{ featured.title }}</RouterLink>
        <template v-else>{{ title }}</template>
      </h1>
      <p class="mb-20 min-h-[1lh] text-body opacity-85">
        <span v-if="loading" aria-hidden="true" class="block h-12 w-120 animate-pulse rounded-4 bg-white/15" />
        <ArtistCredit
          v-else-if="featured?.credit"
          :credit="featured.credit"
          :to="artistTo ?? (() => null)"
          :link-class="LINK"
        />
        <template v-else>{{ description }}</template>
      </p>
      <button
        type="button"
        :disabled="actionDisabled"
        :title="actionTitle"
        class="ui-pill bg-(--ui-hero-text) text-[#30362a] hover:enabled:bg-white disabled:opacity-50"
        @click="emit('play')"
      >
        <UiIcon name="play" class="size-15" />{{ action }}
      </button>
    </div>
  </section>
</template>
