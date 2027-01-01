# Gateway contract — what the snowsky-disc-player client sends and expects

Source of truth: the client code of `snowsky-disc-player` (Vue 3 + Vite + TS SPA),
clone at `C:\Users\Ytm\AppData\Local\Temp\opencode\snowsky-disc-player`. All
`file:line` references below are relative to that repository root. Cross-checked
against `docs/gateway.md`, `docs/architecture.md`, the unit tests and the
in-repo reference implementation used for browser tests
(`tests/e2e/mock-gateway.mjs`, `tests/e2e/mock-collection.mjs`,
`tests/e2e/fixtures/commands.json`, `tests/e2e/fixtures/compatibility.json`).

Goal of this document: specify the surface a third-party "pure media server"
gateway must implement so the unmodified client boots, browses the library and
plays audio in the browser, with no device control.

---

## 0. General transport rules

- **Same origin only.** Every path is relative; the gateway has no CORS
  (`src/gateway/http.ts:1-2`, `docs/architecture.md:235-256`). In a hosted build
  (`VITE_HOSTED=1`) the base URL is prefixed instead (`src/gateway/address.ts:12,31,46`).
- **Host/Origin check.** The reference gateway answers `403 Host or Origin rejected`
  for a cross-origin `Origin` header (`tests/e2e/mock-gateway.mjs:316-319,340`).
- **Query strings** are refused (`405`) on every `/api/*` route **except**
  `/api/data/…` and `/api/store/…` (`tests/e2e/mock-gateway.mjs:342-344`).
- **Busy retry.** The client retries read requests answered `503` after
  400 ms, 900 ms, 2000 ms, 4000 ms (≈7.5 s total), then gives up. Only reads are
  retried (`src/gateway/http.ts:51-57,77-88`).
- **Stock reads are serialized** client-side: one stock request at a time, the
  next starts only after the previous body is fully read (`src/gateway/http.ts:59-75,124-135`).
- **Media reads are bounded** to two concurrent requests client-side
  (`src/gateway/http.ts:62-64,103-122`).
- **Errors**: any non-2xx on `health()`/`data()`/`serviceRead()`/`optional()`
  throws `HttpError(status, bodyText)`; error bodies are read as text
  (`src/gateway/http.ts:40-47,235-239`). Callers catch and degrade (see per-section notes).
- **Caching**: the client requests `cache: 'no-store'` on API reads except media
  (`cache: 'default'`) (`src/gateway/http.ts:113,129,150,192,228,236`).
- The reference gateway also serves the built app itself at `/` and at
  `/apps/Disc%20Player/` with CSP `default-src 'self'` plus the reviewed origins
  (`tests/e2e/mock-gateway.mjs:50-65,1119-1124`, `docs/architecture.md:237-245`).
  A pure media server must at least serve `index.html` and the hashed assets;
  the client fetches its own `origins.json` relative to the app root
  (`src/gateway/release.ts:56-58,78-88`).

---

## 1. `GET /api/health`

Client call: `GatewayHttp.health()` (`src/gateway/http.ts:90-94`). The response
must be JSON matching `Health` (`src/gateway/http.ts:5-30`). **`api` must be
exactly `1`** or the client throws (`src/gateway/http.ts:92`); a throw makes the
probe fail and the whole gateway count as unreachable
(`src/stores/connection.ts:123-140`, notice `gateway_unreachable`).

`probeGateway()` maps the flags into reactive state (`src/stores/connection.ts:123-146`);
`refreshHealth()` re-reads only `historyWrites` periodically
(`src/stores/connection.ts:148-157`).

| Field | Type | Where declared | Read by the client? | UI behaviour |
| --- | --- | --- | --- | --- |
| `service` | string | `src/gateway/http.ts:6` | **No** (never read anywhere in `src/`) | — |
| `api` | number | `src/gateway/http.ts:7` | Yes (`http.ts:92`) | must be `1`, else gateway unreachable |
| `controlActive` | boolean | `src/gateway/http.ts:8` | Yes, once per connect (`src/stores/connection.ts:189-193`) | `true` → `connect()` refuses with notice `control_busy` and never opens the WebSocket (another client owns the player) |
| `readOnly` | boolean | `src/gateway/http.ts:9` | **No** (declared, never read in `src/`) | — |
| `media` | boolean? | `src/gateway/http.ts:10-11` | Yes (`connection.ts:127`) | `false`/absent → no durations/covers/quality/year enrichment (`src/stores/enrichment.ts:160,264,281,342,367,384`), lyrics panel `unavailable` (`src/stores/lyrics.ts:270`), Card "space" tab says media needed (`src/views/CardView.vue:125`), album-view media button hidden (`src/views/AlbumView.vue:116`) |
| `snPairing` | boolean? | `src/gateway/http.ts:12-13` | Stored only (`connection.ts:128`); **never read by any UI code** | pairing works regardless of the flag |
| `history` | boolean? | `src/gateway/http.ts:14-15` | Yes (`connection.ts:129`) | `true` → history comes from `GET /api/history` instead of stock data queries (`src/stores/history.ts:110-122`); Card "plays" count shown (`src/views/CardView.vue:82`); panels trigger `loadHistory()` (`src/layout/ListeningPanel.vue:115,432`, `src/layout/TrackPanel.vue:106,230`); browser-play reports enabled (`src/stores/browser.ts:129`) |
| `favoriteAny` | boolean? | `src/gateway/http.ts:16-17` | Yes (`connection.ts:130`) | with `favorite_add` present in `commands.json` `data[]`, enables the heart on any library row (`src/views/trackRows.ts:64-73`) |
| `store` | boolean? | `src/gateway/http.ts:18-19` | Yes (`connection.ts:131`) | gates every `/api/store/…` feature: disliked tracks (`src/stores/disliked.ts:48,58`), pins (`src/stores/pins.ts:48,62`), EQ slots (`src/layout/SoundDialog.vue:61`, `src/stores/autoeq.ts:115,131`), artist pictures (`src/stores/artistPictures.ts:141,162`), MusicBrainz ids (`src/stores/musicbrainzIds.ts:128,156`), external sources (`src/stores/externalSources.ts:191,217`), automatic playlists (`src/stores/autoPlaylists.ts:114,315`), enrichment runs (`src/stores/libraryRun.ts:155,193`), "disliked" menu entries (`src/layout/TrackMenuDialog.vue:52`) |
| `trash` | boolean? | `src/gateway/http.ts:20-21` | Yes (`connection.ts:132`) | gates trash reads/actions (`src/stores/trash.ts:39`), Trash tab (`src/views/CardTrashView.vue:50-52`), trash move buttons (`src/views/CardFilesView.vue:542`, `src/views/CardView.vue:157,216`, `src/views/CardStateView.vue:119`) |
| `historyWrites` | `'ok'\|'failing'` (absent = older image) | `src/gateway/http.ts:22-27` | Yes (`connection.ts:133-135,152-153`) | `null` → browser plays are **not** reported (`src/stores/browser.ts:129`), card file listing does not use the service's combined-009 listing (`src/views/CardFilesView.vue:68`), Card write diagnostics hidden (`src/views/CardView.vue:140`, `src/views/CardStateView.vue:114`); `'failing'` → warning banner on Home (`src/views/HomeView.vue:143`) |
| `externalLists` | boolean? | `src/gateway/http.ts:28-29` | Yes (`connection.ts:135`) | with `store`, enables automatic playlists written as M3U into the card's visible `Playlists/` folder via `/api/lists/external` (`src/stores/autoPlaylists.ts:114,315`) |

Notes:

- The reference mock also sends `internalLists: true` (`tests/e2e/mock-gateway.mjs:358`);
  the client does not read it and it may be omitted.
- **Minimum viable health for a pure media server** (everything optional `false`,
  features hidden, nothing errors):

```json
{ "service": "fiio-disc-host", "api": 1, "controlActive": false, "readOnly": false, "media": true }
```

  Add `"history": false, "store": false, "trash": false, "favoriteAny": false,
  "snPairing": false` or omit them (absent is treated as `false`,
  `src/stores/connection.ts:127-135`). Omitting `historyWrites` switches off
  browser-play reporting and the combined-009 card listing fallbacks.

---

## 2. `GET /api/data/<query>`

