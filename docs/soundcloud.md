# SoundCloud integration contract

This document fixes the Host HTTP contract, the upstream SoundCloud request
shapes and the synthetic fixtures used by the C and TypeScript stages. The
scope matches the YouTube module: search tracks, resolve a track link, prepare
a download and save an M4A on the card. There is no browser streaming, no
OAuth, no likes/library sync and no user account.

The Host performs every external HTTPS request through libcurl: SoundCloud web
pages, the public `api-v2` endpoints, artwork and the playback CDN. The browser
only talks to the same-origin Host endpoints below, receives the track in
bounded parts, assembles a normal M4A without re-encoding, writes tags and
uploads the result with the usual `uploadFilesToCard` path. The Host never
keeps a whole track in RAM and the device does not need Python or ffmpeg.

## User flow, scope and limitations

- Open **Music → SoundCloud** (`#/soundcloud`), or use **Search SoundCloud
  for “…”** in the search palette / search page, which opens the same screen
  with `?q=`. Type a song or artist name, or paste a public track link
  (`https://soundcloud.com/<artist>/<track>`), and press Search.
- Search results can be paged with **Load more** (duplicates are dropped by
  track id). Each playable row has a download button that adds the track to
  the SoundCloud queue; unavailable rows explain why and keep the button
  disabled.
- The queue downloads one track at a time: prepare → sequential parts →
  assemble M4A → optional cover → tags → upload to the card → optional cover
  sidecar → library refresh. The saved file is
  `<music import folder>/SoundCloud/<artist> - <title> [<id>].m4a` (default
  `/Music/SoundCloud`), with title/artist/album (`SoundCloud`) and the
  embedded cover; the per-track cover sidecar is written next to it.
- **No settings are required**: no mirrors, keys or accounts. The browser only
  calls the same-origin Host routes; the Host on the Disc performs all
  SoundCloud/CDN HTTPS requests.
- **Requirements and limitations**:
  - the Disc needs working internet access (DNS, HTTPS, CDN) and a Host build
    with the SoundCloud routes (`/api/soundcloud/*`); an older Host answers
    `404` and the screen shows the “update the Host” message;
  - it relies on SoundCloud's **unofficial public web API** without keys or
    OAuth (the `client_id` is scraped from the public web-player JS and cached
    in Host RAM); SoundCloud can change it at any time, and client-id
    bootstrap may break until the Host is updated;
  - there is **no browser playback/streaming**, no OAuth login, no likes,
    library sync, playlists or user account features;
  - not every track is downloadable: `unavailableReason` marks blocked/geo/Go+
    tracks (`blocked`), DRM-only tracks (`drm`), snipped 30-second previews
    (`preview_only`) and tracks without AAC HLS audio (`no_audio`);
  - the card write starts only after the whole track is downloaded and
    assembled; cancellation or a failed part never leaves a partial audio
    file, and the Host session is always closed;
  - errors are surfaced per operation: search/resolve errors in the results
    area (with `retryAfterSec` on rate limits), download failures in the queue
    item (auto-retried for transient 429/5xx/network errors, with manual retry
    and **Retry failed** for terminal failures);
  - the Host must stay reachable while downloading; the track link is resolved
    by the Host, not the browser.
- Details of the contract, endpoints and error codes are below; offline tests
  including the end-to-end Playwright spec are listed under **Tests**.

## Host HTTP API

All endpoints are under `/api/soundcloud/` on the Host, use the same Basic
authentication as the other `/api/*` routes when a PIN is enabled, and accept
`GET` only, except `DELETE /api/soundcloud/session` which closes a session.
Wrong methods return `405` `{"code":"method_not_allowed"}` with an `Allow`
header. Query values are UTF-8, percent-encoded (`+` decodes as a space);
unknown, repeated, empty or malformed percent-encoded parameters and invalid
UTF-8 are rejected with `400` `{"code":"bad_request"}` before any upstream
request. All responses carry `Cache-Control: no-store`. JSON responses are
UTF-8 with `Content-Type: application/json; charset=utf-8`; `part` and `cover`
return raw bytes.

### Types

`Track` (exact seven keys):

```json
{
  "id": "1000001",
  "title": "Daylight Test Tone",
  "artist": "Synthetic Artist",
  "permalink": "https://soundcloud.com/synthetic-artist/daylight-test-tone",
  "durationMs": 25000,
  "hasCover": true,
  "unavailableReason": null
}
```

- `id`: upstream numeric track id as a decimal string without leading zeros.
- `title`: track title, non-empty.
- `artist`: uploader `user.username` (not `publisher_metadata.artist`).
- `permalink`: canonical public track URL (`permalink_url`).
- `durationMs`: upstream `duration` in milliseconds (integer; not
  `full_duration`).
- `hasCover`: true only when upstream `artwork_url` is a non-empty HTTPS URL.
  The user avatar is not a track cover.
- `unavailableReason`: `null` when the track can be prepared, otherwise one
  of the stable strings below. Clients treat any non-null value as
  unavailable, including a future unknown string.

| `unavailableReason` | Meaning |
| --- | --- |
| `blocked` | `policy == "BLOCK"` or `streamable == false` |
| `drm` | only DRM/encrypted transcodings are offered |
| `no_audio` | no usable AAC MP4 HLS transcoding (empty/missing media) |
| `preview_only` | only snipped 30-second preview transcodings are available |

`Page`:

```json
{
  "items": [
    {
      "id": "1000001",
      "title": "Daylight Test Tone",
      "artist": "Synthetic Artist",
      "permalink": "https://soundcloud.com/synthetic-artist/daylight-test-tone",
      "durationMs": 25000,
      "hasCover": true,
      "unavailableReason": null
    }
  ],
  "nextOffset": 2
}
```

- `items`: zero or more `Track` values, in upstream order. Non-track upstream
  collection entries are skipped.
- `nextOffset`: the integer to pass as `offset` for the next request, or
  `null` when there is no next page. It comes from the upstream `next_href`
  query parameter `offset`; no `next_href` means `null`.

`Prepared` (exact five keys):

```json
{
  "session": "fixture-session-0001",
  "quality": "aac_160k",
  "partCount": 4,
  "durationMs": 25000,
  "hasInit": true
}
```

- `session`: opaque server-generated identifier (not an upstream token or
  signed URL).
- `quality`: selected upstream preset, for example `aac_160k` or `aac_96k`.
- `partCount`: total number of parts, including the init part when
  `hasInit` is true.
- `durationMs`: upstream track `duration` in milliseconds.
- `hasInit`: true when part `0` is an fMP4 init segment that must be
  prepended to the remaining parts; false when part `0` is already the first
  media segment (for example ADTS).

Part layout:

| `hasInit` | Part 0 | Parts `1..partCount-1` |
| --- | --- | --- |
| `true` | init segment (`ftyp` + `moov`) | media segments (`moof` + `mdat` in the observed service) |
| `false` | first media segment | the remaining media segments |

Every valid session has `partCount >= 1` and part indices
`0 .. partCount - 1`. Concatenating all parts in index order produces the
bytes the browser turns into the M4A.

`Error` (exact one or two keys):

```json
{ "code": "rate_limited", "retryAfterSec": 7 }
```

`code` is a non-empty string; `retryAfterSec` is a positive integer in
seconds and is present on `rate_limited` and may be present on retryable
`upstream_unavailable`. No other fields are required; clients ignore unknown
fields.

### Endpoints

#### `GET /api/soundcloud/search?q=<query>&offset=<int>`

- `q` is required after trimming, 1–200 valid UTF-8 characters.
- `offset` is optional, decimal, non-negative, default `0`, accepted range
  `0..100000`.
- The Host requests upstream page size 20 (`limit=20`, `offset=<offset>`,
  `linked_partitioning=1`) and returns `Page` with `200`.
- Missing/blank/too-long/invalid-UTF-8 `q` or malformed/out-of-range `offset`
  returns `400` `{"code":"bad_request"}` before any upstream request.
- Upstream rate limit returns `429` with `retryAfterSec`; transport/timeout
  or upstream 5xx returns `502` `upstream_error` or `503`
  `upstream_unavailable` (the latter may carry `retryAfterSec`).
- A failed page does not invent items; clients keep already received pages.

#### `GET /api/soundcloud/resolve?url=<encoded track url>`

- `url` is required and must be a canonical public `https://` track URL of
  the form `https://soundcloud.com/<user>/<slug>` (`www.soundcloud.com` and a
  single trailing slash are accepted; the host is normalized to
  `soundcloud.com`). Query/tracking parameters and fragments are discarded.
  Profiles, `/sets` playlists, extra or secret path segments
  (`/<user>/<slug>/s-...`), `secret_token` query parameters,
  `on.soundcloud.com` short links and other hosts/schemes/ports/userinfo are
  rejected before any upstream request. Anything rejected, or a resolved
  object whose `kind` is not `"track"` (playlist, user, ...), returns `400`
  `{"code":"unsupported_url"}`.
- A successful resolve returns `Track` directly with `200`, including a
  track whose `unavailableReason` is non-null.
- Upstream not found returns `404` `{"code":"not_found"}`.

#### `GET /api/soundcloud/prepare?id=<track id>`

- `id` is required: 1–20 decimal digits matching the `Track.id` string.
- The Host reads fresh track details (`GET /tracks/{id}`), chooses an AAC MP4
  HLS transcoding, resolves its signed playlist URL and parses the HLS
  playlist. A track with non-null `unavailableReason`, or with no usable
  non-snipped AAC HLS transcoding, returns `422` `{"code":"unavailable"}`.
- Selection preference: non-snipped `format.protocol == "hls"` with
  `format.mime_type` containing `mp4a.40.2`; prefer preset `aac_160k`, then
  `aac_96k`, then the highest bitrate `aac_<n>k`. `abr_*` adaptive playlists
  are ignored. A track that only offers `snipped == true` transcodings is
  `preview_only`.
- Response `200` is `Prepared`. `durationMs` is the upstream `duration` (for
  the fixture track 25000 ms even though individual `#EXTINF` values may
  round to a slightly different sum).
- Sessions live in Host memory only, hold playlist segment URLs and track
  metadata (no audio payload), expire after 30 minutes of inactivity and are
  capped to a bounded number of entries (evict least recently used). A
  missing or expired session returns `404` `{"code":"session_not_found"}`;
  the client calls `prepare` again.
- Unknown track id returns `404` `{"code":"not_found"}`. Malformed `id`
  returns `400` `{"code":"bad_request"}`.

#### `GET /api/soundcloud/part?session=<id>&index=<int>`

- `session` is a `Prepared.session` string; `index` is an integer in
  `0 .. partCount - 1`.
- Response `200` is the raw part bytes with
  `Content-Type: application/octet-stream` and `Cache-Control: no-store`.
  Part `0` is the init segment when `hasInit` is true. Each part is fetched
  from the signed CDN URL by the Host with libcurl; parts are not retained as
  a whole track in memory.
