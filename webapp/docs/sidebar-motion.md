# Debugging sidebar motion

The desktop sidebar changes the width of `#workspace` over 160 ms. A defect can appear only in the intermediate frames, even when both endpoint layouts are correct.

## Reproduce the transition

Run the app against the synthetic gateway. The browser test configuration starts the gateway and serves the production build.

```sh
npm run build
npm run e2e -- tests/e2e/layout.spec.ts tests/e2e/player.spec.ts --project=desktop -g 'keeps its live layout continuous|reflows its controls|keeps gallery cards|Home stays continuous|Photos keeps row|real-time playback|detail routes keep'
```

For manual inspection, run `npm run dev:mock` and open the URL it prints. Navigate to the affected page and wait for its contents to load (including images and podcast/album fixtures). Collapse and expand the sidebar from the Disc logo. Check the same item on both passes.

- Use 950 px and 1280 px in both themes, plus 1100/1101 px around the compact breakpoint, 810 px for the media toolbar, 850/851 px for the Home layout switch, 1119/1120 px for the generated-mix card ratio, and optionally 1920 px for the maximum content width.
- Check a populated page and, when relevant, a scrolled list, sticky heading, open listening panel, or active playback.
- Open the browser's Animations panel before clicking the toggle. Replay slowly and inspect 0, 40, 80, 120 and 160 ms and the frame after cleanup. Use screenshots or the Performance panel's filmstrip for effects that are hard to see by scrubbing.
- Record the route, viewport, sidebar direction, affected element, and whether it briefly fades, changes position, or changes size.

## Identify what is moving

`src/stores/sidebar.ts` controls the transition. `src/layout/AppSidebar.vue` selects the live layout and `src/styles/main.css` defines the layers. During the transition the browser may display a captured element instead of the corresponding live DOM element. Inspect the active `::view-transition-group(...)`, `::view-transition-old(...)`, and `::view-transition-new(...)` styles as well as the live layout.

| Symptom                                                              | What to measure                                                                                                                             | Typical fix                                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text or an icon fades or appears twice                               | At the same timestamp, check the old and new layers' opacity and position.                                                                  | Only the sidebar keeps an old snapshot for its label/icon cross-fade; keep its group clipped to the animated width so it never paints over the workspace. Page layers hide the old snapshot and run live.                             |
| Text stretches or rows move at once as the page widens               | Check whether the live DOM reflowed or a captured snapshot scaled. Compare text transform/font size and element positions in the live page. | Run the page on the live workspace (`margin-left` transition): text stays crisp and reflows at every frame. Snapshot scaling is reserved for routes with a pinned `DetailHeading`.                                                    |
| Items in a list or toolbar flicker or wrap to another line mid-slide | Measure live row membership, grid columns and element rects while the transition runs.                                                      | Keep one wrap/column decision for both sidebar states: `.ui-tabs`, `.ui-toolbar`, `library-tiles`, Photos timeline, Board, Transfers and torrent rows use the width available with the sidebar expanded.                              |
| A card or row still jumps at a responsive breakpoint                 | Check container/media queries and the content width when the sidebar moves.                                                                 | Make the Home banner grid and backdrop fluid and switch their mobile/desktop modes at a viewport threshold instead of a container threshold; use a viewport threshold for `MixCard`'s aspect ratio too.                               |
| Square covers suddenly get smaller while the workspace gets wider    | Compare `grid-template-columns` and the cover's bounding box in consecutive frames. An auto-fill grid can add a column partway through.     | Keep one column count for both sidebar states when the covers should resize continuously. Library grids derive that count from the width available with the sidebar expanded, then distribute the current width across those columns. |
| Photos changes row membership as the sidebar moves                   | Compare each day's photo row indexes before, during and after the toggle.                                                                   | Keep the justified rows at the expanded layout width in both sidebar states; the month sections and scrubber stay responsive to the window.                                                                                           |
| The page ends with a final nudge when the transition classes leave   | Compare the last transition frame with the first frame after cleanup.                                                                       | Wait for the live `margin-left` CSS transition before removing the transition classes; the workspace and sidebar clip share the same 160 ms curve.                                                                                    |

Use the smallest change that addresses the measured effect. If a fix changes the desktop column behavior, keep it responsive to window width and account for the listening panel, gutters, maximum content width, and phone layout. Preserve reduced-motion handling and the existing behavior when View Transitions are unavailable. The sidebar keeps its own label/icon cross-fade.

## Write the regression

