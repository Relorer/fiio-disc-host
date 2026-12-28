<script setup lang="ts">
/** Home has one responsive shelf. Detail pages keep every card visible. */
withDefaults(defineProps<{ home?: boolean }>(), { home: false })
</script>

<template>
  <div
    class="grid gap-x-20 gap-y-24 wide:gap-26 compact:gap-x-14 compact:gap-y-20 rail:grid-cols-3 phone:grid-cols-2 phone:gap-x-15 phone:gap-y-22 listening:grid-cols-[repeat(auto-fill,minmax(max(145px,calc((100%_-_80px)/4)),1fr))]"
    :class="{
      'grid-cols-5 compact:grid-cols-4 rail:grid-cols-3 phone:grid-cols-2 phone:[&>*:nth-child(n+3)]:hidden rail:[&>*:nth-child(n+4)]:hidden compact:[&>*:nth-child(n+5)]:hidden':
        home,
      'grid-cols-4 rail:grid-cols-3 phone:grid-cols-2': !home,
    }"
  >
    <slot />
  </div>
</template>
