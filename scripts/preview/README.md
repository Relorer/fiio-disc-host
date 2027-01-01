# README preview pipeline

This directory renders, verifies and publishes the screenshots used by the root
`README.md` and `README.ru.md`. The frozen manifest in `readme_assets.py` lists
the 45 managed files and the per-language README set (28 links each).

## Sources and managed assets

- **LVGL host UI (Windows, offscreen)** — `capture.py` renders the host UI
  through `preview.dll` at 360×360 with a circular alpha mask:
  21 English/shared PNGs in `preview/` and 17 Russian PNGs in `preview/ru/`.
  `capture.py --ru` renders the Russian frames. Some Russian README rows reuse
  the shared English PNGs (`01-main-idle`, `02-main-speed`, `18-pin-hidden`,
  `19-qr`).
- **Web app scenes (Playwright)** — `npm run screenshots:host` in `webapp/`
  renders the 7 shared JPEGs `preview/web-*.jpg`.
- **Not managed** — `preview/hero-device.jpg`, `preview/icon.svg`,
  `preview/icon.png`, extra capture frames and other repository assets are
  never published or rewritten by this pipeline; READMEs keep them local.

Total: 21 root PNGs + 17 `ru/` PNGs + 7 web JPEGs = 45 unique files.

## Commands

All commands run from the repository root unless noted. Use Python 3.12 (3.8+
works for the tests) with `pip install -r scripts/preview/requirements.txt`.

### Render locally (Windows)

Environment variables:

- `FIO_DISC_HOST_SDK` — SDK root with `include/` and `third_party/` (default
  `<repo>/sdk`); `build.py` compiles the preview DLL from `app/src` and
  `display.c`.
- `PREVIEW_CC` — C compiler (default `C:/msys64/ucrt64/bin/gcc.exe`, then
  `gcc` on `PATH`).
- `HOST_PREVIEW_FONT` — font file for the preview UI (required in CI; local
  runs fall back to Windows fonts).
- `PREVIEW_OUT` — captured frame directory (default `<repo>/preview`; Russian
  frames go to `<PREVIEW_OUT>/ru`).

```powershell
python scripts/preview/build.py                 # build app/build/preview/preview.dll
python scripts/preview/capture.py               # EN PNGs into %PREVIEW_OUT%
python scripts/preview/capture.py --ru          # RU PNGs into %PREVIEW_OUT%\ru
```

Web scenes (macOS/Linux/Windows):

```bash
cd webapp
npm ci
npx playwright install chromium
npm run build
SCREENSHOTS_DIR=/tmp/web-shots npm run screenshots:host
```

### CI preparation and staging

```bash
python scripts/preview/prepare_ci.py --workspace . --env-root /tmp/fiio-preview-env
python scripts/preview/stage_ci.py en  --source /tmp/preview-frames      --out /tmp/render/en
python scripts/preview/stage_ci.py ru  --source /tmp/preview-frames/ru   --out /tmp/render/ru
python scripts/preview/stage_ci.py web --source /tmp/web-shots           --out /tmp/render/en
```

`stage_ci.py` copies only manifest files from clean render directories into
its own output directory (absent or empty); each CI group stages separately
and `verify-preview` downloads the EN PNG, RU PNG and web JPEG artifacts into
the render input directories. `prepare_ci.py` downloads
the pinned `build-deps-v1` snapshots, verifies `ci/SHA256SUMS`, and extracts
only the SDK headers/third_party and a checked font into the env root.

### Manifest check, assemble, verify

```bash
python scripts/preview/readme_assets.py check --root .            # default --links published
python scripts/preview/readme_assets.py check --root . --links local      # original/local READMEs
python scripts/preview/readme_assets.py check --root . --links any        # both forms
python scripts/preview/readme_assets.py assemble \
  --en-dir /tmp/render/en --ru-dir /tmp/render/ru --out /tmp/preview
python scripts/preview/readme_assets.py verify --dir /tmp/preview
```

