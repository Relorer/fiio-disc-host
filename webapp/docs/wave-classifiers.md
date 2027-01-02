# Wave classifiers: model package, signals and CSP check (2027-01-02)

Stage 2 of issue #22 adds the classifier registry, two audio LID adapters and
the real model package. Nothing in the Wave screens is wired to these signals
yet; the settings/migration stage is in `domain/wavePreferences.ts`, and later
stages store and index the compact results on the player.

## Owner decision and adapter selection

On 2027-01-02 the owner chose both LID options, with MMS as the default:

- **Default: `mms-lid`** — `Xenova/mms-lid-126` q8, **CC-BY-NC-4.0**
  (`nonCommercial: true`, explicit warning in the package `NOTICE` and here).
- **Alternative lite / permissive: `voxlingua-lid`** —
  `beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx` fp32, Apache-2.0,
  ~85 MB, used by the hosted Pages site because GitHub Pages cannot serve the
  974 MB MMS file (100 MB per-file / 1 GiB site limits).

The registry lives in `src/domain/waveClassifiers.ts` (`WAVE_ADAPTERS`,
`WAVE_LID_ADAPTERS`, `DEFAULT_WAVE_LID_ADAPTER = 'mms-lid'`, `WAVE_LID_RULES`)
and the lazy loader is `src/lib/waveModels.ts`. Each package declares its
`profile` and `defaultLidAdapter` in `manifest.json`:

| Package profile | Models                                     | Default LID     | Used by                                   |
| --------------- | ------------------------------------------ | --------------- | ----------------------------------------- |
| `full`          | `ast-audioset`, `mms-lid`, `voxlingua-lid` | `mms-lid`       | Host release (`build.yml` → card package) |
| `lite`          | `ast-audioset`, `voxlingua-lid`            | `voxlingua-lid` | Hosted site on GitHub Pages (`pages.yml`) |

`classifyWaveAudio({ lidAdapter })` can override the package default explicitly.
The selected adapter is returned as `result.lidAdapter`; when the selected model
is absent from the package, `result.adapterErrors[lidAdapter]` explains it and
the language stays `unknown` — there is no silent fallback to the other adapter.
Mixing compact results from two LID adapters in `buildWaveClassifierSignals` is
rejected. `waveModelsStatus()` reports `profile`, `defaultLidAdapter`, `models`,
`warnings` and the backend probe without downloading weights.

## Pinned adapters

Checked against the real Hugging Face files on 2027-01-01/02 with
`@huggingface/transformers@3.5.2` and `onnxruntime-web@1.22.0-dev.20250409-89f8206ba4`.
The full metadata, byte sizes and SHA-256 hashes live in
`scripts/wave-models.manifest.json`.

| Adapter         | Runtime               | Repository / revision                                                                               | Files                                                                         | Bytes                      | Processor                                                                    | Labels | License                                                                                                      |
| --------------- | --------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------ |
| `ast-audioset`  | transformers.js 3.5.2 | `Xenova/ast-finetuned-audioset-10-10-0.4593@249a1fbf0286b40e7f1ed687a8ae396997bf7dc6`               | `onnx/model_quantized.onnx` (`q8`), `config.json`, `preprocessor_config.json` | 90 807 386 (+26 792 + 297) | ASTFeatureExtractor, 16 kHz, 1024 frames (10.24 s), 128 mel bins             | 527    | BSD-3-Clause (base `MIT/ast-finetuned-audioset-10-10-0.4593@f826b80d`)                                       |
| `mms-lid`       | transformers.js 3.5.2 | `Xenova/mms-lid-126@0a867d6b271b76c068b2ce43f7ecebb76c58205d`                                       | `onnx/model_quantized.onnx` (`q8`), `config.json`, `preprocessor_config.json` | 973 919 443 (+4 347 + 212) | Wav2Vec2FeatureExtractor, 16 kHz, attention mask                             | 126    | **CC-BY-NC-4.0, non-commercial only** (base `facebook/mms-lid-126@53da6e311f3ce48f324fe335924216187e3109a4`) |
| `voxlingua-lid` | onnxruntime-web       | `beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx@746b6a8f7ec7687f637470086a401e77414bf02e` | `model.onnx` (`fp32`), `labels.json`                                          | 85 408 466 + 6 241         | SpeechBrain 60-bin log-mel fbank, 16 kHz, 25 ms window / 10 ms hop / 400 FFT | 107    | Apache-2.0 (base `speechbrain/lang-id-voxlingua107-ecapa@0253049ae131d6a4be1c4f0d8b0ff483a0f8c8e9`)          |

