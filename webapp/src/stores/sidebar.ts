/**
 * The sidebar as a full column or an icon rail (owner, round 14): a browser
 * preference for wide windows, chosen with the sidebar logo. Windows of 800px and
 * less always show the rail and phones the bottom navigation, whatever the
 * choice. public/theme.js applies the saved choice before the stylesheet
 * paints, so a reload does not jump.
 */
import { computed, nextTick, ref, watchEffect } from 'vue'
import { onPreferencesSynced, readPreference, writePreference } from '../lib/storage'

export const SIDEBAR_KEY = 'disc-player.sidebar'

export const sidebarRail = ref(readPreference(SIDEBAR_KEY) === 'rail')

const narrow = typeof matchMedia === 'function' ? matchMedia('(max-width: 800px)') : null
export const narrowWindow = ref(narrow?.matches ?? false)
narrow?.addEventListener('change', (event) => (narrowWindow.value = event.matches))
/** The sidebar shows icons only (its links then carry their names as tooltips). */
export const railShown = computed(() => sidebarRail.value || narrowWindow.value)

watchEffect(() => {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (sidebarRail.value) root.dataset.sidebar = 'rail'
  else delete root.dataset.sidebar
})

function updateSidebar(): void {
  sidebarRail.value = !sidebarRail.value
  writePreference(SIDEBAR_KEY, sidebarRail.value ? 'rail' : null)
}

export function toggleSidebar(): void {
  if (
    typeof document === 'undefined' ||
    !document.startViewTransition ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    updateSidebar()
    return
  }

  const root = document.documentElement
  if (root.classList.contains('sidebar-transition')) return

  root.classList.add('sidebar-transition')
  const transition = document.startViewTransition(async () => {
    updateSidebar()
    await nextTick()
  })
  // The browser may skip the snapshots when the viewport changes.
  void transition.ready.catch(() => {})
  const cleanup = () => root.classList.remove('sidebar-transition')
  void transition.finished.then(cleanup, cleanup)
}

onPreferencesSynced(() => {
  sidebarRail.value = readPreference(SIDEBAR_KEY) === 'rail'
})
