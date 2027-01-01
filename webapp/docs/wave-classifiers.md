# Wave classifiers: model package, signals and CSP check (2027-01-02)

Stage 2 of issue #22 adds the classifier registry and the real model
adapters. Nothing in the Wave screens is wired to these signals yet; the
settings/migration stage is in `domain/wavePreferences.ts`, and later stages
store and index the compact results on the player.

## Pinned adapters

Checked against the real Hugging Face files on 2027-01-01 with
`@huggingface/transformers@3.5.2` and `onnxruntime-web@1.22.0-dev`. The full
metadata, byte sizes and SHA-256 hashes live in
`scripts/wave-models.manifest.json`; the runtime registry is
`src/domain/waveClassifiers.ts` and the lazy loader is `src/lib/waveModels.ts`.

| Adapter        | Repository / revision                                                                 | File                               | Bytes       | Processor                                                        | Labels | License                                                                        |
| -------------- | ------------------------------------------------------------------------------------- | ---------------------------------- | ----------- | ---------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| `ast-audioset` | `Xenova/ast-finetuned-audioset-10-10-0.4593@249a1fbf0286b40e7f1ed687a8ae396997bf7dc6` | `onnx/model_quantized.onnx` (`q8`) | 90 807 386  | ASTFeatureExtractor, 16 kHz, 1024 frames (10.24 s), 128 mel bins | 527    | BSD-3-Clause (base `MIT/ast-finetuned-audioset-10-10-0.4593@f826b80d`, source) |
| `mms-lid`      | `Xenova/mms-lid-126@0a867d6b271b76c068b2ce43f7ecebb76c58205d`                         | `onnx/model_quantized.onnx` (`q8`) | 973 919 443 | Wav2Vec2FeatureExtractor, 16 kHz, attention mask                 | 126    | CC-BY-NC-4.0 (base `facebook/mms-lid-126@53da6e31`)                            |

Notes from inspecting the repositories rather than assuming:

- Neither repo has a smaller q8 name: `model_quantized.onnx` is the q8
  export; `q4f16` is 572 MB and `fp16` is 1.93 GB for MMS. There is no
  working pipeline shortcut here: the adapters call `AutoProcessor` and
  `AutoModelForAudioClassification` directly. AST is multi-label (independent
  sigmoid over all 527 logits), MMS is single-label (softmax over 126
  languages). Models and processors are loaded from `local_files_only` local
  files; `allowRemoteModels = false`.
- AST `id2label` maps the real AudioSet labels used by the signal builder
  (for example `137 Music`, `276 Happy music`, `278 Sad music`, `279 Tender
music`, `280 Exciting music`, `271 Lullaby`, `274 Dance music`, `500
Silence`, `27 Singing`, `28 Choir`, `254 Vocal music`, `0 Speech`). MMS
  `id2label` maps `26 rus`, `2 eng`, etc.; the loader validates every label
  and the count after load.
- **MMS-LID-126 cannot be published as-is**: its base model is CC-BY-NC-4.0
  (not in the permissive allowlist) and its q8 file is 974 MB, over the
  100 MB same-origin file limit and the 32 MiB card bundle limit (a browser
  run downloaded 1.04 GB and took about two minutes per three-window track).
  `scripts/prepare-wave-models.mjs` refuses it before any download or
  output write; Allan must decide on a permitted smaller language model
  before this adapter is shipped. AST is shippable (86.6 MiB).

Currently the browser adapter code and the pure MMS softmax/agreement logic
are implemented and unit-tested with fixed logits; package publishing
prepares AST only. No workaround or license override is hidden in the
pipeline.

## Package layout and serving

`npm run prepare:wave-models -- --out <dir> [--models ast-audioset]`:

1. verifies the manifest paths, the allowed license list, the base model
   license via the Hugging Face API, pinned revisions, and that local
   `@huggingface/transformers` is 3.5.2 with the exact runtime file hashes;
2. copies `dist/transformers.min.js`, `ort-wasm-simd-threaded.jsep.mjs`,
   `ort-wasm-simd-threaded.jsep.wasm` and the Apache-2.0 license from
   `node_modules`;
3. downloads the pinned weights/metadata with `redirect: follow`, verifies
   byte size and SHA-256 of every file, and writes a deterministic
   `manifest.json` plus `licenses/NOTICE.txt` into a staging directory that
   is swapped in atomically.