Notes from inspecting the repositories rather than assuming:

- Neither transformers repo has a smaller q8 name: `model_quantized.onnx` is
  the q8 export; `q4f16` is 572 MB and `fp16` is 1.93 GB for MMS. Models and
  processors are loaded from `local_files_only` local files; `allowRemoteModels
= false`. AST is multi-label (independent sigmoid over all 527 logits), MMS
  is single-label (softmax over 126 languages). The loader validates every
  label and the count after load.
- **MMS-LID-126 is CC-BY-NC-4.0** (not a permissive license): its q8 file is
  973,919,443 bytes (929 MiB), which is fine for the Host package and `/models/`
  (`sendfile`/Range) but above GitHub Pages' 100 MB per-file limit. The manifest
  allowlist now includes `CC-BY-NC-4.0` with a mandatory `nonCommercial: true`
  marker and notice; the prepared package `licenses/NOTICE.txt` contains a
  `LICENSE WARNINGS:` section saying **NON-COMMERCIAL USE ONLY**, and this file
  repeats that warning.
- **VoxLingua107** is the Apache-2.0 conversion of SpeechBrain's
  `lang-id-voxlingua107-ecapa`; the conversion repo declares the base model and
  license and `prepare-wave-models.mjs` checks both via the Hugging Face API.
  Its ONNX input is `features` `[1, frames, 60]` plus `wav_lens` `[1]`, output
  is `probabilities` (already softmaxed, 107 languages). `src/domain/waveFbank.ts`
  reproduces SpeechBrain's `Fbank` exactly (periodic Hamming 400, center zero
  padding 200, power spectrum, 60 triangular mel filters 0–8000 Hz, `10log10`
  clamped at `1e-10`, sequence-wide 80 dB floor); the ONNX model includes the
  sentence mean-normalization and ECAPA classifier. The runtime loads the
  same-origin `runtime/ort.min.mjs` (pinned in the manifest) and reuses the
  packaged ORT jsep WASM assets; no remote fetch.
- Both LID models are trained on speech, not singing: a real public-domain
  choir gave MMS `lat` 0.910, and the instrumental march gave VoxLingua `la`
  0.828. The pipeline only invokes LID on AST vocal windows without usable
  lyrics, so instrumental/silence samples never call it; a choir can still be
  misread as foreign — recorded risk.

## Package layout and serving

`npm run prepare:wave-models -- --out <dir> [--profile full|lite] [--models id,id] [--lid-adapter id]`:

1. resolves the profile (default `full`) and checks the allowed license list
   (BSD-3-Clause, MIT, Apache-2.0, CC-BY-NC-4.0 with `nonCommercial: true`),
   then the base model license, pinned revisions and conversion base model via
   the Hugging Face API;
2. enforces per-profile file limits: Host `full` allows up to 1 GiB per file;
   `lite` enforces the hosted 100 MB per-file and 1 GiB total limits (so MMS is
   rejected for `lite` and stays default on Host);
3. verifies local `@huggingface/transformers` 3.5.2 and `onnxruntime-web`
   1.22.0-dev.20250409-89f8206ba4 with the exact runtime file hashes, then
   copies `transformers.min.js`, `ort-wasm-simd-threaded.jsep.mjs/.wasm`,
   `ort.min.mjs`, the Apache-2.0 transformers license and the MIT
   `OnnxRuntime-MIT.txt` license from `node_modules`/`scripts/licenses`;
4. downloads the pinned weights/metadata with `redirect: follow`, verifies
   byte size and SHA-256 of every file, and writes a deterministic
   `manifest.json` (with `profile`, `defaultLidAdapter`, `warnings`, per-model
   `runtime` and `license`) plus `licenses/NOTICE.txt` into a staging directory
   that is swapped in atomically.