Client call: `GatewayHttp.data(query, params)` (`src/gateway/http.ts:96-101`).
Query name must match `/^[a-z][a-z0-9_]{1,40}$/` (client-side guard,
`src/gateway/http.ts:98`). Parameters are sent as a URL query string
(`URLSearchParams`, `src/gateway/http.ts:99-100`).

**Envelope** (`DataResult`, `src/gateway/http.ts:32-38`):

```json
{
  "query": "tracks",
  "columns": ["ID", "NAME", "…"],
  "rows": [[1, "01 Song.flac", "…"], ["…"]],
  "rows_returned": 2,
  "truncated": false
}
```

- `rows` is an array of arrays positionally aligned with `columns`;
  `rowsOf()` zips them into objects keyed by column name
  (`src/gateway/http.ts:258-261`).
- `rows_returned` must equal the number of rows returned (the client's paging
  loop reads it, `src/stores/library.ts:102`); `truncated: true` forces the
  pager to keep paging even on a short page (`src/stores/library.ts:102`).
- The reference mock accepts `limit` as integer 1..500 and `offset` as integer
  ≥ 0, answering `400 Invalid parameters` otherwise
  (`tests/e2e/mock-collection.mjs:105-110`); the client never asks for more
  than `limit=500`.
- Unknown query → `404 Unknown query` (`tests/e2e/mock-collection.mjs:170`).
  A `404` on `system_settings` is surfaced as HTTP error and the caller keeps
  the last value (`src/stores/library.ts:108-114`); a `404` on `library_summary`
  is swallowed (`src/stores/library.ts:132-138`).

### 2.1 The complete set of queries the client issues

Grep of every `.data(` call (`src/gateway/**`, `src/stores/**`):

| Query | Parameters | Call sites | Row shape the client reads |
| --- | --- | --- | --- |
| `system_settings` | — | `src/stores/library.ts:110,118` | `LANGUAGE` (index into the stock menu order, `src/gateway/settings.ts:5-11`), `BATTERY` (0..100, `settings.ts:21-24`), `ONLINE_COVER`, `ONLINE_LRC` (`1`=on, `settings.ts:14-18`) |
| `library_summary` | — | `src/stores/library.ts:118,134,192` | one row: `tracks`, `favorites`, `playlists`, `last_added`, `last_id` (all non-negative ints, `src/gateway/library.ts:27-37`); the catalog also carries `queue_table` which the client ignores (`tests/unit/domain.test.ts:28-31`, `tests/e2e/mock-collection.mjs:120-129`) |
| `tracks` | `limit`, `offset` | `src/stores/library.ts:171` via `pages()` (`library.ts:97-105`) | see §2.2 |
| `favorites` | `limit`, `offset` | `src/stores/library.ts:172,211` | same shape as `tracks` |
| `playlist_tracks` | `id` (= `CUSTOM_PLAYLIST_INDEX.LIST_ID`, **not** the row `ID`), `limit`, `offset` | `src/stores/library.ts:255-257` | same shape as `tracks`; unknown id → empty rows (`tests/e2e/mock-collection.mjs:165-169`) |
| `playlists` | — | `src/stores/library.ts:173,222` | columns `ID`, `LIST_ID`, `LIST_NAME`, `M3U_PATH`, `tracks` (`src/gateway/library.ts:76-84`, `tests/unit/collection.test.ts:58-59`); `LIST_ID` ≥ 0 required, `ID` ≥ 1 required, `LIST_NAME` non-empty required |
| `recently_played` | `limit` (60 from history, 12 default for the New view) | `src/stores/history.ts:117`, `src/stores/library.ts:246-248` | full track columns **plus** `PLAY_COUNT`, `LAST_PLAY_TIME` (`tests/e2e/mock-collection.mjs:137-146`); `playRecords()` reads only `PATH`, `PLAY_COUNT`, `LAST_PLAY_TIME` (`src/domain/history.ts:19-27`), but `loadRecentlyPlayed()` maps the rows as library tracks (`src/stores/library.ts:246-248`), so `ID`/`NAME`/tags must be present too. Order: newest first |
| `most_played` | `limit` (500) | `src/stores/history.ts:118` | same as `recently_played`; the client re-sorts by `PLAY_COUNT` desc anyway (`src/domain/history.ts:71-88`) |
| `queue_state` | — | `src/gateway/library.ts:19` | one row, column `present` (1 = the queue table exists, 0 = not; `tests/e2e/mock-gateway.mjs:818-827`). `present === 0` → the client skips the `queue` query entirely (`src/gateway/library.ts:17-25`); a `404` here is tolerated as "older catalog" and the client reads `queue` directly (`src/gateway/library.ts:21-23`) |
| `queue` | — | `src/gateway/library.ts:24` | track columns **plus** `POS_ID`, `SONG_TYPE` (`tests/e2e/mock-collection.mjs:149-157`). `ID` must be the `LIST_SONG_0` row id (1..n) because `resume_point.MUSIC_ID` points at it (`src/domain/resume.ts:31-43`); `SONG_TYPE` is read for the queue context (`src/domain/resume.ts:46`); rows map through the same `libraryTrack()` mapper (`src/gateway/library.ts:24,72-74`) |
| `resume_point` | — | `src/stores/playback.ts:56` | columns `MUSIC_ID`, `IS_PLAYING`, `POSITION`, `IS_CUE`, `IS_ISO`, `TRACK`, `IS_NAS`, `IS_M3U` (`tests/e2e/mock-collection.mjs:158-164`); the client reads only `MUSIC_ID` (a `queue` row id) and `POSITION` (ms) (`src/domain/resume.ts:40-44`). Zero rows = "nothing remembered" |

There are **no other data queries**: the grep of `\.data(` in `src/` returns
only the sites above (`src/gateway/library.ts:19,24`; `src/stores/history.ts:117-118`;
`src/stores/library.ts:100,110,118,134,171-173,192,211,222,247,256`;
`src/stores/playback.ts:56`).

### 2.2 Track row shape (`tracks` / `favorites` / `playlist_tracks` / history / queue)

Mapped by `libraryTrack()` (`src/gateway/library.ts:46-70`) into `LibraryTrack`
(`src/domain/track.ts:25-36`). Columns the client reads:

| Column | Type | Mapping |
| --- | --- | --- |
| `ID` | positive integer | required; `ID ≤ 0` or non-integer → row dropped (`src/gateway/library.ts:49,51`) |
| `NAME` | non-empty string | required (file name); missing/blank → row dropped; also the title fallback (`library.ts:50-51,55`) |
| `TITLE` | string or null | blank → falls back to `NAME` (`library.ts:55`) |
| `ARTIST`, `ALBUM`, `ALBUM_ARTIST`, `GENRE`, `PATH` | string or null | blank string → `null` (`library.ts:39-41,56-62`) |
| `DISC`, `TRACK` | positive integer or null | `> 0` else `null` (`library.ts:42-44,60-61`) |
| `DURATION` | integer ms or null | `> 0` else `null` (0 = unknown; `library.ts:63`) |
| `ADD_TIME` | integer seconds since epoch or null | `> 0` else `null` (`library.ts:65`) |
| `IS_CUE` | `1` marks a CUE-sheet track | `IS_CUE === 1` → `cue: true` (`library.ts:66-68`) |
| `OFFSET` | non-negative integer (ms) | CUE start offset within the image; negative/non-number → 0 (`library.ts:67`) |

The full stock column set the reference emits (all others ignored by the client,
`tests/e2e/mock-collection.mjs:31-58`): `ID, PATH, NAME, TITLE, ALBUM, ARTIST,
ALBUM_ARTIST, GENRE, DISC, TRACK, DURATION, SAMPLE_RATE, BIT_PER_SAMPLE,
CHANNELS, BIT_RATE, SONG_MIMETYPE, SONG_PRODUCTION_YEAR, IS_CUE, IS_ISO,
IS_DSD, IS_M3U, M3U_PATH, OFFSET, ADD_TIME`.

**Sorting/paging/truncation expectations** (`src/stores/library.ts:25-27,97-105,156-182`):

