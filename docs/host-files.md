# Host card file contract

Planned for the Host HTTP server and the Host branch of Card → Files.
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
  Check at publication and return 412 on a failed condition. Missing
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