Prepared package sizes: `full` is 1,173,037,127 bytes (1,118.7 MiB: weights +
metadata 1,150,173,184, runtime 22,845,093, manifest 5,562, licenses 13,288);
`lite` is 199,111,246 bytes (189.9 MiB: weights + metadata 176,249,182, runtime
22,845,093, manifest 3,996, licenses 12,975). No lite file exceeds 100 MB
(largest: AST 90,807,386; VoxLingua 85,408,466). Weights never go into git,
and ordinary `npm run check`/pull-request CI never download them or need the
network.

The package root is `models/wave-classifiers/v1/` and is loaded relatively to
`document.baseURI`, so it works at `/`, at `/apps/Disc%20Player/` and under a
GitHub Pages project path. The root `.github/workflows/build.yml` release step
prepares the `full` package (`--profile full`) into
`webapp/work/wave-models/wave-classifiers/v1`; `scripts/build_v273.sh` and
`app/Makefile` copy it into the Host package `<app>/models/...` outside
`web/`. `webapp/.github/workflows/pages.yml` prepares the `lite` package into
`dist-hosted/models/wave-classifiers/v1`, so hosted defaults to VoxLingua and
fits Pages limits; the Host release keeps MMS as default.

### Local development with Vite

`npm run dev` (Vite, `base: './'`) serves the local package at `/models/` from
`work/wave-models`, with an explicit path-boundary check (encoded traversal,
`..`, backslashes and symlinks outside the root are rejected). From `webapp`:

```sh
npm run prepare:wave-models -- --out work/wave-models/wave-classifiers/v1 --profile lite
npm run dev
curl -fsS http://localhost:5173/models/wave-classifiers/v1/manifest.json
curl -fsS -o /dev/null -w '%{http_code}\n' http://localhost:5173/models/wave-classifiers/v1/runtime/ort.min.mjs
```

Both curls return 200 with the manifest JSON and the runtime module; without a
prepared package the same requests return 404. `vite.config.ts` keeps
`publicDir: 'public'` for the app's static files, but the model package is
deliberately not put in `public/`: Vite copies `public/` into `dist/`, which
the Host build copies into `web/` and packs into the release `web.tar`.
Instead `work/` is ignored by Git and never enters `dist/` or `web.tar`, and
the dev-only Vite middleware (`scripts/wave-models-dev.ts`, `apply: 'serve'`)
maps `/models/...` to `work/wave-models/...`. The DEV recovery hint in
`ClapView.vue` uses the same command.

The Host HTTP server serves `/models/wave-classifiers/v1/...` from
`<root>/apps/fiio-disc-host/models` (`MODELS_ROOT` in `app/src/app.h`),
outside `web/`, read-only, with `application/wasm`/`application/json` MIME
types, Range support and immutable caching. Keeping it outside `web/` means
an in-app `web.tar` update (which wipes `web/` and rejects files over 4 MiB)
does not erase the model package. The `full` Host package adds ~1.12 GiB to
the card's `apps/fiio-disc-host/models` (the cost of the default MMS model);
the hosted `lite` package is ~190 MiB.

`release/origins.json` is unchanged. jsDelivr there is only `connect-src`,
not `script-src`, and a Hugging Face origin redirects downloads and releases
model assets; the runtime and weights are therefore served locally from the
page's own origin. CLAP is untouched.

### Host install, OTA transition, manual ZIP and retry

A Host release carries the same package twice: `fiio-disc-host-models.tar`
as a GitHub release asset, and the folder
`fiio-disc-host/models/wave-classifiers/v1/` inside the release ZIP. An
in-app OTA replaces only the binary and `web/`; `models/` sits beside `web/`
and is never touched by `web.tar` or the binary rename.

