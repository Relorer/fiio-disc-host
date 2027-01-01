# SoundCloud audio fixture

`tone-6s.m4a` and the `hls/` files are a short synthetic AAC recording used by
SoundCloud download/assembly tests. They contain no third-party or personal
audio: a 6.0 s 440 Hz sine tone was generated locally and encoded with
ffmpeg's native AAC encoder (AAC-LC, 44100 Hz stereo, 128 kbps).

License: **CC0-1.0** (the repository author dedicates the generated fixture to
the public domain; no attribution required).

## Contents

| File                | Role                              | Duration            | SHA-256                                                            |
| ------------------- | --------------------------------- | ------------------- | ------------------------------------------------------------------ |
| `tone-6s.m4a`       | ordinary M4A control recording    | 6.000 s (container) | `4b27ff5ce76e9718c3fdceb0929aec7abdae40bb3c227c6d00c0a95df1279a1e` |
| `hls/init.mp4`      | fMP4 init (`ftyp` + `moov`)       | -                   | `c952523561f75919860a8668252005527ba37d82f1dcc669791209b3c2c7f3c7` |
| `hls/data000.m4s`   | media segment                     | 2.113016 s          | `b1d16e123a79094bb74a0a36f06ad56e851bef5702e536343e19c0773ddd2bc4` |
| `hls/data001.m4s`   | media segment                     | 2.089796 s          | `a897b3949c8bf860a06b7de4fa1622266fcb0f0794cfa2f415644d43a08e7f0e` |
| `hls/data002.m4s`   | media segment                     | 1.820408 s          | `2e8c65384eaf68400f30f8c25cd57555b6841d2b9c09d6645cdcb51013fb3a43` |
| `hls/playlist.m3u8` | VOD playlist with `#EXT-X-MAP`    | sum 6.023220 s      | `b16b1428123e6cacbcbe9d311fae4705570c320b67d9a28c9e81eac05f43fdbb` |
| `manifest.json`     | machine-readable inventory/hashes | -                   | -                                                                  |

The HLS parts concatenate in order (`init`, `data000`, `data001`, `data002`)
to a decodable fragmented MP4 with duration 6.023220 s. The segments follow
the SoundCloud fMP4 layout (`EXT-X-MAP` init plus `.m4s` media parts), with
relative URIs for local tests. `tone-6s.m4a` is the ordinary non-fragmented
M4A reference for tag/assembly checks.

## Generation

Commands used (ffmpeg 6.0 static build from `ffmpeg-static`, native AAC):

```sh
ffmpeg -y -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=6" \
  -af "volume=0.25" -ac 2 -c:a aac -profile:a aac_low -b:a 128k \
  -metadata title="Synthetic Test Tone" \
  -metadata artist="fiio-disc-host fixtures" \
  -movflags +faststart tone-6s.m4a

mkdir -p hls
(cd hls && ffmpeg -y -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=6" \
  -af "volume=0.25" -ac 2 -c:a aac -profile:a aac_low -b:a 128k \
  -f hls -hls_time 2.1 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "data%03d.m4s" playlist.m3u8)
```

## Verification

The macOS Homebrew `/opt/homebrew/bin/ffprobe` on the authoring machine was
unusable (linked against `libx265.216.dylib` while Homebrew provides
`.217`), so verification used standalone `ffprobe` 4.4 and `ffmpeg` 6.0 from
npm packages in a temporary directory; nothing was installed into the repo.

```text
ffprobe -v error -show_entries format=format_name,duration,bit_rate:stream=codec_name,codec_long_name,profile,sample_rate,channels,bit_rate -of json tone-6s.m4a
  streams[0]: codec_name=aac, codec_long_name=AAC (Advanced Audio Coding),
               profile=LC, sample_rate=44100, channels=2, bit_rate=128231
  format:     format_name=mov,mp4,m4a,3gp,3g2,mj2, duration=6.000000,
               bit_rate=131309
ffmpeg -v error -i tone-6s.m4a -f null -
  exit 0, no diagnostics
cat hls/init.mp4 hls/data000.m4s hls/data001.m4s hls/data002.m4s > joined.mp4
ffprobe joined.mp4: codec_name=aac, profile=LC, sample_rate=44100, channels=2,
                    format duration=6.023220
ffmpeg -v error -i joined.mp4 -f null -
  exit 0, no diagnostics
```

Tests should read files and expected values from `manifest.json` instead of
running ffprobe/ffmpeg at test time.
