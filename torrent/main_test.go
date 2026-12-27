package main

import (
	"bytes"
	"os"
	"testing"
	"time"

	bt "github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
)

func local(t *testing.T) *engine {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c := bt.NewDefaultClientConfig()
	c.SetListenAddr("127.0.0.1:0")
	c.Seed = true
	c.DisableIPv6 = true
	c.NoDHT = true
	c.DisableTrackers = true
	c.NoDefaultPortForwarding = true
	c.DefaultStorage = &disk{root: root}
	client, err := bt.NewClient(c)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close(); root.Close() })
	return &engine{root: root, client: client, jobs: map[string]*job{}}
}
func waitFor(t *testing.T, e *engine, j *job, status string) {
	t.Helper()
	for range 200 {
		e.tick(j)
		if j.Status == status {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("want %s, got %+v", status, j.summary)
}
func TestTransfer(t *testing.T) {
	seed := local(t)
	seed.powered = true
	data := bytes.Repeat([]byte("music"), 5000)
	seed.root.Mkdir("Album", 0755)
	seed.root.WriteFile("Album/1", data, 0644)
	seed.root.WriteFile("Album/2", data, 0644)
	info := metainfo.Info{PieceLength: 16384}
	if err := info.BuildFromFilePath(seed.root.Name() + "/Album"); err != nil {
		t.Fatal(err)
	}
	raw, _ := bencode.Marshal(info)
	mi := metainfo.MetaInfo{InfoBytes: raw}
	var b bytes.Buffer
	mi.Write(&b)
	q := request{Op: "add", Data: b.Bytes(), Selected: []int{0, 1}}
	source, err := parse(q)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, seed, source, "seeding")
	e := local(t)
	q.Dir = "/Music"
	q.Selected = []int{0}
	if _, err = e.handle(q); err != nil {
		t.Fatal(err)
	}
	j := e.jobs[source.ID]
	j.active.AddClientPeer(seed.client)
	waitFor(t, e, j, "auto")
	if j.Received == 0 || j.active != nil || j.Files[0].Done != int64(len(data)) {
		t.Fatal(j.summary)
	}
	e.powered = true
	waitFor(t, e, j, "seeding")
	e.powered = false
	e.low = true
	e.tick(j)
	if j.active != nil || j.Status != "low" {
		t.Fatal("battery did not stop torrent")
	}
	e.low = false
	e.powered = true
	waitFor(t, e, j, "seeding")
	if _, err = e.handle(request{Op: "pause", ID: j.ID}); err != nil {
		t.Fatal(err)
	}
	e.jobs = map[string]*job{}
	e.restore()
	j = e.jobs[source.ID]
	for _, v := range []bool{false, true} {
		e.powered = v
		e.tick(j)
		if j.Status != "paused" || j.active != nil {
			t.Fatal("manual pause lost")
		}
	}
	if _, err = e.handle(request{Op: "remove", ID: j.ID}); err != nil {
		t.Fatal(err)
	}
	got, err := e.root.ReadFile("Music/Album/1")
	if err != nil || !bytes.Equal(got, data) {
		t.Fatal("missing data", err)
	}
	if _, err = e.root.Stat("Music/Album/2"); !os.IsNotExist(err) {
		t.Fatal("unwanted file")
	}
	if _, err = e.handle(q); err == nil {
		t.Fatal("overwrite")
	}
	q.Dir = "../escape"
	if _, err = parse(q); err == nil {
		t.Fatal("traversal")
	}
}

func TestBatteryAndLimits(t *testing.T) {
	if !belowThreshold("14\n", false) || belowThreshold("15", false) || belowThreshold("0", true) || belowThreshold("", false) {
		t.Fatal("threshold")
	}
	now := time.Now()
	var s speedLimit
	for _, m := range []int{15, 30, 60} {
		if s.set(m, 512, 128, now) != nil || s.remaining(now) != m*60 || s.download.Limit() != 512*1024 || s.upload.Limit() != 128*1024 {
			t.Fatal("limits", m)
		}
		if s.remaining(now.Add(time.Duration(m)*time.Minute)) != 0 || s.download.Limit() < 1e20 || s.upload.Limit() < 1e20 {
			t.Fatal("expires", m)
		}
	}
	if s.set(20, 1, 1, now) == nil || s.set(15, -1, 1, now) == nil {
		t.Fatal("bad limits")
	}
	s.set(15, 100, 100, now)
	s.set(0, 0, 0, now)
	if s.remaining(now) != 0 {
		t.Fatal("cancel")
	}
}
