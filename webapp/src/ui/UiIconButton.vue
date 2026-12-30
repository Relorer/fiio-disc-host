<script setup lang="ts">
/** Round 34px icon button (reference .icon-button), or 28px with a 16px icon when `small`. Pressed state turns accent. */
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    icon: IconName
    label: string
    pressed?: boolean | undefined
    disabled?: boolean
    small?: boolean
    variant?: 'plain' | 'outlined'
    fill?: boolean
  }>(),
  { pressed: undefined, disabled: false, small: false, variant: 'plain', fill: false },
)
</script>

<template>
  <button
    type="button"
    :aria-label="label"
    :title="label"
    :aria-pressed="pressed"
    :disabled="disabled"
    class="inline-flex shrink-0 items-center justify-center rounded-full hover:enabled:bg-hover aria-pressed:text-accent"
    :class="
      variant === 'outlined'
        ? 'size-(--ui-control) border border-(--control-edge) bg-(--control-ground) text-ink backdrop-blur-[10px] transition-colors duration-150 disabled:opacity-50 [&>svg]:size-17'
        : [
            'p-6 text-secondary hover:enabled:text-ink aria-pressed:[&>svg]:stroke-2',
            small ? 'size-28 [&>svg]:size-16' : 'size-(--ui-compact)',
          ]
    "
  >
    <UiIcon :name="icon" :filled="fill && pressed === true" />
  </button>
</template>