- The client pages with `limit=500`, `offset` stepping 0, 500, 1000, … up to
  `MAX_TRACKS = 10_000`; it stops when `rows_returned < 500 && !truncated`
  (`library.ts:99-103`). Order must therefore be **stable across pages** (the
  client concatenates pages and treats the concatenation as the library order;
  album/artist grouping preserves it, `src/stores/library.ts:78-82`).
- The client applies **no sort of its own** for the library order; "recently
  added" uses `ADD_TIME` client-side (`src/domain/track.ts:58-61`).
- `truncated: true` in any page keeps the pager going; more than 10 000 tracks
  shows a "library truncated" note computed from `library_summary.tracks`
  (`src/stores/library.ts:146`, `src/views/CollectionGate.vue:104-106`).
- Whole-collection failure (any page throwing) keeps the previously shown rows
  or sets `status: 'failed'` with a Retry button (`src/stores/library.ts:179-181`,
  `src/views/CollectionGate.vue:70-77`).
- Snapshots are cached in IndexedDB keyed by a signature
  `tracks:favorites:playlists:last_added:last_id` (`src/domain/library.ts:12-14`);
  `library_summary` must stay consistent with the paged rows or the cache will
  never validate.

**Concrete example — one page of `GET /api/data/tracks?limit=500&offset=0`**
(reconstructed from `tests/e2e/mock-collection.mjs:31-58,99-110` and
`src/gateway/library.ts:46-74`):

```json
{
  "query": "tracks",
  "columns": ["ID", "PATH", "NAME", "TITLE", "ALBUM", "ARTIST", "ALBUM_ARTIST",
              "GENRE", "DISC", "TRACK", "DURATION", "IS_CUE", "OFFSET", "ADD_TIME"],
  "rows": [
    [1, "/tmp/sdcard/Northline - Afterglow/01 First Light.flac", "01 First Light.flac",
     "First Light", "Afterglow", "Northline", "Northline", "Electronic",
     1, 1, 150000, 0, 0, 1790000000],
    [2, "/tmp/sdcard/Northline - Afterglow/02 Afterglow.flac", "02 Afterglow.flac",
     "Afterglow", "Afterglow", "Northline", "Northline", "Electronic",
     1, 2, 203000, 0, 0, 1790000001],
    [7, "/tmp/sdcard/Guano Apes/Best of.flac", "Best of.flac",
     "Break the Line", "Best of", "Guano Apes", "Guano Apes", "Rock",
     1, 1, 1800000, 1, 0, 1790001000],
    [8, "/tmp/sdcard/Guano Apes/Best of.flac", "Best of.flac",
     "Open Your Eyes", "Best of", "Guano Apes", "Guano Apes", "Rock",
     1, 2, 195000, 1, 211000, 1790001001]
  ],
  "rows_returned": 4,
  "truncated": false
}
```

(Rows 7–8 show a CUE sheet: one file, two rows distinguished by `TITLE`,
`IS_CUE: 1` and `OFFSET` ms — `src/gateway/library.ts:66-68`,
`tests/unit/library.test.ts:58-76`.)

**Concrete example — `GET /api/data/library_summary`:**

```json
{
  "query": "library_summary",
  "columns": ["tracks", "favorites", "playlists", "queue_table", "last_added", "last_id"],
  "rows": [[44, 5, 2, 1, 1790012345, 44]],
  "rows_returned": 1,
  "truncated": false
}
```

(`queue_table` ignored by the client; `last_added` = latest `ADD_TIME`,
`last_id` = highest `SONG.ID` — `src/domain/library.ts:6-9`.)

**Albums and artists are not gateway queries.** They are grouped client-side
from the `tracks` rows: `groupAlbums`/`groupReleases`
(`src/stores/library.ts:78-80`, `src/domain/album.ts`), `groupArtists`
(`src/stores/library.ts:81`, `src/domain/artist.ts`), `groupGenres`
(`library.ts:82`). A gateway therefore only needs to serve `tracks`; the
resulting album/artist objects derive from the row fields above (album key is
the JSON of the title group, e.g. `["Mezmerize"]`, `tests/unit/library.test.ts:115-136`;
artists split on `;` in `ARTIST`, `tests/unit/library.test.ts:365-399`).

### 2.3 `/api/contract/` routes

The client fetches exactly two files from the release contract directory
(`src/gateway/release.ts:66,90-91`):

- `GET /api/contract/compatibility.json` → `Compatibility`
  (`src/gateway/release.ts:13-19`): `schema` (must be 1), `api` (1),
  `protocol_identity` (4 hex digits), `main_os_version` (positive integer),
  `profile_sha256` (64 hex digits).
- `GET /api/contract/commands.json` → `CommandCatalog`
  (`src/gateway/release.ts:21-52`): `api`, `version`, `profile_sha256`,
  `catalog_sha256`, `records` (map tag → `{name, kind, class, payload, reply,
  silent_ok, timeout_ms, pacing_ms, max_bytes}`), optional `http` route list
  (`{name, method, path, kind, max_body_bytes, headers?}`) and optional `data`
  mutation list (`{name, class, pacing_ms}`).
  Example fixtures: `tests/e2e/fixtures/compatibility.json`,
  `tests/e2e/fixtures/commands.json` (records `0599`, `0501`, `0202`, `0201`,
  `0101`, `0100`, `0824`, `0823`; http routes `current_cover` GET
  `/image/cover/`, `upload_audio` POST `/audio/tmp/sdcard/…` with
  `max_body_bytes` 1 GiB, `playlist_remove` DELETE `/song_category_tree/`;
  data mutation `favorite_add`).
- **`queries.json` is never fetched by the client** (only mentioned as part of
  the release in `docs/gateway.md:22`); the reference mock 404s any other name
  under `/api/contract/` (`tests/e2e/mock-gateway.mjs:1112-1118`).
- The app's own `origins.json` is fetched **relative to the app root**, not
  under `/api/` (`src/gateway/release.ts:56-58,78-88`; packed from
  `release/origins.json`).

**On 404** (probe uses `Promise.allSettled`, `src/stores/connection.ts:141-144`):

- `compatibility.json` missing → `compatibility = null` → every connect ends
  `compatible: false` (`src/stores/connection.ts:208-210`) with notice
  `incompatible`; `controlsReady` is false (`src/stores/controls.ts:52-54`) so
  all device controls and guarded selection stay disabled
  (`src/stores/selection.ts:31-32` returns `unavailable`). Browsing still works.
- `commands.json` missing → catalog `null`: favorite-add hearts hidden
  (`src/views/trackRows.ts:64-67`), favorite-remove hidden (`trackRows.ts:54-62`),
  upload bound falls back to stock's 2 GiB−1 (`src/stores/imports.ts:66-70`),
  selection timeouts unavailable (already covered by `unavailable`).
- `origins.json` missing → `null` → `originAllowed()` false for every provider →
  no external source is ever offered (`src/stores/connection.ts:104-115`).

---

## 3. `/api/media/*`

All media routes are bodyless GETs (`tests/e2e/mock-gateway.mjs:1038-1039`);
the client reads them through `GatewayHttp.media()` (`src/gateway/http.ts:103-122`):
at most two in flight, `503` retried like other reads, and
**`404`, `403` and `204` all map to `null`** (missing file, refused path,
file without the asked-for cover/lyrics), any other non-2xx throws
(`src/gateway/http.ts:103-115`).

A file is addressed by its **absolute card path** (e.g.
`/tmp/sdcard/Album/01.flac`), each `/`-separated component percent-encoded;
the path must start with `/` (`mediaPath()`, `src/gateway/media.ts:41-48`).

