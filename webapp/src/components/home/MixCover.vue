<script setup lang="ts">
/**
 * Dynamic cover renderer for generated mixes:
 *  - 'abstract': layered mesh gradients + subtle geometric rings
 *  - 'collage': 2×2 grid of real album covers from the mix
 *  - 'combined': blurred gradient wash + angled floating track covers + title
 */
import { computed } from 'vue'
import Artwork from '../artwork/Artwork.vue'
import type { MixCoverStyle } from '../../domain/generatedMixes'
import { coverFor } from '../../stores/enrichment'
import { trackByPath } from '../../stores/library'

const props = defineProps<{
  title: string
  subtitle?: string
  coverPaths: readonly string[]
  coverStyle: MixCoverStyle
  palette: readonly [string, string, string, string]
  seed: number
}>()

const coverItems = computed(() =>
  props.coverPaths
    .map((p) => {
      const track = trackByPath.value.get(p)
      const cover = track ? coverFor(track) : null
      return track && cover ? { path: p, title: track.title, cover } : null
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .slice(0, 4),
)

const effectiveStyle = computed<MixCoverStyle>(() => {
  if (props.coverStyle === 'abstract') return 'abstract'
  if (props.coverStyle === 'collage' && coverItems.value.length >= 2) return 'collage'
  if (coverItems.value.length >= 1) return 'combined'
  return 'abstract'
})

const bgGradient = computed(() => {
  const [base, a, b, c] = props.palette
  const x1 = 15 + (props.seed % 30)
  const y1 = 15 + ((props.seed >> 3) % 25)
  const x2 = 70 + ((props.seed >> 5) % 22)
  const y2 = 65 + ((props.seed >> 7) % 25)
  return [
    `radial-gradient(68% 60% at ${x1}% ${y1}%, ${a} 0%, transparent 72%)`,
    `radial-gradient(68% 62% at ${x2}% ${y2}%, ${b} 0%, transparent 70%)`,
    `radial-gradient(56% 52% at 74% 18%, ${c} 0%, transparent 68%)`,
    `linear-gradient(145deg, ${base} 0%, #0f172a 100%)`,
  ].join(', ')
})
</script>

<template>
  <div
    aria-hidden="true"
    class="@container relative size-full overflow-hidden text-white transition-transform duration-500 ease-[cubic-bezier(.22,.61,.36,1)] group-hover:scale-[1.035]"
    :style="{ background: bgGradient }"
  >
    <!-- Collage mode: 2×2 real covers -->
    <template v-if="effectiveStyle === 'collage'">
      <div class="grid size-full grid-cols-2 grid-rows-2">
        <div v-for="item in coverItems" :key="item.path" class="size-full overflow-hidden">
          <Artwork :title="item.title" :cover="item.cover" class="size-full" />
        </div>
      </div>
      <div class="pointer-events-none absolute inset-0 bg-linear-to-t from-black/78 via-black/22 to-transparent" />
    </template>

    <!-- Combined mode: abstract mesh + angled floating album cards -->
    <template v-else-if="effectiveStyle === 'combined'">
      <div class="pointer-events-none absolute -top-[18cqw] -right-[14cqw] size-[66cqw] rounded-full border border-white/15" />
      <div
        v-if="coverItems[1]"
        class="pointer-events-none absolute top-[14cqw] right-[8cqw] size-[42cqw] rotate-8 overflow-hidden rounded-[6cqw] border border-white/25 opacity-82 shadow-[0_12px_28px_rgba(0,0,0,0.35)]"
      >
        <Artwork :title="coverItems[1].title" :cover="coverItems[1].cover" class="size-full" />
      </div>
      <div
        v-if="coverItems[0]"
        class="pointer-events-none absolute top-[22cqw] left-[10cqw] size-[48cqw] -rotate-6 overflow-hidden rounded-[7cqw] border border-white/30 shadow-[0_16px_34px_rgba(0,0,0,0.4)]"
      >
        <Artwork :title="coverItems[0].title" :cover="coverItems[0].cover" class="size-full" />
      </div>
      <div class="pointer-events-none absolute inset-0 bg-linear-to-t from-black/75 via-black/15 to-transparent" />
    </template>

    <!-- Abstract mode: soft geometric rings & editorial gradient -->
    <template v-else>
      <div class="pointer-events-none absolute -top-[20cqw] -right-[18cqw] size-[76cqw] rounded-full border border-white/18" />
      <div class="pointer-events-none absolute -bottom-[28cqw] -left-[20cqw] size-[82cqw] rounded-full border border-white/14" />
      <div class="pointer-events-none absolute inset-0 bg-linear-to-t from-black/52 via-transparent to-black/10" />
    </template>

    <!-- Brand mark + bottom typography -->
    <span class="pointer-events-none absolute top-[6cqw] left-[7cqw] rounded-full bg-black/28 px-[4.5cqw] py-[1.5cqw] text-[4.6cqw] font-semibold tracking-wider uppercase backdrop-blur-md">
      mix
    </span>
    <div class="pointer-events-none absolute inset-x-[7cqw] bottom-[6.5cqw]">
      <p class="m-0 line-clamp-2 text-[10cqw] leading-[1.06] font-bold tracking-[-0.03em] [text-shadow:0_2px_14px_rgba(0,0,0,0.45)]">
        {{ title }}
      </p>
      <p v-if="subtitle" class="mt-[2.2cqw] mb-0 line-clamp-1 text-[4.8cqw] leading-snug text-white/82">
        {{ subtitle }}
      </p>
    </div>
  </div>
</template>
