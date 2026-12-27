<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { t } from '../i18n'
import { initUSB, usbConnectError, usbLastError, usbState, usbWebError } from '../stores/usb'

const dismissed = ref(false)
const dismissedError = ref(false)

onMounted(() => void initUSB())

watch([usbConnectError, usbWebError], ([connErr, webErr]) => {
  if (connErr || webErr) dismissedError.value = false
})

const showErrorBanner = computed(() => (usbConnectError.value || usbWebError.value) && !dismissedError.value)
const setupGuideUrl = computed(() =>
  typeof location !== 'undefined' ? `http://${location.hostname}/?setup=cert` : 'http://fiio-host.local/?setup=cert',
)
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

  <section
    v-else-if="showErrorBanner"
    class="mb-18 rounded-14 border border-danger/30 bg-danger/10 p-16 text-body"
    role="alert"
    aria-live="polite"
  >
    <div class="flex flex-wrap items-start justify-between gap-10">
      <div class="min-w-0 flex-1">
        <strong class="text-danger">{{ t('usb_connect_failed') }}</strong>
        <p class="mt-6 mb-0 text-secondary">{{ t('usb_connect_help') }}</p>
        <p v-if="usbLastError" class="mt-6 mb-0 font-mono text-caption text-muted">{{ usbLastError }}</p>
        <div class="mt-10 flex flex-wrap items-center gap-14">
          <a class="font-semibold text-accent underline" :href="setupGuideUrl">{{ t('usb_open_guide') }}</a>
          <a class="font-semibold text-accent underline" download="Disc-Host.cer" href="/api/usb/certificate.cer">{{
            t('usb_cert')
          }}</a>
        </div>
      </div>
      <button type="button" class="text-footnote text-muted hover:text-ink" @click="dismissedError = true">
        {{ t('usb_later') }}
      </button>
    </div>
  </section>
</template>
