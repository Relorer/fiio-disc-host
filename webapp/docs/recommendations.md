# Recommendations from one's own music: preliminary analysis (2026-10-22)

"My wave" and "In the style of {artist | track | album}" over the collection on
the card, as streaming services offer over theirs. The owner asked where such
recommendations can come from and how they can be built; this records the
answer, source by source, for a later round. Nothing of it is built at the
time of writing; stages built since are marked below. Facts
were checked on 2026-10-22 against the sources' documentation and with
requests from a terminal (CORS headers, rate limits, response shapes).

Tuning the live My wave queue by four preference axes was built on
2027-01-01; see [Tuning My wave: the live queue](#tuning-my-wave-the-live-queue-built-2027-01-01).

## Summary

Two layers. **Outside sources** give similarity between artists, recordings
and tags, popularity, and new releases, all by MusicBrainz ids, which the
page already has for identified albums and their artists. **The collection
itself** gives tags, the listening history (what was played together, what
was skipped, what was disliked) and, if we decide to compute them, audio
features. "In the style of" needs the first layer; "My wave" is built from
the second with the first as seasoning.

ListenBrainz is the one source that offers most of it without a key or an
account, with CORS open, and it fits the existing pattern of an outside
source the owner switches on. The one thing it does not give without an
account is its playlist generator (LB Radio) and the collaborative
recommendations, which need the owner's own token, as the scrobbling idea
recorded earlier in the plan.

## Constraints that shape the design

- **The page asks the sources itself, from the browser.** The service adds
  reviewed origins to the page's CSP from `release/origins.json` (policy as
  data: a new provider is a card release of the server, never an image).
  Every candidate therefore needs CORS open to any origin; a provider without
  it is out, as Deezer was for artist pictures.
- **Identities.** An identified album knows its MusicBrainz release, release
  group and artist ids; recording ids come from the release's track list,
  which the identification reads already, matched by position. A source that
  works by MBID needs no name matching; one that works by name needs the
  fuzzy matching of the lyrics lookup.
- **No personal data leaves the player unless the owner says so.** Asking
  "what is similar to this artist" sends an MBID, not the history. Sending
  the history (scrobbling) is a separate switch with the owner's own token,
  off by default, as recorded in the plan on 2026-09-29.
