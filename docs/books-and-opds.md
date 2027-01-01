# Books and OPDS

Implementation plan for [issue #1](https://github.com/Relorer/fiio-disc-host/issues/1).
The acceptance case is a reader finding the same book on the web and on an
e-reader, choosing between two files and seeing an edited title in both places.

## 1. Shared library and contract

- Document the Host API in the local gateway contract before wiring the web
  client. The player owns the catalog. A reader must be able to browse after
  a restart without first opening the web app.
- Discover books inside the configured HTTP share, with a scope for book
  folders. Start with EPUB, FB2 and PDF. Bound memory and scanning work on
  the Disc. Refresh after file changes and omit missing downloads.
- Give each book a stable ID, title, authors, series and position, language,
  description and optional cover. Give each file its own ID, format, media
  type, size in bytes and download URL. Keep IDs independent of editable text.
- Initially group matching stems within the same directory across formats.
  Keep ambiguous editions separate. Allow a user to attach a differently
  named variant or detach a wrongly grouped one without deleting the file.
  Persist grouping and edits atomically on the card, scoped to the share.
- Read available metadata and covers from EPUB and FB2 with bounded parsing.
  Fall back to a filename and placeholder for missing or damaged metadata.
  Prefer saved edits on rescan. Keep original files intact.
- A future converter can register its output as another variant after a
  successful write. Only offer downloads for files that actually exist.
  Running a conversion engine on the player is outside this iteration.

## 2. Media → Books

- Follow the existing Vue media navigation, folder settings and localization
  conventions. Provide English and Russian strings, phone and desktop layouts,
  light and dark themes, and loading, empty and error states.
- Show one cover per book, authors, series, formats and sizes. Support search
  by title, author or series. Show individual downloads with exact file sizes
  in the details view and provide editing and variant management there.
- Save changes through the Host API and read them back. Surface write errors.
  Show a copyable OPDS catalog address using the current origin and port.

## 3. OPDS for e-readers

- Serve [OPDS 1.2](https://specs.opds.io/opds-1.2) under `/opds/` in HTTP
  mode. Reuse Host authentication, share restrictions and streaming. Keep
  the existing protocol selector and other services unchanged.
- Provide navigation to all books, authors and series, with pagination for
  large collections. Publish one Atom entry per book with stable IDs,
  timestamps, available images and one acquisition link per file.
- Escape XML and encode URLs, including non-ASCII names. Resolve IDs only
  within the authorized catalog. Apply access checks to feeds, covers,
  downloads and edits. Keep the OPDS routes read-only.

## 4. Acceptance and documentation

- Use fictional fixtures with two formats, different editions, Cyrillic,
  XML punctuation, missing art, malformed files and an empty collection.
  Test rescans, grouping changes, persistence across restart and access
  control, including requests outside the share.
- Parse the feeds with an XML client, navigate from the root, compare both
  downloads byte for byte and confirm a web edit reaches OPDS. Verify
  operation with and without a configured password and with a custom port.
- Run native checks and web checks, including browser flows. Record results
  and any hardware-only checks left in the project plan. Document the
  connection URL, credentials, folder selection and conversion scope in
  English and Russian.
