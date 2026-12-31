# Host card file contract

The Host HTTP server and the Host branch of Card → Files share this API.
The stock service gateway keeps its own contract. The file manager uses
the current same-origin connection and authentication. Path segments are
UTF-8 and individually percent encoded. Card paths start with a slash.
The Host uses selected WebDAV methods and a lightweight JSON directory
representation. It does not advertise full DAV compliance.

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
