/**
 * A page's place in the collection for the top bar's breadcrumbs (owner,
 * 2026-09-30: they replace the pages' back links). A page without its own
 * shows the name of its section.
 */
import { onActivated, onBeforeUnmount, watchEffect } from 'vue'
import { useRoute } from 'vue-router'
import { clearCrumbs, setCrumbs, type Crumb } from '../stores/ui'

export function useCrumbs(items: () => Crumb[]): void {
  const route = useRoute()
  const owner = {}
  const update = () => setCrumbs(owner, route.path, items())
  watchEffect(update)
  // KeepAlive pauses this component's effects while another page is shown;
  // refresh the crumbs whenever the cached page is activated again.
  onActivated(update)
  onBeforeUnmount(() => clearCrumbs(owner))
}
