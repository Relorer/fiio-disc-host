<script setup lang="ts">
/**
 * Top bar (owner, 2026-09-30): breadcrumbs, the search palette's button and
 * settings; on phones the logo (on a section's own page), a search button
 * that opens the search page and the device button. The bar keeps the page's
 * column and gutters. The breadcrumbs replace the pages' back links: a page below a
 * section gives its place (views/crumbs.ts). Adding music went
 * to Card, the palette and the empty collection; refreshing to the palette and
 * the connection dialog; sound to the player; the language to Settings.
 * The sidebar toggle sits on the sidebar's edge (SidebarToggle).
 */
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BrandLogo from '../components/brand/BrandLogo.vue'
import { t } from '../i18n'
import { clapState, clapStats, hydrateClapIndex, isClapBusy } from '../stores/clap'
import { connection } from '../stores/connection'
import { openDialog, openPalette, pageCrumbs, toast, type Crumb } from '../stores/ui'
import { connectUSB, connectUsbWeb, fetchUSB, usbLastError, usbState, usbWebError, usbWebReady } from '../stores/usb'
import UiIcon from '../ui/UiIcon.vue'
import UiIconButton from '../ui/UiIconButton.vue'

const route = useRoute()
const router = useRouter()
void hydrateClapIndex()
const clapTitle = computed(() => {
  const s = clapStats.value
  if (clapState.status === 'loading-model') return `CLAP: ${clapState.modelProgress}%`
  if (clapState.status === 'indexing') return `CLAP: ${s.indexed}/${s.total}`
  if (s.indexed > 0) return `CLAP: ${s.indexed}/${s.total}`
  return 'CLAP'
})
const crumbs = computed<Crumb[]>(() => pageCrumbs(route.path) ?? [])
const parent = computed(() => crumbs.value.at(-2) ?? null)
/** ⌘ on Apple keyboards, Ctrl elsewhere. */
const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'

const usbVisible = computed(() => usbState.value !== 'off' && usbState.value !== 'setup')
const usbLabel = computed(() => {
  switch (usbState.value) {
    case 'ready':
    case 'error':
      return t('usb_pair')
    case 'pairing':
      return t('usb_pairing')
    case 'sending':
      return t('usb_sending')
    case 'connected':
      return t(usbWebReady.value ? 'usb_connected' : usbWebError.value ? 'usb_web_error' : 'usb_pairing')
    default:
      return t('usb_unsupported')
  }
})
const usbTitle = computed(() => {
  if (usbState.value === 'connected' && usbWebError.value) return t('usb_web_error')
  switch (usbState.value) {
    case 'ready':
      return t('usb_ready')
    case 'error':
      return usbLastError.value ? `${t('usb_error')} (${usbLastError.value})` : t('usb_error')
    case 'pairing':
      return t('usb_pairing')
    case 'sending':
      return t('usb_sending')
    case 'connected':
      return usbLabel.value
    default:
      return t('usb_unsupported')
  }
})
async function onUsbClick(): Promise<void> {
  if (usbState.value === 'ready' || usbState.value === 'error') {
    void connectUSB()
  } else if (usbState.value === 'connected') {
    if (usbWebError.value) {
      await connectUsbWeb()
      if (usbWebReady.value) toast('usb_connected')
      else toast('usb_web_error')
    } else if (!usbWebReady.value) {
      toast('usb_pairing')
    } else {
      try {
        const response = await fetchUSB('/api/shares')
        if (!response?.ok) throw Error()
        const status = (await response.json()) as { wifiOff?: boolean; wifiUp?: boolean }
        if (status.wifiOff === false) toast('usb_wifi_disabled')
        else if (status.wifiUp === true) toast('usb_wifi_on')
        else if (status.wifiUp === false) toast('usb_wifi_off')
        else toast('usb_connected')
      } catch {
        toast('usb_wifi_unknown', true)
      }
    }
  } else if (usbState.value === 'sending') {
    toast('usb_sending')
  } else if (usbState.value === 'pairing') {
    toast('usb_pairing')
  } else if (usbState.value === 'unsupported') {
    toast('usb_unsupported')
  }
}
</script>

