# SoundCloud synthetic fixtures

All files in this directory are synthetic and offline. They contain no live
`client_id`, signed URL, JWT or personal data; CDN/playback hosts use the
reserved `.test` TLD and signatures are replaced by `fixture=unsigned` or
`fixture-placeholder`.

- `routes.json` is the route table for `../soundcloud_mock_transport.c`
  (URL path + required query subset, HTTP status, response body file,
  content type, optional `retryAfter`).
- Client-id bootstrap fixtures: `web_home.html` (synthetic page with one
  ignored script and nine `a-v2.sndcdn.com/assets/*.js` tags, matching the
  live page shape where the client_id is only in the ninth bundle),
  `web_player_empty.js` (first eight assets without a client_id) and
  `web_player.js` (ninth asset; contains only the explicitly reserved
  32-character placeholder `fixtureclientid00000000000000000`, not a live key).
- Upstream response fixtures: `search_page1.json`, `search_page2.json`,
  `resolve_track.json`, `resolve_playlist.json`, `track_details.json`,
  `track_details_blocked.json`, `transcoding_aac_160k.json`,
  `transcoding_aac_96k.json`, `hls_aac_160k.m3u8`, `hls_aac_96k.m3u8`,
  `hls_adts_synthetic.m3u8`, `hls_master_aac.m3u8`,
  `hls_relative_synthetic.m3u8`, `hls_byterange_synthetic.m3u8`,
  `error_401.body`, `error_404.json`,
  `error_429.json`, `error_503.json`, `cover.jpg`, `cover.png`,
  `cover_bad.bin`, and the S5 availability/cover matrix
  `track_details_96_only.json`, `track_details_no_format.json`,
  `track_details_snipped.json`, `track_details_geo_blocked.json`,
  `track_details_go_plus.json`, `track_details_drm_ctr.json`,
  `track_details_drm_cbc.json`, `track_details_mixed_drm.json`,
  `track_details_snipped_mixed.json`, `track_details_cover_png.json`,
  `track_details_bad_cover.json`.
- `expected/*.json` are the normalized Host contract responses for those
  fixtures (see `docs/soundcloud.md`).

Run `bash scripts/tests/run_soundcloud_tests.sh` from the repository root to
check fixture consistency, contract shapes, secret hygiene and every mock
transport route. Do not add recorded real API payloads, live keys or signed
URLs here; see `docs/soundcloud.md` for the upstream behavior that is
confirmed versus assumed.
