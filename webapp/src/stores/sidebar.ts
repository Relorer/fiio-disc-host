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

export function toggleSidebar(liveWorkspace: boolean): void {
  if (
    typeof document === 'undefined' ||
    typeof document.startViewTransition !== 'function' ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    updateSidebar()
    return
  }

  const root = document.documentElement
  if (root.classList.contains('sidebar-transition')) return

  // Grid pages interpolate the movement of blocks between rows. My Wave's table
  // can instead reflow in place as its workspace resizes.
  const blocks = liveWorkspace
    ? []
    : Array.from(
        document.querySelectorAll<HTMLElement>(
          '#main > :not(.animate-content-in), #main > .animate-content-in > *, #main section, #main .grid > article, #main .library-tiles > *',
        ),
      ).filter((block) => {
        const { top, bottom, width, height } = block.getBoundingClientRect()
        return width > 0 && height > 0 && bottom > 0 && top < window.innerHeight
      })
  blocks.forEach((block, index) => {
    block.style.setProperty('--sidebar-block-name', `sidebar-content-${index}`)
    block.classList.add('sidebar-transition-block')
  })
  root.classList.add('sidebar-transition')
  root.classList.toggle('sidebar-live-workspace', liveWorkspace)
  const transition = document.startViewTransition(async () => {
    updateSidebar()
    await nextTick()
  })
  // The browser may skip the snapshots when the viewport changes.
  void transition.ready.catch(() => {})
  const cleanup = () => {
    root.classList.remove('sidebar-transition', 'sidebar-live-workspace')
    for (const block of blocks) {
      block.style.removeProperty('--sidebar-block-name')
      block.classList.remove('sidebar-transition-block')
    }
  }
  void transition.finished.then(cleanup, cleanup)
}

onPreferencesSynced(() => {
  sidebarRail.value = readPreference(SIDEBAR_KEY) === 'rail'
})