`check` validates both READMEs against the per-language manifest. In the
default `published` mode every managed frame must use its exact published URL
(`https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/...`);
local `preview/...` links to managed frames are rejected and non-managed assets
must stay local. `assemble` selects exactly the 45 files, validates PNG
360×360 RGBA circular mask and JPEG orientation, swaps the output atomically
and rejects symlinks/path escapes. `verify` requires exactly the 45 expected
files and no extras.

### Publish

```bash
python3 scripts/preview/publish.py \
  --preview-dir /tmp/preview \
  --remote https://github.com/Relorer/fiio-disc-host.git \
  --source-sha <run-sha> --main-sha <run-sha>
```

`GITHUB_TOKEN` (when set) is passed to git only as an environment HTTP
extraheader. The script verifies the preview directory again, refuses
unexpected existing branch content, and updates only
`refs/heads/readme-previews` with a non-force push from a fresh temporary git
directory.

## Target branch and README URLs

- Branch: `refs/heads/readme-previews` (created from an empty history by the
  first publish; contains only the 45 managed files under `preview/`).
- Raw URL prefix:
  `https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/`
- Both `README.md` and `README.ru.md` link 28 managed frames by exact URL
  (shared frames use `preview/<name>` in both languages, Russian-only frames
  use `preview/ru/<name>`).

## Workflow (`preview.yml`)

- `windows-preview` (windows-2022) prepares the SDK/font, runs `capture.py`
  and `capture.py --ru`, stages EN/RU PNGs and uploads artifacts.
- `ubuntu-web-preview` builds `webapp`, runs `npm run screenshots:host`,
  stages web JPEGs and uploads an artifact.
- `verify-preview` downloads all artifacts, runs `assemble` + `verify` on the
  45-file set, prints SHA-256 checksums and uploads one preview artifact.
- `publish-preview` runs only on `push` to `main` or `workflow_dispatch` on
  `refs/heads/main` in `Relorer/fiio-disc-host` with `contents: write`; it
  checks out the trusted script from the run SHA and runs `publish.py` with
  `--source-sha`/`--main-sha` set to `github.sha`. Pull requests and forks
  never publish.

## Re-running

- Push to `main` triggers a full publish automatically.
- To regenerate without a new commit, run **Actions → Preview → Run workflow**
  (`workflow_dispatch`) on `main`.
- Publishing is idempotent: an identical tree produces no commit and no push
  (`publish: unchanged`); a stale run whose `main` moved is skipped
  (`publish: skipped`); concurrent pushes fail without force and leave the
  branch intact.

## Diagnostics

- Run `python scripts/preview/readme_assets.py check --root .` to pinpoint
  wrong/local/missing/extraneous README links or a non-managed published asset.
- Broken images in READMEs after merge usually mean the `readme-previews`
  branch is missing or stale: check
  `git ls-remote origin refs/heads/readme-previews`, then
  `git fetch origin refs/heads/readme-previews && git ls-tree -r --name-only FETCH_HEAD | sort`
  (expect exactly 45 paths under `preview/`), and request a `workflow_dispatch`
  run on `main`.
- Verify a single URL with HTTP GET, e.g.
  `curl -sSfI https://raw.githubusercontent.com/Relorer/fiio-disc-host/readme-previews/preview/01-main-idle.png`
  (404 means the branch/file is missing; check the publish job logs).
- In Actions check `verify-preview` output (manifest/PNG/JPEG errors) and the
  `publish-preview` result lines (`published`, `unchanged`, `skipped` or
  `push ... rejected`); render failures are in the Windows/web capture jobs.
- `HOST_PREVIEW_FONT`/`PREVIEW_CC`/`FIO_DISC_HOST_SDK` errors point at the
  environment preparation step; artifacts are never executed.
- Unit tests: `python3 -m unittest discover -s scripts/preview/tests`.
