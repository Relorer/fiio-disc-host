import { createApp } from 'vue'
import App from './App.vue'
import { registerCardMode } from './cardmode/register'
import { followScriptLanguages } from './lib/scriptLanguages'
import { keepEarlyAddress, router } from './router'
import './styles/main.css'

keepEarlyAddress()
createApp(App).use(router).mount('#app')
// Japanese and Korean names get their language, dialogs included (docs/typography.md).
followScriptLanguages(document.body)
// Card mode: the service worker answers the gateway API from the TF card.
void registerCardMode()
