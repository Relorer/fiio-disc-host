<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { locale, t } from '../i18n'
import { downloadFromPlayer } from '../stores/download'
import { isUsbConnected } from '../stores/usb'
import UiPillButton from '../ui/UiPillButton.vue'
import FolderPickerDialog from './FolderPickerDialog.vue'

interface Config {
  folders: string[]
  dlna: number
  sftp: number
  pin: boolean
  wifiOff: boolean | null
}
const ru = computed(() => locale.value === 'ru')
const config = ref<Config>()
const busy = ref(false)
const message = ref('')
const picker = ref<number | null>(null)
const modes = ['HTTP / HTTPS · USB', 'DLNA', 'SMB2 · 445', 'SFTP']
const details = computed(() => [
  ru.value
    ? 'Веб-интерфейс и файлы по USB. Порты 80 или 8080, HTTPS 443.'
    : 'Web app and USB files. Ports 80 or 8080, HTTPS 443.',
  ru.value
    ? 'FiiO Disc Host · только чтение, без пароля. Обнаружение по SSDP, UDP 1900.'
    : 'FiiO Disc Host · read only, no password. SSDP discovery on UDP 1900.',
  ru.value ? 'Общий ресурс Music · чтение и запись.' : 'Music share · read and write.',
  ru.value
    ? 'Логин pin и пароль плеера обязательны. Если порт 22 занят, используется 2222.'
    : 'Requires login pin and the player password. Falls back from 22 to 2222 if busy.',
])
async function request(save = false) {
  busy.value = true
  message.value = ''
  try {
    const headers = new Headers()
    if (save && config.value) {
      config.value.folders.forEach((folder, i) => headers.set('X-Folder-' + String(i), encodeURIComponent(folder)))
      if (config.value.wifiOff != null) headers.set('X-USB-Wifi-Off', config.value.wifiOff ? '1' : '0')
      headers.set('X-Ports', [config.value.dlna, config.value.sftp].join(','))
    }
    const result = await fetch('/api/shares', { method: save ? 'PUT' : 'GET', headers, cache: 'no-store' })
    if (!result.ok) throw Error()
    config.value = (await result.json()) as Config
    if (save) message.value = ru.value ? 'Сохранено' : 'Saved'
  } catch {
    message.value = ru.value
      ? 'Проверьте связь с плеером, существование папок и номера портов.'
      : 'Check connection, folder paths and ports.'
  } finally {
    busy.value = false
  }
}
function select(path: string) {
  if (config.value && picker.value !== null) config.value.folders[picker.value] = path
  picker.value = null
}
onMounted(() => void request())
</script>

<template>
  <form class="grid max-w-720 gap-16" @submit.prevent="request(true)" @input="message = ''">
    <template v-if="config">
      <p class="text-footnote text-muted">
        {{
          ru
            ? 'Пути от корня карты. / открывает всю карту со всеми подпапками.'
            : 'Card-relative paths. / shares the entire card including subfolders.'
        }}
      </p>
      <div v-for="(mode, i) in modes" :key="mode" class="grid gap-10 rounded-12 border border-line bg-raised p-18">
        <strong class="text-body text-ink">{{ mode }}</strong>
        <button
          v-if="i === 0 && isUsbConnected()"
          type="button"
          class="text-left text-footnote text-accent underline"
          @click="downloadFromPlayer()"
        >
          {{ t('usb_cert') }}
        </button>
        <span class="text-footnote text-muted"
          >{{ details[i] }}
          <template v-if="i === 0 || i === 2">{{
            config.pin
              ? ru
                ? 'Логин pin и пароль с экрана плеера.'
                : 'Login pin and password shown on player.'
              : ru
                ? 'Гостевой доступ.'
                : 'Guest access.'
          }}</template></span
        >
        <label v-if="i === 0 && config.wifiOff != null" class="flex items-center gap-10 text-footnote text-ink">
          <input v-model="config.wifiOff" type="checkbox" class="accent-progress-fill" />
          {{
            ru
              ? 'Отключать Wi-Fi через 5 секунд после проверки связи по USB'
              : 'Switch Wi-Fi off 5 seconds after verifying the USB connection'
          }}
        </label>
        <div class="flex flex-wrap items-end gap-10">
          <label class="grid grow gap-4 text-caption text-muted"
            >{{ ru ? 'Папка на карте' : 'Card folder' }}
            <input
              v-model="config.folders[i]"
              required
              pattern="/.*"
              maxlength="255"
              class="min-w-0 rounded-8 border border-line bg-transparent p-10 text-body text-ink"
            />
          </label>
          <UiPillButton v-if="config.folders[0] === '/'" type="button" @click="picker = i">{{
            ru ? 'Выбрать' : 'Browse'
          }}</UiPillButton>
          <label v-if="i === 1 || i === 3" class="grid gap-4 text-caption text-muted"
            >{{ ru ? 'Порт' : 'Port' }}
            <input
              v-model.number="config[i === 1 ? 'dlna' : 'sftp']"
              required
              min="1"
              max="65535"
              type="number"
              class="w-96 rounded-8 border border-line bg-transparent p-10 text-body text-ink"
            />
          </label>
        </div>
      </div>
      <FolderPickerDialog
        :open="picker !== null"
        :initial-path="config.folders[picker ?? 0] || '/'"
        :title="modes[picker ?? 0] || ''"
        @close="picker = null"
        @select="select"
      />
      <UiPillButton type="submit" :disabled="busy">{{ ru ? 'Сохранить' : 'Save' }}</UiPillButton>
    </template>
    <p role="status" class="text-footnote text-muted">{{ message }}</p>
  </form>
</template>