- **Transition from an old OTA.** After an OTA from a build whose release had
  no model asset, `/models/wave-classifiers/v1/manifest.json` is still 404 —
  the reported missing-manifest state, not a lost card. Open Updates →
  Install / restore models: the current release's
  `fiio-disc-host-models.tar` is downloaded to the hidden
  `.fiio-disc-host/models.tar.part` (outside both HTTP roots), checked for
  exact size and SHA-256, unpacked into a private staging tree whose
  `manifest.json` schema and file list are verified, and published to
  `apps/fiio-disc-host/models/wave-classifiers/v1` with a backup and an
  on-disk journal. No app restart is needed; reloading the page makes Wave
  indexing read the new manifest and runtime. If the current release has no
  package asset (for example an older published release), the same action
  opens the manual ZIP path instead of a download.
- **Manual install from the ZIP.** Extract
  `fiio-disc-host/models/wave-classifiers/v1/` from the release ZIP to
  `apps/fiio-disc-host/models/wave-classifiers/v1/` on the card (player in
  USB storage mode or a card reader), keeping `manifest.json`, `runtime/`,
  `weights/` and `licenses/NOTICE.txt` together. The Host server resolves
  `/models/...` from that folder on every request, so no app update or
  restart is needed; reload the page and confirm
  `GET /models/wave-classifiers/v1/manifest.json` returns 200 before
  reindexing. Do not copy a half-extracted folder over a working one: the
  manual path has no backup/restore.
- **Local dev.** Use the Vite dev middleware described above
  (`npm run prepare:wave-models ... --profile lite`, then `npm run dev`),
  which maps `/models/` to `work/wave-models/`; the same manifest URL is 404
  until a package is prepared there. The Host card copy is separate and is
  not used by Vite.
- **Free card space.** `updates_backend_models_space_needed(bytes)` reserves
  the archive plus the unpacked tree (a tar is never smaller than its files)
  plus 128 MiB while the installed package stays on the card:
  `2 * archive + 128 MiB`. The full package (1,173,037,127 bytes) therefore
  needs about 2.31 GiB free. The confirmation screen shows "Card space
  needed"; `statvfs` on the card root is checked with 64-bit saturating math
  before the download starts. A refusal removes the `.part` and leaves any
  installed package untouched — free space, then retry.
- **Failure, recovery and retry.** A truncated or oversized download, wrong
  digest, slow-link timeout, low space, damaged archive/manifest or failed
  publish leaves the previous `v1` package working (or keeps a first install
  empty), removes the `.part` and staging tree, and shows the failure screen
  with Back and Retry. Retry starts again only when a package is available
  and no other Updates job is busy. A publish interrupted between renames is
  recovered by `updates_backend_models_recover()` on startup and before the
  next install: the verified backup is restored (or an uncommitted first
  install removed), and staging, backup, `.part` and journal stay hidden from
  `/models/` and `/files/` throughout.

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
  readable detail; `classifyWaveAudio()` then returns empty AST/LID results,
  explicit `adapterErrors` for AST and the selected LID adapter, and unknown
  signals without fetching any weights (0 bytes under `/models/`).
- No CSP is weakened and `origins.json` is not expanded. The public page
  served by Host (no CSP header) and the hosted build (no CSP header) run the
  real models; on the strict service gateway the classifiers report
  unavailable explicitly until the service decides whether to allow
  `'wasm-unsafe-eval'`.

## Signal rules and thresholds

All thresholds are exported in `WAVE_CLASSIFIER_THRESHOLDS` / `WAVE_LID_RULES`
and fixed on the sample outputs below (`docs/wave-classifiers.md` is the record).

- Each AST compact result keeps the top 12 `(labelId, probability)` pairs
  (probabilities rounded to 4 decimals); MMS and VoxLingua keep the top 8.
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
- **Audio LID** runs only on vocal windows when the lyric text state is
  _absent_ — usable text or a contentful ambiguous text never invokes it or
  loads an LID model. A window votes only when its top score is `>= 0.6` and
  top-second margin is `>= 0.25`; at least two confident windows must agree
  (`ru` code -> ru, any other confidently recognised language -> foreign),
  otherwise `unknown`. MMS uses softmax over 126 labels (Russian label `26
rus`, English `2 eng`); VoxLingua uses the ONNX `probabilities` directly
  over 107 labels (`VOXLINGUA_LANGUAGE_CODES`, Russian index 77 `ru`, English
  index 20 `en`). `windows.lid` counts relevant LID compact results; the
  language object records `adapter` (`mms-lid` or `voxlingua-lid`).