| Route | Client function | Response |
| --- | --- | --- |
| `GET /api/media/audio/<path>` | `audioUrl()` builds the URL directly (`src/gateway/media.ts:50-53`) — never through `http.media()` | the audio bytes; **must answer HTTP byte ranges** (see §7) |
| `GET /api/media/cover/<path>` | `mediaCover()` (`src/gateway/media.ts:82-90`), URL builder `coverUrl()` (`media.ts:55-58`) | JPEG or PNG bytes (magic-checked, ≤ 8 MiB = `MAX_COVER_BYTES`, `src/gateway/artwork.ts:9-16`); anything else → treated as no cover |
| `GET /api/media/lyrics/<path>` | `mediaLyrics()` (`src/gateway/media.ts:105-110`) | text body; response header `x-lyrics-source: embedded` → embedded, **anything else → `sidecar`** (`media.ts:108`). Body decoded: strip UTF-8 BOM, strict UTF-8, else legacy `windows-1251` (`media.ts:92-103`) |
| `GET /api/media/info/<path>` | `mediaInfo()` (`src/gateway/media.ts:62-80`) | JSON `MediaInfo` (below) |
| `GET /api/media/current-lyrics` | `currentLyrics()` (`src/gateway/media.ts:112-121`) | text body of the lyrics stock prepared for the **currently playing** track (the file names no track); response header `x-lyrics-age` = age in seconds; missing/invalid/negative → `Infinity` (`media.ts:116-120`). Polled at 1.5 s/3 s/5 s while a track plays (`src/stores/lyrics.ts:72,112-121`) |

**`MediaInfo` JSON** (`src/gateway/media.ts:11-25,62-80`; example from
`tests/e2e/mock-collection.mjs:369-392`):

```json
{
  "path": "/tmp/sdcard/Forma - Inner Space/03 Inner Space.flac",
  "format": "flac",
  "bytes": 19800000,
  "durationMs": 180000,
  "sampleRate": 96000,
  "bitDepth": 24,
  "channels": 2,
  "bitRate": 4608,
  "cover": "embedded",
  "lyrics": "sidecar",
  "tags": { "title": "Inner Space", "artist": "Forma", "album": "Inner Space",
            "genre": "Ambient", "date": "2019-03-01" }
}
```

Parsing rules: `path` and `format` must be strings or the reply is a
`SyntaxError` (`media.ts:66`); `bytes` any number (else 0);
`durationMs`, `sampleRate`, `bitDepth`, `channels`, `bitRate` must be positive
integers or become `null` (`media.ts:60,71-75`); `cover` only
`"embedded"|"folder"`, `lyrics` only `"sidecar"|"embedded"`, else `null`
(`media.ts:76-77`); `year` is the leading 4 digits of `tags.date` within
1000..9999, else `null` (`media.ts:27-32,78`).

Status semantics (client view, `src/gateway/http.ts:103-107`):

- `204` — the file exists but has no cover / no lyrics → `null`
  (`tests/e2e/mock-collection.mjs:393,402`).
- `403` — the path is refused (outside the allowed roots) → `null`.
- `404` — no such file → `null` (a library row whose file vanished simply
  loses its cover/duration enrichment; `tests/e2e/mock-gateway.mjs:1056-1059`).
- Any other `4xx/5xx` throws and the calling enrichment step fails silently
  (kept state stays, e.g. `src/stores/enrichment.ts:160-170,220-235`).

`coverUrl()` is also used as a direct same-origin `<img>`/MediaSession URL for
the favicon (`src/layout/favicon.ts:10,20`) and the browser media session
artwork (`src/layout/mediaSession.ts:14,42`) — those must be plain GETtable
same-origin URLs (the page CSP forbids `blob:`/`data:` images,
`src/gateway/artwork.ts:1-6`).

---

## 4. `/api/stock/*`

Stock routes are proxied by `stockRead()`/`stockMutation()`
(`src/gateway/http.ts:124-154`): the URL is `/api/stock/<route>` with every
segment percent-encoded and **no query string** (`stockUrl()`,
`src/gateway/http.ts:249-256`); **parameters travel in headers**. Mutations
add `X-Disc-Token: <serial>` and a fresh `X-Disc-Request: <id>`
(`http.ts:140-154`; id format from `src/gateway/ids.ts`). Reads are serialized
and `503`-retried; non-2xx throws `HttpError` (there is **no** null-on-404 for
stock routes — callers must catch).

### 4.1 Routes the client actually calls

| Route | Method | Client code | Request | Expected response |
| --- | --- | --- | --- | --- |
| `/api/stock/song_category_tree/` | GET | `catalogPage()` (`src/gateway/catalog.ts:82-109`) | headers `type` (category, `catalog.ts:27-42`), `start-pos`, `num-max` (page 200, `catalog.ts:53,89`), optional `album`/`artist`/`style` (percent-encoded name, ≤255 bytes encoded, `catalog.ts:55-65,90-92`), `src_list_id` (`catalog.ts:93`) | JSON array of `{name: string, author?: string|null, pos?: int, count?: int}` (`catalog.ts:67-80`); header **`total-num` required** (integer ≥ 0; missing → the page is invalid, `catalog.ts:98-102`); optional `mark-pos` (current queue position, `-1` when none; must be `-1..total-1`, `catalog.ts:103-107`). Used for queue (`curlist/song`, `src/gateway/queue.ts:20-30`), all selection preflights (`src/gateway/selection.ts`), playlist editing (`src/gateway/playlists.ts`) |
| `/api/stock/image/cover/` | GET | `currentCover()` (`src/gateway/artwork.ts:18-25`) | none | bytes of the **current track's** cover; empty 200 = none; body labelled `application/json` by the reference (`tests/e2e/mock-gateway.mjs:1074-1080`); client magic-checks JPEG/PNG, ≤ 8 MiB |
| `/api/stock/dir/tmp/sdcard/<folder>/` | GET | `listFolder()` (`src/gateway/files.ts:46-78`) | headers `start-pos`, `num-max` (200); loop bounded at 5000 entries (`files.ts:15-17,65`) | JSON array of `{name, is_dir, is_image, is_cue, is_m3u}` (`files.ts:26-37`); header `total-num` **optional** — an empty/missing folder answers an empty 200 without a count (`files.ts:67-70`, `tests/e2e/mock-gateway.mjs:951-970`) |
| `/api/stock/dir/tmp/sdcard/<folder><Name>` | POST | `createFolder()` (`src/gateway/files.ts:83-108`) via `stockMutation` | token + request id headers | 200 with header `is-exist: 1|0`; `401/403/409/503` → not-sent; confirmed by re-reading the parent (`files.ts:92-107`) |
| `/api/stock/localdir/tmp/sdcard/<folder>/` | GET | `localRows()` (`src/gateway/folderSelection.ts:29-54`) | headers `start-pos`, `num-max` | JSON array of `{pos: int, name, is_dir, is_image, is_cue, is_m3u}`; `total-num` optional (`folderSelection.ts:33-51`). Positions are the ones `0100`/`0101` select with |
| `/api/stock/audio/tmp/sdcard/<rel path>` | POST | `uploadFile()` (`src/gateway/upload.ts:31-69`) | raw body (`Content-Type: application/octet-stream`), `X-Disc-Token`, `X-Disc-Request`, optional `X-Disc-Replace: trash`; 330 s timeout (`upload.ts:53-58`) | `201 {"path","bytes"}` matching what was sent = confirmed; `409` with `/exists|appeared/i` = exists; `400/403/409/413/503/507` = not-sent; anything else = uncertain, never retried (`upload.ts:35-47`). The gateway writes the file itself (hidden staging + rename), stock is not involved (`upload.ts:1-9`) |
| `/api/stock/custom_list_cmd/` | POST | `src/gateway/playlists.ts:104-122` (create/rename) | token + request id; headers `type: create|update`, `list_name` (encoded), `list_id` | 2xx = "sent" (confirmed by readback); `400/403/405/409/413/414/503` = not-sent (`playlists.ts:90-95`) |
| `/api/stock/add_custom_list/` | POST | `src/gateway/playlists.ts` (add members) | headers `type`, `dst_list_id`, source `type`/`album`/`artist`; JSON body of `[first,last]` position ranges | as above |
| `/api/stock/song_category_tree/` | DELETE | `src/gateway/playlists.ts` (remove playlist/favorite/playlist-track rows) | headers `type: custom|custom/song|love/song`, `src_list_id`, `delete_source: 0`; JSON body ranges; catalog-admitted per `fixtures/commands.json:124-140` | as above |

### 4.2 Playback / device / sound stock routes

**There are none.** Device playback control, queue selection, volume, modes,
seek, favorite-of-current, EQ and sound settings all go over the WebSocket as
FiiO records, not `/api/stock/*`:

