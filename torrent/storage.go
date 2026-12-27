package main

import (
	"context"
	"io"
	"os"
	"path"
	"sort"
	"sync/atomic"

	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
)

// Keep overlap bytes from unwanted files out of the media folders.
// Recheck pieces on open, including after an unclean shutdown.
type disk struct {
	root  *os.Root
	spans []span
}
type span struct {
	start, end int64
	name       string
}
type piece struct {
	*disk
	offset int64
	status atomic.Int32
}

func (d *disk) OpenTorrent(_ context.Context, i *metainfo.Info, _ metainfo.Hash) (storage.TorrentImpl, error) {
	pieces := make([]piece, i.NumPieces())
	for n := range pieces {
		pieces[n].disk = d
		pieces[n].offset = int64(n) * i.PieceLength
	}
	return storage.TorrentImpl{Piece: func(p metainfo.Piece) storage.PieceImpl { return &pieces[p.Index()] }, Close: func() error { return nil }}, nil
}
func (p *piece) MarkComplete() error    { p.status.Store(1); return nil }
func (p *piece) MarkNotComplete() error { p.status.Store(-1); return nil }
func (p *piece) Completion() storage.Completion {
	v := p.status.Load()
	return storage.Completion{Ok: v != 0, Complete: v == 1}
}
func (p *piece) ReadAt(b []byte, off int64) (int, error)  { return p.transfer(b, off, false) }
func (p *piece) WriteAt(b []byte, off int64) (int, error) { return p.transfer(b, off, true) }
func (p *piece) transfer(b []byte, off int64, write bool) (int, error) {
	pos := p.offset + off
	n := 0
	for k := sort.Search(len(p.spans), func(k int) bool { return p.spans[k].end > pos }); n < len(b); k++ {
		if k >= len(p.spans) {
			return n, io.ErrUnexpectedEOF
		}
		s := p.spans[k]
		if s.name == "" {
			return n, io.EOF
		}
		if s.start == s.end {
			continue
		}
		flags := os.O_RDONLY
		if write {
			if err := p.root.MkdirAll(path.Dir(s.name), 0755); err != nil {
				return n, err
			}
			flags = os.O_CREATE | os.O_WRONLY
		}
		f, err := p.root.OpenFile(s.name, flags, 0644)
		if os.IsNotExist(err) && !write {
			return n, io.EOF
		}
		if err != nil {
			return n, err
		}
		part := b[n : n+int(min(int64(len(b)-n), s.end-pos))]
		var count int
		if write {
			count, err = f.WriteAt(part, pos-s.start)
		} else {
			count, err = f.ReadAt(part, pos-s.start)
		}
		closeErr := f.Close()
		n += count
		pos += int64(count)
		if err != nil {
			return n, err
		}
		if closeErr != nil {
			return n, closeErr
		}
	}
	return n, nil
}