- **Lyric text**: `cleanLyricText` strips LRC timestamps, metadata/chord
  tags, HTML/markup, URLs, service/credit lines ("Текст песни", "Слова:",
  "Producer:", "©", etc.) and separators, keeping real lyric lines (e.g.
  "Музыка нас связала" stays). Empty/service text is `absent` (audio LID may
  run); fewer than 20 letters or mixed script is `ambiguous` (`unknown`, no
  LID); Cyrillic text uses franc restricted to Cyrillic languages plus
  script-specific letters (`ў` -> bel, Kazakh letters -> kaz, `і/ї/є/ґ` ->
  ukr, `јљњћђ` -> srp, `ќѓѕ` -> mkd) and a Russian boost for `ы/э/ё/ъ`;
  margin `< 0.08` stays ambiguous. Latin/other scripts need franc margin
  `>= 0.05` and are `foreign` when confident. Text wins over audio language.

## Real model samples recorded on 2027-01-01/02

Sample files (not committed) were generated locally: RU/EN speech (macOS
`say` voices), a public-domain US Marine Band march (`Columbia's Pride`,
archive.org), a generated instrumental chord track, and digital silence. Real
pinned weights were used. Both LID outputs below were verified first with the
real ONNX/transformers models and then in Chromium.

| Sample                       | AST (three windows)                                                   | MMS (vocal windows)     | VoxLingua (vocal windows)                        | Signal result                                                    |
| ---------------------------- | --------------------------------------------------------------------- | ----------------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| RU vocal (speech, no lyrics) | Speech 0.66–0.70, Speech synthesizer 0.64–0.72, Music low             | `rus` 0.994–0.999       | `ru` 0.936–0.970 (`be` 0.03–0.06)                | vocal, language ru (audio) with either adapter                   |
| EN vocal (speech, no lyrics) | Speech 0.78–0.83, Speech synthesizer 0.50–0.65, Music low             | `eng` 0.988–0.991       | `en` 0.997–0.9999                                | vocal, language foreign (audio) with either adapter              |
| Real choir (EN, public)      | Choir 0.57–0.81, Singing 0.24–0.44, Music 0.29–0.39, Vocal music 0.05 | `lat` 0.910 (wrong)     | not measured (speech model)                      | recorded risk: a choir can be misread as foreign above threshold |
| Real instrumental march      | Music 0.66–0.73, Classical 0.04–0.21, Speech/Singing/Vocal music 0.00 | not run (AST non-vocal) | not run (AST non-vocal); raw `la` 0.828 recorded | instrumental, language instrumental; LID not loaded              |
| Generated chord instrumental | Music 0.10–0.24, Sine wave 0.22–0.70                                  | not run                 | not run (raw `la` 0.35 recorded)                 | unknown (doubt)                                                  |
| Digital silence              | Silence 0.63, Music 0.28                                              | not run                 | not run (raw `nn` 0.27 recorded)                 | silence, language unknown                                        |

## Real browser runs (Playwright Chromium, fresh context per row)

A temporary harness (not committed) imported the built `src/lib/waveModels.ts`
and ran against the prepared same-origin packages above; `/models/` requests
were counted by the local server (manifest + runtime + weights; audio fixture
bytes are excluded). No-CSP rows model Host and the hosted page (both send no
CSP); the gateway rows used the exact gateway CSP from
`tests/e2e/mock-gateway.mjs` (`script-src 'self'` without `'wasm-unsafe-eval'`).
Every case used a fresh browser context with an empty cache.