- transport `0201`, select position `0100`, play source `0101`, seek `0103`,
  favorite `0104`, mode `0102`, read mode `0105`→`a102`, volume `0502`,
  settings `0501`→`a501`, now playing `0202`→`a202`,
  identity `0599`→`a599` (`src/gateway/controls.ts:6-13,98-102,142-149,166,182,208,250`,
  `src/gateway/session.ts:117`, `src/gateway/queue.ts:116`,
  `src/gateway/folderSelection.ts:106-109`);
- sound: gain `064a/0649`, balance `0712/0713`, filter `0603/0653`,
  DRE `0813/0812`, SPDIF `0824/0823` (`src/gateway/sound.ts:13-20`);
- EQ: preset `0639/0690`, master `0629/0630`, PEQ `0628/0678` (`src/gateway/eq.ts:5-7`);
- scan: `0622` with events `a60a`/`a622` (`src/gateway/scan.ts:1-7,42-56`).

A pure media server can leave **all** of these unimplemented: without a
WebSocket session `controlsReady` is false (`src/stores/controls.ts:52-54`),
every control press toasts "pair to control" / "no session"
(`src/stores/controls.ts:78-81`), and the player bar is hidden because no
track is ever observed (`src/stores/playback.ts:49-51`).

### 4.3 Degradation when stock routes 404

`stockRead` throws on non-2xx (`src/gateway/http.ts:126-135`); every caller
catches:

- Queue panel: `loadQueue()` catch → `status: 'failed'`
  (`src/stores/queue.ts:58-60`) — the sheet shows a failure state, the rest of
  the app is unaffected.
- Selection/preflight: reads inside the guarded sequence are wrapped; any error
  returns `'changed'`/`'not-sent'` and nothing is sent
  (`src/gateway/queue.ts:112-114`, `src/gateway/folderSelection.ts:96-99`).
- File manager: `listFolder` throwing leaves the view with an empty/failed
  listing (the view catches; the Card Files tab then offers nothing to move).
- Uploads: a `404` reply maps to `'uncertain'` (`src/gateway/upload.ts:46`)
  and the batch stops (`src/stores/imports.ts:193-195`) — but uploads can only
  start while a WebSocket session is connected and paired
  (`src/stores/imports.ts:167-180`), so on a WS-less media server the upload UI
  never reaches the network.
- `controlActive` gating is the only health-driven stock behaviour: a `true`
  flag stops `connect()` before any WebSocket (`src/stores/connection.ts:189-193`).

---

## 5. `WS /api/websocket`

URL: same-origin `ws(s)://<host>/api/websocket`; in a hosted build
`ws(s)://<gateway base>/api/websocket` (`src/gateway/address.ts:48-52`).

**Is it required?** No — not for boot or browsing. The app mounts and loads the
library over HTTP only (`src/App.vue:57-71`: `probeGateway()` →
`loadLibraryFacts()` → `loadCollection()`). The WebSocket is opened **only on
an explicit user action**: `ensureControl()` from a play press
(`src/views/ensureControl.ts:12-22`), the connection dialog, or the import
dialog (`src/layout/ImportDialog.vue:49`). If the socket fails to open or closes,
the notice becomes `closed_network` (or a mapped reason) and the page keeps
browsing the loaded/saved collection; the player bar simply never appears
(`src/stores/connection.ts:198-204,216-222`, `src/stores/playback.ts:82-85`).
**The app boots and browses fully without a working WebSocket.**

### 5.1 Handshake and frames

- On open the client immediately sends the identity handshake
  `0599` (payload `0000`) and expects `a599` within 4 s; the payload is the
  protocol identity (`src/gateway/session.ts:95-119`, esp. `:117`).
- Framing: **4 lowercase hex tag digits + 4 uppercase hex digits of the total
  UTF-8 byte length (header included) + payload**; max 65535 bytes
  (`src/gateway/record.ts:1-31`). Example: `0599000400 00` → `05990004 0000`.
- Client→gateway control frames (not records): `token:<serial>` sent once per
  session before mutations (`src/gateway/session.ts:135-146`), and
  `request:<fresh id>` immediately before every mutation record
  (`session.ts:162-179`).
- Reads are strictly serialized, one in flight, matched by expected tag
  (`session.ts:152-155,189-220`). A `0202` read left unanswered is "unknown"
  and keeps the session (`NoObservation`, `session.ts:58-59,208-216`); **any
  other unanswered read retires the session** (`session.ts:212-215`).
- The client never reconnects by itself (`docs/gateway.md:40-41`; the only
  retry is `resumeAfterReload()` for a tab that was connected before its own
  reload, `src/stores/connection.ts:165-180`).
- Close codes the client understands (`src/gateway/session.ts:26-39`):
  `1000` client, `1002` framing, `1007` malformed, `1008` not-admitted (or
  "credential" when it arrives before the first reply after a `token:` frame,
  `session.ts:252-254`), `1009` oversize, `1011` stock-ended, `1013` scanning
  ("try again later"). A **second owner** gets HTTP `409` on the upgrade; the
  client checks `controlActive` in health first and explains it
  (`docs/gateway.md:42-43`, `src/stores/connection.ts:189-193`).

### 5.2 What the client subscribes to (push handling)

Every received record is broadcast to listeners (`src/gateway/session.ts:222-243`):

- **`a202` now-playing** (reply to `0202` and unsolicited pushes,
  `docs/gateway.md:29-31`): JSON payload, partially mergeable —
  `{state: 0|1|2 (playing|paused|loading/end), playerflag: source flag,
  love: boolean, song: object-or-JSON-string}`; song fields
  `song_name, song_artist_name, song_album_name, song_file_path, pos_id,
  song_duration_time, song_sample_rate, song_encoding_rate, song_bit_rate,
  is_dsd, is_cue, is_m3u, m3u_file_path` (`src/gateway/playback.ts:32-59,61-127`;
  example from `tests/e2e/mock-gateway.mjs:277-302`). An empty payload (loading
  / final EOF) changes nothing; `state: 2` clears the song; partial records
  update the previous state (`playback.ts:94-109`). `playerflag` values:
  0 queue, 1 library, 2 artist, 3 album, 4 folder, 5 playlist, 6 favorites,
  7 artistAlbum, 8 genre, 10 genreTrack (`src/domain/playback.ts:6-27`).
- **`a103` position ticks** (hex ms, pushed ~1/s while playing):
  `src/stores/observations.ts:40-45`, example `tests/e2e/mock-gateway.mjs:258-263`.
- **`a102` play mode** (hex 0..4): `observations.ts:46-48`; read once at
  connect (`src/stores/connection.ts:214-215`).
- **`a60a`/`a622` scan events** (`000F` start, `0005` end, discovered count):
  `observations.ts:49-62`, `src/gateway/scan.ts:42-51`.
- On close, playback/observations reset to unknown (`src/stores/playback.ts:82-85`,
  `observations.ts:79-81`, `src/gateway/playback.ts:151`).

### 5.3 Minimum WebSocket for a connected state

To make the client consider itself "connected" (§6), the gateway must answer,
on the single owner socket: `0599`→`a599 <identity>`, `0501`→`a501
{"soc_version":<int>,"currentVolume":<0..120>}`, `0105`→`a102 0000`,
`0202`→`a202` (an empty payload is valid: "no track", `playback.ts:68-69`).
Everything else may stay unanswered (which retires sessions only when the
client itself sends those requests — it won't without user action on controls,
and controls are disabled while incompatible or unpaired).

---

## 6. Session / connect flow and pairing gating

### 6.1 What the app needs to consider itself connected

`connect()` (`src/stores/connection.ts:182-223`), in order:

1. `GET /api/health` → `controlActive` must be `false`, else notice
   `control_busy` and abort (`connection.ts:189-193`).
2. Open `WS /api/websocket` (5 s open timeout, `src/gateway/session.ts:96-115`),
   then the mandatory `0599`→`a599` handshake (`session.ts:117`).
3. Read `0501`→`a501`: JSON with `soc_version` (integer) and `currentVolume`
   (0..120) (`connection.ts:205-207`, `src/gateway/settings.ts:26-39`).
4. Compatibility: `isCompatible(compatibility, handshake, socVersion)` requires
   `compatibility.json` to exist and match — `schema===1`, `api===1`,
   `protocol_identity` 4 hex digits **equal to the `a599` payload**,
   `main_os_version` positive integer **equal to `soc_version`**,
   `profile_sha256` 64 hex digits (`src/gateway/release.ts:93-104`).
   A mismatch keeps the connection open but sets notice `incompatible` and
   `identity.compatible = false` (`connection.ts:208-211`).
