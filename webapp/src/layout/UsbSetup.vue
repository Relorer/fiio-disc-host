<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { t } from '../i18n'
import { initUSB, usbState } from '../stores/usb'
const dismissed = ref(false)
onMounted(() => void initUSB())
</script>
<template>
  <section v-if="usbState === 'setup' && !dismissed" class="mb-18 rounded-14 bg-soft p-16 text-body" aria-live="polite">
    <strong>{{ t('usb_setup') }}</strong>
    <details class="mt-14" open>
      <summary class="cursor-pointer font-semibold">{{ t('usb_help') }}</summary>
      <p class="my-10">{{ t('usb_verify') }}</p>
      <a class="font-semibold text-accent underline" download="Disc-Host.cer" href="/api/usb/certificate.cer">{{
        t('usb_cert')
      }}</a>
      <p class="mt-10 text-muted">{{ t('usb_install') }}</p>
    </details>
    <button class="mt-12 text-muted" @click="dismissed = true">{{ t('usb_later') }}</button>
  </section>
</template>