The package root is `models/wave-classifiers/v1/` and is loaded relatively to
`document.baseURI`, so it works at `/`, at `/apps/Disc%20Player/` and under a
GitHub Pages project path. The `webapp/.github/workflows/pages.yml` publish
step and the release branch of the root `build.yml` prepare it at publish
time; ordinary `npm run check` and pull-request CI never download weights.

The Host HTTP server serves `/models/wave-classifiers/v1/...` from
`<root>/apps/fiio-disc-host/models` (`MODELS_ROOT` in `app/src/app.h`),
outside `web/`, read-only, with `application/wasm`/`application/json` MIME
types, Range support and immutable caching. Keeping it outside `web/` means
an in-app `web.tar` update (which wipes `web/` and rejects files over 4 MiB)
does not erase the model package. `app/Makefile` copies a prepared package
into the Host package when `WAVE_MODELS_DIR` is set; `build_v273.sh` picks up
`webapp/work/wave-models/wave-classifiers/v1` when present.

`release/origins.json` is unchanged. jsDelivr there is only `connect-src`,
not `script-src`, and a Hugging Face origin redirects downloads and releases
model assets; the runtime and weights are therefore served locally from the
page's own origin. CLAP is untouched.

## CSP, WebAssembly, WebGPU and workers

`tests/e2e/mock-gateway.mjs` and the service gateway send
`script-src 'self'` (no `'wasm-unsafe-eval'`); the Host server and the hosted
Pages site send no CSP. A real Chromium check on the strict gateway policy
shows:

- loading the same-origin `transformers.min.js` works (`script-src 'self'`),
  but `WebAssembly.Module`/`instantiate` and blob workers are blocked by
  `script-src 'self'`, so ORT Web cannot start (`no available backend found`);
- `navigator.gpu`/WebGPU was probed too; in headless Chromium no adapter was
  available, and ORT Web 1.22 needs the WebAssembly runtime for its WebGPU
  execution provider as well. `probeWaveBackend()` reports
  `backend: 'unavailable'`, `reason: 'no-backend' | 'wasm-blocked'` and a
  readable detail; `classifyWaveAudio()` then returns empty AST/MMS results
  and unknown signals without fetching any weights (0 bytes).
- No CSP is weakened and `origins.json` is not expanded. The public page
  served by Host (no CSP header) and the hosted build (no CSP header) run the
  real models; on the strict service gateway the classifiers report
  unavailable explicitly until the service decides whether to allow
  `'wasm-unsafe-eval'`.

## Signal rules and thresholds

All thresholds are exported in `WAVE_CLASSIFIER_THRESHOLDS` and fixed on the
sample outputs below (`docs/wave-classifiers.md` is the record).

- Each AST compact result keeps the top 12 `(labelId, probability)` pairs
  (probabilities rounded to 4 decimals); each MMS result keeps the top 8.
  `validateWaveCompactResult` checks adapter/revision/dtype/window, label id
  range, count, unique ids, score range and descending order.
- **Silence**: every window has `Silence >= 0.5` -> `silence: true`, all mood,
  activity, language axes unknown and empty styles.
- **Music confidence**: max of `Music` or a music style label `>= 0.35`.
- **Vocal**: any non-silent window has max of `Speech`, `Speech synthesizer`,
  speaking/singing/choir/rap/humming/vocal-music labels `>= 0.25`.
- **Instrumental**: at least two non-adjacent windows (window indexes differ
  by at least 2, e.g. start and end) each have confident music `>= 0.35` and
  vocal `<= 0.12`, and every non-silent window has vocal `<= 0.12`. A single
  doubtful window leaves the result unknown (`uncertain: true`).
- **Moods** from AST labels: `Happy music` -> happy, `Sad music` -> sad,
  `Exciting music` -> energetic, `Tender music`/`Ambient music`/`New-age
music` -> calm. Strength is the mean class score across AST windows;
  `< 0.12` is unknown, `>= 0.2` medium, `>= 0.35` high. Evidence lists the
  individual labels; `styles` returns the top three strongest music style
  classes across windows.
- **Activities**: `Dance music`/`Electronic dance music`/`Exciting music` ->
  workout; `Lullaby` plus calm classes -> sleep (penalized by energy);
  calm music with low vocal everywhere and confident music -> work.
- **MMS-LID**: softmax over 126 labels; a window votes only when top score
  `>= 0.6` and top-second margin `>= 0.25`; at least two confident windows
  must agree (`rus` -> ru, any other confidently recognised language ->
  foreign), otherwise unknown. MMS runs only on vocal windows when the
  lyric text state is _absent_ — usable text or a contentful ambiguous text
  never invokes it.