5. `state.connection = 'connected'` (`connection.ts:211`); listeners fire:
   pairing (`src/stores/pairing.ts:17-31`), playback observation
   (`src/stores/playback.ts:76-88`), queue reset (`src/stores/queue.ts:64-76`),
   observations (`src/stores/observations.ts:36-82`), sound reset
   (`src/stores/sound.ts:22-29`).
6. One best-effort `0105`→`a102` read (errors ignored, `connection.ts:214-215`).

A failure anywhere → `disconnected` with notice `closed_not_admitted`
(`1008` after pairing) or `closed_network` (`connection.ts:216-222`).

### 6.2 Pairing / serial gating

- The only credential is the **player serial number**, kept in this browser's
  `localStorage` under `disc-player.serial` (`src/stores/pairing.ts:10-14`);
  it must match `/^[A-Za-z0-9]{6,32}$/` after dropping spaces
  (`src/domain/pairing.ts:4-9`). The UI: `PairingForm` inside the connection
  dialog (`src/layout/ConnectionDialog.vue:196`), the hosted address page
  (`src/views/HostedPlayer.vue`), and `ensureControl()` opens the dialog when
  no serial is stored (`src/views/ensureControl.ts:14-17`).
- On every session open, if a serial is stored **and the player is
  compatible**, the client sends `token:<serial>` (`src/stores/pairing.ts:17-23`,
  `src/gateway/session.ts:140-146`). The gateway does not acknowledge it; a
  `1008` close before the first answered request after the token is mapped to
  reason `credential`, and the client **forgets the serial at once**
  (`session.ts:252-254`, `pairing.ts:24-29`).
- Mutations need `pairing.paired`: WebSocket mutations refuse when unpaired
  (`src/gateway/session.ts:162-165`), and HTTP mutations/upload/favorite/
  store-change carry `X-Disc-Token` + `X-Disc-Request`
  (`src/gateway/http.ts:140-154,167-183,201-224`, `src/gateway/upload.ts:53-58`).
  The reference gateway answers `403 Token required` without it and `409` on a
  replayed request id (`tests/e2e/mock-gateway.mjs:123-130,973-976,989-992`),
  locking an address out after five wrong attempts (`docs/gateway.md:52-55`).
- **Reads and static files work without any pairing** (`docs/gateway.md:55-56`).
- The `snPairing` health flag is stored but never consulted (§1), so pairing
  gating is purely local: no stored serial → control actions open the dialog.

### 6.3 `CollectionGate.vue` (reachability gate, not pairing)

`src/views/CollectionGate.vue` wraps every collection view:

- `connection.gateway === false` and no saved copy → welcome screen with
  `ConnectCard` ("connect your player") on the card build, or `HostedPlayer`
  (gateway address form) on the hosted build (`CollectionGate.vue:60-69`).
- `library.status === 'failed'` with no rows → "collection unavailable" +
  Refresh (`CollectionGate.vue:70-77`).
- A saved offline copy is shown with an `OfflineNotice` and a retry that re-probes
  and reloads (`CollectionGate.vue:33-44,84-90`).
- Boot: `App.vue:57-71` probes the gateway; on success loads facts + collection;
  on failure falls back to the saved IndexedDB copy (`src/stores/library.ts:234-243`).

### 6.4 Satisfying it locally (pure media server, no device)

Two levels, both supported by the client:

- **Browse-only (no WebSocket at all):** serve `GET /api/health` with
  `{"api":1,"controlActive":false,"media":true}`, the `/api/data/*` queries of
  §2 and `/api/media/*` of §3. The app boots, browses, plays in the browser
  (§7). Controls stay hidden/disabled because no session ever opens. Serve
  `/api/contract/compatibility.json` + `commands.json` if you want the
  catalogs to load (they only matter for control/upload gating, §2.3).
- **Fully "connected" (fake owner):** additionally serve `WS /api/websocket`
  answering `0599`→`a599` with the identity you put in `compatibility.json`
  (`protocol_identity`, e.g. `0306`), `0501`→`a501` with the matching
  `soc_version` (`main_os_version`, e.g. `257`) and any `currentVolume`,
  `0105`→`a102`, `0202`→`a202` (empty payload OK). Fixtures to copy:
  `tests/e2e/fixtures/compatibility.json` (`protocol_identity: "0306"`,
  `main_os_version: 257`) and `tests/e2e/fixtures/commands.json`. Accept any
  serial matching `/^[A-Za-z0-9]{6,32}$/` in `X-Disc-Token` / `token:` (the
  mock accepts `00000000000000`, `tests/e2e/mock-gateway.mjs:43-45`); reject
  mutations without it. The reference mock gateway
  (`tests/e2e/mock-gateway.mjs`) is a complete working example of this contract.

---

## 7. Audio playback path (browser)

- **The `<audio>` element:** one lazily-created `HTMLAudioElement` per page in
  `stores/browser.ts` (`element()`, `src/stores/browser.ts:145-184`:
  `preload='auto'`, volume 0..1 mapped from the player scale, `crossOrigin=
  'anonymous'` **only in the hosted build** so the visualizer's Web Audio
  analyser can hear it, `browser.ts:149`).
- **How `src` is set:** exclusively through `audioUrl(path)` =
  `/api/media/audio/<percent-encoded card path>` (`src/gateway/media.ts:50-53`).
  Grep shows the only two call sites are `load()` (`src/stores/browser.ts:198-199`)
  and `primeBrowser()` (`browser.ts:268`) — `audioUrl()` is the **only entry**
  to audio. `load()` also sets `currentTime = (cueOffsetMs + positionMs)/1000`
  for CUE tracks (`browser.ts:200`).
- **Range requests:** the element seeks by assigning `currentTime`
  (`browser.ts:200,352`), which makes the browser issue `Range: bytes=…`
  requests; the route must therefore answer byte ranges. The contract comment
  says "the service answers byte ranges" (`src/gateway/media.ts:50`); the
  reference answers `200` + `Accept-Ranges: bytes` without a Range header,
  `206` + `Content-Range` with one, and `416` past the end
  (`tests/e2e/mock-gateway.mjs:805-817`). A plain full-body `200` also works
  for playback start but breaks efficient seeking.
- **What switches the UI to browser playback:** `output.side` (`'disc'` |
  `'browser'`, default `'disc'`, not persisted, `src/stores/output.ts:16-24`).
  The bar's switch calls `switchSide()` (`src/stores/handoff.ts:52-57`):
  - to browser: `primeBrowser()` starts the element **muted inside the user
    click** (`handoff.ts:59-72`, `browser.ts:258-270`), the queue is read and
    the player is paused with confirmation through the WebSocket
    (`pausePlayer()`, `src/stores/controls.ts:121-133` — needs session +
    pairing), then `playInBrowser()` loads the queue and unmutes
    (`handoff.ts:127-132`, `src/stores/browser.ts:290-319`).
  - play presses route by the side: `playFrom()` plays in the browser directly
    when `output.side === 'browser'` (`src/views/playAlbum.ts:25-37`), building
    the queue from the in-memory library (`src/stores/browserTargets.ts:61-133`).
- **Gateway/stock calls needed for browser playback:** only
  `GET /api/media/audio/…`. Queue construction for album/artist/genre/library/
  playlist targets uses the already-loaded library; folder/list targets read
  `GET /api/card/folder/…` or `GET /api/lists/…`, and a `404` there simply
  refuses that target (`browserTargets.ts:108-130`). Optional play reporting
  `POST /api/history` happens only when `connection.history`,
  `connection.historyWrites !== null` and a pairing token exist
  (`src/stores/browser.ts:126-143`); a `201` triggers a history reload.
- **Failure semantics:** decode error → the row is skipped, next track
  (`browser.ts:170-182`); network error (the player/gateway went away) →
  playback stops with a toast, never auto-advances (`browser.ts:173-177`);
  unplayable formats are filtered by `canPlayType` up front
  (`browser.ts:186-190,253-256`).