- Unknown/expired `session` returns `404` `{"code":"session_not_found"}`.
  Malformed or out-of-range `index` returns `400` `{"code":"bad_request"}`.
  Upstream CDN failures return `502` `upstream_error` or `503`
  `upstream_unavailable`; the part is not consumed, so the client may retry
  the same index. If the signed upstream playback URL is rejected as expired
  (upstream `401`/`403`/`410`), the Host drops the session and returns `410`
  `{"code":"session_expired"}`; the client starts again with `prepare`.
- A part size is bounded (target limit 8 MiB); an unexpectedly larger part
  returns `502` `{"code":"upstream_error"}`.

#### `GET /api/soundcloud/cover?id=<track id>`

- `id` has the same rules as `prepare.id`.
- Returns the cover image bytes with `200` and the upstream image type
  (`image/jpeg` or `image/png`). Covers are bounded to 4 MiB.
- Track without `hasCover` returns `404` `{"code":"no_cover"}`. Unknown track
  id returns `404` `{"code":"not_found"}`. Upstream failures use
  `502`/`503` as above.

#### `DELETE /api/soundcloud/session?session=<id>`

- `session` is required (1–128 decoded bytes); missing/empty/oversized or
  unknown query parameters return `400` `{"code":"bad_request"}`.
- Removes the prepared session and returns `204` with an empty body and
  `Cache-Control: no-store`. Unknown or already-closed session ids are
  idempotent and also return `204`. An in-flight part transfer keeps its own
  reference until it finishes.

### Error codes

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | missing/malformed query parameter, bad `offset`/`id`/`index` |
| 400 | `unsupported_url` | `resolve` URL not an allowed SoundCloud track URL or resolved kind is not a track |
| 404 | `not_found` | upstream track/URL does not exist |
| 404 | `no_cover` | requested track has no `artwork_url` |
| 404 | `session_not_found` | unknown or expired `part` session |
| 405 | `method_not_allowed` | wrong HTTP method for a SoundCloud route |
| 410 | `session_expired` | upstream rejected the session's signed playback URL (`401`/`403`/`410`); restart with `prepare` |
| 422 | `unavailable` | `prepare` on a track with a non-null `unavailableReason` or no usable AAC HLS |
| 429 | `rate_limited` | upstream 429 or Host pacing; `retryAfterSec` present |
| 502 | `upstream_error` | unexpected upstream status, malformed JSON/HLS, expired signed playlist URL, range mismatch or oversized media |
| 503 | `upstream_unavailable` | DNS/connect/TLS/timeout or upstream 5xx after bounded retries; `retryAfterSec` optional. Also used when the Host part-transfer concurrency limit (4 simultaneous `/part` responses) is reached, with `retryAfterSec: 1` |

On `429` the JSON always contains a positive `retryAfterSec` (the upstream
`Retry-After` value, or `1` when the upstream omitted it) and the same value is
sent in the HTTP `Retry-After` header. On `503` the header/value are sent when
the upstream provided a value or the Host limit supplied `1`.

## Upstream SoundCloud API

SoundCloud access uses its public anonymous web API without own credentials or
OAuth. The approach follows the public yt-dlp SoundCloud extractor
(`yt_dlp/extractor/soundcloud.py`) and was checked against one public track
without logging in. No `client_id`, signed query string or authorization token
from that check is stored in the repository.

### Client id

The Host loads `https://soundcloud.com/` (`SC_HTTP_PURPOSE_WEB`), scans
`<script src=...>` tags for `https://a-v2.sndcdn.com/assets/*.js` (or
protocol-relative `//a-v2.sndcdn.com/assets/*.js`, normalized to `https://`),
downloads player scripts in page order through `SC_HTTP_PURPOSE_ASSET` (up to
`SC_CLIENT_ID_MAX_SCRIPTS` = 32) and extracts a 32-character alphanumeric
`client_id` without executing JavaScript. The literal is searched in each
downloaded script body, never derived from the asset filename, and the search
stops as soon as an id is found; the number and order of page assets may
change without touching the Host. Recognized literals include
`client_id:"..."`, `client_id:'...'`, `client_id="..."`, `client_id=...` in a
query string and quoted object keys `"client_id":"..."`, with optional
whitespace around `:`/`=`; longer tokens, prefixed identifiers like
`foo_client_id` and shorter values are ignored. This keeps several known
web-player bundle shapes working if the page layout changes.

Bootstrap limits: page body 1 MiB, each script 4 MiB, 10 s connect and 30 s
transfer timeouts, at most 32 scripts, and a total 45 s bootstrap budget
(`SC_CLIENT_ID_TOTAL_BUDGET_MS`) covering the page and all script requests.
The page request uses the full 10 s connect / 30 s transfer timeouts (inside
the 45 s budget); each script request timeout is clamped to the remaining
budget and scripts are not started once it is exhausted. Redirect chains are
bounded by the same per-request timeout: every redirect hop gets only the
time left before the request deadline, so the total bootstrap work including
all hops stays within 45 s. A missing candidate script, exhausted budget
before any id is found, or missing 32-character literal returns the clear
`client_id_unavailable` error (`upstream_error` in the Host error-code map)
without crashing.

The value is cached in Host RAM only (never `state.json`, never logged or
returned in status/error fields). Concurrent callers share one fetch: one
thread performs the page/script HTTP requests while the others wait for that
result without races; a failed shared fetch is reported to those waiters, and
a later call may retry. If an API request returns 401 or 403
(`soundcloud_api.c`), the Host invalidates only the cache version that request
used (a concurrent refresh with a newer version is kept), re-fetches the id
once and retries the request once. A second 401/403 returns
`service_unavailable` (`upstream_unavailable` contract code) with no further
attempts; HTTP 429 returns `rate_limited` with `status.retryAfter` copied from
`Retry-After` when present (0 otherwise). No OAuth, cookies or user login are
involved, and no request is retried more than once.

### Search

`GET https://api-v2.soundcloud.com/search/tracks`

Query: `q=<query>&limit=20&offset=<offset>&linked_partitioning=1&client_id=<id>`.

Observed response shape:

```json
{
  "collection": [ /* track objects */ ],
  "total_results": 3,
  "next_href": "https://api-v2.soundcloud.com/search/tracks?q=daylight&offset=2&limit=20&linked_partitioning=1&client_id=<id>",
  "query_urn": "soundcloud:search:..."
}
```

`next_href` is `null`/absent on the last page. Each collection entry has the
track fields below (`kind == "track"`); non-track collection entries are skipped.

Implemented search normalization (`sc_search_tracks` in `soundcloud_api.c`):
the trimmed query is validated as 1–200 UTF-8 characters before any network
call, `offset` must be decimal in `0..100000`, and values are percent-encoded
by `sc_api_get`. Only the numeric `offset` query parameter of `next_href` is
read (`nextOffset`); the URL itself is never copied or returned, so any
`client_id` inside the raw upstream `next_href` does not leak into `Page`.
A missing/malformed offset, a value above the range, or a value `<=` the
requested offset ends pagination (`nextOffset: null`).

### Resolve and details

- `GET https://api-v2.soundcloud.com/resolve?url=<percent-encoded track url>&client_id=<id>`
  returns a track object directly for a track URL. In the observed sample its
  body matched `GET /tracks/{id}` exactly.
- `GET https://api-v2.soundcloud.com/tracks/{id}?client_id=<id>` returns the
  same track object.
- `GET /resolve` for a playlist returns an object with `kind: "playlist"` and
  no track audio; the Host rejects it as `unsupported_url`.
- A missing track/URL returned HTTP 404 with body `{}` in the observed
  sample. An invalid `client_id` returned HTTP 401 with an empty body.

Implemented resolve normalization (`sc_resolve_track`): only a canonical
`https://soundcloud.com/<user>/<slug>` URL (case-insensitive host, optional
`www.`, optional single trailing slash) is accepted; tracking query/fragment
are stripped and the canonical URL is sent percent-encoded. Playlist
(`/<user>/sets/<slug>`), profile, extra/secret path segment, `secret_token`,
`on.soundcloud.com` and non-SoundCloud hosts are rejected with
`unsupported_url` before any transport/client_id request. Responses are parsed
only when `kind == "track"`; any other string kind is `unsupported_url`,
missing `kind` or malformed JSON is `upstream_error`, and upstream 404 is
`not_found`.

Track normalization rules implemented in S4:

