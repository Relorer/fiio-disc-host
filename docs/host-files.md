# Host card file contract

The Host HTTP server and the Host branch of Card → Files share this API.
The stock service gateway keeps its own contract. The file manager uses
the current same-origin connection and authentication. Path segments are
UTF-8 and individually percent encoded. Card paths start with a slash.
The Host uses selected WebDAV methods and a lightweight JSON directory
representation. It does not advertise full DAV compliance.

## Using the workspace

Open **Card → Files** on a Host. Each new tab opens in **Grid view**.
Choose **List view** beside the sort controls for a compact list. The
grid adjusts its column count to the width of the pane. Click once to
select an item. Double-click, double-tap, press Enter or use the arrow
to open it.

Use **+** to open another tab. Drag a tab toward the edge of a pane.
The highlighted area previews the split. Release to place the tab there.
Split any pane again to build a nested layout. On screens up to 700 px
wide the panes stack vertically. Drop a tab in the center of another
pane to group them. Empty panes disappear automatically. Each tab keeps
its directory, history, sort order, selection, filter, view and scroll
position.

Drag a divider to resize neighboring panes, or focus it and use the
arrow keys. Double-click a divider to give both sides equal space.
Each pane reserves space for the controls and a row of files. Scroll
to reach panes that no longer fit on the screen.

- Hold Shift to select a range. Ctrl/Cmd-click, press Space or long-press
  on a touch screen to toggle individual items. **Select all** or Ctrl/Cmd+A
  selects all visible items. Selected items have a highlighted background.
  Escape clears the selection. F2 renames an item. Delete opens a confirmation.
  Confirming a Host delete permanently removes the selected contents.
- Drop onto a folder, a tab or the open space in a pane to move. Hold Ctrl,
  Cmd or Alt while dropping to copy instead. A check mark indicates an
  available target. A crossed circle means the drop will have no effect,
  for example when dragging a folder into itself. **Move** and **Copy**
  open a destination picker and also work on touch screens.
- Drop files or a directory from the computer to start a background upload.
  The file manager uses conditional HTTP creation. The raw USB protocol
  checks for an existing file immediately before transfer with HEAD. This
  leaves a race if another client writes the same path during a USB upload.
  Directory uploads reconstruct the tree from files. Empty directories can
  be created separately.
- Open an image, audio track or video for browser playback or preview.
  UTF-8 text files of supported types up to 256 KiB can be edited. Use
  Ctrl/Cmd+S to save. On a conflict, copy the draft before reloading.
- Select a single file to download it directly. Select a directory or
  multiple entries to download one uncompressed TAR of the visible files
  and folders. The browser fetches files sequentially, then assembles the
  archive using blobs. Allow space for the whole archive. Cancel stops the
  download without modifying anything on the card.

## Read a directory

Request `GET /files/Music/?list=1` or `GET /files/?list=1` for the root.
The trailing slash keeps USB requests on the HTTP bridge. An ordinary
GET without the query still renders the HTML browser. A successful JSON
reply contains only immediate visible regular files and directories.
Entries use the manifest shape and absolute card paths without trailing
slashes. File size is in bytes and mtime is in Unix seconds.

```json
{
  "entries": [
    {
      "name": "Song.flac",
      "path": "/Music/Song.flac",
      "is_dir": 0,
      "size": 321,
      "mtime": 100
    }
  ]
}
```

Honor If-None-Match on listings with a matching ETag and return 304.
Base the validator on directory contents including child metadata. Never
use a parent timestamp alone. Return an error if a complete listing cannot
be produced. A legacy Host returns HTML, allowing the client to fall back
to its shared manifest. Keep conditional editing disabled on legacy hosts.

## Change files

- `MKCOL /files/New` creates one directory. A conflict is a failure.
- `PUT /files/notes.txt` with `If-None-Match: *` creates a new file.
  To edit, read the file and send the returned ETag as `If-Match` on PUT.
  Check at publication and return 412 on a failed condition. A successful
  PUT returns the new ETag so edits can continue in place. Missing
  validators disable editing. Plain PUT remains available to older upload clients.
- `MOVE` and `COPY` take a same-share `Destination: /files/Other/name`
  and `Overwrite: F`. Allow a new leaf name. A collision returns 412.
  Copy directory trees on the server. Reject a destination inside the
  source, the root as a source, links and ambiguous paths.
- `DELETE` removes a file or empty folder. Removing a nonempty directory
  requires `Depth: infinity` and explicit user confirmation in the UI.
  Never follow links or remove the share root. Report incomplete operations.

After a batch, read affected parents again, including on an uncertain
response. Never replay a write automatically. A local directory refresh
is independent of the recursive library manifest. Keep the latter for
media consumers and explicit whole-card scans.

## Limits and consistency

A request target can contain up to 1023 bytes including percent escapes
and query. Each decoded name can contain up to 255 bytes. A folder listing
supports 20,000 visible entries. Tree operations are bounded to 32 levels
and 20,000 entries. Copy excludes hidden and system descendants. Recursive
deletion removes the entire selected tree including hidden descendants.

The server journals up to 512 changes. A warm manifest refresh reads
affected parents, scans new subtrees and renders a new immutable JSON
snapshot. A cold or truncated index, a card swap, an ambiguous change or a
journal overflow falls back to a full walk. USB bulk writes bypass the HTTP
handlers, so a completed USB batch requests a full refresh. Directory reads
are independent of this work. Thumbnail cache writes under the internal
thumbs directory do not invalidate the media index.
