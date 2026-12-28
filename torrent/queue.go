package main

import (
	"errors"
	"os"
	"path"
	"sort"
	"strings"
)

// Only request one selected file at a time. Adjacent files can share a piece.
func (j *job) nextFile() {
	next := -1
	for k, f := range j.Files {
		if f.Wanted && f.Done < f.Size {
			next = k
			break
		}
	}
	if next == j.current {
		return
	}
	files := j.active.Files()
	if j.current >= 0 {
		files[j.current].Cancel()
	}
	if next >= 0 {
		files[next].Download()
	}
	j.current = next
}

func (e *engine) slots() int {
	if e.maxActive == 0 {
		return 8
	}
	return e.maxActive
}

func (e *engine) schedule() {
	var ready []*job
	for _, j := range e.jobs {
		if j.Status == "paused" || j.Status == "error" {
			continue
		}
		if e.low {
			e.tick(j)
			continue
		}
		if j.Status == "seeding" || (j.Status == "auto" && !e.powered) {
			continue
		}
		ready = append(ready, j)
	}
	sort.Slice(ready, func(a, b int) bool {
		x, y := ready[a], ready[b]
		if x.Priority != y.Priority {
			return x.Priority > y.Priority
		}
		if x.Added != y.Added {
			return x.Added < y.Added
		}
		return x.ID < y.ID
	})
	n := min(len(ready), e.slots())
	for _, j := range ready[n:] {
		if j.Status != "queued" {
			j.stop("queued")
			e.save(j)
		}
	}
	for _, j := range ready[:n] {
		if j.active == nil {
			e.tick(j)
		}
	}
}

// Previously selected paths remain reserved until removal. This lets a file
// resume without allowing an unrelated existing file to be overwritten.
func (e *engine) checkPaths(j, old *job) error {
	occupied := map[string]bool{}
	for _, other := range e.jobs {
		if other == old {
			continue
		}
		for k, f := range other.Files {
			if other.reserved[k] {
				occupied[strings.ToLower(path.Join(other.Dir, f.Name))] = true
			}
		}
	}
	for k, f := range j.Files {
		if !f.Wanted || (old != nil && old.reserved[k]) {
			continue
		}
		dest := path.Join(j.Dir, f.Name)
		if _, err := e.root.Lstat(dest); !os.IsNotExist(err) || occupied[strings.ToLower(dest)] {
			return errors.New("exists")
		}
	}
	return nil
}

func (e *engine) update(j *job, q request) error {
	if len(q.Selected) == 0 {
		return invalid
	}
	req := j.req
	req.Selected, req.Priority, req.Sequential = q.Selected, q.Priority, q.Sequential
	revised, err := parse(req)
	if err != nil {
		return err
	}
	if err = e.checkPaths(revised, j); err != nil {
		return err
	}
	remap := false
	for k, f := range j.Files {
		remap = remap || f.Wanted != revised.Files[k].Wanted
		revised.reserved[k] = revised.reserved[k] || j.reserved[k]
		revised.Files[k].Done = f.Done
	}
	revised.Added, revised.Received, revised.Sent = j.Added, j.Received, j.Sent
	revised.Status = j.Status
	if remap && j.Status != "paused" {
		revised.Status = "queued"
	}
	if e.save(revised) != nil {
		return errors.New("disk")
	}
	if remap {
		// Skipped files have different storage spans, so reopen and recheck.
		j.stop(revised.Status)
		revised.Received, revised.Sent = j.Received, j.Sent
		e.jobs[j.ID] = revised
	} else {
		j.req = req
		j.Priority = q.Priority
		if j.Sequential != q.Sequential && j.active != nil {
			for k, f := range j.active.Files() {
				if j.Files[k].Wanted {
					if q.Sequential {
						f.Cancel()
					} else {
						f.Download()
					}
				}
			}
			j.current = -1
			if q.Sequential {
				j.nextFile()
			}
		}
		j.Sequential = q.Sequential
	}
	e.schedule()
	return nil
}
