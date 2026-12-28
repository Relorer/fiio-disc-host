package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	bt "github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
)

const state = ".fiio-disc-host/torrents"

var invalid = errors.New("invalid")

type request struct {
	Priority, MaxActive     int
	Sequential              bool
	Op, ID, Dir             string
	Data                    []byte
	Selected                []int
	Minutes, DownKiB, UpKiB int
}
type file struct {
	Name       string
	Size, Done int64
	Wanted     bool
}
type summary struct {
	Priority                        int
	Sequential                      bool
	ID, Name, Dir, Status           string
	Added, Received, Sent, Down, Up int64
	Peers, Seeds                    int
	Files                           []file
}
type job struct {
	reserved []bool
	current  int
	summary
	req                request
	spec               *bt.TorrentSpec
	private            bool
	pieceLength        int64
	active             *bt.Torrent
	lastRead, lastSent int64
	last               time.Time
	failed             *atomic.Bool
}
type engine struct {
	maxActive     int
	root          *os.Root
	client        *bt.Client
	privateClient *bt.Client
	jobs          map[string]*job
	powered       bool
	low           bool
	limit         speedLimit
	notify        *os.File
}

func valid(s string) bool {
	return fs.ValidPath(s) && utf8.ValidString(s) && !strings.ContainsAny(s, "\\:\x00\r\n") && s != "." && !strings.HasSuffix(s, ".") && !strings.HasSuffix(s, " ") && !strings.EqualFold(s, "apps") && !strings.HasPrefix(s, ".")
}
func parse(q request) (*job, error) {
	if q.Priority < -1 || q.Priority > 1 || len(q.Data) > 2<<20 || len(q.Dir) > 1024 || len(q.Selected) > 2048 {
		return nil, invalid
	}
	mi, err := metainfo.Load(bytes.NewReader(q.Data))
	if err != nil {
		return nil, invalid
	}
	i, err := mi.UnmarshalInfo()
	if err != nil || i.HasV2() || i.PieceLength <= 0 || i.PieceLength > 64<<20 || len(i.Pieces) > 20*65536 || len(i.Files) > 2048 {
		return nil, invalid
	}
	j := &job{req: q, private: i.Private != nil && *i.Private, pieceLength: i.PieceLength}
	j.Priority, j.Sequential = q.Priority, q.Sequential
	j.Status = "checking"
	j.ID = mi.HashInfoBytes().HexString()
	j.Name = i.BestName()
	j.Dir = strings.Trim(q.Dir, "/")
	if j.Dir == "" {
		j.Dir = "."
	}
	if j.Dir != "." {
		for _, part := range strings.Split(j.Dir, "/") {
			if !valid(part) {
				return nil, invalid
			}
		}
	}
	selected := map[int]bool{}
	for _, k := range q.Selected {
		if selected[k] {
			return nil, invalid
		}
		selected[k] = true
	}
	seen := map[string]bool{}
	var size int64
	for k, f := range i.UpvertedFiles() {
		parts := append([]string{j.Name}, f.BestPath()...)
		for _, s := range parts {
			if !valid(s) || strings.Contains(s, "/") {
				return nil, invalid
			}
		}
		name := path.Join(parts...)
		key := strings.ToLower(name)
		if seen[key] || len(name) > 1024 || f.Length < 0 || f.Length > 1<<42 {
			return nil, invalid
		}
		seen[key] = true
		size += f.Length
		j.Files = append(j.Files, file{Name: name, Size: f.Length, Wanted: selected[k]})
		j.reserved = append(j.reserved, selected[k])
		delete(selected, k)
	}
	if (len(i.Files) > 0 && i.Length != 0) || size == 0 || len(selected) > 0 || (size+i.PieceLength-1)/i.PieceLength*20 != int64(len(i.Pieces)) {
		return nil, invalid
	}
	j.spec, err = bt.TorrentSpecFromMetaInfoErr(mi)
	if err != nil {
		return nil, invalid
	}
	j.spec.DhtNodes = nil
	j.spec.Webseeds = nil
	j.Added = time.Now().Unix()
	return j, nil
}
func (e *engine) start(j *job) error {
	client := &e.client
	if j.private {
		client = &e.privateClient
	}
	if *client == nil {
		c := bt.NewDefaultClientConfig()
		e.limit.init()
		c.DownloadRateLimiter = e.limit.download
		c.UploadRateLimiter = e.limit.upload
		c.Seed = true
		c.NoDHT = j.private
		c.DisablePEX = j.private
		c.DisableWebtorrent = true
		c.DisableWebseeds = true
		c.NoDefaultPortForwarding = true
		c.DisableIPv6 = true
		c.ListenPort = 0
		c.EstablishedConnsPerTorrent = 8
		c.HalfOpenConnsPerTorrent = 3
		c.TotalHalfOpenConns = 6
		c.PieceHashersPerTorrent = 1
		c.DefaultStorage = &disk{root: e.root}
		cl, err := bt.NewClient(c)
		if err != nil {
			return err
		}
		*client = cl
	}
	d := &disk{root: e.root}
	var pos int64
	for k, f := range j.Files {
		name := path.Join(j.Dir, f.Name)
		if f.Wanted && f.Size == 0 {
			if err := e.root.MkdirAll(path.Dir(name), 0755); err != nil {
				return err
			}
			file, err := e.root.OpenFile(name, os.O_CREATE|os.O_WRONLY, 0644)
			if err != nil {
				return err
			}
			file.Close()
		}
		if !f.Wanted {
			name = fmt.Sprintf("%s/%s/%d", state, j.ID, k)
		}
		// Only the first and last overlapping pieces of skipped files can be requested.
		if !f.Wanted && f.Size > 2*j.pieceLength {
			first := (pos/j.pieceLength + 1) * j.pieceLength
			last := (pos + f.Size - 1) / j.pieceLength * j.pieceLength
			d.spans = append(d.spans, span{pos, first, name}, span{first, last, ""}, span{last, pos + f.Size, name + ".tail"})
		} else {
			d.spans = append(d.spans, span{pos, pos + f.Size, name})
		}
		pos += f.Size
	}
	j.spec.Storage = d
	t, _, err := (*client).AddTorrentSpec(j.spec)
	if err != nil {
		return err
	}
	flag := new(atomic.Bool)
	t.SetOnWriteChunkError(func(error) { flag.Store(true) })
	j.failed = flag
	j.active = t
	j.last = time.Now()
	j.Status = "checking"
	j.current = -1
	if j.Sequential {
		j.nextFile()
		return nil
	}
	for k, f := range t.Files() {
		if j.Files[k].Wanted {
			f.Download()
		}
	}
	return nil
}
func (j *job) stop(status string) {
	if j.active != nil {
		j.sample()
		j.active.Drop()
		j.active = nil
	}
	j.Peers = 0
	j.Seeds = 0
	j.Down = 0
	j.Up = 0
	j.lastRead = 0
	j.lastSent = 0
	j.Status = status
}
func (j *job) sample() bool {
	s := j.active.Stats()
	j.Peers = s.ActivePeers
	j.Seeds = s.ConnectedSeeders
	r, w := s.BytesReadData.Int64(), s.BytesWrittenData.Int64()
	seconds := time.Since(j.last).Seconds()
	j.Down = int64(float64(r-j.lastRead) / seconds)
	j.Up = int64(float64(w-j.lastSent) / seconds)
	j.Received += r - j.lastRead
	j.Sent += w - j.lastSent
	j.lastRead = r
	j.lastSent = w
	j.last = time.Now()
	done, checking := true, false
	for k, f := range j.active.Files() {
		m := &j.Files[k]
		if !m.Wanted {
			continue
		}
		m.Done = 0
		for _, p := range f.State() {
			if p.Complete {
				m.Done += p.Bytes
			}
			checking = checking || p.Hashing || p.QueuedForHash
		}
		done = done && m.Done == m.Size
	}
	j.Status = "downloading"
	if checking {
		j.Status = "checking"
	}
	return done && !checking
}
func (e *engine) tick(j *job) {
	if j.Status == "paused" || j.Status == "error" {
		return
	}
	if e.low {
		if j.Status != "auto" && j.Status != "low" {
			j.stop("low")
		}
		return
	}
	if j.active == nil {
		if j.Status == "auto" && !e.powered {
			return
		}
		if e.start(j) != nil {
			j.stop("error")
		}
		return
	}
	done := j.sample()
	if j.failed.Load() {
		j.stop("error")
	} else if !done && j.Sequential {
		j.nextFile()
	} else if done {
		if e.powered {
			j.Status = "seeding"
		} else {
			j.stop("auto")
		}
	}
}

