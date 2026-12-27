import { createApp } from 'vue'
import App from './App.vue'
import { registerCardMode } from './cardmode/register'
import { followScriptLanguages } from './lib/scriptLanguages'
import { keepEarlyAddress, MEDIA_SERVER_ROUTES, router } from './router'
import { cardTransport } from './gateway/address'
import { resumeUSB } from './stores/usb'
import './styles/main.css'

keepEarlyAddress()
// The Host is a pure media server: its card has no file manager, trash or
// enrichment state, and it keeps no favorites, playlists or history. Those
// views stay out of its navigation and redirect when opened by hash.
router.beforeEach((to) => {
  if (!cardTransport()) return true
  if (to.name === 'cardTrash' || to.name === 'cardState') return '/card'
  if (typeof to.name === 'string' && MEDIA_SERVER_ROUTES.includes(to.name)) return '/'
  return true
})
// Card mode must be installed before App's boot probes /api/health: the page
// itself answers the gateway API from the TF card (no Service Worker, which
// plain HTTP on the LAN cannot register).
void registerCardMode()
  .then(resumeUSB)
  .finally(() => {
    createApp(App).use(router).mount('#app')
    // Japanese and Korean names get their language, dialogs included (docs/typography.md).
    followScriptLanguages(document.body)
  })
