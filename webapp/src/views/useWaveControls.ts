import { computed, onActivated, onDeactivated, ref, watch } from 'vue'
import { browserIsWave, browserPlayback, toggleBrowser } from '../stores/browser'
import { coverFor } from '../stores/enrichment'
import { browserNow } from '../stores/output'
import { prepareWave, startWave, upcomingTracks } from '../stores/wavePlayback'

/** Home and My Wave show the same track, including before the first play. */
export function useWaveControls() {
  const visible = ref(true)
  onActivated(() => {
    visible.value = true
  })
  onDeactivated(() => {
    visible.value = false
  })

  const waveActive = computed(() => !!browserNow.value && browserIsWave())
  const wavePlaying = computed(() => waveActive.value && browserPlayback.playing)
  const waveTrack = computed(() => (waveActive.value ? browserNow.value : upcomingTracks.value[0]))
  const waveCover = computed(() => (waveTrack.value ? coverFor(waveTrack.value) : null))
  // Starting the Wave consumes its preview. Rebuild it when another mix takes over.
  watch(
    [visible, waveActive],
    ([shown, active]) => {
      if (shown && !active) prepareWave()
    },
    { immediate: true },
  )
  function toggleWave() {
    if (waveActive.value) toggleBrowser()
    else startWave()
  }
  return { visible, waveActive, wavePlaying, waveTrack, waveCover, toggleWave }
}
