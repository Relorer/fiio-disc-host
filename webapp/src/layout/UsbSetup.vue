<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { t } from '../i18n'
import { initUSB, connectUSB, usbState } from '../stores/usb'
const dismissed = ref(false)
onMounted(() => void initUSB())
</script>
<template>
  <section v-if="usbState !== 'off' && !dismissed" class="mb-18 rounded-14 bg-soft p-16 text-body" aria-live="polite">
    <template v-if="usbState === 'setup'">
      <strong>{{ t('usb_setup') }}</strong>
      <p class="my-10 text-muted">{{ t('usb_verify') }}</p>
      <p class="mb-14">{{ t('usb_install') }}</p>
      <div class="flex flex-wrap items-center gap-16">
        <a class="font-semibold text-accent underline" download="Disc-Host.cer" href="/api/usb/certificate.cer">{{
          t('usb_cert')
        }}</a>
        <a class="font-semibold underline" href="https://fiio-host.local/">{{ t('usb_open') }}</a>
        <button class="text-muted" @click="dismissed = true">{{ t('usb_later') }}</button>
      </div>
    </template>
    <template v-else-if="usbState === 'ready' || usbState === 'error'">
      <span>{{ usbState === 'error' ? t('usb_error') : t('usb_ready') }}</span>
      <button class="ml-12 font-semibold text-accent underline" @click="connectUSB">{{ t('usb_pair') }}</button>
    </template>
    <span v-else>{{
      usbState === 'unsupported'
        ? t('usb_unsupported')
        : usbState === 'pairing'
          ? t('usb_pairing')
          : usbState === 'sending'
            ? t('usb_sending')
            : t('usb_connected')
    }}</span>
  </section>
</template>