- `id` is copied from the raw JSON number token when it is a number (so
  integers above 2^53 do not lose digits through the parser's `double`), or
  from a decimal string; output is 1–20 digits without leading zeros.
- `title`, `user.username`, `permalink_url` (must be `https://...`) and
  `duration` (non-negative integer ms) are required; missing/malformed fields
  make the page/resolve response `upstream_error`.
- `hasCover` is true only for a non-empty `https://` `artwork_url`; `null` or
  non-HTTPS artwork is false.
- `unavailableReason`: `blocked` when `policy == "BLOCK"` or
  `streamable == false`; otherwise `null` when a non-snipped, non-DRM AAC HLS
  transcoding (`protocol == "hls"`, `mime_type` containing `mp4a.40.2`) is
  present. If none is usable: `drm` when every transcoding looks
  DRM/encrypted (`encrypted`/`drm`/`is_drm: true`, or protocol/mime containing
  `drm`, `encrypt`, `widevine`, `fairplay` or mime codec `enca`),
  `preview_only` when every transcoding is `snipped: true`, otherwise
  `no_audio` (including missing/empty `media.transcodings`).

Track fields used by the Host:

```json
{
  "id": 1000001,
  "kind": "track",
  "title": "Daylight Test Tone",
  "permalink": "daylight-test-tone",
  "permalink_url": "https://soundcloud.com/synthetic-artist/daylight-test-tone",
  "duration": 25000,
  "full_duration": 25000,
  "artwork_url": "https://i1.sndcdn.com/artworks-synthetic-daylight-large.jpg",
  "user": { "username": "Synthetic Artist", "permalink_url": "https://soundcloud.com/synthetic-artist" },
  "streamable": true,
  "policy": "ALLOW",
  "state": "finished",
  "sharing": "public",
  "media": {
    "transcodings": [
      {
        "url": "https://api-v2.soundcloud.com/media/soundcloud:tracks:1000001/<uuid>/stream/hls",
        "preset": "aac_160k",
        "duration": 25000,
        "snipped": false,
        "quality": "sq",
        "format": { "protocol": "hls", "mime_type": "audio/mp4; codecs=\"mp4a.40.2\"" }
      }
    ]
  }
}
```

Observed on a public track: `aac_160k` (`quality: "sq"`), `aac_96k`
(`quality: "lq"`) and `abr_sq` (`mime_type: "audio/mpegurl"`). `artwork_url`
may be `null`; `track_authorization` is present but the public sample played
without sending it.

### Transcoding selection, prepare and cover (S5)

Implemented in `soundcloud_api.c` as `sc_select_transcoding`,
`sc_prepare_track` and `sc_cover`.

- `sc_select_transcoding(details_json, len, &transcoding, &reason)` is pure
  (no network). It validates the `/tracks/{id}` object with the same Track
  rules as S4 (`id`, `title`, `user.username`, `permalink_url`, `duration`) and
  returns either a selected `sc_transcoding` or `unavailable` with the stable
  reason token.
- Request order in `sc_prepare_track`: validate `id` (1–20 decimal digits, no
  leading zeros) before any request, then `GET /tracks/{id}` fresh (never
  cached from search/resolve). If the track is unavailable, only that one
  details request is made; the transcoding media endpoint is **not**
  requested.
- Blocking checks: `policy == "BLOCK"` (also defensive `GEO_BLOCK`/`GO_PLUS`
  policy strings, `geo_blocked: true` or `go_plus: true`) or
  `streamable == false` -> `blocked`. The S1 public sample and blocked fixture
  only model region/Go+ gating through `policy: "BLOCK"` / `streamable:
  false`; the extra flags are assumptions.
- Candidate transcodings must be non-snipped (`snipped` false and URL not
  containing `/preview/`), non-DRM (`encrypted`/`drm`/`is_drm` true, an
  `encryption` field mentioning CTR/CBC/AES, protocol `ctr-*`/`cbc-*`,
  `encrypted-hls`, or an `/encrypted` URL), `format.protocol == "hls"`
  (case-insensitive), `format.mime_type` containing `mp4a.40.2`, and an
  `aac_<n>k` preset. `abr_*`, progressive and non-AAC entries are ignored.
  The transcoding URL must be `https://api-v2.soundcloud.com/media/...` with
  no query, fragment, userinfo or explicit port.
- Preset preference: `aac_160k`, then `aac_96k`, then the highest-bitrate
  `aac_<n>k`. `aac_160k`/`aac_96k` win over other bitrates even if a higher
  `aac_<n>k` also exists (matches the contract order). If no candidate exists,
  the reason is `drm` when every transcoding is DRM/encrypted, `preview_only`
  when every transcoding is snipped, otherwise `no_audio`.
- The selected `sc_transcoding` exposes `url` (metadata endpoint), `preset`,
  `quality` (upstream `sq`/`lq`/...), `protocol`, `mime_type`, `bitrate_kbps`,
  `duration_ms` (transcoding `duration` when a valid integer, else track
  `duration`), and `has_init_known`/`has_init` (left false by S5/S6
  `sc_prepare_track`; S7 fills them from the S6 parsed index). `sc_prepared_track` additionally carries the
  fresh normalized `sc_track` for tags/duration and, on
  `SC_API_ERR_UNAVAILABLE`, the reason token `blocked`/`drm`/`no_audio`/
  `preview_only`.
- Resolving the selected transcoding: `sc_prepare_track` calls
  `GET <transcoding.url>?track_authorization=<value>&client_id=<id>` (the
  `track_authorization` parameter is included only when the details carry a
  non-empty string; it is kept in RAM only, never logged or copied into output
  fields). `sc_api_get` handles the 401/403 single refresh and 429 mapping.
  The response JSON `{ "url": ... }` is required to be a non-empty playback
  URL that passes the stage-2 PLAYBACK allowlist (HTTPS, no userinfo/non-default
  port, `playback.media-streaming.soundcloud.cloud`, `.m3u8`/`.mp4`/`.m4s`/
  `.aac`; the `.test` fixture host is accepted only when the injected
  transport sets `allow_test_hosts`). The signed URL is stored in
  `sc_transcoding.playlist_url` for S6/S7 and is not fetched or parsed in S5.
  A malformed/missing/invalid `{url}` or a 404 from the transcoding endpoint
  returns `upstream_error` (502), never `not_found`; rate limit/5xx/transport
  errors map as usual.
- `sc_cover(id)` reads fresh `/tracks/{id}` metadata and uses `artwork_url`
  as provided (no size rewriting in S5). The S1 sample points to
  `https://i1.sndcdn.com/artworks-...-large.jpg`, the fixture route serves
  the JPEG at that exact URL, and SoundCloud artwork URLs use size suffixes
  (`large`, `t500x500`, `original`, ...) that yt-dlp enumerates; S5 keeps the
  track's `artwork_url` and relies on the COVER allowlist
  (`i1.sndcdn.com/artworks-*`). Missing/null/non-HTTPS `artwork_url` returns
  `no_cover` (404) after only the details request; an HTTPS URL outside the
  COVER allowlist returns `upstream_error` (502). The image request is bounded
  to `SC_COVER_MAX_BYTES` (4 MiB) and its bytes must start with JPEG
  (`FF D8 FF`) or PNG (`89 50 4E 47 0D 0A 1A 0A`); the returned `mime_type`
  is derived from the magic bytes (`image/jpeg`/`image/png`), not from the
  upstream header. Truncated/garbage/JSON/oversized bodies return
  `upstream_error` (502); 5xx/transport failures return `upstream_unavailable`
  (503); 429 maps to `rate_limited`. Cover errors are independent of prepare:
  `sc_prepare_track` never calls `sc_cover` and succeeds for a playable track
  whose artwork is missing or broken.

### Transcoding and HLS

`GET <transcoding.url>?track_authorization=<value>&client_id=<id>` (the
`track_authorization` parameter is only added when the details carry it)
returns:

```json
{ "url": "https://playback.media-streaming.soundcloud.cloud/.../playlist.m3u8?...signed..." }
```

The returned URL is short-lived and signed, so it is never stored in fixtures,
logs or cards; only the Host memory session holds it.

The observed `aac_160k` playlist had this layout (URLs shortened, signatures
removed):

```text
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="https://playback.media-streaming.soundcloud.cloud/.../aac_160k/.../init.mp4?<auth>"
#EXTINF:10.007800,
https://playback.media-streaming.soundcloud.cloud/.../aac_160k/.../data000.m4s?<auth>
...
#EXTINF:0.525986,
https://playback.media-streaming.soundcloud.cloud/.../aac_160k/.../data024.m4s?<auth>
#EXT-X-ENDLIST
```

Confirmed from that sample (25 segments, duration 240527 ms):

- `#EXT-X-VERSION:7`, `#EXT-X-TARGETDURATION:10`, `#EXT-X-MEDIA-SEQUENCE:0`,
  `#EXT-X-PLAYLIST-TYPE:VOD`, one `#EXT-X-MAP` before segments and
  `#EXT-X-ENDLIST`.
- Segment file names `data000.m4s` ... `data024.m4s`; the last segment is
  short (0.526 s); segment durations sum to 240.527426 s, matching upstream
  `duration` 240527 ms within rounding.
- **No** `#EXT-X-BYTERANGE`, `#EXT-X-KEY`, `#EXT-X-DISCONTINUITY`,
  `#EXT-X-ID3` or `#EXT-X-PROGRAM-DATE-TIME` tags.
- Init bytes: `ftyp` (`iso5`, compatible `iso5iso6mp41`) then `moov`.
  Media segment bytes: `styp` (`msdh`/`msix`), `sidx`, `moof`, `mdat`.
  Sampled segments had no `ID3` tag and no `emsg` box.
- Audio: AAC-LC (`mp4a.40.2`), 44100 Hz stereo, about 160 kbps for
  `aac_160k`.

### VOD HLS playlist parser (S6)

Implemented in `soundcloud_hls.c` as a pure, bounded parser:
`sc_hls_parse_playlist(playlist_url, playlist, playlist_len, options,
&index)`. It performs no network I/O; the caller (S7) fetches the playlist
with `sc_http_get` and passes the base URL plus response body. Signed query
strings are preserved byte-for-byte; relative references are joined without
percent-decoding or re-encoding.

- Result of a media playlist is an ordered `sc_hls_index`: when
  `has_init` is true, `parts[0]` is the init part (`ftyp`/`moov`, duration 0)
  followed by media segments in playlist order; otherwise `parts[0]` is the
  first media segment. Each part carries `url`, optional `has_byterange` with
  `range_offset`/`range_length`, `is_init` and `duration_s`; the index also
  carries `count`, `media_count` and `total_duration_s`. Release with
  `sc_hls_index_free`. Any error zeroes the index, so callers never see a
  partial or silently truncated list.
- Supported media tags: `#EXTM3U`, `#EXT-X-VERSION`,
  `#EXT-X-TARGETDURATION`, `#EXT-X-MEDIA-SEQUENCE`, `#EXT-X-PLAYLIST-TYPE`
  (`VOD`/`EVENT`), `#EXTINF`, `#EXT-X-MAP` (with optional `BYTERANGE`),
  `#EXT-X-BYTERANGE` (with RFC 8216 offset inheritance from the immediately
  preceding segment; init `BYTERANGE` without `@` starts at 0) and
  `#EXT-X-ENDLIST`. Unknown benign `#EXT-X-*` metadata tags are ignored.
- One master-playlist hop is supported: a `#EXT-X-STREAM-INF` playlist selects
  the highest-`BANDWIDTH` variant that has no `RESOLUTION`/`FRAME-RATE`/video
  marker and whose `CODECS` (when present) contains `mp4a.40.2`. The parser
  returns `SC_HLS_NEED_VARIANT` with the resolved, validated signed URL in
  `index.variant_url`; the caller fetches it and calls again with
  `allow_master = false` using that URL as the base. A nested master returns
  `SC_HLS_ERR_MASTER_NESTED`. Master selection is not an observed SoundCloud
  response shape (the single sample returned a media playlist directly); it
  is defensive support and assumes audio-only AAC variants carry `mp4a.40.2`.
- Every playlist, init, variant and segment URL is resolved against
  `playlist_url` and validated with `sc_http_validate_url(...,
  SC_HTTP_PURPOSE_PLAYBACK, allow_test_hosts)`: HTTPS only, no userinfo or
  non-default port, no dot segments, PLAYBACK host allowlist and media
  extension (`.m4s`/`.mp4` for fMP4 segments/init, `.aac` for ADTS segments,
  `.m3u8` for playlist/variant). Query bytes are never copied through a
  decoder/encoder.
- Rejections (stable `sc_hls_result_name` tokens): missing `#EXTM3U`
  (`missing_header`), malformed tag/attribute/nesting (`syntax`), live or
  truncated playlists without `#EXT-X-ENDLIST` (`live_without_endlist`),
  `#EXT-X-KEY`/`#EXT-X-SESSION-KEY` (`encrypted`),
  `#EXT-X-DISCONTINUITY`/`-SEQUENCE` (`discontinuity`), `#EXT-X-ID3`/`#EXT-X-GAP`
  (`unsupported_tag`), repeated identical init (`duplicate_init`),
  changed or late init (`init_changed`), fMP4 segment without init
  (`missing_init`), ADTS/fMP4 mix or init/segment mismatch (`codec_changed`),
  zero/overflowing/malformed or non-inheritable ranges (`invalid_range`), no
  media segments (`empty_playlist`), over-limit lists
  (`too_many_segments`, `too_many_variants`), URL syntax/policy failures
  (`invalid_url`, `forbidden_url`), master without an audio-only AAC variant
  (`no_aac_variant`), nested master (`master_nested`), and duration sum
  outside tolerance (`duration_short`, `duration_long`).
- Limits: playlist body `SC_HLS_MAX_BYTES` (1 MiB), line
  `SC_HLS_MAX_LINE` (4096 bytes), `SC_HLS_MAX_SEGMENTS` (512 media segments,
  so at most 513 parts including init), `SC_HLS_MAX_VARIANTS` (32),
  `SC_HLS_MAX_URL` (2048 bytes, same as `SC_HTTP_MAX_URL`). Segments beyond a
  limit fail the whole parse rather than truncating.
- `EXTINF` sum comparison against `expected_duration_ms` uses documented
  tolerance `max(1000 ms, expected_ms / 50)` (2%, at least 1 s): below
  `expected - tolerance` returns `duration_short` (a 30 s preview against a
  full track is therefore rejected distinctly), above
  `expected + tolerance` returns `duration_long`. Passing
  `expected_duration_ms = 0` disables the check; negative values are
  `argument`.
- Parser failures map in the Host contract to `502 upstream_error`
  (malformed/unsupported HLS) or `404 not_found`/`502` for upstream fetch
  failures as in S7; `unavailable` stays reserved for S5 selection
  (`blocked`/`drm`/`no_audio`/`preview_only`). S6 does not fetch or parse the
  playlist inside `sc_prepare_track`; that wiring and session creation remain
  S7.

### Sessions and part streaming (S7)

Implemented in `soundcloud_session.c` as a thread-safe in-RAM session manager
(`sc_sessions_create`/`sc_sessions_destroy`, `sc_session_prepare`,
`sc_session_open`, `sc_session_send_part`, `sc_session_close`,
`sc_sessions_sweep`, `sc_sessions_stats`).

- **Prepare to session.** `sc_session_prepare` runs `sc_prepare_track` and
  `sc_session_open`; `sc_session_open` accepts an already prepared track,
  fetches the signed playlist through `sc_http_get` (`SC_HTTP_PURPOSE_PLAYBACK`,
  1 MiB cap) and parses it with `sc_hls_parse_playlist` using the track
  `durationMs` as the expected duration. A master playlist is followed for one
  variant hop (`SC_HLS_NEED_VARIANT`) and parsed again with
  `allow_master = false`. `has_init_known`/`has_init` on the transcoding are
  filled from the parsed index. The response fields come from the stored
  session: `quality` is the selected preset, `partCount` and `hasInit` from the
  index and `durationMs` from the track.
- **Errors while opening.** Playlist HTTP `404` -> `not_found`, `429` ->
  `rate_limited` (with `retryAfterSec`), transport/DNS/TLS/timeout and upstream
  `5xx` -> `upstream_unavailable` (503), other statuses including expired
  signed playlist URL `401`/`403`/`410`, malformed/rejected HLS, duration
  mismatch and oversized bodies -> `upstream_error` (502). No session is
  stored on failure.
- **Identifiers and lifetime.** The session id is 32 lowercase hex characters
  from 16 bytes of OS randomness (`getrandom`/`arc4random_buf`/`/dev/urandom`)
  and is checked for collisions. Sessions live only in RAM; the signed
  playlist/segment URLs are never persisted or returned. Idle TTL defaults to
  30 minutes (`SC_SESSION_DEFAULT_TTL_MS`) and is touched on every part access.
  The table is capped to 64 sessions (`SC_SESSION_DEFAULT_MAX_SESSIONS`,
  LRU eviction) and 4 MiB of index parts (`SC_SESSION_DEFAULT_MAX_INDEX_BYTES`,
  `partCount * sizeof(sc_hls_part)` per session, LRU eviction). Expired entries
  are swept lazily on open/send/close/stats and by `sc_sessions_sweep`; the
  clock is injectable (`sc_session_config.now_ms`) for offline tests.
  `DELETE /api/soundcloud/session?session=` maps to `sc_session_close`
  (idempotent unknown ids).
- **Streaming part.** `sc_session_send_part` validates the decimal index and
  streams the part URL via `sc_http_get` with an 8 MiB cap, forwarding bytes to
  the client sink in callbacks of at most 64 KiB (`SC_SESSION_CHUNK_BYTES`);
  the part/track is never buffered. Sink callback failure aborts the upstream
  transfer and returns `SC_SESSION_ERR_ABORTED` (S8 must not complete the
  response as success). Upstream truncation before/after headers or
  Content-Length mismatch returns an error, never success. `BYTERANGE` parts
  send a `Range: bytes=offset-(offset+length-1)` header and require status
  `206`, a matching `Content-Range` (`bytes start-end/total` or `/*`) and the
  exact range byte count; a `200` response or mismatch is `502
  upstream_error`. Upstream `401`/`403`/`410` drops the session and returns
  `410 session_expired`; `429` -> `rate_limited`, `5xx`/transport -> `503
  upstream_unavailable`, other statuses/oversized parts -> `502
  upstream_error`.
- **Concurrency.** The manager mutex is held only for table lookup/insert/
  eviction/touch. An active send copies the part descriptor and holds a
  reference on the session entry; close, LRU eviction or TTL expiry detaches
  the table entry but the in-flight transfer keeps its parts until it
  releases the reference, so concurrent deletion cannot free memory under it.

### Host HTTP wiring (S8)

Implemented in `http_server.c` after the shared `access_required()` Basic /
`X-Disc-USB` gate: unauthenticated requests return the usual local `401`
challenge and never reach the SoundCloud transport. The six fixed routes above
are dispatched explicitly; there is no URL proxy. Sessions are owned by the
HTTP server (`sc_sessions_create(NULL)` at listener start and
`sc_sessions_destroy` after the last worker stops on shutdown).

- All browser-visible SoundCloud GET/DELETE routes are classified as user
  requests: `power_manager_transfer_begin()` / `power_manager_transfer_end()`
  bracket every response (including local 400/405 errors and upstream errors)
  and `power_network_activity()` is called at request start and for each
  streamed part chunk.
- `/part` streams chunked (`Transfer-Encoding: chunked`) with no whole-part
  buffering: HTTP headers are written only when the first bytes arrive, each
  sink chunk is framed as an HTTP chunk and the terminating `0` chunk is sent
  only on `SC_SESSION_OK`. If `sc_session_send_part` fails after bytes were
  sent (upstream truncation, BYTERANGE `200`/mismatch, sink abort), the
  connection is closed without the final chunk so clients cannot mistake the
  partial body for a complete part. Errors before the first byte return the
  normal JSON error and keep-alive. Client `Range` on `/part` is ignored; parts
  are delivered as produced by the session index. At most 4 part transfers run
  at once; a request over the limit gets `503 upstream_unavailable` with
  `retryAfterSec: 1`.
- Streaming part connections use `Connection: close`; JSON and cover
  responses keep the normal HTTP keep-alive behaviour. All SoundCloud
  responses include `Cache-Control: no-store`.
- `sc_http_set_default_transport()` / `sc_http_default_transport()` in
  `soundcloud_http.{h,c}` are a test-only hook pair used by the offline server
  harness; the HTTP handlers pass the getter result (NULL in production) so
  the built-in libcurl transport is used and the fixture test-host opt-in is
  honoured only by the injected mock transport.

### Webapp client (S9)

`webapp/src/lib/soundcloud.ts` is the typed browser client for the six Host
routes. It calls `fetch('/api/soundcloud/...')` directly (same origin, no
gateway prefix, no external URL, no `gatewayFetch`) with `URLSearchParams`
for `q`/`url`/`offset`/`id`/`session`/`index`, `cache: 'no-store'` and an
optional `AbortSignal` that is forwarded unchanged. Aborts reject with the
original `AbortError`/reason, never a `SoundCloudError`.

Exports:

- types `Track`, `Page`, `PreparedSession` (also exported as `Session`),
  `CoverImage`, `SoundCloudError`;
- `searchSoundCloud(q, offset = 0, { signal }?)` → `Page` (trims `q`, sends
  `offset`; local `bad_request` when `q` is empty/over 200 characters or
  `offset` is not an integer in `0..100000`);
- `resolveSoundCloudTrack(url, { signal }?)` → `Track` (trims and sends `url`;
  the Host validates the URL shape);
- `prepareSoundCloud(id, { signal }?)` → `PreparedSession` (local
  `bad_request` unless `id` is 1–20 decimal digits without leading zero);
- `fetchPart(session, index, { signal?, onProgress?, maxBytes? }?)` →
  `Uint8Array` (default cap 8 MiB = `SOUNDCLOUD_MAX_PART_BYTES`; `onProgress`
  receives `(loadedBytes, totalBytes)` where `totalBytes` is `null` unless a
  numeric `Content-Length` was sent, as `/part` is chunked; bytes are counted
  as they are read, and an announced `Content-Length` above the cap is
  rejected before reading; cancels the reader when the cap is exceeded);
- `fetchCover(id, { signal }?)` → `{ bytes, mimeType }` (`image/jpeg` or
  `image/png` from the response `Content-Type`, cap 4 MiB =
  `SOUNDCLOUD_MAX_COVER_BYTES`, empty or other-type bodies are
  `invalid_response`);
- `closeSession(session, { signal }?)` → `Promise<void>` (`DELETE`, resolves
  on any 2xx and on `404`: `204` is the normal idempotent close and `404`
  means an older Host without the route or nothing to close; other HTTP
  failures and network errors reject, callers may ignore them while cleaning
  up).

Successful JSON bodies are validated field by field (track id/title/artist/
permalink/durationMs/hasCover/unavailableReason, page items/nextOffset,
prepared session/quality/partCount/durationMs/hasInit); unknown
`unavailableReason` strings are kept as unavailable. Invalid JSON or shape
raises `SoundCloudError` with code `invalid_response` and the HTTP status.

`SoundCloudError` carries `code`, `status` (HTTP status, or `null` for local
validation/network failures before a response) and `retryAfterSec` (from the
JSON error body, else the HTTP `Retry-After` header; `429` falls back to `1`).
Recognized server codes are the documented ones (`bad_request`,
`not_found`, `method_not_allowed`, `unsupported_url`, `unavailable`,
`no_cover`, `rate_limited`, `service_unavailable`, `upstream_error`,
`session_expired`, `session_not_found`, `upstream_unavailable`). Client codes:
`host_unsupported` for a `404` without a SoundCloud error body (older Host),
`http_error` for any other unrecognized status/body such as the local Host
PIN `401` with `status: 401` (an unrecognized server code is preserved in
`serverCode`), `network_error` when `fetch` rejects before a response,
`invalid_response` for bad JSON/shape, and `response_too_large` when a body
exceeds its byte cap. Status fallbacks map a bare `410` to `session_expired`,
`429` to `rate_limited` and `405` to `method_not_allowed`.

### Browser M4A assembly (S10)

`webapp/src/lib/soundcloudAudio.ts` turns the parts received from
`/api/soundcloud/part` into a normal `audio/mp4` file without re-encoding.
There is no new runtime dependency: the module carries its own compact fMP4
demuxer, MPEG-TS demuxer, ADTS parser and MP4 muxer. This keeps the webapp
bundle and license surface unchanged (the repository is MIT; no third-party media library is
vendored) and limits the supported surface to the AAC streams the Host selects
(`mp4a.40.2`, AAC-LC).

Public API:

- `assembleSoundCloudM4A(parts, options?)` accepts an async iterable or a
  plain iterable of `Uint8Array` or `{ bytes, index }` parts (the shape
  `fetchPart` produces). Indexed parts must start at 0 and increase by one.
- `options`: `hasInit` (from `PreparedSession.hasInit`; when omitted the first
  part is sniffed: `ftyp`/`moov` selects fMP4 with init, 188-byte `0x47` sync
  selects MPEG-TS, ADTS sync or ID3 selects ADTS), `expectedDurationMs`
  (track duration from prepare), `maxBytes`
  (default `SOUNDCLOUD_AUDIO_MAX_BYTES` = 300 MiB) and `signal` (`AbortSignal`
  checked between parts; aborts reject with the original `AbortError`/reason).
- Result `AssembledSoundCloudM4A`: `{ blob, mimeType: 'audio/mp4', byteLength,
  durationMs, sampleRate, channels, sampleCount, container:
  'fmp4' | 'adts' | 'ts', partCount }`. The Blob is built only after every
  check passed; callers wrap it in a `File` for `tagDownload`.
- `buildM4AMoov(track, chunks, chunkOffsets)` is the exported table builder
  used by tests to verify `stsc`/`stts` coalescing, `stsz` scaling and the
  automatic `stco` → `co64` switch above 4 GiB offsets.

Containers and validation:

- **fMP4** (`hasInit = true`): part 0 is the init segment. The parser reads
  `moov`/`trak`, picks the audio track (`hdlr` `soun`), reads `tkhd` track id,
  `mdhd` timescale, `stsd`/`mp4a`/`esds` `AudioSpecificConfig` and `mvex`/
  `trex` defaults. It requires AAC-LC (`audioObjectType 2`), a positive
  channel configuration, and consistent `mdhd`/mp4a/ASC sample rate and
  channels. Media parts are scanned box by box: `styp`, `sidx`, `ssix`,
  `prft`, `emsg`, `free`, `skip` and `uuid` are ignored (their box sizes are
  still validated); `moof`/`traf`/`tfhd`/`tfdt`/`trun` give track id, defaults
  (`trex` → `tfhd` → per-sample duration/size), `data-offset` relative to
  `base-data-offset` or the `moof` start (`default-base-is-moof`), and
  sample sizes/durations per run. Sample ranges must fall inside a top-level
  `mdat` payload. `tfdt` must equal the accumulated sample time (gaps and
  overlaps are `discontinuity`); a missing `tfdt` continues expected time.
  Track-id or sample-description-index changes are `parameter_mismatch`.
- **ADTS** (`hasInit = false`): leading/inline ID3v2 tags and trailing ID3v1
  tags are skipped; 7-byte and 9-byte (CRC) headers are accepted; MPEG-4 or
  MPEG-2 AAC-LC frames must have one raw data block, non-zero payload and the
  same profile/sampling-rate/channels throughout. The ASC is built from the
  first frame (`objectType = profile + 1`, 44100 stereo → `12 10`). Frames may
  cross part boundaries; each frame contributes 1024 ticks at the ADTS sample
  rate. Parameter changes are `parameter_mismatch`.
- **MPEG-TS** (`hasInit = false`, or auto-detected from 188-byte `0x47`
  packets; also accepted when TS parts are split mid-packet): PES headers and
  PAT/PMT are parsed to locate the ADTS AAC stream (`stream_type 0x0F`),
  packet continuity counters are checked (duplicates are skipped, jumps are
  `discontinuity`), PES-level PTS must be monotonic across the 33-bit wrap
  (`discontinuity` on backwards jumps), and PES payloads are concatenated
  across TS packets, PES packets and part boundaries into ADTS frames that go
  through the existing ADTS path to M4A. Missing PAT/PMT, invalid sync,
  scrambled packets, unknown PES stream ids, unsupported PES lengths and
  non-AAC-only PMTs fail with typed errors (`invalid_container`,
  `unsupported_codec`, `truncated`, `discontinuity`). The Host's S6 URL
  allowlist still only covers the HLS segment types observed from SoundCloud
  (fMP4 `.m4s`/`.mp4` and ADTS `.aac`), so TS support is defensive for
  TS-delivered AAC segments required by the S10 contract rather than a change
  to Host selection.
- Limits: **300 MiB** (`SOUNDCLOUD_AUDIO_MAX_BYTES`) for both the received
  part bytes and the produced M4A (about 4.3 hours at 160 kbps; one bounded
  track in browser memory on a phone), overridable via `maxBytes`. Sample
  durations and the total timeline must fit 32-bit MP4 fields; empty parts,
  empty input, missing init, unknown containers, non-AAC codecs, truncated
  boxes/frames, samples outside `mdat`, gaps in the timeline and duration
  outside `max(1000 ms, 2%)` of `expectedDurationMs` all reject with a typed
  `SoundCloudAudioError` (`code` + `partIndex`) and never yield a partial
  file.

Output layout: `ftyp` (major `M4A `, compatible `isom`/`iso2`/`mp41`) +
`moov` (`mvhd`, `trak`/`tkhd`, `mdia` with `mdhd` (language `und`), `hdlr`
`SoundHandler`, `minf`/`smhd`/`dinf`/`dref`/`stbl` with `stsd` `mp4a`+`esds`
(DecoderSpecificInfo copies the original ASC), `stts` (run-length merged),
`stsc` (consecutive chunks with equal sample counts coalesced into one entry),
`stsz` full sample-size table and `stco` or `co64` when a chunk offset exceeds
4 GiB) + `mdat` after the moov (fast-start friendly). One chunk is emitted per
fMP4 `traf`, per ADTS part or per TS part that yielded complete AAC frames;
sample bytes are referenced as Blob slices without re-encoding. No
`edts`/`elst` is written, so the duration is exactly the sample sum (`6023.22 ms` for the HLS fixture; the 6.0 s nominal tone
differs by its AAC priming/padding). `tagDownload()` sees `ftyp`/`moov`/`mdat`
with absolute `stco` offsets and rewrites the moov in place; the result keeps
the same `mdat` and shifted offsets.

### Saving one track to the card (S11)

`webapp/src/stores/soundcloud.ts` owns the single-track save pipeline. It is a
plain async function plus helpers so the S12 download queue and the S13 screen
reuse the same implementation and own their own job state/progress UI.

Exports:

- `saveSoundCloudTrack(input, { signal?, onProgress?, onTrack? }?)` → `Promise<SoundCloudSaveResult>`.
  `input` is a full `Track` (from search or resolve), a bare numeric track id,
  or a SoundCloud track URL string (`resolveSoundCloudTrack` is called first
  for a non-id string). A bare id uses the metadata fallbacks below and the
  prepared session duration. `onTrack` is an optional internal hook called
  with the `Track` metadata as soon as it is known (immediately for a `Track`
  input, after resolve for a URL); it does not alter progress events.
- `SoundCloudSaveProgress` / `SoundCloudSaveStage`: `resolving` (URL input),
  `preparing`, `downloading` (`partIndex`, `partCount`, `partLoadedBytes`,
  `partTotalBytes` null when chunked, cumulative `loadedBytes`), `assembling`,
  `fetching-cover`, `tagging`, `uploading` (`uploadPercent` 0..100),
  `saving-cover`, `done`.
- `SoundCloudSaveResult`: `id`, `track` (null for a bare id), `artist`,
  `title`, `album` (`SoundCloud`), `folder`, `fileName`, `savedPath`,
  `byteLength` (tagged M4A), `durationMs`, `sampleRate`, `channels`,
  `container`, `partCount`, `quality`, `coverTagged`, `coverSaved`,
  `coverError` (message or null), `uploaded`, `failed`.
- `buildSoundCloudFilename({ id, artist?, title? })`,
  `sanitizeSoundCloudFilenamePart(raw)`, `soundCloudTargetFolder(musicImportFolder)`
  and constants `SOUNDCLOUD_FILENAME_MAX_BYTES` (180),
  `SOUNDCLOUD_ALBUM`, `SOUNDCLOUD_FOLDER_NAME`, `SOUNDCLOUD_UNKNOWN_ARTIST`
  (`Unknown Artist`), `SOUNDCLOUD_UNKNOWN_TITLE` (`Unknown Title`).
- `SoundCloudSaveError` with `code`: `cancelled`, `upload_failed`,
  `tag_failed` (original error in `cause`).

Call order and guarantees:

1. Resolve URL inputs -> `prepareSoundCloud(id, { signal })`. Fetch parts
   sequentially with `fetchPart(session, i, { signal, onProgress })` for
   `i = 0..partCount-1`. The session is closed with `closeSession(session)` in
   a `finally` block even on error or cancellation (without forwarding the
   aborted signal); close failures are ignored and never mask the main result
   or error. The session is released as soon as all parts are received.
2. `assembleSoundCloudM4A(parts, { hasInit, expectedDurationMs: prepared.durationMs, signal })`
   via dynamic `import('../lib/soundcloudAudio')` (kept out of the main
   bundle), with parts passed as indexed `{ index, bytes }`. Incomplete/corrupt
   audio or a duration mismatch rejects with `SoundCloudAudioError` and no card
   writes happen.
3. Optional cover: `fetchCover(id, { signal })` is skipped when a `Track` has
   `hasCover: false` (a bare id attempts it). Any cover error (including
   `no_cover`) is recorded in `coverError` and the save continues without a
   cover; aborts still propagate. The cover is passed to `tagDownload` as a
   `Blob` with the Host-provided MIME type, or `null` when absent.
4. Tags: `tagDownload(new File([blob], fileName, { type: 'audio/mp4' }), { artist, title, album: 'SoundCloud', cover })`.
   Blank artist/title (and bare ids) use `Unknown Artist` / `Unknown Title`.
5. Upload: `uploadFilesToCard(folder, [{ relPath: file.name, file }], onProgress, { signal })`.
   `cancelled: true` or `uploaded < 1`/`failed > 0` rejects with
   `SoundCloudSaveError` (`cancelled`/`upload_failed`) and skips the sidecar
   and library refresh. An aborted signal rethrows the signal reason.
6. `saveCoverSidecar(savedPath, cover, true)` only after a successful audio
   upload and only when a cover was tagged. A `false` return or thrown error is
   reported in `coverSaved: false`/`coverError` and never fails or repeats the
   audio upload.
7. `refreshCardAfterChange(changed)` with the saved audio path (and sidecar
   path when saved) — the standard card library refresh path (best-effort,
   after upload and sidecar). `uploadFilesToCard` also performs its own
   refresh internally.

File name: `artist - title [id].m4a`. Forbidden FAT/path characters
(`\ / : * ? " < > |`) and control characters become spaces, whitespace runs
collapse, repeated dots collapse to one dot, and leading/trailing spaces/dots
are trimmed. Empty components fall back to `Unknown Artist` / `Unknown Title`.
The whole name is capped at `SOUNDCLOUD_FILENAME_MAX_BYTES` = 180 UTF-8 bytes
(at most 180 UTF-16 units, well under the card filesystem's 255 limit); only
artist/title are truncated (on code-point boundaries, at most 40% of the base
budget for the artist when truncation is needed), while the ` [id].m4a` suffix
is always preserved. Different ids with the same artist/title therefore get
distinct names and never overwrite each other.

Folder: `normalizeFolder(hostState.settings.musicImportFolder || '/Music')` +
`/SoundCloud`, via `soundCloudTargetFolder`: `/Music` -> `/Music/SoundCloud`,
arbitrary `/Audio/Card` -> `/Audio/Card/SoundCloud`, `/` -> `/SoundCloud`
(no double slashes), blank/whitespace setting -> `/Music/SoundCloud`.
`savedPath` is `folder + '/' + fileName`.

Error codes: `SoundCloudError` from resolve/prepare/parts (server/client codes
from S9, e.g. `unavailable`, `session_expired`, `rate_limited`, `not_found`);
`SoundCloudAudioError` from assembly (`truncated`, `duration_mismatch`,
`unsupported_codec`, `size_limit`, ...); `SoundCloudSaveError` with
`tag_failed` / `upload_failed` / `cancelled`; aborts reject with the signal
reason (`AbortError` by default). Cover failures are not rejections; they are
in `result.coverError`.

### Download queue (S12)

`webapp/src/stores/soundcloud.ts` also owns the module-level download queue
(`soundcloudJobs`, `activeSoundCloudCount`, `failedSoundCloudCount`). The
state lives in the store module, not in a view, so it survives section/page
changes; it is not persisted across a full reload. Jobs call the same
`saveSoundCloudTrack` pipeline from S11 (no duplicated download code).

Exports:

- `soundcloudJobs`: readonly reactive `{ jobs: SoundCloudDownloadJob[], running: boolean }`
  (`jobs` newest first).
- `activeSoundCloudCount`: computed count of jobs in
  `queued | resolving | downloading | packing | uploading | waiting`.
- `failedSoundCloudCount`: computed count of `error` jobs.
- `enqueueSoundCloudTrack(input)` → existing active job or a new
  `SoundCloudDownloadJob`. `input` is `Track | string` (bare numeric id or
  SoundCloud URL). Starts the pump. Active duplicates are deduplicated by
  track id (bare id or `Track`; a URL job is deduplicated by trimmed URL
  before resolve and by resolved track id afterwards) and the existing job is
  returned. Finished jobs (`done`/`error`/`cancelled`) are not duplicates, so
  re-enqueueing after completion creates a new job (same as the YouTube
  queue). Finished history is trimmed to the newest 120 entries.
- `cancelSoundCloudJob(jobId)`: cancels a queued or active job immediately
  (aborts its `AbortController`, including any backoff sleep; the current
  timer is cleared) and moves the queue to the next queued job. If the upload
  phase had already started, the job is marked `writeUncertain: true`.
  Cancelling a finished job is a no-op.
- `retryFailedSoundCloudJobs()` → number of jobs reset to `queued`. Resets
  `error` jobs whose card upload never started (`writeUncertain === false`),
  e.g. network/5xx/429 exhausted, `tag_failed`, audio assembly errors.
  Uncertain upload failures are skipped and stay `error`.
- `retrySoundCloudJob(jobId, { confirmOverwrite? }?)` → boolean. Explicit
  single-job retry for an `error` job. A job with `writeUncertain: true`
  requires `confirmOverwrite: true` (user confirmation); the retry writes the
  same deterministic `artist - title [id].m4a` path (same id → same file
  name), so it overwrites rather than creating a duplicate file.
- `removeSoundCloudJob(jobId)`, `clearFinishedSoundCloudJobs()`,
  `clearSoundCloudJobs()` (cancels active jobs and empties the queue; all
  timers are cleared). `SOUNDCLOUD_MAX_CONCURRENT = 1`,
  `SOUNDCLOUD_MAX_ATTEMPTS = 3`, `SOUNDCLOUD_MAX_BACKOFF_MS = 30000`,
  `computeSoundCloudBackoffMs(attempt, retryAfterSec?, jitter?)`,
  `isRetryableSoundCloudError(error)`.

`SoundCloudDownloadJob` fields: `id` (job id, `sc-…`), `input`, `trackId`,
`sourceUrl`, `title`, `artist`, `permalink`, `durationMs`, `hasCover`,
`status`, `attempt`, `maxAttempts`, `retryInSec`, `partIndex`, `partCount`,
`partLoadedBytes`, `partTotalBytes`, `loadedBytes`, `uploadPercent`,
`folder`, `fileName`, `savedPath`, `error`, `errorCode`, `uploadStarted`,
`writeUncertain`, `sessionRestarts`, `addedAt`, `finishedAt`.

Statuses (`SoundCloudJobStatus`): `queued`, `resolving`, `downloading`,
`packing`, `uploading`, `waiting`, `done`, `error`, `cancelled`. S11 progress
maps as: `resolving`/`preparing` → `resolving`; `downloading` → `downloading`;
`assembling`/`fetching-cover`/`tagging` → `packing`; `uploading`/
`saving-cover` → `uploading`; final result → `done`. Part download progress
(`partIndex`, `partCount`, `partLoadedBytes`, `partTotalBytes`,
cumulative `loadedBytes`) and `uploadPercent` (0..100) are tracked separately.

Concurrency and failure policy:

- **One active job**: strictly serialized (FIFO by enqueue order); the rest
  stay `queued`. A cancelled job never starts if it was still queued.
- **Transient retries**: up to `SOUNDCLOUD_MAX_ATTEMPTS` (3) total attempts
  for `network_error`, `rate_limited` (429), `upstream_unavailable` (503),
  `upstream_error` (502), `service_unavailable`, or HTTP 408/425/429/5xx.
  Backoff is exponential (`2 s`, then `4 s`, cap 30 s) plus up to 0.5 s
  jitter; a `retryAfterSec` from 429/503 is respected exactly (not capped)
  and overrides the exponential delay. During the wait the status is
  `waiting` with `retryInSec` counting down; `attempt` is 1-based.
- **Expired session (410 `session_expired`, or `session_not_found`)**: one
  automatic restart of the whole S11 pipeline from `prepare` (all parts are
  fetched again, `sessionRestarts` increments) per job; a second failure ends
  in `error` without looping. The restart does not consume a transient retry
  attempt.
- **Terminal errors**: `host_unsupported`, `bad_request`, `unsupported_url`,
  `not_found`, `unavailable`, `invalid_response`, `response_too_large`,
  `SoundCloudAudioError` and `SoundCloudSaveError` (`tag_failed`) fail
  immediately with `errorCode` and `error` set; no automatic retries.
- **No automatic retry after a card write started**: once the `uploading`
  stage is reached (S11 reports `{stage: 'uploading'}` before calling
  `uploadFilesToCard`), any failure/cancellation marks the job
  `writeUncertain: true` and `error` (or `cancelled`) immediately — even for
  errors that would normally be retryable. `retryFailedSoundCloudJobs` never
  touches such jobs; only an explicit `retrySoundCloudJob(id, { confirmOverwrite: true })`
  retries, overwriting the same file name (never a second differently named
  copy).
- **Timers**: every backoff sleep is abortable and clears its timer on
  cancel/clear; no timer remains after `cancelSoundCloudJob`,
  `clearSoundCloudJobs`, or job completion.

Offline tests: `webapp/tests/unit/soundcloudQueue.test.ts` (fake timers,
mocked S9/S11 dependencies) covers serialization, dedupe, queued/active/upload
cancellation, retryFailed, 429 Retry-After, exponential backoff and attempt
limit, single 410 restart, no auto-retry after uncertain upload, confirmed
explicit retry reusing the file name, separate part/upload progress,
clearFinished and timer cleanup; `webapp/tests/unit/soundcloudStore.test.ts`
continues to cover S11 directly.

### Screen, cover previews and navigation (S13–S14)

- `webapp/src/views/SoundCloudView.vue` renders the search form, result rows
  with duration/unavailable reason/current job status/progress, the queue
  `<details>` panel (active count, failed count, per-job cancel/retry/remove,
  **Retry failed**, **Clear finished**), the error block with **Retry search**,
  and the empty/loading/cancelled states. Search reads `?q=` on open and when
  it changes, calls `resolveSoundCloudTrack` for pasted SoundCloud URLs (also
  bare `soundcloud.com/...` values) and `searchSoundCloud` otherwise; "Load
  more" calls `searchSoundCloud(q, nextOffset)` and merges pages by track id.
  Unavailable rows are disabled and show the reason text; downloading a row
  calls `enqueueSoundCloudTrack(track)` and shows the queued toast.
- `webapp/src/views/SoundCloudCover.vue` loads each row cover lazily through
  `fetchCover(id)` when the row approaches the viewport (IntersectionObserver,
  `rootMargin: 200px`), releases/revokes the object URL on unmount or id
  change, and keeps the placeholder icon on errors. Cover requests are
  bounded by `webapp/src/views/soundcloudCoverQueue.ts`
  (`SOUNDCLOUD_COVER_CONCURRENCY = 4`), with queued waiters removed when their
  `AbortSignal` aborts.
- `webapp/src/router.ts` registers the `soundcloud` section in `Music`
  (`/soundcloud`, icon `soundcloud`, lazy `SoundCloudView`); it is always
  available and independent of the optional YouTube/Invidious mirror setting.
  `CollectionTabs.vue` shows the SoundCloud tab in the Music section (with the
  active queue count badge), `AppSidebar.vue` aggregates active YouTube and
  SoundCloud counts on the single Music item in Host mode,
  `SearchPalette.vue` offers **Go to SoundCloud** plus **Search SoundCloud
  for “query”** (`#/soundcloud?q=...`), and `SearchView.vue` offers the same
  query link on the search page (including phones). New i18n keys are in
  `webapp/src/i18n/en.ts` and `ru.ts` (`soundcloud`, `sc_*`,
  `search_soundcloud`).

### Confirmed vs assumptions

Confirmed by the live anonymous sample on 2027-01-01 and the public yt-dlp
extractor:

- endpoint paths/query style, `client_id` extraction from public web JS,
  search/resolve/track object shapes, transcoding `{url}` response;
- fMP4 HLS with `#EXT-X-MAP` init and `.m4s` segments as above;
- 404 with `{}` and 401 with empty body; `artwork_url == null` is possible.

Assumptions or open points (not observed in the single sample):

- Rate-limit body shape, `Retry-After` units and 5xx bodies are synthetic in
  fixtures; only status handling and `retryAfterSec` mapping are fixed.
- Other tracks may offer different presets (including premium), progressive
  AAC transcodings, snipped previews, DRM/encrypted HLS, `#EXT-X-BYTERANGE`
  or ID3 metadata, or require `track_authorization`. The contract supports
  `hasInit` and rejects unsupported/encrypted media as unavailable, but real
  fixtures for such cases do not exist yet. The S4/S5 `drm`/`preview_only`
  detection above is therefore a defensive heuristic over synthetic fields,
  not an observed SoundCloud response shape.
- S5 selection assumptions based on the public yt-dlp extractor and synthetic
  fixtures: encrypted HLS uses `format.protocol` values prefixed `ctr-`/`cbc-`
  or `encrypted-hls` (and/or an `encryption`/`encrypted` field or `/encrypted`
  URL); geo-block and Go+ tracks surface as `policy: "BLOCK"` or
  `streamable: false`; `track_authorization` is sent to the transcoding
  endpoint as a query parameter (the single public sample played without it);
  the transcoding `{url}` response is always a short-lived signed playback URL.
  None of the DRM/geo/Go+/authorization fixtures are recorded service payloads.
- S5 cover assumption: using `artwork_url` unchanged (for the fixture this is
  `...-large.jpg`) is sufficient; no `t500x500`/`original` rewrite is done
  because the observed artwork URL is already an `i1.sndcdn.com/artworks-*`
  image and the route table serves that exact URL. Real SoundCloud serves JPEG
  or PNG depending on the artwork; the Host trusts only the downloaded magic
  bytes and rejects other content.
- Search pagination in S4 assumes `next_href` carries the next value as the
  `offset` query parameter; `limit=20`/`linked_partitioning=1` match the
  accepted S1 fixtures (the stage note mentioned a different page size, but
  the fixture route table and contract use 20).
- An HLS playlist without `#EXT-X-MAP` (ADTS AAC) is supported by the
  contract via `hasInit: false`; `hls_adts_synthetic.m3u8` is a synthetic
  parser guard, not a SoundCloud response. `BYTERANGE`, master playlists,
  relative segment URLs, encryption tags and codec changes are likewise
  covered by synthetic fixtures/rejections, not observed SoundCloud payloads;
  the S6 parser accepts one master hop and rejects nested masters.
- Client-id bootstrap may break if SoundCloud changes its JS bundle layout;
  this remains an upstream risk until replaced by another keyless method.
- `on.soundcloud.com` short links are not accepted by the contract yet; add
  them only together with a fixture and tested redirect policy.

## Fixtures

### Upstream fixtures: `scripts/tests/fixtures/soundcloud/`

All files are synthetic, use reserved `.test` hosts for CDN/playback URLs,
and contain no live keys, signatures, JWTs or personal data. Their values are
consistent: track `1000001` is the same track in search page 1, resolve,
details, transcoding and both playlists; track `1000003` is the blocked track
from search page 2 and blocked details; durations sum to 25000 ms in both
playlists.

| File | Purpose |
| --- | --- |
| `routes.json` | offline route table for the mock transport: URL path + required query subset, status, fixture file, content type, optional retryAfter |
| `web_home.html`, `web_player.js` | synthetic public page and player asset for client-id bootstrap tests: an ignored external script, an `a-v2.sndcdn.com/assets/*.js` tag and an explicit non-live 32-character placeholder `fixtureclientid00000000000000000` |
| `search_page1.json` | upstream search response with tracks `1000001` (cover, `aac_160k`/`aac_96k`/`abr_sq`) and `1000002` (no artwork); `next_href` offset 2 |
| `search_page2.json` | last page with blocked track `1000003`; `next_href: null` |
| `resolve_track.json` | upstream `/resolve` result for track `1000001` |
| `track_details.json` | upstream `/tracks/1000001` result; identical body to resolve |
| `track_details_blocked.json` | upstream `/tracks/1000003`: `policy: BLOCK`, `streamable: false`, no transcodings |
| `resolve_playlist.json` | upstream `/resolve` result with `kind: "playlist"` for the unsupported-URL path |
| `transcoding_aac_160k.json`, `transcoding_aac_96k.json` | `{ "url": ... }` responses pointing at the synthetic unsigned playlists |
| `hls_aac_160k.m3u8`, `hls_aac_96k.m3u8` | service-shaped playlists: VERSION 7, MAP init, 3 segments (10+10+5 s = 25 s), no BYTERANGE/KEY/ID3 |
| `hls_adts_synthetic.m3u8` | synthetic no-MAP/ADTS playlist (3 segments, 5 s) for `hasInit: false` parser coverage; not a service sample |
| `hls_master_aac.m3u8` | synthetic master playlist: 96k/160k AAC variants, a higher-bandwidth video+AAC variant and mp3 variant; relative variant with percent-encoded query for S6 selection tests |
| `hls_relative_synthetic.m3u8` | synthetic VOD playlist with relative, root-relative and protocol-relative init/segment URLs and percent-encoded query (25 s) |
| `hls_byterange_synthetic.m3u8` | synthetic VOD playlist with `EXT-X-MAP` `BYTERANGE` and segment `BYTERANGE` offset inheritance (25 s) |
| `part_init_160k.mp4`, `part_data{000,001,002}_160k.m4s` | synthetic 160k part payloads served by the mock routes `part_160k_0..3` for offline prepare→session→part tests |
| `error_401.body` | empty body matching the observed 401 body |
| `error_404.json` | `{}` matching the observed 404 body |
| `error_429.json`, `error_503.json` | synthetic error bodies (shape not observed) |
| `cover.jpg` | synthetic 16x16 JPEG used as the artwork response |
| `cover.png`, `cover_bad.bin` | synthetic 1x1 PNG (`image/png`) and non-image bytes served with an `image/jpeg` header for cover signature tests |
| `track_details_96_only.json` | S5 track `1000010`: only `aac_96k` plus `abr_sq`, no artwork, no `track_authorization` |
| `track_details_no_format.json` | S5 track `1000011`: only `abr_sq` and progressive MP3, no AAC HLS (`no_audio`) |
| `track_details_snipped.json` | S5 track `1000012`: only a snipped `aac_160k` (`preview_only`) |
| `track_details_geo_blocked.json` | S5 track `1000013`: `policy: "BLOCK"` with a playable-looking transcoding (`blocked`) |
| `track_details_go_plus.json` | S5 track `1000014`: `streamable: false` with a playable-looking transcoding (`blocked`) |
| `track_details_drm_ctr.json`, `track_details_drm_cbc.json` | S5 tracks `1000015` (`ctr-hls`) and `1000016` (`cbc-hls`): only DRM transcodings (`drm`) |
| `track_details_mixed_drm.json` | S5 track `1000017`: encrypted `ctr-hls` 160k plus plain `aac_96k` (selection must pick 96k) |
| `track_details_snipped_mixed.json` | S5 track `1000018`: snipped 160k plus plain `aac_96k` (selection must pick 96k) |
| `track_details_cover_png.json` | S5 track `1000021` with a `-t500x500.png` artwork URL served by `cover.png` |
| `track_details_bad_cover.json` | S5 track `1000022`: valid `aac_160k` audio but artwork serves `cover_bad.bin` (prepare must still work) |
| `expected/*.json` | expected Host contract responses: `search_page1`, `search_page2`, `resolve_track`, `track_blocked`, `prepare_aac_160k` and the error examples (`session_not_found`, `session_expired`, ...) |

`expected/prepare_aac_160k.json` illustrates the fMP4 fixture: 3 media
segments plus init = `partCount: 4`, `hasInit: true`, `durationMs: 25000`.
For `hls_adts_synthetic.m3u8` the same rule gives `hasInit: false`,
`partCount: 3`.

The offline mock transport is
`scripts/tests/soundcloud_mock_transport.{h,c}`: it loads `routes.json`,
matches the URL path exactly and all required query pairs after
percent-decoding while ignoring extra parameters (`client_id`, ...), and
returns fixture bytes in memory. An unmatched URL returns
`SC_MOCK_UNMATCHED` without any network call. This is the transport substitution
point for later C stages; production code should keep its curl calls behind a
matching transport callback so tests can substitute this mock.

### Audio fixture: `webapp/tests/fixtures/soundcloud/`

`tone-6s.m4a` and `hls/init.mp4` + `hls/data000.m4s`..`data002.m4s` are
generated from a 440 Hz sine wave (6.0 s, AAC-LC, 44100 Hz stereo, 128 kbps)
with ffmpeg's `lavfi` source and native AAC encoder; no third-party recording
is used. They are released under CC0-1.0. `manifest.json` records file
hashes, expected durations and segment durations; `README.md` records the
exact generation commands and verification results. The HLS fixture segments
are 2.113016 s, 2.089796 s and 1.820408 s (sum 6.023220 s) and concatenate
with the init to a decodable fragmented MP4.

## Tests

`bash scripts/tests/run_server_tests.sh` compiles `http_server.c` with the
offline mock SoundCloud transport (`test_servers.c` installs it through
`sc_http_set_default_transport` and records the upstream call count in the
temporary share). The SoundCloud server tests
(`scripts/tests/test_soundcloud_http.py`) cover: no-PIN full flow
search → resolve → prepare → part 0..3 → cover → DELETE; search pagination and
UTF-8/`+`/trimmed queries; all local 400 validation (missing/blank/too-long/
invalid-UTF-8 `q`, offset, ids, index, session, unknown/duplicate parameters,
malformed percent escapes, unknown route); 405 + `Allow` on wrong methods;
404 `not_found`/`no_cover`/`session_not_found`; 410 `session_expired` dropping
the session; 422 `unavailable`; 429 with `Retry-After`/`retryAfterSec`;
502 corrupt cover; 503 upstream failure; exact part bytes and headers;
truncated upstream after partial bytes closing the chunked response without a
final chunk; repeat/unknown DELETE idempotency; and PIN-protected phase checks
that unauthenticated and wrong-password requests get the local Basic `401`
with zero mock-transport calls while authorized search → prepare → part →
cover → DELETE works.

`bash scripts/tests/run_soundcloud_tests.sh` (SC-C) compiles
`scripts/tests/test_soundcloud.c` with the mock transport, `soundcloud_api.c`,
`soundcloud_http.c` and `json_util.c` and runs completely offline. It also
compiles `soundcloud_http.c` and `soundcloud_api.c` with `-Wall -Wextra
-Werror` in all four `-D_GNU_SOURCE` / `-DUPDATES_HAVE_CURL` combinations.
It checks the fixture JSON and HLS shapes, HLS sums, contract
`expected/*.json` shapes against upstream fixtures, absence of live-looking
keys/signatures (the single explicit fixture placeholder is allowed), and all
mock transport routes (including 404/401/429/503 paths). API tests cover cold
and cached client_id fetches, extraction variants, bounded script count,
missing template error, script-list allocation failure (no_memory with page
cleanup), per-hop redirect deadline clamping, concurrent single-fetch access,
UTF-8/reserved percent-encoding, 401 invalidation + refresh + success, two
401s ->
`service_unavailable`, 429 with `Retry-After`, 404/503, timeout and absence of
`state.json` writes or client_id leakage. S4 search/resolve tests add:
Cyrillic and reserved-character percent-encoding, trimmed/empty/too-long/
invalid-UTF-8 query rejection before transport, offset range/format
rejection before transport, empty results, two-page `next_href` offset
handling (including no-progress/malformed/out-of-range/`client_id` carrying
hrefs), large numeric ids, artwork/cover variants, unavailableReason
variants, malformed JSON/track errors, canonical resolve URLs with
www/query/fragment normalization, blocked/missing tracks, and rejection of
profiles, playlists, secret links/`secret_token`, `on.soundcloud.com` and
foreign URLs without any transport call.

S5 tests cover: the availability matrix (`aac_160k`, only `aac_96k`, no usable
format, snipped/preview, geo-block, Go+, DRM `ctr`/`cbc`, encrypted URL/mode,
policy blocked, `streamable: false`), mixed encrypted/snipped fallbacks,
preset preference including highest bitrate `aac_<n>k`, invalid transcoding
URLs, `track_authorization` passed and omitted (and absent from output),
unavailable/blocked variants making no transcoding media request (call-count
assertions), malformed details / id mismatch / invalid or missing playback URL
/ transcoding 404 and transport failures, 20-digit ids and invalid id
rejection before network, JPEG/PNG cover success via mock fixtures, missing /
non-HTTPS / non-allowlisted artwork, upstream 404/503/timeout, corrupt bytes,
JSON body as image, Content-Length and streamed body above 4 MiB, and prepare
still succeeding for a track whose cover is broken. It does not require
ffprobe or ffmpeg.

S6 tests cover: real-shaped `hls_aac_160k.m3u8` and `hls_aac_96k.m3u8`
(init + 3 ordered parts, durations, signed query preserved), synthetic ADTS
(`hasInit=false`), master selection and one-hop depth (`allow_master=false`
-> `master_nested`), relative/root-relative/protocol-relative/cross-host URL
resolution, BYTERANGE capture and offset inheritance, all rejection classes
(no ENDLIST/live, encryption KEY/SESSION-KEY, discontinuity, ID3, duplicate /
changed / late init, missing init for fMP4, ADTS/fMP4 codec change, zero /
overflow / malformed / non-inheritable ranges, empty and dangling/duplicate
EXTINF, malformed tags, missing header, invalid/disallowed segment/init/
variant/base URLs including HTTP, userinfo, non-default port, dot segments
and disallowed hosts), 1 MiB playlist / 4096-byte line / 513 segments / 33
variants limits, tolerance boundary (`+1000 ms` accepted, `1 ms` beyond
rejected) and short-preview rejection against a larger `durationMs`, plus
argument validation, result tokens and full index zeroing on failure.

S7 tests cover: full offline prepare→session via the mock transport (client_id
warm, 3 requests, Prepared fields, session id format, part 0..3 payloads),
unavailable/malformed prepare paths, playlist HTTP error mapping (503/429/404/
403), timeout, malformed HLS, duration mismatch, master one-hop variant flow
with percent-encoded signed variant query, ADTS `hasInit=false`, invalid and
out-of-range index (`400`), unknown/closed session (`404`), BYTERANGE Range
headers with matching `206`/`Content-Range` (including `/*` total), ignored
Range `200`, missing/mismatched/short Content-Range, truncated bodies,
upstream timeout before headers and abort after partial bytes, client sink
abort, upstream `401`/`403`/`410` -> `session_expired` with session drop and
`429`/`5xx`/`404` mappings, sequential streaming of two 5 MB parts (>8 MiB
total) through a generated transport asserting a 64 KiB max block and
interleaved delivery (no whole-part buffering), 8 MiB+1 header/streamed
oversize rejection, TTL expiry with touch, explicit sweep, unique random ids,
LRU session-count and index-memory caps, oversized single index rejection,
concurrent close and TTL expiry during an active blocked transfer, and stable
result tokens/status/error-code helpers. ASan/UBSan and TSan builds of SC-C
are clean; ASan leak mode is unavailable on macOS.

`webapp/tests/unit/soundcloud.test.ts` (vitest, mocked `fetch`, offline) covers
the S9 client: same-origin URLs and `URLSearchParams` encoding (Cyrillic,
`& = # + ? %`, session with `+/=`), local validation without fetch, JSON
shape validation, local PIN `401`, `429` `retryAfterSec` from body/header/
fallback, `410`/`404`/`503`/`502`/`500` mappings, old-Host `404`, invalid
JSON/contract, network and abort errors, chunked progress without total,
`Content-Length` progress, streamed and announced `maxBytes` overflow,
`fetchPart` mid-stream abort, cover MIME/4 MiB cap, and idempotent
`closeSession` (`204`, `404`, errors).

`webapp/tests/unit/soundcloudAudio.test.ts` (vitest, offline, pure Node)
covers S10: assembling `hls/init.mp4` + `data000..002.m4s` into `ftyp`/`moov`/
`mdat` with 260 AAC samples, duration 6023.22 ms, exact sample payload
equality with the fixture `mdat`s, moov table layout (`stts` runs, `stsc`
coalescing, `stsz`, `stco` offsets), auto-detection without `hasInit`, missing
init, truncated fragment, encrypted codec, track-id and timescale mismatches,
`tfdt` discontinuity, duration mismatch, part ordering/duplicates, size
limit, empty/unknown containers and malformed TS without PAT/PMT, abort before
and between parts, ADTS assembly from real AAC frames extracted from the
fixture with synthetic ADTS headers (including CRC headers, frame splits
across part boundaries, ID3v2/ID3v1 skipping, parameter change, non-LC profile
and truncated tail), MPEG-TS assembly from a synthetic PAT/PMT/PES stream
carrying fixture ADTS frames split across TS packets, PES packets and part
boundaries (exact mdat payload equality, AAC-LC `12 10` ASC, auto-detection and
`hasInit = false`), malformed TS rejection (missing PAT/PMT, missing AAC
stream in PMT, continuity counter jump, backwards PTS, truncated packet/PES,
bad sync), `tagDownload` compatibility (moov replacement, `stco` shift,
tags/cover via `parseAudioTags`), and `buildM4AMoov` `stsc`/`stts`/`stsz`
tables plus `co64` above 4 GiB. An optional test (explicit 30 s timeout so the
first cold launch of standalone binaries does not hit the 5 s default) runs
`ffprobe`/`ffmpeg` when `SOUNDCLOUD_FFPROBE` and `SOUNDCLOUD_FFMPEG` point at
working binaries; it also muxes the fixture M4A to real MPEG-TS with `ffmpeg`
and checks the TS-assembled file. The default run does not need them.

`webapp/tests/unit/soundcloudStore.test.ts` (vitest, offline, mocked
`lib/soundcloud`, `lib/soundcloudAudio`, `lib/downloadTags` and the
`hostState` upload/sidecar/refresh hooks) covers S11: call order prepare ->
sequential parts -> assemble -> cover -> tagDownload -> uploadFilesToCard ->
saveCoverSidecar -> refreshCardAfterChange; session close in `finally` on
success, prepare/part/assemble failure and abort (with close errors ignored);
no card write on truncated/duration-mismatched audio; upload failure,
cancelled upload and thrown network error (no sidecar, no repeat); abort before
start, during cover fetch and during upload; tag failure wrapper; optional
cover (hasCover false, fetch failure, sidecar false/throw, PNG covers);
arbitrary/root/blank folder settings; bare id fallbacks and URL resolve before
prepare; progress events; filename sanitization, UTF-8 byte limit, surrogate
safety, preserved `[id]` suffix, same-title/different-id uniqueness.

S10 audio verification (standalone ffprobe 4.4 / ffmpeg 6.0 from the npm
static packages in a temp folder; the system Homebrew ffmpeg/ffprobe on the
authoring machine is broken by a missing `libx265.216.dylib`): assembled
`result-fmp4.m4a` (98 217 bytes) reports `codec_name=aac`, `profile=LC`,
`sample_rate=44100`, `channels=2`, `format_name=mov,mp4,m4a,3gp,3g2,mj2`,
`duration=6.023220`; after `tagDownload` (`result-tagged.m4a`, 98 654 bytes)
ffprobe still reports the AAC-LC 44.1 kHz stereo stream (plus the embedded
MJPEG cover) with tags `title`/`artist`/`album`, and `ffmpeg -v error -i
file -f null -` exits 0 for both files; the ADTS-built file also passes
ffprobe/ffmpeg with AAC-LC 44100 stereo and duration 6.037 s. The TS path is
checked against real MPEG-TS muxed by the standalone ffmpeg from the fixture
and against the synthetic PAT/PMT/PES stream; assembled TS files pass the
same ffprobe/ffmpeg decode check (`ts.m4a`).

Audio fixture verification (run once when the fixture was created, with the
broken system ffprobe bypassed by a standalone build): `ffprobe` reports
`codec_name=aac`, `profile=LC`, `sample_rate=44100`, `channels=2`,
`format_name=mov,mp4,m4a,3gp,3g2,mj2`, `duration=6.000000` for `tone-6s.m4a`;
full decode with `ffmpeg -v error -i tone-6s.m4a -f null -` succeeds, as does
the concatenated init + three fMP4 parts (duration 6.023220 s).

### End-to-end browser tests (S15)

`webapp/tests/e2e/soundcloud.spec.ts` runs on both Playwright projects
(`desktop` and `phone`, `npm run e2e -- soundcloud.spec.ts` after
`npm run build`; the default mock gateway serves the built `dist/`). It is
fully offline relative to SoundCloud and does not start a real Host: a
catch-all route aborts every request outside the mock gateway origin and the
spec asserts no external request was made. The page is marked
`x-fio-disc-host: 1` (card mode); `/api/soundcloud/*` answers are mocked per
the contract (search/resolve/prepare/cover JSON, binary parts from
`webapp/tests/fixtures/soundcloud/hls/init.mp4` + `data000..002.m4s`, cover
PNG from `tests/e2e/fixtures/cover.png`), while `/api/host/state`,
`/api/manifest` and `/files/**` use an in-memory card (MKCOL, PUT capture,
Range GET, `?list=1` folder listings) so the browser-side card scan can index
the uploaded M4A and show it in **Tracks** after reload.

Covered flows:

- desktop palette / phone search page → `/soundcloud?q=` → pagination with
  **Load more** and duplicate suppression → download → prepare + 4 sequential
  parts → M4A assembly + tags/cover → `PUT` to
  `/Music/SoundCloud/Synthetic Artist - Daylight Test Tone [1000001].m4a`
  (asserted `audio/mp4`, starts with `ftyp`, contains `moov`/`mdat`,
  `©nam`/`©ART`/`©alb`/`covr`, title/artist/`SoundCloud` bytes, size) and the
  PNG cover sidecar → card index refresh and library row after reload;
- pasted track link resolves via `/api/soundcloud/resolve` without calling
  search, then downloads with the deterministic file name and no cover when
  `hasCover` is false;
- unavailable tracks (`preview_only`, `drm`, `blocked`, `no_audio`) show
  reasons and disabled buttons; zero prepare/part/card writes;
- 429 on search shows `retryAfterSec` (`Try again in 7s.`) and retries; 429 on
  prepare enters `waiting` (`Retry in 1s · Attempt 2/3`) and completes after
  `Retry-After`;
- a segment failing with `503 upstream_unavailable` for all 3 attempts ends
  in an error with zero card writes, then **Retry failed** completes the job;
- a terminal `422 unavailable` fails without uploads, then the row's manual
  **Retry download** completes with the same deterministic file name;
- cancelling during a pending part leaves zero card writes, shows
  `Cancelled`, closes the Host session with `DELETE /api/soundcloud/session`
  and returns the row to the download button;
- old Host (`404` without a SoundCloud error body → `host_unsupported`) and a
  failed request (`network_error`) show their messages and recover via
  **Retry search**.
