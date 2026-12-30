<script setup lang="ts">
/**
 * The "disc." word mark: a ringed disc and the word with a coral period. The
 * sidebar carries it; on phones, where the sidebar is the tab bar, the top
 * bar carries a smaller one on a section's own page (owner, 2026-09-30).
 */
withDefaults(defineProps<{ label: string; place?: 'sidebar' | 'topbar'; expanded?: boolean }>(), {
  place: 'sidebar',
})
defineEmits<{ toggle: [] }>()
</script>

<template>
  <component
    :is="expanded === undefined ? 'a' : 'button'"
    :href="expanded === undefined ? '#/' : undefined"
    :type="expanded === undefined ? undefined : 'button'"
    :aria-expanded="expanded"
    :title="expanded === undefined ? undefined : label"
    :aria-label="label"
    class="flex items-center leading-none font-bold"
    :class="
      place === 'topbar'
        ? 'hidden gap-7 text-[29px] tracking-[-2px] phone:flex'
        : 'w-fit shrink-0 gap-10 px-4 text-[43px] tracking-[-3px] compact:px-8 compact:text-[38px] rail:px-10 phone:hidden'
    "
    :data-testid="place === 'topbar' ? 'topbar-logo' : undefined"
    @click="expanded !== undefined && $emit('toggle')"
  >
    <span
      aria-hidden="true"
      class="relative inline-block shrink-0 rounded-full border-current after:absolute after:top-1/2 after:left-1/2 after:-translate-1/2 after:rounded-full after:border-current"
      :class="
        place === 'topbar'
          ? 'size-23 border-[1.5px] after:size-8 after:border-[1.5px]'
          : 'size-34 border-2 after:size-12 after:border-2 rail:size-30'
      "
    />
    <span :class="{ 'rail:hidden slim:invisible': place === 'sidebar' }">disc<span class="text-accent">.</span></span>
  </component>
</template>