<template>
  <header class="h-86 border-b border-line wide:h-94 phone:h-65">
    <!-- The page's own column and gutters, so the crumbs and the buttons line up with the content (owner, 2026-09-30). -->
    <div
      class="mx-auto flex h-full max-w-1680 items-center gap-18 px-44 wide:px-60 compact:gap-14 compact:px-26 rail:gap-10 phone:gap-4 phone:px-18 listening:gap-12 listening:px-30"
    >
      <!-- A section's own page has no trail: its heading names it. -->
      <nav v-if="crumbs.length > 1" :aria-label="t('breadcrumbs')" class="min-w-0 flex-1" data-testid="crumbs">
        <ol class="flex min-w-0 items-center gap-6 text-body phone:hidden">
          <li
            v-for="(crumb, index) in crumbs"
            :key="index"
            class="flex min-w-0 items-center gap-6"
            :class="index === crumbs.length - 1 ? 'shrink' : 'shrink-[4]'"
          >
            <UiIcon v-if="index" name="chevron" aria-hidden="true" class="size-14 shrink-0 -rotate-90 text-muted" />
            <RouterLink
              v-if="crumb.to && index < crumbs.length - 1"
              :to="crumb.to"
              class="truncate rounded-4 text-secondary underline-offset-3 hover:text-ink hover:underline"
              >{{ crumb.text }}</RouterLink
            >
            <span v-else aria-current="page" class="truncate font-semibold text-ink">{{ crumb.text }}</span>
          </li>
        </ol>
        <!-- Phones show only the step back. -->
        <RouterLink
          v-if="parent?.to"
          :to="parent.to"
          class="hidden max-w-full items-center gap-4 text-body text-secondary phone:inline-flex"
        >
          <UiIcon name="chevron" aria-hidden="true" class="size-16 shrink-0 rotate-90" />
          <span class="truncate">{{ parent.text }}</span>
        </RouterLink>
      </nav>
      <!-- Phones have no sidebar logo: a section's own page shows it here. -->
      <div v-else class="flex min-w-0 flex-1 items-center"><BrandLogo :label="t('disc_home')" place="topbar" /></div>
      <button
        type="button"
        data-testid="search-open"
        :aria-label="t('search')"
        :aria-keyshortcuts="'/ Meta+K Control+K'"
        class="flex w-240 items-center gap-10 rounded-full bg-soft px-14 py-9 text-footnote text-muted transition-colors duration-150 hover:bg-hover hover:text-ink compact:w-180 rail:w-auto phone:hidden"
        @click="openPalette"
      >
        <UiIcon name="search" class="size-16 shrink-0" />
        <span class="flex-1 text-left rail:hidden">{{ t('search') }}</span>
        <kbd class="rounded-4 border border-line px-5 py-1 font-[inherit] text-caption2 rail:hidden">{{
          shortcut
        }}</kbd>
      </button>
      <span class="hidden phone:contents">
        <UiIconButton icon="search" :label="t('search')" class="w-28" @click="$router.push({ name: 'search' })" />
        <UiIconButton
          v-if="!connection.mediaServer"
          icon="device"
          :label="t('disc_connection')"
          class="w-28"
          @click="openDialog('connection')"
        />
      </span>
      <button
        type="button"
        data-testid="clap-status"
        :aria-label="clapTitle"
        :title="clapTitle"
        class="relative flex size-36 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-hover phone:size-28"
        :class="
          isClapBusy
            ? 'text-accent'
            : clapStats.waveReady
              ? 'text-accent/85 hover:text-accent'
              : clapState.status === 'error'
                ? 'text-danger'
                : 'text-muted hover:text-ink'
        "
        @click="router.push('/clap')"
      >
        <UiIcon name="clap" class="size-18 shrink-0" :class="{ 'animate-pulse': isClapBusy }" />
        <span
          v-if="isClapBusy || clapStats.waveReady"
          aria-hidden="true"
          class="absolute top-6 right-6 size-6 rounded-full bg-accent phone:top-4 phone:right-4 phone:size-5"
        />
      </button>
      <button
        v-if="usbVisible"
        type="button"
        data-testid="usb-status"
        :aria-label="usbLabel"
        :title="usbTitle"
        class="relative flex size-36 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-hover phone:size-28"
        :class="
          usbWebReady
            ? 'text-accent'
            : usbState === 'error' || usbWebError
              ? 'text-danger'
              : 'text-muted hover:text-ink'
        "
        @click="onUsbClick"
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
          class="size-18 shrink-0"
          :class="{ 'animate-pulse': usbState === 'pairing' || usbState === 'sending' }"
        >
          <rect x="7" y="4" width="10" height="7.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="2" />
          <rect x="9.2" y="6.6" width="2" height="2.2" rx="0.3" fill="currentColor" />
          <rect x="12.8" y="6.6" width="2" height="2.2" rx="0.3" fill="currentColor" />
          <rect x="5.5" y="10.5" width="13" height="9.5" rx="2" fill="currentColor" />
        </svg>
      </button>
      <UiIconButton icon="settings" :label="t('settings')" class="phone:w-28" @click="$router.push('/settings')" />
    </div>
  </header>
</template>