type record struct {
	Reserved              []bool
	Request               request
	Added, Received, Sent int64
	Paused, Auto          bool
	Progress              []int64
}

func (e *engine) save(j *job) error {
	r := record{j.reserved, j.req, j.Added, j.Received, j.Sent, j.Status == "paused", j.Status == "auto" || j.Status == "seeding", nil}
	for _, f := range j.Files {
		r.Progress = append(r.Progress, f.Done)
	}
	return e.writeState(state+"/"+j.ID+".json", r)
}
func (e *engine) writeState(name string, r any) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	if err = e.root.WriteFile(name+".new", b, 0600); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return os.Rename(filepath.Join(e.root.Name(), name+".new"), filepath.Join(e.root.Name(), name))
	}
	return e.root.Rename(name+".new", name)
}
func (e *engine) restore() {
	if b, err := e.root.ReadFile(state + "/slots"); err == nil {
		n, _ := strconv.Atoi(string(b))
		if n >= 1 && n <= 8 {
			e.maxActive = n
		}
	}
	entries, _ := fs.ReadDir(e.root.FS(), state)
	for _, entry := range entries {
		if len(e.jobs) >= 8 || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		if info, err := entry.Info(); err != nil || !info.Mode().IsRegular() || info.Size() > 4<<20 {
			continue
		}
		b, err := e.root.ReadFile(state + "/" + entry.Name())
		var r record
		if err != nil || json.Unmarshal(b, &r) != nil {
			continue
		}
		j, err := parse(r.Request)
		if err != nil || entry.Name() != j.ID+".json" || len(r.Progress) != len(j.Files) {
			continue
		}
		if len(r.Request.Selected) == 0 {
			continue
		}
		for k, v := range r.Reserved {
			if k < len(j.reserved) && v {
				j.reserved[k] = true
			}
		}
		j.Added = r.Added
		j.Received = r.Received
		j.Sent = r.Sent
		for k, n := range r.Progress {
			j.Files[k].Done = n
		}
		if r.Auto {
			j.Status = "auto"
		}
		if r.Paused {
			j.Status = "paused"
		}
		e.jobs[j.ID] = j
	}
}
func (e *engine) handle(q request) (any, error) {
	if q.Op != "list" {
		e.activity()
	}
	switch q.Op {
	case "slots":
		if q.MaxActive < 1 || q.MaxActive > 8 {
			return nil, invalid
		}
		if e.root.MkdirAll(state, 0700) != nil || e.writeState(state+"/slots", q.MaxActive) != nil {
			return nil, errors.New("disk")
		}
		e.maxActive = q.MaxActive
		e.schedule()
		return true, nil
	case "limit":
		return true, e.limit.set(q.Minutes, q.DownKiB, q.UpKiB, time.Now())
	case "list":
		jobs := []summary{}
		for _, j := range e.jobs {
			jobs = append(jobs, j.summary)
		}
		return map[string]any{"maxActive": e.slots(), "jobs": jobs, "powered": e.powered, "low": e.low, "remaining": e.limit.remaining(time.Now()), "downKiB": e.limit.downKiB, "upKiB": e.limit.upKiB}, nil
	case "dirs":
		dir := strings.Trim(q.Dir, "/")
		if dir == "" {
			dir = "."
		}
		entries, err := fs.ReadDir(e.root.FS(), dir)
		if err != nil {
			return nil, invalid
		}
		names := []string{}
		for _, f := range entries {
			if f.IsDir() && valid(f.Name()) {
				names = append(names, f.Name())
			}
		}
		return names, nil
	case "preview", "add":
		j, err := parse(q)
		if err != nil {
			return nil, err
		}
		if q.Op == "preview" {
			return j.summary, nil
		}
		if len(q.Selected) == 0 {
			return nil, invalid
		}
		if e.jobs[j.ID] != nil {
			return nil, errors.New("duplicate")
		}
		if len(e.jobs) >= 8 {
			return nil, errors.New("limit")
		}
		if err := e.checkPaths(j, nil); err != nil {
			return nil, err
		}
		if e.root.MkdirAll(state, 0700) != nil || e.root.MkdirAll(j.Dir, 0755) != nil || e.save(j) != nil {
			return nil, errors.New("disk")
		}
		e.jobs[j.ID] = j
		e.schedule()
		return true, nil
	}
	j := e.jobs[q.ID]
	if j == nil {
		return nil, invalid
	}
	switch q.Op {
	case "update":
		return true, e.update(j, q)
	case "pause":
		j.stop("paused")
	case "resume":
		if j.active == nil {
			j.Status = "queued"
		}
	case "remove":
		j.stop("paused")
		if e.root.Remove(state+"/"+j.ID+".json") != nil {
			return nil, errors.New("disk")
		}
		delete(e.jobs, j.ID)
		e.root.RemoveAll(state + "/" + j.ID)
		e.schedule()
		return true, nil
	default:
		return nil, invalid
	}
	e.schedule()
	if e.save(j) != nil {
		return nil, errors.New("disk")
	}
	return true, nil
}
func power() bool {
	files, _ := filepath.Glob("/sys/class/power_supply/*/online")
	for _, name := range files {
		dir := filepath.Dir(name)
		kind, _ := os.ReadFile(filepath.Join(dir, "type"))
		if filepath.Base(dir) == "cw221X-bat" || strings.TrimSpace(string(kind)) == "Battery" {
			continue
		}
		if b, _ := os.ReadFile(name); strings.TrimSpace(string(b)) == "1" {
			return true
		}
	}
	b, _ := os.ReadFile("/sys/class/power_supply/cw221X-bat/current_now")
	n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return n > 0
}

