<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { t } from '../../i18n'
import UiIcon from '../../ui/UiIcon.vue'

defineProps<{
  title: string
  artists: string | null
  to: RouteLocationRaw
  index: number
}>()
defineEmits<{ play: [] }>()
</script>

<template>
  <article class="mix-card group/card">
    <RouterLink
      :to="to"
      :aria-label="t('open_item', { name: title })"
      :title="[title, artists].filter(Boolean).join(' — ')"
      class="poster"
      draggable="false"
    >
      <svg viewBox="0 0 300 180" fill="none" stroke="currentColor" aria-hidden="true">
        <g v-if="index % 4 === 0" transform="translate(222 154) rotate(-30)">
          <ellipse v-for="i in 27" :key="i" :rx="18 + i * 4.8" :ry="8 + i * 3.2" stroke-width="1.6" />
        </g>
        <g v-else-if="index % 4 === 1" transform="translate(222 152)">
          <ellipse v-for="i in 32" :key="i" rx="118" ry="38" :transform="`rotate(${i * 5.625})`" stroke-width="1.5" />
        </g>
        <g v-else-if="index % 4 === 2" stroke-width="1.4">
          <path
            v-for="i in 22"
            :key="i"
            :d="`M-20 ${180 + i * 4} C100 ${-10 + i * 10} 166 ${310 - i * 12} 326 ${12 + i * 7}`"
          />
        </g>
        <g v-else transform="translate(220 156)" stroke-width="1.8">
          <rect
            v-for="i in 28"
            :key="i"
            x="-83"
            y="-83"
            width="166"
            height="166"
            rx="24"
            :transform="`rotate(${i * 2.7}) scale(${1.4 - i * 0.04})`"
          />
        </g>
      </svg>
      <span>{{ title }}</span>
    </RouterLink>
    <button
      type="button"
      :aria-label="t('play_item', { name: title })"
      :title="t('play_item', { name: title })"
      class="absolute bottom-10 left-10 grid size-38 translate-y-4 place-items-center rounded-full bg-white text-[#202020] opacity-0 shadow-md transition-[opacity,translate,scale] group-focus-within/card:translate-y-0 group-focus-within/card:opacity-100 group-hover/card:translate-y-0 group-hover/card:opacity-100 hover:scale-105 motion-reduce:translate-y-0 [@media(hover:none)]:hidden"
      @click="$emit('play')"
    >
      <UiIcon name="play" filled class="size-18" />
    </button>
  </article>
</template>

<style scoped>
.mix-card {
  container-type: inline-size;
  min-width: 0;
  position: relative;
  --base: #813a29;
  --glow: #ef7344;
  --lines: #ffd191;
}
.mix-card:nth-child(4n + 2) {
  --base: #283963;
  --glow: #637fd2;
  --lines: #c4deff;
}
.mix-card:nth-child(4n + 3) {
  --base: #163f41;
  --glow: #39877b;
  --lines: #97edcb;
}
.mix-card:nth-child(4n) {
  --base: #583764;
  --glow: #ba6898;
  --lines: #ffc1df;
}
.poster {
  position: relative;
  display: block;
  overflow: hidden;
  border-radius: var(--ui-tile);
  aspect-ratio: 5 / 3;
  background: radial-gradient(110% 126% at 92% 104%, var(--glow) 6%, var(--base) 98%);
  color: #fff;
}
.poster svg {
  position: absolute;
  bottom: 0;
  width: 100%;
  color: var(--lines);
  opacity: 0.8;
  mask-image: linear-gradient(165deg, transparent 39%, black 71%);
  transition: transform 450ms ease-out;
}
.poster span {
  position: relative;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin: 7%;
  font-size: clamp(13px, calc(8.6cqw + var(--heading-step) / 4), 28px);
  font-weight: 700;
  letter-spacing: -0.035em;
  line-height: 1.1;
  overflow-wrap: anywhere;
}
.poster:is(:hover, :focus-visible) svg {
  transform: scale(1.08);
}
@container (max-width: 190px) {
  .poster {
    aspect-ratio: 1.38;
    border-radius: 12px;
  }
}
</style>