- **Rate limits.** ListenBrainz answers with `X-RateLimit-Limit: 30`,
  `X-RateLimit-Remaining` and `X-RateLimit-Reset-In` (seconds), exposed to
  the page; the batch endpoints take many ids per request. The page's
  outside-source queue (one request at a time, MusicBrainz's one per second)
  extends to this.
- **Computation on the player is out.** The X1000 has no cycles for audio
  analysis; anything computed runs in a browser on a computer and is kept
  on the card in the app's data through the server.

## Outside sources

### ListenBrainz (fits; no key)

Origins `https://api.listenbrainz.org` and `https://labs.api.listenbrainz.org`
(`connect-src`); both answer `Access-Control-Allow-Origin: *`. Checked on
2026-10-22.

Without an account:

| What                 | Endpoint                                                                                                                                                                                                                                                                                                                                                                       | For                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Similar artists      | labs `similar-artists/json?artist_mbids=…&algorithm=…` → `[{artist_mbid, name, score, reference_mbid}]`                                                                                                                                                                                                                                                                        | "In the style of {artist}": the similar ones present on the card, then those absent. The artist page's shelf.                                                                                                              |
| Similar recordings   | labs `similar-recordings/json?recording_mbids=…&algorithm=…` → `[{recording_mbid, recording_name, artist_credit_name, release_mbid, score}]`; an `mlhd-similar-recordings` variant on the MLHD corpus                                                                                                                                                                          | "In the style of {track}".                                                                                                                                                                                                 |
| Popularity           | `POST /1/popularity/recording`, `/artist`, `/release`, `/release-group` (lists of ids) → listen and listener counts; `GET /1/popularity/top-recordings-for-artist/{mbid}` (**needs the user token since 2026-10-23**: 401 without one, "due to bad actors and AI scrapers"; the owner's token is optional in Settings) and `top-release-groups-for-artist/{mbid}` (still open) | "Best of {artist}" from what the card holds; an album's tracks by fame; "Deep cuts" (the least known in the collection); the artist's best-known albums the card lacks (MusicBrainz gives the discography, this ranks it). |
| Tags with weights    | `GET /1/metadata/artist/?artist_mbids=…&inc=tag`, `/1/metadata/recording/?recording_mbids=…&inc=tag`, `/1/metadata/release_group/?release_group_mbids=…&inc=tag`; labs `bulk-tag-lookup/json?recording_mbid=…` → `[{tag, tag_count, percent, source}]`                                                                                                                         | Community genres and moods with vote counts, fuller than the files' tags; genre pages that fill; mood lists. Tags carry `genre_mbid` where MusicBrainz knows the tag as a genre.                                           |
| Tag similarity       | labs `tag-similarity/json?tag=…` → `[{similar_tag, count}]`                                                                                                                                                                                                                                                                                                                    | "In the style of {genre}" without exact string matches; a radio by tag that widens.                                                                                                                                        |
| Fresh releases       | `GET /1/explore/fresh-releases/?release_date=YYYY-MM-DD&days=N` (N ≤ 90) → `[{release_name, artist_credit_name, artist_mbids, release_date, release_group_mbid, release_group_primary_type, release_tags, listen_count}]`; about ten thousand entries for 30 days                                                                                                              | "New from your artists": filtered by the collection's artist ids. Not similarity, but the same source and a feature of its own.                                                                                            |
| Site-wide statistics | `GET /1/stats/sitewide/artists`, `/recordings`, `/release-groups` with `range`                                                                                                                                                                                                                                                                                                 | "Popular now, from your collection". A weak signal, free.                                                                                                                                                                  |

"Similar albums" has no endpoint. It is built from the bricks: similar
artists, then their top release groups by popularity, intersected with the
collection; or release-group tags, weighted, for albums whose artists are
unrelated.

With the owner's account (token kept in the browser, as fanart.tv's key):

- **Scrobbling** (`POST /1/submit-listens`): the history on the card, from
  the player and the browser, sent as listens. In return ListenBrainz
  computes collaborative recommendations across all its users.
- **Recommendations** `GET /1/cf/recommendation/user/{name}/recording`
  (recording ids with scores) and the generated playlists (Weekly Jams,
  Weekly Exploration, Daily Jams) through the playlist API. Intersected with
  the card they are "My wave" as a streaming service has it; the rest is a
  list of what to add.
- **Feedback** `POST /1/recommendation/feedback/submit` (`rating`): our
  dislikes map onto it one to one.
- **LB Radio** `GET /1/explore/lb-radio?prompt=…&mode=easy|medium|hard`: a
  prompt of weighted terms (`artist:(name):3 tag:(trip hop):2 country:(…)`,
  `nosim` for no similar artists, `recs:` and `stats:` over the account),
  answered as a JSPF playlist of recording ids. **Needs a token**: without
  one the endpoint answers 401 (checked 2026-10-22), contrary to the first
  reading of the documentation.
- `GET /1/metadata/lookup/` (names to ids) also needs a token; MusicBrainz's
  own search replaces it.

Out of scope there: the art service (SVG cover grids; CSP would not show
them anyway), releases by cover colour (we have our own cover colours),
streaming-service ids by MBID.

### Last.fm (fits with a key)

`https://ws.audioscrobbler.com/2.0/` answers with CORS open; every method
needs an API key (free, personal, like fanart.tv's). `artist.getSimilar`,
`track.getSimilar`, `tag.getTopArtists`, `artist.getTopTags`: the
longest-standing similarity data, by name (MBIDs are accepted but patchy).
A second source behind ListenBrainz if its similarity proves thin for the
owner's collection.

### Discogs (fits with a token)

`https://api.discogs.com` answers with CORS open; search without a token is
limited (25 requests a minute), with a personal token 60. Its value is the
**styles** of a release ("Minimal Techno", "Dream Pop", "Shoegaze"), much
finer than genres; MusicBrainz links releases to Discogs where the editors
added the link. For "in the style of {album}" by style, and for genre pages
with sub-genres. Discogs's licence forbids caching its data beyond the
session in bulk; what we keep on the card must stay to the styles of the
owner's own releases.

### Wikidata (already an origin)

Genres (P136), "influenced by" (P737), members and collaborations, by the
artist's Wikidata id that MusicBrainz links. No new origin. Thin for lesser
artists, and influences are editorial rather than listening-based; a third
signal for "in the style of {artist}".

### Not fitting

- **Deezer**: no `Access-Control-Allow-Origin` (checked again 2026-10-22).
- **Spotify**: related artists and audio features are closed to new
  applications since late 2024; an application registration anyway.
- **AcousticBrainz**: frozen (no new submissions since 2022); its low-level
  features by MBID may still be read for old recordings, but coverage will
  only shrink.
- **Every Noise at Once**: no API.

## The collection itself

- **Tags and neighbourhood.** Genre, decade, artist, plus the tags above:
  enough for a first "in the style of" without any sound analysis.
- **The history as a graph.** Which tracks played in one session or queue,
  one after the other; a transition count "after A came B". For one listener
  the data is thin, but a wave needs little: the next track leans towards
  what followed its predecessor before. A skip before 30 s is a negative
  signal, a full play a positive one; dislikes are a hard exclusion
  already.
- **Audio features, computed in the browser.** Web Audio decodes 30 s from
  the middle of a track from the card's own route; Meyda (small, no WASM)
  gives tempo, energy, spectral centroid and chroma; Essentia.js with its
  MusiCNN model (WASM, a few MB) gives an embedding whose nearest neighbours
  are the real "in the style of {track}". Computed once, on a computer, as
  one more step of the library's state run; the vectors kept on the card in
  the app's data through the server, so that similarity is cheap on every
  device after. WASM needs `'wasm-unsafe-eval'` in the gateway's
  `script-src`: a server change, to be weighed when this stage comes.
- **Lyrics.** The LRC files beside tracks (LRCLIB, lrc.red) give text; a
  TF-IDF over them is a cheap theme signal, weak alone, useful for mood.

## What the owner would get

- **In the style of {artist}**: the artist page's shelf of similar artists
  on the card (ListenBrainz, Last.fm, Wikidata), then "also like this
  artist" for those absent.
- **In the style of {track}**: similar recordings on the card, later by
  audio features; one tap makes a queue of them.
- **In the style of {album}**: by the artists' similarity and the album's
  tags or styles.
- **Best of {artist}** and **Deep cuts**: by popularity, from the card.
- **The albums you lack**: the artist's best-known release groups absent
  from the card, beside the discography the edition view shows.
- **New from your artists**: fresh releases filtered by the collection's
  artists, on New.
- **My wave**: an endless queue that grows one track at a time as the queue
  nears its end, in the browser or on the DISC (the queue is filled by
  commands either way). The mix: neighbours of what was recently played and
  liked, by tags and features; what was not played lately; a little new.
  The same artist not within N tracks, dislikes out, skips lowering the
  weight of a neighbourhood. With the account: ListenBrainz's own
  recommendations intersected with the card, as the first ingredient. The
  live queue's preference axes are built (2027-01-01); the automatic M3U
  playlist of the same name is a separate thing, see below.

## Tuning My wave: the live queue (built 2027-01-01; classifiers 2027-01-02)

My Wave on `#/wave` is the endless queue whose next track is picked in the
browser as the queue runs. Its tuning panel sets four preference axes and
changes only that live queue. Do not confuse it with the automatic **M3U
`my_wave`**: the playlist written to the card's visible Playlists folder
(internal kind `my_wave`; the file is `My Wave.m3u` / `Моя волна.m3u` in
English / Russian, up to 50 tracks) and drawn by day from the history and, when
enabled, ListenBrainz. The M3U playlist is owned by the automatic playlists
and is not changed by the tuning panel.

### Where and how to use it

1. On Home, in the My Wave stage, press **Tune wave** (RU: **Настроить**;
   its tooltip is "Open My Wave") or open `#/wave` directly.
2. The **Wave settings** (RU: **Настройки волны**) panel sits under the
   featured track card and before the queue. It is expanded by default and
   can be collapsed; every choice is a native radio chip and takes effect
   at once.
3. Pick values in four groups:
   - **Mood**: Any (default), Energetic, Happy, Calm, Sad.
   - **Language**: Auto (default, follows the interface language — Russian
     UI prefers Russian songs, other UIs foreign), Any, Russian, Foreign,
     Instrumental. Choosing any value manually pins it; choosing Auto again
     resumes following the interface. Other axes never pin language.
   - **Familiar & new**: Balanced (default), Favorites, Discovery.
   - **Activity**: Any (default), Workout, Sleep, Work.
4. Under the controls the panel shows classifier coverage — "Wave
   classifiers: N of M tracks classified" — with a link to
   **Wave classification** on the Audio analysis page (`#/clap`). There the
   separate checkbox **Index Wave classifiers in the background** enables the
   model download, background pass, retry and rescan. An earlier CLAP consent
   does not enable it.
5. **Reset** (RU: **Сбросить**) restores the defaults (automatic language,
   any / balanced / any) and deletes the saved keys (v2 and the migrated v1).

Changes apply from the next track: before playback the preview is rebuilt,
and while a wave is active or paused the queued tail is rebuilt. Hydration of
the local index and each committed indexing batch also refresh the preview,
debounced; the current track keeps playing, live session feedback is kept,
and penalties for the unplayed discarded tail are released. Ordinary
album/playlist queues are not affected. With all content axes explicitly
neutral (mood Any, language Any, activity Any) and Balanced familiarity the
tuning is skipped entirely, so scoring, random jitter and the draw stay as
before; automatic language still applies as the effective language until
changed.

### What is stored, and where

One profile per browser and origin lives in `localStorage` under
`fiio-disc-host.wave-preferences.v2`. It holds only the four axis values,
with language stored as a mode (`auto` or an explicit choice). Track features,
lyrics, play history, likes, session feedback and the preview/queue are not
stored there. The profile is not written to the card or the server and does
not travel between browsers or devices. Unreadable or unknown stored values
fall back to the defaults per axis; if storage is unavailable the choice still
works in memory for the session. Clearing site data or using a private window
loses it.

**Migration:** the earlier `fiio-disc-host.wave-preferences.v1` key stored an
explicit language only (`any` meant neutral). On first load with no v2 key,
v1 is migrated: explicit Russian / Foreign / Instrumental choices stay
pinned, while v1 `any` becomes `auto` because the old history is unknown. The
migrated profile is written to v2 and v1 is kept until Reset; v2 takes
precedence on every later load. Reset clears both keys so an old v1 cannot
return on reload.

### Classifier results and the shared index

Mood, activity and language come from the Wave classifiers in
`docs/wave-classifiers.md` (AST AudioSet for mood/activity/styles, MMS-LID as
the default audio language adapter on Host, VoxLingua107 on the hosted lite
package, and lyric text language when lyrics are available). Title words,
genre tags, version marks and artist names no longer decide any axis.

Background indexing (`src/stores/waveIndexing.ts`) is opt-in and separate from
CLAP. It walks the library one track at a time, yields during playback and
CLAP indexing, reads lyrics from lyrics already in this session, Host
`/api/media/lyrics`, or USB `.lrc`/embedded tags, and never starts online
lyric searches. Results are compact: top labels with quantized scores
(0..10000), a state, a lyric fingerprint/state and adapter versions; no lyric
text, audio bytes or raw vectors. They live in the browser IndexedDB record
`wave-index-v1`, and when the page is served by Host they are shared through
`.fiio-disc-host/wave-index.json` via `/api/wave/index` with conditional GET
and PUT (ETag / If-Match; 412 re-reads and merges; 16 MiB request limit).
Other browsers get the same results from the player index and do not run
inference again for files with current signatures and adapter versions.
Results for changed file signatures or old adapter versions are ignored and
recomputed; a missing or damaged index is preserved rather than overwritten.

`pickNext` stays synchronous: it reads a Map by path and the current file
signature (`durationMs:addedAt`) from already hydrated memory, with no
Promise, network request, IndexedDB read or model call. After hydration and
committed batches, the preview refreshes with a short debounce; an active or
paused wave rebuilds only the queued tail.

### How the axes weigh a candidate

The tuning is an extra multiplier on the candidate's existing weight. It is
applied before the draw of the best twelve and does not replace the player's
usual signals: recency, same artist/album spacing, CLAP similarity or the
genre fallback, genre/artist live session feedback, the standard like bonus
×1.6, dislikes and unsupported-format exclusions still work as before, and
the final best twelve are drawn with their weights. The axes multiply
together, the result is clamped to 0.1–16, and no candidate is zeroed out
(dislikes and unplayable formats are excluded separately).

A missing classifier result or an unknown signal is **strictly ×1** on every
content axis — including absent mood and activity — with no penalty for
unknown. Only a known signal contributes: a confident match, a weaker known
link, or a known opposite signal. For language, lyric text language wins over
audio LID; a confident instrumental result is kept separately from an unknown
language and matches Instrumental.

| Axis                     | Value                                          | Extra multiplier                        |
| ------------------------ | ---------------------------------------------- | --------------------------------------- |
| Mood, Activity           | high-confidence match                          | ×2.5                                    |
| Mood, Activity           | weaker known link (medium/low confidence)      | ×1.4                                    |
| Mood, Activity           | known opposite signal only                     | ×0.6                                    |
| Mood, Activity           | unknown / no result / Any                      | ×1                                      |
| Language                 | high-confidence match (text, audio or instr.)  | ×4                                      |
| Language                 | high-confidence conflict                       | ×0.25                                   |
| Language                 | low-confidence match / conflict                | ×1.5 / ×0.8                             |
| Language                 | unknown / no result / Any                      | ×1                                      |
| Familiar & new: Balanced | all tracks                                     | ×1                                      |
| Favorites                | liked track                                    | ×4                                      |
| Favorites                | played at least 3 times                        | ×2                                      |
| Favorites                | artist with a liked or repeatedly played track | ×1.4                                    |
| Favorites                | otherwise                                      | ×1                                      |
| Discovery                | liked or played at least 3 times               | ×0.25                                   |
| Discovery                | unseen track of an unfamiliar artist           | ×3                                      |
| Discovery                | unseen track of a familiar or unknown artist   | ×2                                      |
| Discovery                | heard but not liked or repeated                | ×1.3                                    |
| Discovery                | no history                                     | only the liked rule above; otherwise ×1 |

For mood and activity a known match wins over an opposite signal; otherwise a
known opposite wins over a weak link. A track with no result at all has all
four content axes at ×1.

The familiar-artist set is built in one lazy pass over the library from
tracks that are liked or played at least 3 times, and is rebuilt when the
library, likes or listening stats change. Without any play history, Discovery
does not invent familiarity: it demotes liked or repeated tracks and leaves
the rest neutral (×1) except for those like-based rules.

### Model delivery, privacy and limits

- **Delivery.** The model package root is `models/wave-classifiers/v1/`
  relative to the page (same origin; works at `/`, under `/apps/Disc%20Player/`
  and on a Pages project path). `npm run prepare:wave-models -- --profile
full|lite` downloads pinned revisions, verifies sizes and SHA-256 hashes,
  writes `manifest.json` and licenses into a staging directory swapped in
  atomically. Host releases pack `full` (AST + MMS-LID + VoxLingua, 1,173,037,127
  bytes ≈ 1.1 GiB); hosted Pages packs `lite` (AST + VoxLingua, 199,111,246
  bytes ≈ 190 MiB, under the 100 MB per-file limit). Weights are never in
  git and ordinary `npm run check`/CI never download them or touch the
  network. The browser loads weights only for the enabled indices from the
  same origin; no CDN, no new origin in `origins.json`, no weakened CSP. On a
  strict gateway CSP without `'wasm-unsafe-eval'` the backend probe reports
  unavailable and no weights are fetched.
- **Licenses.** MMS-LID-126 is **CC-BY-NC-4.0, non-commercial only** and is
  the Host default (`nonCommercial: true` in the registry, warning in the
  package NOTICE); VoxLingua107 is Apache-2.0 and is the lite/hosted default;
  AST is BSD-3-Clause.
- **Privacy.** Audio is decoded and classified locally in this browser; no
  audio, lyric text, taste profile or history leaves the page. The shared
  index stores track paths (as keys), labels/scores, language codes and a
  lyric hash/state — never lyric text, audio bytes, raw vectors or the
  preference profile. The index lives in IndexedDB and, when Host serves the
  page, in `.fiio-disc-host/wave-index.json` on the card through the player's
  own endpoint.
- **Limitations.** Classification exists only for indexed tracks with the
  current file signature and adapter version; everything else stays neutral
  ×1. Audio LID is trained on speech, not singing, so a choir can be misread
  as a foreign language; short, mixed or low-margin lyrics are `ambiguous`
  (unknown, and audio LID is not used for ambiguous text); a confident
  instrumental needs two non-adjacent music-only windows, a single doubtful
  window stays unknown; silence or low music leaves moods/activities empty.
  No tempo or BPM is inferred. The index is capped by the player's 16 MiB
  request limit and a full model download is large; the gateway CSP may block
  WASM until the service allows `'wasm-unsafe-eval'`. The M3U `my_wave`
  playlist on the card is separate and unchanged.
- **Recovery.** Damaged localStorage per axis falls back to defaults and the
  choice still saves (v2); Reset clears old keys. A corrupt or unknown local
  wave record is kept and reported instead of being overwritten; the panel's
  Wave classification section offers Retry failed (clears temporary per-track
  errors and retries those tracks), Rescan (rechecks sidecar/embedded lyrics
  and missing tasks without discarding valid results) and re-enabling the
  background switch. Without Host (or over USB) results stay local-only; a
  transient player error retries (1 s, 3 s) and keeps local changes pending,
  a 412 re-reads and merges, a 413 refuses to send the oversized index, and a
  valid player snapshot can always restore another browser. If the model
  package is missing or WASM is blocked, nothing is downloaded and the wave
  simply stays neutral on classifier axes. Inspecting `#/clap` shows live
  status, download size, current track, error text and coverage counts.

### With a local library, CLAP, and no network

With playable music locally on the card, the whole tuning path runs from
the local library and needs neither network nor CLAP nor any external
source. CLAP remains optional: when its index is ready the existing audio
similarity still weights candidates as before, and without it the existing
genre fallback still applies; the tuning multiplies on top of either.
Classifier results are already shared between browsers through the player
index when Host is present, so a second browser needs no repeated inference.
The M3U `my_wave` automatic playlist is the one that may consult ListenBrainz
when that source is allowed; it is separate and unchanged.

## Order, if one source at a time

1. ListenBrainz similar artists and popularity: "In the style of {artist}",
   "Best of", "The albums you lack". Two origins in the server's catalog, a
   source behind the existing switch, domain code only. **Built 2026-10-23**
   (the plan's "ListenBrainz, stage 1"): Popular, Similar artists and
   "Also by" on the artist's page.
2. Tags with weights and tag similarity: fuller genres, "in the style of
   {genre}".
3. Similar recordings: "In the style of {track}", the first queue from it.
4. Fresh releases on New.
5. My wave from the history graph and the sources above.
6. The account: scrobbling, collaborative recommendations, LB Radio;
   feedback from dislikes. Only on the owner's own decision.
7. Audio features in the browser, with the CSP change, if the tags prove
   too coarse.

Last.fm and Discogs come in where ListenBrainz's data is thin for the
owner's collection, each with the owner's own key.

## Open questions for the owner

- Which of the products above come first; whether "My wave" is a playlist
  the page refreshes (as the automatic playlists are) or a live queue.
  **Decided 2026-10-23: a playlist on the player** (the plan's "My wave");
  the live queue may follow on the same scoring.
- Whether anything computed (features, the graph) lives in the app's data
  on the card or in the browser only.
- Whether the account stage is wanted at all.