// Keep the clock running for seeding, queued jobs, low-battery recovery
// and client cleanup. A paused or empty queue can sleep until the next RPC.
func (e *engine) needsTick() bool {
	if e.client != nil || e.privateClient != nil {
		return true
	}
	for _, j := range e.jobs {
		if j.active != nil || (j.Status != "paused" && j.Status != "error") {
			return true
		}
	}
	return false
}

func main() {
	runtime.GOMAXPROCS(1)
	debug.SetMemoryLimit(32 << 20)
	if exe, err := os.Executable(); err == nil {
		os.Setenv("SSL_CERT_FILE", filepath.Join(filepath.Dir(exe), "ca-certificates.crt"))
	}
	root, err := os.OpenRoot(os.Args[1])
	if err != nil {
		return
	}
	e := engine{root: root, jobs: map[string]*job{}}
	if len(os.Args) > 2 && os.Args[2] == "activity" {
		e.notify = os.NewFile(3, "host-activity")
	}
	e.refreshBattery()
	e.restore()
	input := make(chan request)
	go func() {
		defer close(input)
		s := bufio.NewScanner(os.Stdin)
		s.Buffer(nil, 4<<20)
		for s.Scan() {
			var q request
			if json.Unmarshal(s.Bytes(), &q) != nil {
				q = request{}
			}
			input <- q
		}
	}()
	out := json.NewEncoder(os.Stdout)
	var timer *time.Ticker
	var ticks <-chan time.Time
	batteryAt := time.Now()
	cycles := 0
	for {
		if e.needsTick() {
			if timer == nil {
				timer = time.NewTicker(2 * time.Second)
				ticks = timer.C
			}
		} else if timer != nil {
			timer.Stop()
			timer, ticks = nil, nil
		}
		select {
		case q, ok := <-input:
			if !ok {
				for _, j := range e.jobs {
					if j.active != nil {
						j.stop(j.Status)
						e.save(j)
					}
				}
				return
			}
			if timer == nil {
				now := time.Now()
				e.limit.remaining(now)
				if q.Op != "list" || now.Sub(batteryAt) >= 2*time.Second {
					e.refreshBattery()
					batteryAt = now
				}
			}
			result, err := e.handle(q)
			if err != nil {
				result = map[string]string{"error": err.Error()}
			}
			if out.Encode(result) != nil {
				return
			}
		case <-ticks:
			batteryAt = time.Now()
			cycles++
			e.refreshBattery()
			e.limit.remaining(time.Now())
			e.schedule()
			var public, private bool
			for _, j := range e.jobs {
				old := j.Status
				before := j.Received + j.Sent
				if j.active != nil {
					e.tick(j)
				}
				if j.Received+j.Sent > before {
					e.activity()
				}
				if old != j.Status || j.active != nil && cycles%30 == 0 {
					e.save(j)
				}
				if j.active != nil {
					if j.private {
						private = true
					} else {
						public = true
					}
				}
			}
			if !private && e.privateClient != nil {
				e.privateClient.Close()
				e.privateClient = nil
			}
			if !public && e.client != nil {
				e.client.Close()
				e.client = nil
			}
		}
	}
}
