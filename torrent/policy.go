package main

import (
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/time/rate"
)

// Both torrent clients share the same two buckets, including existing peers.
type speedLimit struct {
	download, upload *rate.Limiter
	downKiB, upKiB   int
	until            time.Time
}

func (s *speedLimit) init() {
	if s.download == nil {
		s.download = rate.NewLimiter(rate.Inf, 64<<10)
		s.upload = rate.NewLimiter(rate.Inf, 64<<10)
	}
}
func (s *speedLimit) set(minutes, down, up int, now time.Time) error {
	s.init()
	if minutes == 0 {
		s.download.SetLimit(rate.Inf)
		s.upload.SetLimit(rate.Inf)
		s.until = time.Time{}
		return nil
	}
	if (minutes != 15 && minutes != 30 && minutes != 60) || down < 1 || up < 1 || down > 1048576 || up > 1048576 {
		return invalid
	}
	s.downKiB, s.upKiB = down, up
	s.download.SetLimit(rate.Limit(down * 1024))
	s.upload.SetLimit(rate.Limit(up * 1024))
	s.until = now.Add(time.Duration(minutes) * time.Minute)
	return nil
}
func (s *speedLimit) remaining(now time.Time) int {
	if s.until.IsZero() {
		return 0
	}
	if !now.Before(s.until) {
		s.set(0, 0, 0, now)
		return 0
	}
	return int((s.until.Sub(now) + time.Second - 1) / time.Second)
}
func belowThreshold(raw string, powered bool) bool {
	percent, err := strconv.Atoi(strings.TrimSpace(raw))
	return !powered && err == nil && percent >= 0 && percent < 15
}
func (e *engine) refreshBattery() {
	e.powered = power()
	b, _ := os.ReadFile("/sys/class/power_supply/cw221X-bat/capacity")
	e.low = belowThreshold(string(b), e.powered)
}

// This pipe is private to Host. Tracker maintenance, DHT and polling the
// queue do not count as user traffic.
func (e *engine) activity() {
	if e.notify != nil {
		_, _ = e.notify.Write([]byte{1})
	}
}
