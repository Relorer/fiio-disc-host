# Debugging sidebar motion

The desktop sidebar changes the width of `#workspace` over 160 ms. A defect can appear only in the intermediate frames, even when both endpoint layouts are correct.

## Reproduce the transition

Run the app against the synthetic gateway. The browser test configuration starts the gateway and serves the production build.

```sh
npm run build
npm run e2e -- tests/e2e/layout.spec.ts tests/e2e/player.spec.ts --project=desktop -g 'reflows its controls and content|keeps gallery cards on a live layout|sidebar to its icon rail|slides the top bar'
```

For manual inspection, run `npm run dev:mock` and open the URL it prints. Navigate to the affected page and wait for its contents to load. Collapse and expand the sidebar from the Disc logo. Check the same item on both passes.

- Use the width where the issue was reported, plus a compact desktop width (950 px), a standard desktop width (1280 px), and a wide width (1920 px). Check widths on either side of any column breakpoint you observe.
- Try both themes. Check a populated page and, when relevant, a scrolled list, sticky heading, open listening panel, or active playback.
- Open the browser's Animations panel before clicking the toggle. Replay slowly and inspect the frame where the jump occurs. Use screenshots or the Performance panel's filmstrip for effects that are hard to see by scrubbing.
- Record the route, viewport, sidebar direction, affected element, and whether it briefly fades, changes position, or changes size.

## Identify what is moving

`src/stores/sidebar.ts` controls the transition. `src/styles/main.css` defines the layers. During the transition the browser may display a captured element instead of the corresponding live DOM element. Inspect the active `::view-transition-group(...)`, `::view-transition-old(...)`, and `::view-transition-new(...)` styles as well as the live layout.

| Symptom                                                           | What to measure                                                                                                                         | Typical fix                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Text or an icon fades or appears twice                            | At the same timestamp, check the old and new layers' opacity and position.                                                              | Animate one fully visible layer for a control group that moves as a unit. Snapshot transitions hide every old layer and show the live layer without a fade; only the sidebar's labels and icons cross-fade. The top bar actions and page blocks use this approach. |
| Items in a list or toolbar flicker as the page gets wider         | Check whether the content was captured as one large block. Measure live row positions and workspace width while the transition runs.    | Let the workspace reflow live where rows keep their order and the controls depend on the space available. My Wave and Tracks use this approach.                                                                                                                    |
| Square covers suddenly get smaller while the workspace gets wider | Compare `grid-template-columns` and the cover's bounding box in consecutive frames. An auto-fill grid can add a column partway through. | Keep one column count for both sidebar states when the covers should resize continuously. Library grids derive that count from the width available with the sidebar expanded, then distribute the current width across those columns.                              |
| A card jumps between rows and changing rows is intentional        | Compare the card's x and y coordinates before, during, and after the toggle.                                                            | Animate the visible card positions independently. Preserve the responsive layout and check that the card stays visible while it moves.                                                                                                                             |

Use the smallest change that addresses the measured effect. If a fix changes the desktop column behavior, keep it responsive to window width and account for the listening panel, gutters, maximum content width, and phone layout. Preserve reduced-motion handling and the existing behavior when View Transitions are unavailable.

## Write the regression

In Playwright, wait for the real content, then wrap `document.startViewTransition` to retain the returned transition. Click the real sidebar control and await `transition.ready`. Use `getAnimations()` to find the relevant transition group or the workspace's `margin-left` transition. Set its `currentTime` to measure intermediate frames deterministically. Restore the original method in `finally` and wait for `transition.finished` before the next toggle.

- For a position fix, compare the intermediate x or y coordinate with both endpoints. For an icon that should remain fixed, compare all three coordinates for equality.
- For a fade fix, check that only the intended layer is visible at full opacity at the relevant times.
- For the Playlist cover regression, sample the start, 40 ms, 80 ms, 120 ms, and the end. Assert the same column count throughout, square covers, and widths that increase on collapse and decrease on expansion. Choose a viewport where the old grid actually changed its column count.
- Exercise both directions. Check the relevant phone tests and verify reduced motion separately when modifying the shared transition. Where the product has two data modes, check Host and stock fixtures when the page differs between them.
- Run the smallest test that demonstrates the fix, then the surrounding layout suite and the build. Record failures in the wider checks separately from the result of the animation regression.

The current browser regressions live in [layout.spec.ts](../tests/e2e/layout.spec.ts) and [player.spec.ts](../tests/e2e/player.spec.ts).

## OpenCode audit

The follow-up audit of the shared grid fix ran 177 Chromium samples against the synthetic gateway. The matrix covered desktop widths of 810, 950, 1280, and 1600 px, both themes, and both sidebar directions across the sampled routes. It recorded zero errors, timeouts, or live-layout anomalies.

| Coverage            | Routes and states                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live reflow         | My Wave, Tracks and the Favorites redirect, Playlists, Albums, Artists, Genres, and populated Search                                                               |
| Snapshot transition | Home, CLAP, YouTube, Movies, Series, Photos, Disliked, Whiteboard, Card and its file, trash, and state tabs, Transfers and its tabs, Stats, Settings, and Podcasts |
| Detail and scroll   | Album, artist, genre, stock playlist, and automatic list routes. The scrolled album, artist, genre, and playlist checks reached their pinned headings.             |
| Host shell          | 34 samples with the synthetic health response reporting Host mode                                                                                                  |

Keep the detail routes on the snapshot transition while the pinned heading in `DetailHeading.vue` uses a fixed left offset from `--sidebar`. In live mode the offset moves to its endpoint before the workspace margin completes its animation.

The synthetic gateway supplied empty or placeholder content for Host media libraries, `/mix/1`, and `/playlists/1`. The audit checked their page shells. Populated content on those routes requires fixtures that supply the corresponding media or playlist data.

The 2026-12-31 verification rechecked working-tree frames against HEAD `0260955`. On the synthetic gateway, a populated Host fixture supplied Series cards, a Photos timeline with thumbnails and tabs, and Podcasts with a subscribed show, search, add and latest downloads. HEAD showed double text, labels and cards in the 80 ms and 120 ms frames because old and new snapshots both drew the same content. The current rules hide every old layer, show the live layer at full opacity without a fade, and preserve only the sidebar's label/icon cross-fade and width mapping. A 184-case matrix over every route listed above at 950 and 1280 px, both themes and both directions, plus breakpoint checks at 1100/1101 px, recorded no old-layer visibility, opacity, animation or cleanup failures. `tests/e2e/layout.spec.ts` now checks each route at both widths across all four theme/direction combinations at 0/40/80/120/160 ms, the breakpoint, reduced motion and the fallback when View Transitions are unavailable. The live-reflow pages, top bar, player bar, snow canvas and detail-route pinned headings keep their existing behavior.