In Playwright, wait for the real content and loaded images, then wrap `document.startViewTransition` to retain the returned transition. Click the real sidebar control and await `transition.ready`. Use `getAnimations()` to find the view-transition layers and the workspace's `margin-left` transition. Pause them and set `currentTime` to sample 0, 40, 80, 120 and 160 ms deterministically, then finish and wait for cleanup before measuring the endpoint. Restore the original method in `finally` and wait for `transition.finished` before the next toggle.

- For a live page compare concrete elements, not only pseudo opacity: rects must be visible at every frame, stay between the endpoints, move monotonically without jumps, keep text at unit scale and keep the same row/column membership for wrapping containers. Compare the final cleanup frame with the post-transition layout and check that no captured blocks were used.
- For the sidebar snapshot check that old and new `sidebar` layers cross-fade to a sum of one opacity, the group width equals the workspace left edge, the image pair clips overflow, and the old page layers are hidden.
- For Photos, use synthetic photos on the same days so rows actually wrap; check all groups at 950 px (3+3 rows versus the 4+2 rows of the unlocked width), a scrolled sticky month heading, the 810 px toolbar, and the Albums tab.
- Check both directions, both themes, 950/1280 px, 1100/1101 px, thresholds around 850/851 and 1119/1120 px, and selectively 1920 px. Run Home with a synthetic Host subscription and tagged audio fixtures so both My podcasts and All albums are populated and their actions stay right-aligned.
- Exercise the remaining snapshot routes (CLAP, YouTube, Disliked) and detail routes with a pinned heading beyond scrolling; verify reduced motion, the no-View-Transitions fallback, the real-time rAF path, the top bar, player, snow and phone tests.
- Run the smallest test that demonstrates the fix, then the surrounding layout suite and the build. Record failures in the wider checks separately from the result of the animation regression.

The current browser regressions live in [layout.spec.ts](../tests/e2e/layout.spec.ts) and [player.spec.ts](../tests/e2e/player.spec.ts).

## 2026-12-31 live motion pass

The earlier opacity audit showed that hiding old snapshot layers stops double text but does not prove smooth geometry. Replaying the synthetic Host pages showed the remaining cause: captured page blocks were still scaled from the old to the new width (stretching text and changing row heights), and the fixed-width sidebar snapshot painted over the workspace while it slid underneath.

The working tree now uses the live workspace transition for Home, Movies, Series, Podcasts, Photos, Transfers and its tabs, Stats, Board, Settings and all Card tabs, in addition to My Wave, Tracks, Playlists, Albums, Artists, Genres and Search. The workspace margin, text, buttons, cards and images move continuously over 160 ms; the sidebar still cross-fades its labels and icons but its snapshot group is clipped to the same animated width. Cleanup waits for the CSS margin transition so the final classes do not snap the page.

Layouts that depend on wrapping or container queries keep one decision in both sidebar states: shared tabs and toolbars use the expanded content width as a maximum; the Photos timeline, Board and Transfers keep their expanded layout width too. Home's banner uses fluid sizes with viewport breakpoints, and generated-mix cards use a viewport aspect-ratio breakpoint. The pinned `DetailHeading` routes stay on the snapshot transition; the old layers stay hidden, the new layer stays fully visible and the compact heading remains aligned after scrolling.

Verified on the synthetic gateway in Chromium at 950 and 1280 px in both themes and both directions for every listed route, with concrete element measurements at before, 0/40/80/120/160 ms and cleanup: no missing elements, scaling or transforms, opacity changes, row/column changes, non-monotonic jumps or cleanup nudges. The 1100/1101 px media/Home/Series/Podcasts/Photos checks, the 810 px Photos toolbar, the 850/851 and 1119/1120 px Home thresholds, the 1920 px Home and top-bar pass, real-time rAF playback for Home and Photos, the three remaining snapshot routes, the scrolled detail pinned heading, reduced motion, no-View-Transitions fallback and phone browser tests passed.

The focused runs in this working tree passed `layout.spec.ts` on both projects (71 passed, 51 project-skipped tests), the phone `player.spec.ts` run (89 passed, 16 skipped), and the desktop player sidebar checks (100 passed before the later stale-test fixes; the remaining tail tests passed separately). Real-time playback at 950 px for Home and Tracks recorded 12–13 animation frames at 60 Hz (worst gap 33 ms) and a 0 px cleanup jump. `npm run check` passed. A full `npm run e2e` run on this machine passed 277 tests; its remaining failures were outside the sidebar motion suite: this machine's ffmpeg is missing `libx265` for the board video fixture, the concurrent Host file-manager tests and stock card-files checks were in flux, and the pre-existing listening-panel/karaoke sequence checks are order-dependent. Local before/after frames were captured outside the repository for comparison and are not committed.