- A play "counts" after 30 s or half the track past 5 s
  (`src/domain/history.ts:209-216`), then is reported once, never retried
  (`src/stores/browser.ts:106-124`).

---

## 8. Uploads and card-management routes

All of these are **service-owned** routes read through `serviceRead()`
(`404`/`403` → `null`, `src/gateway/http.ts:185-197`) or changed through
`serviceChange()` (adds `X-Disc-Token` + fresh `X-Disc-Request`,
`http.ts:199-224`). They are safe to leave unimplemented (`404`) — every
consumer null-checks and hides the feature.

| Route(s) | Client | Gate | 404 behaviour |
| --- | --- | --- | --- |
| `POST /api/stock/audio/tmp/sdcard/<rel>` (upload; `Content-Type: application/octet-stream`, `X-Disc-Token`, `X-Disc-Request`, optional `X-Disc-Replace: trash`; confirm = `201 {"path","bytes"}` matching) | `src/gateway/upload.ts:31-69`, flow in `src/stores/imports.ts:167-201` | paired + connected session (`imports.ts:167-180`); upload bound from `commands.json` `http[upload_audio].max_body_bytes` (`imports.ts:66-70`) | unreachable without a session; with a session a `404` reply = "uncertain", batch stops, never retried (`upload.ts:44-46`, `imports.ts:193-195`) |
| `GET /api/card/folder/<encoded folder parts>` (one folder: `{entries:[{name,dir,kind,bytes,…}], truncated}`), `GET /api/card/tree` (whole card: `{root, entries:[{path,dir,kind,bytes,format,sampleRate,bitDepth,channels,bitRate,durationMs,year}], folders, bytes, truncated}`) | `src/gateway/card.ts:19-50,69-107` | combined-009 image (`health.historyWrites !== null` detects it, `src/views/CardFilesView.vue:68`, `src/views/CardView.vue:140`) | `null` → folder listing falls back to stock `GET /api/stock/dir/…` (`src/gateway/files.ts:52-57`), Card State walk reports unavailable; browser folder-play refuses the target (`src/stores/browserTargets.ts:108-110`) |
| `GET /api/trash`, `POST /api/trash` `{path}`, `POST /api/trash/<id>/restore`, `DELETE /api/trash/<id>`, `DELETE /api/trash`, `GET /api/card/leftovers`, `POST /api/card/leftovers/trash` | `src/gateway/trash.ts:10-51` | `health.trash` (`src/stores/trash.ts:39`) | `null` → Trash tab hidden / "unavailable" note (`src/views/CardTrashView.vue:50-52`) |
| `GET /api/store/<collection>/records?limit&offset[&since=<sec>][&order=updated&desc=1]`, `PUT /api/store/<collection>/record`, `DELETE /api/store/<collection>/record?<key fields>` | `src/gateway/store.ts:26-84`, snapshot logic `src/stores/storeSnapshot.ts:48-115` | `health.store` (each store, §1) | `null` → collection treated as absent; feature off. `since` unsupported → answer `400` ("unknown parameter") and the client remembers and reads whole (`storeSnapshot.ts:74-79`) |
| `GET /api/lists[/<scope>]`, `GET/PUT/DELETE /api/lists/<scope>/<name>` (M3U lists; `PUT` body `{"entries":[…]}`) | `src/gateway/lists.ts:30-104` | `health.store` + `health.externalLists` for automatic playlists (`src/stores/autoPlaylists.ts:114,315`) | `null` → lists unavailable; ListView refuses; browser list-play refuses |
| `POST /api/favorites/<songId>` (bodyless; `X-Disc-Token` + `X-Disc-Request`; `200` = confirmed, `503` = scanning) | `src/gateway/http.ts:166-183`, action `src/stores/controls.ts:252-287` | `health.favoriteAny` + `favorite_add` in `commands.json` `data[]` + paired (`src/views/trackRows.ts:64-73`) | not reachable when gated off; a non-200 → "unconfirmed" toast, never retried |
| `GET /api/history` → `{records:[{v,t,path,title?,s,ctx:{type,count,hash,album,artist,genre,folder}}], truncated}`, oldest first; `POST /api/history` `{path, seconds, title?, ctx?}` → `201` | read `src/gateway/http.ts:161-164` + `src/domain/history.ts:150-177`; write `src/stores/browser.ts:126-143` | `health.history` / `historyWrites` | `404` → `optional()` returns null → history store falls back to stock data queries (`src/stores/history.ts:110-122`); POST gated off is simply never sent |
| `GET /api/device` (live facts: output/battery/card) | `src/gateway/http.ts:156-159`, `src/stores/device.ts:14-22` | none (optional route) | `404` → `null`, facts stay unknown |
| `GET /api/about` (diagnostics document) | `src/stores/about.ts:16`, parsed by `src/domain/about.ts:41-91` | none | `404` → `null`, About section shows nothing |

---

## 9. Build-time configuration and router

- **`import.meta.env.VITE_HOSTED`** — the only custom env var the runtime reads:
  `hosted = VITE_HOSTED === '1'` (`src/gateway/address.ts:12`). When hosted,
  the gateway base defaults to `http://ingenic.local:7870` and is user-editable
  (`address.ts:13,31,36-43`), every API path gets the base prefix
  (`address.ts:45-46`), fetches declare `targetAddressSpace: 'local'`
  (`address.ts:54-58`), the WebSocket URL is rebuilt from the base
  (`address.ts:48-52`), audio uses `crossOrigin='anonymous'`
  (`src/stores/browser.ts:148-149`) and the unreachable screen becomes the
  address form (`src/views/CollectionGate.vue:62-65`, `src/views/HostedPlayer.vue`).
  The card build (`VITE_HOSTED` unset) keeps everything same-origin relative.
- **`import.meta.env.DEV`** — decides where the app's `origins.json` lives
  (site root in dev, one level above the module in a build,
  `src/gateway/release.ts:56-58`).
- **Vite build** (`vite.config.ts`): `base: './'` (relative asset URLs, the app
  is served at `/` and `/apps/Disc%20Player/`), `assetsInlineLimit: 0` (no
  `data:` URLs — the page CSP forbids them), `modulePreload.polyfill: false`,
  target `es2022` (`vite.config.ts:24-38`, `docs/architecture.md:237-245`).
  Dev proxy: env var `DISC_GATEWAY` proxies `/api` (including WebSocket) and
  `/origins.json` to a real gateway, rewriting `Origin` (`vite.config.ts:5-22,29,39`);
  `npm run dev:mock` runs `scripts/dev-mock.mjs` against
  `tests/e2e/mock-gateway.mjs`.
- **Router mode:** `createWebHashHistory()` (`src/router.ts:6,66-71`) — all
  navigation state lives in the URL hash (`#/albums`, `#/album/<name>/<artist>?`),
  because the gateway serves only `/` and release files and has no history
  fallback (`src/router.ts:1-5`, `docs/architecture.md:252-254`). A media
  server needs no rewrite rules beyond serving `index.html` at `/`.

---

## 10. External (non-gateway) fetches

All external providers are **opt-in**: the owner allows each in Settings, the
choice is persisted in the store's `external_sources` collection (requires
`health.store`, `src/stores/externalSources.ts:190-222`), and the release's
`origins.json` must name the origin for the page policy to allow it at all
(`originAllowed()`, `src/stores/connection.ts:104-115`;
`release/origins.json:5-81`). None of them touches the gateway except through
the store collection above; a gateway that ignores them entirely loses nothing
core (search: `docs/architecture.md:89-148`).

