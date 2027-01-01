import { defineConfig, devices } from '@playwright/test'

// By default the browser tests run against the synthetic mock gateway serving
// the built dist/ (CI, no player); tests/e2e/fixtures.ts starts one on an
// ephemeral port per worker. Set E2E_BASE_URL to a real gateway (the
// emulator's forwarded port or a player on the LAN) that already serves a
// published release of this build; E2E_SERIAL enables the mutation tests there.
export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    trace: 'retain-on-failure',
    // No audio device: playback in the browser (and the analyser hearing it) runs on Chromium's own clock,
    // as on CI, instead of the machine's output device, which once stalled it with the time stuck at 0.06 s
    // (macOS, 2026-10-21).
    // Overlay scrollbars keep the viewport geometry the same on Linux headless as on macOS: the layout
    // tests measure live transitions against the full viewport width, which a classic 15px scrollbar
    // otherwise shrinks only on Linux.
    launchOptions: {
      args: ['--disable-audio-output', '--enable-features=ShowNonMacOverlayScrollbars,OverlayScrollbar'],
    },
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', use: { ...devices['Pixel 7'] } },
  ],
})