| Package / policy                   | Case                               | `/models/` bytes            | Time    | Result                                                                                                                                                                                                        |
| ---------------------------------- | ---------------------------------- | --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`, no CSP (default MMS)       | RU vocal, no lyrics                | 1 087 254 075 (1036.88 MiB) | 113.5 s | vocal; language ru (`rus`, `mms-lid`), LID 3/3 windows (0.994–0.999)                                                                                                                                          |
| `full`, no CSP                     | EN vocal, no lyrics                | 1 087 254 075 (1036.88 MiB) | 114.6 s | vocal; language foreign (`eng`, `mms-lid`), LID 3/3 windows (0.988–0.991)                                                                                                                                     |
| `full`, no CSP                     | Instrumental march                 | 113 330 073 (108.08 MiB)    | 21.6 s  | instrumental, language instrumental; LID not loaded (0 windows)                                                                                                                                               |
| `full`, no CSP                     | Digital silence                    | 113 330 073 (108.08 MiB)    | 21.1 s  | silence, language unknown; LID not loaded (0 windows)                                                                                                                                                         |
| `full`, no CSP                     | RU vocal + Russian lyrics          | 113 330 073 (108.08 MiB)    | 21.5 s  | vocal; language ru (text), LID not loaded (0 windows)                                                                                                                                                         |
| `full`, no CSP                     | RU vocal, explicit `voxlingua-lid` | 220 695 856 (210.47 MiB)    | 25.8 s  | vocal; language ru (`ru`, `voxlingua-lid`), LID 3/3 windows (0.936–0.970); no MMS file fetched                                                                                                                |
| `lite`, no CSP (default VoxLingua) | RU vocal, no lyrics                | 220 694 290 (210.47 MiB)    | 27.1 s  | vocal; language ru (`ru`, `voxlingua-lid`), LID 3/3 windows (0.936–0.970)                                                                                                                                     |
| `lite`, no CSP                     | EN vocal, no lyrics                | 220 694 290 (210.47 MiB)    | 27.6 s  | vocal; language foreign (`en`, `voxlingua-lid`), LID 3/3 windows (0.997–0.9999)                                                                                                                               |
| `lite`, no CSP                     | Instrumental march                 | 113 328 507 (108.08 MiB)    | 23.2 s  | instrumental, language instrumental; LID not loaded (0 windows)                                                                                                                                               |
| `lite`, no CSP                     | Digital silence                    | 113 328 507 (108.08 MiB)    | 23.1 s  | silence, language unknown; LID not loaded (0 windows)                                                                                                                                                         |
| `lite`, no CSP                     | RU vocal, explicit missing MMS     | 113 328 507 (108.08 MiB)    | 23.3 s  | vocal; `adapterErrors['mms-lid'] = "Wave model mms-lid is not present in the package (profile lite); no fallback adapter is used."`; language unknown; no MMS/Vox file fetched                                |
| `lite` / `full`, gateway CSP       | RU vocal (status + classify)       | 0                           | 1 ms    | status `available:false`, backend `unavailable` (`no-backend`: WASM blocked by CSP, WebGPU unavailable); `adapterErrors` for `ast-audioset`, `mms-lid`, `voxlingua-lid`; all signals unknown; no weight fetch |

The lite vocal rows measured `220 694 290` bytes because the first LID run
initializes two separate ORT runtimes in one page (transformers.js for AST and
the standalone `ort.min.mjs` for VoxLingua), and Chromium requested the shared
`ort-wasm-simd-threaded.jsep.wasm` (21 596 019 bytes) once per runtime even
with immutable caching; the unique lite model files are 199 098 271 bytes
(manifest 3 996 + AST 90 834 475 + VoxLingua 85 414 707 + runtime used
22 490 036 + ort.min.mjs 355 057). AST-only rows need 113 328 507 (lite) /
113 330 073 (full) bytes; full with MMS adds 973 924 002 bytes. No page errors
occurred in any run.

The per-file bytes are fixed: manifest `5,562` (full) or `3,996` (lite), AST
files `90,834,475`, MMS files `973,924,002` (config 4,347 + preprocessor 212 +
weights 973,919,443), VoxLingua files `85,414,707` (labels 6,241 + model
85,408,466), runtime assets `22,845,093` (transformers.min.js 849,533 +
ort-wasm-simd-threaded.jsep.mjs 44,484 + ort-wasm-simd-threaded.jsep.wasm
21,596,019 + ort.min.mjs 355,057). A fresh browser context downloads only the
files needed for the case; a warm browser cache reuses Cache Storage/HTTP cache
entries.
