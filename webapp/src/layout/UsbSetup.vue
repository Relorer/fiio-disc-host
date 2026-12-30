<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { t } from '../i18n'
import { downloadFromPlayer } from '../stores/download'
import {
  connectUsbWeb,
  initUSB,
  usbConnectError,
  usbLastError,
  usbState,
  usbWebError,
  usbWebReady,
} from '../stores/usb'

const certificateHost = location.hostname
const dismissed = ref(false)
const dismissedError = ref(false)

function retryOnReturn() {
  if (isCertError.value && !dismissedError.value) void connectUsbWeb()
}
onMounted(() => {
  void initUSB()
  window.addEventListener('focus', retryOnReturn)
})
onUnmounted(() => window.removeEventListener('focus', retryOnReturn))

watch([usbConnectError, usbWebError], ([connErr, webErr]) => {
  if (connErr || webErr) dismissedError.value = false
})

const showSetup = computed(() => usbState.value === 'setup' && !dismissed.value)
const isConnected = computed(() => usbState.value === 'connected' || usbState.value === 'sending')
const isCertError = computed(() => usbWebError.value && /ssl|certificate/i.test(usbLastError.value))
const showErrorBanner = computed(
  () =>
    !usbWebReady.value && !dismissedError.value && (isCertError.value || (!isConnected.value && usbConnectError.value)),
)
const visible = computed(() => showSetup.value || showErrorBanner.value)

function dismiss(): void {
  if (showSetup.value) dismissed.value = true
  else dismissedError.value = true
}
</script>
<template>
  <section
    v-if="visible"
    class="mb-18 rounded-14 bg-soft p-16 text-body"
    :role="showErrorBanner && !showSetup ? 'alert' : undefined"
    aria-live="polite"
  >
    <strong>{{ showSetup ? t('usb_setup') : isConnected ? t('usb_files_only') : t('usb_connect_failed') }}</strong>
    <p v-if="isCertError" class="mt-8 mb-0 text-muted">{{ t('usb_tls_error') }}</p>
    <p v-else-if="!showSetup && usbLastError" class="mt-8 mb-0 font-mono text-caption text-muted">{{ usbLastError }}</p>
    <details class="mt-14" open>
      <summary class="cursor-pointer font-semibold">{{ t('usb_help') }}</summary>
      <p class="my-10">{{ t('usb_verify', { host: certificateHost }) }}</p>
      <a
        class="font-semibold text-accent underline"
        download="Disc-Host.cer"
        href="/api/usb/certificate.cer"
        @click.prevent="downloadFromPlayer()"
        >{{ t('usb_cert') }}</a
      >
      <p class="mt-10 text-muted">{{ t('usb_install', { host: certificateHost }) }}</p>
    </details>
    <button v-if="isConnected" type="button" class="mt-12 mr-16 text-accent" @click="connectUsbWeb()">
      {{ t('usb_retry_web') }}
    </button>
    <button type="button" class="mt-12 text-muted" @click="dismiss">{{ t('usb_later') }}</button>
  </section>
</template>