- **Lyric text**: `cleanLyricText` strips LRC timestamps, metadata/chord
  tags, HTML/markup, URLs, service/credit lines ("Текст песни", "Слова:",
  "Producer:", "©", etc.) and separators, keeping real lyric lines (e.g.
  "Музыка нас связала" stays). Empty/service text is `absent` (audio LID may
  run); fewer than 20 letters or mixed script is `ambiguous` (`unknown`, no
  MMS); Cyrillic text uses franc restricted to Cyrillic languages plus
  script-specific letters (`ў` -> bel, Kazakh letters -> kaz, `і/ї/є/ґ` ->
  ukr, `јљњћђ` -> srp, `ќѓѕ` -> mkd) and a Russian boost for `ы/э/ё/ъ`;
  margin `< 0.08` stays ambiguous. Latin/other scripts need franc margin
  `>= 0.05` and are `foreign` when confident. Text wins over audio language.

## Real model samples recorded on 2027-01-01

Sample files (not committed) were generated locally: RU/EN speech (macOS
`say`), a 20 s instrumental chord track, digital silence, and a public
domain US Marine Band march (`Columbia's Pride`, Wikimedia Commons). Real
Hugging Face q8 weights were used.

| Sample                       | AST (three windows)                                                   | MMS (vocal windows) | Signal result                                                                                   |
| ---------------------------- | --------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| RU vocal (speech + backing)  | Speech 0.55–0.65, Speech synthesizer 0.04–0.75, Music 0.04–0.22       | `rus` 0.992–0.998   | vocal, language ru (audio) when no text; ru (text) with lyrics                                  |
| EN vocal (speech + backing)  | Speech 0.54–0.85, Speech synthesizer 0.02–0.65, Music 0–0.18          | `eng` 0.981–0.985   | vocal, language foreign (audio) when no text                                                    |
| Real choir (EN, public)      | Choir 0.57–0.81, Singing 0.24–0.44, Music 0.29–0.39, Vocal music 0.05 | `lat` 0.910 (wrong) | vocal; MMS score is above threshold, so a choir can still be misread as foreign — recorded risk |
| Real instrumental march      | Music 0.71–0.77, Classical 0.04–0.21, Speech/Singing/Vocal music 0.00 | not run             | instrumental, language instrumental                                                             |
| Generated chord instrumental | Music 0.10–0.24, Sine wave 0.22–0.70                                  | not run             | unknown (doubt)                                                                                 |
| Digital silence              | Silence 0.63, Music 0.28                                              | not run             | silence, language unknown                                                                       |

Chrome (Playwright Chromium) run of the built `src/lib/waveModels.ts` harness
against the package served same-origin:

| Run (fresh browser context)        | Downloads (manifest+runtime+weights) | Signals                                             |
| ---------------------------------- | ------------------------------------ | --------------------------------------------------- |
| RU vocal without lyrics            | 1 087 251 216 bytes (1036.88 MiB)    | vocal, ru (`rus`), MMS on 3 windows, 125.2 s        |
| EN vocal without lyrics            | 1 087 251 216 bytes (1036.88 MiB)    | vocal, foreign (`eng`), MMS on 3 windows, 119.6 s   |
| RU vocal with Russian lyrics       | 113 327 214 bytes (108.08 MiB)       | vocal, ru (text), MMS not loaded (`mms: 0`)         |
| Real instrumental march, no lyrics | 113 327 214 bytes (108.08 MiB)       | instrumental, language instrumental, MMS not loaded |
| Digital silence, no lyrics         | 113 327 214 bytes (108.08 MiB)       | silence, language unknown, MMS not loaded           |
| Any of the above under gateway CSP | 0 bytes                              | explicit unavailable (`no-backend`/`wasm-blocked`)  |

The per-file bytes are fixed: AST-only package manifest `2346` + `runtime
22 490 036` + `ast 90 834 475` = `113 326 857` bytes (108.07 MiB) when the
browser cache is empty; MMS adds `973 924 002` bytes and the manifest with
both entries is `2703` bytes (the 113 327 214 / 1 087 251 216 values in the
table are the measured harness runs). A warm browser cache reuses the Cache
Storage entries; the first load of AST takes about 20–25 s for three windows
in headless WASM, and MMS makes a no-text vocal run about two minutes on
this machine (not viable for background indexing at that size).