- **MusicBrainz** (`https://musicbrainz.org`) — release/artist/recording metadata search, paced to 1 req/s (`src/gateway/musicbrainz.ts`).
- **Cover Art Archive** (`https://coverartarchive.org`, redirecting to `archive.org` / `*.archive.org`) — album front covers by MusicBrainz release id (`src/gateway/coverart.ts`).
- **LRCLIB** (`https://lrclib.net`) — synchronised lyrics by artist/title/album/duration, plain GETs (`src/gateway/lrclib.ts`).
- **lrc.red** (`https://lrc.red`) — lyrics with word timings: full-text search, then the hit's LRC (`src/gateway/lrcred.ts`).
- **fanart.tv** (`https://webservice.fanart.tv`, images from `https://assets.fanart.tv`) — artist photos/backgrounds and album covers by MusicBrainz id, needs the owner's personal API key (`src/gateway/fanart.ts`, `release/origins.json:51-60`).
- **Wikimedia** (`https://www.wikidata.org`, `https://commons.wikimedia.org`, `https://upload.wikimedia.org`, `https://thumb.wikimedia.org`) — artist photo via Wikidata P18, Commons image info and thumbnail bytes (`src/gateway/wikimedia.ts`, `release/origins.json:31-50`).
- **ListenBrainz** (`https://api.listenbrainz.org`, `https://labs.api.listenbrainz.org`) — similar artists and most-listened recordings by MusicBrainz id; user token optional (`src/gateway/listenbrainz.ts`, `release/origins.json:71-80`).
- **AutoEq via jsDelivr** (`https://cdn.jsdelivr.net`) — headphone EQ corrections at a pinned revision, read on click only (`src/gateway/autoeq.ts`, `release/origins.json:61-65`).

---

## 11. Host Books API and OPDS (fiio-disc-host extension)

The Host app owns a shared, player-side book catalog built from the selected
HTTP share (the same folder and access rules as `/files`). It is available as
soon as the Host starts, before any browser opens the web app. The catalog
scans `.epub`, `.fb2` and `.pdf` files inside the configured book folders
(`/api/host/state` `settings.bookFolders`, default `["/Books"]`), with bounded
depth, file count and parser memory. Metadata is read from EPUB and FB2;
PDF and damaged files fall back to the file stem. Original files are never
modified.

Catalog edits and manual grouping are stored atomically on the card in
`<share>/.fiio-disc-host/books.json`, scoped to the share. IDs are independent
of editable text: book IDs (`bk-<16 hex>`) and file IDs (`bf-<16 hex>`) are
derived from the canonical share path and survive rescans and restarts.

### 11.1 Books API

All routes require the Host access password when it is set, and only resolve
IDs present in the current catalog.

- `GET /api/books` (optional `?refresh=1`) → JSON:

```json
{
  "root": "/",
  "folders": ["/Books"],
  "revision": 1,
  "truncated": false,
  "books": [{
    "id": "bk-0123456789abcdef",
    "title": "The Quiet Meridian",
    "authors": ["Ada Examples"],
    "series": "Meridian",
    "seriesIndex": 2,
    "language": "en",
    "description": "…",
    "hasCover": true,
    "coverUrl": "/api/books/book/bk-0123456789abcdef/cover",
    "updatedAt": 1790000000,
    "files": [{
      "id": "bf-0123456789abcdef",
      "name": "The Quiet Meridian.epub",
      "path": "/Books/The Quiet Meridian.epub",
      "format": "epub",
      "mediaType": "application/epub+zip",
      "size": 12345,
      "downloadUrl": "/api/books/files/bf-0123456789abcdef/download"
    }]
  }]
}
```

  Only files that exist on the card are returned. `updatedAt` is the latest
  file mtime in seconds. `coverUrl` is present when `hasCover` is true. A scan
  indexes at most 1000 book files (`BOOKS_MAX_FILES`); when more are found,
  `truncated` is `true`, extra files are omitted, and the web UI shows a
  notice that books are missing from the list and OPDS catalog.
- `GET /api/books/book/<bookId>` → the same book object, or `404`.
- `PUT /api/books/book/<bookId>` with a JSON object containing any of
  `title` (non-empty string), `authors` (array of strings), `series`
  (string or null), `seriesIndex` (number or null), `language` (string or
  null), `description` (string or null). Missing fields keep their value;
  `null` clears an optional field. Returns the updated book object. `400`
  for invalid JSON/values, `404` for an unknown book, `500` if persistence
  fails.
- `POST /api/books/book/<bookId>/attach` with `{"fileId":"bf-…"}` moves that
  catalog file (and its format) under `<bookId>`. Returns the updated target
  book object; `404` for unknown book or file.
- `POST /api/books/book/<bookId>/detach` with `{"fileId":"bf-…"}` splits that
  file into its own book without deleting it. Returns the updated source book
  object (the detached file is a new book in the next `GET /api/books`).
  `409` when it is the book's only file.
- `GET /api/books/book/<bookId>/cover` → cover image bytes (`image/jpeg` or
  `image/png`) from the book's EPUB/FB2 files, or `404` when there is no
  usable art.
- `GET`/`HEAD /api/books/files/<fileId>/download` → the file bytes with
  byte-range support, `Content-Type` from its format and
  `Content-Disposition: attachment`. `404` when the file no longer exists.

Default grouping puts matching file stems in the same directory across
different formats under one book; conflicting parsed metadata (different
titles/authors) keeps ambiguous editions apart. New files join an existing
group with the same directory/stem; manual attach/detach assignments are
honoured on later scans.

### 11.2 OPDS 1.2

Served by the same HTTP server (HTTP mode) under `/opds/`, with the same
Basic-auth password and selected share. OPDS routes are read-only (`GET`/`HEAD`;
other methods get `405`). Links are relative (`/opds/…`) so the current host,
port and custom port work unchanged.

- `GET /opds/` — navigation feed (`application/atom+xml;profile=opds-catalog;kind=navigation`)
  linking All books (`/opds/all`), Authors (`/opds/authors`) and Series
  (`/opds/series`).
- `GET /opds/all?page=N` — acquisition feed (kind=acquisition), 50 books per
  page, stable `urn:fiio-disc-host:book:<bookId>` IDs, `updated` RFC 3339
  timestamps, `<author><name>`, `dc:language`, `dc:description`, optional
  `rel="http://opds-spec.org/image"` and `image/thumbnail` cover links and
  one `rel="http://opds-spec.org/acquisition"` link per file with its MIME
  type and byte `length`. `rel="first|last|previous|next|self"` links paginate.
- `GET /opds/authors?page=N` — navigation feed of authors, each linking to
  `/opds/author?name=<percent-encoded>&page=N` (acquisition feed, paginated).
- `GET /opds/series?page=N` — navigation feed of series, each linking to
  `/opds/series-books?name=<percent-encoded>&page=N` (acquisition feed,
  paginated).
- `GET /opds/cover/<bookId>` — cover bytes (only if the book has art).
- `GET /opds/download/<fileId>` — file bytes via the same streaming/Range
  path as the API; only IDs in the current catalog resolve.

XML text and attributes are escaped; URL query values percent-encode UTF-8
(including Cyrillic and XML punctuation). Malformed or missing metadata still
produces an entry with the filename-derived title.

**Conversion scope:** this iteration serves existing variants only. There is
no converter on the player. A future converter can register a successful
output as another file/variant through the attach contract without changing
book IDs.

---

## Appendix A — minimum viable pure-media-server surface (summary)

Required for boot + browse + browser playback:

1. `GET /api/health` → `{"api":1,"controlActive":false,"readOnly":false,"media":true}` (§1).
2. `GET /api/data/system_settings`, `/library_summary`, `/tracks`, `/favorites`,
   `/playlists`, `/playlist_tracks`, `/recently_played`, `/most_played`,
   `/queue_state`, `/queue`, `/resume_point` in the `DataResult` envelope (§2).
   `queue_state`/`queue`/`resume_point` may 404/empty — the client degrades.
3. `GET /api/media/audio/<path>` with byte-range support (§3, §7);
   `/info`, `/cover`, `/lyrics` (and `/current-lyrics` if you ever serve a
   device) with the `204/403/404 → absent` semantics (§3).
4. Static files: `index.html` + hashed assets at `/` (relative URLs), and the
   app's `origins.json` next to them (§9).

Everything else may be `404`: `/api/contract/*` (controls stay incompatible-off,
§2.3), all `/api/stock/*` (§4), `WS /api/websocket` (§5 — the app boots and
browses without it), `/api/device`, `/api/about`, `/api/history`,
`/api/favorites/*`, `/api/store/*`, `/api/trash*`, `/api/card/*`, `/api/lists/*`
(§8), and no external provider will be offered without `origins.json` entries
plus owner opt-in (§10).

A complete reference implementation of this exact contract, usable as a test
double, is `tests/e2e/mock-gateway.mjs` + `tests/e2e/mock-collection.mjs` in
the client repository.
