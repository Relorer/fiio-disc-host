<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { t } from '../i18n'
import UiPillButton from '../ui/UiPillButton.vue'
import { idleTimers, validTimers, type IdleTimers } from '../stores/power'
const timers = ref<IdleTimers>()
const busy = ref(false)
const status = ref<'idle_saved' | 'idle_failed'>()
async function load(save?: IdleTimers) {
  busy.value = true
  status.value = undefined
  try {
    timers.value = await idleTimers(save)
    if (save) status.value = 'idle_saved'
  } catch {
    status.value = 'idle_failed'
  } finally {
    busy.value = false
  }
}
onMounted(() => void load())
</script>
<template>
  <form
    v-if="timers"
    class="grid max-w-720 gap-16 rounded-12 border border-line bg-raised p-20"
    @submit.prevent="load(timers)"
    @input="status = undefined"
  >
    <label
      v-for="key in ['wifi', 'off'] as const"
      :key="key"
      class="flex flex-wrap items-center justify-between gap-10"
    >
      {{ t(key === 'wifi' ? 'idle_wifi' : 'idle_off') }}
      <input
        v-model.number="timers[key]"
        required
        type="number"
        min="0"
        max="1440"
        step="1"
        :disabled="busy"
        class="w-116 rounded-10 border border-line bg-raised p-10 text-ink"
      />
    </label>
    <p class="text-footnote text-secondary">{{ t('idle_hint') }}</p>
    <p v-if="!validTimers(timers)" role="alert">{{ t('idle_order') }}</p>
    <div>
      <UiPillButton type="submit" :disabled="busy || !validTimers(timers)">{{ t('idle_save') }}</UiPillButton>
    </div>
  </form>
  <p v-if="status" role="status">{{ t(status) }}</p>
</template>
