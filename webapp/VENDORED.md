# Vendored: snowsky-disc-player

Source: https://github.com/eudj1n/snowsky-disc-player @ commit
`b04da5743e63e77be62c3b24e1bc970b0dbb1616` (MIT licensed, see LICENSE).

The Disc Player web UI is vendored here as the web face of the Host app: the
firmware HTTP server serves `webapp/dist` at its root, and the classic file
browser lives under `/files`.

The upstream application code is kept as-is. The card-mode backend (library
scan, tags, cover/lyrics extraction, gateway API emulation) is a Service
Worker added on top (`src/cardmode/`), registered from `src/main.ts`; it
answers `/api/*` from the TF card so the player itself only acts as a media
server and the browser plays the audio.

## Local patches

- `src/main.ts` — calls `registerCardMode()` (from the added
  `src/cardmode/register.ts`) after the app mounts; the guard logs failures
  and never blocks or breaks the boot.
- `vite.config.ts` — builds the service worker as a second rollup input,
  emitted with the stable root filename `cardmode-sw.js` (the registration
  needs a name that survives rebuilds); all other assets keep their content
  hashes and `index.html` references stay relative as upstream.
- `src/cardmode/` — added, not upstream: `library.ts` (pure DataResult
  envelopes over the scanned table), `scan.ts` (manifest scan, Range-fetch
  tag parsing, IndexedDB cache), `sw.ts` (the module service worker) and
  `register.ts` (registration guard), next to the pre-existing `tags.ts`
  parser.
- Unit tests: `tests/unit/cardmode-library.test.ts`,
  `tests/unit/cardmode-scan.test.ts` (plus the existing
  `cardmode-tags.test.ts`).
