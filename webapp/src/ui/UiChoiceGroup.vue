<script setup lang="ts" generic="T extends string">
const model = defineModel<T>({ required: true })
const { variant = 'chips' } = defineProps<{
  label: string
  options: readonly { value: T; text: string; lang?: string }[]
  variant?: 'chips' | 'cards' | 'samples' | 'tiles' | 'swatches'
}>()
</script>
<template>
  <div
    role="group"
    :aria-label="label"
    :class="
      {
        chips: 'ui-tabs',
        cards: 'grid grid-cols-3 gap-12',
        swatches: 'grid grid-cols-4 gap-8 phone:grid-cols-2',
        samples: 'grid grid-cols-4 gap-8 phone:grid-cols-2',
        tiles: 'grid grid-cols-2 gap-8',
      }[variant]
    "
  >
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      :lang="option.lang"
      :aria-pressed="model === option.value"
      :class="
        variant === 'chips'
          ? 'ui-chip'
          : [
              'border border-line text-muted aria-pressed:border-accent aria-pressed:text-ink',
              {
                cards: 'rounded-12 p-9 text-footnote aria-pressed:bg-soft dark:aria-pressed:bg-selected',
                swatches: 'rounded-10 p-6 text-caption',
                samples: 'flex flex-col items-center justify-end gap-6 rounded-10 px-6 pt-10 pb-8 text-caption',
                tiles: 'rounded-10 px-10 py-10 text-footnote',
              }[variant],
            ]
      "
      @click="model = option.value"
    >
      <slot :value="option.value" />{{ option.text }}
    </button>
  </div>
</template>
